import type { Board } from './board.ts'

// 岗位获得的是可组合的职权。工具目录和每次执行从同一份现行契约取值。
export const powers = ['staff', 'dispatch', 'review', 'resources', 'schedule', 'govern', 'link', 'evolve', 'delegate'] as const
export type Power = typeof powers[number]
export type Contract = {
  revision: number, by: string, at: string, role: string, terms: string, powers: Power[], deliverTo: string
}
export function permissions(b: Board, role: string): readonly Power[] {
  return role === 'commander' ? powers : b.seats[role]?.contract?.powers ?? []
}
export function has(b: Board, role: string, power: Power) {
  return permissions(b, role).includes(power)
}
export function requirePower(b: Board, role: string, power: Power) {
  if (!has(b, role, power)) throw Error('须由 commander 或持有 ' + power + ' 职权的岗位操作。')
}

export function setContract(b: Board, actor: string, args: string[], at: string) {
  requirePower(b, actor, 'delegate')
  const [role, base, rights, deliverTo, terms] = args
  const target = b.seats[role]
  if (args.length !== 5 || !Object.hasOwn(b.seats, role) || role === 'commander' || role === actor ||
    !Object.hasOwn(b.seats, deliverTo) || role === deliverTo || !terms.trim() || terms.length > 2048) {
    throw Error('请提供现有岗位、独立交付对象和约定。')
  }
  if (String(target.contract?.revision ?? 0) !== base) throw Error('岗位契约版本已改变。')
  const next = rights === '-' ? [] : rights.split(',') as Power[]
  const prior = target.contract?.powers ?? []
  if ([...next, ...prior].some(p => !has(b, actor, p))) throw Error('不能授予或改动自己没有的职权。')
  const entry: Contract = { role, revision: Number(base) + 1, powers: [...new Set(next)], terms, deliverTo,
    by: b.seats[actor].member, at }
  // 交付去向改变后，原接收方的旧等待条件不再成立。
  b.alarms = b.alarms.filter(a=>a.trigger.kind!=='report' || a.trigger.from!==role || a.role===deliverTo)
  target.contract = entry
  ;(b.contractHistory ??= []).push(entry)
  return entry
}

export function receiver(b: Board, role: string) {
  const to = b.seats[role]?.contract?.deliverTo
  return to && Object.hasOwn(b.seats, to) ? to : 'commander'
}

export function organizationView(b: Board, role: string) {
  return {
    direction: b.direction,
    powers: permissions(b, role),
    playbook: b.seats[role]?.playbook,
    programs: b.programs?.map(p => ({ name: p.name, version: p.version, event: p.current?.event,
      description: p.current?.description, role: p.current?.role, fault: p.fault })),
  }
}
