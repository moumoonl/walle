import { requirePower } from '../contracts.ts'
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
  const limit = raw === undefined ? 0 : Number(raw)
  // 工具卸载后依然允许撤销既有授权，避免重新注册时恢复旧权限。
  if (raw !== undefined) {
    const tool = reg.tools.get(resource)
    if (!tool?.adapter.descriptor.capabilities.includes(capability)) throw Error('未注册的工具或能力。')
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit > tool.dailyLimit) {
      throw Error('岗位限额须为项目资源上限以内的非负整数。')
    }
  }
  const grants = state(b).grants
  const index = grants.findIndex(g => match(g, role, resource, capability))
  if (index < 0 && raw === undefined) throw Error('该岗位没有这项授权。')
  if (index >= 0) grants.splice(index, 1)
  const grant = { role, member: b.seats[role].member, resource, capability, limit }
  if (raw !== undefined) grants.push(grant)
  const status = raw === undefined ? 'revoked' : 'granted'
  record(b, now, { ...grant, status, code: status, units: 0, operator: b.seats[actor].member })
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
  const grant = b.resources?.grants.find(g => match(g, role, resource, capability) && g.member === b.seats[role].member)
  if (!grant) return 'not_granted'
  const day = dayOf(b, now)
  const remaining = item.dailyLimit - spent(b, day, resource)
  const personal = grant.limit - spent(b, day, resource, role, capability)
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
  const refusal = customDenial(reg, b, role, resource, capability, units, item.dailyLimit, now)
  return refusal ?? { adapter: item.adapter, units }
}
