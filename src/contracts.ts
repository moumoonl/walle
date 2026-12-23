import type { Board } from './board.ts'

// 岗位获得的是可组合的职权。工具目录和每次执行从同一份现行契约取值。
export const powers = ['staff', 'dispatch', 'review', 'resources', 'schedule', 'govern', 'link', 'evolve', 'delegate'] as const
export type Power = typeof powers[number]
export type Contract = {
  revision: number, by: string, at: string, role: string, terms: string, powers: Power[], deliverTo: string
}
export function permissions(b: Board, role: string): readonly Power[] {
  // 旧实例曾允许给伙伴签管理契约。保留历史，但不再把沟通入口变成被管理岗位。
  return role === 'commander' ? powers : role === 'partner' ? [] : b.seats[role]?.contract?.powers ?? []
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
  if (role === 'partner' || deliverTo === 'partner') throw Error('伙伴独立负责与人沟通，不签管理契约或承接岗位交付。')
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
  return applyContract(b, entry)
}

// 接收岗位即将撤销。避免以后同名新岗位自动接管交付。
export function retireReceiver(b: Board, role: string, at: string) {
  for (const { contract } of Object.values(b.seats)) {
    if (contract?.deliverTo !== role) continue
    applyContract(b, { ...contract, revision: contract.revision + 1, deliverTo: 'commander', at, by: 'system' })
  }
}

// 改签与撤销接收岗走同一次交接。以仍待验收的卡为准，原通知可能已读、合并或因指定等待对象而未发出。
function applyContract(b: Board, entry: Contract) {
  const { role, deliverTo, at } = entry
  const previous = receiver(b, role)
  b.seats[role].contract = entry
  ;(b.contractHistory ??= []).push(entry)
  if (previous === deliverTo) return entry

  b.alarms = b.alarms.filter(a=>a.trigger.kind!=='report' || a.trigger.from!==role || a.role===deliverTo)
  // 只撤回这个交付方的普通交付及定向等待提醒，保留其他交付、消息和独立的状态订阅。
  b.inbox = b.inbox.filter(n => !(n.role === previous && n.from === role && n.submitted &&
    (n.cause === 'review' || n.cause.startsWith(role + ' 已交付 #'))))
  const cardIds = b.cards.filter(c => c.role === role && c.stage === 'review').map(c => c.id)
  if (cardIds.length) b.inbox.push({
    id: ++b.sequence, alarm: -2, role: deliverTo, from: role, submitted: true, admitted: true, created: at,
    cause: 'review', reason: role + ' 的待验收事项已转交本席 #' + cardIds.join('、#'),
    count: cardIds.length, cardIds, reviewCard: cardIds.length === 1 ? cardIds[0] : undefined,
  })
  return entry
}

export function receiver(b: Board, role: string) {
  if (role === 'partner') return 'commander'
  const to = b.seats[role]?.contract?.deliverTo
  return to && to !== 'partner' && Object.hasOwn(b.seats, to) ? to : 'commander'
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
