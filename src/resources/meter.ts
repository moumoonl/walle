import type { TokenUsage } from './types.ts'

type Rates = { input: number, output: number, cached: number }
export type MeterConfig = { dailyTokens?: number, dailyMicros?: number, inputBound?: number, rates?: Rates }
export type MeterHold = { inputBound?: number, maxOutput: number, tokens?: number, costMicros?: number, rates?: Rates }
// 实测用量和未释放的预留分开。费用只累计已知价格且有用量的请求。
export type MeterState = {
  input: number, output: number, cached: number, tokens: number, costMicros?: number,
  heldTokens: number, heldMicros?: number, unknown: number, unpriced: number, unbounded: number, blocked: boolean
}

const integer = (n: number) => Number.isSafeInteger(n) && n >= 0

export function meterConfig(env: NodeJS.ProcessEnv): MeterConfig {
  const read = (suffix: string) => {
    const name = 'WALLE_CHAT_' + suffix
    const text = env[name]?.trim()
    if (text === undefined) return
    if (!/^\d+$/.test(text) || !integer(Number(text))) throw Error(name + ' 须为非负安全整数。')
    return Number(text)
  }
  const dailyTokens = read('DAILY_TOKENS')
  const dailyMicros = read('DAILY_MICROS')
  const inputBound = read('INPUT_BOUND')
  if (inputBound === 0 || ((dailyTokens !== undefined || dailyMicros !== undefined) && inputBound === undefined)) {
    throw Error('启用用量或费用上限时，WALLE_CHAT_INPUT_BOUND 必须是接入端保证的正整数。')
  }
  const input = read('INPUT_RATE')
  const output = read('OUTPUT_RATE')
  const cached = read('CACHED_RATE')
  const config: MeterConfig = { dailyTokens, dailyMicros, inputBound }
  if (input !== undefined && output !== undefined) config.rates = { input, output, cached: cached ?? input }
  else if (dailyMicros !== undefined || input !== undefined || output !== undefined || cached !== undefined) {
    throw Error('计价需同时指定 WALLE_CHAT_INPUT_RATE 和 WALLE_CHAT_OUTPUT_RATE。')
  }
  return config
}

export function createMeter(): MeterState {
  return { input: 0, output: 0, cached: 0, tokens: 0, heldTokens: 0,
    unknown: 0, unpriced: 0, unbounded: 0, blocked: false }
}

// 单价以每百万 token 的微货币单位表示。整笔向上取整一次，BigInt 只用于中间运算。
function charge(rates: Rates, input: number, output: number, cached = rates.cached > rates.input ? input : 0) {
  // 预留时或上游没有区分缓存时，按较高输入价估算，不将估算命中数计入实测缓存。
  const amount = BigInt(input - cached) * BigInt(rates.input) + BigInt(cached) * BigInt(rates.cached)
    + BigInt(output) * BigInt(rates.output)
  return Number((amount + 999_999n) / 1_000_000n)
}

export function estimateHold(config: MeterConfig, maxOutput: number): MeterHold {
  if (!integer(maxOutput) || !maxOutput) throw Error('最大输出 token 数须为正整数。')
  const { inputBound, rates } = config
  const hold: MeterHold = { maxOutput }
  if (rates) hold.rates = { ...rates }
  if (inputBound === undefined) return hold
  hold.inputBound = inputBound
  hold.tokens = inputBound + maxOutput
  if (rates) hold.costMicros = charge(rates, inputBound, maxOutput)
  if (!integer(hold.tokens) || !integer(hold.costMicros ?? 0)) throw Error('预留量超出安全整数范围。')
  return hold
}

// 若当日中途才加硬限，先前没有上界的未结算请求或缺价请求不能按零计算。
export function fits(state: MeterState, hold: MeterHold, config: MeterConfig): boolean {
  const { dailyTokens, dailyMicros } = config
  if (state.blocked) return false
  if (dailyTokens !== undefined && (state.unbounded || hold.tokens === undefined)) return false
  if (dailyMicros !== undefined && (state.unbounded || state.unpriced || hold.costMicros === undefined)) return false
  return (hold.tokens ?? 0) <= (dailyTokens ?? Number.MAX_SAFE_INTEGER) - state.tokens - state.heldTokens &&
    (hold.costMicros ?? 0) <= (dailyMicros ?? Number.MAX_SAFE_INTEGER) - (state.costMicros ?? 0) - (state.heldMicros ?? 0)
}

// 上层账本在同一事务内检查 fits 并预留，凭调用编号恰好结算一次。
export function holdMeter(state: MeterState, hold: MeterHold): void {
  if (hold.tokens === undefined) state.unbounded++
  else state.heldTokens += hold.tokens
  if (!hold.rates) state.unpriced++
  if (hold.costMicros !== undefined) state.heldMicros = (state.heldMicros ?? 0) + hold.costMicros
}

export function exceedsBounds(hold: MeterHold, usage: TokenUsage): boolean {
  return usage.output > hold.maxOutput || (hold.inputBound !== undefined && usage.input > hold.inputBound)
}

export function settleMeter(state: MeterState, hold: MeterHold, usage?: TokenUsage): { costMicros?: number } {
  if (usage && exceedsBounds(hold, usage)) state.blocked = true
  const cached = usage?.cached ?? 0
  if (!usage || !integer(usage.input) || !integer(usage.output) || !integer(cached) || cached > usage.input) {
    state.unknown++
    return {}
  }
  const { input, output } = usage
  const cost = hold.rates && charge(hold.rates, input, output, usage.cached)
  if (!integer(state.tokens + input + output) || !integer((state.costMicros ?? 0) + (cost ?? 0))) {
    state.blocked = true
    state.unknown++
    return {}
  }
  if (hold.tokens === undefined) state.unbounded--
  else state.heldTokens -= hold.tokens
  if (hold.costMicros !== undefined) state.heldMicros = (state.heldMicros ?? 0) - hold.costMicros
  state.input += input
  state.output += output
  state.cached += cached
  state.tokens += input + output
  if (cost === undefined) return {}
  state.costMicros = (state.costMicros ?? 0) + cost
  return { costMicros: cost }
}
