import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { change, emptyBoard } from '../src/board.ts'
import { applyDecision, parseDecision } from '../src/decision.ts'
import { available, reserve } from '../src/limits.ts'
import { transact } from '../src/store.ts'
import { sweep } from '../src/sweep.ts'
import { canWake, startup } from '../src/wake.ts'
import { workSweep } from '../src/work.ts'

const now = Date.parse('2026-12-18T09:00:00+08:00')
const day = 86_400_000
function setup() {
  const b = emptyBoard()
  const run = (...args: string[]) => change(b, args, now)
  const enter = (role: string) => {
    run('join', role, 'test', 'offline')
    return b.seats[role].session!.id
  }
  const c = enter('commander')
  const p = enter('partner')
  const cmd = (...args: string[]) => run('as', c, ...args)
  cmd('create', 'proof', '核对数字')
  const w = enter('proof')
  return { b, run, cmd, c, w, p }
}

test('只有指挥官能管理计划和限额，for 不得绕过职责边界', () => {
  const { b, run, cmd, p, w } = setup()
  for (const operation of [
    ['boot', 'on'], ['limit', '2'], ['wake', '值班'], ['alarm', 'daily', '10:00', '复核'],
    ['cancel', '1'], ['for', 'proof', 'wake', '复核'],
  ]) {
    for (const sid of [w, p]) {
      assert.throws(() => run('as', sid, ...operation))
      if (operation[0] !== 'wake') assert.throws(() => run('as', sid, 'for', 'commander', ...operation))
    }
    assert.throws(() => cmd('for', 'human', ...operation))
  }
  assert.throws(() => cmd('for', 'proof', 'task', '标题', '条件'))
  assert.throws(() => cmd('for', 'proof', 'limit', '-1'))
  assert.throws(() => cmd('for', 'proof', 'alarm', 'report', 'proof', '越权'))
  for (const target of ['human', 'commander', 'proof']) assert.throws(() => run('wake', target))
  assert.deepEqual([b.cards, b.inbox, b.alarms], [[], [], []])
  for (const sid of [w, p]) {
    const d = parseDecision(JSON.stringify({ summary: '不要越权', memory: {}, actions: [], next: [['continue', '越权']] }))
    assert.throws(() => applyDecision('', b, sid, d, now))
  }
})

test('伙伴只能联系指挥官，指挥官能联系其他岗位，执行岗不能发消息或直接唤醒任何席位', () => {
  const { b, run, p, c, w } = setup()
  const recipients = () => b.inbox.filter(canWake).map(n => n.role)
  for (const [sender, allowed] of [[p, ['commander']], [c, ['partner', 'proof']], [w, []]] as const) {
    for (const target of ['partner', 'commander', 'proof', 'human']) {
      const mayTell = allowed.some(role => role === target)
      const automated = structuredClone(b)
      const decision = parseDecision(JSON.stringify({
        summary: '传达复核请求', actions: [['tell', target, '请复核']], memory: {}, next: [],
      }))
      const sendAsAgent = () => applyDecision('', automated, sender, decision, now)
      if (mayTell) {
        sendAsAgent()
        assert.deepEqual(automated.inbox.filter(canWake).map(n => n.role), [target])
      } else assert.throws(sendAsAgent)
      for (const action of [['tell', target, '请复核'], ['for', target, 'wake', '请复核']]) {
        const send = () => run('as', sender, ...action)
        const selfWake = sender === c && target === 'commander' && action[0] === 'for'
        if (selfWake || mayTell) {
          send()
          assert.deepEqual(recipients(), [target])
          const n = b.inbox[0]
          run('as', b.seats[target].session!.id, 'ack', String(n.id), String(n.count))
        } else assert.throws(send)
        assert.equal(b.inbox.length, 0)
      }
    }
  }
  run('as', p, 'suggest', '核对台账', '依据充分', '发现差异')
  assert.deepEqual(recipients(), ['commander'])
})

test('旧反馈和建议订阅不能越过伙伴与指挥官，新订阅须指定正确岗位', () => {
  const { b, cmd, run, p } = setup()
  for (const target of ['commander', 'proof']) {
    assert.throws(() => cmd('for', target, 'alarm', 'on', 'feedback', '越级'))
  }
  for (const target of ['partner', 'proof']) {
    assert.throws(() => cmd('for', target, 'alarm', 'on', 'proposal', '越级'))
    b.alarms.push({ id: ++b.sequence, role: target, trigger: { kind: 'on', event: 'proposal' }, reason: '旧建议订阅' })
  }
  cmd('for', 'partner', 'alarm', 'on', 'feedback', '新反馈')
  cmd('alarm', 'on', 'proposal', '新建议')
  run('feedback', '请核对台账')
  assert.deepEqual(b.inbox.filter(canWake).map(n => n.role), ['partner'])
  run('as', p, 'suggest', '复核台账', '依据充分', '收到委托')
  assert.deepEqual(b.inbox.filter(canWake).map(n => n.role).sort(), ['commander', 'partner'])
})

test('状态和事件订阅也检查实际来源，执行岗的留言与搁置不唤醒其他岗位', () => {
  const { b, cmd, run, w } = setup()
  cmd('task', '核对合计', '列出明细', 'proof')
  const item = b.cards[0]
  const id = String(item.id)
  const task = (action: string, ...extra: string[]) => run('as', w, action, id, String(item.rev), ...extra)
  run('as', w, 'ack', String(b.inbox[0].id), '1')
  cmd('alarm', 'on', 'message', '查看留言')
  cmd('alarm', 'when', id, 'waiting', '检查受阻原因')
  cmd('for', 'partner', 'alarm', 'when', id, 'review', '查看提交')
  cmd('for', 'partner', 'alarm', 'when', id, 'done', '查看验收')
  task('claim')
  task('note', '正在核对')
  task('hold', '缺少明细')
  run('tick')
  assert.equal(b.inbox.filter(canWake).length, 0)
  task('release', '明细已齐')
  task('claim')
  task('submit', '核对通过')
  assert.deepEqual(b.inbox.filter(canWake).map(n => n.role), ['commander'])
  cmd('approve', id, String(item.rev), '通过')
  assert.deepEqual(b.inbox.filter(canWake).filter(n => n.role === 'partner').map(n => n.reason), ['查看验收'])
})

test('指挥官可为伙伴和动态岗位撤销、改期、立即唤醒和设置启动计划，重启不重复投递', () => {
  for (const target of ['partner', 'proof']) {
    const { b, cmd } = setup()
    cmd('boot', 'off')
    cmd('for', target, 'boot', 'on')
    cmd('for', target, 'alarm', 'daily', '10:00', '旧日程')
    cmd('for', target, 'cancel', String(b.alarms[0].id))
    cmd('for', target, 'alarm', 'at', '2026-12-19T09:00+08:00', '新安排')
    cmd('for', target, 'wake', '即刻复核')
    assert.deepEqual(b.inbox.filter(canWake).map(n => n.role), [target])
    const reopened = structuredClone(b)
    for (let i = 0; i < 2; i++) {
      change(reopened, ['tick'], now + day)
      startup(reopened, now + day)
    }
    const notices = reopened.inbox.filter(canWake)
    assert.deepEqual(notices.map(n => n.role), [target, target, target])
    assert.deepEqual(notices.slice(0, 2).map(n => n.reason), ['即刻复核', '新安排'])
    assert.ok(notices.every(n => n.count === 1))
    assert.deepEqual(reopened.alarms, [])
  }
})

test('按岗限额和全局上限同时生效，撤销限额不重置已用次数', () => {
  const { b, cmd } = setup()
  cmd('for', 'proof', 'limit', '1')
  assert.throws(() => cmd('for','partner','limit','0'),/共享/)
  b.seats.partner.dailyLimit = 0 // 旧看板字段不得切断伙伴
  assert.equal(reserve(b, 'proof', now, 3), true)
  assert.equal(reserve(b, 'proof', now, 3), false)
  assert.equal(reserve(b, 'partner', now, 3), true)
  assert.equal(reserve(b, 'partner', now, 3), true)
  cmd('for', 'proof', 'limit', 'off')
  assert.equal(reserve(b, 'proof', now, 3), false)
  assert.equal(reserve(b, 'partner', now, 3), false)
  cmd('limit', '100')
  assert.equal(reserve(b, 'commander', now, 3), false)
  assert.equal(b.budget?.calls, 3)
  assert.equal(available(b, 'commander', now + day, 3), true)
  assert.equal(reserve(b, 'commander', now + day, 3), true)
  assert.equal(b.budget?.calls, 1)
  assert.equal(reserve(b,'proof',now + day,3),true)
})

test('旧伙伴启动偏好、订阅、收件箱和待办不会触发工作或简报', async t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-control-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const opts = { root, page: 'local', start: true, now: () => now }
  transact(root, opts.page, b => {
    b.seats.commander.boot = false
    b.seats.partner.boot = true
    change(b, ['feedback', '旧的反馈卡'], now)
    b.inbox = [{ id: ++b.sequence, role: 'partner', alarm: -1, cause: '旧版', count: 1,
      reason: '旧版未读提醒', created: new Date(now).toISOString() }]
    b.alarms.push({ id: ++b.sequence, role: 'partner', reason: '旧定时器', trigger: { kind: 'at', due: now } })
  })
  const never = async () => { throw Error('不可唤醒') }
  const brief = await sweep({ ...opts, model: never })
  assert.equal(brief.requests, 0)
  const work = await workSweep({ ...opts, work: never })
  assert.equal(work.requests, 0)
  assert.equal(work.pending, 0)
  assert.equal(transact(root, opts.page, b => b.cards[0].notes[0].text), '旧的反馈卡')
})

test('旧伙伴计划不阻止归档，连续人工请求保留两份原因', () => {
  const { b, cmd, run, p } = setup()
  run('feedback', '第一次询问')
  const id = b.cards[0].id
  run('as', p, 'reply', String(id), '1', '已核对')
  b.alarms.push({ id: ++b.sequence, role: 'partner', reason: '旧提醒', trigger: { kind: 'when', card: id, stage: 'ready' } })
  cmd('file', String(id), '2', '已保留答复')
  assert.deepEqual(b.cards, [])
  run('wake', 'partner', '汇报成本')
  run('wake', 'partner', '汇报人员')
  assert.match(b.inbox[0].reason, /汇报成本\n汇报人员/)
})

test('简报按岗位限流，达到上限的提醒仍在队列里', async t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-brief-limit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const page = 'local'
  const { b, cmd } = setup()
  cmd('for', 'proof', 'limit', '0')
  cmd('for', 'proof', 'wake', '核对')
  cmd('wake', '复核')
  transact(root, page, board => Object.assign(board, b))
  const roles: string[] = []
  const result = await sweep({ root, page, start: false, now: () => now, model: async (_, payload) => {
    roles.push(JSON.parse(payload).role)
    return '完成简报'
  } })
  assert.equal(result.limited, true)
  assert.deepEqual(roles, ['commander'])
  assert.equal(transact(root, page, x => x.inbox.find(n => n.role === 'proof')?.briefing), undefined)
})

test('失败重试遵循相同的唤醒方向，不能以重试为由越级联系', () => {
  const { b, run, cmd, p, w } = setup()
  run('wake', 'partner', '核对进展')
  run('as', p, 'tell', 'commander', '核对安排')
  cmd('for', 'proof', 'wake', '核对明细')
  for (const n of b.inbox) n.workError = { count: n.count, reason: '待核实', at: now }
  for (const target of ['commander', 'proof']) assert.throws(() => run('retry-work', target))
  assert.throws(() => run('as', p, 'for', 'proof', 'retry-work'))
  for (const target of ['commander', 'partner', 'proof']) {
    assert.throws(() => run('as', w, 'for', target, 'retry-work'))
  }
  assert.equal(b.inbox.filter(n => n.workError).length, 3)
  run('retry-work', 'partner')
  run('as', p, 'for', 'commander', 'retry-work')
  cmd('for', 'proof', 'retry-work')
  assert.equal(b.inbox.filter(n => n.workError).length, 0)
  assert.equal(b.inbox.length, 3)
})
