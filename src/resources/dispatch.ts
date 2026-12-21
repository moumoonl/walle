import { has } from '../contracts.ts'
import { ProgramError } from '../../adapters/program.ts'
import { attachReceipt, sessionRole, type Board } from '../board.ts'
import { transact } from '../store.ts'
import { returnReceipt } from '../wake.ts'
import { spent } from './ledger.ts'
import type { PendingProgram, Receipt } from './types.ts'

export function deliver(b: Board, id: string, result: Pick<Receipt, 'code' | 'status' | 'output'>, now: number, wake: boolean) {
  const entry = b.resources?.ledger.findLast(row => row.id === id)
  const card = b.cards.find(c => c.pendingResource === id)
  if (!card || entry?.status !== 'reserved' || entry.card !== card.id ||
    entry.role !== card.role || entry.member !== b.seats[card.role]?.member) throw Error('外部请求已结算或与在途事项不符。')
  const { resource, capability, role, member } = entry
  delete entry.executorPid
  entry.startedAt = entry.at
  entry.status = result.status
  entry.code = result.code
  entry.at = new Date(now).toISOString()
  const receipt: Receipt = { id, resource, capability, role, member, at: entry.at, ...result }
  const previous = card.receipts?.at(-1)
  delete card.pendingResource
  attachReceipt(b, card, receipt)
  if (wake && !b.stopped && (result.status === 'ok' || !previous || previous.status === 'ok')) {
    returnReceipt(b, card, now, true)
  }
  return receipt
}

// 预留已提交。只在本进程持有任务文本，不在账本存命令、参数或程序的环境变量。
export async function dispatch(root: string, page: string, job: PendingProgram, now: () => number,
  wake: boolean, signal?: AbortSignal): Promise<Receipt> {
  // 只有未领取的预留能开始一次。重复投递、已核销或已暂停的请求不得拉起进程。
  const cancelled = transact(root, page, b => {
    const pending = b.resources?.ledger.findLast(row => row.id === job.id)
    if (pending?.status !== 'reserved' || pending.code !== 'in_flight' ||
      pending.resource !== job.adapter.descriptor.id || pending.capability !== job.input.capability ||
      !b.cards.some(card => card.id === pending.card && card.pendingResource === job.id)) {
      throw Error('请求已执行或不再有效。')
    }
    const grant = b.resources?.grants.find(g => g.role === pending.role && g.member === pending.member &&
      g.resource === pending.resource && g.capability === pending.capability)
    const overLimit = grant && spent(b, pending.day, pending.resource, pending.role, pending.capability, pending) > grant.limit
    if (b.paused || signal?.aborted || !grant || overLimit) {
      pending.units = 0
      return deliver(b, job.id, { status: 'denied', code: overLimit ? 'role_limit' : 'cancelled_before_start' }, now(), wake)
    }
    pending.code = 'running'
    pending.executorPid = process.pid
  })
  if (cancelled) return cancelled
  const stop = new AbortController()
  const timer = setInterval(() => {
    try {
      if (transact(root, page, b => b.paused)) stop.abort()
    } catch { stop.abort() }
  }, 500)
  let result: Pick<Receipt, 'code' | 'status' | 'output'>
  try {
    const { value } = await job.adapter.execute(job.input, signal ? AbortSignal.any([stop.signal, signal]) : stop.signal)
    if (typeof value !== 'string' || !value.trim() || value.length > 8192) throw Error()
    result = { status: 'ok', code: 'ok', output: value }
  } catch (error) {
    result = { status: 'failed', code: error instanceof ProgramError ? error.code : 'adapter_failed' }
  } finally { clearInterval(timer) }
  return transact(root, page, b => deliver(b, job.id, result, now(), wake))
}

// 崩溃后无法从本地判断外部是否已完成。资源管理者核实后显式关单，保留预留消耗，绝不重发。
export function closeUnknown(b: Board, sid: string, id: string, now: number) {
  if (b.paused || !has(b,sessionRole(b,sid),'resources')) throw Error('核销未决请求需要指挥官或 resources 职权。')
  const pid = b.resources?.ledger.findLast(row => row.id === id)?.executorPid
  if (pid) {
    let active = true
    try { process.kill(pid, 0) } catch (error) { active = (error as NodeJS.ErrnoException).code !== 'ESRCH' }
    if (active) throw Error('执行请求的进程仍在，请等待回执。')
  }
  return deliver(b, id, { status: 'failed', code: 'outcome_unknown' }, now, true)
}
