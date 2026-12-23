import { demoOutput } from './src/terminal.ts'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { change, type Board } from './src/board.ts'
import type { catalog } from './src/resources/gateway.ts'
import { createRegistry, offlineRegistry } from './src/resources/registry.ts'
import type { ProgramAdapter } from './src/resources/types.ts'
import { transact } from './src/store.ts'
import { workSweep } from './src/work.ts'

const request = '请核对「青山」和「雨后彩虹」的字数，验收后一起汇报。'
const question = '现在有几个岗位正在核对？'
const send = (summary: string, actions: unknown[]) => JSON.stringify({ summary, actions, memory: {}, next: [] })
type Input = { role: string, cards: Board['cards'], resources: ReturnType<typeof catalog> }

// 脚本只模拟岗位决策，所有派工、授权、唤醒和交付都由看板和 Pi 工作循环执行。
async function decide(_system: string, payload: string) {
  const { role, cards, resources }: Input = JSON.parse(payload)
  const tasks = cards.filter(c => c.kind === 'suggestion')
  if (role === 'partner') {
    const human = cards.find(c => c.notes[0].by === 'human' && c.stage === 'ready')
    if (human?.notes[0].text === request) {
      const samples = Array.from(request.matchAll(/「([^」]+)」/g), m => m[1])
      return send('收到两项核对请求。', [
        ['reply', human.id, '收到，验收后汇报。'],
        ...samples.map(text => ['suggest', text, '用工具核对字数', '人要求逐项核对']),
      ])
    }
    if (human?.notes[0].text === question) {
      const pending = tasks.filter(c => c.pendingResource).map(c => c.role)
      const report = `有 ${pending.length} 个岗位正在核对，${pending.join('、')} 都在等待工具回执。`
      return send(report, [['reply', human.id, report]])
    }
    assert.ok(tasks.length && tasks.every(c => c.stage === 'done'))
    const total = tasks.reduce((sum, c) => sum + Number(c.receipts![0].output), 0)
    const report = `两项均已验收，合计 ${total} 字。`
    return send(report, [['report', report]])
  }
  if (role === 'commander') {
    const pending = tasks.filter(c => c.stage === 'suggested')
    if (pending.length) {
      const tool = resources.tools.find(t => t.id === 'counter' && t.status === 'ready')!
      const slots = Math.min(pending.length, tool.remaining, resources.parallelism.max)
      return send(`按任务数和剩余额度安排 ${slots} 个岗位并行核对。`, [
        ['parallel', slots],
        ...pending.flatMap((c, index) => {
          const id = 'worker-' + (index + 1)
          return [['create', id, '逐项核对并交付字数'], ['grant', id, tool.id, 'run', 1],
            ['accept', c.id, '可独立核对'], ['assign', c.id, id]]
        }),
      ])
    }
    const approvals = tasks.filter(c => c.stage === 'review').map(c => {
      const expected = String([...c.title].length)
      assert.equal(c.receipts?.[0]?.output, expected)
      assert.equal(c.notes.find(n => n.action === 'submit')?.text, expected)
      return ['approve', c.id, c.title + '经复核为 ' + expected + ' 字']
    })
    if (tasks.every(c => c.stage === 'review' || c.stage === 'done')) {
      approvals.push(['tell', 'partner', '两项均通过复核，请汇报。'])
    }
    return send('复核已提交的结果。', approvals)
  }
  const card = tasks.find(c => c.role === role)!
  const result = card.receipts?.[0]
  if (!result) return send('核对「' + card.title + '」。', [['use', card.id, 'counter', 'run', card.title]])
  assert.equal(result.status, 'ok')
  return send(card.title + '共 ' + result.output + ' 字。', [['submit', card.id, result.output]])
}

export async function runParallelDemo() {
  const temp = mkdtempSync(join(tmpdir(), 'walle-parallel-'))
  const root = join(temp, 'team')
  const page = 'local:memory'
  const read = () => transact(root, page, b => b)
  const ask = (text: string) => transact(root, page, b => change(b, ['feedback', text], Date.now()))
  const gates = new Map<string, () => void>()
  const executions: string[] = []
  let released = false
  // 由演示控制回执到达顺序，避免用耗时猜测两个工具调用是否重叠。
  const adapter: ProgramAdapter = {
    external: true, guide: '传入要测量的原文，返回字数。', status: () => 'ready', estimate: () => 1,
    descriptor: { id: 'counter', name: '离线字数核对', kind: 'tool', capabilities: ['run'] },
    async execute({ text }) {
      assert.ok(!executions.includes(text), '同一项被重复执行')
      executions.push(text)
      if (!released) await new Promise<void>(release => gates.set(text, release))
      gates.delete(text)
      return { value: String([...text].length) }
    },
  }
  const resources = createRegistry({ model: offlineRegistry(decide).model, tools: [{ adapter, dailyLimit: 2 }] })
  const run = () => workSweep({ root, page, resources, start: false, dailyLimit: 30 })
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, 'walle.ts'), 'new', root], { cwd: temp, env: {} })
    ask(request)
    let finished = false
    async function until(ready: () => boolean, reason: string) {
      const deadline = Date.now() + 8000
      while (!ready()) {
        if (finished || Date.now() >= deadline) throw Error(reason)
        await sleep(10)
      }
    }
    async function interact() {
      await until(() => gates.size === 2, '两个工具请求未能同时执行')
      ask(question)
      await until(() => !!read().activity?.some(row => row.report?.includes('等待工具回执')), '伙伴未在工作期间回复')
      const during = read()
      gates.get('青山')!()
      await until(() => !!read().cards.find(c => c.title === '青山')?.notes.some(n => n.action === 'submit'),
        '第一项无法独立交付')
      return { during, partial: read() }
    }
    const [first, observed] = await Promise.allSettled([
      run().finally(() => { finished = true }),
      interact().finally(() => {
        released = true
        for (const release of gates.values()) release()
      }),
    ])
    if (first.status === 'rejected') throw first.reason
    if (observed.status === 'rejected') throw observed.reason
    let out = first.value
    for (let i = 0; i < 4 && out.pending && !out.errors.length; i++) out = await run()
    assert.deepEqual([out.pending, out.errors], [0, []])
    const idle = await run()
    const board = read()
    assert.ok(board.cards.every(c => c.stage === 'done'))
    assert.match(board.activity!.at(-1)!.report!, /合计 6 字/)
    assert.deepEqual([idle.requests, idle.pending], [0, 0])
    return { ...observed.value, board, executions, idle }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const output = demoOutput('并行协作演示')
  const { board, idle } = await runParallelDemo()
  output.log('Walle · Pi 并行工作演示 · 脚本模型与离线工具')
  output.log('人 · ' + request)
  for (const row of board.activity!) {
    if (row.role === 'partner' && row.report?.includes('等待工具回执')) output.log('人 · ' + question)
    output.log(row.role + ' · ' + row.summary)
  }
  output.log(`再次巡检请求 ${idle.requests} 次，待处理提醒 ${idle.pending} 条。`)
  output.flush()
}
