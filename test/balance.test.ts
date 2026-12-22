import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { deepSeekBalance } from '../adapters/llm/deepseek-balance.ts'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { publicJSON } from '../src/context.ts'
import { balanceView, refreshBalance } from '../src/resources/balance.ts'
import { catalog } from '../src/resources/gateway.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { watch } from '../watchdog.ts'

const page = 'local:memory'
const key = 'offline-dedicated-key'
const env = { WALLE_CHAT_KEY: key, WALLE_CHAT_MODEL: 'deepseek-flash', WALLE_CHAT_URL: 'https://api.deepseek.com/chat/completions' }
const currency = (total: string, code = 'CNY') => ({ currency: code, total_balance: total, topped_up_balance: total, granted_balance: '0.00' })
const result = (total: string) => Response.json({ is_available: Number(total) > 0, balance_infos: [currency(total)] })
function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-funds-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('仅向官方余额端点发送 GET，取人民币项，不跟随重定向或泄露上游错误', async () => {
  assert.equal(deepSeekBalance({ ...env, WALLE_CHAT_URL: 'https://api.deepseek.com.invalid/chat/completions' }), undefined)
  assert.equal(deepSeekBalance({ ...env, WALLE_CHAT_KEY: '' }), undefined)
  const responses = [
    Response.json({ is_available: true, balance_infos: [currency('200', 'USD'), currency('1.231')] }),
    Response.json({ is_available: true, balance_infos: [currency('999', 'USD')] }),
    result('nan'), new Response(key, { status: 401 }),
  ]
  const requests: RequestInit[] = []
  const source = deepSeekBalance(env, async (url, init) => {
    if (url === 'https://api.deepseek.com/user/balance') requests.push(init!)
    return responses.shift()!
  })!
  assert.deepEqual(await source.read(), { available: true, total: 1.231, granted: 0, toppedUp: 1.231 })
  assert.match(JSON.stringify(await source.read()), /未返回人民币/)
  assert.deepEqual(await source.read(), { error: '余额响应无效' })
  assert.deepEqual(await source.read(), { error: 'HTTP 401' })
  assert.equal(requests.length, 4)
  for (const req of requests) {
    assert.equal(req.method, 'GET')
    assert.equal(req.redirect, 'error')
    assert.equal(req.body, undefined)
    assert.equal(new Headers(req.headers).get('Authorization'), 'Bearer ' + key)
  }
})

test('专用账户跨日采样、去重、充值、失联与恢复，始终独立于模型账本', async t => {
  const root = directory(t)
  let time = Date.parse('2026-12-18T23:00:00+08:00')
  let calls = 0
  let total = '10.24'
  const source = deepSeekBalance(env, async () => {
    calls++
    return total ? result(total) : new Response(key, { status: 429 })
  })!
  const refresh = () => refreshBalance(root, page, source, { now: () => time })
  const read = () => transact(root, page, b => balanceView(b, source, time, true)!)
  const advance = async (minutes: number, value: string) => {
    time += minutes * 60_000
    total = value
    await refresh()
  }
  await Promise.all([refresh(), refresh()])
  await refresh()
  assert.equal(calls, 1)
  assert.equal(read().todaySpent, null)
  assert.equal(read().estimatedDays, null)
  await advance(30, '10.12')
  assert.equal(read().todaySpent, 0.12)
  await advance(30, '10')
  assert.equal(read().daily?.length, 2)
  assert.equal(read().todaySpent, 0.12)
  assert.equal(read().dailyAverage, 5.76)
  assert.equal(read().estimatedDays, 1.74)
  await advance(10, '50')
  assert.equal(read().todaySpent, 0.12)
  assert.equal(read().skippedIntervals, 1)
  await advance(10, '')
  assert.equal(read().error, 'HTTP 429')
  assert.equal(read().balance, 50)
  assert.equal(read().estimatedDays, null)
  await advance(60, '49.99')
  assert.equal(read().unallocated, 0.01)
  assert.equal(read().cumulative, 0.25)
  await advance(10, '49.96')
  assert.equal(read().todaySpent, 0.15)
  assert.equal(read().cumulative, 0.28)
  time += 31 * 60_000
  assert.equal(read().stale, true)
  assert.equal(read().estimatedDays, null)
  const b = transact(root, page, board => board)
  assert.equal(b.budget, undefined)
  assert.deepEqual(b.resources?.ledger, [])
  assert.ok(!JSON.stringify(b).includes(key))
  assert.ok(!publicJSON(b).includes(source.scope))
  const reg = createRegistry({ env })
  assert.equal(catalog(reg, b, time, 'commander').model.account?.balance, 49.96)
  assert.equal(catalog(reg, b, time, 'partner').model.account?.balance, 49.96)
  assert.equal(catalog(reg, b, time, 'worker').model.account, undefined)
  const other = deepSeekBalance({ ...env, WALLE_CHAT_KEY: 'other-offline-key' }, async () => result('0'))!
  assert.equal(balanceView(b, other, time)?.balance, null)
  await refreshBalance(root, page, other, { now: () => time })
  const reset = transact(root, page, board => balanceView(board, other, time, true)!)
  assert.equal(reset.cumulative, 0)
  assert.equal(reset.estimatedDays, 0)
  assert.equal(reset.available, false)
  assert.equal(read().cumulative, 0.28) // 旧 Key 的记录独立保留
})

test('看门狗先取余额，指挥官在原生 Pi 上下文看到人民币，模型请求和 Token 仍分别结算', async t => {
  const root = freshProject(directory(t))
  const requests: string[] = []
  const source = deepSeekBalance(env, async () => result('13.579'))!
  const model = createChatAdapter(env, async (_, init) => {
    requests.push(String(init?.body))
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已核对' } }],
      usage: { prompt_tokens: 30, completion_tokens: 8 } })
  })
  const resources = createRegistry({ env, balance: source, model })
  await watch({ root, page, resources, signal: new AbortController().signal, work: true, once: true })
  assert.equal(requests.length, 1)
  const payload = JSON.parse(JSON.parse(requests[0]).messages[1].content)
  assert.equal(payload.role, 'commander')
  assert.equal(payload.resources.model.account.balance, 13.579)
  assert.ok(!requests[0].includes(key) && !requests[0].includes(source.scope))
  const board = transact(root, page, b => b)
  assert.equal(board.budget?.calls, 1)
  assert.equal(catalog(resources, board, Date.now()).model.meter.tokens, 38)
  assert.equal(board.parallel, undefined)
})

test('终端 balance 手动刷新，status 仅用本地缓存，升级模板包含所需模块', t => {
  const root = freshProject(directory(t))
  const file = join(root, 'offline.mjs')
  writeFileSync(file, `globalThis.fetch = async url => {
    if (url !== 'https://api.deepseek.com/user/balance') throw Error()
    return Response.json({ is_available: true, balance_infos: [${JSON.stringify(currency('42.01'))}] })
  }`)
  const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: root, env, encoding: 'utf8' })
  assert.match(run('--import', file, 'walle.ts', 'balance'), /余额 42.01 元/)
  writeFileSync(file, 'globalThis.fetch = () => process.exit(3)')
  assert.match(run('--import', file, 'walle.ts', 'setup', '--check'), /余额 42.01 元/)
  assert.doesNotMatch(run('--import', file, 'walle.ts', 'board'), /balanceHistory|offline-dedicated-key/)
})

test('岗位可在 Pi 循环中按需刷新资金，读取成功和故障回执，不改变预算或组织结构', async t => {
  const root = freshProject(directory(t))
  const amounts = [result('88.00'), result('87.91'), new Response(key, { status: 503 })]
  const balance = deepSeekBalance(env, async () => amounts.shift()!)!
  const requests: string[] = []
  const model = createChatAdapter(env, async (_, init) => {
    requests.push(String(init?.body))
    const n = requests.length
    const message = n > 2 ? { content: '已记录' } : { content: null, tool_calls: [
      { id: 'read-' + n, type: 'function', function: { name: 'check_balance', arguments: '{}' } },
    ] }
    return Response.json({ choices: [{ finish_reason: n > 2 ? 'stop' : 'tool_calls', message }],
      usage: { prompt_tokens: 10, completion_tokens: 4 } })
  })
  const resources = createRegistry({ env, model, balance })
  await watch({ root, page, resources, signal: new AbortController().signal, work: true, once: true })
  assert.equal(requests.length, 3)
  assert.match(requests[0], /check_balance/)
  const response = (n: number) => JSON.parse(JSON.parse(requests[n]).messages.at(-1).content)
  assert.equal(response(1).ok, true)
  assert.equal(response(1).result.balance, 87.91)
  assert.equal(response(1).result.currency, 'CNY')
  assert.equal(response(2).ok, false)
  assert.equal(response(2).result.stale, true)
  assert.equal(response(2).result.estimatedDays, null)
  assert.equal(response(2).result.error, 'HTTP 503')
  assert.ok(!requests.join('').includes(key))
  const board = transact(root, page, b => b)
  assert.deepEqual(board.toolLog?.map(row => [row.name, row.ok]), [['check_balance',true],['check_balance',false]])
  assert.equal(board.budget?.calls, 3)
  assert.equal(board.operating, undefined)
  assert.equal(board.parallel, undefined)
})

test('资金耗尽时阻止工作和简报，失败查询不解锁，跨进程恢复仅通知一次且保留手动暂停', async t => {
  const root = freshProject(directory(t))
  let time = Date.parse('2026-12-25T09:00:00+08:00')
  let amount = '0'
  let probes = 0
  const source = () => deepSeekBalance(env, async () => {
    probes++
    return amount === 'error' ? new Response(null, { status: 503 }) : result(amount)
  })!
  const reg = createRegistry({ env, balance: source() })
  const check = (manual = false) => refreshBalance(root, page, source(), { now: () => time, manual })
  const read = () => transact(root, page, b => b)
  transact(root, page, b => { b.seats.commander.boot = false })
  await check()
  const { canRequest } = await import('../src/resources/gateway.ts')
  assert.equal(canRequest(reg, read(), 'commander', 'work', time), false)
  assert.equal(canRequest(reg, read(), 'partner', 'briefing', time), false)
  assert.equal(read().paused, false)
  amount = 'error'
  time += 60_000
  await check()
  assert.equal(probes, 2)
  assert.equal(canRequest(reg, read(), 'commander', 'work', time), false)
  amount = '28'
  time += 60_000
  await Promise.all([check(), check()])
  await check(true)
  assert.equal(canRequest(reg, read(), 'commander', 'work', time), true)
  assert.deepEqual(read().inbox.map(n => [n.role, n.cause, n.count]), [['commander', 'funds_restored', 1]])
  amount = '0'
  await check(true)
  transact(root, page, b => { b.paused = true; b.inbox = [] })
  amount = '2'
  await check(true)
  assert.equal(read().paused, true)
  assert.equal(read().inbox.length, 0)
  assert.equal(canRequest(reg, read(), 'commander', 'work', time), false)
  transact(root, page, b => { b.paused = false })
  await check()
  assert.equal(read().inbox[0].cause, 'funds_restored')
  assert.equal(read().budget, undefined)
})

test('Pi 遇到 DeepSeek 402 保留未确认提醒和已提交工具，充值后可继续且不冲减人工上限', async t => {
  const root = freshProject(directory(t))
  let call = 0
  const balance = deepSeekBalance(env, async () => result('20'))!
  const model = createChatAdapter(env, async () => {
    call++
    if (call === 2) return new Response('private-error', { status: 402 })
    const message = call === 1 ? { content: null, tool_calls: [{ id: 'create', type: 'function',
      function: { name: 'create_role', arguments: JSON.stringify({role:'editor', duty:'整理材料'}) } }] } : { content: '已完成' }
    return Response.json({ choices: [{ message, finish_reason: call === 1 ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 5 } })
  })
  const resources = createRegistry({ env, model, balance })
  const read = () => transact(root, page, b => b)
  transact(root, page, b => { b.operating = { dailyTokens: 5000, maxWorkers: 8 } })
  const run = () => watch({ root, page, resources, signal: new AbortController().signal, work: true, once: true })
  await run()
  const b = read()
  const snapshot = catalog(resources, b, Date.now())
  assert.equal(call, 2)
  assert.equal(snapshot.model.account?.waitingForFunds, true)
  assert.equal(b.resources?.ledger.at(-1)?.code, 'insufficient_balance')
  assert.equal(b.resources?.ledger.at(-1)?.workStatus, 'waiting_funds')
  assert.equal(snapshot.model.meter.tokens, 35)
  assert.equal(snapshot.model.meter.unknown, 0)
  assert.equal(b.seats.commander.session, undefined)
  assert.ok(b.inbox.some(n => n.role === 'commander' && !n.workError))
  assert.doesNotMatch(JSON.stringify(b), /private-error/)
  await run()
  assert.equal(call, 2)
  await refreshBalance(root, page, balance, {manual:true})
  await run()
  assert.equal(call, 3)
  assert.equal(read().staffing?.length, 1)
  assert.equal(read().inbox.length, 0)
  assert.equal(read().operating?.dailyTokens, 5000)
  assert.equal(catalog(resources, read(), Date.now()).model.meter.tokens, 70)
})
