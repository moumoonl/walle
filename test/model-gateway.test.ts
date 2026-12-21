import { strict as assert } from 'node:assert'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { change } from '../src/board.ts'
import { initMemory } from '../src/memory.ts'
import { createRegistry } from '../src/resources/registry.ts'
import type { ModelAdapter, ModelInput } from '../src/resources/types.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'
import { sweep } from '../watchdog.ts'

const day = '2026-12-19'
const tomorrow = '2026-12-20'
const usage = { input: 20, cached: 8, output: 3 }
const result = (mode: ModelInput['mode']) => ({
  value: mode === 'work'
    ? JSON.stringify({ summary: '工作已记录', actions: [], memory: {}, next: [] })
    : '仅供内部阅读的摘要',
  usage,
})

function fixture(t: TestContext, limits: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'walle-gateway-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(import.meta.dirname, '..')
  for (const file of ['AGENTS.md', 'roles']) cpSync(join(source, file), join(root, file), { recursive: true })
  initMemory(root, readFileSync(join(source, 'notion.md'), 'utf8'))
  let time = Date.parse(day + 'T23:59:58+08:00')
  const page = 'local:memory'
  const read = () => transact(root, page, b => b)
  const step = (...args: string[]) => transact(root, page, b => change(b, args, time))
  const options = { root, page, start: true, now: () => time, dailyLimit: 8 }
  // 普通输入、缓存和输出每个 token 分别计 2、1、3 个微货币单位。
  const env = {
    WALLE_CHAT_INPUT_BOUND: '1024', WALLE_CHAT_INPUT_RATE: '2000000',
    WALLE_CHAT_CACHED_RATE: '1000000', WALLE_CHAT_OUTPUT_RATE: '3000000', ...limits,
  }
  const registry = (execute: ModelAdapter['execute'] = input => result(input.mode)) => createRegistry({
    env, model: {
      descriptor: { id: 'llm', name: '离线计量测试', kind: 'model', capabilities: ['work', 'briefing'] },
      status: () => 'ready', estimate: () => 1, execute,
    },
  })
  return { options, registry, read, step, midnight: () => { time += 3_000 } }
}

test('简报与工作共用持久化账本和日调用上限，换注册表也无法重置用量', async t => {
  const { options, registry, read, midnight } = fixture(t)
  const opts = { ...options, dailyLimit: 2 }
  assert.equal((await sweep({ ...opts, resources: registry() })).saved, 1)
  assert.equal((await workSweep({ ...opts, resources: registry() })).saved, 1)
  for (const run of [workSweep, sweep]) {
    const blocked = await run({ ...opts, resources: registry() })
    assert.equal(blocked.limited, true)
    assert.equal(blocked.requests, 0)
  }
  const board = read()
  const { ledger, meters } = board.resources!
  assert.deepEqual(ledger.map(e => [e.resource, e.capability, e.status, e.units, e.costMicros]), [
    ['llm', 'briefing', 'ok', 1, 41], ['llm', 'work', 'ok', 1, 41],
  ])
  assert.notEqual(ledger[0].id, ledger[1].id)
  assert.doesNotMatch(JSON.stringify(ledger), /工作已记录|仅供内部阅读的摘要/)
  assert.equal(board.budget?.calls, 2)
  const m = meters![day]
  assert.deepEqual([m.input, m.cached, m.output, m.tokens, m.costMicros], [40, 16, 6, 46, 82])
  assert.deepEqual([m.heldTokens, m.heldMicros], [0, 0])
  midnight()
  assert.equal((await workSweep({ ...opts, resources: registry() })).saved, 1)
  assert.equal(read().resources!.meters![tomorrow].tokens, 23)
  assert.equal(read().budget?.calls, 1)
})

for (const [label, limits] of [
  ['Token 数', { WALLE_CHAT_DAILY_TOKENS: '5120' }],
  ['费用', { WALLE_CHAT_DAILY_MICROS: '14336' }],
] as const) {
  test(label + '受限时先预留再请求，并发巡检不能透支，结算后释放差额', async t => {
    const { options, registry, read, step } = fixture(t, limits)
    let reserved: ReturnType<typeof read> | undefined
    let other: Awaited<ReturnType<typeof sweep>> | undefined
    const resources = registry(async input => {
      reserved = read()
      step('wake', 'partner', '核实进展')
      other = await sweep({ ...options, start: false, resources: registry() })
      return result(input.mode)
    })
    const work = await workSweep({ ...options, resources })
    assert.ok(reserved && other)
    const m = reserved.resources!.meters![day]
    assert.deepEqual([m.heldTokens, m.heldMicros], [5120, 14336])
    assert.equal(reserved.resources!.ledger[0].status, 'reserved')
    assert.equal(reserved.budget?.calls, 1)
    assert.deepEqual([other.limited, other.requests], [true, 0])
    assert.deepEqual([work.saved, work.requests], [1, 1])
    assert.equal(read().resources!.ledger[0].costMicros, 41)
    const brief = await sweep({ ...options, start: false, resources: registry() })
    assert.equal(brief.saved, 1)
    const { ledger, meters } = read().resources!
    assert.deepEqual(ledger.map(e => [e.role, e.hold?.tokens, e.hold?.costMicros]), [
      ['commander', 5120, 14336], ['partner', 1536, 3584],
    ])
    assert.deepEqual([meters![day].heldTokens, meters![day].heldMicros], [0, 0])
  })
}

test('简报请求失败或缺少用量时保留预留额度，后续工作继续受限', async t => {
  for (const fails of [true, false]) {
    const { options, registry, read } = fixture(t, { WALLE_CHAT_DAILY_TOKENS: '5120' })
    const resources = registry(() => {
      if (fails) throw Error('不应保留的错误原文')
      return { value: '未提供用量的简报' }
    })
    const brief = await sweep({ ...options, resources })
    assert.equal(brief.failed, fails ? 1 : 0)
    assert.equal(brief.saved, fails ? 0 : 1)
    const work = await workSweep({ ...options, resources: registry() })
    assert.deepEqual([work.limited, work.requests], [true, 0])
    const board = read()
    const { ledger, meters } = board.resources!
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].status, fails ? 'failed' : 'ok')
    assert.equal(ledger[0].usage, undefined)
    assert.equal(ledger[0].costMicros, undefined)
    assert.equal(board.budget?.calls, 1)
    assert.doesNotMatch(JSON.stringify(board), /不应保留的错误原文/)
    const m = meters![day]
    assert.deepEqual([m.unknown, m.heldTokens, m.heldMicros], [1, 1536, 3584])
  }
})

test('跨日返回的旧会话结果不能覆盖暂停状态，仍按发起日结算一次', async t => {
  const { options, registry, read, step, midnight } = fixture(t)
  const resources = registry(input => {
    step('pause')
    midnight()
    return result(input.mode)
  })
  const old = await workSweep({ ...options, resources })
  assert.deepEqual([old.saved, old.stale, old.paused], [0, 1, true])
  assert.equal(read().activity?.length ?? 0, 0)
  assert.equal(read().resources!.meters![day].costMicros, 41)
  step('resume')
  assert.equal((await workSweep({ ...options, start: false, resources: registry() })).saved, 1)
  const { ledger, meters } = read().resources!
  assert.deepEqual(ledger.map(e => [e.day, e.costMicros]), [[day, 41], [tomorrow, 41]])
  assert.deepEqual([meters![day].tokens, meters![tomorrow].tokens], [23, 23])
})

test('无效 JSON 或越权动作会撤销本轮改动，已完成的模型请求仍计量', async t => {
  for (const value of ['无效回答', JSON.stringify({
    summary: '不应保存', actions: [['task', '回滚', '检查'], ['retire', 'partner', '越权']], memory: {}, next: [],
  })]) {
    const { options, registry, read } = fixture(t)
    const work = await workSweep({ ...options, resources: registry(() => ({ value, usage })) })
    assert.deepEqual([work.failed, work.saved], [1, 0])
    const board = read()
    assert.deepEqual(board.cards, [])
    assert.ok(board.seats.partner)
    assert.doesNotMatch(JSON.stringify(board), /无效回答|不应保存/)
    const { ledger, meters } = board.resources!
    assert.equal(ledger.length, 1)
    assert.equal(ledger[0].status, 'ok')
    assert.deepEqual(ledger[0].usage, usage)
    assert.deepEqual([meters![day].costMicros, meters![day].heldTokens], [41, 0])
  }
})

test('拒收模型内容仍结算可信用量，越过声明上界时停止当日后续请求', async t => {
  for (const input of [49, 51]) {
    const { options, read, step } = fixture(t)
    const env = {
      WALLE_CHAT_URL: 'https://example.invalid/chat/completions', WALLE_CHAT_MODEL: 'offline',
      WALLE_CHAT_INPUT_BOUND: '50', WALLE_CHAT_DAILY_TOKENS: '20000',
      WALLE_CHAT_INPUT_RATE: '1000000', WALLE_CHAT_OUTPUT_RATE: '1000000',
    }
    let attempts = 0
    const model = createChatAdapter(env, async () => {
      attempts++
      return Response.json({
        choices: [{ message: { content: '不可执行的模型输出', tool_calls: [{}] } }],
        usage: { prompt_tokens: input, completion_tokens: 1 },
      })
    })
    const resources = createRegistry({ env, model })
    const result = await workSweep({ ...options, resources })
    assert.equal(result.failed, 1)
    const b = read()
    const entry = b.resources!.ledger[0]
    assert.equal(entry.status, 'failed')
    assert.equal(entry.code, input > 50 ? 'bound_exceeded' : 'invalid_response')
    assert.equal(entry.costMicros, input + 1)
    assert.equal(b.resources!.meters![day].tokens, input + 1)
    assert.equal(b.resources!.meters![day].heldTokens, 0)
    assert.doesNotMatch(JSON.stringify(b), /不可执行的模型输出/)
    step('wake', 'partner', '复核状态')
    const later = await workSweep({ ...options, start: false, resources })
    assert.equal(later.limited, input > 50)
    assert.equal(attempts, input > 50 ? 1 : 2)
  }
})
