import { strict as assert } from 'node:assert'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { checkNote } from '../src/context.ts'
import { captureMemory, deliverMemory, MemoryDeliveryError, queueMemory } from '../src/delivery.ts'
import { blankJournal, initMemory, memoryRevision, organization, updateMemory } from '../src/memory.ts'
import { transact } from '../src/store.ts'

const now = Date.parse('2026-12-20T08:00:00+08:00')
const member = 'M02'
const page = 'local:memory'
const rules = ['R1｜提议｜反馈｜使用简表', 'R1｜试行｜样本｜限本轮', 'R1｜采纳｜结果｜小组使用简表']
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-journal-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  initMemory(root, readFileSync(new URL('../notion.md', import.meta.url), 'utf8'))
  const capture = () => captureMemory(root, member)
  const path = (name: string) => join(root, 'memory/organization', name + '.md')
  return { root, capture, original: capture(), env: path('environment'), exp: path('experiments') }
}

test('同轮记录环境、试验、复核和制度，历史两个分区互不覆盖', t => {
  const { root, capture, original } = setup(t)
  transact(root, page, b => {
    queueMemory(root, b, member, original, { history: '交接结论' }, now, {
      environment: ['- 当前观察', '- 判断变化'], experiments: ['- 样本', '- 反例'], rules,
    })
    assert.deepEqual(capture(), original)
  })
  const result = capture()
  assert.ok(result.environment.text.endsWith('- 当前观察\n- 判断变化\n'))
  assert.ok(result.experiments.text.endsWith('- 样本\n- 反例\n'))
  assert.ok(result.history.text.includes(rules.join('\n') + '\n\n## 交接历史'))
  assert.match(result.history.text, /M02 · 交接结论\n$/)
  assert.deepEqual(checkNote(organization(root)).active, ['R1 小组使用简表'])
  assert.doesNotMatch(organization(root), /当前观察|反例/)
  for (const name of ['environment', 'experiments'] as const) {
    assert.throws(() => updateMemory(root, member, name, result[name].revision, blankJournal(name), checkNote), /程序维护/)
  }
})

test('禁止自由文本写进托管日志，越级采纳、跨行和过期快照都回滚', t => {
  const { root, capture, original } = setup(t)
  for (const patches of [{ rules: [rules[2]] }, { experiments: ['- 样本\n## 伪造'] }, { environment: ['## 环境记录'] }]) {
    assert.throws(() => transact(root, page, b => {
      b.sequence++
      queueMemory(root, b, member, original, { history: '不可交付' }, now, patches)
    }), /不能从初始|记忆/)
  }
  assert.throws(() => transact(root, page, b =>
    queueMemory(root, b, member, original, JSON.parse('{"environment":"绕过补丁"}'), now)), /未知/)
  assert.deepEqual(capture(), original)
  transact(root, page, b => queueMemory(root, b, member, original, {}, now, { experiments: ['- 新证据'] }))
  assert.throws(() => transact(root, page, b =>
    queueMemory(root, b, member, original, {}, now, { rules })), /版本冲突/)
  assert.equal(capture().history.text, original.history.text)
  assert.equal(transact(root, page, b => b.sequence), 0)
})

test('同一文件只交付一次，恢复多文件提交时保留冲突并跳过已完成写入', t => {
  const { root, capture, original, exp } = setup(t)
  assert.throws(() => transact(root, page, b => {
    queueMemory(root, b, member, original, { history: '交接完成' }, now, {
      rules, environment: ['- 环境记录一'], experiments: ['- 试验完成'],
    })
    appendFileSync(exp, '\n外部改动\n')
  }), MemoryDeliveryError)
  assert.match(capture().experiments.text, /外部改动/)
  assert.throws(() => transact(root, page, () => assert.fail()), /experiments.md 版本冲突/)
  writeFileSync(exp, original.experiments.text)
  transact(root, page, () => {})
  const result = capture()
  assert.equal(result.history.text.match(/R1｜采纳/g)?.length, 1)
  assert.equal(result.history.text.match(/交接完成/g)?.length, 1)
  assert.equal(result.environment.text.match(/环境记录一/g)?.length, 1)
  assert.match(result.experiments.text, /试验完成/)
})

test('旧项目缺两份日志可只读，首次提交一起创建，单份日志丢失时拒绝重建', t => {
  const { root, capture, env, exp } = setup(t)
  rmSync(env)
  rmSync(exp)
  const old = capture()
  assert.equal(old.experiments.text, blankJournal('experiments'))
  assert.equal(existsSync(exp), false)
  transact(root, page, b => queueMemory(root, b, member, old, {}, now, { environment: ['- 首次写入'] }))
  assert.equal(readFileSync(exp, 'utf8'), blankJournal('experiments'))
  assert.match(readFileSync(env, 'utf8'), /首次写入/)
  rmSync(env)
  assert.throws(capture, /缺失/)
  assert.equal(existsSync(env), false)
})

test('兼容旧版单行 outbox 重放', t => {
  const { root, capture, original } = setup(t)
  const line = '- 旧记录'
  const next = original.self.text + '\n' + line + '\n'
  const raw = JSON.stringify([{ name: 'self', member, line, before: original.self.revision, after: memoryRevision(next) }])
  deliverMemory(root, raw)
  deliverMemory(root, raw)
  assert.equal(capture().self.text, next)
})

test('拒绝指向个人记忆的日志链接', { skip: process.platform === 'win32' }, t => {
  const { env, capture } = setup(t)
  rmSync(env)
  symlinkSync('../members/M02/memory.md', env)
  assert.throws(capture, /链接/)
})
