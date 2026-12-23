import { demoOutput } from './src/terminal.ts'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Board } from './src/board.ts'
import { transact } from './src/store.ts'
import { workSweep } from './src/work.ts'

type Entry = { id: string }
type Memory = {
  rules: string[]
  learning: { environment: Entry[], experiments: Entry[], lessons: Entry[] }
}
type Input = { role: string, cards: Board['cards'], memory: Memory }

// 样本、判断和复核时机都属于本演示的离线决策。实际输出由本地模拟器生成。
const reviewAt = '2026-12-27T09:00:00+08:00'
const method = '在小批量短文本预估中暂用 JS 字符串长度估算码点数'
const hypothesis = '短文本的 UTF-16 长度与码点数相同'
const plan = '只测一个样本，对照字符串长度与测量值，有差异就停止使用估算'
const send = (summary: string, actions: unknown[], next: unknown[] = []) =>
  JSON.stringify({ summary, actions, memory: {}, next })

function decide({ role, cards, memory }: Input) {
  if (role === 'partner') {
    assert.deepEqual(memory.rules, [])
    assert.deepEqual(memory.learning.lessons, [])
    assert.deepEqual(memory.learning.experiments, [])
    return send('复核当前记忆，原经验与制度已退出。', [
      ['report', '新样本推翻估算方法，已停止采用。两次实测及撤销理由可在组织记忆中追溯。'],
    ])
  }
  const card = cards.find(c => c.role === 'worker' && c.stage !== 'done')
  if (role === 'commander' && !card) {
    if (memory.learning.lessons.some(k => k.id === 'K1')) {
      assert.ok(memory.rules.some(r => r.startsWith('R1 ')))
      return send('按上次安排醒来，换用含表情符号的样本复核。', [
        ['experiment', 'X2', hypothesis, plan],
        ['task', 'A🌱', '测量标题中的样本并提交回执结果', 'worker'],
      ])
    }
    return send('在一份短文本上试行长度估算，先核对实测值。', [
      ['observe', 'E1', '假设', hypothesis, '当前样本只有基本拉丁字母，其他字符尚未验证'],
      ['experiment', 'X1', hypothesis, plan],
      ['rule', 'R1', '提议', 'X1', method],
      ['rule', 'R1', '试行', 'X1', method],
      ['create', 'worker', '测量给定样本的码点数'],
      ['grant', 'worker', 'simulator', 'measure', 1],
      ['task', 'ABC', '测量标题中的样本并提交回执结果', 'worker'],
    ], [['boot', 'off']])
  }
  assert.ok(card)
  const receipt = card.receipts?.[0]
  if (role === 'worker' && !receipt) {
    return send('测量 ' + card.title, [['use', card.id, 'simulator', 'measure', card.title]])
  }
  assert.ok(receipt?.status === 'ok' && receipt.output !== undefined)
  const actual = card.title + ' 的码点数为 ' + receipt.output
  if (role === 'worker') return send(actual, [['submit', card.id, actual]])
  assert.ok(card.stage === 'review' && card.notes.some(n => n.action === 'submit' && n.text === actual))
  const agrees = String(card.title.length) === receipt.output
  const id = card.title === 'ABC' ? 'X1' : 'X2'
  const result = actual + '，UTF-16 长度为 ' + card.title.length
  const actions = [
    ['approve', card.id, '交付与测量回执一致'],
    ['evidence', id, card.id, 'receipt', receipt.id],
    ['conclude', id, agrees ? '支持' : '反驳', result],
  ]
  if (id === 'X1' && agrees) {
    return send(result + '。采纳 K1 和制度 R1，一周后扩大样本复核。', [
      ...actions, ['lesson', 'K1', id, '小批量短文本预估', hypothesis],
      ['rule', 'R1', '采纳', 'K1', method],
    ], [['at', reviewAt, '扩大样本字符范围并检查估算误差']])
  }
  assert.ok(id === 'X2' && !agrees, '样本未满足演示的预期条件。')
  return send(result + '。废止 R1，撤下 K1，修正环境记录 E1。', [
    ...actions, ['rule', 'R1', '废止', id, '新样本估算有误，恢复直接测量'],
    ['forget', 'K1', '含表情符号时估算失准，见 X2'],
    ['observe', 'E1', '观察', '含表情符号的短文本可能出现长度偏差', result],
    ['tell', 'partner', '核对新结论并留一份简报'],
  ])
}

export async function runLearningDemo() {
  const temp = mkdtempSync(join(tmpdir(), 'walle-learning-'))
  const root = join(temp, 'team')
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, 'walle.ts'), 'new', root], { cwd: temp, env: {} })
    const views: Memory[] = []
    const work = async (_system: string, input: string) => {
      const state: Input = JSON.parse(input)
      views.push(state.memory)
      return decide(state)
    }
    const page = 'local:memory'
    const run = async (time: number, start = false) => {
      const result = await workSweep({ root, page, start, work, now: () => time++ })
      assert.equal(result.saved, result.requests, JSON.stringify(result))
      assert.equal(result.pending, 0)
      return result.requests
    }
    const due = Date.parse(reviewAt)
    const first = await run(Date.parse('2026-12-20T09:00:00+08:00'), true)
    const early = await run(due - 60_000)
    assert.equal(early, 0)
    const second = await run(due)
    const idle = await run(due + 60_000)
    assert.equal(idle, 0)
    const board = transact(root, page, b => b)
    const read = (name: string) => readFileSync(join(root, 'memory/organization', name + '.md'), 'utf8')
    const environment = read('environment')
    const experiments = read('experiments')
    const history = read('history')
    assert.ok(board.activity?.at(-1)?.report)
    assert.match(history, /R1｜废止/)
    for (const card of board.cards) assert.ok(experiments.includes(card.receipts![0].id))
    return { board, views, first, early, second, idle, environment, experiments, history }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const output = demoOutput('组织学习演示')
  const { board, first, second } = await runLearningDemo()
  output.log('Walle 离线学习演示 · 脚本模拟岗位决定，读取本地模拟器回执')
  for (const [index, row] of board.activity!.entries()) {
    if (index === first) output.log('\n模拟时钟推进至指挥官安排的复核时间 ' + reviewAt)
    output.log(`${index + 1}. ${row.role} · ${row.summary}`)
  }
  output.log(`\n共提交 ${first + second} 回合，复核前和结束后巡检均无额外模型调用。`)
  output.log(board.activity!.at(-1)!.report)
  output.flush()
}
