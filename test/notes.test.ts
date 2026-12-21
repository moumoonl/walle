import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { archiveNote, isArchiveMarker, visibleNotes } from '../src/notes.ts'

const row = (body: string) => '- 2026-12-19T01:30:01.000Z · M01 · ' + body + '\n\n'
const header = '# 公共知识与经验\n\n## 事实与成果\n\n手写的说明\n\n'
const feedback = '## 反馈与偏好\n\n' + row('长期偏好')
const self = '# M01 · 个人记忆\n\n## 工作笔记\n\n'
const idOf = (input: string) => input.match(/\[(N[a-f0-9]{16})\]/)![1]

test('稳定编号仅标记自动记录，归档保留原文，接手时过滤旧结论及归档原因', () => {
  const prior = header + row('早期判断')
  const id = idOf(visibleNotes(prior + feedback, 'knowledge'))
  const more = prior + row('仍然适用')
  const view = visibleNotes(more + feedback, 'knowledge')
  assert.equal(idOf(view), id)
  assert.ok(view.startsWith(header) && view.endsWith(feedback))
  const marker = archiveNote(more + feedback, 'knowledge', id, '适用条件已改变')
  assert.ok(isArchiveMarker(marker))
  const current = more + row(marker) + feedback
  assert.match(current, /早期判断[\s\S]*适用条件已改变/)
  const visible = visibleNotes(current, 'knowledge')
  assert.doesNotMatch(visible, /早期判断|适用条件已改变|归档/)
  assert.equal(visible, visibleNotes(header + row('仍然适用') + feedback, 'knowledge'))
  assert.throws(() => archiveNote(current, 'knowledge', id, '重复'), /已归档/)
})

test('个人笔记与共享笔记的编号独立，拒绝未知和重复行，保留换行格式', () => {
  const text = self + row('私人观察')
  const id = idOf(visibleNotes(text, 'self'))
  const crlf = text.replaceAll('\n', '\r\n')
  assert.equal(idOf(visibleNotes(crlf, 'self')), id)
  const marker = archiveNote(crlf, 'self', id, '已验证')
  assert.equal(visibleNotes((text + row(marker)).replaceAll('\n', '\r\n'), 'self'), self.replaceAll('\n', '\r\n'))
  assert.throws(() => archiveNote(header + row('私人观察'), 'knowledge', id, '越界'))
  assert.throws(() => archiveNote(text, 'self', id + '0', '未知'))
  assert.throws(() => archiveNote(text + row('私人观察'), 'self', id, '重复'), /不唯一/)
  assert.match(visibleNotes(self + row(marker) + row('私人观察'), 'self'), /私人观察/)
  assert.match(visibleNotes(text.replace('私人观察', '修正后的观察') + row(marker), 'self'), /修正后的观察/)
})

test('普通新增正文不能伪造成归档标记，拒绝跨行、文档标签和空白原因', () => {
  const text = self + row('旧经验')
  const id = idOf(visibleNotes(text, 'self'))
  assert.ok(isArchiveMarker('  \t[归档\n ' + id + '] 修改'))
  assert.equal(isArchiveMarker('讨论 [归档 ' + id + '] 修改'), false)
  for (const reason of [' ', '## 新分区', '</content>', 'a\0b', 'a\n另一条', 'b\u2028标记', '[归档 ' + id + '] 再次']) {
    assert.throws(() => archiveNote(text, 'self', id, reason), /归档原因/)
  }
})
