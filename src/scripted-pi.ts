// 保留给离线脚本与旧式注入模型。真实 Chat Completions 工作模式走 pi.ts。
import { runAgentLoop, type AgentMessage, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core'
import { createAssistantMessageEventStream, type AssistantMessage, type Message, type Model } from '@earendil-works/pi-ai'
import { obj, str } from '@earendil-works/pi-schema'
import { parseDecision, type Decision } from './decision.ts'
import type { ModelInput, Receipt, ResourceResult } from './resources/types.ts'
import { compactSnapshot } from './pi.ts'

type Hooks = {
  modelName: string
  request: ModelInput
  signal?: AbortSignal
  invoke: (input: ModelInput) => Promise<ResourceResult<string>>
  commit: (decision: Decision) => Promise<Receipt | undefined>
  resume: (receipt: Receipt) => ModelInput | undefined
}

// Pi 管理同一岗位的多轮工具调用。每轮从看板重新读取真实状态，旧快照不重复发送。
// 保留最近的工具关联编号，完整结果以卡片回执为准，避免把同一份资料拼入多遍。
export function compactTranscript(messages: AgentMessage[]): Message[] {
  const system = messages.findLast(m => m.role === 'system' && m.content)
  const user = messages.findLast(m => m.role === 'user')
  if (!system || system.role !== 'system' || !user || typeof user.content !== 'string') throw Error('Pi 缺少工作快照。')
  const results = messages.filter(m => m.role === 'toolResult')
  const content = compactSnapshot(user.content)
  if (!results.length) return [system, { ...user, content }]
  const snapshot = JSON.parse(content)
  snapshot.pi = {
    previousTools: results.slice(-4).map(r => ({
      call: r.toolCallId, receipt: r.details && typeof r.details === 'object' && 'id' in r.details ? r.details.id : undefined,
      failed: r.isError,
    })),
    earlier: Math.max(0, results.length - 4),
  }
  return [system, { ...user, content: JSON.stringify(snapshot) }]
}

const schema = obj({ card: str(), resource: str(), capability: str(), text: str() })
export async function runScriptedPi(hooks: Hooks) {
  const model: Model<'walle'> = {
    id: hooks.modelName, name: hooks.modelName, provider: 'walle', api: 'walle',
    baseUrl: '', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  let decision: Decision | undefined
  let receipt: Receipt | undefined
  let failure: unknown
  let next: ModelInput | undefined
  const tool: AgentTool<typeof schema> = {
    name: 'use_resource', label: '调用已授权资源', description: '按看板卡号调用资源目录中的能力。', parameters: schema,
    async execute(_, params) {
      try {
        if (!decision || hooks.signal?.aborted) throw Error('请求已取消。')
        receipt = await hooks.commit({ ...decision, actions: [
          ['use', params.card, params.resource, params.capability, params.text],
        ] })
        if (!receipt) throw Error('缺少回执。')
        return {
          content: [{ type: 'text', text: JSON.stringify(receipt) }],
          details: { id: receipt.id }, isError: receipt.status !== 'ok',
        }
      } catch (error) {
        failure = error
        throw Error('资源请求未提交。')
      }
    },
  }

  // 适配已有 Chat Completions 与离线模型协议。use 交给 Pi 校验并执行；
  // 其他组织动作仅在最终回答通过校验后，交回 Walle 同一事务处理。
  const stream: StreamFn = async (_, context) => {
    const events = createAssistantMessageEventStream()
    const message: AssistantMessage = {
      role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    }
    try {
      const [system, user] = context.messages
      if (typeof system.content !== 'string' || typeof user.content !== 'string') throw Error('无效工作上下文。')
      const { value, usage } = await hooks.invoke({
        mode: 'work', system: system.content, payload: user.content, signal: hooks.signal,
      })
      if (usage) {
        message.usage.input = usage.input - (usage.cached ?? 0)
        message.usage.cacheRead = usage.cached ?? 0
        message.usage.output = usage.output
        message.usage.totalTokens = usage.input + usage.output
      }
      if (hooks.signal?.aborted) throw Error('工作已取消。')
      decision = parseDecision(value)
      const use = decision.actions.find(a => a[0] === 'use')
      if (use) {
        if (decision.actions.length !== 1 || use.length !== 5 || decision.next.length) throw Error('资源请求须单独提交。')
        const [, card, resource, capability, text] = use
        message.stopReason = 'toolUse'
        message.content.push({ type: 'toolCall', name: tool.name, id: crypto.randomUUID(),
          arguments: { card, resource, capability, text } })
      } else message.content.push({ type: 'text', text: value })
      events.push({ type: 'done', message, reason: use ? 'toolUse' : 'stop' })
    } catch (error) {
      failure = error
      message.stopReason = hooks.signal?.aborted ? 'aborted' : 'error'
      message.errorMessage = '模型请求或响应无效。'
      events.push({ type: 'error', error: message, reason: message.stopReason })
    }
    return events
  }

  const prompt = (input: ModelInput): Message[] => [
    { role: 'system', content: input.system, timestamp: Date.now() },
    { role: 'user', content: input.payload, timestamp: Date.now() },
  ]
  await runAgentLoop(prompt(hooks.request), { messages: [], tools: [tool] }, {
    model, toolExecution: 'sequential', convertToLlm: compactTranscript,
    finishTurn({ message }) {
      if (failure) throw failure
      if (message.stopReason !== 'toolUse') return { action: 'end' }
      if (!receipt) throw Error('Pi 工具调用未完成。')
      next = hooks.resume(receipt)
      if (!next) return { action: 'end' }
    },
    prepareNextTurn() {
      decision = undefined
      receipt = undefined
      return { messages: prompt(next!) }
    },
  }, () => {}, hooks.signal, stream)
  if (failure) throw failure
  if (!decision) throw Error('Pi 未返回工作决定。')
  if (!receipt) await hooks.commit(decision)
}
