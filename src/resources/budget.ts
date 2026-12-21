import type { Board } from '../board.ts'
import { dayOf } from './ledger.ts'

// 所有模型调用保留原有日计数，旧项目无需清空看板。
export function available(b: Board, role: string, now: number, hardLimit: number) {
  const budget = b.budget?.day === dayOf(b, now) ? b.budget : undefined
  const cap = role === 'partner' ? hardLimit : b.seats[role].dailyLimit ?? hardLimit
  return (budget?.calls ?? 0) < hardLimit && (budget?.byRole?.[role] ?? 0) < cap
}

export function reserve(b: Board, role: string, now: number, hardLimit: number) {
  if (!available(b, role, now, hardLimit)) return false
  const day = dayOf(b, now)
  if (!b.budget || day > b.budget.day) b.budget = { day, calls: 0 }
  const counts = b.budget.byRole ??= {}
  counts[role] = (counts[role] ?? 0) + 1
  b.budget.calls++
  return true
}
