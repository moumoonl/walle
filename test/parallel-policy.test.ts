import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { change, emptyBoard, type Board } from '../src/board.ts'
import { applyDecision, parseDecision } from '../src/decision.ts'
import { parallelism } from '../src/parallel.ts'
import { canRequest, catalog } from '../src/resources/gateway.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'

const now = Date.parse('2026-12-21T10:00:00+08:00')
const registry = (max: string) => createRegistry({ env: { WALLE_MAX_WORKERS: max } })
function register(b: Board, role: string, automatic = false) {
  change(b, ['join', role, 'pi', 'offline'], now)
  const session = b.seats[role].session!
  if (automatic) session.leaseUntil = now + 90_000
  return session.id
}

test('默认并发数受宿主约束，降低硬上限不改写指挥官的历史设置', () => {
  for (const invalid of ['', '-1', '1.5', '3e3', '9007199254740992']) {
    assert.throws(() => registry(invalid), /WALLE_MAX_WORKERS/)
  }
  const b = emptyBoard()
  assert.deepEqual(catalog(createRegistry(), b, now).parallelism, {
    max: 4, requested: 2, limit: 2, active: [], available: 2, queued: [],
  })
  assert.equal(catalog(registry('1'), b, now).parallelism.limit, 1)
  const sid = register(b, 'commander')
  change(b, ['as', sid, 'parallel', '3'], now, registry('3'))
  assert.deepEqual(catalog(registry('0'), b, now).parallelism, {
    max: 0, requested: 3, limit: 0, active: [], available: 0, queued: [],
  })
  assert.equal(catalog(registry('4'), b, now).parallelism.limit, 3)
})

test('只有指挥官能在授权内调节并发，人工命令与模型动作共同留痕，事务失败时一起回滚', t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-parallel-policy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const edit = <T>(fn: (b: Board) => T) => transact(root, 'local:memory', fn)
  const reg = registry('3')
  const cmd = edit(b => register(b, 'commander'))
  const run = (sid: string, ...args: string[]) => edit(b => change(b, ['as', sid, ...args], now, reg))
  run(cmd, 'create', 'editor', '编写摘要')
  const editor = edit(b => register(b, 'editor'))
  const partner = edit(b => register(b, 'partner'))
  for (const sid of [partner, editor]) assert.throws(() => run(sid, 'parallel', '1'), /commander/)
  for (const n of ['-1', '1.5', '4', 'off']) assert.throws(() => run(cmd, 'parallel', n), /并发数/)
  assert.throws(() => run(cmd, 'for', 'editor', 'parallel', '1'))
  assert.throws(() => run(cmd, 'parallel', '1', '2'))
  run(cmd, 'parallel', '0')
  const decide = (actions: unknown[], next: unknown[] = []) => edit(b => applyDecision(root, b, cmd,
    parseDecision(JSON.stringify({ actions, summary: '有三份独立材料', memory: {}, next })), now, reg))
  assert.throws(() => decide([], [['parallel', 1]]))
  assert.throws(() => decide([['parallel', 1], ['parallel', 4]]))
  assert.equal(edit(b => b.parallel), 0)
  decide([['parallel', 3]])
  const b = edit(b => b)
  assert.equal(b.parallel, 3)
  assert.deepEqual(b.parallelHistory, [
    { at: new Date(now).toISOString(), by: 'M02', action: 'parallel', previous: 2, requested: 0, max: 3 },
    { at: new Date(now).toISOString(), by: 'M02', action: 'parallel', previous: 0, requested: 3, max: 3 },
  ])
  assert.equal(b.seats.commander.session, undefined)
})

test('指挥官单独暂停动态岗位，保留当前步骤、原有提醒和预算，恢复后继续排队', () => {
  const b = emptyBoard()
  const reg = registry('2')
  const c = register(b, 'commander')
  const p = register(b, 'partner')
  const run = (...args: string[]) => change(b, ['as', c, ...args], now, reg)
  run('create', 'worker', '测量')
  run('task', '测量样本', '核对结果', 'worker')
  run('for', 'worker', 'limit', '3')
  b.budget = { day: '2026-12-21', calls: 1, byRole: { worker: 1 } }
  const w = register(b, 'worker', true)
  for (const op of ['suspend', 'resume']) {
    for (const sid of [p, w]) assert.throws(() => change(b, ['as', sid, op, 'worker'], now), /commander/)
    for (const target of ['partner', 'commander']) assert.throws(() => run(op, target), /动态岗位/)
    assert.throws(() => run(op, 'absent'), /不存在/)
  }
  const notices = structuredClone(b.inbox)
  run('suspend', 'worker')
  assert.equal(b.seats.worker.suspended, true)
  assert.equal(b.seats.worker.session?.id, w)
  assert.deepEqual(parallelism(b, 2).active, ['worker'])
  assert.equal(canRequest(reg, b, 'worker', 'work', now, 8), false)
  assert.equal(canRequest(reg, b, 'worker', 'briefing', now, 8), false)
  assert.equal(canRequest(reg, b, 'partner', 'work', now, 8), true)
  change(b, ['leave', w], now)
  change(b, ['pause'], now)
  assert.throws(() => run('resume', 'worker'), /组织已暂停/)
  change(b, ['resume'], now)
  assert.equal(b.seats.worker.suspended, true)
  assert.deepEqual(parallelism(b, 2).queued, [])
  applyDecision('', b, c, { actions: [['resume', 'worker']], summary: '已核实', memory: {}, next: [] }, now, reg)
  assert.deepEqual(parallelism(b, 2).queued, ['worker'])
  assert.equal(canRequest(reg, b, 'worker', 'work', now, 8), true)
  assert.equal(b.seats.worker.dailyLimit, 3)
  assert.equal(b.budget.byRole!.worker, 1)
  assert.deepEqual(b.inbox, notices)
  assert.deepEqual(b.parallelHistory?.map(row => row.action), ['suspend', 'resume'])
})

test('并发名额按动态岗位去重，等待外部回执仍占用，固定席和人工接手不抢名额', () => {
  const b = emptyBoard()
  const c = register(b, 'commander', true)
  register(b, 'partner', true)
  const run = (...args: string[]) => change(b, ['as', c, ...args], now)
  for (const role of ['busy', 'waiting', 'manual', 'queued', 'failed']) {
    run('create', role, '核对')
    run('task', '核对材料', '依据与结果', role)
  }
  register(b, 'busy', true)
  register(b, 'manual')
  b.cards[0].pendingResource = 'job-1'
  b.cards[1].pendingResource = 'job-2'
  run('tell', 'queued', '额外材料')
  b.inbox.find(n => n.role === 'failed')!.workError = { count: 1, reason: '失败', at: now }
  run('parallel', '1')
  assert.deepEqual(parallelism(b, 4), {
    max: 4, requested: 1, limit: 1, available: 0, active: ['busy', 'waiting'], queued: ['queued'],
  })
  delete b.cards[1].pendingResource
  run('parallel', '3')
  assert.deepEqual(parallelism(b, 4), {
    max: 4, requested: 3, limit: 3, available: 2, active: ['busy'], queued: ['waiting', 'queued'],
  })
})
