import type { Board } from './board.ts'
import { canWake } from './wake.ts'

// 以看板为准，多个看门狗共用同一份名额。委托等待期间已交回会话，仍算占用该岗。
export function parallelism(b: Board, hostMax?: number) {
  const max = Math.min(b.operating?.maxWorkers ?? hostMax ?? 8, hostMax ?? Infinity)
  const requested = b.parallel ?? Math.min(2, max)
  const limit = Math.min(requested, max)
  const pending = new Set(b.cards.filter(c => c.pendingResource).map(c => c.role))
  const active: string[] = []
  const idle = new Set<string>()
  for (const [role, seat] of Object.entries(b.seats)) {
    if (role === 'partner' || role === 'commander') continue
    if (seat.session?.leaseUntil !== undefined || pending.has(role)) active.push(role)
    else if (!seat.session && !seat.suspended) idle.add(role)
  }
  const queued = new Set<string>()
  for (const n of b.inbox) {
    if (idle.has(n.role) && !n.workError && canWake(n)) queued.add(n.role)
  }
  return { max, requested, limit, active, available: Math.max(0, limit - active.length), queued: [...queued] }
}
