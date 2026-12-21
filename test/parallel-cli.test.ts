import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Board } from '../src/board.ts'

test('常驻看门狗空闲后可接单，两岗同时执行时伙伴仍能回复，先交付的岗位先验收', { timeout: 50_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-live-'))
  const project = join(root, 'team')
  const stub = join(root, 'offline.mjs')
  let stop: (() => Promise<void>) | undefined
  t.after(async () => {
    try { await stop?.() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  const env = {
    WALLE_CHAT_URL: 'http://127.0.0.1:12345/v1/chat/completions',
    WALLE_CHAT_MODEL: 'offline', WALLE_CHAT_DAILY_LIMIT: '30', WALLE_MAX_WORKERS: '2',
  }
  // 只替换 HTTP。每个执行岗都要等测试进程发出自己的放行信号。
  writeFileSync(stub, `
    import { existsSync, writeFileSync } from 'node:fs'
    import { Socket } from 'node:net'
    import { setTimeout as sleep } from 'node:timers/promises'
    Socket.prototype.connect = () => { throw Error('禁止联网') }
    globalThis.fetch = async (_, init) => {
      const { messages, tools } = JSON.parse(init.body)
      const { role, cards, seats, resources } = JSON.parse(messages[1].content)
      const send = (...calls) => {
        const tool_calls = calls.map(([name, args], i) => {
          if (!tools.some(t => t.function.name === name)) throw Error('岗位未注册该工具')
          return { id: role + '_' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }
        })
        return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls } }] })
      }
      const results = messages.filter(m => m.role === 'tool')
      if (results.length) {
        const sent = messages.find(m => m.role === 'assistant').tool_calls
        if (sent.length !== results.length || results.some((m, i) =>
          m.tool_call_id !== sent[i].id || !JSON.parse(m.content).ok)) throw Error('工具回执未配对或执行失败')
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: role + ' 已处理本轮事项' } }] })
      }
      const feedback = cards.find(c => c.role === 'partner' && c.stage === 'ready')
      if (role === 'partner' && feedback?.notes[0].text === '复核两份样本') {
        return send(
          ['reply', { card: feedback.id, text: '已接收' }],
          ['propose_goal', { title: '复核两份样本', criteria: '分别验收', reason: '人提出要求' }])
      }
      if (role === 'partner' && feedback?.notes[0].text === '现在进度如何？') {
        if (!seats.alpha.session || !seats.beta.session) throw Error('两岗未同时执行')
        return send(['reply', { card: feedback.id, text: '两岗均在处理' }])
      }
      if (role === 'commander') {
        const request = cards.find(c => c.stage === 'suggested')
        if (request) return send(
          ['set_parallelism', { count: Math.min(2, resources.parallelism.max) }],
          ['create_role', { role: 'alpha', duty: '复核样本一' }],
          ['create_role', { role: 'beta', duty: '复核样本二' }],
          ['accept_goal', { card: request.id, reason: '分开核验' }],
          ['assign_task', { card: request.id, role: 'alpha' }],
          ['create_task', { title: '复核样本二', criteria: '返回样本二依据', role: 'beta' }])
        return send(...cards.filter(c => c.stage === 'review').map(c => ['approve', { card: c.id, reason: '已核验' }]))
      }
      if (role === 'alpha' || role === 'beta') {
        writeFileSync(role + '.started', '', { flag: 'wx' })
        while (!existsSync(role + '.release')) await sleep(20, undefined, { signal: init.signal })
        return send(['submit', { card: cards.find(c => c.role === role).id, text: role + ' 复核完成' }])
      }
      throw Error('意外唤醒')
    }
  `)
  const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', timeout: 10_000 })
  run(join(import.meta.dirname, '../walle.ts'), 'new', project)
  symlinkSync(join(import.meta.dirname, '../node_modules'), join(project, 'node_modules'), 'junction')
  const cli = (...args: string[]) => run(join(project, 'walle.ts'), ...args)
  const board = (): Board => JSON.parse(cli('board'))
  // 确保启动时没有任何工作，从真正空闲的看门狗发起首次唤醒。
  const sid = JSON.parse(cli('join', 'commander', 'local', 'offline')).session.id
  cli('as', sid, 'boot', 'off')
  cli('leave', sid)
  const watchdog = spawn(process.execPath, ['--import', stub, join(project, 'watchdog.ts'), '--work'], { cwd: root, env })
  let trace = ''
  watchdog.stdout.on('data', data => { trace += data })
  watchdog.stderr.on('data', data => { trace += data })
  const closed = new Promise<number | null>(resolve => watchdog.once('close', resolve))
  stop = async () => {
    if (watchdog.exitCode === null && watchdog.signalCode === null) watchdog.kill('SIGKILL')
    await closed
  }
  const waitFor = async (stage: string, ready: () => boolean, timeout = 8_000) => {
    const end = Date.now() + timeout
    while (Date.now() < end && watchdog.exitCode === null && !watchdog.signalCode) {
      if (ready()) return
      await sleep(50)
    }
    assert.fail(stage + ' 未完成，进程日志 ' + trace + '，待办 ' + JSON.stringify(board().inbox))
  }
  await waitFor('启动并进入空闲', () => trace.includes('"requests":0'))
  cli('feedback', '复核两份样本')
  await waitFor('空闲时的伙伴回复', () => cli('reports').includes('已接收'), 5_000)
  await waitFor('两岗并行', () => ['alpha', 'beta'].every(role => existsSync(join(root, role + '.started'))))
  const snapshot = cli('agents')
  const { agents, parallelism } = JSON.parse(snapshot)
  assert.deepEqual(parallelism.active.sort(), ['alpha', 'beta'])
  assert.deepEqual(agents.map((a: { phase: string }) => a.phase), ['idle', 'idle', 'running', 'running'])
  assert.doesNotMatch(snapshot, /"sid"|"session"|复核样本/)
  const answer = JSON.parse(cli('feedback', '现在进度如何？', '--wait'))
  assert.deepEqual([answer.status, answer.reply], ['answered', '两岗均在处理'])
  assert.equal(board().cards.find(c => c.id === answer.id)?.notes[0].text, '现在进度如何？')
  writeFileSync(join(root, 'alpha.release'), '')
  await waitFor('单岗独立验收', () => board().cards.some(c => c.role === 'alpha' && c.stage === 'done'))
  assert.ok(board().seats.beta.session)
  writeFileSync(join(root, 'beta.release'), '')
  await waitFor('全部完成', () => {
    const b = board()
    return b.cards.every(c => c.stage === 'done') && !b.inbox.length && Object.values(b.seats).every(s => !s.session)
  })
  watchdog.kill('SIGTERM')
  const timeout = setTimeout(() => watchdog.kill('SIGKILL'), 5_000)
  try { assert.equal(await closed, 0, trace) } finally { clearTimeout(timeout) }
  const final = board()
  assert.deepEqual(final.inbox, [])
  assert.ok(Object.values(final.seats).every(seat => !seat.session))
  assert.equal(final.cards.length, 4)
  assert.equal(final.parallel, 2)
  for (const role of ['alpha', 'beta']) {
    const calls = final.resources!.ledger.filter(row => row.resource === 'llm' && row.role === role)
    assert.deepEqual(calls.map(c => c.piStep), [1, 2])
    assert.equal(calls[0].piRun, calls[1].piRun)
    assert.equal(final.cards.find(c => c.role === role)?.notes.filter(n => n.action === 'submit').length, 1)
  }
})
