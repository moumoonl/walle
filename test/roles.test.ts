import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { change, emptyBoard, roleOf, sessionRole } from '../src/board.ts'
import { notify, startup } from '../src/wake.ts'

const now = Date.parse('2026-12-18T08:00:00+08:00')

function team() {
  const b = emptyBoard()
  const run = (...args: (string | number)[]) => change(b, args.map(String), now)
  const join = (role: string) => {
    run('join', role, 'test', 'offline')
    return b.seats[role].session!.id
  }
  const p = join('partner')
  const c = join('commander')
  const manage = (...values: (string | number)[]) => run('as', c, ...values)
  return { b, run, join, p, c, manage }
}

test('仅指挥官可配置动态岗位，岗位标识不接受原型、保留字段或路径', () => {
  const { b, run, p, manage } = team()
  assert.deepEqual(Object.keys(b.seats), ['partner', 'commander'])
  assert.throws(() => run('as', p, 'create', 'editor', '编辑'), /commander/)
  for (const role of ['partner', 'commander']) {
    for (const action of ['create', 'revise', 'retire']) assert.throws(() => manage(action, role, '调整'), /固定/)
  }
  for (const role of ['human', '../a', '__proto__', 'constructor', 'session', 'owner', 'a'.repeat(33)]) {
    assert.throws(() => manage('create', role, '编辑'))
    assert.throws(() => roleOf(role, b))
  }
  assert.deepEqual(manage('create', 'editor', '编辑'), { role: 'editor', member: 'M03', duty: '编辑' })
  assert.equal(roleOf('editor', b), 'editor')
  assert.throws(() => roleOf('editor'), /不存在/)
  assert.throws(() => manage('create', 'editor', '重复'), /已存在/)
  manage('revise', 'editor', '复核拼写')
  assert.equal(b.seats.editor.duty, '复核拼写')
  run('appoint', 'editor', 'M06')
  run('appoint', 'editor', 'M03')
  manage('retire', 'editor', '校对结束')
  assert.equal(Object.hasOwn(b.seats, 'editor'), false)
  assert.deepEqual(b.staffing?.map(e => e.action), ['create', 'revise', 'appoint', 'appoint', 'retire'])
  assert.equal(b.staffing?.at(-1)?.reason, '校对结束')
  manage('create', 'editor', '新职责')
  assert.equal(b.seats.editor.member, 'M07')
  b.memberFloor = 15
  manage('create', 'reader', '阅读')
  assert.equal(b.seats.reader.member, 'M16')
})

test('动态岗只领本席事项，留言和搁置仅留档，提交成果才唤醒指挥官', () => {
  const { b, run, p, manage, join } = team()
  manage('create', 'editor', '编辑')
  manage('create', 'reader', '核对')
  assert.throws(() => manage('task', '初稿', '可读', 'partner'), /伙伴/)
  assert.throws(() => manage('task', '初稿', '可读', 'missing'), /不存在/)
  manage('task', '初稿', '可读', 'editor')
  const card = b.cards[0]
  assert.deepEqual(b.inbox.map(n => [n.role, n.cause]), [['editor', 'assignment']])
  assert.throws(() => manage('retire', 'editor', '撤销'), /未完/)
  manage('assign', card.id, card.rev, 'reader')
  assert.throws(() => manage('assign', card.id, 1, 'editor'), /已变更/)
  const e = join('editor')
  const r = join('reader')
  assert.throws(() => run('as', e, 'claim', card.id, card.rev), /reader/)
  assert.throws(() => run('as', e, 'assign', card.id, card.rev, 'editor'), /commander/)
  assert.throws(() => run('as', e, 'create', 'check', '验收'), /commander/)
  const move = (action: string, ...data: string[]) => run('as', r, action, card.id, card.rev, ...data)
  move('claim')
  assert.throws(() => manage('assign', card.id, card.rev, 'editor'), /状态/)
  move('note', '核对附件')
  move('hold', '缺少原文')
  assert.equal(card.stage, 'waiting')
  assert.deepEqual(card.notes.slice(-2).map(n => n.text), ['核对附件', '缺少原文'])
  assert.deepEqual(manage('inbox'), [])
  move('release', '已有原文')
  move('claim')
  assert.deepEqual(manage('inbox'), [])
  move('submit', '附件无误')
  assert.equal(card.stage, 'review')
  assert.equal(b.inbox.filter(n => n.role === 'commander').length, 1)
  assert.deepEqual(run('as', p, 'inbox'), [])
  assert.throws(() => move('approve', '我验收'), /commander/)
  manage('reopen', card.id, card.rev, '请复核标题')
  assert.equal(b.inbox.find(n => n.role === 'reader' && n.cause === 'assignment')?.count, 2)
  move('claim')
  move('submit', '标题已核实')
  manage('approve', card.id, card.rev, '通过')
  assert.equal(card.stage, 'done')
  assert.throws(() => manage('retire', 'reader', '完成'), /在岗/)
  manage('for', 'reader', 'alarm', 'daily', '10:00', '检查')
  assert.ok(b.alarms.some(a => a.role === 'reader'))
  run('leave', r)
  manage('retire', 'reader', '完成')
  assert.ok(!b.alarms.some(a => a.role === 'reader') && !b.inbox.some(n => n.role === 'reader'))
  assert.equal(card.notes.find(n => n.action === 'submit')?.by, 'M04')
  manage('reopen', card.id, card.rev, '复查')
  assert.equal(card.role, 'commander')
})

test('人的反馈只唤醒伙伴，旧订阅不能绕过入口，伙伴再通过建议交给指挥官', () => {
  const { b, run, p, c, manage } = team()
  manage('create', 'clerk', '核算')
  for (const role of ['commander', 'clerk']) {
    b.alarms.push({ id: ++b.sequence, role, reason: '旧反馈订阅', trigger: { kind: 'on', event: 'feedback' } })
  }
  run('feedback', '成本如何？')
  const input = b.cards[0]
  assert.deepEqual(b.inbox.map(n => n.role), ['partner'])
  const prompt = b.inbox.find(n => n.role === 'partner')!
  run('as', p, 'ack', prompt.id, prompt.count)
  assert.throws(() => run('as', c, 'reply', input.id, 1, '代答'), /partner/)
  assert.throws(() => manage('assign', input.id, 1, 'commander'), /转派/)
  run('as', p, 'reply', input.id, 1, '先核对资料')
  assert.equal(input.stage, 'done')
  assert.equal(input.notes.at(-1)?.action, 'reply')
  run('as', p, 'trial', '比较', '依据', '代价')
  assert.throws(() => run('as', p, 'reply', b.cards[1].id, 1, '答复'), /反馈/)
  manage('alarm', 'on', 'proposal', '关注建议')
  run('as', p, 'suggest', '核对成本', '有依据', '资料不足')
  assert.deepEqual(b.inbox.map(n => n.role), ['commander'])
  const suggestion = b.cards[2]
  assert.throws(() => manage('assign', suggestion.id, 1, 'clerk'), /状态/)
  manage('accept', suggestion.id, 1, '同意')
  manage('assign', suggestion.id, 2, 'clerk')
  assert.equal(suggestion.role, 'clerk')
  assert.deepEqual(run('as', p, 'inbox'), [])
})

test('同名重建不继承原编号、会话或提醒，旧卡重开后由指挥官明确转派', () => {
  const { b, run, manage, join } = team()
  manage('create', 'editor', '校对')
  const old = join('editor')
  manage('task', '初稿', '无错字', 'editor')
  const card = b.cards[0]
  run('as', old, 'claim', card.id, card.rev)
  run('as', old, 'submit', card.id, card.rev, '已核对')
  manage('for', 'editor', 'alarm', 'daily', '13:00', '原任安排')
  manage('alarm', 'report', 'editor', '下次交付后检查')
  assert.equal(b.alarms.length, 2)
  run('leave', old)
  manage('approve', card.id, card.rev, '核验完成')
  const previous = card.rev
  manage('retire', 'editor', '工作结束')
  manage('create', 'editor', '翻译')
  assert.equal(card.role, 'editor')
  assert.equal(card.stage, 'done')
  assert.equal(b.seats.editor.member, 'M04')
  const next = join('editor')
  assert.throws(() => sessionRole(b, old), /失效/)
  assert.throws(() => manage('reopen', card.id, previous, '过时操作'), /已变更/)
  manage('reopen', card.id, card.rev, '复查')
  assert.equal(card.role, 'commander')
  assert.deepEqual(run('as', next, 'inbox'), [])
  assert.equal(b.alarms.length, 0)
  assert.throws(() => run('as', next, 'claim', card.id, card.rev), /commander/)
  manage('assign', card.id, card.rev, 'editor')
  run('as', next, 'claim', card.id, card.rev)
  assert.equal(card.notes.at(-1)?.by, 'M04')
  assert.equal(card.notes.find(n => n.action === 'submit')?.by, 'M03')
})

test('未注明来源的通知不叫醒伙伴，动态席位的同类通知合并后清理旧失败并拒绝过期确认', () => {
  const { b, run, p, manage, join } = team()
  manage('create', 'editor', '编辑')
  const e = join('editor')
  notify(b, 'partner', 'report', '内部报告', now)
  assert.deepEqual(run('as', p, 'inbox'), [])
  run('wake', 'partner', '请汇报进展')
  assert.equal(b.inbox[0].role, 'partner')
  assert.equal(b.inbox[0].reason, '请汇报进展')
  run('as', p, 'ack', b.inbox[0].id, 1)
  notify(b, 'editor', 'report', '第一份', now)
  const first = b.inbox[0]
  first.workError = { count: 1, at: now, reason: '未成功' }
  notify(b, 'editor', 'report', '第二份', now + 1)
  notify(b, 'editor', 'discussion', '待讨论', now + 1)
  notify(b, 'commander', 'report', '另一份', now + 1)
  assert.equal(b.inbox.length, 3)
  assert.equal(first.reason, '第二份')
  assert.equal(first.count, 2)
  assert.equal(first.workError, undefined)
  assert.throws(() => run('as', e, 'ack', first.id, 1), /合并/)
  run('as', e, 'ack', first.id, 2)
  assert.deepEqual(run('as', e, 'inbox'), b.inbox.filter(n => n.role === 'editor'))
})

test('指挥官统一安排动态岗位唤醒，替换作废旧会话，暂停收回自动会话，停止清理所有岗位', () => {
  const { b, run, p, c, manage, join } = team()
  manage('create', 'editor', '编辑')
  const e = join('editor')
  const alarm = ['alarm', 'daily', '09:00', '整理']
  manage('for', 'editor', ...alarm)
  const id = b.alarms[0].id
  for (const sid of [p, e]) {
    assert.throws(() => run('as', sid, ...alarm))
    assert.throws(() => run('as', sid, 'boot', 'on'))
    assert.throws(() => run('as', sid, 'cancel', id))
    assert.throws(() => run('as', sid, 'for', 'editor', 'wake', '越权唤醒'))
    assert.throws(() => run('as', sid, 'for', 'editor', 'limit', '3'))
  }
  for (const action of [alarm, ['boot', 'on'], ['wake', '越权唤醒'], ['limit', '3']]) {
    assert.throws(() => manage('for', 'human', ...action))
  }
  assert.equal(b.alarms.length, 1)
  assert.equal(b.inbox.length, 0)
  manage('for', 'editor', 'cancel', id)
  manage('for', 'editor', 'limit', '3')
  assert.throws(() => manage('for', 'editor', 'limit', '-1'), /限额/)
  assert.equal(b.seats.editor.dailyLimit, 3)
  assert.equal(b.seats.commander.dailyLimit, undefined)
  manage('for', 'editor', 'wake', '核实本次工作')
  assert.equal(b.inbox[0].role, 'editor')
  assert.equal(b.inbox[0].reason, '核实本次工作')
  run('as', e, 'ack', b.inbox[0].id, 1)
  manage('for', 'editor', 'boot', 'on')
  startup(b, now)
  startup(b, now)
  assert.deepEqual(b.inbox.map(n => n.role).sort(), ['commander', 'editor'])
  run('replace', e, 'next', 'model')
  assert.throws(() => sessionRole(b, e), /失效/)
  const auto = b.seats.editor.session!
  auto.leaseUntil = now + 60_000
  manage('task', '校对', '无错字', 'editor')
  run('as', auto.id, 'claim', b.cards[0].id, 1)
  run('pause')
  run('resume')
  assert.throws(() => sessionRole(b, auto.id), /失效/)
  assert.equal(b.cards[0].stage, 'ready')
  assert.equal(sessionRole(b, c), 'commander')
  join('editor')
  run('stop')
  assert.ok(Object.values(b.seats).every(s => !s.session))
  assert.deepEqual(b.inbox, [])
})
