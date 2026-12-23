import { fullHistory } from './history.ts'
import type { Board } from './board.ts'
import type { LedgerEntry, ModelInput } from './resources/types.ts'

// 单位为 JS 字符串长度。与供应商返回的 Token 分开统计，不保存正文、检索词和任意键名。
export function measureContext(input: ModelInput, wire: { messages: object[], tools?: object[] }) {
  const size = (value: unknown) => JSON.stringify(value)?.length ?? 0
  const system = input.system.length, snapshot = input.payload.length
  const tools = size(wire.tools)
  const history = wire.messages.length > 2 ? size(wire.messages.slice(2)) : 0
  let v
  try { v = JSON.parse(input.payload) } catch { /* 普通文本简报 */ }
  return {
    system, snapshot, tools, history, total: system + snapshot + tools + history,
    toolCount: wire.tools?.length ?? 0, exchanges: input.history?.length ?? 0,
    cards: size(v?.cards), memory: size(v?.memory), directory: size(v?.directory),
    resources: size(v?.resources), activity: size(v?.activity), inbox: size(v?.inbox),
    omitted: Number.isSafeInteger(v?.directory?.omitted) ? Number(v.directory.omitted) : 0,
  }
}
export type ContextSize = ReturnType<typeof measureContext>

function totals(calls: LedgerEntry[]) {
  let input = 0, output = 0, cached = 0, uncached = 0, missingUsage = 0, missingCache = 0
  let measured = 0, system = 0, snapshot = 0, tools = 0, history = 0
  for (const { usage, context } of calls) {
    if (!usage) missingUsage++
    else {
      input += usage.input
      output += usage.output
      if (usage.cached === undefined) missingCache++
      else {
        cached += usage.cached
        uncached += usage.input - usage.cached
      }
    }
    if (context) {
      measured++
      system += context.system
      snapshot += context.snapshot
      tools += context.tools
      history += context.history
    }
  }
  return { requests: calls.length, input, output, total: input + output, missingUsage, missingCache,
    cached: missingCache || missingUsage ? null : cached, uncached: missingCache || missingUsage ? null : uncached,
    chars: { measured, system, snapshot, tools, history, total: system + snapshot + tools + history } }
}

export function contextUsage(b: Board, history: Pick<ReturnType<typeof fullHistory>,'ledger'|'toolLog'> = fullHistory(b)) {
  const calls = history.ledger.filter(r => r.resource === 'llm')
  const roles = [...new Set(calls.map(r => r.role))]
  return {
    ...totals(calls),
    byRole: roles.map(role => ({ role, ...totals(calls.filter(r => r.role === role)) })),
    lookups: history.toolLog.filter(r => r.name === 'read_context' || r.name === 'search_context').length,
    calls: calls.map(({ role, piRun, piStep, status, usage, context }) => ({ role, piRun, piStep, status, usage, chars:context })),
  }
}
