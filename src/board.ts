import { containsCredential, credentialHint, stagePublication } from './communication.ts'
import { requirePower, retireReceiver, setContract, type Contract } from './contracts.ts'
import { publish, type Automation, type EventJob } from './events.ts'
import { fullHistory } from './history.ts'
import { taskArchive } from './task-archive.ts'
import { allocate, clearGrants } from './resources/policy.ts'
import { catalog, useTool } from './resources/gateway.ts'
import { createRegistry, type Registry } from './resources/registry.ts'
import type { Receipt, ResourceState } from './resources/types.ts'
import { randomUUID } from 'node:crypto'
import { acknowledge, canWake, cancel, clearDeferral, deferCard, handIn, mayWake, notify, requestPartner, schedule, signal, tick } from './wake.ts'
import type { Alarm, Notice, Signal } from './wake.ts'
import { parallelism } from './parallel.ts'

export type Role = string
const fixed = (role: Role) => role === 'partner' || role === 'commander'
export function roleOf(value: string, b?: Board): Role {
  if (value === 'human' || !(b ? Object.hasOwn(b.seats, value) : fixed(value))) throw Error('席位不存在。请先核对当前岗位。')
  return value
}

export const stages = ['suggested', 'ready', 'active', 'waiting', 'review', 'done', 'declined'] as const
export type Stage = typeof stages[number]
type Session = { id: string, runtime: string, model: string, started: string, leaseUntil?: number }
type Seat = {
  member: string, boot: boolean, bootBy?: Role, session?: Session, duty?: string,
  dailyLimit?: number, suspended?: true, contract?: Contract
  playbook?: { revision: number, text: string, at: string, by: string }
}
type Card = {
  panels?: import('./panels.ts').PanelLinks
  goal?: number, dependsOn?: number[]
  id: number, rev: number, kind: 'suggestion' | 'trial' | 'task', role: Role, stage: Stage,
  title: string, criteria: string, stageBy?: Role, owner?: string, retired?: boolean,
  deferred?: { reason: string, until?: string, alarm?: number }
  pendingResource?: string, receipts?: Receipt[]
  notes: { at: string, by: string, action: string, text: string, signalId?: number, improvement?: string }[]
}

export type Board = {
  capabilities?: import('./capabilities.ts').Capability[]
  panels?: import('./panels.ts').Panels
  archivedCounts?: Partial<Record<'activity'|'toolLog'|'ledger'|'roleArchives'|'tasks', number>>
  // 仅纯内存调用保留此字段。事务内的原件单独存放在 task_archive 表。
  taskHistory?: import('./task-archive.ts').ArchiveRow[]
  sequence: number, paused: boolean, seats: Record<Role, Seat>, cards: Card[],
  stopped?: boolean
  draft?: import('./source.ts').Draft
  retainBuilds?: number
  releases?: { version:number, at:string, files:string[], reason:string, build:string, status:string, by?:string, authors?:Record<string,string[]>, failedAt?:string }[]
  direction?: {
    goal: string, value: string, resources: string, boundaries: string, risks: string, at: string
    environment?: string, feedback?: string, reportFocus?: string
  }
  contractHistory?: Contract[]
  roleArchives?: { at: string, role: Role, member: string, duty?: string, reason: string,
    playbook?: Seat['playbook'], programs: Automation[] }[]
  programs?: Automation[]
  events?: EventJob[]
  lastPulse?: number
  programLog?: { name: string, version: number, at: string, event: string, status: string, detail?: string }[]
  operating?: { dailyTokens?: number, maxWorkers: number }
  parallel?: number
  parallelHistory?: (
    | { at: string, by: string, action: 'parallel', previous: number, requested: number, max: number }
    | { at: string, by: string, action: 'suspend' | 'resume', role: Role, member: string }
  )[]
  alarms: Alarm[], inbox: Notice[],
  budget?: { day: string, calls: number, byRole?: Record<Role, number> }
  resources?: ResourceState
  memberFloor?: number
  feedbackSequence?: number
  // 仅记录成功送达的公开版本，不代表成员确认、处理或验收。
  delivered?: Record<string, { cards: Record<string, number>, documents: Record<string, string> }>
  // 仅保存公共笔记连续追加前后的版本号，不在看板复制正文。
  appends?: Partial<Record<'knowledge' | 'history' | 'consensus', { base: string, head: string }>>
  staffing?: {
    at: string, by: string, action: 'create' | 'revise' | 'retire' | 'appoint', role: Role,
    member: string, duty?: string, previous?: string, reason?: string
  }[]
  toolLog?: { at: string, role: Role, member: string, name: string, ok: boolean, summary: string,
    run: string, step: number, index: number, receipt?: string }[]
  activity?: { at: string, role: Role, member: string, summary: string, report?: string, messages?: { to: Role, text: string }[] }[]
}

// 单调序号区分同一毫秒内的反馈。看板清理已完成卡片后也不会回退。
function feedbackId(b: Board) {
  return b.feedbackSequence = (b.feedbackSequence ?? 0) + 1
}

// 即时工具与异步资源共用回执序号和版本规则，普通留言不能替代回执。
export function attachReceipt(b: Board, card: Board['cards'][number], receipt: Receipt) {
  receipt.signalId = feedbackId(b)
  card.receipts ??= []
  card.receipts.push(receipt)
  card.rev++
  publish(b,'receipt',card.role,Date.parse(receipt.at),{card:card.id,rev:card.rev,receipt:receipt.id,
    status:receipt.status,resource:receipt.resource,capability:receipt.capability,code:receipt.code})
}

export function emptyBoard(): Board {
  return {
    sequence: 0, paused: false, seats: {
      partner: { member: 'M01', boot: false },
      commander: { member: 'M02', boot: true },
    },
    cards: [], alarms: [], inbox: [],
  }
}

function requireArgs(values: string[], n: number) {
  if (values.length !== n || values.some(x => !x.trim())) throw Error('参数不完整或多余。请查看 --help。')
}
export function sessionRole(b: Board, sid: string): Role {
  for (const [role, seat] of Object.entries(b.seats)) {
    if (sid && sid === seat.session?.id) return role
  }
  throw Error('会话未知或已失效。请重新接手。')
}

// 自动任职不复用离任者编号。原成员可由人通过 appoint 明确任命回来。
function newMember(b: Board) {
  let last = Math.max(2, b.memberFloor ?? 0)
  const remember = (id?: string) => {
    if (id && /^M\d{2,8}$/.test(id)) last = Math.max(last, Number(id.slice(1)))
  }
  for (const seat of Object.values(b.seats)) remember(seat.member)
  for (const entry of b.staffing ?? []) {
    remember(entry.member)
    remember(entry.previous)
  }
  for (const card of b.cards) for (const note of card.notes) remember(note.by)
  if (last >= 99_999_999) throw Error('成员编号已用尽。')
  b.memberFloor = last + 1
  return 'M' + String(b.memberFloor).padStart(2, '0')
}

function requireNoPendingResource(b: Board, role: Role) {
  if (b.cards.some(c => c.role === role && c.pendingResource)) throw Error('该岗位有在途资源请求，请先核实结果。')
}

// 撤岗后只留下可查阅的资料。旧程序不能因岗位同名、事件重放或故障回退而自行生效。
function archiveRole(b: Board, role: Role, reason: string, at: string) {
  const { member, duty, playbook } = b.seats[role]
  const programs: Automation[] = []
  for (const p of b.programs ?? []) {
    const saved: Automation = { name: p.name, version: p.version }
    for (const field of ['current', 'previous', 'failed'] as const) {
      if (p[field]?.role !== role) continue
      saved[field] = p[field]
      delete p[field]
    }
    if (saved.current) {
      p.version++
      delete p.verified
      p.fault = '部署岗位已撤销，原程序已归档。'
    }
    if (saved.current || saved.previous || saved.failed) programs.push(saved)
  }
  ;(b.roleArchives ??= []).push({ at, role, member, duty, reason, playbook, programs })
  retireReceiver(b, role, at)
}

// 索引按条翻页，指定岗位后按字符读取原文。仅含共享手册与程序，不含成员私有笔记。
export function roleArchive(b: Board, role?: string, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('档案偏移须为非负整数。')
  const all = fullHistory(b).roleArchives.slice().reverse()
  if (!role) {
    const entries = all.slice(offset, offset + 20).map(({ at, role, member, duty, reason, playbook, programs }) =>
      ({ at, role, member, duty, reason, revision: playbook?.revision, programs: programs.map(p => p.name) }))
    return { entries, next: offset + 20 < all.length ? offset + 20 : undefined }
  }
  const data = JSON.stringify(all.filter(row => row.role === role))
  return { role, text: data.slice(offset, offset + 6000), next: offset + 6000 < data.length ? offset + 6000 : undefined }
}

function staff(b: Board, action: 'create' | 'revise' | 'retire', role: Role, text: string, by: string, at: string) {
  if (fixed(role)) throw Error('两个固定岗位不可改动。')
  if (action === 'create') {
    // owner / session 是公开视图脱敏时处理的保留字段。
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(role) || Object.hasOwn(Object.prototype, role) ||
        role === 'human' || role === 'owner' || role === 'session') throw Error('岗位标识无效或保留，请使用小写字母开头的短标识。')
    if (Object.hasOwn(b.seats, role)) throw Error('岗位已存在。')
    b.seats[role] = { member: newMember(b), boot: false, duty: text }
  } else {
    const seat = b.seats[roleOf(role, b)]
    if (seat.session) throw Error('先交回在岗会话，再变更岗位。')
    requireNoPendingResource(b, role)
    if (action === 'revise') seat.duty = text
    if (action === 'retire') {
      if (b.cards.some(c => c.role === role && c.stage !== 'done' && c.stage !== 'declined')) {
        throw Error('该岗位仍有未完事项，请先完成或转派。')
      }
      // 保留历史署名。同名新岗位不能在重新打开时自动继承旧岗位的职责。
      for (const c of b.cards) {
        if (c.role !== role || c.retired) continue
        c.retired = true
        c.rev++
      }
      b.alarms = b.alarms.filter(a => a.role !== role && !(a.trigger.kind === 'report' && a.trigger.from === role))
      b.inbox = b.inbox.filter(n => n.role !== role)
    }
  }
  const { member, duty } = b.seats[role]
  const detail = { role, member, duty }
  const log = b.staffing ??= []
  log.push({ at, by, action, ...detail, ...(action === 'retire' ? { reason: text } : {}) })
  if (action === 'retire') {
    archiveRole(b, role, text, at)
    clearGrants(b, role, Date.parse(at), by)
    delete b.seats[role]
  }
  return detail
}

function assignee(b: Board, value: string) {
  if (value === 'partner') throw Error('伙伴负责与人沟通，不能被指派执行任务。')
  return roleOf(value, b)
}

// for 只接受调度动作，目标参数不能被当成看板命令。
const controls = ['boot', 'alarm', 'cancel', 'wake', 'limit', 'retry-work']
function requestWork(b: Board, from: Role, target: Role, op: string, args: string[], now: number) {
  const to = roleOf(target, b)
  if (!mayWake(from, to, false, b) || (op === 'tell' && from === to)) throw Error('无权直接唤醒该岗位。')
  if (op === 'retry-work') {
    requireArgs(args, 0)
    const failed = b.inbox.filter(n => n.role === to && canWake(n) && n.workError)
    if (!failed.length) throw Error('该岗位没有失败的自动工作提醒。')
    for (const n of failed) delete n.workError
    return { role: to, queued: failed.length }
  }
  requireArgs(args, 1)
  const resumed = op === 'wake' && from === 'partner' && to === 'commander' && b.seats.commander.dailyLimit === 0
  if (resumed) {
    delete b.seats.commander.dailyLimit
    ;(b.activity ??= []).push({ at: new Date(now).toISOString(), role: from, member: b.seats[from].member,
      summary: '伙伴显式唤醒指挥官，解除内部每日 0 次的休眠设置。理由为' + args[0] })
  }
  // 不同消息独立入箱，一次会话读取该岗位全部待处理消息。
  const key = op === 'tell' ? 'message:' + from + '#' + (b.sequence + 1) : 'wake'
  notify(b, to, key, args[0], now, from)
  return { role: to, queued: true, ...(resumed ? { resumed } : {}) }
}


function control(b: Board, actor: Role, role: Role, op: string, args: string[], now: number) {
  if (op === 'alarm') return schedule(b, role, args, now, stages, actor)
  requireArgs(args, 1)
  const seat = b.seats[role]
  const [value] = args
  if (op === 'cancel') return cancel(b, role, value)
  if (op === 'boot') {
    if (!['on', 'off'].includes(value)) throw Error('启动提醒选 on 或 off。')
    seat.boot = value === 'on'
    seat.bootBy = actor
    return { role, boot: seat.boot }
  }
  if (op === 'limit') {
    if (role === 'partner' && value !== 'off') throw Error('伙伴只受共享资源上限约束。')
    if (role === 'commander' && actor !== role) throw Error('指挥官的内部日限额只能由其本人设置。')
    if (value === 'off') delete seat.dailyLimit
    else if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value))) seat.dailyLimit = Number(value)
    else throw Error('日调用限额须为非负整数或 off。')
    return { role, dailyLimit: seat.dailyLimit ?? null }
  }
  throw Error('不支持的唤醒操作。')
}

function leave(b: Board, role: Role, now: number) {
  const seat = b.seats[role]
  if (!seat.session) return
  for (const c of b.cards) {
    if (c.owner !== seat.session.id) continue
    delete c.owner
    c.stage = 'ready'
    c.stageBy = role
    c.rev++
    c.notes.push({ at: new Date(now).toISOString(), by: seat.member, action: 'handoff', text: '会话交接，先核实未交回的进展。' })
    signal(b, 'handoff', now, '#' + c.id, role)
  }
  delete seat.session
}

// 所有变更由 store 的一次事务包围。席位控制工作职责，不是本机账户认证。
export function change(b: Board, args: string[], now: number, resources?: Registry): unknown {
  const [op, ...a] = args
  const at = new Date(now).toISOString()
  if (['feedback','direction','wake'].includes(op) && a.some(containsCredential)) {
    throw Error('疑似包含密钥，未保存。' + credentialHint)
  }
  if (op === 'direction') {
    if (!a.length) return b.direction ?? null
    requireArgs(a, 5)
    if (a.some(v => v.length > 2048)) throw Error('每项最多 2048 字符。')
    const [goal, value, resources, boundaries, risks] = a
    b.direction = { ...b.direction, goal, value, resources, boundaries, risks, at }
    requestPartner(b, now, '长期方向或现实条件已更新，请核对 direction 并与指挥官沟通。')
    return b.direction
  }
  if (op === 'resources') { requireArgs(a, 0); return catalog(resources ?? createRegistry(), b, now) }
  if (op === 'ledger') { requireArgs(a, 0); return fullHistory(b).ledger }
  if (op === 'board') { requireArgs(a, 0); return b }
  if (op === 'tick') { requireArgs(a, 0); return tick(b, now) }
  if (op === 'pause' || op === 'resume' || op === 'stop') {
    requireArgs(a, 0)
    b.paused = op !== 'resume'
    if (op === 'stop') b.stopped = true
    if (op === 'resume') delete b.stopped
    if (b.paused) {
      for (const n of b.inbox) if (n.briefing?.state === 'running') n.briefing.state = 'failed'
    }
    if (op === 'stop') {
      b.events = []
      for (const c of b.cards) if (c.deferred?.alarm !== undefined) {
        delete c.deferred
        c.rev++
      }
      b.alarms = []
      b.inbox = []
    }
    if (b.paused) {
      for (const [role, seat] of Object.entries(b.seats)) {
        if (op === 'stop' || seat.session?.leaseUntil !== undefined) leave(b, role, now)
      }
    }
    if (!b.paused) tick(b, now)
    return { paused: b.paused, action: op }
  }
  if (op === 'leave') {
    requireArgs(a, 1)
    const role = sessionRole(b, a[0])
    leave(b, role, now)
    return { released: role }
  }
  if (b.paused) throw Error('组织已暂停，等待人明确恢复。')
  if (op === 'appoint') {
    requireArgs(a, 2)
    const role = roleOf(a[0], b)
    const seat = b.seats[role]
    if (seat.session) throw Error('先交回原会话，再更换任职者。')
    requireNoPendingResource(b, role)
    if (!/^M[0-9]{2,8}$/.test(a[1]) || Object.values(b.seats).some(x => x.member === a[1])) {
      throw Error('请使用未占用的成员编号，如 M03。')
    }
    const log = b.staffing ??= []
    log.push({ at, by: 'human', action: 'appoint', role, member: a[1], previous: seat.member })
    clearGrants(b, role, now, 'human')
    seat.member = a[1]
    for (const n of b.inbox) if (n.role === role && n.briefing?.state === 'running') n.briefing.state = 'failed'
    return { role, member: seat.member }
  }
  if (op === 'join' || op === 'replace') {
    requireArgs(a, 3)
    const role = op === 'join' ? roleOf(a[0], b) : sessionRole(b, a[0])
    const seat = b.seats[role]
    if (op === 'replace') {
      if (b.cards.some(c => c.owner === a[0] && c.pendingResource)) throw Error('该会话有在途资源请求，暂不能接管。')
      leave(b, role, now)
    }
    if (seat.session) throw Error('该席位正在使用中。交接请指定原会话执行 replace。')
    seat.session = { id: randomUUID(), runtime: a[1], model: a[2], started: at }
    return { role, ...seat }
  }
  if (op === 'retry-work') return requestWork(b, 'human', a[0], op, a.slice(1), now)
  if (op === 'wake') {
    if (a[0] !== 'partner' || a.length > 2 || (a.length === 2 && !a[1].trim())) throw Error('用法为 wake partner [原因]。')
    return requestPartner(b, now, a[1] ?? '请核对全局进展并向人汇报')
  }
  if (op === 'feedback') {
    requireArgs(a, 1)
    const c = add(b, now, 'partner', 'task', '核对人的反馈', '区分讨论、偏好与决定', 'human', a[0])
    c.notes[0].signalId = feedbackId(b)
    const reason = '人提供了新反馈 #' + c.id
    if (!signal(b, 'feedback', now, reason, 'human', c.id)) requestPartner(b, now, reason, c.id)
    return c
  }
  if (op !== 'as') throw Error('未知操作。请查看 --help。')
  const [sid, action, ...values] = a
  return act(b, sessionRole(b, sid), sid, action, values, now, resources)
}

// 程序只允许生成可回滚的内部动作。使用部署者当前职权，每次运行都重新校验。
export function programAction(b: Board, role: Role, [action, ...values]: string[], now: number, resources?: Registry) {
  if (b.paused || !['task','tell','grant','revoke','parallel','suspend','resume','assign','approve','reopen','note','for'].includes(action) ||
      (action === 'for' && !['boot','cancel','alarm','wake','limit'].includes(values[1]))) throw Error('程序动作不可用。')
  return act(b, role, '', action, values, now, resources)
}

function act(b: Board, role: Role, sid: string, action: string, values: string[], now: number, resources?: Registry): unknown {
  const at = new Date(now).toISOString()
  const by = b.seats[role].member
  const only = (wanted: Role) => {
    if (wanted !== role) throw Error('该操作属于 ' + wanted + ' 席位。')
  }
  if (action === 'contract') return setContract(b, role, values, at)
  if (action === 'playbook') {
    requireArgs(values, 2)
    const seat = b.seats[role]
    if (String(seat.playbook?.revision ?? 0) !== values[0] || values[1].length > 8192) throw Error('请核对岗位记忆版本和长度。')
    return seat.playbook = { revision: Number(values[0]) + 1, text: values[1], at, by }
  }
  if (action === 'emit') {
    requireArgs(values, 2)
    const [topic, text] = values
    if (!/^user\.[a-z][a-z0-9_.-]{0,58}$/.test(topic) || text.length > 8192) throw Error('自定义事件须以 user. 开头。')
    return publish(b, topic, role, now, { text })
  }
  if (action === 'create' || action === 'revise' || action === 'retire') {
    requirePower(b, role, 'staff')
    requireArgs(values, 2)
    return staff(b, action, values[0], values[1], by, at)
  }
  if (action === 'parallel') {
    requirePower(b, role, 'staff')
    requireArgs(values, 1)
    const { max } = parallelism(b, (resources ?? createRegistry()).maxWorkers)
    const requested = Number(values[0])
    if (!/^\d+$/.test(values[0]) || !Number.isSafeInteger(requested) || requested > max) {
      throw Error('动态岗位并发数须为 0 到 ' + max + ' 的整数。')
    }
    const previous = parallelism(b, max).requested
    b.parallel = requested
    b.parallelHistory ??= []
    b.parallelHistory.push({ at, by, action, previous, requested, max })
    return parallelism(b, max)
  }
  if (action === 'suspend' || action === 'resume') {
    requirePower(b, role, 'staff')
    requireArgs(values, 1)
    const target = roleOf(values[0], b)
    if (fixed(target)) throw Error('只能暂停或恢复动态岗位。')
    const seat = b.seats[target]
    // 只控制下次调度。保留任职、会话和提醒，让本步及在途委托完成并交回结果。
    if (action === 'suspend') seat.suspended = true
    else delete seat.suspended
    b.parallelHistory ??= []
    b.parallelHistory.push({ at, by, action, role: target, member: seat.member })
    return { role: target, suspended: !!seat.suspended }
  }
  if (action === 'grant' || action === 'revoke') {
    requirePower(b, role, 'resources')
    requireArgs(values, action === 'grant' ? 4 : 3)
    return allocate(resources ?? createRegistry(), b, role, values, now)
  }
  if (action === 'tell') return requestWork(b, role, values[0], action, values.slice(1), now)
  if (action === 'for' || controls.includes(action)) {
    const [target, op, ...params] = action === 'for' ? values : [role, action, ...values]
    if (op === 'wake' || op === 'retry-work') return requestWork(b, role, target, op, params, now)
    requirePower(b, role, 'schedule')
    return control(b, role, roleOf(target, b), op, params, now)
  }
  if (action === 'retry') {
    requireArgs(values, 1)
    const n = b.inbox.find(n => n.role === role && String(n.id) === values[0])
    const r = n?.briefing
    if (!n || !r || !(r.state === 'failed' || (r.state === 'running' && now - r.at > 60_000))) {
      throw Error('仅可重试已失败或超过一分钟未返回的简报。')
    }
    delete n.briefing
    return { queued: n.id }
  }
  if (action === 'ack') { requireArgs(values, 2); return acknowledge(b, role, values[0], values[1]) }
  if (action === 'inbox') {
    requireArgs(values, 0)
    return tick(b, now).filter(n => n.role === role)
  }
  if (action === 'suggest' || action === 'trial' || action === 'task') {
    if (action === 'task') requirePower(b, role, 'dispatch')
    else only('partner')
    requireArgs(values, action === 'task' && values.length === 2 ? 2 : 3)
    const [title, criteria, extra] = values
    if (action === 'task') {
      const owner = assignee(b, extra ?? role)
      const c = add(b, now, owner, 'task', title, criteria, by, role + ' 登记并分配给 ' + owner)
      c.stageBy = role
      if (owner !== role) notify(b, owner, 'assignment', '#' + c.id + ' 有新任务', now, role, c.id)
      return c
    }
    const c = add(b, now, action === 'trial' ? 'partner' : 'commander',
      action === 'suggest' ? 'suggestion' : 'trial', title, criteria, by, extra)
    if (action === 'suggest' && !signal(b, 'proposal', now, '#' + c.id, role)) {
      notify(b, 'commander', 'proposal', '#' + c.id, now, role)
    }
    return c
  }

  requireArgs(values, action === 'claim' ? 2 : action === 'use' ? (values.length===6 ? 6 : 5) : action === 'defer' && values.length === 4 ? 4 : 3)
  const [id, rev, text] = values
  const c = b.cards.find(row => String(row.id) === id)
  if (!c) throw Error('事项不存在。')
  if (String(c.rev) !== rev) throw Error('事项已变更，请重读最新版本。')
  if (c.pendingResource && action !== 'note') throw Error('该事项有在途资源请求，当前只能留言。')
  const stage = (...allowed: Stage[]) => {
    if (!allowed.includes(c.stage)) throw Error('当前状态不允许该操作。')
  }
  if (c.notes[0]?.by === 'human' && !['reply', 'note', 'file', 'defer'].includes(action)) {
    throw Error('人的反馈由 partner 直接回复，不可转派、交验或重开。')
  }
  let event: Signal | undefined
  switch (action) {
    case 'defer':
      only(c.role)
      stage('ready')
      deferCard(b, c, text, values[3], now)
      break
    case 'use': {
      only(c.role)
      stage('ready', 'active')
      if (c.owner && c.owner !== sid) throw Error('当前会话没有领取此项。')
      const receipt = useTool(resources ?? createRegistry(), b, role, c.id, values.slice(2), now)
      clearDeferral(b, c)
      if ('pending' in receipt) {
        c.pendingResource = receipt.id
        c.rev++
        return receipt
      }
      attachReceipt(b, c, receipt)
      return receipt
    }
    case 'reply':
      only('partner')
      stage('ready')
      if (c.notes[0]?.by !== 'human' || c.role !== 'partner') throw Error('只能直接回复人的反馈。')
      stagePublication(b, { kind: 'reply', card: c.id, text })
      c.stage = 'done'
      event = 'finished'
      break
    case 'assign':
      requirePower(b, role, 'dispatch')
      stage('ready')
      if (c.kind === 'trial' || c.notes[0]?.by === 'human') throw Error('只能转派任务或已接受的建议。')
      if (c.role === text) throw Error('该岗位已负责此项。')
      c.role = assignee(b, text)
      notify(b, c.role, 'assignment', '#' + c.id + ' 已转派给本席', now, role, c.id)
      break
    case 'accept':
    case 'decline':
      only('commander')
      stage('suggested')
      c.stage = action === 'accept' ? 'ready' : 'declined'
      event = 'decision'
      break
    case 'claim':
      only(c.role)
      stage('ready')
      c.stage = 'active'
      c.owner = sid
      break
    case 'submit':
    case 'hold':
      only(c.role)
      stage('active')
      if (c.owner !== sid) throw Error('当前会话没有领取此项。')
      delete c.owner
      c.stage = action === 'submit' ? 'review' : 'waiting'
      if (action === 'submit' && role !== 'commander') handIn(b, role, c.id, now)
      break
    case 'release':
      only(c.role)
      stage('waiting')
      c.stage = 'ready'
      break
    case 'approve':
    case 'reopen':
      requirePower(b, role, 'review')
      if (action === 'approve') stage('review')
      else stage('review', 'done')
      c.stage = action === 'approve' ? 'done' : 'ready'
      if (action === 'reopen') {
        // 被撤销岗位的历史成果重新打开时，先由指挥官接回。
        if (c.retired || !Object.hasOwn(b.seats, c.role)) {
          c.role = 'commander'
          delete c.retired
        }
        if (!fixed(c.role) || c.role !== role) notify(b, c.role, 'assignment', '#' + c.id + ' 需要重新处理', now, role, c.id)
      }
      event = action === 'approve' ? 'finished' : 'decision'
      break
    case 'note': event = 'message'; break
    case 'file':
      taskArchive(b, role, {op:'archive',card:c.id,rev:c.rev,reason:text}, now)
      return { removed: c.id, recordedByMemberAt: text }
    default: throw Error('未知的事项操作。请查看 --help。')
  }
  if (action !== 'note') c.stageBy = role
  if (action !== 'note' && action !== 'defer') clearDeferral(b, c)
  c.notes.push({ at, by, action, text: action === 'defer' && values[3] ? text + ' · ' + values[3] : text ?? '已领取' })
  if (['submit', 'approve', 'reopen', 'hold', 'release'].includes(action)) c.notes.at(-1)!.signalId = feedbackId(b)
  c.rev++
  // 事件动作不自动生成新一轮相同的程序调用。
  if (sid) publish(b, action, role, now, { card: c.id, rev: c.rev, stage: c.stage, title: c.title, text })
  if (event) signal(b, event, now, '#' + c.id, role)
  else tick(b, now)
  return c
}

function add(b: Board, now: number, role: Role, kind: Card['kind'], title: string, criteria: string, by: string, text: string) {
  const card: Card = {
    stageBy: by === 'human' ? 'human' : kind === 'task' ? 'commander' : 'partner',
    id: ++b.sequence, role, kind, title, criteria, rev: 1, stage: kind === 'suggestion' ? 'suggested' : 'ready',
    notes: [{ at: new Date(now).toISOString(), by, action: kind, text }],
  }
  b.cards.push(card)
  return card
}
