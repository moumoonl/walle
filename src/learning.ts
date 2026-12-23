import { has } from './contracts.ts'
import type { Board } from './board.ts'
import { currentRules, directRule, rulePhase } from './context.ts'
import type { captureMemory, Entries, JournalPatches } from './delivery.ts'
import { blankJournal, type Journal, type MemoryDocument, memoryRevision, missingJournal, readMemory } from './memory.ts'
import { archiveNote } from './notes.ts'
import { fullHistory } from './history.ts'
import { archivedTask } from './task-archive.ts'
import type { Receipt, TokenUsage } from './resources/types.ts'

type Snapshot = ReturnType<typeof captureMemory>
type Journals = Pick<Snapshot, 'environment' | 'experiments' | 'history'> & Partial<Pick<Snapshot, 'self' | 'knowledge'>>
type Stamp = { at: string, by: string }
type Evidence = { kind: 'usage', ref: string, role: string, at: string, usage: TokenUsage, signalId: number } |
  { card: number, rev: number, title: string, signalId: number } & (
  { kind: 'human', at: string, text: string } | { kind: 'receipt', receipt: Receipt } |
  { kind: 'board', events: (Stamp & { action: string })[] }
)
type Event = Stamp & { action: string[], source?: Evidence }
export type Sharing = { to: string, scope: 'cards' | 'receipts' | 'activity' | 'memory' | 'usage', query?: string }
type Experiment = Stamp & {
  id: string, hypothesis: string, plan: string, feedback: Evidence[],
  share?: Sharing
  result?: Stamp & { verdict: string, reason: string }
}
type Lesson = Stamp & { id: string, experiment: string, scope: string, text: string, retired?: Stamp & { reason: string } }
type Observation = Stamp & { id: string, kind: string, text: string, basis: string }
type State = {
  environment: Map<string, Observation>, experiments: Map<string, Experiment>, lessons: Map<string, Lesson>
}

const operations = new Set(['observe', 'experiment', 'evidence', 'conclude', 'lesson', 'forget', 'rule', 'archive'])
// 只将固定的校验说明交给运行日志，不回显原始笔记和模型返回值。
export class LearningError extends Error {}
function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new LearningError(message)
}
function present(text: unknown): text is string {
  return typeof text === 'string' && !!text.trim() && !text.includes('\0')
}

// 从活跃卡或归档原件提取。成员的留言、交付说明和模型生成的文字都不能替代回执或人的原话。
function evidence(b: Board, [, , id, kind, ref]: string[]): Evidence {
  if (kind === 'usage') {
    const entry = b.resources?.ledger.find(r => 'usage:' + r.id === id) ?? fullHistory(b).ledger.find(r => 'usage:' + r.id === id)
    requireThat(entry?.resource === 'llm' && entry.status === 'ok' && entry.usage && entry.usageSignal, '请引用已结算、带用量和反馈序号的模型请求。')
    return { kind, ref:id, role:entry.role, at:entry.at, usage:entry.usage, signalId:entry.usageSignal }
  }
  const card = b.cards.find(c => String(c.id) === id) ?? (/^[1-9]\d*$/.test(id) ? archivedTask(b,Number(id)) : undefined)
  requireThat(card, '找不到反馈卡。')
  const base = { card: card.id, rev: card.rev, title: card.title }
  if (kind === 'human') {
    const original = card.notes[0]
    requireThat(original?.by === 'human', '只能引用人的反馈原文。')
    return { ...base, kind, at: original.at, text: original.text, signalId: original.signalId ?? 0 }
  }
  if (kind === 'board') {
    const events = card.notes.filter(n => ['submit', 'approve', 'reopen', 'hold', 'release'].includes(n.action))
    requireThat(events.length, '任务还没有可核对的交付、验收、返工或阻塞事件。')
    return { ...base, kind, signalId: events.at(-1)!.signalId ?? 0,
      events: events.map(({ at, by, action }) => ({ at, by, action })) }
  }
  const receipt = card.receipts?.find(r => r.id === ref)
  const entry = b.resources?.ledger.find(row => row.id === ref) ?? fullHistory(b).ledger.find(row => row.id === ref)
  requireThat(kind === 'receipt' && receipt && entry && entry.card === card.id &&
    entry.member === receipt.member && entry.role === receipt.role && entry.at === receipt.at &&
    entry.resource === receipt.resource && entry.capability === receipt.capability &&
    entry.status === receipt.status && entry.code === receipt.code, '回执与任务或资源账本不匹配。')
  return { ...base, kind, receipt, signalId: receipt.signalId ?? 0 }
}

function origin(source: Evidence) {
  if (source.kind === 'usage') return source.ref
  if (source.kind === 'receipt') return source.receipt.id
  return source.kind === 'human' ? 'human#' + source.card : 'board#' + source.card + '/' + source.events.length
}

function usable(source: Evidence) {
  return source.kind !== 'receipt' || source.receipt.status === 'ok'
}

// 试验只声明资料查询。它不能执行命令、改变授权、唤醒岗位或读取别人的笔记。
function parseSharing(text: string): Sharing {
  let s
  try { s = JSON.parse(text) } catch { throw new LearningError('共享查询格式无效。') }
  requireThat(s && typeof s === 'object' && Object.keys(s).every(k => ['to','scope','query'].includes(k)) &&
    typeof s.to === 'string' && /^(?:\*|[a-z][a-z0-9_-]{0,31})$/.test(s.to) &&
    ['cards','receipts','activity','memory','usage'].includes(s.scope) &&
    (s.query === undefined || (typeof s.query === 'string' && s.query.length <= 160 && !s.query.includes('\0'))),
    '共享查询只接受目标岗位、公开资料范围和可选的检索词。')
  return s
}

// 持久化的是具名、带时间的事件。提交和恢复使用相同的状态转换，不在这里判断业务成效。
function apply(state: State, { action, at, by, source }: Event) {
  requireThat(/^M\d{2,8}$/.test(by) && Number.isFinite(Date.parse(at)) &&
    Array.isArray(action) && action.every(present), '学习记录格式错误。')
  const [op, id, a, b, c] = action
  const stamp = { at, by }
  const is = (prefix: string, length: number) => id?.startsWith(prefix) &&
    /^[EXK][1-9]\d{0,8}$/.test(id) && action.length === length
  if (op === 'observe') {
    const prior = state.environment.get(id)
    requireThat(is('E', 5) && ['假设', '观察', '归档'].includes(a) &&
      (a !== '归档' || prior) && prior?.kind !== '归档', '环境编号或状态无效。')
    state.environment.set(id, { id, ...stamp, kind: a, text: b, basis: c })
  } else if (op === 'experiment') {
    requireThat((is('X', 4) || is('X', 5)) && !state.experiments.has(id), '试验编号无效或已使用。')
    state.experiments.set(id, { id, ...stamp, hypothesis: a, plan: b, feedback: [], ...(c ? {share:parseSharing(c)} : {}) })
  } else if (op === 'evidence') {
    const item = state.experiments.get(id)
    requireThat(item && !item.result && source && source.kind === b &&
      (source.kind === 'usage' ? source.ref === a : String(source.card) === a) &&
      Number.isSafeInteger(source.signalId) && source.signalId >= 0 &&
      (source.kind === 'usage' ? is('X',4) && /^usage:.+/.test(a) && present(source.role) &&
        [source.usage.input,source.usage.output].every(n=>Number.isSafeInteger(n) && n>=0) :
        source.kind === 'human' ? is('X', 4) && present(source.text) :
        source.kind === 'board' ? is('X', 4) && source.events.length :
        source.kind === 'receipt' && is('X', 5) && source.receipt.id === c && ['ok', 'denied', 'failed'].includes(source.receipt.status)),
    '请选择进行中的试验和有效的反馈来源。')
    requireThat(!item.feedback.some(row => origin(row) === origin(source)), '同一试验不能重复引用相同反馈。')
    item.feedback.push(source)
  } else if (op === 'conclude') {
    const item = state.experiments.get(id)
    requireThat(is('X', 4) && item && !item.result && ['支持', '反驳', '不确定', '取消'].includes(a),
      '无效的试验结论或试验已经结束。')
    requireThat(a === '取消' || item.feedback.length, '没有实际反馈，只能继续等待或取消。')
    if (a === '支持') requireThat(item.feedback.some(usable),
      '仅有失败或拒绝的回执不能确认试验成功。')
    item.result = { ...stamp, verdict: a, reason: b }
    // 排在最近结案的位置，离线或同一毫秒提交时仍按日志顺序展示。
    state.experiments.delete(id)
    state.experiments.set(id, item)
  } else if (op === 'lesson') {
    const result = state.experiments.get(a)?.result
    requireThat(is('K', 5) && !state.lessons.has(id) && result && ['支持', '反驳'].includes(result.verdict),
      '新经验需要未使用的编号和已有反馈的明确结论。')
    state.lessons.set(id, { id, ...stamp, experiment: a, scope: b, text: c })
  } else if (op === 'forget') {
    const item = state.lessons.get(id)
    requireThat(is('K', 3) && item && !item.retired, '经验不存在或已归档。')
    item.retired = { ...stamp, reason: a }
  } else throw Error('未知的学习记录。')
}

// 每份日志只缓存最近一版。精确比较正文，读取新版本或人工修复后立即失效。
const cache = new Map<Journal, { text:string, state:State }>()
function replay(key: Journal, text: string) {
  const found = cache.get(key)
  if (found?.text === text) return found.state
  const state: State = { environment: new Map(), experiments: new Map(), lessons: new Map() }
  const lines = text.split(/^## .+$/m)[1].split(/\r?\n/)
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue
    try {
      if (!line.startsWith('- ')) throw Error()
      const event: Event = JSON.parse(line.slice(2))
      if ((event.action[0] === 'observe') !== (key === 'environment')) throw Error()
      apply(state, event)
    } catch {
      throw Error(key + '.md 记录分区第 ' + (i + 1) + ' 行无效，请检查原始记录。')
    }
  }
  cache.set(key,{ text, state })
  return state
}

function readState(docs: Journals) {
  const { environment } = replay('environment',docs.environment.text)
  const { experiments, lessons } = replay('experiments',docs.experiments.text)
  return { environment, experiments, lessons }
}

// 只对自动工作的可选日志降级。人工检查、写入和待交付事务仍须校验原件。
export function captureJournal(root:string, key:Journal, tolerant:boolean, history:string): MemoryDocument {
  if (!tolerant) return readMemory(root,key)
  try {
    const doc = readMemory(root,key)
    // 两份日志都丢失与旧项目从未创建日志无法区分。仅允许人工确认后初始化。
    if (doc.revision === missingJournal) throw Error()
    const state = replay(key,doc.text)
    if (key === 'experiments') for (const rule of currentRules(history).values()) {
      const {ref} = basis(rule.reason)
      if (ref && rule.phase === '采纳') {
        const lesson = state.lessons.get(ref)
        if (!lesson || lesson.retired) throw Error()
      }
    }
    return doc
  } catch {
    return { text:blankJournal(key), revision:'unavailable',
      warning:key + '.md 缺失、损坏或引用不一致。已隔离读写，保留原件，请运行 walle check local 核对。' }
  }
}

function nextId(prefix: string, items: Map<string, unknown>) {
  let max = 0
  for (const id of items.keys()) max = Math.max(max, Number(id.slice(1)))
  return prefix + (max + 1)
}
function basis(reason: string) {
  const match = reason.match(/^\S+ · M\d{2,8} · ([XK]\d+)(?: · 起点(\d+))?$/)
  return { ref: match?.[1], baseline: match?.[2] === undefined ? undefined : Number(match[2]) }
}

// 兼容原有的手工制度记录。自动试行绑定的编号和依据只能通过学习动作推进。
export function checkManualHistory(before: string, after: string, role: string) {
  const old = currentRules(before)
  const changed = currentRules(after)
  for (const [id, row] of changed) {
    const previous = old.get(id)
    if (previous?.phase === row.phase && previous.reason === row.reason && previous.decision === row.decision) continue
    requireThat(role === 'commander' || (role === 'partner' && ['提议', '撤回', '废止'].includes(row.phase)),
      '当前席位不能手动修改制度。')
    requireThat(![previous?.reason ?? '',row.reason].some(reason=>basis(reason).ref || directRule(reason)),
      '请通过 learn 更新绑定试验的制度或提交带署名的决定。')
  }
}
export function readJournals(root: string): Journals {
  return { environment: readMemory(root, 'environment'), experiments: readMemory(root, 'experiments'),
    history: readMemory(root, 'history') }
}

// 归档保留在原文。工作上下文只加载当前判断、未结试验、有效经验和仍需跟进的制度。
export function learningView(docs: Journals) {
  const { environment, experiments, lessons } = readState(docs)
  const rules = currentRules(docs.history.text)
  const pendingRules = []
  const sharing: (Sharing & { rule:string, phase:string })[] = []
  const adopted: Record<string, string> = {}
  // 包括已退休的经验。撤下 K 时不能把它的旧试验又推荐一次。
  const handled = new Set([...lessons.values()].map(k => k.experiment))
  for (const [id, rule] of rules) {
    const { ref, baseline } = basis(rule.reason)
    if (ref) handled.add(ref)
    if (rule.phase === '采纳' && ref && !docs.experiments.warning) {
      requireThat(lessons.has(ref) && !lessons.get(ref)?.retired, '现行制度引用了缺失或已归档的经验。')
      adopted[id] = ref
    } else if (rule.phase === '采纳' && directRule(rule.reason)) {
      adopted[id] = '自主决定'
    }
    const x = ref && experiments.get(lessons.get(ref)?.experiment ?? ref)
    if (x && x.share && (rule.phase === '采纳' || (rule.phase === '试行' && !x.result))) {
      sharing.push({ ...x.share, rule:id, phase:rule.phase })
    }
    if (rule.phase === '提议' || rule.phase === '试行') {
      pendingRules.push({ id, phase: rule.phase, decision: rule.decision, experiment: ref, baseline,
        result: ref && experiments.get(ref)?.result })
    }
  }
  const warnings = [docs.environment.warning,docs.experiments.warning,docs.self?.warning,docs.knowledge?.warning].filter(Boolean)
  return structuredClone({
    warnings:warnings.length ? warnings : undefined,
    next: { environment: nextId('E', environment), experiment: nextId('X', experiments),
      lesson: nextId('K', lessons), rule: nextId('R', rules) },
    environment: [...environment.values()].filter(x => x.kind !== '归档'),
    experiments: [...experiments.values()].filter(x => !x.result),
    recentResults: [...experiments.values()].filter(x => !handled.has(x.id) && x.result &&
      ['支持', '反驳'].includes(x.result.verdict)).slice(-5)
      .map(x => ({ id: x.id, result: x.result, sources: x.feedback.map(origin) })),
    lessons: [...lessons.values()].filter(x => !x.retired).map(x => {
      const trial = experiments.get(x.experiment)!
      return { ...x, result: trial.result, sources: trial.feedback.map(origin) }
    }),
    pendingRules, adopted, sharing,
  })
}

export function learningRevision(memory: Snapshot, board: Board) {
  return memoryRevision(JSON.stringify([Object.values(memory).map(doc => doc.revision), board.cards.map(c => [c.id, c.rev])]))
}

// 对外共享的试验由两固定席位维护，内部制度由指挥官采纳。权限和预算仍由原有程序独立校验。
export function prepareLearning(b: Board, role: string, memory: Snapshot, actions: string[][], entries: Entries, now: number) {
  const patches: JournalPatches = {}
  const notes = { ...entries }
  for (const key of ['self','knowledge'] as const) {
    if (notes[key] && memory[key].warning) throw new LearningError(memory[key].warning)
  }
  const changes = actions.filter(a => operations.has(a[0]))
  const rest = actions.filter(a => !operations.has(a[0]))
  if (!changes.length) return { patches, entries: notes, actions: rest }
  requireThat(!rest.some(a => a[0] === 'use'), '资源申请必须单独提交。')
  const current = readState(memory)
  const state = changes.some(([op])=>op !== 'rule' && op !== 'archive') ? structuredClone(current) : current
  const rules = currentRules(memory.history.text)
  const by = b.seats[role].member
  const at = new Date(now).toISOString()
  const commander = has(b, role, 'govern')
  const fixed = commander || role === 'partner'
  for (const action of changes) {
    const [op, keyOrId, phase, ref, decision] = action
    const id = op === 'rule' && keyOrId === 'auto' ? nextId('R',rules) : keyOrId
    requireThat(action.every(present), '学习动作缺少内容。')
    if (op === 'archive') {
      requireThat(action.length === 4 && (id === 'self' || (id === 'knowledge' && commander)),
        '只能归档本人笔记，公共事实归档需要 govern 职权。')
      requireThat(!notes[id], '同一笔记每轮只能追加或归档一次。')
      notes[id] = archiveNote(memory[id].text, id, phase, ref)
      continue
    }
    requireThat(fixed, '执行岗修改组织学习记录需要 govern 职权。')
    if (op === 'rule') {
      requireThat((commander || phase === '提议') && action.length === 5 && /^R[1-9]\d{0,8}$/.test(id) &&
        ![phase,ref,decision].some(text => /[｜\r\n\u2028\u2029]|<\/?(?:content|page|b)\b|\*\*/i.test(text)),
        '制度动作越权或文本格式错误。')
      const prior = rules.get(id)
      const direct = /^依据 \S/.test(ref)
      const reason = at + ' · ' + by + ' · ' + ref + (!direct && phase === '试行' ? ' · 起点' + (b.feedbackSequence ?? 0) : '')
      const status = rulePhase(prior?.phase ?? '初始',phase,reason)
      requireThat(status, '制度阶段与当前状态不符。可提供实际依据直接采纳，或按试验协议更新。')
      // 自主决定只记录署名和出处。明确引用试验时才校验试验协议。
      if (!direct) {
        if (memory.experiments.warning) throw new LearningError(memory.experiments.warning)
        const { ref: original, baseline } = basis(prior?.reason ?? '')
        const trial = state.experiments.get(ref)
        if (phase === '提议' || phase === '试行') {
          requireThat(trial && !trial.result && !trial.feedback.length && (!original || original === ref),
            '请在记录反馈前，用同一进行中的试验提议和试行。')
        } else if (phase === '采纳') {
          const lesson = state.lessons.get(ref)
          requireThat(lesson && !lesson.retired && lesson.experiment === original &&
            state.experiments.get(lesson.experiment)?.result?.verdict === '支持',
          '采纳需要本次试行得到支持的有效经验。')
          requireThat(prior?.phase === '试行' && baseline !== undefined &&
            state.experiments.get(lesson.experiment)!.feedback.some(s => usable(s) && s.signalId > baseline),
          '采纳前至少需要一条试行后产生的有效反馈，旧资料只作对照。')
        } else {
          requireThat((phase === '撤回' || phase === '废止') && trial, '撤回或废止请引用试验并说明原因。')
        }
      }
      const rows = patches.rules ??= []
      rows.push([id, phase, reason, decision].join('｜'))
      rules.set(id, { phase:status, decision, reason })
      continue
    }
    const key = op === 'observe' ? 'environment' : 'experiments'
    if (memory[key].warning) throw new LearningError(memory[key].warning)
    if (op === 'forget') requireThat(commander, '归档组织经验需要 govern 职权。')
    const event: Event = { at, by, action }
    if (op === 'evidence') event.source = evidence(b, action)
    apply(state, event)
    const rows = patches[key] ??= []
    // Unicode 行分隔符也可能在 Markdown 中产生额外标题，必须作为 JSON 字符转义。
    rows.push('- ' + JSON.stringify(event).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029'))
  }
  for (const rule of rules.values()) {
    const { ref } = basis(rule.reason)
    if (rule.phase === '采纳' && ref) requireThat(!state.lessons.get(ref)?.retired, '归档经验时须一并处理仍依赖它的制度。')
  }
  return { patches, entries: notes, actions: rest }
}
