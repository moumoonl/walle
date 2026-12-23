import { requirePower } from '../contracts.ts'
import { externalAllowed } from '../capabilities.ts'
import type { Board } from '../board.ts'
import type { Registry } from './registry.ts'
import type { Grant, ToolInput } from './types.ts'
import { dayOf, record, spent, state } from './ledger.ts'

function match(g: Grant, role: string, resource: string, capability: string) {
  return g.role === role && g.resource === resource && g.capability === capability
}

// 岗位和任职者同时匹配，换人或撤岗后不得继承授权。
export function clearGrants(b: Board, role: string, now: number, operator: string) {
  if (!b.resources) return
  b.resources.grants = b.resources.grants.filter(g => {
    if (g.role !== role) return true
    record(b, now, { ...g, operator, status: 'revoked', code: 'staff_change', units: 0 })
    return false
  })
}

export function allocate(reg: Registry, b: Board, actor: string, args: string[], now: number) {
  requirePower(b, actor, 'resources')
  const [role, resource, capability, raw] = args
  if (!Object.hasOwn(b.seats, role) || role === 'human') throw Error('授权对象应为现有岗位。')
  const limit = raw === undefined ? 0 : raw==='shared' ? null : Number(raw)
  let fingerprint:string|undefined
  // 工具卸载后依然允许撤销既有授权，避免重新注册时恢复旧权限。
  if (raw !== undefined) {
    const tool = reg.tools.get(resource)
    if (!tool?.adapter.descriptor.capabilities.includes(capability)) throw Error('未注册的工具或能力。')
    if (tool.adapter.external) fingerprint = tool.adapter.fingerprint
    if (!externalAllowed(b,resource,fingerprint)) throw Error('资源已停用或配置有变，请先核对能力目录。')
    if (limit!==null && (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit > (tool.dailyLimit ?? Infinity))) {
      throw Error('岗位限额须为项目资源上限以内的非负整数。')
    }
  }
  const grants = state(b).grants
  const index = grants.findIndex(g => match(g, role, resource, capability))
  if (index < 0 && raw === undefined) throw Error('该岗位没有这项授权。')
  const prior = index >= 0 ? grants.splice(index,1)[0] : undefined
  const grant = { role, member: b.seats[role].member, resource, capability, limit }
  const status = raw === undefined ? 'revoked' : 'granted'
  const row = record(b, now, { ...grant, status, code: status, units: 0, operator: b.seats[actor].member,
    fingerprint:raw===undefined ? prior?.fingerprint : fingerprint })
  if (raw !== undefined) {
    // 同一份部署只调额度时保留在途委托。撤销后重新授权，旧委托不能借新授权启动。
    const grantId = prior?.fingerprint===fingerprint && prior?.member===grant.member ? prior.grantId : undefined
    grants.push(fingerprint ? {...grant,fingerprint,grantId:grantId??row.id} : grant)
  }
  return { ...grant, status }
}

// 额外规则可收紧宿主限制，不能代替或放宽内置的预算、授权和卡片校验。
export type ResourcePolicy = (ctx: {
  resource: string, capability: string, role: string, member: string, units: number,
  day: string, hardLimit: number, now: number
}) => string | undefined

export function customDenial(reg: Registry, b: Board, role: string, resource: string, capability: string,
  units: number, hardLimit: number, now: number) {
  for (const policy of reg.policies) {
    const code = policy({ resource, capability, role, member: b.seats[role].member, units, day: dayOf(b, now), hardLimit, now })
    if (code) return /^[a-z][a-z0-9_]{0,62}$/.test(code) ? code : 'policy_denied'
  }
}

export function authorizeTool(reg: Registry, b: Board, role: string, resource: string, input: ToolInput, now: number) {
  const { capability } = input
  const item = reg.tools.get(resource)
  if (!item?.adapter.descriptor.capabilities.includes(capability)) return 'unknown_capability'
  const fingerprint = item.adapter.external ? item.adapter.fingerprint : undefined
  if (!externalAllowed(b,resource,fingerprint)) return 'capability_disabled'
  const grant = b.resources?.grants.find(g => match(g, role, resource, capability) && g.member === b.seats[role].member)
  if (!grant) return 'not_granted'
  if (input.files && !(item.adapter.external && item.adapter.files)) return 'files_unsupported'
  if (grant.fingerprint !== fingerprint) return 'grant_stale'
  const day = dayOf(b, now)
  const remaining = (item.dailyLimit ?? Infinity) - spent(b, day, resource)
  const personal = (grant.limit===null ? Infinity : grant.limit) - spent(b, day, resource, role, capability)
  if (remaining <= 0) return 'project_limit'
  if (personal <= 0) return 'role_limit'
  let units: number
  try {
    if (item.adapter.status() !== 'ready') return 'unavailable'
    units = item.adapter.estimate(input)
  } catch {
    return 'invalid_estimate'
  }
  if (!Number.isSafeInteger(units) || units <= 0) return 'invalid_estimate'
  if (units > remaining) return 'project_limit'
  if (units > personal) return 'role_limit'
  const refusal = customDenial(reg, b, role, resource, capability, units, item.dailyLimit ?? Infinity, now)
  return refusal ?? { adapter: item.adapter, units, grant }
}
