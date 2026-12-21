import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { change, type Board } from '../../src/board.ts'
import { agentStatus } from '../../src/context.ts'
import { contextUsage } from '../../src/context-usage.ts'
import { createChatAdapter } from '../../adapters/llm/chat-compatible.ts'
import { createRegistry } from '../../src/resources/registry.ts'
import { transact } from '../../src/store.ts'
import { watch } from '../../watchdog.ts'
import { parallelism } from '../../src/parallel.ts'
import { installChecks } from '../release-check/install.ts'
import { checkTrialHandoff, deliveryState } from './handoff.ts'

export const limit = 24
function goal(limit: number) { return [
  '请替我验收当前 Walle，判断能否开放给第一批用户在本地试用，给出有数据依据的简短中文决策报告。',
  '我需要多岗位协作，既要有全量回归结果，也要有第一次使用新模板的实际体验。请尝试用现有资源获得两方面的真实回执，区分离线演示和真实模型表现。不要发布、修改源码或承诺对外服务。',
  '由指挥官自主拆分工作、创建不同职责的执行岗、分配资源，结合预算和任务依赖显式决定并发数量并说明理由。由执行岗独立取得证据并交付，指挥官逐项验收，全部结束后通知伙伴汇报结论、证据、风险和下一步。过程中我可能随时问进展。',
  '这是一次性委托，完成后收尾，不设周期计划。最多共 ' + limit + ' 次模型请求，包含中途答复和验收。',
].join('\n') }
export const task = goal(limit)
const base = 'https://api.deepseek.com'
const page = 'local:memory'
const source = resolve(import.meta.dirname, '../..')
export function freshProject(parent = join(source, '.walle', 'trials')) {
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const root = join(mkdtempSync(join(parent, 'release-')), 'team')
  execFileSync(process.execPath, [join(source, 'walle.ts'), 'new', root], { env: {}, stdio: 'ignore' })
  symlinkSync(join(source, 'node_modules'), join(root, 'node_modules'), 'junction')
  installChecks(root)
  return root
}

function apiError(status: number) {
  if (status === 401 || status === 403) return 'DeepSeek 拒绝了凭据，请核对 Key 和权限。'
  if (status === 402) return 'DeepSeek 账户余额不足。'
  if (status === 429) return 'DeepSeek 正在限流。'
  return 'DeepSeek 请求失败，HTTP ' + status + '。'
}

// 只经过官方 API。输入的 Key 不写入进程环境、看板、资源配置、子进程、日志或页面状态。
export function createTrial(root: string, send: typeof fetch = fetch, limit = 24) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 36) throw Error('本机试用允许 1 至 36 次模型请求。')
  const task = goal(limit)
  let queuedQuestion = ''
  let phase: 'ready' | 'connecting' | 'active' | 'ended' = 'ready'
  let model = 'deepseek-flash'
  let error = ''
  let attempts = 0
  let stopped: Promise<void> | undefined
  const stop = new AbortController()
  const env: NodeJS.ProcessEnv = {
    WALLE_CHAT_MODEL: model, WALLE_CHAT_URL: base + '/chat/completions',
    WALLE_CHAT_DAILY_LIMIT: String(limit), WALLE_MAX_WORKERS: '4',
  }
  const chat = createChatAdapter(env, async (url, init) => {
    if (String(url) !== base + '/chat/completions' || !init || attempts >= limit) throw Error()
    attempts++
    // 仅转交用户自己预先写下的原文。并发席位被占用时交付，不轮询、不延迟 Worker。
    if (queuedQuestion && attempts < limit) {
      const sent = edit(b => {
        if (parallelism(b, resources.maxWorkers).active.length < 2) return false
        change(b, ['feedback', queuedQuestion], Date.now())
        return true
      })
      if (sent) queuedQuestion = ''
    }
    const original = JSON.parse(String(init.body))
    const body = JSON.stringify({ ...original, thinking: { type: 'disabled' } })
    const response = await send(url, { ...init, body })
    if (!response.ok) error = apiError(response.status)
    return response
  })
  const resources = createRegistry({ root, env, model: chat, tools: [], policies: [
    ctx => ctx.resource === 'llm' && attempts >= limit ? 'trial_limit' : undefined,
  ] })
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  function end() {
    phase = 'ended'
    queuedQuestion = ''
    stop.abort()
    delete env.WALLE_CHAT_KEY
    return stopped
  }
  function state() {
    return edit(b => {
      const log = b.resources?.ledger ?? []
      const calls = log.filter(r => r.resource === 'llm')
      const activity = b.activity ?? []
      const chat = [
        ...b.cards.filter(c => c.notes[0]?.by === 'human')
          .map(c => ({ at: c.notes[0].at, from: 'human', text: c.notes[0].text })),
        ...activity.filter(a => a.role === 'partner' && a.report)
          .map(a => ({ at: a.at, from: 'partner', text: a.report! })),
      ].sort((a, b) => a.at.localeCompare(b.at))
      const trouble = b.inbox.filter(n => n.workError).map(n => n.role + ' · ' + n.workError!.reason)
      const reason = calls.length >= limit ? '本次请求额度已用完。' : ''
      const failures = calls.flatMap((row, i) => row.workStatus === 'failed' ? [{
        number: i + 1, role: row.role, at: row.at, reason: row.workError ?? '请求失败',
        correction: calls.findIndex(r => r.correctionOf === row.id) + 1,
      }] : [])
      // 只展示程序确认的工具结果，避免把请求参数、原始模型消息或成员笔记带到面板。
      const toolLog = (b.toolLog ?? []).map(({ at, role, name, ok, summary, run, step }) =>
        ({ at, role, name, ok, summary, run, step }))
      return { phase, model, task, error: error || trouble.join(' / ') || reason, used: calls.length, limit,
        failures, toolLog, questionPending: !!queuedQuestion, usage: contextUsage(b), delivery: deliveryState(b),
        tokens: calls.reduce((sum, row) => sum + (row.usage ? row.usage.input + row.usage.output : 0), 0),
        ...agentStatus(b, resources, Date.now()), chat,
        activity: activity.map(({ role, summary, report, at }) => ({ role, summary, report, at })),
        cards: b.cards.map(({ id, title, role, stage, receipts }) => ({ id, title, role, stage,
          receipts: (receipts ?? []).map(({ resource, status, code, output }) => ({ resource, status, code, output })) })),
      }
    })
  }
  function message(text: unknown) {
    if (phase !== 'active' || attempts >= limit) return '当前没有可用的模型会话。'
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) return '请输入 1 到 2000 字的消息。'
    if ((env.WALLE_CHAT_KEY && text.includes(env.WALLE_CHAT_KEY)) || /sk-[a-zA-Z0-9_-]{12,}/.test(text)) {
      return '消息疑似包含密钥，请移除后重试。'
    }
    edit(b => { change(b, ['feedback', text.trim()], Date.now()) })
  }
  async function start(value: unknown, question: unknown = '') {
    if (phase !== 'ready') return '当前窗口已开始或已结束。'
    if (typeof value !== 'string' || !/^[!-~]{12,256}$/.test(value.trim())) return '请检查 Key 格式。'
    if (typeof question !== 'string' || question.length > 2000 || question.includes(value.trim()) ||
        /sk-[a-zA-Z0-9_-]{12,}/i.test(question)) return '请检查预留问题的长度并移除密钥。'
    phase = 'connecting'
    error = ''
    try {
      const response = await send(base + '/models', {
        headers: { Authorization: 'Bearer ' + value.trim() }, redirect: 'error', credentials: 'omit',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]),
      })
      if (!response.ok) error = apiError(response.status)
      else {
        const list = (await response.json() as {data: {id:string}[]}).data
        const available = ['deepseek-flash', 'deepseek-v4-flash'].find(id => list.some(item => item.id === id))
        if (!available) error = '账号的模型列表中没有可用的 DeepSeek Flash。'
        else model = available
      }
    } catch { error = '连接 DeepSeek 失败，请检查网络与接口可用性。' }
    if (stop.signal.aborted) return '本次试用已结束。'
    if (error) { phase = 'ready'; return error }
    env.WALLE_CHAT_MODEL = model
    env.WALLE_CHAT_KEY = value.trim()
    queuedQuestion = question.trim()
    phase = 'active'
    edit(b => { change(b, ['feedback', task], Date.now()) })
    stopped = watch({ root, page, resources, modelName: model, signal: stop.signal, work: true, once: false,
      recovery: { remindSelfReview: true },
      onResult() {
        if (!stop.signal.aborted && attempts < limit) edit(b => checkTrialHandoff(b,Date.now(),limit))
      } })
      .catch(() => { error = '调度器已停止，请检查本地模板和运行状态。'; phase = 'ended' })
      .finally(() => { delete env.WALLE_CHAT_KEY })
  }
  return { state, start, message, end }
}
