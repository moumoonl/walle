import { runAgentLoop, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type AssistantMessage, type JsonObject, type Message, type Model } from '@earendil-works/pi-ai'
import type { Board } from './board.ts'
import type { Decision } from './decision.ts'
import type { ModelInput, ResourceResult, ToolCall, ToolExchange } from './resources/types.ts'
import { roleTools, toolSelection } from './role-tools.ts'

// 仅用于旧的离线脚本协议。原生请求由 projectBrief 选择卡片并绑定可写版本。
// 这是可见上下文的字符软目标，计费和 Token 硬上限始终由模型网关管理。
export function compactSnapshot(payload: string, target = 96_000): string {
  if (payload.length <= target) return payload
  const view = JSON.parse(payload)
  const cards = view.cards as Board['cards']
  const report = { foldedOutputs: 0, completedCards: 0, overTarget: false }
  view.compaction = report
  for (const card of cards) {
    if (!card.receipts) continue
    for (const item of card.receipts.slice(0, -1)) {
      if (item.output === undefined) continue
      delete item.output
      report.foldedOutputs++
    }
  }
  if (JSON.stringify(view).length > target) {
    const finished = cards.filter(c => c.stage === 'done' || c.stage === 'declined')
    const omit = new Set(finished.slice(0, -3))
    report.completedCards = omit.size
    view.cards = cards.filter(card => !omit.has(card))
  }
  report.overTarget = JSON.stringify(view).length > target
  return JSON.stringify(view)
}

export type ToolFeedback = { ok: boolean, summary: string, result?: unknown }

// 最近的工具结果保留完整调用和返回配对。重复出现的同一张回执在卡上只留引用。
export function nativeContext(payload: string, history: ToolExchange[]) {
  const recent = history.slice(-4)
  while (recent.length > 1 && JSON.stringify(recent).length > 24_000) recent.shift()
  const visible = new Set<string>()
  for (const batch of recent) {
    for (const call of batch.calls) {
      if (call.name !== 'use_resource') continue
      const answer = batch.results.find(r => r.id === call.id)
      const result = answer && JSON.parse(answer.content).result
      if (result?.output !== undefined) visible.add(result.id)
    }
  }
  if (visible.size) {
    const view = JSON.parse(payload)
    for (const c of view.cards) for (const r of c.receipts ?? []) if (visible.has(r.id)) delete r.output
    payload = JSON.stringify(view)
  }
  return { payload, history: recent }
}
type Hooks = {
  hostEdit?: boolean
  canCheckBalance?: boolean
  powers?: readonly import('./contracts.ts').Power[]
  role: string, modelName: string, signal: AbortSignal, request: ModelInput
  invoke(input: ModelInput): Promise<ResourceResult<string>>
  execute(name: string, index: number, decision: Decision): Promise<ToolFeedback>
  onDiscover?(index: number, summary: string): void
  reject(name: string, index: number, reason: string): void
  next(): ModelInput | undefined
  finish(summary: string): void
}

// Pi 管理工具校验、顺序执行和追问。只把模型实际发出的 function calls 转为 Pi 消息。
// 未经执行的普通文本只能用于最后的公开摘要。
export async function runPi(hooks: Hooks) {
  const model: Model<'walle'> = {
    id: hooks.modelName, name: hooks.modelName, provider: 'walle', api: 'walle',
    baseUrl: '', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  // Pi 仍可校验本席所有工具，兼容已有脚本和会话记住的名称；只按需传输扩展定义。
  let powers = hooks.powers
  const select = () => toolSelection(roleTools(hooks.role, powers, hooks.hostEdit, hooks.canCheckBalance))
  let selection = select()
  const history: ToolExchange[] = []
  const malformed = new Set<string>()
  const outcomes = new Map<string, ToolFeedback>()
  const completed = new Set<string>()
  let input = hooks.request
  let calls: ToolCall[] = []
  let endAfterSuccess = false
  let failure: unknown
  let finished = false
  function reject(name: string, index: number, summary: string) {
    hooks.reject(name, index, summary)
    return { ok: false, summary }
  }

  const tools = (): AgentTool[] => selection.registered.map(tool => ({
    name: tool.name, label: tool.name, description: tool.description, parameters: tool.parameters,
    async execute(id, args) {
      if (failure || hooks.signal.aborted) throw Error('会话已中止。')
      const {name} = tool
      const index = calls.findIndex(c => c.id === id)
      try {
        if ('load' in tool) {
          const result = malformed.has(id) ? undefined : tool.load(args as Record<string,unknown>)
          const summary = result?.loaded ? '已加载 '+result.loaded.join('、') : '查看工具目录'
          if (result) hooks.onDiscover?.(index,summary)
          const answer = result ? {ok:true,summary,result} : reject(name,index,'只可选择本席目录中的工具或组名。')
          outcomes.set(id,answer)
          return {content:[{type:'text' as const,text:JSON.stringify(answer)}],isError:!answer.ok,details:{}}
        }
        let decision: Decision | undefined
        try {
          if (!malformed.has(id)) decision = tool.toDecision(args as Record<string, unknown>)
        } catch { /* 不向外转发校验库输出的参数或异常 */ }
        const key = JSON.stringify(calls[index])
        const consult = decision?.capability ?? decision?.panel ?? decision?.taskArchive ?? decision?.workspace
        const readOnly = consult && ['list','read','search','history'].includes(consult.op)
        const answer = !decision ? reject(name, index, '参数有误，请按工具定义重新填写。')
          : !decision.lookup && !decision.balance && !decision.archive && !readOnly && completed.has(key) ? reject(name, index, '此调用已完成，请核对最新看板，避免重放。')
          : await hooks.execute(name, index, decision)
        if (answer.ok) {
          completed.add(key)
          if (index === calls.length - 1 && (args as Record<string, unknown>).end_turn === true &&
              (['source','reply','defer', 'publish_report', 'propose_goal', 'create_task'].includes(name) || (name === 'submit' && hooks.role !== 'commander') ||
                name === 'message_agent')) endAfterSuccess = true
        }
        outcomes.set(id, answer)
        return { content: [{ type: 'text' as const, text: JSON.stringify(answer) }], isError: !answer.ok, details: {} }
      } catch (err) {
        // 中止和存储故障不可降级为可修复的参数错误。
        failure = err
        throw Error('会话无法继续。')
      }
    },
  }))

  const stream: StreamFn = async (_, context) => {
    const events = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    try {
      const snapshot = context.messages.findLast(m => m.role === 'user')
      if (!snapshot || typeof snapshot.content !== 'string') throw Error('缺少当前岗位的工作快照。')
      const { value, usage, toolCalls } = await hooks.invoke({ ...input, ...nativeContext(snapshot.content, history),
        tools: selection.specs(), signal: hooks.signal })
      if (hooks.signal.aborted) throw Error('工作已中止。')
      if (usage) {
        message.usage.input = usage.input - (usage.cached ?? 0)
        message.usage.cacheRead = usage.cached ?? 0
        message.usage.output = usage.output
        message.usage.totalTokens = usage.input + usage.output
      }
      calls = toolCalls ?? []
      endAfterSuccess = false
      malformed.clear()
      outcomes.clear()
      if (calls.length) {
        message.stopReason = 'toolUse'
        for (const call of calls) {
          let args: JsonObject = {}
          try {
            const data = JSON.parse(call.arguments)
            if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
            args = data
          } catch { malformed.add(call.id) }
          message.content.push({ type: 'toolCall', id: call.id, name: call.name, arguments: args })
        }
      } else {
        if (!value.trim() || /^\s*(?:```(?:json)?\s*)?[{[]/.test(value)) throw Error('需要原生工具或公开摘要。')
        message.content.push({ type: 'text', text: value.trim() })
      }
      events.push({ type: 'done', message, reason: calls.length ? 'toolUse' : 'stop' })
    } catch (error) {
      failure = error
      message.stopReason = hooks.signal.aborted ? 'aborted' : 'error'
      message.errorMessage = '模型响应无效或请求未完成。'
      events.push({ type: 'error', error: message, reason: message.stopReason })
    }
    return events
  }
  const prompt = (): Message[] => [
    { role: 'system', content: input.system, timestamp: Date.now() },
    { role: 'user', content: input.payload, timestamp: Date.now() },
  ]
  await runAgentLoop(prompt(), { messages: [], tools: tools() }, {
    model, toolExecution: 'sequential', convertToLlm: () => prompt(),
    prepareRequest({ context }) {
      // 一次唤醒期间契约也可能变化。新快照刷新目录，执行端仍逐项核对现权。
      const current = hooks.powers
      if (current?.join() === powers?.join()) return
      powers = current
      selection = select()
      return { context: { ...context, tools: tools() } }
    },
    finishTurn({ message, toolResults }) {
      if (failure) throw failure
      if (hooks.signal.aborted) throw Error('工作已中止。')
      if (!calls.length) {
        const text = message.content.find(c => c.type === 'text')
        if (!text) throw Error('缺少本次工作摘要。')
        hooks.finish(text.text)
        finished = true
        return { action: 'end' }
      }
      const results = calls.map(({ name, id }, index) => {
        const row = toolResults[index]
        if (!row || row.toolCallId !== id) throw Error('Pi 工具反馈不匹配。')
        const known = selection.registered.find(t => t.name === name)
        // Pi 在 execute 前拒绝的未知工具和无效参数也必须有对应的 tool 消息。
        const feedback = outcomes.get(id) ?? reject(known?.name ?? 'unknown', index, known
          ? '参数不符合定义，请核对字段与类型。' : '本席无此工具。请只选本席工具清单中的名称。')
        return { id, content: JSON.stringify(feedback) }
      })
      if (endAfterSuccess && calls.every(c => outcomes.get(c.id)?.ok)) {
        hooks.finish('')
        finished = true
        return { action: 'end' }
      }
      history.push({ calls, results })
      const next = hooks.next()
      if (!next) {
        finished = true
        return { action: 'end' }
      }
      input = next
    },
  }, () => {}, hooks.signal, stream)
  if (failure) throw failure
  if (!finished) throw Error('Pi 会话未正常结束。')
}
