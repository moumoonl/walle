import type { ResourcePolicy } from './policy.ts'
import { deepSeekBalance, type BalanceSource } from '../../adapters/llm/deepseek-balance.ts'
import { createChatAdapter } from '../../adapters/llm/chat-compatible.ts'
import { simulator } from '../../adapters/simulator.ts'
import { meterConfig } from './meter.ts'
import { loadPrograms } from '../../adapters/program.ts'
import type { ModelAdapter, ResourceDescriptor, SimulationAdapter, ProgramAdapter } from './types.ts'

export type ModelFn = (system: string, input: string) => Promise<string>
export type ToolRegistration = { adapter: SimulationAdapter | ProgramAdapter, dailyLimit: number }
export type Registry = ReturnType<typeof createRegistry>

function validId(id: string) {
  return /^[a-z][a-z0-9._-]{0,63}$/.test(id) && !Object.hasOwn(Object.prototype, id)
}

function validate(d: ResourceDescriptor) {
  if (!validId(d.id) || !d.name.trim() || !d.capabilities.length ||
      d.capabilities.some(c => !validId(c)) || new Set(d.capabilities).size !== d.capabilities.length) {
    throw Error('资源说明或能力名称无效。')
  }
}

// 仅宿主可以注册适配器。环境变量只供适配器初始化，不会出现在资源描述中。
export function createRegistry(options: {
  root?: string, env?: NodeJS.ProcessEnv, model?: ModelAdapter, balance?: BalanceSource, tools?: ToolRegistration[], policies?: ResourcePolicy[]
} = {}) {
  const env = options.env ?? {}
  const model = options.model ?? createChatAdapter(env)
  validate(model.descriptor)
  if (model.descriptor.kind !== 'model' || model.descriptor.id !== 'llm') throw Error('模型资源须注册为 llm。')
  const calls = env.WALLE_CHAT_DAILY_LIMIT
  if (calls !== undefined && (!/^\d+$/.test(calls) || !Number.isSafeInteger(Number(calls)) || Number(calls) < 1)) {
    throw Error('WALLE_CHAT_DAILY_LIMIT 须为正整数。')
  }
  const workers = env.WALLE_MAX_WORKERS
  if (workers !== undefined && (!/^\d+$/.test(workers) || !Number.isSafeInteger(Number(workers)))) throw Error('WALLE_MAX_WORKERS 须为非负整数。')
  const raw = env.WALLE_SIMULATOR_DAILY_LIMIT ?? '8'
  if (!/^\d+$/.test(raw)) throw Error('WALLE_SIMULATOR_DAILY_LIMIT 须为非负整数。')
  const tools = new Map<string, ToolRegistration>()
  const local = options.tools ?? [{ adapter: simulator, dailyLimit: Number(raw) }]
  const programs = options.root ? loadPrograms(options.root, env) : []
  for (const entry of [...local, ...programs]) {
    const d = entry.adapter.descriptor
    validate(d)
    if (d.kind !== 'tool' || d.id === 'llm' || tools.has(d.id)) throw Error('资源类型错误或标识重复。')
    if (!Number.isSafeInteger(entry.dailyLimit) || entry.dailyLimit < 0) throw Error('资源日限额无效。')
    tools.set(d.id, entry)
  }
  const balance = options.balance ?? (options.model ? undefined : deepSeekBalance(env))
  return { model, tools, balance, maxWorkers: workers === undefined ? undefined : Number(workers), callLimit: calls === undefined ? undefined : Number(calls),
    policies: options.policies ?? [], meter: meterConfig(env) }
}

// 原有测试和嵌入方式可以注入离线模型，同样走请求预留和结算。
export function offlineRegistry(fn: ModelFn, root?: string): Registry {
  return createRegistry({ root, model: {
    descriptor: { id: 'llm', name: '注入模型', kind: 'model', capabilities: ['work', 'briefing'] },
    status: () => 'ready', estimate: () => 1,
    async execute(input) { return { value: await fn(input.system, input.payload) } },
  } })
}
