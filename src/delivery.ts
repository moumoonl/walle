import type { Board } from './board.ts'
import { checkNote } from './context.ts'
import { captureJournal } from './learning.ts'
import { captureNotes, deliverJournal, isJournal, journalNames, memoryRevision, missingJournal, readMemory, updateMemory } from './memory.ts'
import type { Journal } from './memory.ts'
import { isArchiveMarker } from './notes.ts'

const notes = { self: '工作笔记', knowledge: '事实与成果', history: '交接历史', consensus: '运行交接' }
const sections = { ...notes, environment: '环境记录', experiments: '试验与经验' }
type Name = keyof typeof sections
export type Entries = Partial<Record<keyof typeof notes, string>>
export type JournalPatches = Partial<Record<Journal | 'rules', string[]>>
type Lines = { line?: string, rules?: string }
type Append = Lines & { name: Name, member: string, before: string, after: string }

// 暂存内容不进入普通看板或运行日志。持久化时只需记录追加的行和前后版本。
const staged = new WeakMap<Board, Append[]>()
export class MemoryDeliveryError extends Error {}

export function captureMemory(root: string, member: string, tolerant = false) {
  const history = readMemory(root, 'history')
  return {
    self: captureNotes(root,'self',member,tolerant),
    consensus: readMemory(root, 'consensus'),
    knowledge: captureNotes(root,'knowledge',member,tolerant),
    history,
    environment: captureJournal(root, 'environment', tolerant, history.text),
    experiments: captureJournal(root, 'experiments', tolerant, history.text),
  }
}

function insert(original: string, section: string, line: string) {
  const headings = [...original.matchAll(/^## (.+)$/gm)]
  const matches = headings.filter(m => m[1] === section)
  if (matches.length !== 1) throw Error('记忆中必须有唯一的分区 ' + section)
  const end = headings[headings.indexOf(matches[0]) + 1]?.index ?? original.length
  const prefix = original.slice(0, end)
  const gap = prefix.endsWith('\n\n') ? '' : prefix.endsWith('\n') ? '\n' : '\n\n'
  return (prefix + gap + line + '\n\n' + original.slice(end)).trimEnd() + '\n'
}

// 原有 outbox 只有 line。若制度变动与交接同轮发生，两段合并为一次文件替换。
function apply(original: string, name: Name, { line, rules }: Lines) {
  const body = line ? insert(original, sections[name], line) : original
  if (rules && name !== 'history') throw Error('制度只能追加到历史。')
  return rules ? insert(body, '制度演变', rules) : body
}

// 只有本程序连续追加的普通公共笔记才共用一段版本。手工改写、制度变化或归档会打断它。
function baseRevision(board: Board, name: 'knowledge' | 'history' | 'consensus', revision: string) {
  const chain = board.appends?.[name]
  return chain?.head === revision ? chain.base : revision
}
export function appendVersions(board: Board, snapshot: ReturnType<typeof captureMemory>) {
  return {
    knowledge: baseRevision(board, 'knowledge', snapshot.knowledge.revision),
    history: baseRevision(board, 'history', snapshot.history.revision),
    consensus: baseRevision(board, 'consensus', snapshot.consensus.revision),
  }
}

// 仅简单答复和交付可以在别人的普通追加之后提交。其他变更仍校验完整决策快照。
export function queueMemory(
  root: string, board: Board, member: string, base: ReturnType<typeof captureMemory>,
  entries: Entries, now: number, patches: JournalPatches = {},
  merge?: ReturnType<typeof appendVersions>,
  plainAppend = false,
) {
  if (staged.has(board)) throw Error('每次工作提交只能登记一组记忆。')
  const current = captureMemory(root, member, Object.values(base).some(doc=>doc.revision === 'unavailable'))
  for (const name of Object.keys(current) as Name[]) {
    if (current[name].revision === base[name].revision) continue
    // 原生工具独立追加一条文本时，可以跟随程序已核验的运行交接追加。手工编辑会断开版本链。
    if (merge && (name === 'knowledge' || name === 'history' || (plainAppend && name === 'consensus'))) {
      const chain = board.appends?.[name]
      if (chain?.head === current[name].revision && chain.base === merge[name]) continue
    }
    throw Error('记忆版本冲突，请重新读取后再决定。')
  }
  const changes = new Map<Name, Lines>()
  for (const name of Object.keys(entries) as (keyof Entries)[]) {
    if (!Object.hasOwn(notes, name)) throw Error('未知的记忆分区。')
    const entry = entries[name]
    // 只能追加带署名的一行，不能插入 Markdown 分区、Notion 文档标签或制度记录。
    if (typeof entry !== 'string' || !entry.trim() || /^\s*#{1,6}(?:\s|$)/m.test(entry) ||
        /<\/?(?:content|page)\b|\0/i.test(entry)) throw Error('请仅提交非空的记忆正文，不含分区标题或文档标签。')
    const line = '- ' + new Date(now).toISOString() + ' · ' + member + ' · ' + entry.trim().replace(/\s+/gu, ' ')
    changes.set(name, { line })
  }
  for (const [key, lines] of Object.entries(patches)) {
    if (key !== 'rules' && !isJournal(key)) throw Error('未知的记忆日志。')
    if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string' || !line.trim() ||
      /[\r\n\0\u2028\u2029]|^\s*#/u.test(line) ||
      (key === 'rules' && (!/^\s*(?:[-*+]\s+)?R[1-9]\d*｜/.test(line) || /<\/?(?:content|page)\b/i.test(line))))) {
      throw Error('记忆日志和制度变更必须逐行提交。')
    }
    if (!lines.length) continue
    if (key === 'rules') changes.set('history', { ...changes.get('history'), rules: lines.join('\n') })
    else changes.set(key, { line: lines.join('\n') })
  }
  if (journalNames.some(name => changes.has(name))) {
    for (const name of journalNames) {
      if (!changes.has(name) && current[name].revision === missingJournal) changes.set(name, {})
    }
  }
  const writes: Append[] = []
  for (const [name, lines] of changes) {
    const { text, revision } = current[name]
    if (revision === 'unavailable') throw new MemoryDeliveryError(name + ' 处于隔离状态，请先修复原件。')
    const next = apply(text, name, lines)
    const after = memoryRevision(next)
    if ((name === 'knowledge' || name === 'history' || name === 'consensus') && !lines.rules && entries[name] && !isArchiveMarker(entries[name])) {
      board.appends ??= {}
      board.appends[name] = { base: baseRevision(board, name, revision), head: after }
    }
    current[name] = { text: next, revision: after }
    writes.push({ name, member, before: revision, after, ...lines })
  }
  if (writes.length) {
    checkNote([current.consensus.text, current.knowledge.text, current.history.text].join('\n'))
    staged.set(board, writes)
  }
}

export function pendingMemory(board: Board) {
  const writes = staged.get(board)
  staged.delete(board)
  return writes && JSON.stringify(writes)
}

// 看板已提交，文件可能已交付一部分。锁内逐一核对，崩溃重放不会重复追加。
export function deliverMemory(root: string, raw: string) {
  for (const write of JSON.parse(raw) as Append[]) {
    const { name, member, before, after } = write
    const target = name === 'self' ? member + '/memory.md' : name + '.md'
    try {
      const prior = readMemory(root, name, member, before === missingJournal)
      if (prior.revision === after) continue
      if (prior.revision !== before) {
        throw new MemoryDeliveryError('看板已提交，' + target + ' 版本冲突。请备份外部修改，恢复到版本 ' + before + ' 后重试。')
      }
      const next = apply(prior.text, name, write)
      if (memoryRevision(next) !== after) throw Error()
      // 两份日志与旧笔记各自检查追加约束及标题。
      if (isJournal(name)) deliverJournal(root, name, before, next)
      else updateMemory(root, member, name, before, next, checkNote, true)
    } catch (error) {
      if (error instanceof MemoryDeliveryError) throw error
      throw new MemoryDeliveryError('看板已提交，' + target + ' 尚未写入。检查文件、分区和写入权限后重试。')
    }
  }
}
