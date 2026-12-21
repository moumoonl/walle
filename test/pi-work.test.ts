import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { change, type Board } from '../src/board.ts'
import { compactSnapshot } from '../src/pi.ts'
import { closeUnknown, dispatch } from '../src/resources/dispatch.ts'
import { createRegistry, offlineRegistry } from '../src/resources/registry.ts'
import type { PendingProgram, ProgramAdapter, Receipt } from '../src/resources/types.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

const page = 'local:memory'
const now = () => Date.parse('2026-12-21T09:00:00+08:00')
const decide = (actions: unknown[]) => JSON.stringify({ summary: '核对', actions, next: [], memory: {} })

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-pi-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'team')
  execFileSync(process.execPath, [join(import.meta.dirname, '../walle.ts'), 'new', root], { env: {} })
  const read = () => transact(root, page, b => b)
  let executions = 0
  const adapter: ProgramAdapter = {
    external: true, guide: '仅传一段文字', status: () => 'ready', estimate: () => 1,
    descriptor: { id: 'helper', kind: 'tool', name: '外部程序', capabilities: ['run'] },
    async execute() { executions++; return { value: '实际结果' } },
  }
  const views: string[] = []
  const model = offlineRegistry(async (_, payload) => {
    views.push(payload)
    const { cards: [card], role } = JSON.parse(payload)
    if (role === 'commander') return decide([['approve', card.id, '已复核']])
    if (!card.receipts) return decide([['use', card.id, 'helper', 'run', '仅交给程序的参数']])
    return decide([['submit', card.id, card.receipts[0].output]])
  }).model
  const resources = createRegistry({ model, tools: [{ adapter, dailyLimit: 2 }] })
  const step = (...args: string[]) => transact(root, page, b => change(b, args, now(), resources))
  step('join', 'commander', 'local', 'test')
  const cmd = read().seats.commander.session!.id
  step('as', cmd, 'create', 'worker', '摘录')
  step('as', cmd, 'grant', 'worker', 'helper', 'run', '1')
  step('as', cmd, 'task', '求证', '给出结果', 'worker')
  const run = (dailyLimit = 8) => workSweep({ root, page, now, dailyLimit, resources, start: false })
  const reserve = () => {
    step('join', 'worker', 'local', 'test')
    const board = read()
    const sid = board.seats.worker.session!.id
    const card = board.cards[0]
    const job = step('as', sid, 'use', String(card.id), String(card.rev), 'helper', 'run', '输入') as PendingProgram
    step('leave', sid)
    return job
  }
  return { root, read, cmd, step, run, views, adapter, reserve, executions: () => executions }
}

test('同一 Pi 循环串联两次工具决策，下一步看到真实回执；预算不足时跨巡检恢复', async t => {
  for (const limited of [false, true]) {
    const { read, step, run, views, executions, cmd } = fixture(t)
    step('leave', cmd)
    if (limited) {
      const result = await run(1)
      assert.equal(result.limited, true)
      assert.equal(result.requests, 1)
      assert.equal(read().inbox[0].receipt, read().cards[0].receipts![0].id)
    }
    assert.equal((await run()).saved, limited ? 2 : 3)
    const board = read()
    const calls = board.resources!.ledger.filter(e => e.resource === 'llm')
    assert.equal(calls.length, 3)
    assert.ok(calls.every(row => row.runtime === 'pi' && row.workStatus === 'saved'))
    assert.equal(calls[0].piRun === calls[1].piRun, !limited)
    assert.equal(calls[1].piStep, limited ? 1 : 2)
    assert.notEqual(calls[1].piRun, calls[2].piRun)
    const second = JSON.parse(views[1])
    assert.equal(second.cards[0].receipts[0].output, '实际结果')
    if (!limited) assert.equal(second.pi.previousTools[0].receipt, second.cards[0].receipts[0].id)
    assert.doesNotMatch(views[1], /仅交给程序的参数/)
    assert.equal(executions(), 1)
    assert.equal(board.cards[0].stage, 'done')
  }
})

test('外部执行不占写锁，重复投递与在途核销均被拒绝，同卡可保留新留言', async t => {
  const { reserve, adapter, root, read, cmd, step } = fixture(t)
  const job = reserve()
  const release = Promise.withResolvers<void>()
  adapter.execute = async () => { await release.promise; return { value: '原始回执' } }
  const started = dispatch(root, page, job, now, true)
  try {
    const card = read().cards[0]
    assert.equal(card.pendingResource, job.id)
    step('as', cmd, 'note', String(card.id), String(card.rev), '新的留言')
    await assert.rejects(dispatch(root, page, job, now, true), /不再有效/)
    assert.throws(() => transact(root, page, b => closeUnknown(b, cmd, job.id, now())), /等待回执/)
  } finally { release.resolve() }
  assert.equal((await started).status, 'ok')
  assert.equal(read().cards[0].notes.at(-1)?.text, '新的留言')
  assert.equal(read().cards[0].receipts!.length, 1)
  await assert.rejects(dispatch(root, page, job, now, true))
})

test('崩溃留下的未决委托不会重发，核销保留费用、未知状态和关联号', async t => {
  const { root, read, reserve, run, executions, cmd } = fixture(t)
  const job = reserve()
  transact(root, page, b => { b.inbox = [] })
  assert.equal((await run()).requests, 0)
  const receipt = transact(root, page, b => closeUnknown(b, cmd, job.id, now()))
  assert.equal(receipt.code, 'outcome_unknown')
  assert.equal(read().resources!.ledger.at(-1)!.units, 1)
  assert.equal(read().inbox[0].receipt, job.id)
  assert.equal(read().cards[0].pendingResource, undefined)
  await assert.rejects(dispatch(root, page, job, now, true))
  assert.equal(executions(), 0)
})

test('先暂停或撤回授权，未启动的程序不执行且不消耗外包额度', async t => {
  for (const pause of [false, true]) {
    const { root, cmd, step, read, executions, reserve } = fixture(t)
    const job = reserve()
    if (pause) step('pause')
    else step('as', cmd, 'revoke', 'worker', 'helper', 'run')
    const receipt = await dispatch(root, page, job, now, true)
    assert.equal(receipt.status, 'denied')
    assert.equal(read().resources!.ledger.find(e => e.id === job.id)!.units, 0)
    assert.equal(executions(), 0)
    if (pause) step('resume')
    assert.ok(read().inbox.some(n => n.receipt === job.id))
  }
})

test('预留后调低岗位额度，启动前重查并释放超额预留', async t => {
  const { root, cmd, step, read, executions, reserve } = fixture(t)
  step('as', cmd, 'grant', 'worker', 'helper', 'run', '2')
  assert.equal((await dispatch(root, page, reserve(), now, false)).status, 'ok')
  const job = reserve()
  step('as', cmd, 'grant', 'worker', 'helper', 'run', '1')
  const receipt = await dispatch(root, page, job, now, true)
  assert.deepEqual([receipt.status, receipt.code], ['denied', 'role_limit'])
  assert.equal(read().resources!.ledger.find(e => e.id === job.id)!.units, 0)
  assert.equal(executions(), 1)
})

test('同一轮的非法动作不会发出真实委托', async t => {
  const { root, read, adapter, executions, cmd, step } = fixture(t)
  step('leave', cmd)
  const card = read().cards[0]
  const model = offlineRegistry(async () => decide([
    ['use', card.id, 'helper', 'run', '不要发出'], ['submit', card.id, '冒充完成'],
  ])).model
  const resources = createRegistry({ model, tools: [{ adapter, dailyLimit: 2 }] })
  const result = await workSweep({ root, page, start: false, now, resources })
  assert.equal(result.failed, 1)
  assert.equal(executions(), 0)
  assert.equal(read().cards[0].stage, 'ready')
  assert.equal(read().cards[0].pendingResource, undefined)
})

test('长上下文只压缩视图，保留未结事项、最新回执与约束，原文仍可回查', () => {
  const cards = Array.from({ length: 10 }, (_, i) => ({
    id: i, stage: i === 0 ? 'ready' : 'done', title: '测试'.repeat(20),
    receipts: [{ output: '旧正文', id: 'r1' }, { output: '最新正文', id: 'r2' }] as Partial<Receipt>[],
  }))
  const input = { cards, memory: { consensus: '保留范围' }, inbox: ['复核'] }
  const result = JSON.parse(compactSnapshot(JSON.stringify(input), 200))
  assert.deepEqual(result.cards.map((c: Board['cards'][number]) => c.id), [0, 7, 8, 9])
  assert.equal(result.cards[0].receipts[0].id, 'r1')
  assert.equal(result.cards[0].receipts[0].output, undefined)
  assert.equal(result.cards[0].receipts[1].output, '最新正文')
  assert.equal(result.compaction.overTarget, true)
  assert.deepEqual(result.memory, input.memory)
  assert.equal(input.cards[0].receipts[0].output, '旧正文')
})
