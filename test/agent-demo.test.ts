import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { runAgentDemo } from '../demo-agent.ts'

test('伙伴、指挥官和执行岗统一使用 Pi，根据当次资源说明委托真实程序，核验后沉淀经验', async () => {
  const { board, calls, id, card, receipt, learning, first, idle } = await runAgentDemo()
  assert.deepEqual(calls.map(c => c.role), ['partner', 'commander', 'worker', 'worker', 'commander', 'partner'])
  assert.ok(calls.every(c => c.runtime === 'pi' && c.status === 'ok'))
  const steps = board.resources!.ledger.filter(row => row.resource === 'llm')
  assert.deepEqual(steps.map(row => row.piStep), [1, 1, 1, 2, 1, 1])
  assert.equal(steps[2].piRun, steps[3].piRun)
  assert.equal(new Set(steps.map(row => row.piRun)).size, 5)
  assert.equal(first.requests, calls.length)
  const ledger = board.resources!.ledger.filter(r => r.resource === id)
  assert.deepEqual(ledger.map(r => [r.role, r.capability, r.status, r.units]), [
    ['worker', 'run', 'granted', 0], ['worker', 'run', 'ok', 1],
  ])
  assert.equal(ledger[1].id, receipt.id)
  assert.equal(receipt.output, '24')
  assert.equal(card.receipts!.length, 1)
  assert.equal(card.pendingResource, undefined)
  assert.equal(card.notes.find(n => n.action === 'submit')?.text, '12 + 7 + 5 = 24')
  assert.equal(card.notes.at(-1)?.action, 'approve')
  assert.ok(board.cards.every(c => c.stage === 'done'))
  assert.deepEqual(learning.lessons[0].sources, [receipt.id])
  assert.match(board.activity!.at(-1)!.report!, /合计 24 份/)
  assert.deepEqual([idle.requests, idle.pending, idle.errors], [0, 0, []])
  assert.ok(Object.values(board.seats).every(s => !s.session))
})
