import { demoOutput } from './src/terminal.ts'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Board } from './src/board.ts'
import { transact } from './src/store.ts'
import { workSweep } from './src/work.ts'

const samples = ['abc', 'abcd']

// 只模拟岗位决策。资源调用、限额、回执和唤醒全部交给工作循环处理。
async function decide(_system: string, input: string) {
  const { role, cards }: { role: string, cards: Board['cards'] } = JSON.parse(input)
  const send = (summary: string, actions: unknown[], next: unknown[] = []) =>
    JSON.stringify({ summary, actions, memory: {}, next })
  if (role === 'commander' && !cards.length) {
    return send('新设测量岗，每天可测量一次。派工后等待交付。', [
      ['create', 'worker', '文字样本测量'],
      ['grant', 'worker', 'simulator', 'measure', 1],
      ['task', '依次测量 ' + samples.join('、'), '如实说明每次测量结果或拒绝原因', 'worker'],
    ], [['report', 'worker', '等待测量'], ['boot', 'off']])
  }
  const card = cards.find(c => c.role === 'worker')
  if (!card) throw Error('未收到测量任务。')
  const receipts = card.receipts ?? []
  if (role === 'worker' && receipts.length < samples.length) {
    const sample = samples[receipts.length]
    return send('申请测量 ' + sample, [['use', card.id, 'simulator', 'measure', sample]])
  }
  const result = receipts.map((r, i) => samples[i] + (r.status === 'ok' ? ' 测量值为 ' + r.output
    : r.status === 'denied' ? ' 被拒绝，原因是 ' + r.code : ' 调用失败，原因是 ' + r.code)).join('。')
  if (role === 'worker') return send('已提交测量回执和受限情况。', [['submit', card.id, result]])
  const [first, second] = receipts
  if (role === 'commander' && card.stage === 'review' && receipts.length === samples.length &&
      first.status === 'ok' && first.output === String(samples[0].length) &&
      second.status === 'denied' && second.code === 'role_limit' &&
      card.notes.some(n => n.action === 'submit' && n.text === result)) {
    return send('交付与实际回执相符，已验收。', [['approve', card.id, '首份测量值正确，第二份因达到岗位日限额未执行。']])
  }
  return send('交付与回执未核对通过，保留待验收。', [])
}

export async function runDemo() {
  const temp = mkdtempSync(join(tmpdir(), 'walle-resources-'))
  const root = join(temp, 'team')
  try {
    execFileSync(process.execPath, [join(import.meta.dirname, 'walle.ts'), 'new', root], { cwd: temp, env: {} })
    const options = { root, page: 'local:memory', start: true, dailyLimit: 8, work: decide,
      now: () => Date.parse('2026-12-19T09:00:00+08:00') }
    const first = await workSweep(options)
    if (first.failed || first.stale) throw Error('工作未能提交。' + JSON.stringify(first))
    const idle = await workSweep({ ...options, start: false })
    const board = transact(root, options.page, b => b)
    const card = board.cards.find(c => c.role === 'worker')
    if (!card) throw Error('没有生成测量任务。')
    const ledger = (board.resources?.ledger ?? []).filter(e => e.resource === 'simulator' && e.card === card.id)
    return { first, idle, card, ledger, activity: board.activity ?? [], alarms: board.alarms,
      active: Object.values(board.seats).filter(s => s.session).length }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const output = demoOutput('资源调度演示')
  const { first, idle, card, ledger, activity, active } = await runDemo()
  output.log(`Walle 离线演示 · 任务 #${card.id} · ${card.title}\n`)
  for (const [i, a] of activity.entries()) output.log(`${i + 1}. ${a.role} · ${a.summary}`)
  output.log('\n资源回执与用量')
  for (const [i, r] of (card.receipts ?? []).entries()) {
    const entry = ledger.find(row => row.id === r.id)
    if (!entry || entry.status !== r.status || entry.code !== r.code) throw Error('回执与账本不一致。' + r.id)
    const outcome = r.status === 'ok' ? '成功，输出 ' + r.output
      : (r.status === 'denied' ? '被拒绝' : '失败') + '（' + r.code + '）'
    output.log(`  ${r.resource}.${r.capability} · ${samples[i]} · ${outcome} · 消耗 ${entry.units} 单位`)
  }
  const used = ledger.reduce((sum, row) => sum + row.units, 0)
  output.log(`共申请 ${ledger.length} 次，累计消耗 ${used} 单位。\n`)
  for (const n of card.notes) {
    if (n.action === 'submit') output.log(n.by, '交付 ·', n.text)
    if (n.action === 'approve') output.log(n.by, '验收 ·', n.text)
  }
  output.log(`任务状态 ${card.stage} · 已提交 ${first.saved} 回合 · 在岗会话 ${active}`)
  output.log(`再次巡检 · 模型请求 ${idle.requests} 次 · 待处理提醒 ${idle.pending} 条`)
  if (card.stage !== 'done' || active || idle.requests || idle.pending) process.exitCode = 1
  output.flush()
}
