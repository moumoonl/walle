import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { runParallelDemo } from '../demo-parallel.ts'

test('两个工具仍在运行时伙伴答复，先完成的岗位可单独交付，全部验收后汇报并休眠', async () => {
  const { during, partial, board, executions, idle } = await runParallelDemo()
  assert.equal(during.parallel, 2)
  const pending = during.cards.filter(c => c.pendingResource)
  assert.deepEqual(pending.map(c => c.role).sort(), ['worker-1', 'worker-2'])
  const workers = during.resources!.ledger.filter(r => r.resource === 'llm' && r.role.startsWith('worker-'))
  assert.ok(workers.every(row => row.runtime === 'pi' && row.piRun))
  assert.equal(new Set(workers.map(row => row.piRun)).size, 2)
  const running = during.resources!.ledger.filter(r => r.status === 'reserved' && r.code === 'running')
  assert.deepEqual(running.map(r => r.id).sort(), pending.map(c => c.pendingResource).sort())
  assert.match(during.activity!.at(-1)!.report!, /有 2 个岗位正在核对/)
  assert.ok(during.cards.filter(c => c.role === 'partner').every(c => c.stage === 'done'))

  const complete = partial.cards.find(c => c.title === '青山')!
  assert.ok(complete.notes.some(n => n.action === 'submit' && n.text === '2'))
  assert.ok(partial.cards.find(c => c.title === '雨后彩虹')?.pendingResource)
  assert.deepEqual(executions.sort(), ['青山', '雨后彩虹'].sort())
  for (const c of board.cards.filter(c => c.kind === 'suggestion')) {
    assert.equal(c.receipts?.length, 1)
    assert.equal(c.receipts![0].status, 'ok')
    assert.equal(c.notes.filter(n => n.action === 'submit').length, 1)
    assert.equal(c.notes.filter(n => n.action === 'approve').length, 1)
    assert.equal(c.stage, 'done')
  }
  assert.equal(board.activity!.filter(row => row.report?.includes('合计 6 字')).length, 1)
  assert.ok(Object.values(board.seats).every(s => !s.session))
  assert.deepEqual([idle.requests, idle.pending, idle.errors], [0, 0, []])
})
