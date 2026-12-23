import type { ResourcePolicy } from './policy.ts'
import { deepSeekBalance, type BalanceSource } from '../../adapters/llm/deepseek-balance.ts'
import { createChatAdapter } from '../../adapters/llm/chat-compatible.ts'
import { simulator } from '../../adapters/simulator.ts'
import { diskReader } from './disk.ts'
import { meterConfig } from './meter.ts'
import { loadPrograms } from '../../adapters/program.ts'
import { registration } from '../program-config.ts'
import type { ModelAdapter, ResourceDescriptor, SimulationAdapter, ProgramAdapter } from './types.ts'

export type ModelFn = (system: string, input: string) => Promise<string>
export type ToolRegistration = { adapter: SimulationAdapter | ProgramAdapter, dailyLimit: number | null,
  current?: () => boolean }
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

// 仅替换从实例目录加载的条目。缺失或无效的配置立即失效，宿主注入的同名工具始终优先。
function loader(root:string, env:NodeJS.ProcessEnv, tools:Map<string,ToolRegistration>) {
  const managed = new Map<string,ToolRegistration>()
  return () => {
    let skipped = 0
    let entries
    try { entries = loadPrograms(root, env, () => { skipped++ }) }
    catch { entries = undefined }
    for (const [id,entry] of managed) if (tools.get(id)===entry) tools.delete(id)
    managed.clear()
    if (!entries) return '资源目录读取失败，已停用该目录的程序。'
    for (const entry of entries) {
      const id=entry.adapter.descriptor.id
      if (tools.has(id)) { skipped++; continue }
      // 每次调度只复核将要启动的这一个工具，常规巡检和配置变更再刷新整个目录。
      const tool = {...entry,current() {
        try { return registration(root,id).fingerprint===entry.adapter.fingerprint }
        catch { return false }
      }}
      managed.set(id,tool)
      tools.set(id,tool)
    }
    if (managed.size && process.permission && !process.permission.has('child'))
      return '当前进程未开启外部程序权限。首次新增宿主工具后请重新启动工作服务。'
    if (skipped) return '跳过 '+skipped+' 个配置无效或与已有工具重名的外部资源。'
  }
}

export function refreshPrograms(reg: Registry) {
  reg.programWarning = reg.reload?.()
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
  // 已配置服务端的组织只看到自己登记的生产资源。演示工具可按需显式启用。
  const demo = !env.WALLE_CHAT_URL || env.WALLE_SIMULATOR_DAILY_LIMIT !== undefined
  const local = options.tools ?? (demo ? [{ adapter: simulator, dailyLimit: Number(raw) }] : [])
  for (const entry of local) {
    const d = entry.adapter.descriptor
    validate(d)
    if (d.kind !== 'tool' || d.id === 'llm' || tools.has(d.id)) throw Error('资源类型错误或标识重复。')
    if (entry.dailyLimit === null ? !entry.adapter.external :
        !Number.isSafeInteger(entry.dailyLimit) || entry.dailyLimit < 0) throw Error('资源日限额无效。')
    tools.set(d.id, entry)
  }
  const reload = options.root ? loader(options.root,env,tools) : undefined
  const balance = options.balance ?? (options.model ? undefined : deepSeekBalance(env))
  return { model, tools, balance, reload, programWarning:reload?.(), disk:options.root?diskReader(options.root):undefined, maxWorkers: workers === undefined ? undefined : Number(workers), callLimit: calls === undefined ? undefined : Number(calls),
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
