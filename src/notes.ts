import { memoryRevision } from './memory.ts'

type Notes = 'self' | 'knowledge'

// 与 queueMemory 对正文的空白处理一致。普通增量不能借用归档标记。
export function isArchiveMarker(text: string): boolean {
  return /^\[归档(?: |\])/.test(text.trim().replace(/\s+/gu, ' '))
}

function scan(text: string, name: Notes) {
  if (name !== 'self' && name !== 'knowledge') throw Error('未知笔记。')
  const heading = name === 'self' ? '## 工作笔记' : '## 事实与成果'
  const lines = text.split(/(?<=\n)/)
  const positions = new Map<string, number>()
  const hide = (i: number) => {
    lines[i] = ''
    if (/^\r?\n$/.test(lines[i + 1])) lines[i + 1] = ''
  }
  let inside = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r?\n$/, '')
    if (line.startsWith('## ')) inside = line === heading
    if (!inside) continue
    const row = line.match(/^- (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) · M\d{2,8} · (.+)$/)
    if (!row || !Number.isFinite(Date.parse(row[1]))) continue
    const marker = row[2].match(/^\[归档 (N[a-f0-9]{16})\] .+$/)
    if (marker) {
      // 只匹配标记之前唯一的一条记录。手工改过正文后，旧标记不会隐藏新内容。
      const index = positions.get(marker[1])
      if (index !== undefined && index >= 0) {
        hide(index)
        positions.set(marker[1], -1)
      }
      hide(i)
      continue
    }
    const id = 'N' + memoryRevision(name + '\n' + line).slice(0, 16)
    positions.set(id, positions.has(id) ? -1 : i)
    lines[i] = '- [' + id + '] ' + lines[i].slice(2)
  }
  return { lines, positions }
}

// 公共知识常在多个席位的连续推理中重复使用。个人笔记不进入跨会话缓存。
let shared: { text:string, visible:string } | undefined
export function visibleNotes(text: string, name: Notes): string {
  if (name === 'knowledge' && shared?.text === text) return shared.visible
  const visible = scan(text, name).lines.join('')
  if (name === 'knowledge') shared = {text, visible}
  return visible
}

export function archiveNote(text: string, name: Notes, id: string, reason: string): string {
  const position = scan(text, name).positions.get(id)
  if (position === undefined || position < 0) throw Error('笔记不存在、已归档或编号不唯一。')
  if (!reason.trim() || reason.length > 8192 || /[\0\r\n\u2028\u2029]|<\/?(?:content|page)\b|^\s*#{1,6}(?:\s|$)/iu.test(reason) ||
      isArchiveMarker(reason)) throw Error('请提供单行归档原因。')
  return '[归档 ' + id + '] ' + reason.trim()
}
