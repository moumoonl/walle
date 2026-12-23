import { organizationView, permissions, has } from './contracts.ts'
import { runPrograms } from './programs.ts'
import { change } from './board.ts'
import type { Board } from './board.ts'
import { panelIndex, roleCards } from './panels.ts'
import { archivedTask } from './task-archive.ts'
import { fullHistory } from './history.ts'
import { currentConsensus, checkNote, publicJSON, teamStatus } from './context.ts'
import { applyDecision, DecisionError, instructions, type Decision } from './decision.ts'
import { appendVersions, captureMemory, MemoryDeliveryError, queueMemory } from './delivery.ts'
import { ensureMember } from './memory.ts'
import { LearningError, learningView, prepareLearning } from './learning.ts'
import { visibleNotes } from './notes.ts'
import { projectBrief } from './information.ts'
import { transact } from './store.ts'
import { activePlan, canWake, notify, startup, tick } from './wake.ts'
import { canRequest, catalog, reserveModel, invokeMetered, settleModel } from './resources/gateway.ts'
import { dispatch, executorActive } from './resources/dispatch.ts'
import { refreshPrograms, offlineRegistry, type ModelFn, type Registry } from './resources/registry.ts'
import { parallelism } from './parallel.ts'
import { schedule, pollInterval, type Running } from './scheduler.ts'

export type WorkOptions = {
  root: string, page: string, start: boolean, now?: () => number,
  work?: ModelFn, resources?: Registry,
  modelName?: string, dailyLimit?: number, signal?: AbortSignal,
  live?: boolean, guideRoot?: string, hostEdit?: boolean, heartbeat?: () => void,
  recovery?: { correctDecisionOnce?: boolean, remindSelfReview?: boolean },
}

function prepare(b: Board, start: boolean, now: number) {
  if (b.paused) return
  if (start) startup(b, now)
  tick(b, now)
  // 只提醒一次。未启动的预留给调度器留出交接时间，执行中的进程必须先退出。
  for (const c of b.cards) {
    if (!c.pendingResource) continue
    const entry=b.resources?.ledger.findLast(row=>row.id===c.pendingResource)
    if (!entry || entry.status!=='reserved' || entry.alertedAt || executorActive(entry.executorPid)) continue
    if (!entry.executorPid && now-Date.parse(entry.at)<90_000) continue
    notify(b,'commander','resource:unknown','委托 #'+c.id+' 未收到结果，先核实外部记录。可用 close_unknown 标为结果未知，不能推断已执行或未执行。编号 '+entry.id,now,'commander')
    entry.alertedAt=new Date(now).toISOString()
  }
  for (const seat of Object.values(b.seats)) {
    const s = seat.session
    if (s?.leaseUntil !== undefined && s.leaseUntil <= now) change(b, ['leave', s.id], now)
  }
}

export class StaleDecision extends Error {}

export type Job = ReturnType<typeof reserveStep>
type Continuation = { role: string, member: string, receipt: string, piRun: string, piStep: number }

// 同岗提醒被合并时需要重读。新来的独立提醒留在收件箱，不能被上一份答复确认。
function unchanged(b: Board, job: Job) {
  return job.inbox.every(old => b.inbox.some(n => n.id === old.id && n.role === job.role && n.count === old.count)) &&
    b.seats[job.role]?.member === job.member && (job.role !== 'commander' || b.staffing?.length === job.staffing)
}

// 只校验实际引用的卡。另一岗位交付时，正在生成的伙伴答复和对其他卡的验收仍然有效。
export function checkReferences(b: Board, job: Job, decision: Decision) {
  const references = ['defer', 'reply', 'use', 'note', 'accept', 'decline', 'assign', 'submit', 'hold', 'release', 'approve', 'reopen']
  function check(id: string) {
    if (!job.revisions.has(id) || job.revisions.get(id) !== b.cards.find(c => String(c.id) === id)?.rev) throw new StaleDecision()
  }
  if (decision.links?.goal !== undefined) check(String(decision.links.goal))
  for (const id of decision.links?.dependsOn ?? []) check(String(id))
  for (const [op, arg, second] of decision.actions) {
    if (references.includes(op)) check(arg)
    if (op === 'evidence' && !second.startsWith('usage:') &&
        (b.cards.some(c=>String(c.id)===second) || !archivedTask(b,Number(second)))) check(second)
  }
  for (const plan of decision.next) {
    const [op, id] = plan[0] === 'for' ? plan.slice(2) : plan
    if (op === 'when') check(id)
  }
}

// 模型计费、运行时完成、看板采纳是三个独立事实，重试也不会抹掉前一次状态。
export function outcome(b: Board, ticket: string, completed: boolean, work: 'saved' | 'failed' | 'stale' | 'waiting_funds') {
  const entry = b.resources?.ledger.findLast(row => row.id === ticket)
  if (!entry) throw Error('缺少工作回合账本记录。')
  entry.runtimeStatus = completed ? 'completed' : 'failed'
  entry.workStatus = work
}

// 伙伴可能休眠很久。除最近活动外，保留上次沟通以来更早的定向消息。
function recentActivity(b: Board, role: string) {
  const rows = role==='partner' && b.archivedCounts?.activity && !b.activity?.some(r=>r.role==='partner')
    ? fullHistory(b).activity : b.activity ?? []
  if (role !== 'partner' || rows.length <= 30) return rows.slice(-30)
  const last = rows.findLastIndex(row => row.role === role)
  const earlier = rows.slice(last + 1, -30).filter(row => row.messages?.some(m => m.to === role))
  return [...earlier, ...rows.slice(-30)]
}

// 历史制度不进入默认上下文。运行交接只带最近几段，完整原文可由记忆入口回查。
export function recentHandoff(text: string, heading: '运行交接' | '交接历史') {
  const start = text.search(new RegExp('^## ' + heading + '\\r?$', 'm'))
  if (start < 0) return ''
  const section = text.slice(start).split(/^## /m)[1].replace(/^.*?\r?\n/, '')
  const recent = section.trim().split(/\r?\n\s*\r?\n/).slice(-5)
  return (heading === '运行交接' ? text.slice(0, start) : '') + '## ' + heading + '\n\n' + recent.join('\n\n')
}

function acquire(b: Board, opts: WorkOptions, reg: Registry, now: number, limit: number, deferred: Set<string>,
  running: ReadonlyMap<string, Running>, humanOnly: boolean, guide: typeof instructions, continuation?: Continuation) {
  // 发布已排队时先收齐在途回执，待办保留给新版本，避免高负载下持续补位。
  if (b.paused || (opts.hostEdit && b.draft?.ready)) return
  // 名额、席位和模型预留在同一事务内检查。等待外部程序的岗位没有会话，但仍在工作。
  const capacity = parallelism(b, reg.maxWorkers)
  const pending = new Set(b.cards.filter(c => c.pendingResource && !(has(b,c.role,'resources') &&
    b.resources?.ledger.findLast(r=>r.id===c.pendingResource)?.alertedAt)).map(c => c.role))
  // 工具刚返回时也检查人类消息，避免自动接续抢走伙伴能用的最后一次模型额度。
  if (continuation && continuation.role !== 'partner' && !b.seats.partner.session && !pending.has('partner') &&
      b.inbox.some(n => n.from === 'human' && canWake(n) && !n.workError) &&
      canRequest(reg, b, 'partner', 'work', now, limit)) return
  const ready = b.inbox.filter(n => {
    const seat = b.seats[n.role]
    if (!seat || seat.session || seat.suspended || pending.has(n.role) || !canWake(n) || n.workError) return false
    if (n.role !== 'partner' && n.role !== 'commander' && !capacity.available) return false
    if (humanOnly && n.from !== 'human') return false
    if (continuation) return n.role === continuation.role && seat.member === continuation.member &&
      n.receipt === continuation.receipt
    if (running.has(n.role) || deferred.has(n.role)) return false
    // 启动同时收到人的目标时，先等伙伴转达，避免指挥官针对空白目标先做一次推理。
    if (n.role === 'commander' && n.alarm === 0 && b.seats.partner.session?.leaseUntil !== undefined &&
        b.inbox.some(other => other.from === 'human' && !other.workError)) return false
    return true
  })
  const next = ready.sort((a, b) => Number(b.from === 'human') - Number(a.from === 'human'))
    .find(n => canRequest(reg, b, n.role, 'work', now, limit))
  if (!next) return
  const role = next.role
  const seat = b.seats[role]
  const runtime = 'pi'
  const inbox = b.inbox.filter(n => canWake(n) && n.role === role && !n.workError)
  let system: string
  try {
    ensureMember(opts.root, seat.member, true)
    system = guide(opts.guideRoot ?? opts.root, role)
  } catch {
    for (const n of inbox) n.workError = { count: n.count, at: now, reason: '岗位说明或该成员的个人记忆无法读取。' }
    return 'blocked' as const
  }
  const correction = inbox.find(n => n.correction)?.correction
  if (correction) {
    system += '\n上次决定未通过校验，整轮已回滚。原因是' + correction.reason +
      '请按当前看板重新判断，只给出必要的有效动作。卡号仅用数字。可省去无关的学习动作和记忆。已有工具回执请直接核对，不要重复调用。'
  }
  change(b, ['join', role, runtime, opts.modelName ?? 'local'], now)
  return reserveStep(b, opts, reg, now, limit, role, system, inbox, continuation?.piRun, continuation?.piStep)
}

export function reserveStep(b: Board, opts: WorkOptions, reg: Registry, now: number, limit: number,
  role: string, system: string, inbox: Board['inbox'], run?: string, step?: number, read?: Map<string, number>) {
  const seat = b.seats[role]
  const s = seat.session!
  const runtime = s.runtime
  const correction = inbox.find(n => n.correction)?.correction
  s.leaseUntil = now + 90_000
  const memory = captureMemory(opts.root, seat.member, true)
  const { active } = checkNote([memory.consensus, memory.knowledge, memory.history].map(doc => doc.text).join('\n\n'))
  const snapshot = {
    role, runtime, member: seat.member, at: new Date(now).toISOString(), duty: seat.duty,
    ...organizationView(b,role),
    sourceRevision: opts.hostEdit && has(b,role,'evolve') ? { draft:b.draft?.version ?? 0, last:b.releases?.at(-1) } : undefined,
    seats: Object.fromEntries(Object.entries(b.seats).map(([id,{playbook,...seat}])=>[id,seat])), staffing: b.staffing,
    cards: reg.model.nativeTools ? b.cards : roleCards(b,role,inbox), activity: recentActivity(b, role),
    boards: reg.model.nativeTools ? undefined : panelIndex(b,role,inbox),
    resources: catalog(reg, b, now, role, limit),
    teamStatus: teamStatus(b, role), budget: { ...b.budget, limit: Number.isFinite(limit) ? limit : null },
    alarms: b.alarms.filter(a => activePlan(a) && (has(b,role,'schedule') || a.role === role)), inbox,
    memory: { consensus: recentHandoff(currentConsensus(memory.consensus.text,b.direction), '运行交接'), rules: active,
      learning: learningView(memory), self: visibleNotes(memory.self.text, 'self'),
      knowledge: visibleNotes(memory.knowledge.text, 'knowledge'), history: recentHandoff(memory.history.text, '交接历史') },
  }
  const request = { mode: 'work' as const, system, payload: reg.model.nativeTools ? '' : publicJSON(snapshot) }
  let revisions: Map<string, number>
  let marks: NonNullable<Board['delivered']>[string] | undefined
  const ticket = reserveModel(reg, b, role, request, now, limit)
  if (!ticket) throw Error('模型额度预留失败。')
  // 账本已为当前推理记了一次。原生工具上下文同步显示该笔，避免最终汇报少算自身请求。
  if (reg.model.nativeTools) {
    const view = projectBrief({ ...snapshot, resources: catalog(reg, b, now, role, limit),
      parallelSource: b.parallel === undefined ? 'default' : 'commander',
      budget: { ...b.budget, limit: Number.isFinite(limit) ? limit : null, includesCurrentRequest: true } }, memory, read, b.delivered?.[seat.member], b)
    request.payload = view.payload
    revisions = view.revisions
    marks = view.marks
  } else revisions = new Map(snapshot.cards.map(c => [String(c.id), c.rev]))
  const entry = b.resources!.ledger.at(-1)!
  if (correction) entry.correctionOf = correction.ticket
  const piRun = entry.piRun = run ?? ticket
  const piStep = entry.piStep = step ?? 1
  return { role, powers:permissions(b,role), member: seat.member, sid: s.id, memory, inbox, staffing: b.staffing?.length, versions: appendVersions(b, memory),
    revisions, marks,
    piRun, piStep, ticket, request }
}

// 模型请求和外部执行均在写锁外。每个 Pi 步骤独立结算、验证快照并提交。
export async function workSweep(opts: WorkOptions) {
  const { root, page, now = Date.now } = opts
  if (opts.work && opts.resources) throw Error('请仅提供模型回调或资源注册表。')
  const dailyLimit = Math.min(opts.dailyLimit ?? Infinity, opts.resources?.callLimit ?? Infinity)
  if (opts.dailyLimit !== undefined && !Number.isSafeInteger(opts.dailyLimit) || dailyLimit < 1) throw Error('每日调用上限必须为正整数。')
  const reg = opts.resources ?? (opts.work && offlineRegistry(opts.work, root))
  if (!reg) throw Error('工作模式需要明确配置模型资源。')
  refreshPrograms(reg)
  reg.disk?.() // 在写事务之外预热磁盘统计。
  const native = reg.model.nativeTools ? await import('./native-work.ts') : undefined
  const guide = native?.nativeInstructions ?? instructions
  const scripted = native ? undefined : await import('./scripted-pi.ts')
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  edit(b => prepare(b, opts.start, now()))
  await runPrograms(root,page,reg,now,dailyLimit)
  const out = { requests: 0, saved: 0, failed: 0, stale: 0, limited: false }
  const deferred = new Set<string>()
  // 在派发而非模型异步返回时计数，并发启动和 Pi 接续共用这一轮的 8 个名额。
  let reserved = 0
  let started = now()
  const take = (running: ReadonlyMap<string, Running>, continuation?: Continuation) => {
    // 常驻模式下后台满一批也能处理新的人类输入。项目硬预算始终在事务内检查。
    const humanOnly = reserved >= 8
    if (humanOnly && (!opts.live || continuation)) return
    while (true) {
      const job = edit(b => acquire(b, opts, reg, now(), dailyLimit, deferred, running, humanOnly, guide, continuation))
      if (job === 'blocked') { out.failed++; continue }
      if (job) reserved++
      return job
    }
  }
  const poll = (running: ReadonlyMap<string, Running>) => {
    opts.heartbeat?.()
    if (!running.size) return
    const at = now()
    // 常驻看门狗在下一批继续调度，不能因为某个岗位仍在等外部程序而让其余岗位停摆。
    if (opts.live && at - started >= pollInterval) {
      started = at
      reserved = 0
    }
    const cancel = edit(b => {
      prepare(b, false, at)
      return [...running].filter(([role, task]) => b.paused || (task.sid && b.seats[role]?.session?.id !== task.sid))
    })
    for (const [, task] of cancel) task.stop.abort()
  }
  await schedule(opts.signal, poll, take, async (first, task, running) => {
    if (native) {
      return native.runSeat(first, task.signal, opts, reg, dailyLimit, out, () => {
        if (!opts.live && reserved >= 8) return false
        reserved++
        return true
      })
    }
    const { role, member, piRun } = first
    let job = first
    let failure = '工作请求失败，请检查模型配置和连接。'
    let parsing = false
    let completed = false
    let committed = false
    const commit = async (decision: Decision) => {
      parsing = false
      failure = '动作、岗位权限、提醒或记忆校验未通过。'
      const { sid } = job
      const tool = edit(b => {
        const at = now()
        const s = b.seats[role]?.session
        if (task.signal.aborted || b.paused || s?.id !== sid || at >= s.leaseUntil! || !unchanged(b, job)) throw new StaleDecision()
        checkReferences(b, job, decision)
        for (const n of job.inbox) change(b, ['as', sid, 'ack', String(n.id), String(n.count)], at)
        const previous = b.staffing?.length ?? 0
        const updates = prepareLearning(b, role, job.memory, decision.actions, decision.memory, at)
        const result = applyDecision(root, b, sid, { ...decision, actions: updates.actions }, at, reg, decision.actions)
        // 仅为刚提交却未安排后续的自办事项提醒一次。是否通过和何时返工仍由指挥官判断。
        if (opts.recovery?.remindSelfReview && role === 'commander' &&
            !b.inbox.some(n => n.role === role && canWake(n)) &&
            !b.alarms.some(a => a.role === role && activePlan(a))) {
          const submitted = decision.actions.filter(([op]) => op === 'submit').map(a => a[1])
          const pending = b.cards.filter(c => c.role === role && c.stage === 'review' && submitted.includes(String(c.id)))
          if (pending.length) notify(b, role, 'self-review', '本席刚提交的卡片仍待验收，请核实是否通过或需返工。卡号 ' +
            pending.map(c => c.id).join('、') + '。无新结论无需重复汇报。', at)
        }
        const simple = !decision.next.length && !decision.memory.consensus &&
          decision.actions.every(([op]) => ['reply', 'report', 'submit', 'hold', 'note'].includes(op))
        failure = '记忆校验未通过，请检查分区、正文和制度格式。'
        queueMemory(root, b, member, job.memory, updates.entries, at, updates.patches, simple ? job.versions : undefined)
        failure = '岗位初始化或本地事务提交失败。'
        for (const row of b.staffing?.slice(previous) ?? []) if (row.action === 'create') ensureMember(root, row.member)
        outcome(b, job.ticket, true, 'saved')
        return result
      })
      committed = true
      task.sid = undefined
      out.saved++
      return tool && 'pending' in tool ? dispatch(root, page, tool, now, true, task.signal) : tool
    }
    try {
      await scripted!.runScriptedPi({
        request: first.request, signal: task.signal, modelName: opts.modelName ?? reg.model.descriptor.name,
        async invoke(input) {
          out.requests++
          failure = '工作请求失败，请检查模型配置和连接。'
          const result = await invokeMetered(reg, job.ticket, input, edit)
          completed = true
          parsing = true
          failure = '请检查返回的 JSON 结构和字段。'
          return result
        },
        commit,
        resume(receipt) {
          if (task.signal.aborted) return
          const next = take(running, { role, member, receipt: receipt.id, piRun, piStep: job.piStep + 1 })
          if (!next) return
          job = next
          task.sid = job.sid
          completed = committed = false
          return next.request
        },
      })
    } catch (err) {
      // 已提交的外部请求不能回滚或自动重发。
      if (committed || err instanceof MemoryDeliveryError) throw err
      if (err instanceof LearningError || err instanceof DecisionError) failure = err.message
      const { sid } = job
      const stale = edit(b => {
        const entry = b.resources?.ledger.findLast(r => r.id === job.ticket)
        if (entry?.status === 'reserved') settleModel(b, job.ticket, 'failed', { input: 0, output: 0 })
        outcome(b, job.ticket, completed, 'stale')
        const s = b.seats[role]?.session
        if (s?.id !== sid) return true
        const at = now()
        change(b, ['leave', sid], at)
        if (entry?.code === 'insufficient_balance') {
          outcome(b, job.ticket, false, 'waiting_funds')
          return 'waiting_funds'
        }
        if (task.signal.aborted || err instanceof StaleDecision || at >= s.leaseUntil! || !unchanged(b, job) ||
            (err instanceof Error && err.message.startsWith('记忆版本冲突'))) return true
        outcome(b, job.ticket, completed, 'failed')
        if (entry) entry.workError = failure
        // 只给已回滚的模型决定一次重写机会。网关失败、存储错误和在途操作不能据此重放。
        const correct = opts.recovery?.correctDecisionOnce && completed &&
          (err instanceof DecisionError || err instanceof LearningError || parsing) &&
          !job.inbox.some(n => n.correction) && canRequest(reg, b, role, 'work', at, dailyLimit)
        for (const n of b.inbox) {
          if (job.inbox.some(old => old.id === n.id && old.count === n.count)) {
            if (correct) n.correction = { ticket: job.ticket, reason: failure }
            else n.workError = { count: n.count, at, reason: failure }
          }
        }
        return false
      })
      if (stale === 'waiting_funds') return
      if (stale) out.stale++
      else out.failed++
      // 常驻时新合并的消息应立即重读，真正失败的提醒已经由 workError 独立拦截。
      if (!opts.live) deferred.add(role)
    }
  })
  await runPrograms(root,page,reg,now,dailyLimit)
  return edit(b => ({ ...out, paused: b.paused, pending: b.inbox.filter(canWake).length,
    limited: !b.paused && b.inbox.some(n => canWake(n) && !n.workError && !b.seats[n.role].session &&
      !b.seats[n.role].suspended && !canRequest(reg, b, n.role, 'work', now(), dailyLimit)),
    errors: b.inbox.filter(n => canWake(n) && n.workError).map(n => ({ role: n.role, id: n.id, reason: n.workError!.reason })) }))
}
