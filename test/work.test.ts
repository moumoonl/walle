import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { change } from '../src/board.ts'
import { transact } from '../src/store.ts'
import { notify } from '../src/wake.ts'
import { workSweep, type WorkOptions } from '../src/work.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-cycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'team')
  execFileSync(process.execPath, [join(import.meta.dirname, '../walle.ts'), 'new', root], { env: {} })
  const page = 'local:memory'
  let time = Date.parse('2026-12-18T10:00:00+08:00')
  const now = () => time
  const opts = { root, page, now, start: false }
  const read = () => transact(root, page, b => b)
  const step = (...args: string[]) => transact(root, page, b => change(b, args, time))
  const run = (work: WorkOptions['work'], extra: Partial<WorkOptions> = {}) => workSweep({ ...opts, work, ...extra })
  const signal = (role: string) => transact(root, page, b => notify(b, role, 'check', '复核', time, 'commander'))
  const cli = (...args: string[]) => execFileSync(process.execPath, [join(root, 'walle.ts'), ...args], { env: {}, encoding: 'utf8' })
  return { root, step, cli, read, run, signal, advance: (n: number) => { time += n } }
}

function decide(actions: unknown[] = [], memory = {}, next: unknown[] = []) {
  return JSON.stringify({ summary: '本轮处理结果', actions, memory, next })
}

test('启用一次纠错后，原决定回滚，重读同一提醒，账本保留失败与纠错关联', async t => {
  const { run, read, step } = fixture(t)
  step('feedback', '现在有什么结果')
  const inputs: string[] = []
  const out = await run(async (guide, input) => {
    const { cards } = JSON.parse(input)
    inputs.push(guide)
    const reply = ['reply', cards[0].id, '已核对']
    return inputs.length === 1
      ? decide([reply, ['conclude', 'X9', '支持', '此段应当回滚']])
      : decide([reply])
  }, { live: true, recovery: { correctDecisionOnce: true } })
  const b = read()
  const ledger = b.resources!.ledger
  assert.equal(out.requests, 2)
  assert.equal(out.saved, 1)
  assert.equal(out.failed, 1)
  assert.match(inputs[1], /整轮已回滚.*试验/)
  assert.equal(b.cards[0].stage, 'done')
  assert.equal(b.cards[0].notes.filter(n => n.action === 'reply').length, 1)
  assert.deepEqual(ledger.map(r => r.workStatus), ['failed', 'saved'])
  assert.match(ledger[0].workError!, /试验/)
  assert.equal(ledger[1].correctionOf, ledger[0].id)
  assert.doesNotMatch(JSON.stringify(b), /此段应当回滚/)
})

test('指挥官误用 report 时返回针对性提示，整轮回滚后由模型重新决定派工', async t => {
  const { run, read } = fixture(t)
  const guides: string[] = []
  const out = await run(async (guide, input) => {
    const { role } = JSON.parse(input)
    if (role !== 'commander') return decide()
    guides.push(guide)
    const plan = [['create', 'proof', '复核'], ['task', '核对', '给出证据', 'proof']]
    if (guides.length === 1) plan.push(['report', '不应直接汇报'])
    return decide(plan)
  }, { live: true, start: true, recovery: { correctDecisionOnce: true } })
  assert.equal(out.failed, 1)
  assert.equal(out.saved, 2)
  assert.match(guides[1], /第 3 项（report）.*无需替换动作/)
  const b = read()
  assert.equal(b.staffing!.length, 1)
  assert.equal(b.cards.length, 1)
  assert.equal(b.cards[0].role, 'proof')
  assert.doesNotMatch(JSON.stringify(b), /不应直接汇报/)
})

test('连续错误只允许一次纠错，不重试网关失败，不突破模型额度', async t => {
  for (const mode of ['invalid', 'limited', 'gateway']) {
    const { run, read, step } = fixture(t)
    step('feedback', '请核对')
    const out = await run(async () => {
      if (mode === 'gateway') throw Error('网络不可用')
      return '{'
    }, { live: true, recovery: { correctDecisionOnce: true }, dailyLimit: mode === 'limited' ? 1 : 8 })
    assert.equal(out.requests, mode === 'invalid' ? 2 : 1)
    assert.ok(read().inbox[0].workError)
    assert.equal((await run(async () => decide())).requests, 0)
  }
})

test('自办卡漏验仅提醒一次，指挥官保留验收决定，已有后续安排时跳过', async t => {
  for (const plan of [false, true]) {
    const { run, read, step } = fixture(t)
    const sid = (step('join', 'commander', 'manual', 'test') as {session: {id: string}}).session.id
    step('as', sid, 'task', '确认合计', '给出数量')
    step('leave', sid)
    const inboxes: string[] = []
    const out = await run(async (_, input) => {
      const { cards, inbox } = JSON.parse(input)
      inboxes.push(JSON.stringify(inbox))
      if (cards[0].stage === 'review') return decide()
      return decide([['submit', cards[0].id, '共 3 份']], {}, plan ? [['daily', '10:30', '复核']] : [])
    }, { live: true, start: true, recovery: { remindSelfReview: true } })
    assert.equal(out.requests, plan ? 1 : 2)
    if (!plan) assert.match(inboxes[1], /self-review/)
    assert.equal(read().cards[0].stage, 'review')
    assert.equal(read().inbox.length, 0)
  }
})

test('新岗位跨会话恢复个人记忆和公共知识，停一周后补醒，其他成员看不到其笔记', async t => {
  const { run, read, advance, signal } = fixture(t)
  const inputs: string[] = []
  const first = await run(async (guide, input) => {
    inputs.push(input)
    const { role, cards } = JSON.parse(input)
    if (role === 'commander' && !cards.length) {
      return decide([['create', 'proof', '核对数字'], ['task', '求和 2+3', '给出算式', 'proof']], {},
        [['boot', 'off'], ['for', 'proof', 'daily', '11:00', '看有无更正'], ['report', 'proof', '等待核对结果']])
    }
    if (role === 'proof') {
      assert.match(guide, /成员/)
      assert.match(input, /核对数字/)
      return decide([['submit', cards[0].id, '2+3=5']], { self: '仅本人标记', knowledge: '本次合计五份' })
    }
    return decide()
  }, { start: true })
  assert.equal(first.saved, 3)
  assert.equal(first.pending, 0)
  assert.deepEqual(inputs.map(input => JSON.parse(input).role), ['commander', 'proof', 'commander'])
  assert.match(JSON.stringify(JSON.parse(inputs[2]).inbox), /等待核对结果/)
  assert.doesNotMatch(inputs[2], /仅本人标记/)
  assert.match(inputs[2], /本次合计五份/)
  const b = read()
  assert.equal(b.seats.proof.member, 'M03')
  assert.equal(b.cards[0].stage, 'review')
  assert.deepEqual(b.alarms.map(a => [a.role, a.trigger.kind]), [['proof', 'daily']])
  assert.doesNotMatch(JSON.stringify(b), /仅本人标记/)
  assert.equal((await run(async () => decide())).requests, 0)
  advance(7 * 86400_000)
  let resumed = ''
  const later = await run(async (_, input) => {
    resumed = input
    return decide([], { history: '已复核' })
  }, { start: true })
  assert.equal(later.saved, 1)
  assert.match(resumed, /仅本人标记/)
  signal('commander')
  const revised = await run(async (_, input) => {
    assert.equal(JSON.parse(input).role, 'commander')
    assert.doesNotMatch(input, /仅本人标记/)
    return decide([], {}, [['for', 'proof', 'cancel', b.alarms[0].id], ['for', 'proof', 'when', b.cards[0].id, 'done', '看验收']])
  })
  assert.equal(revised.saved, 1)
  assert.deepEqual(read().alarms.map(a => [a.role, a.trigger.kind]), [['proof', 'when']])
  signal('commander')
  const roles: string[] = []
  await run(async (_, input) => {
    const { role } = JSON.parse(input)
    roles.push(role)
    return decide(role === 'commander' ? [['approve', b.cards[0].id, '复核通过']] : [])
  })
  assert.deepEqual(roles, ['commander', 'proof'])
  assert.equal(read().alarms.length, 0)
  assert.equal(read().cards[0].stage, 'done')
})

test('重复巡检、人工在岗及日限额不争抢会话，次日从未完提醒继续', async t => {
  const { run, step, signal, advance, read } = fixture(t)
  step('join', 'partner', 'manual', 'local')
  const sid = read().seats.partner.session!.id
  step('wake', 'partner', '复核')
  signal('commander')
  const contexts: string[] = []
  const work = async (_: string, input: string) => {
    contexts.push(input)
    await new Promise(resolve => setImmediate(resolve))
    return decide()
  }
  const results = await Promise.all([run(work), run(work)])
  assert.equal(results[0].saved + results[1].saved, 1)
  assert.equal(contexts.length, 1)
  assert.ok(!contexts[0].includes(sid))
  assert.equal(read().seats.partner.session?.id, sid)
  step('leave', sid)
  assert.equal((await run(work, { dailyLimit: 1 })).limited, true)
  advance(86400_000)
  assert.equal((await run(work, { dailyLimit: 1 })).saved, 1)
  assert.equal(read().inbox.length, 0)
})

test('等待指定成员时跳过零额度岗位，其他人交付或项目重启均不会提前叫醒指挥官', async t => {
  const { run, step, read } = fixture(t)
  const trace: string[] = []
  const work: WorkOptions['work'] = async (_, input) => {
    const { role, cards, inbox } = JSON.parse(input)
    trace.push(role)
    if (!cards.length) {
      return decide([
        ['create', 'proof', '核对'], ['create', 'reader', '摘录'],
        ['task', '确认数字', '注明出处', 'proof'], ['task', '提取标题', '给出标题', 'reader'],
      ], {}, [['for', 'proof', 'limit', 0], ['report', 'proof', '等待核对']])
    }
    if (role === 'commander') {
      assert.match(JSON.stringify(inbox), /等待核对/)
      return decide()
    }
    const card = cards.find((c: {role: string}) => c.role === role)
    return decide([['submit', card.id, '已提交核对结果']])
  }
  assert.equal((await run(work, { start: true })).saved, 2)
  assert.deepEqual(trace, ['commander', 'reader'])
  assert.deepEqual(read().cards.map(c => c.stage), ['ready', 'review'])
  assert.deepEqual(read().inbox.map(n => n.role), ['proof'])
  assert.deepEqual(read().alarms.map(a => a.trigger), [{ kind: 'report', from: 'proof' }])
  assert.equal((await run(work, { start: true })).requests, 0)
  step('join', 'commander', 'manual', 'offline')
  const sid = read().seats.commander.session!.id
  step('as', sid, 'for', 'proof', 'limit', 'off')
  step('leave', sid)
  assert.equal((await run(work)).saved, 2)
  assert.deepEqual(trace, ['commander', 'reader', 'proof', 'commander'])
  assert.deepEqual(read().alarms, [])
  assert.deepEqual(read().inbox, [])
})

test('同轮非法动作全部回滚，错误不含私人正文，显式重试后可处理', async t => {
  const { run, signal, read, root, cli } = fixture(t)
  signal('commander')
  const bad = await run(async () => decide([['create', 'author', '起草'], ['retire', 'partner', '禁止']],
    { self: '不能落盘' }, [['daily', '11:00', '复查']]))
  assert.equal(bad.failed, 1)
  assert.equal(bad.errors[0].reason, 'actions 第 2 项（retire）未通过看板动作校验。')
  assert.deepEqual(Object.keys(read().seats), ['partner', 'commander'])
  assert.ok(!read().seats.commander.session)
  assert.equal(read().alarms.length, 0)
  assert.ok(!existsSync(join(root, 'memory/members/M03')))
  assert.doesNotMatch(readFileSync(join(root, 'memory/members/M02/memory.md'), 'utf8'), /不能落盘/)
  assert.equal((await run(async () => decide())).requests, 0)
  const partner = JSON.parse(cli('join', 'partner', 'manual', 'test')).session.id
  cli('as', partner, 'for', 'commander', 'retry-work')
  assert.equal((await run(async () => '非 JSON 私人资料')).failed, 1)
  assert.doesNotMatch(JSON.stringify(read()), /私人资料|不能落盘/)
  cli('as', partner, 'for', 'commander', 'retry-work')
  cli('leave', partner)
  assert.equal((await run(async () => decide())).saved, 1)
  assert.equal(read().inbox.length, 0)
})

test('失败提示保留原动作序号和阶段，不回显未知操作、目标岗位、上游正文或笔记', async t => {
  const { run, signal, read } = fixture(t)
  const cases = [
    [decide([['observe', 'E1', '假设', '私有假设', '私有理由'], ['私有动词', '私有值']]),
      'actions 第 2 项（未知操作）未通过看板动作校验。'],
    [decide([], {}, [['boot', 'off'], ['for', 'private-role', 'limit', 1]]),
      'next 第 2 项（limit）未通过唤醒计划校验。'],
    [decide([['grant', { detail: '私有值' }]]), 'actions 第 1 项（grant）未通过参数格式校验。'],
    [decide([['use', 1, 'private-tool', 'run', '私有值'], ['note', 1, '私有值']]),
      'actions 第 1 项（use）未通过资源申请校验。'],
    [decide([], { self: '# 私有标题' }), '记忆校验未通过，请检查分区、正文和制度格式。'],
  ]
  for (const [response, expected] of cases) {
    signal('commander')
    const result = await run(async () => response)
    assert.equal(result.failed, 1)
    assert.equal(result.errors[0].reason, expected)
    assert.equal(read().seats.commander.boot, true)
    assert.doesNotMatch(JSON.stringify(read()), /私有|private-/)
  }
})

test('暂停恢复、消息合并和记忆变化使迟到决定失效，保留最新提醒', async t => {
  const { run, step, root, read } = fixture(t)
  step('wake', 'partner', '复核')
  const invalid = () => decide([['report', '过时判断']], { knowledge: '过时判断' })
  const a = await run(async () => {
    step('pause')
    step('resume')
    return invalid()
  })
  assert.equal(a.stale, 1)
  const b = await run(async () => {
    step('wake', 'partner', '复核')
    return invalid()
  })
  assert.equal(b.stale, 1)
  assert.equal(read().inbox[0].count, 2)
  const notes = join(root, 'memory/organization/knowledge.md')
  const c = await run(async () => {
    appendFileSync(notes, '\n新事实\n')
    return invalid()
  })
  assert.equal(c.stale, 1)
  assert.doesNotMatch(readFileSync(notes, 'utf8'), /过时判断/)
  assert.doesNotMatch(JSON.stringify(read()), /过时判断/)
  assert.equal((await run(async (_, input) => {
    assert.match(input, /新事实/)
    return decide([['report', '更新后的判断']])
  })).saved, 1)
  assert.equal(read().activity?.length, 1)
})

test('失联的自动会话过期后重新接手，原请求无法重复提交', async t => {
  const { run, step, advance, read } = fixture(t)
  step('wake', 'partner', '复核')
  const original = await run(async () => {
    advance(91_000)
    const replacement = await run(async () => decide([['report', '新会话处理']]))
    assert.equal(replacement.saved, 1)
    return decide([['report', '迟到副本']])
  })
  assert.equal(original.stale, 1)
  assert.deepEqual(read().activity?.map(r => r.report), ['新会话处理'])
})

test('指挥官显式继续处理自办目标，同批两条消息交给伙伴一次汇报', async t => {
  const { run, read, step } = fixture(t)
  step('feedback', '请核对两份记录')
  const trace: string[] = []
  const messages: string[] = []
  const work: WorkOptions['work'] = async (_, input) => {
    const { role, cards, activity } = JSON.parse(input)
    const goal = cards[1]
    trace.push(role + '/' + (goal?.stage ?? 'feedback'))
    if (!goal) return decide([['reply', cards[0].id, '收到'], ['suggest', '核对', '列出差异', '人希望比较']])
    if (role === 'partner') {
      for (const row of activity) {
        for (const m of row.messages ?? []) if (m.to === 'partner') messages.push(m.text)
      }
      return decide([['report', '已核对']])
    }
    if (goal.stage === 'suggested') return decide([['accept', goal.id, '自己处理']], {}, [['continue', '核对原文']])
    if (goal.stage === 'ready') return decide([['submit', goal.id, '记录一致']], {}, [['continue', '检查结果']])
    return decide([['approve', goal.id, '复核完成'], ['tell', 'partner', '第一条'], ['tell', 'partner', '第二条']])
  }
  const result = await run(work)
  assert.equal(result.failed, 0)
  assert.deepEqual(trace, ['partner/feedback', 'commander/suggested', 'commander/ready', 'commander/review', 'partner/done'])
  assert.deepEqual(messages, ['第一条', '第二条'])
  assert.deepEqual(read().activity?.at(-2)?.messages, [{ to: 'partner', text: '第一条' }, { to: 'partner', text: '第二条' }])
  assert.equal(read().activity?.at(-1)?.report, '已核对')
  assert.equal((await run(work)).requests, 0)
  assert.equal(read().inbox.length, 0)
})

test('伙伴与指挥官可双向交接，额度用尽后保留未接手的消息，次日处理后休眠', async t => {
  const { run, step, read, advance } = fixture(t)
  step('wake', 'partner', '复核本周安排')
  const roles: string[] = []
  const work: WorkOptions['work'] = async (_, input) => {
    const { role, inbox } = JSON.parse(input)
    roles.push(role)
    const reason = JSON.stringify(inbox)
    if (role === 'partner' && reason.includes('复核本周安排')) return decide([['tell', 'commander', '请说明排期']])
    if (role === 'commander' && reason.includes('请说明排期')) return decide([], {}, [['for', 'partner', 'wake', '请确认优先级']])
    if (role === 'partner' && reason.includes('请确认优先级')) return decide([['tell', 'commander', '先校对再汇总']])
    if (role === 'commander' && reason.includes('先校对再汇总')) return decide([['tell', 'partner', '已记录顺序']])
    if (role === 'partner' && reason.includes('已记录顺序')) return decide([['report', '排期已确认']])
    throw Error('收到意料之外的交接')
  }
  const first = await run(work, { dailyLimit: 3 })
  assert.equal(first.saved, 3)
  assert.equal(first.limited, true)
  assert.deepEqual(roles, ['partner', 'commander', 'partner'])
  assert.deepEqual(read().inbox.map(n => n.role), ['commander'])
  assert.equal((await run(work, { dailyLimit: 3 })).requests, 0)
  advance(86_400_000)
  const second = await run(work, { dailyLimit: 3 })
  assert.equal(second.saved, 2)
  assert.deepEqual(roles, ['partner', 'commander', 'partner', 'commander', 'partner'])
  assert.equal(read().activity?.at(-1)?.report, '排期已确认')
  assert.deepEqual(read().inbox, [])
  assert.equal((await run(work, { dailyLimit: 3 })).requests, 0)
})

test('指挥官未安排继续时，自办卡原地待办，项目重启也不额外唤醒', async t => {
  const { run, read } = fixture(t)
  const first = await run(async () => decide([['task', '起草周报', '列出主要成果']], {}, [['boot', 'off']]), { start: true })
  assert.equal(first.saved, 1)
  assert.equal(first.pending, 0)
  assert.equal(read().cards[0].stage, 'ready')
  assert.equal((await run(async () => decide(), { start: true })).requests, 0)
  assert.equal(read().activity?.length, 1)
})

test('执行岗不能直接发消息，留言和挂起只更新看板，正式交付才唤醒指挥官', async t => {
  const { run, read, signal } = fixture(t)
  const first = await run(async (_, input) => {
    if (JSON.parse(input).role === 'commander') {
      return decide([['create', 'editor', '校对'], ['task', '核对报表', '核对总计', 'editor']])
    }
    return decide([['tell', 'commander', '越权通知']])
  }, { start: true })
  assert.equal(first.saved, 1)
  assert.equal(first.failed, 1)
  assert.deepEqual(read().inbox.map(n => n.role), ['editor'])
  assert.doesNotMatch(JSON.stringify(read()), /越权通知/)
  signal('commander')
  const id = read().cards[0].id
  const paused = await run(async (_, input) => JSON.parse(input).role === 'commander'
    ? decide([], {}, [['for', 'editor', 'retry-work']])
    : decide([['note', id, '缺原件'], ['hold', id, '待补充']]))
  assert.equal(paused.saved, 2)
  assert.equal(read().cards[0].stage, 'waiting')
  assert.deepEqual(read().inbox, [])
  assert.equal((await run(async () => decide())).requests, 0)
  signal('commander')
  const trace: string[] = []
  const finished = await run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    trace.push(role)
    if (role === 'editor') return decide([['release', id, '已补齐'], ['submit', id, '表中两项共五份']])
    if (cards[0].stage === 'waiting') return decide([], {}, [['for', 'editor', 'wake', '已补齐原件']])
    return decide([['approve', id, '核对一致']])
  })
  assert.equal(finished.saved, 3)
  assert.deepEqual(trace, ['commander', 'editor', 'commander'])
  assert.equal(read().cards[0].stage, 'done')
  assert.deepEqual(read().inbox, [])
})

test('伙伴和动态岗位不得自行设定唤醒条件，越权计划使本轮动作一并回滚', async t => {
  const { run, step, read } = fixture(t)
  step('feedback', '说明进度')
  const card = read().cards[0]
  const first = await run(async () => decide([['reply', card.id, '新进度']], {}, [['daily', '11:00', '自行唤醒']]))
  assert.equal(first.failed, 1)
  assert.equal(read().cards[0].stage, 'ready')
  assert.equal(read().alarms.length, 0)
  const next = await run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    if (role === 'commander') return decide([['create', 'proof', '查错'], ['task', '核对内容', '有结论', 'proof']])
    return decide([['submit', cards[1].id, '核对完成']], {}, [['continue', '再试一轮']])
  }, { start: true })
  assert.equal(next.saved, 1)
  assert.equal(next.failed, 1)
  assert.equal(read().cards[1].stage, 'ready')
  assert.deepEqual(read().inbox.filter(n => n.workError).map(n => n.role).sort(), ['partner', 'proof'])
})

test('两个独立岗位并发提交本席事项时各自仅提交一次', async t => {
  const { run, step, read, cli } = fixture(t)
  const sid = JSON.parse(cli('join', 'commander', 'manual', 'offline')).session.id
  for (const name of ['red', 'blue']) {
    cli('as', sid, 'create', name, '核对' + name)
    cli('as', sid, 'task', name, '提供文本', name)
  }
  const work = async (_: string, input: string) => {
    const { role, cards } = JSON.parse(input)
    await new Promise(resolve => setImmediate(resolve))
    return decide([['submit', cards.find((c: {role: string}) => c.role === role).id, '核对结果']], { self: '已核对' })
  }
  const phases = await Promise.all([run(work), run(work)])
  assert.equal(phases[0].saved + phases[1].saved, 2)
  assert.equal(phases[0].requests + phases[1].requests, 2)
  assert.deepEqual(read().cards.map(c => c.stage), ['review', 'review'])
  assert.equal(read().inbox[0].role, 'commander')
  step('leave', sid)
})

test('伙伴的答复与验收分开，指挥官不能代替伙伴关闭或重开对话', t => {
  const { step, read } = fixture(t)
  step('feedback', '目前进展如何')
  const id = String(read().cards[0].id)
  step('join', 'partner', 'manual', 'test')
  step('join', 'commander', 'manual', 'test')
  const p = read().seats.partner.session!.id
  const c = read().seats.commander.session!.id
  assert.throws(() => step('as', p, 'claim', id, '1'), /回复/)
  assert.throws(() => step('as', c, 'approve', id, '1', '代验收'), /回复/)
  step('as', p, 'reply', id, '1', '核实中')
  assert.throws(() => step('as', c, 'reopen', id, '2', '重开'), /回复/)
})

test('指挥官次日接续，人的反馈只唤醒伙伴，形成建议后才触发指挥官的订阅', async t => {
  const { run, advance, read, step } = fixture(t)
  const start = await run(async () => decide([], {}, [['continue', '仍需复核']]), { start: true, dailyLimit: 2 })
  assert.equal(start.limited, true)
  assert.equal(start.saved, 2)
  assert.equal(read().inbox.length, 1)
  advance(86_400_000)
  await run(async () => decide([], {}, [['on', 'proposal', '核对伙伴的建议']]))
  const alarm = read().alarms[0]
  step('feedback', '有补充')
  assert.deepEqual(read().inbox.map(n => n.role), ['partner'])
  const later = await run(async (_, input) => {
    const { role, cards, inbox } = JSON.parse(input)
    if (role === 'partner') return decide([['reply', cards[0].id, '收到'], ['suggest', '核对资料', '注明依据', '补充材料']])
    assert.match(JSON.stringify(inbox), /核对伙伴的建议/)
    return decide([], {}, [['cancel', alarm.id]])
  })
  assert.equal(later.saved, 2)
  assert.equal(read().alarms.length, 0)
})

test('旧看板残留的跨层订阅不会因人工反馈直接唤醒指挥官', async t => {
  const { root, step, run, read } = fixture(t)
  transact(root, 'local:memory', b => {
    b.alarms.push({ id: ++b.sequence, role: 'commander', reason: '旧版订阅', trigger: { kind: 'on', event: 'feedback' } })
  })
  step('feedback', '还有哪些事项需要我决定')
  assert.deepEqual(read().inbox.map(n => [n.from, n.role]), [['human', 'partner']])
  const result = await run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    assert.equal(role, 'partner')
    return decide([['reply', cards[0].id, '暂无需要决定的事项']])
  })
  assert.equal(result.saved, 1)
  assert.deepEqual(read().inbox, [])
})

test('长时间休眠后伙伴可读到上次沟通以来较早的指挥官留言', async t => {
  const { root, step, run } = fixture(t)
  transact(root, 'local:memory', b => {
    const log = b.activity ??= []
    const activity = { role: 'commander', member: 'M02', at: '2026-12-18T00:00:00Z', summary: '公开记录' }
    log.push({ ...activity, messages: [{ to: 'partner', text: '稍后请核对预算' }] })
    for (let i = 0; i < 32; i++) log.push(activity)
  })
  assert.equal((await run(async () => decide())).requests, 0)
  step('wake', 'partner')
  let context = ''
  await run(async (_, input) => {
    context = input
    return decide()
  })
  assert.match(context, /稍后请核对预算/)
})
