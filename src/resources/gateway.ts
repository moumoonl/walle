import { balanceView, markInsufficientFunds, waitingForFunds } from './balance.ts'
import { filePlan } from '../file-exchange.ts'
import { has } from '../contracts.ts'
import { externalAllowed } from '../capabilities.ts'
import type { Board } from '../board.ts'
import { parallelism } from '../parallel.ts'
import { refreshPrograms, type Registry } from './registry.ts'
import type { ModelInput, Receipt, TokenUsage, PendingProgram, ToolInput } from './types.ts'
import { defaultOutputLimit, InsufficientFundsError, ModelResponseError } from './types.ts'
import { available, repairRole, reserve } from './budget.ts'
import { dayOf, record, spent, state } from './ledger.ts'
import { createMeter, estimateHold, exceedsBounds, fits, holdMeter, settleMeter } from './meter.ts'
import { authorizeTool, customDenial } from './policy.ts'

function currentMeter(b: Board, day: string) {
  const existing = b.resources?.meters?.[day]
  if (existing) return existing
  const value = createMeter()
  // 升级前只记录了次数，无法倒推当日用量。新启用的硬限不能把这些用量按零计算。
  if (b.budget?.day === day) value.unknown = value.unbounded = value.unpriced = b.budget.calls
  return value
}

export function catalog(reg: Registry, b: Board, now: number, role?: string, requested = Infinity,
  brief = !!role && !!reg.model.nativeTools) {
  const callLimit = Math.min(requested, reg.callLimit ?? Infinity)
  const tokenTarget = b.operating?.dailyTokens
  const day = dayOf(b, now)
  const calls = b.budget?.day === day ? b.budget.calls : 0
  const global = !role || has(b, role, 'resources') || role === 'partner'
  let stale = 0
  const grants = (b.resources?.grants ?? []).filter(g => {
    if (b.seats[g.role]?.member!==g.member || (!global && g.role!==role)) return false
    const a=reg.tools.get(g.resource)?.adapter
    if (!a || g.fingerprint !== (a.external ? a.fingerprint : undefined) ||
        !externalAllowed(b,g.resource,g.fingerprint)) { stale++; return false }
    return true
  })
  const tools = []
  for (const [id, { adapter, dailyLimit }] of reg.tools) {
    const d = adapter.descriptor
    const capabilities = d.capabilities.filter(c => global || grants.some(g => g.resource === id && g.capability === c))
    if (!capabilities.length) continue
    const used = spent(b, day, id)
    const disabled = !externalAllowed(b,id,adapter.external ? adapter.fingerprint : undefined)
    const shortened = adapter.external && brief && adapter.guide.length>160
    const credentials = global && adapter.external ? adapter.credentialStatus?.() : undefined
    tools.push({ ...d, capabilities, status: disabled ? 'disabled' : adapter.status(), dailyLimit, used,
      remaining:dailyLimit===null ? null : Math.max(0,dailyLimit-used),
      ...(adapter.external ? { external: true, ...(adapter.files ? {files:true} : {}),
        ...(shortened ? {guide:adapter.guide.slice(0,160)+'…',guideTruncated:true} : {guide:adapter.guide}),
        ...(credentials?.length ? {credentials} : {})
      } : {}) })
  }
  const meter = currentMeter(b,day)
  const account = !role || role === 'commander' || role === 'partner' ? balanceView(b, reg.balance, now) : undefined
  const warnings = [
    ...(global && reg.programWarning ? [reg.programWarning] : []),
    ...(stale ? [stale+' 项工具授权失效，请核对当前资源并按需重新授权。'] : []),
    ...(account?.stale ? ['余额缺失或过期，请核对最近成功采样时间'] : []),
    ...(waitingForFunds(b, reg.balance) ? ['等待 DeepSeek 账户恢复可用余额'] : []),
    ...(tokenTarget !== undefined && meter.tokens >= tokenTarget ? ['今日 Token 预算已用完'] : []),
    ...(calls >= callLimit ? ['共享调用次数已用完'] : []),
    ...(meter.blocked ? ['用量超出预估，停止请求'] : []),
    ...(meter.unknown ? ['存在未确认用量，请核对供应商账单'] : []),
    ...(reg.meter.dailyMicros === undefined ? ['未配置费用硬限，调用次数不等于账户余额'] : []),
  ]
  return {
    warnings,
    ...(global && reg.disk ? {disk:{...reg.disk(), extraBuilds:b.retainBuilds??0}} : {}),
    day, parallelism: parallelism(b, reg.maxWorkers),
    model: { ...reg.model.descriptor, status: reg.model.status(), meter, ...(account ? { account } : {}),
      dailyLimit: Number.isFinite(callLimit) ? callLimit : null, used: calls,
      remaining: Number.isFinite(callLimit) ? Math.max(0, callLimit - calls) : null, tokenTarget,
      dailyTokens: reg.meter.dailyTokens, dailyMicros: reg.meter.dailyMicros },
    tools, grants: grants.map(({fingerprint,grantId,...g}) => {
      const used = spent(b, day, g.resource, g.role, g.capability)
      return { ...g, used, remaining: g.limit===null ? null : Math.max(0, g.limit - used) }
    }),
  }
}

export function canRequest(reg: Registry, b: Board, role: string, mode: ModelInput['mode'], at: number, limit = Infinity) {
  limit = Math.min(limit, reg.callLimit ?? limit)
  // 维修工不占指挥官的个人次数，仍沿用宿主为指挥官设置的模型策略与停机条件。
  const principal = role === repairRole ? 'commander' : role
  if (b.paused || b.stopped || waitingForFunds(b, reg.balance) || b.seats[principal].suspended || !available(b, role, at, limit)) return false
  if (customDenial(reg, b, principal, 'llm', mode, 1, limit, at)) return false
  const meter = currentMeter(b, dayOf(b, at))
  // 日预算按模型已回报的实际用量判断。并行在途请求仍会结算，硬限继续逐次预留。
  const target = b.operating?.dailyTokens
  if (target !== undefined && (meter.tokens >= target || meter.unknown > 0)) return false
  return fits(meter, estimateHold(reg.meter, (reg.model.maxOutputTokens ?? defaultOutputLimit)(mode)), reg.meter)
}

// 在取得岗位的同一写事务里扣次数、预留用量。模型请求必须等事务提交后再发。
export function reserveModel(reg: Registry, b: Board, role: string, input: ModelInput, at: number, limit = Infinity) {
  if (!Object.hasOwn(b.seats, role)) throw Error('请使用现有岗位请求模型。')
  return reserveRequest(reg, b, role, input, at, limit)
}

export function reserveRepair(reg: Registry, b: Board, input: ModelInput, at: number) {
  if (input.mode !== 'work' || input.tools || input.history) throw Error('维修只支持单轮文本请求。')
  return reserveRequest(reg, b, repairRole, input, at, Infinity)
}

function reserveRequest(reg: Registry, b: Board, role: string, input: ModelInput, at: number, limit: number) {
  if (reg.model.status() !== 'ready' || !reg.model.descriptor.capabilities.includes(input.mode)) {
    throw Error('请检查模型接入配置与能力。')
  }
  if (reg.model.estimate(input) !== 1) throw Error('模型适配器必须按单次请求计数。')
  if (!canRequest(reg, b, role, input.mode, at, limit)) return
  const day = dayOf(b, at)
  const meter = currentMeter(b, day)
  const hold = estimateHold(reg.meter, (reg.model.maxOutputTokens ?? defaultOutputLimit)(input.mode))
  if (!reserve(b, role, at, limit)) return
  const meters = state(b).meters ??= {}
  meters[day] = meter
  holdMeter(meter, hold)
  const repair = role === repairRole
  const entry = record(b, at, { resource: 'llm', capability: repair ? 'repair' : input.mode, role,
    member: repair ? repairRole : b.seats[role].member,
    runtime: !repair && input.mode === 'work' ? 'pi' : undefined,
    units: 1, status: 'reserved', code: 'pending', hold })
  return entry.id
}

export function settleModel(b: Board, id: string, status: 'ok' | 'failed', usage?: TokenUsage) {
  const entry = b.resources?.ledger.findLast(row => row.id === id && row.resource === 'llm')
  if (!entry || entry.status !== 'reserved' || !entry.hold) throw Error('模型请求未预留或已经结算。')
  const meter = b.resources?.meters?.[entry.day]
  if (!meter) throw Error('模型请求缺少对应的用量记录。')
  const before = meter.unknown
  const { costMicros } = settleMeter(meter, entry.hold, usage)
  entry.status = status
  entry.code = status === 'failed' ? 'request_failed' : 'usage_unknown'
  if (usage && meter.unknown === before) {
    entry.usage = { input: usage.input, output: usage.output, cached: usage.cached }
    entry.usageSignal = b.feedbackSequence = (b.feedbackSequence ?? 0) + 1
    entry.costMicros = costMicros
    if (exceedsBounds(entry.hold, usage)) entry.code = 'bound_exceeded'
    else entry.code = status === 'ok' ? 'ok' : 'invalid_response'
  }
}

// 独立结算。不论后续决定格式、会话、卡片版本是否有效，已经发生的请求都要计量。
export async function invokeModel(reg: Registry, id: string, input: ModelInput, edit: (fn: (b: Board) => void) => void) {
  return (await invokeMetered(reg, id, input, edit)).value
}

export async function invokeMetered(reg: Registry, id: string, input: ModelInput, edit: (fn: (b: Board) => void) => void) {
  let result
  let context: import('../context-usage.ts').ContextSize | undefined
  function settle(status: 'ok' | 'failed', usage?: TokenUsage, insufficient = false) {
    edit(b => {
      // HTTP 402 在推理前拒绝，仍记一次请求，并退回未使用的 Token 和费用预留。
      settleModel(b, id, status, insufficient ? { input: 0, output: 0, cached: 0 } : usage)
      const row = b.resources!.ledger.findLast(r => r.id === id)!
      if (insufficient && reg.balance) {
        row.code = 'insufficient_balance'
        markInsufficientFunds(b, reg.balance)
      }
      if (context) row.context = context
    })
  }
  try {
    result = await reg.model.execute({ ...input, onContext: size => { context = size } })
  } catch (error) {
    settle('failed', error instanceof ModelResponseError ? error.usage : undefined, !!reg.balance && error instanceof InsufficientFundsError)
    throw error
  }
  settle('ok', result.usage)
  return result
}

// 本地纯函数随事务提交。外部调用仅在此处预留，提交成功后才允许在锁外执行。
export function useTool(reg: Registry, b: Board, role: string, card: number, args: string[], now: number): Receipt | PendingProgram {
  const [resource, capability, text] = args
  if (b.paused || !text?.trim() || text.length > 8192 || !/^[a-z][a-z0-9._-]{0,63}$/.test(resource) ||
      !/^[a-z][a-z0-9._-]{0,63}$/.test(capability)) throw Error('资源参数无效或组织已暂停。')
  const input:ToolInput = { capability, text }
  let invalid=false
  if (args[3]!==undefined) {
    try { input.files=filePlan(args[3]) } catch { invalid=true }
  }
  const permission = invalid ? 'invalid_files' : authorizeTool(reg, b, role, resource, input, now)
  const member = b.seats[role].member
  const entry = record(b, now, { resource, capability, role, member, card, status: 'denied',
    code: typeof permission === 'string' ? permission : 'pending', units: typeof permission === 'string' ? 0 : permission.units })
  let output: string | undefined
  if (typeof permission !== 'string') {
    if (permission.adapter.external) {
      entry.status = 'reserved'
      entry.code = 'in_flight'
      entry.fingerprint = permission.grant.fingerprint
      entry.grantId = permission.grant.grantId
      return { pending: true, id: entry.id, adapter: permission.adapter, input, current: () => {
        const active=reg.tools.get(resource)
        if (active?.current && !active.current()) {
          refreshPrograms(reg)
          return
        }
        return active?.adapter.external ? active.adapter : undefined
      } }
    }
    try {
      const result = permission.adapter.execute(input)
      if (typeof result.value !== 'string' || result.value.length > 8192) throw Error()
      output = result.value
      entry.status = 'ok'
      entry.code = 'ok'
    } catch {
      entry.status = 'failed'
      entry.code = 'adapter_failed'
    }
  }
  return { id: entry.id, at: entry.at, resource, capability, role, member, output, code: entry.code,
    status: entry.status === 'ok' || entry.status === 'failed' ? entry.status : 'denied' }
}
