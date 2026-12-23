import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change, emptyBoard, roleArchive, stages } from '../src/board.ts'
import { permissions, receiver } from '../src/contracts.ts'
import { archiveHistory, attachHistory } from '../src/history.ts'
import { reserveModel, reserveRepair, settleModel } from '../src/resources/gateway.ts'
import { offlineRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { canWake, schedule, tick } from '../src/wake.ts'

const now = Date.parse('2026-12-18T08:00:00+08:00')
function team() {
  const b = emptyBoard()
  const run = (...args: (string | number)[]) => change(b, args.map(String), now)
  const join = (role: string) => {
    run('join', role, 'test', 'offline')
    return b.seats[role].session!.id
  }
  const cmd = join('commander')
  const partner = join('partner')
  const manage = (...args: (string | number)[]) => run('as', cmd, ...args)
  manage('create', 'relay', '自主组织交付')
  return { b, run, join, partner, manage }
}

test('人的定时报备不受组织撤销，伙伴不接管管理职责，旧契约也不再生效', () => {
  const { b, manage, run, partner } = team()
  const plan = schedule(b, 'partner', ['daily', '09:00', '汇报'], now, stages, 'human')
  assert.throws(() => manage('for', 'partner', 'cancel', plan.id), /由人修改/)
  assert.throws(() => manage('contract', 'partner', 0, 'staff', 'commander', '兼管'), /伙伴/)
  assert.throws(() => manage('contract', 'relay', 0, 'review', 'partner', '交给伙伴'), /伙伴/)
  b.seats.partner.contract = { revision: 1, role: 'partner', powers: ['staff'], terms: '旧契约',
    at: new Date(now).toISOString(), by: 'M02', deliverTo: 'commander' }
  assert.deepEqual(permissions(b, 'partner'), [])
  assert.throws(() => run('as', partner, 'create', 'other', '临时岗位'), /staff/)
  tick(b, now + 3_600_000)
  assert.ok(b.inbox.some(n => n.role === 'partner' && n.alarm === plan.id && canWake(n)))
})

test('指挥官可主动休眠，伙伴须有明确唤醒意图才解除，委托调度权不能封死指挥官', () => {
  const { b, manage, run, partner, join } = team()
  manage('contract', 'relay', 0, 'schedule,link', 'commander', '可调度')
  const relay = join('relay')
  assert.throws(() => run('as', relay, 'for', 'commander', 'limit', 0), /本人/)
  manage('limit', 0)
  run('as', partner, 'tell', 'commander', '提供背景')
  run('as', relay, 'for', 'commander', 'wake', '例行交接')
  assert.equal(b.seats.commander.dailyLimit, 0)
  run('as', partner, 'for', 'commander', 'wake', '方向发生变化')
  assert.equal(b.seats.commander.dailyLimit, undefined)
  assert.match(b.activity!.at(-1)!.summary, /方向发生变化/)
  assert.equal(b.activity!.at(-1)!.role, 'partner')
  manage('limit', 2)
  run('as', partner, 'for', 'commander', 'wake', '继续讨论')
  assert.equal(b.seats.commander.dailyLimit, 2)
})

test('维修费用独立署名，与伙伴和指挥官竞争同一额度，暂停、停机、硬限仍生效', () => {
  const { b, manage } = team()
  const reg = offlineRegistry(async () => '不发送')
  reg.callLimit = 1
  const input = { mode: 'work' as const, system: '维修', payload: '局部错误' }
  manage('limit', 0)
  assert.equal(reserveModel(reg, b, 'commander', input, now), undefined)
  b.paused = true
  assert.equal(reserveRepair(reg, b, input, now), undefined)
  b.paused = false
  b.stopped = true
  assert.equal(reserveRepair(reg, b, input, now), undefined)
  delete b.stopped
  b.operating = { dailyTokens: 0, maxWorkers: 8 }
  assert.equal(reserveRepair(reg, b, input, now), undefined)
  delete b.operating
  const id = reserveRepair(reg, b, input, now)
  assert.ok(id)
  settleModel(b, id, 'ok', { input: 5, output: 2 })
  const row = b.resources!.ledger.at(-1)!
  assert.equal(row.role, '@repair')
  assert.equal(row.runtime, undefined)
  assert.equal(row.capability, 'repair')
  assert.equal(b.budget!.calls, 1)
  assert.equal(reserveModel(reg, b, 'partner', input, now), undefined)
  assert.equal(reserveRepair(reg, b, input, now), undefined)
})

test('本岗位可明确暂缓、改期或提前接手，到期只唤醒一次，任务仍未完成', () => {
  const { b, manage, run, join } = team()
  const relay = join('relay')
  manage('task', '待核实', '获得反馈', 'relay')
  const card = b.cards[0]
  const later = new Date(now + 3600_000).toISOString()
  const defer = (...args: string[]) => run('as', relay, 'defer', card.id, card.rev, '等反馈', ...args)
  assert.throws(() => manage('defer', card.id, card.rev, '代办'), /relay/)
  defer()
  assert.equal(card.deferred?.reason, '等反馈')
  assert.equal(b.alarms.length, 0)
  defer(later)
  assert.throws(() => defer(new Date(now).toISOString()), /晚于/)
  assert.equal(card.deferred?.until, later)
  defer(new Date(now + 60_000).toISOString())
  assert.equal(b.alarms.length, 1)
  const id = card.deferred!.alarm
  tick(b, now + 60_000)
  tick(b, now + 3600_000)
  assert.equal(card.stage, 'ready')
  assert.equal(card.deferred, undefined)
  assert.equal(b.inbox.filter(n => n.alarm === id && canWake(n)).length, 1)
  assert.deepEqual(b.inbox.find(n => n.alarm === id)?.cardIds, [card.id])
  defer(later)
  run('as', relay, 'claim', card.id, card.rev)
  assert.equal(card.deferred, undefined)
  assert.equal(b.alarms.length, 0)
  assert.equal(card.notes.filter(n => n.action === 'defer').length, 4)
})

test('派工和反馈合并仍关联全部卡号，不能从普通聊天注入卡号', () => {
  const { b, manage, run } = team()
  manage('task', '任务一', '完成', 'relay')
  manage('task', '任务二', '完成', 'relay')
  manage('tell', 'relay', '#999')
  run('feedback', '问题一')
  run('feedback', '问题二')
  assert.deepEqual(b.inbox.find(n => n.cause === 'assignment')?.cardIds, b.cards.slice(0, 2).map(c => c.id))
  assert.deepEqual(b.inbox.find(n => n.human)?.cardIds, b.cards.slice(2).map(c => c.id))
  assert.equal(b.inbox.find(n => n.reason === '#999')?.cardIds, undefined)
})

test('撤掉接收岗后未验收成果转给指挥官，其他等待计划不受影响', () => {
  const { b, manage, run, join } = team()
  manage('create', 'writer', '生产')
  manage('create', 'other', '独立任务')
  manage('contract', 'writer', 0, '-', 'relay', '先交接')
  manage('alarm', 'report', 'other', '等待独立任务')
  manage('task', '报告', '核实', 'writer')
  const c = b.cards[0]
  const writer = join('writer')
  run('as', writer, 'claim', c.id, c.rev)
  run('as', writer, 'submit', c.id, c.rev, '待验收')
  assert.equal(b.inbox.find(n => n.submitted)?.role, 'relay')
  manage('retire', 'relay', '结束中转')
  const notices = b.inbox.filter(n => n.submitted && canWake(n))
  assert.equal(notices.length, 1)
  assert.equal(notices[0].role, 'commander')
  assert.equal(notices[0].from, 'writer')
  assert.deepEqual(notices[0].cardIds, [c.id])
  assert.equal(notices[0].reviewCard, c.id)
  assert.equal(c.stage, 'review')
  assert.deepEqual(b.alarms.map(a => a.trigger), [{kind:'report', from:'other'}])
})

test('途中改签只转交本岗待验收的卡，保留其他来源、独立订阅和普通消息', () => {
  const { b, manage, run, join } = team()
  for (const name of ['writer', 'reader', 'next']) manage('create', name, '独立岗位')
  for (const name of ['writer', 'reader']) manage('contract', name, 0, '-', 'relay', '先交接')
  const writer = join('writer')
  const reader = join('reader')
  manage('for', 'relay', 'alarm', 'report', 'writer', '定向等候')
  manage('tell', 'relay', '另有安排')
  for (const role of ['writer', 'writer', 'writer', 'reader']) {
    manage('task', '检查', '可核实', role)
    const c = b.cards.at(-1)!
    if (b.cards.length === 1) manage('for', 'relay', 'alarm', 'when', c.id, 'review', '另行关注')
    const sid = role === 'writer' ? writer : reader
    run('as', sid, 'claim', c.id, c.rev)
    run('as', sid, 'submit', c.id, c.rev, '交付')
  }
  const [first, second, third, independent] = b.cards
  manage('approve', third.id, third.rev, '验收')
  manage('contract', 'writer', 1, '-', 'next', '更改接收人')
  manage('contract', 'writer', 2, 'link', 'next', '仅改权限')
  const old = b.inbox.filter(n => n.role === 'relay')
  assert.equal(old.length, 3)
  assert.ok(old.some(n => n.reason === '另行关注'))
  assert.ok(old.some(n => n.reason === '另有安排'))
  assert.equal(old.find(n => n.from === 'reader')?.reviewCard, independent.id)
  const current = b.inbox.filter(n => n.role === 'next' && canWake(n))
  assert.equal(current.length, 1)
  assert.equal(current[0].count, 2)
  assert.equal(current[0].reviewCard, undefined)
  assert.deepEqual(current[0].cardIds, [first.id, second.id])
})

test('复核岗要求固定岗返工时，伙伴和指挥官分别收到关联本席事项的提醒', () => {
  const { b, manage, run, partner, join } = team()
  manage('contract', 'relay', 0, 'review', 'commander', '复核')
  const reviewer = join('relay')
  manage('task', '自办事项', '可验收')
  run('as', partner, 'trial', '沟通试验', '有反馈', '小步验证')
  for (const c of b.cards) {
    const sid = b.seats[c.role].session!.id
    run('as', sid, 'claim', c.id, c.rev)
    run('as', sid, 'submit', c.id, c.rev, '交验')
    run('as', reviewer, 'reopen', c.id, c.rev, '缺少依据')
    const notice = b.inbox.find(n => n.role === c.role && n.from === 'relay' && canWake(n))
    assert.deepEqual(notice?.cardIds, [c.id])
    assert.equal(c.stage, 'ready')
  }
})

test('撤岗手册与程序按需读回，重建同名岗位不恢复授权、交付路由或代码', t => {
  const { b, manage, run, join } = team()
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  attachHistory(b, db)
  manage('contract', 'relay', 0, 'evolve,review', 'commander', '组织交付')
  manage('create', 'writer', '生产')
  manage('contract', 'writer', 0, '-', 'relay', '交付给复核人')
  const relay = join('relay')
  run('as', relay, 'playbook', 0, '留存方法' + '。'.repeat(6100))
  const code = { source: '()=>({})', description: '试验', event: 'tick', role: 'relay', member: b.seats.relay.member }
  b.programs = [{ name: 'method', version: 1, current: code, previous: code }]
  run('leave', relay)
  manage('retire', 'relay', '已完成')
  archiveHistory(b, db)
  manage('create', 'relay', '不同职责')
  assert.equal(b.roleArchives!.length, 0)
  assert.deepEqual(permissions(b, 'relay'), [])
  assert.equal(receiver(b, 'writer'), 'commander')
  assert.equal(b.seats.relay.playbook, undefined)
  assert.equal(b.programs[0].current, undefined)
  assert.equal(b.programs[0].previous, undefined)
  const index = roleArchive(b)
  assert.equal(index.entries?.[0].member, code.member)
  const first = roleArchive(b, 'relay')
  assert.ok(first.next)
  const records = JSON.parse(first.text! + roleArchive(b, 'relay', first.next).text!)
  assert.match(records[0].playbook.text, /留存方法/)
  assert.equal(records[0].programs[0].current.source, code.source)
})

test('全线故障遇 402 保留恢复机会，禁用维修不发请求，常驻守护等充值后再维修一次', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'walle-repair-balance-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = freshProject(tmp)
  const page = 'local:memory'
  const read = () => transact(root, page, b => b)
  transact(root, page, b => {
    b.seats.commander.boot = false
    b.seats.commander.dailyLimit = 0
  })
  const file = join(root, 'watchdog.ts')
  const entry = "  const work = args.includes('--work')"
  const bad = "  if (process.env.WALLE_CHAT_MODEL==='lab') throw Error('offline fault')"
  writeFileSync(file, readFileSync(file, 'utf8').replace(entry, bad + '\n' + entry))
  const mock = join(root, 'mock.mjs')
  // 加速守护等待，不改变应用进程的采样租约。下方用修改尝试时间模拟一分钟过去。
  writeFileSync(mock, `
    import { existsSync } from 'node:fs'
    import timers from 'node:timers/promises'
    import { syncBuiltinESMExports } from 'node:module'
    if (process.argv[1].endsWith('guard.mjs')) {
      const delay=timers.setTimeout
      timers.setTimeout=(ms,...rest)=>delay(ms===60000?100:ms,...rest)
      syncBuiltinESMExports()
    }
    globalThis.fetch=async url=>{
      const available=!existsSync('empty')
      if (url.endsWith('/user/balance')) return Response.json({is_available:available,balance_infos:[{
        currency:'CNY',total_balance:available?'20':'0',granted_balance:'0',topped_up_balance:available?'20':'0'
      }]})
      if (!existsSync('paid')) return new Response('',{status:402})
      const content=JSON.stringify({before:${JSON.stringify(bad)},after:'  // repaired'})
      return Response.json({choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:7,completion_tokens:3}})
    }`)
  const env = { WALLE_CHAT_URL:'https://api.deepseek.com/chat/completions', WALLE_CHAT_KEY:'fake-key',
    WALLE_CHAT_MODEL:'lab', WALLE_CHAT_DAILY_LIMIT:'2', WALLE_SELF_EDIT:'1', WALLE_REPAIR:'1', NODE_OPTIONS:'--import='+mock }
  const run = (repair:string) => spawnSync(process.execPath, ['guard.mjs', '--work', '--once'],
    { cwd:root, env:{...env,WALLE_REPAIR:repair}, encoding:'utf8', timeout:25000 })
  assert.equal(run('0').status, 1)
  assert.equal(read().budget, undefined)
  assert.equal(read().resources?.balanceHistory, undefined)
  const first = run('1')
  assert.equal(first.status, 1, first.stderr)
  assert.match(first.stderr, /保留恢复机会/)
  const rejected = read().resources!.ledger.at(-1)!
  assert.equal(rejected.code, 'insufficient_balance')
  assert.equal(rejected.usage?.input, 0)
  const advance = () => transact(root, page, b => { Object.values(b.resources!.balanceHistory!)[0].attempted = 0 })
  writeFileSync(join(root, 'empty'), '')
  advance()
  const service = spawn(process.execPath, ['guard.mjs', '--work'], {cwd:root, env, stdio:['ignore','ignore','pipe']})
  let diagnostics = ''
  service.stderr.on('data', data => { diagnostics += data })
  const exited = once(service, 'exit')
  const wait = async (done:()=>boolean) => {
    for (let i=0; i<200 && service.exitCode===null && !done(); i++) await sleep(75)
    assert.ok(done(), diagnostics)
  }
  try {
    await wait(() => diagnostics.includes('每分钟复查'))
    assert.equal(read().budget?.calls, 1)
    rmSync(join(root, 'empty'))
    writeFileSync(join(root, 'paid'), '')
    advance()
    await wait(() => diagnostics.includes('维修工候选通过'))
    const b = read()
    assert.equal(b.budget?.calls, 2)
    assert.deepEqual(b.resources!.ledger.map(row => row.code), ['insufficient_balance','ok'])
    assert.ok(b.inbox.some(n => n.cause === 'funds_restored'))
  } finally {
    service.kill('SIGTERM')
    await exited
  }
})
