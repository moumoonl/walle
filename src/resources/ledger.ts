import { randomUUID } from 'node:crypto'
import type { Board } from '../board.ts'
import type { LedgerEntry, ResourceState } from './types.ts'

export function state(b: Board): ResourceState {
  return b.resources ??= { grants: [], ledger: [] }
}

export function dayOf(b: Board, now: number) {
  const day = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)
  const last = b.resources?.ledger.at(-1)?.day ?? ''
  const budgetDay = b.budget?.day ?? ''
  return [day, last, budgetDay].sort()[2]
}

// 不收集密钥、提示词、模型回答、工具输入和个人笔记。
export function record(b: Board, now: number, fields: Omit<LedgerEntry, 'id' | 'at' | 'day'>) {
  const entry: LedgerEntry = {
    ...fields, id: randomUUID(), at: new Date(now).toISOString(), day: dayOf(b, now),
  }
  state(b).ledger.push(entry)
  return entry
}

export function spent(b: Board, day: string, resource: string, role?: string, capability?: string, through?: LedgerEntry) {
  let used = 0
  let later = false
  for (const row of b.resources?.ledger ?? []) {
    // 降额时优先保留较早的预留。后续已启动或已结算的委托仍须计入。
    if (later && row.status === 'reserved' && row.code === 'in_flight') continue
    if (row === through) later = true
    if (row.day === day && row.resource === resource && (!role || role === row.role) &&
        (!capability || capability === row.capability)) used += row.units
  }
  return used
}
