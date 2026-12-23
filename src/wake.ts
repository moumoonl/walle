import { has, receiver } from './contracts.ts'
import { nextDaily, parseInstant } from './timing.ts'
import type { Board, Role, Stage } from './board.ts'

// 计划只引用本地看板、时间和固定事件。原因始终是文本，没有命令字段。
export const signals = ['proposal', 'decision', 'message', 'finished', 'feedback', 'handoff'] as const
export type Signal = typeof signals[number]
type Trigger =
  | { kind: 'at', due: number }
  | { kind: 'daily', due: number, clock: string }
  | { kind: 'when', card: number, stage: Stage }
  | { kind: 'on', event: Signal }
  | { kind: 'report', from: Role }
export type Alarm = { id: number, role: Role, reason: string, trigger: Trigger, scheduledBy?: Role,
  purpose?: 'partner-report', deferredCard?: number }
export type Notice = {
  id: number, alarm: number, role: Role, reason: string,
  cause: string, created: string, due?: string, count: number
  admitted?: true, human?: true, from?: Role, submitted?: true, receipt?: string, reviewCard?: number
  cardIds?: number[]
  briefing?: { count: number, state: 'running' | 'ready' | 'failed', at: number, text?: string }
  workError?: { count: number, reason: string, at: number }
  correction?: { ticket: string, reason: string }
}

// 直接联系、订阅和状态提醒使用同一条规则。来源由执行中的席位或看板操作确定。
export function mayWake(from: Role, to: Role, submission = false, board?: Board) {
  if (to === 'human') return false
  if (from === 'human') return to === 'partner'
  if (from === 'commander' || (board && has(board, from, 'link'))) return true
  if (submission && board) return receiver(board, from) === to
  return to === 'commander' && (from === 'partner' || submission)
}

// 兼容旧看板，之前由伙伴自己设定的计划和没有授权来源的伙伴提醒仍保持静默。
export function activePlan(a: Alarm) {
  if (a.role === 'human' || (a.role === 'partner' && !a.scheduledBy)) return false
  if (a.trigger.kind !== 'on') return true
  if (a.trigger.event === 'feedback') return a.role === 'partner'
  if (a.trigger.event === 'proposal') return a.role === 'commander'
  return true
}

export function canWake(n: Notice) {
  if (n.role === 'human') return false
  if (n.receipt && n.alarm === -4) return true
  if (n.human) return n.role === 'partner'
  if (n.admitted) return true
  if (n.from) return mayWake(n.from, n.role, n.submitted === true)
  return n.role !== 'partner' && !n.cause.startsWith('feedback ·')
}

// 仅宿主在已提交的本席资源请求上调用。回执不是指挥官的新指令，也不唤醒其他席位。
export function returnReceipt(b: Board, card: Board['cards'][number], now: number, queueWhilePaused = false) {
  const receipt = card.receipts?.at(-1)
  if ((b.paused && !queueWhilePaused) || !receipt || receipt.role !== card.role || receipt.member !== b.seats[card.role].member) return
  if (b.inbox.some(n => n.receipt === receipt.id)) return
  b.inbox.push({ id: ++b.sequence, role: card.role, alarm: -4, receipt: receipt.id, count: 1,
    cause: 'resource', reason: '核对 #' + card.id + ' 的资源回执并交付', created: new Date(now).toISOString() })
}

// 只用真实看板动作关联卡片，不从自由文本猜测卡号。合并时保留每一项。
function linkCard(n: Notice, cardId?: number) {
  if (cardId !== undefined && !n.cardIds?.includes(cardId)) (n.cardIds ??= []).push(cardId)
}

export function requestPartner(b: Board, now: number, reason: string, cardId?: number) {
  const prior = b.inbox.find(n => n.role === 'partner' && n.human)
  if (prior) {
    linkCard(prior, cardId)
    prior.count++
    if (prior.reason !== reason) prior.reason += '\n' + reason
    delete prior.workError
    delete prior.correction
    delete prior.briefing
    return prior
  }
  const n: Notice = { id: ++b.sequence, role: 'partner', alarm: -3, human: true, from: 'human',
    reason, cause: '人主动联系', count: 1, created: new Date(now).toISOString() }
  linkCard(n, cardId)
  b.inbox.push(n)
  return n
}

export function waitingForReport(b: Board, role:Role = 'commander') {
  return b.alarms.some(a => a.role === role && a.trigger.kind === 'report' && receiver(b,a.trigger.from) === role)
}

export function startup(b: Board, now: number) {
  if (b.paused) return
  for (const [role, seat] of Object.entries(b.seats)) {
    if (role === 'human' || (role === 'partner' && !seat.bootBy)) continue
    if (waitingForReport(b, role)) continue
    const alarm = 0
    if (!seat.boot || b.inbox.some(n => n.role === role && n.alarm === alarm)) continue
    b.inbox.push({ id: ++b.sequence, alarm, role, admitted:true, from:seat.bootBy ?? 'commander', reason: '重读交接，核实在办事项与风险是否变化',
      cause: '项目启动', count: 1, created: new Date(now).toISOString() })
  }
}

export function notify(b: Board, role: Role, key: string, reason: string, now: number, from?: Role, cardId?: number) {
  if (!Object.hasOwn(b.seats, role)) throw Error('收件席位不存在。')
  const dispatch = key === 'assignment' && from && (has(b, from, 'dispatch') || has(b, from, 'review'))
  if (b.paused || role === 'human' || (!dispatch && (from ? !mayWake(from, role, false, b) : role === 'partner'))) return
  linkCard(ring(b, { id: -2, role, reason }, now, key, from), cardId)
}

// 仅正式提交会触发结果交接。指定了等待对象时，以对应岗位的下一次提交为准。
export function handIn(b: Board, from: Role, id: number, now: number) {
  const cause = from + ' 已交付 #' + id
  const to = receiver(b, from)
  if (!waitingForReport(b,to)) {
    linkCard(ring(b, { id: -2, role: to, reason: cause }, now, 'review', from, undefined, true, id), id)
    return
  }
  b.alarms = b.alarms.filter(a => {
    if (a.role !== to || a.trigger.kind !== 'report' || a.trigger.from !== from) return true
    linkCard(ring(b, a, now, cause, from, undefined, true), id)
    return false
  })
}

function ring(b: Board, alarm: Pick<Alarm, 'id' | 'role' | 'reason'>, now: number,
  cause: string, from?: Role, due?: number, submitted = false, reviewCard?: number) {
  const { id, role, reason } = alarm
  const old = b.inbox.find(row => row.alarm === id && row.role === role && row.from === from && (id !== -2 || row.cause === cause))
  if (old) {
    old.admitted = true
    // 同岗多次交付合并后，单项验收不能确认整批。
    delete old.reviewCard
    old.count++
    old.cause = cause
    old.reason = reason
    delete old.briefing
    delete old.workError
    delete old.correction
    return old
  }
  const notice: Notice = {
    id: ++b.sequence, alarm: id, role, reason, cause, from, admitted: true, submitted: submitted || undefined, count: 1, reviewCard,
    created: new Date(now).toISOString(), due: due === undefined ? undefined : new Date(due).toISOString(),
  }
  b.inbox.push(notice)
  return notice
}

// 暂缓属于本席的一张卡。改期替换原提醒，提前接手或转派则一并撤掉。
type Card = Board['cards'][number]
export function clearDeferral(b: Board, card: Card) {
  const id = card.deferred?.alarm
  if (id !== undefined) b.alarms = b.alarms.filter(a => a.id !== id)
  delete card.deferred
}

export function deferCard(b: Board, card: Card, reason: string, until: string | undefined, now: number) {
  const due = until ? parseInstant(until) : undefined
  if (due !== undefined && due <= now) throw Error('暂缓到期时间须晚于当前时间。')
  clearDeferral(b, card)
  card.deferred = { reason }
  if (due === undefined) return
  const id = ++b.sequence
  card.deferred = { reason, until, alarm: id }
  b.alarms.push({ id, role: card.role, scheduledBy: card.role, deferredCard: card.id,
    trigger: { kind: 'at', due }, reason: '复核暂缓事项 #' + card.id + ' · ' + reason })
}

// 停机期间错过的每日提醒合并为一份。先持久化，再由接手的成员确认。
export function tick(b: Board, now: number) {
  if (b.paused) return []
  b.alarms = b.alarms.filter(alarm => {
    const t = alarm.trigger
    if (!activePlan(alarm) || t.kind === 'on' || t.kind === 'report') return true
    if (t.kind === 'when') {
      const card = b.cards.find(c => c.id === t.card && c.stage === t.stage)
      if (!card) return true
      // 状态来源随卡片保存。重启或后来有人留言都不会改变这次状态转换的权限。
      const from = card.stageBy ?? card.role
      const submitted = t.stage === 'review'
      if (!mayWake(from, alarm.role, submitted, b)) return true
      ring(b, alarm, now, `#${t.card} → ${t.stage}`, from, undefined, submitted)
      return false
    }
    if (t.due > now) return true
    if (alarm.deferredCard !== undefined) {
      const card = b.cards.find(c => c.id === alarm.deferredCard)
      if (card?.deferred?.alarm !== alarm.id || card.role !== alarm.role || card.stage !== 'ready') return false
      delete card.deferred
      card.rev++
    }
    const notice = ring(b, alarm, now, t.kind === 'daily' ? `每日 ${t.clock}（UTC+8）` : '到时', alarm.scheduledBy ?? 'commander', t.due)
    linkCard(notice, alarm.deferredCard)
    if (t.kind === 'at') return false
    t.due = nextDaily(t.clock, now)
    return true
  })
  return b.inbox
}

export function signal(b: Board, event: Signal, now: number, subject: string, from: Role, cardId?: number) {
  let delivered = false
  for (const alarm of b.alarms) {
    if (activePlan(alarm) && mayWake(from, alarm.role, false, b) && alarm.trigger.kind === 'on' && alarm.trigger.event === event) {
      linkCard(ring(b, alarm, now, `${event} · ${subject}`, from), cardId)
      delivered = true
    }
  }
  // 条件在状态改变的同一次事务中检查，避免漏掉两个巡检之间的短暂状态。
  tick(b, now)
  return delivered
}

export function schedule(b: Board, role: Role, args: string[], now: number, stages: readonly Stage[], actor:Role = 'commander') {
  if (role === 'human' || !Object.hasOwn(b.seats, role)) throw Error('调度目标须为现有 Agent 岗位。')
  const [kind, arg, text, extra] = args
  const reason = kind === 'when' ? extra : text
  if (!reason?.trim() || args.length !== (kind === 'when' ? 4 : 3)) throw Error('请提供一个触发条件和唤醒理由。')
  let trigger: Trigger
  if (kind === 'at') trigger = { kind, due: parseInstant(arg) }
  else if (kind === 'daily') trigger = { kind, clock: arg, due: nextDaily(arg, now) }
  else if (kind === 'when') {
    if (!b.cards.some(c => String(c.id) === arg) || !stages.includes(text as Stage)) throw Error('未知事项或状态。')
    trigger = { kind, card: Number(arg), stage: text as Stage }
  } else if (kind === 'report') {
    if (arg === role || arg === 'commander' || arg === 'partner' || !Object.hasOwn(b.seats,arg) || receiver(b,arg)!==role) {
      throw Error('只能等待按现行契约交给本席的岗位。')
    }
    trigger = { kind, from: arg }
  } else if (kind === 'on' && signals.includes(arg as Signal)) trigger = { kind, event: arg as Signal }
  else throw Error('未知唤醒条件，请查看 --help。')
  const alarm: Alarm = { id: b.sequence + 1, role, reason, trigger, scheduledBy: actor }
  if (!activePlan(alarm)) throw Error('反馈只能唤醒伙伴，伙伴的建议只能唤醒指挥官。')
  b.sequence++
  b.alarms.push(alarm)
  tick(b, now)
  return alarm
}

export function acknowledge(b: Board, role: Role, id: string, count: string) {
  const row = b.inbox.find(n => String(n.id) === id && n.role === role)
  if (!row) throw Error('未找到当前席位的待确认提醒。')
  if (String(row.count) !== count) throw Error('提醒已合并新事件，请重新读取。')
  b.inbox = b.inbox.filter(n => n !== row)
  return { acknowledged: row.id }
}

export function cancel(b: Board, role: Role, id: string) {
  const item = b.alarms.find(a => String(a.id) === id && a.role === role)
  if (!item) throw Error('未找到当前席位的计划。已送达的提醒请单独确认。')
  if (item.scheduledBy === 'human' || item.purpose === 'partner-report') throw Error('人约定的报备计划只能由人修改。')
  if (item.deferredCard !== undefined) throw Error('暂缓提醒随卡片更新。请由负责岗位重设暂缓或继续处理。')
  b.alarms = b.alarms.filter(a => a !== item)
  return { cancelled: item.id }
}
