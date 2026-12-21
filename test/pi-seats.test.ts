import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { attachReceipt, change, emptyBoard } from '../src/board.ts'
import type { Receipt } from '../src/resources/types.ts'

function setup() {
  const b = emptyBoard()
  const run = (...args: (string | number)[]) => change(b, args.map(String), 0)
  const join = (role: string) => {
    run('join', role, 'manual', 'offline')
    return b.seats[role].session!.id
  }
  const sid = join('commander')
  const manage = (...args: (string | number)[]) => run('as', sid, ...args)
  manage('create', 'editor', '复核文本')
  return { b, run, join, manage }
}

test('固定岗和动态岗均不绑定执行器，保留人工会话信息和旧任职记录', () => {
  const { b, run, join, manage } = setup()
  for (const seat of Object.values(b.seats)) assert.equal('runtime' in seat, false)
  const previous = { ...b.staffing![0], runtime: 'legacy' }
  b.staffing![0] = previous
  Object.assign(b.seats.editor, { runtime: 'legacy' })
  assert.throws(() => manage('create', 'clerk', '统计', 'other'), /参数/)
  assert.throws(() => manage('revise', 'editor', '校对', 'other'), /参数/)
  assert.throws(() => manage('revise', 'partner', '改岗'), /固定/)
  manage('revise', 'editor', '校对')
  run('appoint', 'editor', 'M09')
  assert.deepEqual(b.staffing![0], previous)
  assert.ok(b.staffing!.slice(1).every(item => !('runtime' in item)))
  const worker = join('editor')
  assert.equal(b.seats.editor.session!.runtime, 'manual')
  assert.throws(() => run('as', worker, 'create', 'clerk', '统计'), /commander/)
})

test('在途资源锁定当前卡和任职，仍允许留言与同岗位其他任务', () => {
  const { b, run, join, manage } = setup()
  manage('task', '本周报告', '核实内容', 'editor')
  manage('task', '下周计划', '注明范围', 'editor')
  const [first, second] = b.cards
  first.pendingResource = 'job-1'
  assert.throws(() => manage('assign', first.id, first.rev, 'commander'), /在途/)
  assert.throws(() => manage('retire', 'editor', '撤岗'), /在途/)
  assert.throws(() => manage('revise', 'editor', '翻译'), /在途/)
  assert.throws(() => run('appoint', 'editor', 'M04'), /在途/)
  const worker = join('editor')
  for (const args of [['claim'], ['use', 'simulator', 'measure', 'ab'], ['submit', '提前提交'], ['hold', '挂起']]) {
    const [op, ...params] = args
    assert.throws(() => run('as', worker, op, first.id, first.rev, ...params), /在途/)
  }
  assert.throws(() => manage('file', first.id, first.rev, '提前归档'), /在途/)
  const rev = first.rev
  manage('note', first.id, first.rev, '补充背景')
  assert.equal(first.rev, rev + 1)
  assert.equal(first.pendingResource, 'job-1')
  run('as', worker, 'claim', second.id, second.rev)
  run('as', worker, 'submit', second.id, second.rev, '已完成')
  assert.equal(second.stage, 'review')
  const receipt: Receipt = {
    id: first.pendingResource, role: 'editor', member: 'M03', resource: 'helper', capability: 'run',
    status: 'ok', code: 'ok', at: new Date(0).toISOString(), output: '复核结果',
  }
  attachReceipt(b, first, receipt)
  assert.equal(receipt.signalId, second.notes.at(-1)!.signalId! + 1)
  assert.deepEqual(first.receipts, [receipt])
  assert.equal(first.rev, rev + 2)
  delete first.pendingResource
  run('as', worker, 'claim', first.id, first.rev)
  run('as', worker, 'submit', first.id, first.rev, '已核对回执')
  assert.equal(first.stage, 'review')
})

test('在途工作不能被强行接管，暂停或终止仍可生效且保留请求标识', () => {
  const { b, run, join, manage } = setup()
  manage('task', '本周报告', '核实内容', 'editor')
  const card = b.cards[0]
  const worker = join('editor')
  run('as', worker, 'claim', card.id, card.rev)
  card.pendingResource = 'job-1'
  assert.throws(() => run('replace', worker, 'manual', 'offline'), /在途/)
  assert.equal(card.owner, worker)
  run('pause')
  assert.equal(b.paused, true)
  run('stop')
  assert.ok(!b.seats.editor.session)
  assert.equal(card.pendingResource, 'job-1')
  run('resume')
  const next = join('editor')
  assert.throws(() => run('as', next, 'claim', card.id, card.rev), /在途/)
})
