import type { BalanceHistory } from './balance.ts'
import type { MeterHold, MeterState } from './meter.ts'
import type { ContextSize } from '../context-usage.ts'

export type ToolSpec = { name: string, description: string, parameters: object }
// 参数保留模型原文。Pi 校验参数，并通过同一个调用编号把结果交还模型。
export type ToolCall = { id: string, name: string, arguments: string }
export type ToolExchange = { calls: ToolCall[], results: { id: string, content: string }[] }
export type ModelInput = {
  mode: 'work' | 'briefing', system: string, payload: string, signal?: AbortSignal,
  tools?: ToolSpec[], history?: ToolExchange[],
  onContext?: (size: ContextSize) => void
}
export type TokenUsage = { input: number, output: number, cached?: number }
// 只携带已校验的用量。不可用的模型正文和上游错误都不交给调用方。
export class ModelResponseError extends Error {
  readonly usage?: TokenUsage
  constructor(message: string, usage?: TokenUsage) {
    super(message)
    this.usage = usage
  }
}
export class InsufficientFundsError extends ModelResponseError {}
export type FileRef = { path: string, revision: string, bytes: number }
export type FilePlan = { inputs: Omit<FileRef,'bytes'>[], outputs: string[] }
export type ToolInput = { capability: string, text: string, files?: FilePlan }
export type ResourceDescriptor = {
  id: string, name: string, kind: 'model' | 'tool', capabilities: readonly string[]
}
export type ResourceResult<T> = { value: T, usage?: TokenUsage, toolCalls?: ToolCall[] }
export interface ResourceAdapter<I, O> {
  readonly descriptor: ResourceDescriptor
  status(): 'ready' | 'unconfigured'
  estimate(input: I): number
  execute(input: I): ResourceResult<O> | Promise<ResourceResult<O>>
}
export function defaultOutputLimit(mode: ModelInput['mode']) {
  return mode === 'work' ? 4096 : 512
}
export interface ModelAdapter extends ResourceAdapter<ModelInput, string> {
  readonly nativeTools?: boolean
  maxOutputTokens?(mode: ModelInput['mode']): number
}
// 本地模拟能力必须是同步、无外部副作用的纯函数，才能与看板一起回滚。
export interface SimulationAdapter extends ResourceAdapter<ToolInput, string> {
  readonly external?: false
  execute(input: ToolInput): ResourceResult<string>
}

// 外部程序只接收本次委托。可执行路径、参数和环境由部署者登记。
export interface ProgramAdapter extends ResourceAdapter<ToolInput, string> {
  readonly external: true
  readonly guide: string
  readonly files?: true
  readonly fingerprint?: string
  readonly credentialStatus?: () => { key: string, status: 'configured' | 'removed' | 'stale' | 'missing' | 'environment' }[]
  execute(input: ToolInput, signal?: AbortSignal, exchange?: import('../file-exchange.ts').FileExchange): Promise<ResourceResult<string>>
}

export type PendingProgram = { pending: true, id: string, adapter: ProgramAdapter, input: ToolInput,
  current: () => ProgramAdapter | undefined }

export type Receipt = {
  id: string, resource: string, capability: string, at: string, role: string, member: string,
  signalId?: number
  inputs?: FileRef[], outputs?: FileRef[]
  status: 'ok' | 'denied' | 'failed', code: string, output?: string
}
export type Grant = { role: string, member: string, resource: string, capability: string, limit: number | null,
  fingerprint?: string, grantId?: string }
export type LedgerEntry = {
  context?: ContextSize
  usageSignal?: number
  startedAt?: string
  executorPid?: number
  alertedAt?: string
  runtime?: 'pi'
  piRun?: string
  piStep?: number
  runtimeStatus?: 'completed' | 'failed'
  workStatus?: 'saved' | 'failed' | 'stale' | 'waiting_funds'
  workError?: string
  correctionOf?: string
  fingerprint?: string
  grantId?: string
  id: string, at: string, day: string, resource: string, capability: string, role: string, member: string,
  status: 'reserved' | 'granted' | 'revoked' | Receipt['status'], code: string,
  units: number, limit?: number | null, operator?: string, card?: number, usage?: TokenUsage, costMicros?: number, hold?: MeterHold
}
export type ResourceState = {
  grants: Grant[], ledger: LedgerEntry[],
  meters?: Record<string, MeterState>
  balanceHistory?: Record<string, BalanceHistory>
}
