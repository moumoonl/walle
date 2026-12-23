import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkNote, pageUrl } from './walle.ts'

const blank = readFileSync(new URL('./notion.md', import.meta.url), 'utf8')
const note = (...items: string[]) => blank.replace('## 交接历史', [...items, '## 交接历史'].join('\n\n'))
const id = '0123456789abcdef0123456789abcdef'
const page = 'https://app.notion.com/p/' + id
const different = 'https://app.notion.com/p/' + '1'.repeat(32)
const example = [
  'R1｜提议｜复核记录存在重复｜调整交接方式',
  'R1｜试行｜本次反馈｜下次交接比较返工次数，无效即恢复',
  'R1｜采纳｜复核确认返工减少｜同类工作共用一份交接',
  'R1｜废止｜后续复核发现适用条件消失｜恢复原做法',
]

test('两个初始席位独立，保留旧笔记可读性，不替组织制定业务制度', () => {
  assert.match(blank, /M01 · 伙伴/)
  assert.match(blank, /M02 · 指挥官/)
  assert.deepEqual(checkNote(blank), { active: [], trial: [], proposed: [] })
  const legacy = blank.replace(/## 长期身份与任职[\s\S]*?## 事实与成果/, '## 共享看板\n\n## 事实与成果')
  assert.deepEqual(checkNote(legacy), checkNote(blank))
})

test('提议、试行、采纳和废止分别呈现，撤回不会留下生效记录', () => {
  assert.deepEqual(checkNote(note(example[0])).proposed, ['R1 调整交接方式'])
  const trial = checkNote(note(...example.slice(0, 2)))
  assert.equal(trial.trial.length, 1)
  assert.equal(trial.active.length, 0)
  const active = checkNote(note(...example.slice(0, 3), 'R2｜提议｜新反馈｜试验另一种安排'))
  assert.deepEqual(active.active, ['R1 同类工作共用一份交接'])
  assert.equal(active.proposed.length, 1)
  assert.deepEqual(checkNote(note(...example)), checkNote(blank))
  assert.deepEqual(checkNote(note(...example.slice(0, 2), 'R1｜撤回｜缺少依据｜恢复原做法')), checkNote(blank))
})

test('拒绝跳过试行、无依据采纳、撤回后重新使用同一编号', () => {
  assert.throws(() => checkNote(note(example[0], example[2])), /不能/)
  assert.throws(() => checkNote(note(...example.slice(0, 2), 'R1｜采纳｜ ｜新做法')), /依据/)
  assert.throws(() => checkNote(note(example[0], 'R1｜撤回｜原因｜暂停', example[0])), /不能/)
})

test('交接不完整或分区重复时报告具体缺口', () => {
  assert.throws(() => checkNote(blank.replace('## 运行交接', '')), /运行交接/)
  assert.throws(() => checkNote(blank.replace('## 长期身份与任职', '')), /长期身份与任职/)
  assert.throws(() => checkNote(blank.replace(/^\*\*下一步.*$/m, '')), /下一步/)
  assert.throws(() => checkNote(blank + '\n## 制度演变'), /重复分区/)
})

test('识别 Notion 正文，隔离其他页面与非制度区的材料', () => {
  const tagged = blank.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
  const text = `<page url="${page}"><content>\n${tagged}\n${example[2]}\n</content></page>`
  assert.deepEqual(checkNote(text, page), checkNote(blank))
  assert.throws(() => checkNote(text, different), /不一致/)
})

test('绑定时只保留 Notion 页面标识', () => {
  assert.equal(pageUrl('https://www.notion.so/Workspace/Blank-' + id + '?pvs=4#top'), page)
  assert.throws(() => pageUrl('https://notion.so.example.org/' + id))
  assert.throws(() => pageUrl('https://www.notion.so/not-a-page'))
})

test('新建、绑定和交接都在对应目录内，复制时排除绑定和用户材料', t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const run = (base: string, ...args: string[]) =>
    spawnSync(process.execPath, [join(base, 'walle.ts'), ...args], { cwd: root, encoding: 'utf8' })
  const a = join(root, 'first')
  const b = join(root, 'second')
  assert.equal(run(import.meta.dirname, 'new', a).status, 0)
  assert.equal(run(a, 'bind', page).status, 0)
  assert.equal(run(a, 'bind', page).status, 0)
  assert.match(run(a).stdout, /# 伙伴 · 人类沟通入口/)
  assert.match(run(a, 'brief', 'commander').stdout, /# 指挥官 · 工作管理/)
  const sid = JSON.parse(run(a, 'join', 'partner', 'local', 'offline').stdout).session.id
  assert.equal(run(a, 'as', sid, 'suggest', '内部想法', '观察', '意见').status, 0)
  assert.match(run(a, 'bind', different).stderr, /已有不同/)
  assert.ok(run(a).stdout.includes(page))
  writeFileSync(join(a, 'private.txt'), 'keep private')
  const handoff = join(a, 'memory', 'organization', 'consensus.md')
  writeFileSync(handoff, readFileSync(handoff, 'utf8').replace('待负责人指定', '仅首个任务可见'))
  assert.match(run(a, 'brief', 'commander').stdout, /仅首个任务可见/)
  mkdirSync(join(a, 'resources', 'local-only'))
  writeFileSync(join(a, 'resources', 'local-only', 'resource.json'), JSON.stringify({
    name: '本地工具', command: process.execPath, args: ['--version'], dailyLimit: 1,
  }))
  writeFileSync(join(a, 'resources', 'local-only', 'RESOURCE.md'), '读取版本号。')
  assert.match(run(a, 'resources').stdout, /local-only/)
  assert.equal(run(a, 'new', b).status, 0)
  assert.deepEqual(readdirSync(join(b, 'resources')), ['README.md'])
  assert.ok(!existsSync(join(b, 'node_modules')))
  assert.ok(existsSync(join(b, 'package-lock.json')))
  assert.equal(readFileSync(join(b, 'LICENSE'), 'utf8'), readFileSync(new URL('./LICENSE', import.meta.url), 'utf8'))
  for (const file of ['test','examples','docs','demo-agent.ts','walle.test.ts','.walle-id']) assert.ok(!existsSync(join(b,file)),file)
  assert.ok(existsSync(join(b,'survival','foundation.mjs')))
  assert.ok(!readdirSync(b).includes('private.txt'))
  assert.ok(!existsSync(join(b, '.git')))
  assert.ok(!existsSync(join(b, '.notion-page')))
  assert.ok(!existsSync(join(b, '.walle')))
  assert.match(run(b).stdout, /尚未绑定/)
  assert.doesNotMatch(run(b).stdout, /仅首个任务可见/)
  assert.deepEqual(readdirSync(join(b, 'memory')).sort(), ['README.md', 'members', 'organization'])
  assert.deepEqual(readdirSync(join(b, 'memory', 'organization')).sort(),
    ['consensus.md', 'environment.md', 'experiments.md', 'history.md', 'knowledge.md'])
  assert.deepEqual(readdirSync(join(b, 'memory', 'members')).sort(), ['M01', 'M02'])
  assert.equal(run(b, 'check', 'local').status, 0)
  const history = join(b, 'memory', 'organization', 'history.md')
  const original = readFileSync(history, 'utf8')
  writeFileSync(history, original.replace('## 交接历史', 'R1｜采纳｜缺试行｜不应生效\n\n## 交接历史'))
  assert.match(run(b, 'check', 'local').stderr, /不能从初始转为采纳/)
  assert.match(run(b, 'brief', 'partner').stderr, /不能从初始转为采纳/)
  writeFileSync(history, original)
  assert.equal(run(b, 'bind', different).status, 0)
  assert.deepEqual(JSON.parse(run(b, 'board').stdout).cards, [])
  assert.ok(run(b).stdout.includes(different))
  assert.match(run(a, 'new', b).stderr, /已存在/)
  assert.ok(run(a).stdout.includes(page))
})

test('不绑定 Notion，从席位建议到验收再到启动提醒，全程离线', t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-journey-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'team')
  function invoke(file: string, ...args: string[]) {
    const p = spawnSync(process.execPath, [file, ...args], { cwd: root, encoding: 'utf8', env: {}, timeout: 10_000 })
    assert.equal(p.status, 0, p.stderr)
    return p.stdout
  }
  invoke(join(import.meta.dirname, 'walle.ts'), 'new', dir)
  assert.ok(!existsSync(join(dir, '.notion-page')))
  const run = (...args: string[]) => JSON.parse(invoke(join(dir, 'walle.ts'), ...args))
  const p = run('join', 'partner', 'local', 'offline').session.id
  const c = run('join', 'commander', 'local', 'offline').session.id
  run('as', c, 'create', 'observer', '复核交接')
  const observer = run('join', 'observer', 'local', 'offline').session.id
  const proposal = run('as', p, 'suggest', '比较两种记录方式', '核对交接遗漏', '可能重复')
  const notice = run('as', c, 'inbox')[0]
  assert.equal(notice.cause, 'proposal')
  run('as', c, 'ack', String(notice.id), String(notice.count))
  const cardId = String(proposal.id)
  run('as', c, 'for', 'observer', 'alarm', 'when', cardId, 'done', '核对复核结论')
  run('as', c, 'accept', cardId, '1', '同意比较')
  run('as', c, 'claim', cardId, '2')
  run('as', c, 'submit', cardId, '3', '两次记录没有明显差异')
  run('as', c, 'approve', cardId, '4', '不调整')
  const check = () => JSON.parse(invoke(join(dir, 'watchdog.ts'), '--once'))
  assert.deepEqual(check(), { paused: false, pending: 2, requests: 0, saved: 0, failed: 0, limited: false })
  assert.equal(check().pending, 2)
  assert.equal(run('as', observer, 'inbox')[0].reason, '核对复核结论')
  assert.equal(run('as', c, 'inbox')[0].cause, '项目启动')
  assert.deepEqual(run('as', p, 'inbox'), [])
  run('wake', 'partner')
  const prompt = run('as', p, 'inbox')
  assert.equal(prompt.length, 1)
  run('as', p, 'ack', String(prompt[0].id), String(prompt[0].count))
  assert.deepEqual(run('as', p, 'inbox'), [])
  assert.equal(run('board').cards[0].stage, 'done')
})
