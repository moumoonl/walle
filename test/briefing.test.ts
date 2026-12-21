import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { askBriefing } from '../src/briefing.ts'

const config = { WALLE_CHAT_URL: 'https://example.invalid/v1/chat/completions', WALLE_CHAT_MODEL: 'test-only' }
const message = (content: unknown) => Response.json({ choices: [{ message: { content } }] })

test('必须明确指定模型和完整端点，拒绝不符合约束的地址且不发出请求', async () => {
  let calls = 0
  const send = async () => { calls++; return message('离线模拟') }
  const invalid = [
    '', 'broken', 'https://example.invalid', 'http://example.invalid/v1', 'http://127.evil.invalid/v1',
    'https://u:p@example.invalid/v1', 'https://example.invalid/v1?x=1', 'https://example.invalid/v1#fragment',
    'ftp://localhost/v1', 'file:///tmp/test',
  ]
  for (const url of invalid) {
    await assert.rejects(askBriefing('提示', '摘要', { ...config, WALLE_CHAT_URL: url }, send), /WALLE_CHAT_URL/)
  }
  await assert.rejects(askBriefing('提示', '摘要', { ...config, WALLE_CHAT_MODEL: ' ' }, send), /WALLE_CHAT_MODEL/)
  assert.equal(calls, 0)
})

test('仅发送指定的两段文本，密钥只在授权头，禁止跟随重定向', async () => {
  let request: Request | undefined
  const send: typeof fetch = async (url, options) => {
    request = new Request(url, options)
    return message('  一份简报。\n')
  }
  const result = await askBriefing('提示', '摘要', { ...config, WALLE_CHAT_KEY: 'test-credential' }, send)
  assert.equal(result, '一份简报。')
  assert.ok(request)
  assert.equal(request.url, config.WALLE_CHAT_URL)
  assert.equal(request.redirect, 'error')
  assert.equal(request.credentials, 'omit')
  assert.equal(request.method, 'POST')
  assert.equal(request.headers.get('Authorization'), 'Bearer test-credential')
  assert.deepEqual(await request.json(), {
    model: config.WALLE_CHAT_MODEL, max_tokens: 512, stream: false,
    messages: [{ role: 'system', content: '提示' }, { role: 'user', content: '摘要' }],
  })
})

test('环回地址允许 HTTP，未配置密钥不发授权头', async () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    const env = { ...config, WALLE_CHAT_URL: 'http://' + host + ':8000/v1/chat/completions' }
    let authorized = true
    await askBriefing('提示', '摘要', env, async (_url, options) => {
      authorized = new Headers(options?.headers).has('Authorization')
      return message('离线模拟')
    })
    assert.equal(authorized, false)
  }
})

test('异常响应、命令、超限或空文本均拒收，错误信息不泄露原始数据', async () => {
  const env = { ...config, WALLE_CHAT_KEY: 'test-credential' }
  const invalid = [
    new Response('private-body', { status: 403 }), new Response('bad-json'),
    message('  '), message({ text: 'unexpected' }), message('test-credential'),
    message('字'.repeat(4097)),
    Response.json({ extra: 'x'.repeat(65_536), choices: [{ message: { content: '简报' } }] }),
    Response.json({ choices: [{ message: { content: '简报', tool_calls: [{}] } }] }),
  ]
  const expected = { message: '简报请求失败或返回了无效文本。' }
  for (const response of invalid) {
    await assert.rejects(askBriefing('提示', '摘要', env, async () => response), expected)
  }
  await assert.rejects(askBriefing('提示', '摘要', env, async () => {
    throw Error('test-credential private-body 摘要')
  }), expected)
})

test('使用 30 秒超时，超时异常不会回显请求内容', async t => {
  let timeout = 0
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    timeout = ms
    return AbortSignal.abort(Error('private-data'))
  })
  await assert.rejects(askBriefing('提示', '摘要', config, async (_url, options) => {
    options?.signal?.throwIfAborted()
    return message('不应读取')
  }), { message: '简报请求超时。' })
  assert.equal(timeout, 30_000)
})
