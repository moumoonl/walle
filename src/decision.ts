import { stagePublication } from './communication.ts'
import { has } from './contracts.ts'
import { change, sessionRole } from './board.ts'
import type { Board, Role } from './board.ts'
import { roleGuide, staffedChange } from './context.ts'
import type { Registry } from './resources/registry.ts'
import type { PendingProgram, Receipt } from './resources/types.ts'
import { returnReceipt } from './wake.ts'
import type { Entries } from './delivery.ts'
import { isArchiveMarker } from './notes.ts'
import { parseInstant } from './timing.ts'

// 仅保留旧离线适配器使用的序列化协议。原生 Pi 从当前职权生成具名工具。
export function instructions(root: string, role: Role) {
  return [roleGuide(root, role),
    '本次是离线协议回放。返回 JSON 对象 {"summary":"公开摘要","actions":[],"memory":{},"next":[]}。'].join('\n')
}

export type Decision = {
  summary: string, actions: string[][], memory: Entries, next: string[][]
  balance?: true
  lookup?: import('./information.ts').Lookup
  capability?: import('./capabilities.ts').CapabilityRequest
  panel?: import('./panels.ts').PanelRequest
  taskArchive?: import('./task-archive.ts').ArchiveRequest
  workspace?: import('./workspace.ts').WorkspaceRequest
  archive?: { kind: 'role' | 'incident', id?: string, offset?: number }
  closeUnknown?: { id: string, reason: string }
  links?: { goal?: number, dependsOn?: number[] }
  improvement?: string
  program?: import('./programs.ts').ProgramRequest
  source?: import('./source.ts').SourceRequest
}
type List = 'actions' | 'next'
const direct = ['contract','playbook','emit','suggest', 'trial', 'create', 'revise', 'retire', 'task', 'grant', 'revoke', 'parallel', 'suspend', 'resume']
const cards = ['reply', 'defer', 'note', 'accept', 'decline', 'assign', 'submit', 'hold', 'release', 'approve', 'reopen']
const controls = ['boot', 'cancel', 'limit', 'wake', 'retry-work']
const names = {
  actions: new Set([...direct, ...cards, 'use', 'report', 'tell', 'observe', 'experiment', 'evidence', 'conclude', 'lesson', 'forget', 'rule', 'archive']),
  next: new Set([...controls, 'continue', 'when', 'daily', 'on', 'at', 'report']),
}

// 失败原因会进入共享看板。仅显示协议内的动词，不复制参数、异常正文或未知名称。
export class DecisionError extends Error {
  constructor(list: List, i: number, row: unknown, stage: '参数格式' | '资源申请' | '看板动作' | '唤醒计划' | '岗位权限', role?: Role) {
    const op = Array.isArray(row) ? row[list === 'next' && row[0] === 'for' ? 2 : 0] : undefined
    const label = typeof op === 'string' && names[list].has(op) ? op : '未知操作'
    const hint = role === 'commander' && list === 'actions' && op === 'report'
      ? '指挥官请移除该项。派工后默认等待即可，无需替换动作。确有消息给伙伴时用 tell。'
      : ''
    super(`${list} 第 ${i + 1} 项（${label}）未通过${stage}校验。` + hint)
  }
}

function validText(x: unknown): x is string {
  return typeof x === 'string' && !!x.trim() && x.length <= 8192 && !x.includes('\0')
}
export function tuples(rows: unknown, list: List = 'actions'): string[][] {
  if (!Array.isArray(rows) || rows.length > 16) throw Error('无效的决定列表。')
  return rows.map((row, i) => {
    if (!Array.isArray(row) || !validText(row[0]) || row.length > 6 ||
        row.some(x => !validText(x) && !Number.isSafeInteger(x))) throw new DecisionError(list, i, row, '参数格式')
    return row.map(String)
  })
}

export function parseDecision(raw: string): Decision {
  if (typeof raw !== 'string' || raw.length > 32_768) throw Error('返回过长。')
  const d = JSON.parse(raw)
  if (!d || !validText(d.summary) || !d.memory || typeof d.memory !== 'object' || Array.isArray(d.memory) ||
      Object.keys(d).some(k => !['summary', 'actions', 'memory', 'next'].includes(k)) ||
      Object.entries(d.memory).some(([k, v]) => !['self', 'consensus', 'knowledge', 'history'].includes(k) ||
        !validText(v) || isArchiveMarker(v))) {
    throw Error('需要完整的结构化工作决定。')
  }
  const actions = tuples(d.actions)
  const next = tuples(d.next, 'next')
  const use = actions.findIndex(row => row[0] === 'use')
  if (use >= 0 && (actions.length !== 1 || ![5,6].includes(actions[use].length) || next.length)) {
    throw new DecisionError('actions', use, actions[use], '资源申请')
  }
  return { summary: d.summary, actions, next, memory: d.memory }
}

// 模型不持有会话编号。所有操作按宿主确定的身份和已核实的卡片快照执行。
export function applyDecision(root: string, b: Board, sid: string, d: Decision, now: number, resources?: Registry,
  original = d.actions, keepSession = false) {
  const role = sessionRole(b, sid)
  let toolResult: Receipt | PendingProgram | undefined
  const reports: string[] = []
  const messages: { to: string, text: string }[] = []
  if (!has(b,role,'schedule')) for (const [i, plan] of d.next.entries()) {
    if (role === 'partner' && plan[0] === 'for' && plan[1] === 'commander' && plan[2] === 'wake') continue
    if (has(b,role,'link') && ['wake','retry-work'].includes(plan[0] === 'for' ? plan[2] : plan[0])) continue
    throw new DecisionError('next', i, plan, '岗位权限')
  }
  const seen = new Set(b.cards.map(c => String(c.id)))
  const run = (...args: string[]) => staffedChange(root, b, ['as', sid, ...args], now, true, resources)
  function action([op, ...args]: string[]) {
    if (op === 'use') {
      const [id, resource, capability, text, ...files] = args
      const card = b.cards.find(c => String(c.id) === id)
      if (d.actions.length !== 1 || d.next.length || ![4,5].includes(args.length) || !card || card.stage !== 'ready') {
        throw Error('资源申请必须单独提交并关联待办卡。')
      }
      const prior = card.receipts?.at(-1)
      const receipt = run('use', id, String(card.rev), resource, capability, text, ...files) as Receipt | PendingProgram
      toolResult = receipt
      if ('pending' in receipt) return
      // 只把结果交回当前申请岗。连续失败时停止自动接续，避免模型循环重试。
      if (!keepSession && (receipt.status === 'ok' || !prior || prior.status === 'ok')) {
        returnReceipt(b, card, now)
      }
    } else if (op === 'report') {
      if (role !== 'partner' || args.length !== 1) throw Error('只有伙伴可汇报。')
      stagePublication(b, { kind: 'report', text: args[0] })
      reports.push(args[0])
    } else if (op === 'tell') {
      run(op, ...args)
      messages.push({ to: args[0], text: args[1] })
    } else if (direct.includes(op)) {
      run(op, ...args)
    } else {
      const [id, ...values] = args
      const c = b.cards.find(c => String(c.id) === id)
      if (!seen.has(id) || !c || !cards.includes(op) || (values.length !== 1 && !(op === 'defer' && values.length === 2))) {
        throw Error('未知动作或卡片。')
      }
      if (op === 'submit' || op === 'hold') run('claim', id, String(c.rev))
      run(op, id, String(c.rev), ...values)
      if (op === 'reply') reports.push(values[0])
    }
  }
  function schedule(plan: string[]) {
    const target = plan[0] === 'for' ? plan.slice(0, 2) : []
    const [op, ...args] = plan.slice(target.length)
    if (op === 'continue') run(...target, 'wake', ...args)
    else if (controls.includes(op)) run(...target, op, ...args)
    else {
      if (op === 'at' && parseInstant(args[0]) <= now) throw Error('请选择未来时间。')
      if (op === 'when' && b.cards.some(c => String(c.id) === args[0] && c.stage === args[1])) throw Error('条件已达到。')
      run(...target, 'alarm', op, ...args)
    }
  }
  // prepareLearning 已过滤学习动作，诊断序号仍须对应模型原始 actions。
  for (const row of d.actions) {
    try { action(row) }
    catch { throw new DecisionError('actions', original.indexOf(row), row, '看板动作', role) }
  }
  for (const [i, row] of d.next.entries()) {
    try { schedule(row) }
    catch { throw new DecisionError('next', i, row, '唤醒计划') }
  }
  if (keepSession && !messages.length && !reports.length) return toolResult
  b.activity ??= []
  b.activity.push({ role, member: b.seats[role].member, at: new Date(now).toISOString(), summary: d.summary,
    messages: messages.length ? messages : undefined,
    report: reports.length ? reports.join('\n\n') : undefined })
  if (!keepSession) change(b, ['leave', sid], now)
  return toolResult
}
