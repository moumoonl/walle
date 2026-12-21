import { strict as assert } from 'node:assert'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { appendVersions, captureMemory, MemoryDeliveryError, queueMemory } from '../src/delivery.ts'
import { initMemory } from '../src/memory.ts'
import { transact } from '../src/store.ts'
import { checkNote } from '../src/context.ts'

const time = Date.parse('2026-12-18T09:30:00+08:00')
const page = 'local:memory'
const member = 'M01'

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-deliver-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  initMemory(root, readFileSync(join(import.meta.dirname, '..', 'notion.md'), 'utf8'))
  const original = captureMemory(root, member)
  const knowledge = join(root, 'memory/organization/knowledge.md')
  return { root, original, knowledge }
}

test('回合同时保存看板和四类记忆，组织按分区追加，个人笔记不出现在看板或其他成员上下文', t => {
  const { root, original } = setup(t)
  transact(root, page, b => {
    b.sequence++
    queueMemory(root, b, member, original, {
      self: '个人观察', knowledge: '资料已核实\n来源为收据', history: '后续待核对', consensus: '本周继续复核',
    }, time)
    assert.doesNotMatch(JSON.stringify(b), /个人观察/)
    assert.deepEqual(captureMemory(root, member), original)
  })
  const board = transact(root, page, b => b)
  assert.equal(board.sequence, 1)
  assert.doesNotMatch(JSON.stringify(board), /个人观察/)
  const { self, knowledge, history, consensus } = captureMemory(root, member)
  assert.match(self.text, /2026-12-18T01:30:00.000Z · M01 · 个人观察/)
  assert.doesNotMatch(JSON.stringify(captureMemory(root, 'M02')), /个人观察/)
  assert.match(knowledge.text, /资料已核实 来源为收据\n\n## 反馈与偏好/)
  assert.match(history.text, /## 交接历史[\s\S]*后续待核对/)
  assert.ok(history.text.startsWith(original.history.text))
  assert.match(consensus.text, /## 运行交接[\s\S]*本周继续复核/)
  checkNote([consensus.text, knowledge.text, history.text].join('\n'))
})

test('回合被撤销、记忆版本过期、分区或正文不合法均不写入看板和笔记', t => {
  const { root, original, knowledge } = setup(t)
  assert.throws(() => transact(root, page, b => {
    queueMemory(root, b, member, original, { self: '未提交' }, time)
    b.sequence++
    throw Error('中断')
  }), /中断/)
  for (const entries of [{ knowledge: '标题\n## 伪造分区' }, { history: '<content>伪造</content>' },
    { self: ' ' }, JSON.parse('{"constructor":"错误"}')]) {
    assert.throws(() => transact(root, page, b => {
      b.sequence++
      queueMemory(root, b, member, original, entries, time)
    }), /记忆/)
  }
  assert.deepEqual(captureMemory(root, member), original)
  appendFileSync(knowledge, '\n人工追加')
  assert.throws(() => transact(root, page, b => {
    b.sequence++
    queueMemory(root, b, member, original, { self: '基于过期信息' }, time)
  }), /版本冲突/)
  assert.equal(transact(root, page, b => b.sequence), 0)
  assert.equal(captureMemory(root, member).self.revision, original.self.revision)
  assert.match(readFileSync(knowledge, 'utf8'), /人工追加/)
})

test('看板提交后部分落盘，重开时保留外部修改并拒绝覆盖，修复后只补写未交付的文件', t => {
  const { root, original, knowledge } = setup(t)
  assert.throws(() => transact(root, page, b => {
    b.sequence++
    queueMemory(root, b, member, original, { self: '本人观察', knowledge: '可复用发现' }, time)
    appendFileSync(knowledge, '\n编辑器并发改动')
  }), MemoryDeliveryError)
  const db = new DatabaseSync(join(root, '.walle/board.sqlite'), { readOnly: true })
  try {
    const row = String(db.prepare('SELECT body FROM board').get()!.body)
    assert.equal(JSON.parse(row).sequence, 1)
    assert.doesNotMatch(row, /本人观察/)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_outbox').get()!.n, 1)
  } finally {
    db.close()
  }
  assert.throws(() => transact(root, page, () => assert.fail()), /看板已提交，knowledge.md 版本冲突/)
  assert.match(captureMemory(root, member).self.text, /本人观察/)
  assert.match(readFileSync(knowledge, 'utf8'), /编辑器并发改动/)
  writeFileSync(knowledge, original.knowledge.text)
  for (let i = 0; i < 2; i++) {
    transact(root, page, b => {
      assert.equal(b.sequence, 1)
      const current = captureMemory(root, member)
      assert.equal(current.self.text.match(/本人观察/g)?.length, 1)
      assert.equal(current.knowledge.text.match(/可复用发现/g)?.length, 1)
    })
  }
})

test('原生单条记忆允许并发追加运行交接，人工改写依然触发版本冲突', t => {
  const { root, original } = setup(t)
  const second = captureMemory(root, 'M02')
  const versions = transact(root, page, b => appendVersions(b, second))
  transact(root, page, b => queueMemory(root, b, member, original, {consensus:'伙伴接单'}, time))
  transact(root, page, b => queueMemory(root, b, 'M02', second, {consensus:'已分配任务'}, time + 10, {}, versions, true))
  const text = captureMemory(root, member).consensus.text
  assert.match(text, /M01 · 伙伴接单[\s\S]*M02 · 已分配任务/)
  appendFileSync(join(root, 'memory/organization/consensus.md'), '\n人工更正\n')
  assert.throws(() => transact(root, page, b =>
    queueMemory(root, b, 'M02', second, {consensus:'已验收'}, time + 20, {}, versions, true)), /版本冲突/)
  assert.doesNotMatch(captureMemory(root, member).consensus.text, /已验收/)
})
