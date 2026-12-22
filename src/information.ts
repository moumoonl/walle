import { has } from './contracts.ts'
import type { Board } from './board.ts'
import { publicJSON } from './context.ts'
import type { captureMemory } from './delivery.ts'
import type { learningView, Sharing } from './learning.ts'
import { contextUsage } from './context-usage.ts'
import { visibleNotes } from './notes.ts'

type Docs = ReturnType<typeof captureMemory>
type Card = Board['cards'][number]
type Scope = Sharing['scope']
export type Lookup = { kind: 'search', query?: string, scope?: Scope, offset?: number } |
  { kind: 'read', refs: string[], offset?: number }
const documents = ['consensus','knowledge','self','history','environment','experiments'] as const
const excerpt = (s: string, n: number) => s.length <= n ? s : s.slice(0, n) + '…'
const closed = (c: Card) => c.stage === 'done' || c.stage === 'declined'
const cardRef = (c: Card) => 'card:' + c.id

// 只枚举已校验会话可见的对象。没有路径、任意成员编号或 SQL 输入。
function* entries(b: Board, docs: Docs, scope?: Scope) {
  if (!scope || scope === 'cards') for (const c of b.cards) {
    yield { ref: cardRef(c), version: c.rev, label: c.title + ' · ' + c.role + ' · ' + c.stage, body: publicJSON(c, 0) }
  }
  if (!scope || scope === 'receipts') for (const c of b.cards) for (const r of c.receipts ?? []) {
    yield { ref: 'receipt:' + r.id, version: c.rev, label: '#' + c.id + ' · ' + r.resource + ' · ' + r.status,
      body: publicJSON({ card: c.id, ...r }, 0) }
  }
  if (!scope || scope === 'memory') for (const name of documents) {
    const doc = docs[name]
    const body = name === 'self' || name === 'knowledge' ? visibleNotes(doc.text, name) : doc.text
    yield { ref: name, version: doc.revision.slice(0, 16), label: body.split('\n', 1)[0], body }
    if (name === 'self' || name === 'knowledge') {
      for (const [line, id] of body.matchAll(/^- \[(N[a-f0-9]{16})\] .+$/gm)) {
        yield { ref: name + ':' + id, version: id, label: line, body: line }
      }
    }
  }
  if (!scope || scope === 'activity') {
    for (const [i, row] of (b.activity ?? []).entries()) {
      yield { ref: 'activity:' + (i+1), version: row.at, label: row.role + ' · ' + row.summary, body: publicJSON(row, 0) }
    }
    for (const [i, row] of (b.staffing ?? []).entries()) {
      yield { ref: 'staffing:' + (i+1), version: row.at, label: row.role + ' · ' + row.action, body: publicJSON(row, 0) }
    }
  }
  if (!scope || scope === 'usage') {
    const {calls, ...summary} = contextUsage(b)
    yield {ref:'usage',version:calls.length,label:'本项目累计用量及各岗开销',body:JSON.stringify(summary)}
    const tools = new Map<string,string[]>()
    for (const row of b.toolLog ?? []) {
      const key = row.run + '/' + row.step
      if (!tools.has(key)) tools.set(key,[])
      tools.get(key)!.push(row.name + (row.ok ? '' : '×'))
    }
    for (const row of b.resources?.ledger ?? []) {
      if (row.resource !== 'llm' || row.status === 'reserved') continue
      const {role,at,piRun,piStep,context,usage,status} = row
      yield {ref:'usage:' + row.id,version:row.usageSignal ?? at,label:role + ' · ' + at,
        body:JSON.stringify({role,at,piRun,piStep,status,usage,context,tools:tools.get(piRun + '/' + piStep)})}
    }
  }
}

// 复用目录可见范围。制度只追加线索，保留原有的目标、授权和风险信息。
function sharedIndex(b: Board, docs: Docs, role: string, learning: MemoryView['learning']) {
  const relevant = learning.sharing.filter(s => s.to === '*' || s.to === role)
  if (!relevant.length) return
  const items = []
  let left = 3000
  for (const rule of relevant) {
    if (left <= 0) break
    const matches = []
    const q = rule.query?.trim().toLowerCase() ?? ''
    for (const {ref,version,label,body} of entries(b,docs,rule.scope)) {
      if (ref === 'self' || ref.startsWith('self:')) continue
      const index = q ? body.toLowerCase().indexOf(q) : 0
      if (index < 0 && !ref.toLowerCase().includes(q)) continue
      matches.push({ ref, version, title:excerpt(label,80),
        preview:q ? excerpt(body.slice(Math.max(0,index-20)),100) : undefined })
      if (matches.length > 3) matches.shift()
    }
    const item = { ...rule, matches }
    items.push(item)
    left -= JSON.stringify(item).length
  }
  return { items, more:relevant.length-items.length }
}

export function lookupContext(b: Board, docs: Docs, lookup: Lookup) {
  const offset = lookup.offset ?? 0
  if (lookup.kind === 'search') {
    const q = lookup.query?.trim().toLowerCase() ?? ''
    const items = []
    let total = 0
    for (const { ref, label, version, body } of entries(b, docs, lookup.scope)) {
      const match = q ? body.toLowerCase().indexOf(q) : -1
      if (q && match < 0 && !ref.toLowerCase().includes(q)) continue
      if (total++ < offset || items.length === 12) continue
      items.push({ ref, version, title: excerpt(label, 96),
        match: match >= 0 ? excerpt(body.slice(Math.max(0, match-20)), 100) : undefined })
    }
    return { total, items, next: offset + items.length < total ? offset + items.length : undefined }
  }
  const wanted = new Set(lookup.refs)
  const limit = Math.floor(12_000 / wanted.size)
  const items = []
  for (const { ref, version, body } of entries(b, docs)) {
    if (offset > 0 && offset >= body.length) continue
    if (!wanted.delete(ref)) continue
    let end = Math.min(body.length, offset + limit)
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end-1])) end--
    items.push({ ref, version, text: body.slice(offset, end), next: end < body.length ? end : undefined })
    if (!wanted.size) break
  }
  return { items, unavailable: [...wanted] }
}

type MemoryView = {
  consensus: string, knowledge: string, history: string, self: string,
  rules: string[], learning: ReturnType<typeof learningView>
}
function section(text: string, heading: string) {
  return text.split(/^## /m).find(s => s.startsWith(heading + '\n') || s.startsWith(heading + '\r\n'))?.trim()
}
function tail(text: string, size: number) {
  return text.length <= size ? text : '…' + text.slice(-size)
}
function memoryBrief(memory: MemoryView) {
  const { learning, rules, consensus, history, self, knowledge } = memory
  const { environment, experiments, recentResults, lessons, pendingRules, adopted, next } = learning
  return {
    consensus: [section(consensus,'当前交接'), section(consensus,'经营方向与风险')].filter(Boolean).join('\n'),
    rules, handoff: tail(section(consensus,'运行交接') ?? '', 360),
    history: tail(history, 320), self: tail(self, 400), knowledge: tail(knowledge, 500),
    learning: {
      next, adopted, pendingRules,
      environment: environment.slice(-6).map(({id,kind,text}) => ({id,kind,text:excerpt(text,100)})),
      experiments: experiments.slice(-6).map(({id,hypothesis,share}) => ({id,hypothesis:excerpt(hypothesis,100),share})),
      recentResults: recentResults.map(({id,result}) => ({id,verdict:result?.verdict})),
      lessons: lessons.slice(-6).map(({id,scope,text}) => ({id,scope:excerpt(scope,80),text:excerpt(text,100)})),
    },
  }
}

function compactCard(c: Card, includeReply = false) {
  const human = c.notes[0]?.by === 'human'
  const submission = c.notes.findLast(r => r.action === 'submit')
  const notes = c.notes.filter((n, i) => i === 0 && (human || c.kind === 'suggestion') ||
    i === c.notes.length-1 && (n.action !== 'reply' || includeReply) || n === submission)
  const briefResult = closed(c) && c.kind === 'task' && !human
  const receipts = c.receipts?.slice(-3).map((r, i, a) => ({
    id: r.id, resource: r.resource, status: r.status, code: r.code,
    output: i === a.length-1 ? r.output : undefined,
  }))
  return { id:c.id, rev:c.rev, kind:c.kind, role:c.role, stage:c.stage, title:c.title, criteria:c.criteria,
    goal:c.goal, dependsOn:c.dependsOn, pendingResource:c.pendingResource, retired:c.retired,
    notes: notes.map(({by,action,text,improvement}) => ({by,action,text:briefResult ? excerpt(text,140) : text,
      improvement:improvement && excerpt(improvement,320)})), receipts }
}

type Source = {
  cards: Board['cards'], activity: Board['activity'], inbox: Board['inbox'], role: string,
  memory: MemoryView, staffing: Board['staffing'], at: string
}

// 只影响展示，不写回看板。按关联和状态推送，不猜模型接下来会用哪个工具。
export function projectBrief<T extends Source>(source: T, docs: Docs, read = new Map<string, number>(),
  previous?: NonNullable<Board['delivered']>[string], board?: Board) {
  const { cards, activity = [], memory, role, staffing, at, ...rest } = source
  const goals = cards.filter(c => c.kind === 'suggestion')
  const humans = cards.filter(c => c.notes[0]?.by === 'human')
  const current = cards.filter(c => !closed(c) && (c.role === role || c.kind === 'suggestion' ||
    ((board ? has(board,role,'review') : role === 'commander') && c.stage === 'review') || c.notes[0]?.by === 'human'))
  const linked = new Set(current.flatMap(c => [c.goal, ...(c.dependsOn ?? [])]))
  const revisions = new Map<string, number>()
  const details = []
  const stale = []
  const refs = []
  const alerts = []
  const focus = new Set([goals.at(-1), goals.findLast(c => c.stage === 'done'), humans[0], humans.at(-1)])
  // 伙伴接到追问时带上最近两轮问答，方便理解“上一条建议”等指代。
  const discussion = role === 'partner' && humans.at(-1)?.stage === 'ready' ? humans.slice(-3, -1) : []
  for (const card of discussion) focus.add(card)
  const marks: NonNullable<Board['delivered']>[string] = {
    cards: {}, documents: Object.fromEntries(documents.filter(k => k !== 'self').map(k => [k,docs[k].revision])),
  }
  const changes = previous ? Object.keys(marks.documents).filter(k => marks.documents[k] !== previous.documents[k]) : []
  for (const n of source.inbox) {
    if (n.cause.startsWith('message:')) continue
    for (const m of (n.cause + ' ' + n.reason).matchAll(/#([1-9]\d*)/g)) linked.add(Number(m[1]))
  }
  let chars = 0
  // 已读取的版本只在下一次请求生效。版本变化时明确告知，不能用旧资料自动确认。
  for (const [id, rev] of read) {
    if (cards.find(c => String(c.id) === id)?.rev === rev) revisions.set(id, rev)
    else stale.push('card:' + id)
  }
  const oversight = role === 'partner' || role === 'commander' || (board && has(board,role,'review'))
  const activeGoals = new Set(goals.filter(g => !closed(g) || focus.has(g)).map(g => g.id))
  const related = oversight ? cards.filter(c => c.goal !== undefined && activeGoals.has(c.goal)) : []
  const evidence = oversight ? cards.filter(c => closed(c) && c.receipts?.length).slice(-4) : []
  const primary = new Set([...focus, ...cards.filter(c => linked.has(c.id)), ...current, ...related, ...evidence])
  for (const c of primary) {
    if (!c) continue
    const detail = compactCard(c, discussion.includes(c))
    const size = JSON.stringify(detail).length
    if ((chars + size > 36_000 || details.length >= 20) && !focus.has(c)) continue
    details.push(detail)
    chars += size
    revisions.set(String(c.id), c.rev)
  }
  for (const c of cards) {
    const last = c.receipts?.at(-1)
    if (revisions.has(String(c.id))) marks.cards[c.id] = c.rev
    if (previous?.cards[c.id] !== undefined && previous.cards[c.id] !== c.rev) {
      alerts.push({ref:cardRef(c), was:previous.cards[c.id], rev:c.rev, stage:c.stage, action:c.notes.at(-1)?.action})
    }
    if (c.pendingResource || (!closed(c) && last && last.status !== 'ok')) {
      alerts.push({ card:c.id, pending:c.pendingResource, receipt:last?.id, code:last?.code })
    }
    if (revisions.has(String(c.id))) continue
    const result = closed(c) && (role === 'commander' || role === 'partner') ? c.notes.findLast(n => n.action === 'submit') : undefined
    refs.push({ ref: cardRef(c), rev:c.rev, title:excerpt(c.title, 64), role:c.role, stage:c.stage, pendingResource:c.pendingResource,
      receipt:last && { id:last.id, status:last.status, code:last.code }, result:result && excerpt(result.text, 160) })
  }
  const l = memory.learning
  const listed = refs.slice(-16)
  for (const ref of listed) marks.cards[ref.ref.slice(5)] = ref.rev
  const last = board?.resources?.ledger.findLast(r => r.resource === 'llm' && r.role === role && r.usage)
  const improvements = oversight ? cards.flatMap(c => c.notes.filter(n=>n.improvement)
    .map(n=>({ref:cardRef(c),by:n.by,at:n.at,text:excerpt(n.improvement!,120)}))) : []
  const directory = {
    totalCards:cards.length, cards:listed, omitted:refs.length-listed.length,
    memory:documents.map(name => name + '@' + docs[name].revision.slice(0,8)),
    counts: { environment:l.environment.length, experiments:l.experiments.length, lessons:l.lessons.length },
    activity:board?.activity?.length ?? activity.length, staffing:staffing?.length,
    improvements:improvements.length ? improvements.slice(-4) : undefined,
    lastUsage:last && {ref:'usage:'+last.id,...last.usage},
    shared:board && sharedIndex(board,docs,role,l),
    handoff:oversight && board ? {
      lastMessageToPartner:board.activity?.findLast(a=>a.role==='commander' && a.messages?.some(m=>m.to==='partner'))?.at ?? null,
      lastPublished:board.toolLog?.findLast(t=>t.role==='partner' && t.name==='publish_report' && t.ok)?.at ?? null,
    } : undefined,
  }
  const directed = activity.filter(a => a.messages?.some(m => m.to === role))
  const inbox = source.inbox.map(n => n.reviewCard && cards.some(c => c.id === n.reviewCard && c.stage !== 'review')
    ? { id:n.id, reviewed:n.reviewCard } : n)
  const payload = publicJSON({
    role, memory:memoryBrief(memory), ...rest, inbox, cards:details, alerts, directory,
    readChanged: stale.length ? stale : undefined, memoryChanged: changes.length ? changes : undefined,
    activity: directed.slice(-3).map(({role,at,messages}) => ({role,at,messages:messages
      ?.filter(m => m.to === source.role)
      .map(m => m.text.length > 180 && source.inbox.some(n=>n.reason===m.text) ? {to:m.to, see:'inbox'} : m)})),
    at,
  }, 0)
  return { payload, revisions, marks }
}
