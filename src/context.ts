import { charter, principles } from '../survival/foundation.mjs'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { has } from './contracts.ts'
import { change } from './board.ts'
import type { Registry } from './resources/registry.ts'
import { waitingForFunds } from './resources/balance.ts'
import { canRequest } from './resources/gateway.ts'
import { parallelism } from './parallel.ts'
import type { Board, Role } from './board.ts'
import { ensureMember } from './memory.ts'
import { activePlan, canWake } from './wake.ts'

export function roleGuide(root: string, role: Role) {
  const file = role === 'partner' || role === 'commander' ? role : 'member'
  const shared = readFileSync(join(root,'AGENTS.md'),'utf8').split('\n')
    .filter(line=>!principles.includes(line.replaceAll('**','').trim())).join('\n').trim()
  return [charter, shared, readFileSync(join(root,'roles',file+'.md'),'utf8').trim()].join('\n\n')
}

// 旧项目曾经离任的成员可能只留有个人文件。自动设岗不得继承他们的身份。
export function staffedChange(root: string, b: Board, args: string[], now: number, deferCreation = false, resources?: Registry) {
  const create = args[0] === 'as' && args[2] === 'create'
  if (create) {
    for (const id of readdirSync(join(root, 'memory/members'))) {
      if (/^M[0-9]{2,8}$/.test(id)) b.memberFloor = Math.max(b.memberFloor ?? 2, Number(id.slice(1)))
    }
  }
  const result = change(b, args, now, resources)
  if ((create && !deferCreation) || args[0] === 'appoint' || args[0] === 'join') {
    ensureMember(root, b.seats[create ? args[3] : args[1]].member)
  }
  return result
}

// 伙伴和有调度职权的岗位可核对全局节奏。个人笔记由本人会话读取。
export function teamStatus(b: Board, role: Role) {
  if (role !== 'partner' && !has(b,role,'schedule')) return
  return {
    plans: b.alarms.filter(activePlan).map(a => ({ id: a.id, role: a.role, trigger: a.trigger })),
    pending: b.inbox.filter(canWake).map(n => ({ role: n.role, cause: n.cause, count: n.count, error: n.workError?.reason })),
  }
}

// 生命周期从已提交的会话、在途委托和收件箱推导。看状态不启动模型或消费提醒。
export function agentStatus(b: Board, reg: Registry, now: number) {
  const capacity = parallelism(b, reg.maxWorkers)
  const agents = Object.entries(b.seats).map(([role, seat]) => {
    const notices = b.inbox.filter(n => n.role === role && canWake(n))
    const waiting = b.cards.filter(c => c.role === role && c.pendingResource).map(c => c.pendingResource)
    const last = b.resources?.ledger.findLast(r => r.resource === 'llm' && r.capability === 'work' &&
      r.role === role && r.member === seat.member)
    function phase() {
      if (b.stopped) return 'stopped'
      if (b.paused) return 'paused'
      if (waiting.length) return 'waiting_resource'
      if (seat.session) {
        if (seat.session.leaseUntil === undefined) return 'manual'
        return seat.session.leaseUntil <= now ? 'expired' : 'running'
      }
      if (seat.suspended) return 'suspended'
      if (!notices.length) return 'idle'
      if (notices.every(n => n.workError)) return 'failed'
      if (waitingForFunds(b, reg.balance)) return 'waiting_funds'
      if (!canRequest(reg, b, role, 'work', now)) return 'limited'
      if (capacity.queued.includes(role) && !capacity.available) return 'waiting_slot'
      return 'queued'
    }
    return {
      role, member: seat.member, phase: phase(), suspended: !!seat.suspended,
      pending: notices.length, failed: notices.filter(n => n.workError).length, waiting,
      started: seat.session?.started, piRun: last?.piRun, piStep: last?.piStep, workStatus: last?.workStatus,
    }
  })
  return { parallelism: capacity, agents }
}

export function activeRules(history: string) {
  return ruleStatus(splitSections(history).get('制度演变') ?? []).active
}

export function currentRules(history: string) {
  return parseRules(splitSections(history).get('制度演变') ?? [])
}

// 已有实例可能保留空白模板的占位行。只替换这些默认值，保留自写交接和原文件。
export function currentConsensus(text:string, direction?:Board['direction']) {
  if (!direction?.goal) return text
  return text
    .replace(/^\*\*状态\*\*\s+待启动$/m,'**状态**　见当前看板')
    .replace(/^\*\*长期目标\*\*\s+待负责人指定。优先读取看板 direction 中最新的目标和价值判断。$/m,'**长期目标**　见 direction')
    .replace('尚未约定时待负责人指定。','')
    .replace(/^\*\*本阶段怎样算完成\*\*\s+待确认$/m,'**本阶段怎样算完成**　见当前任务的验收条件')
    .replace(/^\*\*范围与限制\*\*\s+等待负责人说明可用资料、授权范围和需要本人决定的事项。$/m,'**范围与限制**　见 direction 和现实授权')
    .replace(/^\*\*下一步\*\*\s+记录负责人的第一条委托，约定首份可检查的成果。$/m,'**下一步**　结合最新看板和反馈判断')
    .replace('目标尚未明确时，保持待启动。','')
}

// 会话编号只在登记或交接时返回，普通看板和接手说明不回显他人的编号。
export function publicJSON(value: unknown, indent = 2) {
  return JSON.stringify(value, (key, v) => {
    if (key === 'owner' || key === 'delivered' || key === 'balanceHistory') return undefined
    if (key === 'session' && v) return { runtime: v.runtime, model: v.model, started: v.started }
    return v
  }, indent)
}

export function pageUrl(value: string) {
  const url = new URL(value.trim())
  const id = url.pathname.match(/(?:^|[/-])([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i)?.[1]
  const hosts = ['app.notion.com', 'notion.so', 'www.notion.so', 'notion.com', 'www.notion.com']
  if (url.protocol !== 'https:' || !hosts.includes(url.host) || url.username || url.password || !id) {
    throw Error('请使用 Notion 页面的 HTTPS 链接。')
  }
  return 'https://app.notion.com/p/' + id.replaceAll('-', '').toLowerCase()
}

const sections = ['当前交接', '事实与成果', '反馈与偏好', '制度演变', '交接历史']
const fields = ['状态', '长期目标', '本阶段怎样算完成', '范围与限制', '下一步']
const transitions = new Map([
  ['初始', ['提议']], ['提议', ['试行', '撤回']], ['试行', ['采纳', '撤回']], ['采纳', ['废止']],
])

// 老格式和明确绑定试验的记录仍按原约定复核。带署名的自主决定可以直接生效。
export function directRule(reason: string) {
  return /^\S+ · M\d{2,8} · 依据 \S/.test(reason)
}
export function rulePhase(previous: string, phase: string, reason: string) {
  if (directRule(reason)) {
    if (phase === '修改' && previous === '采纳') return '采纳'
    if (phase === '采纳' || (phase === '归档' && previous !== '初始')) return phase
    if (phase === '试行' && previous !== '采纳') return phase
  }
  if (transitions.get(previous)?.includes(phase)) return phase
}

function splitSections(body: string) {
  const parts = new Map<string, string[]>()
  let active: string[] = []
  for (const line of body.split(/\r?\n/)) {
    const title = line.match(/^##\s+(.+?)\s*$/)?.[1]
    if (title) {
      active = []
      if (parts.has(title)) throw Error('重复分区 ' + title)
      parts.set(title, active)
    } else {
      active.push(line.replace(/<\/?b>|\*\*/g, '').trim())
    }
  }
  return parts
}

// 兼容旧 Notion 正文与 Markdown。只在制度区解释记录。
export function checkNote(input: string, expected?: string) {
  const page = input.match(/<page url="([^"]+)"[^>]*>/)?.[1]
  if (expected && page && pageUrl(page) !== pageUrl(expected)) throw Error('页面与本目录绑定不一致。')
  const body = input.match(/<content>\s*([\s\S]*?)\s*<\/content>/)?.[1] ?? input
  const parts = splitSections(body)
  for (const title of sections) if (!parts.has(title)) throw Error('缺少分区 ' + title)
  // 旧版只读兼容。新笔记不再把短期工作写入 Notion。
  const next = ['长期身份与任职', '经营方向与风险', '运行交接']
  if (!parts.has('共享看板') || next.some(t => parts.has(t))) {
    for (const title of next) if (!parts.has(title)) throw Error('缺少分区 ' + title)
  }
  const summary = parts.get('当前交接')!
  for (const field of fields) {
    const matches = summary.filter(line => new RegExp('^' + field + '[\\s：:]+\\S').test(line))
    if (matches.length !== 1) throw Error('请保留唯一且非空的交接项 ' + field)
  }
  return ruleStatus(parts.get('制度演变')!)
}

function parseRules(records: string[]) {
  const rules = new Map<string, { phase: string, decision: string, reason: string }>()
  for (const raw of records) {
    const line = raw.replace(/^[-*+]\s+/, '')
    if (!/^R\d/i.test(line)) continue
    const cols = line.split('｜').map(x => x.trim())
    const [id, phase, reason, decision] = cols
    if (cols.length !== 4 || !/^R[1-9]\d*$/.test(id) || !reason || !decision) {
      throw Error('制度记录需要 编号｜阶段｜依据｜决定与适用范围')
    }
    const previous = rules.get(id)?.phase ?? '初始'
    const status = rulePhase(previous, phase, reason)
    if (!status) throw Error(`${id} 不能从${previous}转为${phase}`)
    rules.delete(id)
    rules.set(id, { phase:status, decision, reason })
  }
  return rules
}

function ruleStatus(records: string[]) {
  const rules = parseRules(records)
  const chosen = (phase: string) => Array.from(rules, ([id, r]) => r.phase === phase ? id + ' ' + r.decision : '').filter(Boolean)
  return { active: chosen('采纳'), trial: chosen('试行'), proposed: chosen('提议') }
}
