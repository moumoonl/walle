import { ExchangeError, FileExchange } from '../file-exchange.ts'
import { publishFiles, WorkspaceConflict, WorkspaceError } from '../workspace.ts'
import { has } from '../contracts.ts'
import { externalAllowed } from '../capabilities.ts'
import { ProgramError } from '../../adapters/program.ts'
import { attachReceipt, sessionRole, type Board } from '../board.ts'
import { transact } from '../store.ts'
import { returnReceipt } from '../wake.ts'
import { spent } from './ledger.ts'
import type { PendingProgram, Receipt } from './types.ts'

type Result = Pick<Receipt, 'code' | 'status' | 'output' | 'inputs' | 'outputs'>
export function deliver(b: Board, id: string, result: Result, now: number, wake: boolean) {
  const entry = b.resources?.ledger.findLast(row => row.id === id)
  const card = b.cards.find(c => c.pendingResource === id)
  if (!card || entry?.status !== 'reserved' || entry.card !== card.id ||
    entry.role !== card.role || entry.member !== b.seats[card.role]?.member) throw Error('外部请求已结算或与在途事项不符。')
  const { resource, capability, role, member } = entry
  delete entry.executorPid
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
  const exchange=job.input.files ? new FileExchange(root,job.input.files) : undefined
  const stop = new AbortController()
  const active = signal ? AbortSignal.any([stop.signal,signal]) : stop.signal
  const timer = setInterval(() => {
    try {
      if (transact(root, page, b => b.paused || b.stopped)) stop.abort()
    } catch { stop.abort() }
  }, 500)
  try {
    // 复制和校验时不占用看板锁。文件准备时间可能很长，启动前重新核实预留、授权与配置。
    let denied:string|undefined
    if (exchange) try { await exchange.prepare(active) }
    catch (error) {
      denied=active.aborted ? 'cancelled_before_start' : error instanceof ExchangeError ? error.code :
        error instanceof WorkspaceConflict ? 'output_exists' : error instanceof WorkspaceError ? 'invalid_path' : 'file_unavailable'
    }
    return await execute(root,page,job,now,wake,active,exchange,denied)
  } finally {
    clearInterval(timer)
    exchange?.dispose()
  }
}

async function execute(root:string,page:string,job:PendingProgram,now:()=>number,wake:boolean,signal:AbortSignal,
  exchange?:FileExchange,denied?:string):Promise<Receipt> {
  // 目录在事务外复查。已替换、已卸载、凭据失效的程序不能借用先前的预留。
  const current=job.current()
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
    const overLimit = grant && grant.limit!==null && spent(b, pending.day, pending.resource, pending.role, pending.capability, pending) > grant.limit
    const changed = !current || current.fingerprint!==pending.fingerprint ||
      job.adapter.fingerprint!==pending.fingerprint || (!pending.fingerprint && current!==job.adapter) ||
      grant?.fingerprint!==pending.fingerprint || grant?.grantId!==pending.grantId ||
      !externalAllowed(b,pending.resource,pending.fingerprint) || current.status()!=='ready'
    if (b.paused || b.stopped || signal.aborted || !grant || overLimit || changed || denied) {
      pending.units = 0
      return deliver(b, job.id, { status: 'denied', code: overLimit ? 'role_limit' : denied ?? 'cancelled_before_start' }, now(), wake)
    }
    pending.code = 'running'
    pending.startedAt = new Date(now()).toISOString()
    pending.executorPid = process.pid
  })
  if (cancelled) return cancelled
  let result:Result
  try {
    const { value } = await job.adapter.execute(job.input,signal,exchange)
    if (typeof value !== 'string' || !value.trim() || value.length > 8192) throw Error()
    result = { status: 'ok', code: 'ok', output: value }
  } catch (error) {
    result = { status: 'failed', code: error instanceof ProgramError || error instanceof ExchangeError ? error.code : 'adapter_failed' }
  }
  if (exchange?.manifest.inputs.length)
    result.inputs=exchange.manifest.inputs.map(({path,revision,bytes})=>({path,revision,bytes}))
  const publishing=exchange && exchange.plan.outputs.length && result.status==='ok'
  const adapter=publishing ? job.current() : undefined
  return transact(root,page,b=>{
    const at=now()
    if (publishing && exchange) {
      const entry=b.resources?.ledger.findLast(row=>row.id===job.id)
      const active=entry && entry.status==='reserved' && entry.code==='running' &&
        b.seats[entry.role]?.member===entry.member &&
        b.cards.some(c=>c.id===entry.card && c.role===entry.role && c.pendingResource===job.id) &&
        b.resources?.grants.some(g=>g.role===entry.role && g.member===entry.member &&
          g.resource===entry.resource && g.capability===entry.capability && g.grantId===entry.grantId &&
          g.fingerprint===entry.fingerprint) && adapter && adapter.fingerprint===entry.fingerprint &&
        externalAllowed(b,entry.resource,entry.fingerprint)
      // 已启动的外部操作照实计费。暂停、撤权及冲突时不再向工作区发布文件。
      if (b.paused || b.stopped || signal.aborted || !active || !entry) {
        result={status:'failed',code:'publication_cancelled',inputs:result.inputs}
      } else try {
        if (exchange.staged.length!==exchange.plan.outputs.length) throw new ExchangeError('missing_output')
        publishFiles(root,exchange.staged,entry.member,at,job.id)
        result.outputs=exchange.staged.map(({path,revision,bytes})=>({path,revision,bytes}))
      } catch (error) {
        result={status:'failed',code:error instanceof WorkspaceConflict ? 'output_exists' :
          error instanceof ExchangeError ? error.code : 'publication_unconfirmed',inputs:result.inputs}
      }
    }
    return deliver(b,job.id,result,at,wake)
  })
}

export function executorActive(pid?: number) {
  if (!pid) return false
  try { process.kill(pid,0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code!=='ESRCH' }
}

// 崩溃后无法从本地判断外部是否已完成。资源管理者核实后显式关单，保留预留消耗，绝不重发。
export function closeUnknown(b: Board, sid: string, id: string, now: number) {
  if (b.paused || !has(b,sessionRole(b,sid),'resources')) throw Error('核销未决请求需要指挥官或 resources 职权。')
  const pid = b.resources?.ledger.findLast(row => row.id === id)?.executorPid
  if (executorActive(pid)) throw Error('执行请求的进程仍在，请等待回执。')
  return deliver(b, id, { status: 'failed', code: 'outcome_unknown' }, now, true)
}
