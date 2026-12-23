import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const documents = {
  consensus: { title: '共同执行共识', sections: ['当前交接', '长期身份与任职', '经营方向与风险', '运行交接'] },
  knowledge: { title: '公共知识与经验', sections: ['事实与成果', '反馈与偏好'] },
  history: { title: '制度与交接历史', sections: ['制度演变', '交接历史'] },
}
// 旧笔记导入、导出沿用原有分区。程序维护的两份日志只在本地创建。
const names = Object.keys(documents) as (keyof typeof documents)[]
const journals = {
  environment: { title: '环境认知', sections: ['环境记录'], guide: '记录对环境的观察、依据和更正。环境变化不会改变人的授权。' },
  experiments: { title: '试验与经验记录', sections: ['试验与经验'], guide: '记录试验、实际反馈和经验变更。失效的结论留在这里，供复查。' },
}
export type Journal = keyof typeof journals
export const journalNames = Object.keys(journals) as Journal[]
export const missingJournal = 'missing'
export function isJournal(name: string): name is Journal {
  return Object.hasOwn(journals, name)
}
export function blankJournal(name: Journal) {
  const { title, sections, guide } = journals[name]
  return `# ${title}\n\n${guide}\n\n## ${sections[0]}\n`
}
const groups = { ...documents, ...journals }
type Group = keyof typeof groups
export const memoryRevision = (text: string) => createHash('sha256').update(text).digest('hex')

// 只有固定的组织文档和当前成员自己的笔记。成员编号由会话查得。
function pathFor(root: string, name: string, member?: string) {
  let parts: string[]
  if (name === 'self' && member && /^M[0-9]{2,8}$/.test(member)) {
    parts = ['memory', 'members', member, 'memory.md']
  } else if (Object.hasOwn(groups, name)) {
    parts = ['memory', 'organization', name + '.md']
  } else throw Error('可选 self、consensus、knowledge、history、environment 或 experiments。')
  let path = root
  for (const part of parts) {
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) throw Error('记忆路径不能使用链接。')
  }
  return path
}

export function ensureMember(root: string, member: string, tolerant = false) {
  if (tolerant) {
    // 首次任职可创建新目录。已有目录的缺件由快照报告，绝不重建旧笔记。
    try {
      const path = pathFor(root, 'self', member)
      if (!existsSync(dirname(path))) ensureMember(root, member)
    } catch { /* 随后的 captureMemory 会隔离并报告。 */ }
    return
  }
  const path = pathFor(root, 'self', member)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (existsSync(path)) {
    readMemory(root, 'self', member)
    return
  }
  const text = `# ${member} · 个人记忆

记录自己总结的经验、待验证的判断和需要回看的问题。注明日期、适用条件和能推翻判断的证据。重要风险和影响他人的决定应另行共享。

## 工作笔记
`
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 })
}

export function initMemory(root: string, template: string) {
  const pages = template.trim().split(/(?=^## )/m)
  const sections = names.flatMap(name => groups[name].sections)
  if (pages.length !== sections.length || pages.some((part, i) => part.split(/\r?\n/, 1)[0] !== '## ' + sections[i])) {
    throw Error('空白模板分区不完整或顺序不符。')
  }
  for (const name of names) {
    const path = pathFor(root, name)
    mkdirSync(dirname(path), { recursive: true })
    const { title, sections } = groups[name]
    const body = pages.splice(0, sections.length).map(s => s.trim()).join('\n\n')
    writeFileSync(path, `# ${title}\n\n${body}\n`, { flag: 'wx' })
  }
  for (const name of journalNames) writeFileSync(pathFor(root, name), blankJournal(name), { flag: 'wx' })
  for (const id of ['M01', 'M02']) ensureMember(root, id)
}

function checkTitle(name: string, text: string, member?: string) {
  const title = name === 'self' ? member + ' · 个人记忆' : groups[name as Group].title
  if (text.split(/\r?\n/, 1)[0] !== '# ' + title) throw Error('记忆文件标题与归属不符，预期 ' + title)
  if (name !== 'self') {
    const titles = [...text.matchAll(/^## (.+)$/gm)].map(m => m[1])
    if (isJournal(name) && titles.length !== 1) throw Error('记忆日志必须有唯一的记录分区。')
    for (const section of groups[name as Group].sections) {
      if (!titles.includes(section)) throw Error('缺少分区 ' + section)
    }
  }
}

export function readMemory(root: string, name: string, member?: string, creating = false) {
  const path = pathFor(root, name, member)
  if (isJournal(name) && !existsSync(path)) {
    // 老项目尚无两份日志，首次提交时由 outbox 一起创建。只缺一份时，仅允许重放已提交的创建操作。
    if (!creating && journalNames.some(key => existsSync(pathFor(root, key)))) {
      throw Error('记忆日志缺失，请恢复 ' + name + '.md 后重试。')
    }
    return { text: blankJournal(name), revision: missingJournal }
  }
  const text = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(path))
  checkTitle(name, text, member)
  return { revision: memoryRevision(text), text }
}

export type MemoryDocument = { text:string, revision:string, warning?:string }
export function captureNotes(root:string, name:'knowledge'|'self', member:string, tolerant:boolean): MemoryDocument {
  if (!tolerant) return readMemory(root,name,member)
  try {
    const doc = readMemory(root,name,member)
    if (name === 'knowledge') {
      const titles = [...doc.text.matchAll(/^##\s+(.+?)\s*$/gm)].map(m=>m[1])
      const reserved = [...documents.consensus.sections,...documents.history.sections]
      if (new Set(titles).size !== titles.length || titles.some(s=>reserved.includes(s)) ||
        /<\/?(?:content|page)\b/i.test(doc.text)) throw Error()
    } else if (doc.text.match(/^## 工作笔记\r?$/gm)?.length !== 1) throw Error()
    return doc
  } catch {
    // 空分区仅供校验其余组织文档，永不落盘。
    const text = name === 'self' ? '' : documents.knowledge.sections.map(s=>'## '+s).join('\n\n')
    return { text, revision:'unavailable', warning:(name === 'self' ? '本人 memory.md' : 'knowledge.md') +
      ' 缺失或损坏。已隔离读写，请核对原件。' }
  }
}

export function organization(root: string) {
  return names.map(name => readMemory(root, name).text.trim()).join('\n\n')
}

// 仅从已验证会话的 SQLite 写事务中调用。先比对版本，再用同目录重命名交付完整文件。
export function updateMemory(
  root: string, member: string, name: string, revision: string, input: string,
  validate: (document: string) => unknown, tolerateNotes = false,
) {
  if (isJournal(name)) throw Error('环境和试验日志由程序维护，不支持整份改写。')
  const path = pathFor(root, name, member)
  const prior = readMemory(root, name, member)
  if (prior.revision !== revision) throw Error('记忆版本冲突，请重读后合并，未覆盖原文件。')
  const text = input.trimEnd() + '\n'
  checkTitle(name, text, member)
  if (name === 'history') {
    const split = (s: string) => s.split(/^## 交接历史\r?$/m).map(part => part.trimEnd())
    const newer = split(text)
    if (newer.length !== 2 || split(prior.text).some((old, i) =>
      newer[i] !== old && !newer[i]?.startsWith(old + '\n'))) {
      throw Error('制度演变和交接历史只能在各自分区末尾追加。')
    }
  }
  if (name !== 'self') {
    validate(names.map(key => key === name ? text : key === 'knowledge' ?
      captureNotes(root,key,member,tolerateNotes).text : readMemory(root, key).text).join('\n\n'))
  }
  return save(path, name, text)
}

export function deliverJournal(root: string, name: Journal, revision: string, text: string) {
  const creating = revision === missingJournal
  const prior = readMemory(root, name, undefined, creating)
  if (revision !== prior.revision) throw Error('记忆版本冲突。')
  if (!text.startsWith(prior.text)) throw Error('环境和试验日志只能追加。')
  checkTitle(name, text)
  return save(pathFor(root, name), name, text, creating)
}

function save(path: string, name: string, text: string, creating = false) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: name === 'self' ? 0o600 : 0o644, flush: true })
    // 首次交付也在 SQLite 写锁内原子替换，避免崩溃留下无法恢复的硬链接。
    if (creating && lstatSync(path, { throwIfNoEntry: false })) throw Error('记忆版本冲突。')
    renameSync(tmp, path)
  } finally {
    rmSync(tmp, { force: true })
  }
  return { name, revision: memoryRevision(text) }
}
