import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { runDemo } from '../demo-resources.ts'

test('资源回执只唤醒申请岗，第二次超限后仍能交付，验收后无空转', async () => {
  const { first, idle, card, ledger, activity, alarms, active } = await runDemo()
  assert.deepEqual(activity.map(a => a.role), ['commander', 'worker', 'worker', 'worker', 'commander'])
  assert.equal(first.saved, activity.length)
  assert.equal(first.requests, first.saved)
  assert.equal(first.pending, 0)

  assert.ok(card.receipts)
  assert.deepEqual(card.receipts.map(r => [r.resource, r.capability, r.status]), [
    ['simulator', 'measure', 'ok'], ['simulator', 'measure', 'denied'],
  ])
  const [measured, denied] = card.receipts
  assert.notEqual(measured.id, denied.id)
  assert.equal(measured.output, '3')
  assert.equal(denied.code, 'role_limit')
  assert.equal(denied.output, undefined)
  assert.deepEqual(ledger.map(row => [row.id, row.status, row.code, row.units]), [
    [measured.id, 'ok', 'ok', 1], [denied.id, 'denied', 'role_limit', 0],
  ])

  assert.match(card.notes.find(n => n.action === 'submit')?.text ?? '', /abc 测量值为 3。abcd 被拒绝.*role_limit/)
  assert.equal(card.notes.at(-1)?.action, 'approve')
  assert.equal(card.stage, 'done')
  assert.equal(active, 0)
  assert.deepEqual(alarms, [])
  assert.equal(idle.requests, 0)
  assert.equal(idle.pending, 0)
})
