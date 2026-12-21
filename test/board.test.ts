import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { change, emptyBoard } from '../src/board.ts'

const start = Date.parse('2026-12-18T08:00+08:00')
const week = 7 * 86_400_000

function setup() {
  const b = emptyBoard()
  const run = (...args: (string | number)[]) => change(b, args.map(String), start)
  run('join', 'partner', 'A', 'model-1')
  run('join', 'commander', 'B', 'model-2')
  const partner = b.seats.partner.session!.id
  const commander = b.seats.commander.session!.id
  return { b, run, partner, commander }
}

test('人提出反馈先交给伙伴辨别，指挥官可以拒绝建议，讨论不产生已授权的工作', () => {
  const { b, run, partner, commander } = setup()
  run('feedback', '是否值得改变方向？')
  const feedback = b.cards[0]
  assert.equal(feedback.role, 'partner')
  assert.equal(feedback.notes[0].by, 'human')
  assert.deepEqual(b.inbox.map(n => n.role), ['partner'])
  assert.equal(b.inbox[0].human, true)
  run('as', partner, 'ack', b.inbox[0].id, b.inbox[0].count)
  assert.throws(() => run('as', commander, 'claim', feedback.id, 1), /partner/)
  assert.throws(() => run('as', partner, 'task', '改方向', '直接行动'), /commander/)
  run('as', partner, 'suggest', '复核成本', '比较两份记录', '近期有分歧')
  assert.deepEqual(b.inbox.map(n => n.role), ['commander'])
  const suggestion = b.cards[1]
  assert.equal(suggestion.stage, 'suggested')
  assert.throws(() => run('as', commander, 'claim', suggestion.id, 1), /状态/)
  assert.throws(() => run('as', partner, 'accept', suggestion.id, 1, '同意'), /commander/)
  run('as', commander, 'decline', suggestion.id, 1, '新资料已消除分歧')
  assert.equal(suggestion.stage, 'declined')
  assert.equal(suggestion.notes.at(-1)?.text, '新资料已消除分歧')
  assert.throws(() => run('as', commander, 'claim', suggestion.id, 2), /状态/)
})

test('伙伴独立试验，指挥官能留言和验收，但不能替伙伴交回结果', () => {
  const { b, run, partner, commander } = setup()
  assert.throws(() => run('as', commander, 'trial', '试验', '样本', '原因'), /partner/)
  run('as', partner, 'trial', '比较两种记录方式', '检查遗漏率', '仅试用一轮')
  const card = b.cards[0]
  run('as', partner, 'claim', card.id, 1)
  run('as', commander, 'note', card.id, 2, '另考虑记录时间')
  assert.throws(() => run('as', partner, 'submit', card.id, 2, '过时结果'), /已变更/)
  assert.throws(() => run('as', commander, 'submit', card.id, 3, '代交'), /partner/)
  run('as', partner, 'submit', card.id, 3, '遗漏率相同，新方法耗时更久')
  assert.equal(card.stage, 'review')
  assert.equal(card.owner, undefined)
  assert.throws(() => run('as', partner, 'approve', card.id, 4, '通过'), /commander/)
  run('as', commander, 'approve', card.id, 4, '试验结束，保留旧方法')
  assert.equal(card.stage, 'done')
  assert.deepEqual(card.notes.map(n => n.by), ['M01', 'M01', 'M02', 'M01', 'M02'])
})

test('同一席位换会话时释放在办事项并撤销旧会话，原任职者和另一席位保持不变', () => {
  const { b, run, partner, commander } = setup()
  run('as', commander, 'create', 'observer', '复核交接')
  run('as', commander, 'for', 'observer', 'alarm', 'on', 'handoff', '复核交接')
  run('as', commander, 'task', '核实材料', '出处完整')
  const card = b.cards[0]
  run('as', commander, 'claim', card.id, 1)
  assert.throws(() => run('join', 'commander', 'C', 'new'), /使用中/)
  assert.throws(() => run('as', commander, 'claim', card.id, 2), /状态/)
  run('replace', commander, 'C', 'new')
  const next = b.seats.commander.session!
  assert.notEqual(next.id, commander)
  assert.equal(next.model, 'new')
  assert.equal(b.seats.commander.member, 'M02')
  assert.equal(b.seats.partner.session?.id, partner)
  assert.deepEqual([card.stage, card.rev, card.owner], ['ready', 3, undefined])
  assert.equal(card.notes.at(-1)?.action, 'handoff')
  assert.equal(b.inbox[0].role, 'observer')
  assert.throws(() => run('as', commander, 'submit', card.id, 3, '迟到结果'), /失效/)
  assert.throws(() => run('as', next.id, 'claim', card.id, 1), /已变更/)
  run('as', next.id, 'claim', card.id, 3)
  assert.equal(card.owner, next.id)
})

test('换任职者需要先交回会话，保留原署名，未完成工作和提醒随席位交接', () => {
  const { b, run, commander } = setup()
  run('as', commander, 'alarm', 'at', '2026-12-18T08:00+08:00', '查看待办')
  run('as', commander, 'task', '资料核对', '完成核对')
  const card = b.cards[0]
  assert.throws(() => run('appoint', 'commander', 'M03'), /交回/)
  run('leave', commander)
  assert.throws(() => run('appoint', 'commander', 'M01'), /占用/)
  run('appoint', 'commander', 'M03')
  run('join', 'commander', 'new', 'model-3')
  const sid = b.seats.commander.session!.id
  assert.throws(() => run('as', commander, 'inbox'), /失效/)
  assert.deepEqual(run('as', sid, 'inbox'), b.inbox)
  assert.equal(b.inbox[0].reason, '查看待办')
  run('as', sid, 'claim', card.id, 1)
  assert.deepEqual(card.notes.map(n => n.by), ['M02', 'M03'])
})

test('待人补充、退回和重新验收期间保留依据，完成后才允许归档', () => {
  const { b, run, partner, commander } = setup()
  run('as', partner, 'suggest', '核对记录', '补齐来源', '引用缺失')
  const card = b.cards[0]
  const move = (action: string, ...rest: string[]) => run('as', commander, action, card.id, card.rev, ...rest)
  move('accept', '需要核对')
  move('claim')
  move('hold', '等待补充')
  assert.equal(card.stage, 'waiting')
  assert.equal(card.owner, undefined)
  assert.throws(() => move('approve', '提前通过'), /状态/)
  move('release', '材料到齐')
  move('claim')
  move('submit', '首版')
  assert.throws(() => move('file', '归档'), /状态/)
  move('reopen', '补来源')
  move('claim')
  move('submit', '修订稿')
  move('approve', '来源已核对')
  assert.deepEqual(card.notes.filter(n => n.action === 'submit').map(n => n.text), ['首版', '修订稿'])
  assert.deepEqual(move('file', '交接记录 7'), { removed: card.id, recordedByMemberAt: '交接记录 7' })
  assert.equal(b.cards.length, 0)
})

test('一次性安排和每日提醒停机一周再检查，各交付一次，重复检查不重复计数', () => {
  const { b, run, commander } = setup()
  run('as', commander, 'alarm', 'daily', '09:00', '整理疑问')
  run('as', commander, 'alarm', 'at', '2026-12-19T10:00+08:00', '核对阶段目标')
  assert.deepEqual(run('tick'), [])
  const restored = structuredClone(b)
  const now = start + week + 3_600_000
  change(restored, ['tick'], now)
  change(restored, ['tick'], now)
  assert.deepEqual(restored.inbox.map(n => [n.reason, n.count]), [['整理疑问', 1], ['核对阶段目标', 1]])
  assert.equal(restored.alarms.length, 1)
  assert.deepEqual(restored.alarms[0].trigger, { kind: 'daily', clock: '09:00', due: now + 86_400_000 })
})

test('事件按计划合并，旧计数和其他席位都不能误确认后来收到的提醒', () => {
  const { b, run, partner, commander } = setup()
  run('as', commander, 'alarm', 'on', 'proposal', '查看新建议')
  run('as', partner, 'suggest', '建议甲', '比较', '有疑问')
  const first = b.inbox[0]
  const oldCount = first.count
  run('as', partner, 'suggest', '建议乙', '复核', '新信息')
  assert.equal(b.inbox.length, 1)
  assert.equal(first.count, 2)
  assert.deepEqual(run('as', partner, 'inbox'), [])
  assert.throws(() => run('as', partner, 'ack', first.id, 2), /席位/)
  assert.throws(() => run('as', commander, 'ack', first.id, oldCount), /合并/)
  run('as', commander, 'ack', first.id, 2)
  assert.equal(b.inbox.length, 0)
  run('as', partner, 'suggest', '建议丙', '重读', '新增纠正')
  assert.notEqual(b.inbox[0].id, first.id)
  assert.equal(b.inbox[0].count, 1)
})

test('两个巡检之间的短暂状态触发一次性提醒，未撤销的状态订阅阻止删除事项', () => {
  const { b, run, partner, commander } = setup()
  run('as', commander, 'create', 'observer', '核对结果')
  run('as', commander, 'task', '核对记录', '找到来源')
  const card = b.cards[0]
  run('as', commander, 'for', 'observer', 'alarm', 'when', card.id, 'review', '检查结果')
  run('as', commander, 'for', 'observer', 'alarm', 'when', card.id, 'waiting', '等待材料')
  run('as', commander, 'claim', card.id, 1)
  run('as', commander, 'submit', card.id, 2, '已查')
  run('as', commander, 'approve', card.id, 3, '已核对')
  assert.equal(b.inbox.length, 1)
  assert.equal(b.inbox[0].role, 'observer')
  assert.equal(b.inbox[0].reason, '检查结果')
  assert.equal(b.alarms.length, 1)
  assert.throws(() => run('as', commander, 'file', card.id, 4, '已记入'), /撤销/)
  const alarm = b.alarms[0].id
  assert.throws(() => run('as', commander, 'cancel', alarm), /席位/)
  assert.throws(() => run('as', partner, 'cancel', alarm), /commander/)
  run('as', commander, 'for', 'observer', 'cancel', alarm)
  assert.equal(b.alarms.length, 0)
  run('as', commander, 'file', card.id, 4, '已记入')
  assert.equal(b.cards.length, 0)
})

test('暂停期间不派新工作，恢复会补到期提醒，终止会撤销会话和全部计划', () => {
  const { b, run, partner, commander } = setup()
  run('as', commander, 'alarm', 'daily', '09:00', '核对进度')
  run('as', commander, 'task', '整理', '核对完成')
  const card = b.cards[0]
  run('as', commander, 'claim', card.id, 1)
  run('pause')
  assert.throws(() => run('as', commander, 'submit', card.id, 2, '迟到'), /暂停/)
  assert.deepEqual(change(b, ['tick'], start + week), [])
  assert.equal(b.inbox.length, 0)
  change(b, ['resume'], start + week)
  assert.equal(b.inbox.length, 1)
  change(b, ['stop'], start + week)
  assert.equal(b.paused, true)
  assert.deepEqual(b.alarms, [])
  assert.deepEqual(b.inbox, [])
  assert.equal(card.owner, undefined)
  assert.equal(card.stage, 'ready')
  change(b, ['resume'], start + week)
  for (const sid of [partner, commander]) {
    assert.throws(() => change(b, ['as', sid, 'inbox'], start + week), /失效/)
  }
  assert.deepEqual(change(b, ['tick'], start + 2 * week), [])
})
