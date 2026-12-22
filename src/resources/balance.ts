import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { BalanceSource, CnyBalance } from '../../adapters/llm/deepseek-balance.ts'
import type { Board } from '../board.ts'
import { transact } from '../store.ts'
import { notify } from '../wake.ts'
import { state } from './ledger.ts'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const period = 10 * minute
const date = (at: number) => new Date(at + 8 * hour).toISOString().slice(0, 10)
const round = (n: number) => Number(n.toFixed(10))

type Daily = { day: string, spent: number, observedMs: number, skipped: number }
type Sample = CnyBalance & { at: number }
export type BalanceHistory = {
  rejected?: true, recoveryDue?: true,
  last?: Sample, daily: Daily[], unallocated: number, error?: string,
  pending?: { id: string, until: number }, attempted?: number
}

function accountHistory(b: Board, source: BalanceSource) {
  const accounts = state(b).balanceHistory ??= {}
  return accounts[source.scope] ??= { daily: [], unallocated: 0 }
}

// 只依据已确认的余额或模型拒付状态阻止新请求，查询超时不会自行停工或解锁。
function exhausted(history?: BalanceHistory) {
  return !!history?.rejected || (!!history?.last && (!history.last.available || history.last.total <= 0))
}

export function waitingForFunds(b: Board, source?: Pick<BalanceSource, 'scope'>) {
  return !!source && exhausted(b.resources?.balanceHistory?.[source.scope])
}

export function markInsufficientFunds(b: Board, source: BalanceSource) {
  const history = accountHistory(b, source)
  history.rejected = true
  delete history.recoveryDue
  // 不能让拒付前已经飞出的余额查询解除等待。
  delete history.pending
}

function deliverRecovery(b: Board, history: BalanceHistory, at: number) {
  if (!history.recoveryDue || b.paused || b.stopped || exhausted(history)) return
  notify(b, 'commander', 'funds_restored',
    'DeepSeek 专用账户资金已恢复。请核对最新余额、待办和已有回执，自主决定后续投入。', at)
  delete history.recoveryDue
}

// 专用人民币账户以可用总余额的减少量记账。按成功采样的结束日归集，不冲减充值前的消耗。
function addSample(history: BalanceHistory, sample: Sample) {
  const previous = history.last
  if (previous && sample.at < previous.at) {
    history.error = '本机时钟回退，保留原余额记录'
    return
  }
  history.last = sample
  delete history.rejected
  const today = date(sample.at)
  if (history.daily.at(-1)?.day !== today) history.daily.push({ day: today, spent: 0, observedMs: 0, skipped: 0 })
  if (!previous) return
  const row = history.daily.at(-1)!
  const elapsed = sample.at - previous.at
  const drop = Math.max(0, round(previous.total - sample.total))
  if (elapsed > 3 * period || sample.total > previous.total ||
      sample.toppedUp > previous.toppedUp || sample.granted > previous.granted) {
    // 长时间离线或到账时无法准确拆到各日。已观测的净减少仍计入累计值。
    history.unallocated = round(history.unallocated + drop)
    row.skipped++
    return
  }
  row.spent = round(row.spent + drop)
  row.observedMs += elapsed
}

// 看门狗与终端共享短租约。网络请求在两次事务之间，既不占调度锁也不占模型预算。
export async function refreshBalance(root: string, page: string, source: BalanceSource,
  { manual = false, now = Date.now, signal }: { manual?: boolean, now?: () => number, signal?: AbortSignal } = {}) {
  const id = randomUUID()
  const claimed = transact(root, page, b => {
    if (!manual && (b.paused || signal?.aborted)) return false
    const at = now()
    const history = accountHistory(b, source)
    deliverRecovery(b, history, at)
    if (history.pending && history.pending.until > at) return history.pending.id
    const interval = exhausted(history) ? minute : period
    if (!manual && history.attempted !== undefined && at >= history.attempted && at - history.attempted < interval) return false
    history.pending = { id, until: at + 15_000 }
    history.attempted = at
    return true
  })
  if (typeof claimed === 'string' && manual) {
    // 另一个岗位或看门狗已在查同一账户，等待这次结果，避免并发重复请求。
    for (let i = 0; i < 55 && !signal?.aborted; i++) {
      await sleep(100)
      const pending = transact(root, page, b => b.resources?.balanceHistory?.[source.scope]?.pending?.id)
      if (pending !== claimed) break
    }
  }
  if (claimed !== true) return
  const result = await source.read(signal).catch(() => ({ error: '余额查询未完成' }))
  transact(root, page, b => {
    const history = b.resources?.balanceHistory?.[source.scope]
    if (history?.pending?.id !== id) return
    delete history.pending
    if ('error' in result) history.error = result.error
    else {
      const wasEmpty = exhausted(history)
      const at = now()
      delete history.error
      addSample(history, { ...result, at })
      if (exhausted(history)) delete history.recoveryDue
      else if (wasEmpty && !b.stopped) history.recoveryDue = true
      deliverRecovery(b, history, at)
    }
  })
}

export function balanceView(b: Board, source: BalanceSource | undefined, now: number, details = false) {
  if (!source) return
  const history = b.resources?.balanceHistory?.[source.scope]
  const sample = history?.last
  const refreshing = history?.pending && history.pending.until > now
  const stale = !sample || !!history?.rejected || !!refreshing || !!history?.error || sample.at > now || now - sample.at > 3 * period
  const today = date(now)
  const daily = history?.daily.filter(row => row.day >= date(now - 6 * day) && row.day <= today) ?? []
  const current = daily.find(r => r.day === today)
  const ms = daily.reduce((n, r) => n + r.observedMs, 0)
  const spent = daily.reduce((n, r) => n + r.spent, 0)
  const average = ms >= hour ? round(spent * day / ms) : null
  let days: number | null = null
  if (sample && !stale) {
    if (sample.total <= 0) days = 0
    else if (average && sample.available) days = sample.total / average
  }
  return {
    provider: 'DeepSeek', currency: 'CNY', stale, error: refreshing ? '余额刷新中' : history?.error,
    waitingForFunds: exhausted(history),
    asOf: sample ? new Date(sample.at).toISOString() : null, available: sample?.available ?? null,
    balance: sample?.total ?? null, granted: sample?.granted, toppedUp: sample?.toppedUp,
    todaySpent: current?.observedMs ? current.spent : null, dailyAverage: average,
    observedHours: Number((ms / hour).toFixed(2)), skippedIntervals: daily.reduce((n, r) => n + r.skipped, 0),
    estimatedDays: days === null ? null : Number(days.toPrecision(3)),
    ...(details && history ? { daily, unallocated: history.unallocated,
      cumulative: round(history.daily.reduce((n, r) => n + r.spent, history.unallocated)) } : {}),
  }
}

export function balanceText(view: ReturnType<typeof balanceView>) {
  if (!view) return '余额查询需要配置 DeepSeek 官方直连接口和 Key。'
  const lines = ['DeepSeek 人民币账户 · ' + (view.asOf ?? '暂无成功采样') +
    (view.error ? ' · ' + view.error : '') + (view.stale ? ' · 数据缺失或已过期' : '')]
  if (view.waitingForFunds) lines.push('等待充值 · 暂停新模型请求。看门狗运行时会复查，确认余额恢复后自动唤醒。')
  if (view.balance !== null) {
    lines.push('余额 ' + view.balance + ' 元（充值 ' + view.toppedUp + ' 元，赠金 ' + view.granted + ' 元）',
      '今日消耗 ' + (view.todaySpent === null ? '待采样' : view.todaySpent + ' 元') +
      '，日均消耗 ' + (view.dailyAverage === null ? '待采样' : view.dailyAverage + ' 元') +
      '，预计可用 ' + (view.estimatedDays === null ? '暂无法估算' : view.estimatedDays + ' 天'))
    if (view.daily) {
      lines.push('累计观测消耗 ' + view.cumulative + ' 元，其中未分配到具体日期 ' + view.unallocated + ' 元。',
        '近 7 个自然日有效观测 ' + view.observedHours + ' 小时，跳过 ' + view.skippedIntervals + ' 段。')
      for (const row of view.daily) lines.push('  ' + row.day + '  ' + (row.observedMs ? row.spent + ' 元' : '待采样') +
        '，有效观测 ' + (row.observedMs / hour).toFixed(2) + ' 小时')
    }
  }
  return lines.join('\n')
}
