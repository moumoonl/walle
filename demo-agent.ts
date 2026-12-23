import { demoOutput } from './src/terminal.ts'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { change, type Board } from './src/board.ts'
import { learningView, readJournals } from './src/learning.ts'
import { createRegistry, offlineRegistry } from './src/resources/registry.ts'
import { transact } from './src/store.ts'
import { workSweep } from './src/work.ts'

const request = '三批样本分别为 12、7、5 份，请用外部程序合计并独立复核。'

// 每次新建一个名字和输入格式都不同的本地程序。学习格式的唯一依据是资源说明。
function installExample(temp: string, root: string) {
  const id = 'helper-' + randomUUID()
  const prefix = 'SUM-' + randomUUID()
  const program = join(temp, 'sum.mjs')
  const folder = join(root, 'resources', id)
  mkdirSync(folder, { recursive: true })
  writeFileSync(program, `
    import { strict as assert } from 'node:assert'
    import { existsSync, readFileSync } from 'node:fs'
    const task = readFileSync(0, 'utf8')
    assert.equal(task, ${JSON.stringify(prefix + ' 12,7,5')})
    assert.equal(process.env.WALLE_CHAT_KEY, undefined)
    assert.equal(existsSync('.walle'), false)
    assert.equal(existsSync('memory'), false)
    const values = task.split(' ')[1].split(',').map(Number)
    process.stdout.write(String(values.reduce((sum, n) => sum + n, 0)))
  `)
  writeFileSync(join(folder, 'resource.json'), JSON.stringify({
    name: '离线求和程序', command: process.execPath, args: [program], dailyLimit: 1,
  }))
  writeFileSync(join(folder, 'RESOURCE.md'), '合计一组整数。输入前缀 ' + prefix + '，随后一个空格和用英文逗号分隔的整数。输出合计值。')
  return id
}

type Tool = { id: string, capabilities: string[], status: string, guide?: string }
type Input = { role: string, runtime: string, cards: Board['cards'], resources: { tools: Tool[] } }
const send = (summary: string, actions: unknown[]) => JSON.stringify({ summary, actions, memory: {}, next: [] })

// 仅用脚本模拟模型判断。Pi、工作看板、进程、回执与经验写入均走实际路径。
async function decide(_system: string, input: string) {
  const { role, runtime, cards, resources }: Input = JSON.parse(input)
  assert.equal(runtime, 'pi')
  const feedback = cards.find(c => c.notes[0]?.by === 'human')
  if (role === 'partner' && feedback?.stage === 'ready') {
    return send('伙伴接单并转达委托。', [
      ['reply', feedback.id, '已收到，核对后汇报。'],
      ['suggest', feedback.notes[0].text, '提供外部合计与复核依据', '仅向程序发送必需的数字'],
    ])
  }
  const card = cards.find(c => c.kind === 'suggestion')
  assert.ok(card)
  const tool = resources.tools.find(t => t.status === 'ready' && t.capabilities.includes('run') && t.guide?.includes('合计'))
  if (role === 'commander' && card.stage === 'suggested') {
    assert.ok(tool)
    return send('根据资源说明选用求和程序，授权执行岗调用一次。', [
      ['create', 'worker', '读取资源说明，整理输入并核对结果'],
      ['grant', 'worker', tool.id, 'run', 1],
      ['accept', card.id, '试用一组样本'],
      ['assign', card.id, 'worker'],
      ['experiment', 'X1', '该程序能正确合计本批整数', '只试一次，对照独立求和结果'],
    ])
  }
  const values = card.title.match(/\d+/g)!.map(Number)
  const receipt = card.receipts?.[0]
  if (role === 'worker' && !receipt) {
    assert.ok(tool)
    const prefix = tool.guide?.match(/输入前缀 ([^，]+)/)?.[1]
    assert.ok(prefix)
    return send('按当次说明构造输入，仅委托计算。', [
      ['use', card.id, tool.id, 'run', prefix + ' ' + values.join(',')],
    ])
  }
  assert.ok(receipt?.status === 'ok' && receipt.output)
  const total = values.reduce((sum, n) => sum + n, 0)
  assert.equal(receipt.output, String(total))
  const formula = values.join(' + ') + ' = ' + receipt.output
  if (role === 'worker') return send('读取程序回执，交付 ' + formula, [['submit', card.id, formula]])
  assert.ok(card.notes.some(n => n.action === 'submit' && n.text === formula))
  if (role === 'commander' && card.stage === 'review') {
    return send('独立复核通过，留存有依据的经验并通知伙伴。', [
      ['approve', card.id, '算式与程序回执相符'],
      ['evidence', 'X1', card.id, 'receipt', receipt.id],
      ['conclude', 'X1', '支持', '该批次实测为 ' + total + ' 份，与独立求和相符'],
      ['lesson', 'K1', 'X1', '本次整数求和样本', '按当前说明提交整数列表并复核，结果与手算一致。'],
      ['tell', 'partner', '已核对，按验收结果汇报'],
    ])
  }
  assert.ok(role === 'partner' && card.stage === 'done')
  return send('伙伴完成汇报。', [['report', '三批样本合计 ' + total + ' 份。复核算式为 ' + formula + '。']])
}

export async function runAgentDemo() {
  const temp = mkdtempSync(join(tmpdir(), 'walle-agent-'))
  const root = join(temp, 'team')
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, 'walle.ts'), 'new', root], { cwd: temp, env: {} })
    const id = installExample(temp, root)
    const resources = createRegistry({ root, model: offlineRegistry(decide).model, env: { WALLE_CHAT_KEY: 'demo-only' } })
    const page = 'local:memory'
    transact(root, page, b => change(b, ['feedback', request], Date.now()))
    const run = () => workSweep({ root, page, start: false, resources })
    const first = await run()
    assert.equal(first.failed + first.stale + first.pending, 0, JSON.stringify(first))
    const idle = await run()
    const board = transact(root, page, b => b)
    const calls = board.resources!.ledger.filter(r => r.resource === 'llm')
    const card = board.cards.find(c => c.role === 'worker')
    const receipt = card?.receipts?.[0]
    const learning = learningView(readJournals(root))
    assert.ok(calls.length && calls.every(row => row.runtime === 'pi'))
    assert.ok(card?.stage === 'done' && receipt?.status === 'ok' && receipt.resource === id)
    assert.ok(learning.lessons[0]?.sources.includes(receipt.id))
    assert.ok(board.activity?.at(-1)?.report)
    assert.deepEqual([idle.requests, idle.pending], [0, 0])
    return { board, calls, id, card, receipt, learning, first, idle }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const output = demoOutput('Pi 岗位协作演示')
  const { board, calls, receipt, idle } = await runAgentDemo()
  output.log('Walle · Pi 内核 · 脚本模型 · 真实离线外部程序')
  output.log('人的委托 · ' + request)
  for (const [i, row] of board.activity!.entries()) output.log(`${i + 1}. ${row.role} · ${row.summary}`)
  output.log('程序回执 · ' + receipt.id + ' · 输出 ' + receipt.output)
  output.log('伙伴汇报 · ' + board.activity!.at(-1)!.report)
  output.log(`Pi 模型请求 ${calls.length} 次，再次巡检请求 ${idle.requests} 次，待处理提醒 ${idle.pending} 条。`)
  output.flush()
}
