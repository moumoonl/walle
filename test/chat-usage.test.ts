import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createChatAdapter, maxOutputTokens } from '../adapters/llm/chat-compatible.ts'
import { askBriefing, askWork } from '../src/briefing.ts'
import { ModelResponseError } from '../src/resources/types.ts'

const env = { WALLE_CHAT_URL: 'https://example.invalid/v1/chat/completions', WALLE_CHAT_MODEL: 'offline' }
const work = { mode: 'work', system: '工作说明', payload: '任务' } as const
const counts = { prompt_tokens: 12, completion_tokens: 3 }
const reply = (usage?: unknown, content = '  已核对  ') => Response.json({
  choices: [{ message: { content } }], usage,
})
const execute = (usage?: unknown) => createChatAdapter(env, async () => reply(usage)).execute(work)

test('DeepSeek 官方接口的引导和连续工具请求关闭思考，其他兼容端点不添加专有参数', async () => {
  for (const origin of ['https://api.deepseek.com', 'https://api.deepseek.com.example.invalid', 'http://localhost:9000']) {
    const bodies: { thinking?: unknown }[] = []
    const adapter = createChatAdapter({ WALLE_CHAT_MODEL: 'deepseek-flash', WALLE_CHAT_URL: origin + '/chat/completions' },
      async (_, options) => {
        bodies.push(JSON.parse(String(options?.body)))
        return reply(counts)
      })
    await adapter.execute({ ...work, mode: 'briefing' })
    const tools = [{ name: 'check', description: '检查', parameters: { type: 'object' } }]
    await adapter.execute({ ...work, tools })
    await adapter.execute({ ...work, tools, history: [{
      calls: [{ id: 'a', name: 'check', arguments: '{}' }], results: [{ id: 'a', content: '已完成' }],
    }] })
    assert.equal(bodies.length, 3)
    for (const body of bodies) {
      if (origin === 'https://api.deepseek.com') assert.deepEqual(body.thinking, { type: 'disabled' })
      else assert.equal(Object.hasOwn(body, 'thinking'), false)
    }
  }
})

test('状态检查和估算不发请求，适配器描述不含地址、密钥和工作内容', () => {
  let calls = 0
  const send = async () => { calls++; return reply() }
  for (const config of [{}, { ...env, WALLE_CHAT_MODEL: ' ' }, { ...env, WALLE_CHAT_URL: 'invalid' }]) {
    assert.equal(createChatAdapter(config, send).status(), 'unconfigured')
  }
  const adapter = createChatAdapter({ ...env, WALLE_CHAT_KEY: 'local-placeholder' }, send)
  assert.equal(adapter.descriptor.id, 'llm')
  assert.equal(adapter.descriptor.kind, 'model')
  assert.deepEqual(adapter.descriptor.capabilities, ['work', 'briefing'])
  assert.equal(adapter.status(), 'ready')
  assert.equal(adapter.estimate(work), 1)
  assert.doesNotMatch(JSON.stringify(adapter), /local-placeholder|example\.invalid|任务/)
  assert.equal(calls, 0)
})

test('两种模式按各自上限请求，旧调用方仍只收到文本', async () => {
  const bodies: number[] = []
  const send: typeof fetch = async (_, options) => {
    bodies.push(JSON.parse(String(options?.body)).max_tokens)
    return reply(counts)
  }
  const adapter = createChatAdapter(env, send)
  for (const mode of ['work', 'briefing'] as const) {
    const result = await adapter.execute({ ...work, mode })
    assert.deepEqual(result, { value: '已核对', usage: { input: 12, output: 3 } })
    assert.equal(bodies.at(-1), maxOutputTokens(mode))
  }
  assert.equal(await askWork('说明', '任务', env, send), '已核对')
  assert.equal(await askBriefing('说明', '任务', env, send), '已核对')
  assert.deepEqual(bodies, [4096, 512, 4096, 512])
})

test('缓存命中包含在输入中，支持两种上报方式，区分零命中与未上报', async () => {
  const direct = { prompt_cache_hit_tokens: 4 }
  const nested = { prompt_tokens_details: { cached_tokens: 4 } }
  for (const cache of [direct, nested, { ...direct, ...nested, prompt_cache_miss_tokens: 8 }]) {
    const result = await execute({ ...counts, total_tokens: 15, ...cache, debug: '不要留存' })
    assert.deepEqual(result.usage, { input: 12, output: 3, cached: 4 })
  }
  assert.deepEqual((await execute(counts)).usage, { input: 12, output: 3 })
  assert.deepEqual((await execute({ ...counts, prompt_cache_hit_tokens: 0 })).usage, { input: 12, output: 3, cached: 0 })
  assert.deepEqual((await execute({ prompt_tokens: 0, completion_tokens: 0 })).usage, { input: 0, output: 0 })
})

test('缺失、越界或自相矛盾的用量保持未知，合法文本仍传给调用者', async () => {
  for (const invalid of [
    undefined, null, [], {}, { prompt_tokens: 12 }, { completion_tokens: 3 },
    { ...counts, prompt_tokens: '12' }, { ...counts, prompt_tokens: -1 }, { ...counts, completion_tokens: 2.5 },
    { ...counts, prompt_tokens: Number.MAX_SAFE_INTEGER }, { ...counts, total_tokens: 14 },
    { ...counts, prompt_cache_hit_tokens: -1 }, { ...counts, prompt_cache_hit_tokens: 13 },
    { ...counts, prompt_cache_hit_tokens: 4, prompt_cache_miss_tokens: 6 },
    { ...counts, prompt_tokens_details: { cached_tokens: 1.2 } },
    { ...counts, prompt_tokens_details: { cached_tokens: 1 }, prompt_cache_hit_tokens: 2 },
  ]) {
    const result = await execute(invalid)
    assert.equal(result.value, '已核对')
    assert.equal(result.usage, undefined, JSON.stringify(invalid))
  }
})

test('工作模式拒绝密钥回显、非文本调用与超限内容，错误不暴露上游正文', async () => {
  const config = { ...env, WALLE_CHAT_KEY: 'local-placeholder' }
  for (const response of [
    reply(counts, 'local-placeholder'), reply(counts, 'x'.repeat(32_769)),
    Response.json({ choices: [{ message: { content: '上游正文', function_call: {} } }] }),
    new Response('上游正文', { status: 429 }),
  ]) {
    const adapter = createChatAdapter(config, async () => response)
    await assert.rejects(async () => adapter.execute(work), { message: '工作请求失败或返回了无效文本。' })
  }
})

const tools = [{ name: 'check', description: '核对', parameters: { type: 'object', properties: {} } }]
const call = { id: 'call_a', name: 'check', arguments: '{}' }
const wire = ({ id, name, arguments: args }: typeof call) => ({ id, type: 'function', function: { name, arguments: args } })
const toolReply = (calls: unknown[], finish = 'tool_calls', content: string | null = null) => Response.json({
  choices: [{ message: { content, tool_calls: calls, reasoning_content: '不应复传' }, finish_reason: finish }], usage: counts,
})

test('原生工具模式接受无正文调用，未知工具和错误参数交给 Pi，回执依编号配对', async () => {
  const calls = [call, { id: 'call_b', name: 'not_registered', arguments: '{"card":' }]
  const results = [{ id: 'call_b', content: '请修正' }, { id: 'call_a', content: '已核对' }]
  const requests: { messages: unknown[], tools: unknown[] }[] = []
  const adapter = createChatAdapter(env, async (_, options) => {
    requests.push(JSON.parse(String(options?.body)))
    return requests.length === 1 ? toolReply(calls.map(wire)) : reply(counts)
  })
  assert.equal(adapter.nativeTools, true)
  const result = await adapter.execute({ ...work, tools })
  assert.deepEqual(result, { value: '', usage: { input: 12, output: 3 }, toolCalls: calls })
  const next = await adapter.execute({ ...work, tools, history: [{ calls: result.toolCalls!, results }] })
  assert.deepEqual(next, { value: '已核对', usage: { input: 12, output: 3 } })
  const initial = [{ role: 'system', content: work.system }, { role: 'user', content: work.payload }]
  assert.deepEqual(requests[0].tools, [{ type: 'function', function: tools[0] }])
  assert.deepEqual(requests[0].messages, initial)
  assert.deepEqual(requests[1].messages, [
    ...initial, { role: 'assistant', content: null, tool_calls: calls.map(wire) },
    { role: 'tool', tool_call_id: 'call_a', content: '已核对' },
    { role: 'tool', tool_call_id: 'call_b', content: '请修正' },
  ])
  assert.doesNotMatch(JSON.stringify(requests), /不应复传|response_format/)
})

test('错误、遗漏、重复的回执和未启用工具的模式在请求前被拒绝', async () => {
  let sent = 0
  const adapter = createChatAdapter({ ...env, WALLE_CHAT_KEY: 'offline-placeholder' }, async () => {
    sent++
    return reply(counts)
  })
  const result = { id: call.id, content: '回执' }
  for (const results of [[], [result, result], [{ ...result, id: 'wrong' }], [{ ...result, content: 'offline-placeholder' }]]) {
    await assert.rejects(async () => adapter.execute({ ...work, tools, history: [{ calls: [call], results }] }))
  }
  await assert.rejects(async () => adapter.execute({ ...work, history: [{ calls: [call], results: [result] }] }))
  await assert.rejects(async () => adapter.execute({ ...work, mode: 'briefing', tools }))
  await assert.rejects(async () => adapter.execute({ ...work, tools: [...tools, ...tools] }))
  assert.equal(sent, 0)
})

test('工具调用缺少可靠编号、超限、遭截断或回显密钥时拒收并保留可信用量', async () => {
  const key = 'offline-placeholder'
  const normal = wire(call)
  for (const response of [
    toolReply([]), toolReply([normal], 'length'), toolReply([normal, normal]),
    toolReply([{ ...normal, type: 'other' }]), toolReply([{ ...normal, function: { name: call.name } }]),
    ...['', 'call\nb', key, 'a'.repeat(257)].map(id => toolReply([{ ...normal, id }])),
    toolReply(Array.from({ length: 17 }, (_, i) => ({ ...normal, id: 'call_' + i }))),
    toolReply([wire({ ...call, name: key })]), toolReply([wire({ ...call, arguments: key })]),
    toolReply([wire({ ...call, arguments: '{"text":"offline\\u002dplaceholder"}' })]),
    toolReply([wire({ ...call, arguments: 'x'.repeat(32_769) })]), toolReply([normal], 'tool_calls', key),
  ]) {
    const adapter = createChatAdapter({ ...env, WALLE_CHAT_KEY: key }, async () => response)
    await assert.rejects(async () => adapter.execute({ ...work, tools }), error => {
      assert.ok(error instanceof ModelResponseError)
      assert.deepEqual(error.usage, { input: 12, output: 3 })
      assert.doesNotMatch(error.message, /offline|不应复传|call_a/)
      return true
    })
  }
  const textOnly = createChatAdapter(env, async () => toolReply([normal], 'tool_calls', '普通文本'))
  await assert.rejects(async () => textOnly.execute(work))
})
