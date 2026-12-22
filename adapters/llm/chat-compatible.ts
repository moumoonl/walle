import { isIPv4 } from 'node:net'
import { measureContext } from '../../src/context-usage.ts'
import { defaultOutputLimit as maxOutputTokens, InsufficientFundsError, ModelResponseError, type ModelAdapter, type ModelInput,
  type ResourceResult, type TokenUsage, type ToolCall } from '../../src/resources/types.ts'

export { maxOutputTokens }

function endpoint(raw: string) {
  const url = URL.parse(raw)
  const host = url?.hostname ?? ''
  const loopback = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'))
  if (!url || !/^https?:\/\/[^/]/i.test(raw) || /[?#\\\s]/.test(raw) || url.username || url.password ||
      url.pathname === '/' || (url.protocol !== 'https:' && !loopback)) {
    throw Error('WALLE_CHAT_URL 须为完整的 HTTPS 接口地址或本机 HTTP 地址，不含账号、查询参数或片段。')
  }
  return url.href
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// 缓存命中是输入的一部分。没有上报用量和明确上报零次命中需要区分。
function tokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  const {
    prompt_tokens: input, completion_tokens: output, total_tokens: total, prompt_tokens_details: details,
    prompt_cache_hit_tokens: hits, prompt_cache_miss_tokens: misses,
  } = raw as Record<string, unknown>
  if (!count(input) || !count(output) || !count(input + output)) return
  if (total !== undefined && total !== input + output) return
  if (details != null && (typeof details !== 'object' || Array.isArray(details))) return
  const nested = (details as { cached_tokens?: unknown } | null)?.cached_tokens
  if (hits !== undefined && nested !== undefined && hits !== nested) return
  const cached = hits !== undefined ? hits : nested
  if (cached !== undefined && (!count(cached) || cached > input)) return
  if (misses !== undefined && (!count(misses) || misses > input ||
      (cached !== undefined && misses !== input - cached))) return
  return cached === undefined ? { input, output } : { input, output, cached }
}

const validName = (name: string) => typeof name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(name)

function checkCalls(calls: ToolCall[], key?: string) {
  if (!calls.length || calls.length > 16) throw Error()
  const seen = new Set<string>()
  for (const call of calls) {
    if (typeof call.id !== 'string' || !/^[!-~]{1,256}$/.test(call.id) || seen.has(call.id) ||
        !validName(call.name) || typeof call.arguments !== 'string' || call.arguments.length > 32_768) throw Error()
    seen.add(call.id)
    if (!key) continue
    if ([call.id, call.name, call.arguments].some(value => value.includes(key))) throw Error()
    // 转义后的参数解码后仍不得回显密钥。参数语法及工具权限由 Pi 和岗位协议处理。
    if (call.arguments.includes('\\')) {
      let decoded: unknown
      try { decoded = JSON.parse(call.arguments) } catch { continue }
      if (JSON.stringify(decoded).includes(key)) throw Error()
    }
  }
}

function conversation({ mode, system, payload, tools, history = [] }: ModelInput, key?: string) {
  const messages: object[] = [{ role: 'system', content: system }, { role: 'user', content: payload }]
  if (!tools?.length) {
    if (history.length) throw Error()
    return { messages }
  }
  if (mode !== 'work' || tools.length > 128 || tools.some(t => !validName(t.name)) ||
      new Set(tools.map(t => t.name)).size !== tools.length) throw Error()
  // 每一组工具结果都只和紧邻的 assistant 调用匹配。并行返回也按原调用顺序发送。
  for (const { calls, results } of history) {
    checkCalls(calls, key)
    const answers = new Map(results.map(r => [r.id, r.content]))
    if (calls.length !== results.length || answers.size !== calls.length) throw Error()
    messages.push({ role: 'assistant', content: null, tool_calls: calls.map(({ id, name, arguments: args }) =>
      ({ id, type: 'function', function: { name, arguments: args } })) })
    for (const { id } of calls) {
      const content = answers.get(id)
      if (typeof content !== 'string' || (key && content.includes(key))) throw Error()
      messages.push({ role: 'tool', tool_call_id: id, content })
    }
  }
  return { messages, tools: tools.map(({ name, description, parameters }) =>
    ({ type: 'function', function: { name, description, parameters } })) }
}

// 限制整个响应体，避免服务忽略生成上限或返回过大的非文本内容。
async function readMessage(response: Response) {
  if (!response.ok || response.redirected || !response.body) throw Error()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let data = ''
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > 65_536) throw Error()
    data += decoder.decode(chunk, { stream: true })
  }
  const result = JSON.parse(data + decoder.decode())
  return { choice: result?.choices?.[0], usage: tokenUsage(result?.usage) }
}

export function createChatAdapter(env: NodeJS.ProcessEnv = process.env, send: typeof fetch = fetch): ModelAdapter {
  return {
    nativeTools: true,
    descriptor: { id: 'llm', name: 'Chat Completions 兼容接口', kind: 'model', capabilities: ['work', 'briefing'] },
    status() {
      if (!env.WALLE_CHAT_MODEL?.trim() || !env.WALLE_CHAT_URL) return 'unconfigured'
      try {
        endpoint(env.WALLE_CHAT_URL)
        return 'ready'
      } catch {
        return 'unconfigured'
      }
    },
    maxOutputTokens,
    estimate() { return 1 },
    execute(input) { return ask(input, env, send) },
  }
}

export async function askBriefing(system: string, payload: string, env = process.env, send: typeof fetch = fetch) {
  return (await ask({ mode: 'briefing', system, payload }, env, send)).value
}

export async function askWork(system: string, payload: string, env = process.env, send: typeof fetch = fetch) {
  return (await ask({ mode: 'work', system, payload }, env, send)).value
}

async function ask(input: ModelInput, env: NodeJS.ProcessEnv, send: typeof fetch): Promise<ResourceResult<string>> {
  const { mode, signal: cancelled } = input
  const work = mode === 'work'
  const kind = work ? '工作' : '简报'
  const model = env.WALLE_CHAT_MODEL?.trim()
  if (!model || !env.WALLE_CHAT_URL) throw Error(kind + '需要显式设置 WALLE_CHAT_URL 和 WALLE_CHAT_MODEL。')
  const url = endpoint(env.WALLE_CHAT_URL)
  const key = env.WALLE_CHAT_KEY?.trim()
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (key) headers.Authorization = 'Bearer ' + key
  const timeout = AbortSignal.timeout(work ? 60_000 : 30_000)
  const signal = cancelled ? AbortSignal.any([cancelled, timeout]) : timeout
  let usage: TokenUsage | undefined
  try {
    const wire = conversation(input, key)
    input.onContext?.(measureContext(input, wire))
    const response = await send(url, {
      method: 'POST', headers, signal, redirect: 'error', credentials: 'omit',
      body: JSON.stringify({
        model, max_tokens: maxOutputTokens(mode), stream: false,
        // 当前工具历史只保留调用与结果。DeepSeek 开启思考时还要求逐轮回传推理内容。
        ...(new URL(url).origin === 'https://api.deepseek.com' ? { thinking: { type: 'disabled' } } : {}),
        ...wire,
      }),
    })
    if (response.status === 402 && !response.redirected && new URL(url).origin === 'https://api.deepseek.com') {
      throw new InsufficientFundsError('DeepSeek 余额不足，等待充值。')
    }
    const result = await readMessage(response)
    usage = result.usage
    const { message, finish_reason: finish } = result.choice
    const value = message.content?.trim() ?? ''
    if (message.function_call || value.length > (work ? 32_768 : 4096) || (key && value.includes(key))) throw Error()
    const calls = message.tool_calls ?? []
    if (!Array.isArray(calls) || (!calls.length && (!value || finish === 'tool_calls'))) throw Error()
    if (input.tools?.length && finish && !['stop', 'tool_calls'].includes(finish)) throw Error()
    const output: ResourceResult<string> = usage ? { value, usage } : { value }
    if (calls.length) {
      if (!input.tools?.length) throw Error()
      output.toolCalls = calls.map(call => {
        if (call.type !== 'function') throw Error()
        return { id: call.id, name: call.function.name, arguments: call.function.arguments }
      })
      checkCalls(output.toolCalls, key)
    }
    return output
  } catch (error) {
    if (error instanceof InsufficientFundsError) throw error
    // 不把上游错误或原始响应写进本地记录。
    throw new ModelResponseError(kind + (signal.aborted ? '请求超时。' : '请求失败或返回了无效文本。'), usage)
  }
}
