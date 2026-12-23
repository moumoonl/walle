import { capabilityBrief } from './capabilities.ts'
import { panelCards, panelIndex, responsible } from './panels.ts'
import { archiveCount, archivedTask, archivedReceiptCard } from './task-archive.ts'
import { has } from './contracts.ts'
import type { Board } from './board.ts'
import { currentConsensus, currentRules, publicJSON } from './context.ts'
import type { captureMemory } from './delivery.ts'
import type { learningView, Sharing } from './learning.ts'
import { contextUsage } from './context-usage.ts'
import { visibleNotes } from './notes.ts'
import { fullHistory, historyCount } from './history.ts'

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
function* entries(b: Board, docs: Docs, scope?: Scope, archive = true, wanted?: Set<string>) {
  const wants = (prefix:string) => !wanted || [...wanted].some(ref => ref === prefix || ref.startsWith(prefix + ':'))
  if (!scope || scope === 'cards') for (const c of b.cards) {
    if (wanted && !wanted.has(cardRef(c))) continue
    yield { ref: cardRef(c), version: c.rev, label: c.title + ' · ' + c.role + ' · ' + c.stage, body: publicJSON(c, 0) }
  }
  if (!scope || scope === 'receipts') for (const c of b.cards) for (const r of c.receipts ?? []) {
    if (wanted && !wanted.has('receipt:' + r.id)) continue
    yield { ref: 'receipt:' + r.id, version: c.rev, label: '#' + c.id + ' · ' + r.resource + ' · ' + r.status,
      body: publicJSON({ card: c.id, ...r }, 0) }
  }
  // 编号跨归档保持有效。按编号才读取历史原件，字符串版本不能作为在办卡的写权限。
  if (archive && wanted) for (const ref of wanted) {
    const id=ref.match(/^card:([1-9]\d*)$/)?.[1]
    const receipt=ref.match(/^receipt:(.+)$/)?.[1]
    if (!id && !receipt) continue
    const c=id ? archivedTask(b,Number(id)) : archivedReceiptCard(b,receipt!)
    if (!c) continue
    const r=receipt && c.receipts?.find(row=>row.id===receipt)
    if (receipt && !r) continue
    yield {ref,version:'archived@'+c.rev,label:'任务档案 #'+c.id,
      body:publicJSON(r?{card:c.id,...r,archived:true}:{...c,archived:true},0)}
  }
  if (!scope || scope === 'memory') for (const name of documents) {
    if (!wants(name)) continue
    const doc = docs[name]
    if (doc.revision === 'unavailable') continue
    const body = name === 'self' || name === 'knowledge' ? visibleNotes(doc.text, name) : doc.text
    yield { ref: name, version: doc.revision.slice(0, 16), label: body.split('\n', 1)[0], body }
    if (name === 'self' || name === 'knowledge') {
      for (const [line, id] of body.matchAll(/^- \[(N[a-f0-9]{16})\] .+$/gm)) {
        yield { ref: name + ':' + id, version: id, label: line, body: line }
      }
    }
  }
  if ((!scope || scope === 'memory') && wants('rule')) {
    for (const [id,rule] of currentRules(docs.history.text)) {
      if (wanted && !wanted.has('rule:' + id)) continue
      yield { ref:'rule:' + id, version:docs.history.revision.slice(0,16),
        label:id + ' · ' + rule.phase + ' · ' + rule.decision, body:JSON.stringify({id,...rule}) }
    }
  }
  if (!scope || scope === 'activity') {
    if (wants('activity')) {
      const rows = archive ? fullHistory(b).activity : b.activity ?? []
      const offset = historyCount(b,'activity') - rows.length
      for (const [i, row] of rows.entries()) {
        const ref = 'activity:' + (offset+i+1)
        if (!wanted || wanted.has(ref)) yield { ref, version: row.at, label: row.role + ' · ' + row.summary, body: publicJSON(row, 0) }
      }
    }
    for (const [i, row] of (b.staffing ?? []).entries()) {
      if (wanted && !wanted.has('staffing:' + (i+1))) continue
      yield { ref: 'staffing:' + (i+1), version: row.at, label: row.role + ' · ' + row.action, body: publicJSON(row, 0) }
    }
  }
  if ((!scope || scope === 'usage') && wants('usage')) {
    const {ledger,toolLog} = archive ? fullHistory(b) : {ledger:b.resources?.ledger ?? [], toolLog:b.toolLog ?? []}
    if (archive && (!wanted || wanted.has('usage'))) {
      const {calls, ...summary} = contextUsage(b,{ledger,toolLog})
      yield {ref:'usage',version:calls.length,label:'本项目累计用量及各岗开销',body:JSON.stringify(summary)}
    }
    const tools = new Map<string,string[]>()
    for (const row of toolLog) {
      const key = row.run + '/' + row.step
      if (!tools.has(key)) tools.set(key,[])
      tools.get(key)!.push(row.name + (row.ok ? '' : '×'))
    }
    for (const row of ledger) {
      if (row.resource !== 'llm' || row.status === 'reserved') continue
      if (wanted && !wanted.has('usage:' + row.id)) continue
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
    for (const {ref,version,label,body} of entries(b,docs,rule.scope,false)) {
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
  for (const { ref, version, body } of entries(b, docs, undefined, true, wanted)) {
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
function memoryBrief(memory: MemoryView, direction?:Board['direction']) {
  const { learning, rules, consensus, history, self, knowledge } = memory
  const { environment, experiments, recentResults, lessons, pendingRules, adopted, next } = learning
  return {
    consensus: [section(currentConsensus(consensus,direction),'当前交接'), section(consensus,'经营方向与风险')].filter(Boolean).join('\n'),
    rules:rules.slice(-6).map(text => excerpt(text,160)), handoff: tail(section(consensus,'运行交接') ?? '', 360),
    history: tail(history, 320), self: tail(self, 400), knowledge: tail(knowledge, 500),
    learning: {
      warnings:learning.warnings, next, adopted:Object.fromEntries(Object.entries(adopted).slice(-6)),
      pendingRules:pendingRules.slice(-6).map(({decision,result,...row}) => ({
        ...row,decision:excerpt(decision,160),result:result && {...result,reason:excerpt(result.reason,100)},
      })),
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
    ...(r.outputs?.length ? {files:r.outputs.length,outputs:r.outputs.slice(0,3)} : {}),
  }))
  return { id:c.id, rev:c.rev, kind:c.kind, role:c.role, stage:c.stage, title:c.title, criteria:c.criteria,
    goal:c.goal, dependsOn:c.dependsOn, pendingResource:c.pendingResource, retired:c.retired, deferred:c.deferred,
    notes: notes.map(({by,action,text,improvement}) => ({by,action,text:briefResult ? excerpt(text,140) : text,
      improvement:improvement && excerpt(improvement,320)})), receipts }
}

type Source = {
  cards: Board['cards'], activity: Board['activity'], inbox: Board['inbox'], role: string,
  memory: MemoryView, staffing: Board['staffing'], at: string, direction?: Board['direction']
}

// 只影响展示，不写回看板。按关联和状态推送，不猜模型接下来会用哪个工具。
export function projectBrief<T extends Source>(source: T, docs: Docs, read = new Map<string, number>(),
  previous?: NonNullable<Board['delivered']>[string], board?: Board) {
  const { cards, activity = [], memory, role, staffing, at, ...rest } = source
  // 展示选择只作用于公共视图。个人待办、明确交接、依赖和未决回执不随隐藏而失效。
  const visible = board ? panelCards(board) : cards
  const shown = new Set(visible.map(c=>c.id))
  const goals = cards.filter(c => shown.has(c.id) && c.kind === 'suggestion')
  const humans = cards.filter(c => shown.has(c.id) && c.notes[0]?.by === 'human')
  const current = cards.filter(c => !closed(c) && ((board ? responsible(board,role,c) : c.role === role) ||
    (shown.has(c.id) && (c.kind === 'suggestion' || c.notes[0]?.by === 'human' ||
      ((board ? has(board,role,'review') : role === 'commander') && c.stage === 'review')))))
  const linked = new Set(current.flatMap(c => [c.goal, ...(c.dependsOn ?? [])]))
  const revisions = new Map<string, number>()
  const details = []
  const pending:number[] = []
  const stale = []
  const refs = []
  const alerts = []
  const focus = new Set([goals.at(-1), goals.findLast(c => c.stage === 'done'), humans.at(-1)])
  const boards=board ? panelIndex(board,role,source.inbox) : undefined
  // 伙伴接到追问时带上最近两轮问答，方便理解“上一条建议”等指代。
  const discussion = role === 'partner' && humans.at(-1)?.stage === 'ready' ? humans.slice(-3, -1) : []
  for (const card of discussion) focus.add(card)
  const marks: NonNullable<Board['delivered']>[string] = {
    cards: {}, documents: Object.fromEntries(documents.filter(k => k !== 'self').map(k => [k,docs[k].revision])),
  }
  const changes = previous ? Object.keys(marks.documents).filter(k => marks.documents[k] !== previous.documents[k]) : []
  for (const n of source.inbox) {
    for (const id of n.cardIds ?? []) linked.add(id)
    if (n.reviewCard) linked.add(n.reviewCard)
    if (n.cardIds?.length || n.cause.startsWith('message:')) continue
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
  const related = oversight ? visible.filter(c => c.goal !== undefined && activeGoals.has(c.goal)) : []
  const evidence = oversight ? visible.filter(c => closed(c) && c.receipts?.length).slice(-4) : []
  const primary = new Set([...focus, ...cards.filter(c => linked.has(c.id)), ...current,
    ...visible.filter(c=>c.panels?.global?.pin), ...related, ...evidence])
  for (const c of primary) {
    if (!c) continue
    const detail = compactCard(c, discussion.includes(c))
    const size = JSON.stringify(detail).length
    if ((chars + size > 36_000 || details.length >= 20) && !focus.has(c)) {
      if (linked.has(c.id) || (board && responsible(board,role,c))) pending.push(c.id)
      continue
    }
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
    if (revisions.has(String(c.id)) || !shown.has(c.id)) continue
    const result = closed(c) && (role === 'commander' || role === 'partner') ? c.notes.findLast(n => n.action === 'submit') : undefined
    refs.push({ ref: cardRef(c), rev:c.rev, title:excerpt(c.title, 64), role:c.role, stage:c.stage, pendingResource:c.pendingResource,
      deferred:c.deferred && {...c.deferred,reason:excerpt(c.deferred.reason,100)},
      receipt:last && { id:last.id, status:last.status, code:last.code }, result:result && excerpt(result.text, 160) })
  }
  const l = memory.learning
  const listed = refs.slice(-16)
  for (const ref of listed) marks.cards[ref.ref.slice(5)] = ref.rev
  const last = board?.resources?.ledger.findLast(r => r.resource === 'llm' && r.role === role && r.usage)
  const improvements = oversight ? visible.flatMap(c => c.notes.filter(n=>n.improvement)
    .map(n=>({ref:cardRef(c),by:n.by,at:n.at,text:excerpt(n.improvement!,120)}))) : []
  const directory = {
    capabilities:board ? capabilityBrief(board,role) : undefined,
    boards, pendingCardIds:pending.length ? pending : undefined, totalCards:cards.length, visibleCards:visible.length, archivedTasks:board ? archiveCount(board) : 0,
    cards:listed, omitted:refs.length-listed.length,
    memory:documents.map(name => name + '@' + docs[name].revision.slice(0,8)),
    counts: { environment:l.environment.length, experiments:l.experiments.length, lessons:l.lessons.length,
      rules:memory.rules.length, pendingRules:l.pendingRules.length },
    activity:board ? historyCount(board,'activity') : activity.length, staffing:staffing?.length,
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
    role, memory:memoryBrief(memory, source.direction ?? board?.direction), ...rest, inbox, cards:details, alerts, directory,
    readChanged: stale.length ? stale : undefined, memoryChanged: changes.length ? changes : undefined,
    activity: directed.slice(-3).map(({role,at,messages}) => ({role,at,messages:messages
      ?.filter(m => m.to === source.role)
      .map(m => m.text.length > 180 && source.inbox.some(n=>n.reason===m.text) ? {to:m.to, see:'inbox'} : m)})),
    at,
  }, 0)
  return { payload, revisions, marks }
}
