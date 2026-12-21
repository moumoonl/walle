import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Board } from '../src/board.ts'

test('CLI 离线走通人委托、伙伴转达、成员交付、指挥官通知伙伴汇报及人工回访', t => {
  const root = mkdtempSync(join(tmpdir(), 'walle-work-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const project = join(root, 'team')
  // 只替换子进程的 HTTP 传输。模型按收到的看板做决定，不接触 SQLite 或真实模型。
  const stub = join(root, 'offline.mjs')
  const calls = join(root, 'calls.log')
  writeFileSync(stub, `
    import { appendFileSync } from 'node:fs'
    import { Socket } from 'node:net'
    const log = value => appendFileSync(${JSON.stringify(calls)}, value + '\\n')
    Socket.prototype.connect = () => { log('不应建立连接'); throw Error('离线测试禁止建立连接') }
    Date.now = () => Date.parse('2026-12-18T08:00:00+08:00')
    globalThis.fetch = async (url, init) => {
      const { messages, model, tools } = JSON.parse(init.body)
      if (String(url) !== process.env.WALLE_CHAT_URL || model !== 'local-test') throw Error()
      const { role, cards, memory, activity, inbox } = JSON.parse(messages[1].content)
      log(role)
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
      const card = cards.find(c => c.kind === 'suggestion')
      if (role === 'partner' && feedback && feedback.notes[0].text === '请精简标题') {
        return send(
          ['reply', { card: feedback.id, text: '已收到标题建议' }],
          ['propose_goal', { title: '精简标题', criteria: '保留关键信息', reason: '人提出修改' }],
          ['write_memory', { section: 'self', text: '标题偏好待验证' }])
      }
      if (role === 'commander' && card?.stage === 'suggested') {
        return send(
          ['create_role', { role: 'editor', duty: '编辑标题' }],
          ['accept_goal', { card: card.id, reason: '值得试行' }],
          ['assign_task', { card: card.id, role: 'editor' }],
          ['set_boot', { role, state: 'off' }],
          ['wait_for_submission', { role: 'editor', reason: '等待编辑交付' }])
      }
      if (role === 'editor' && card?.role === role && card.stage === 'ready') {
        return send(['submit', { card: card.id, text: '本月简报' }])
      }
      if (role === 'commander' && card?.stage === 'review' &&
          inbox.some(n => n.from === 'editor' && n.submitted && n.reason === '等待编辑交付')) {
        return send(
          ['approve', { card: card.id, reason: '标题保留月份' }],
          ['message_agent', { role: 'partner', text: '编辑任务已验收' }],
          ['schedule_time', { role: 'editor', kind: 'daily', time: '10:00', reason: '查看使用反馈' }])
      }
      if (role === 'partner' && card?.stage === 'done' && JSON.stringify(memory).includes('标题偏好待验证') &&
          activity.some(row => row.messages?.some(m => m.to === 'partner' && m.text === '编辑任务已验收'))) {
        if (inbox.some(n => n.human && n.reason === '汇报进展')) return send(['publish_report', { text: '回访确认，标题已验收' }])
        if (inbox.some(n => n.from === 'commander' && n.reason === '编辑任务已验收')) {
          return send(['publish_report', { text: '标题已改为本月简报' }])
        }
      }
      throw Error('意料外的唤醒')
    }
  `)
  const run = (...args: string[]) => execFileSync(process.execPath, ['--import', stub, ...args], {
    cwd: root, encoding: 'utf8', timeout: 15_000,
    env: { WALLE_CHAT_URL: 'http://127.0.0.1:12345/v1/chat/completions', WALLE_CHAT_MODEL: 'local-test', WALLE_CHAT_DAILY_LIMIT: '30' },
  })
  run(join(import.meta.dirname, '..', 'walle.ts'), 'new', project)
  // 仅测试夹具复用锁定版本，避免每轮在临时目录联网安装。
  symlinkSync(join(import.meta.dirname, '..', 'node_modules'), join(project, 'node_modules'), 'junction')
  const cli = (...args: string[]) => run(join(project, 'walle.ts'), ...args)
  const sweep = () => JSON.parse(run(join(project, 'watchdog.ts'), '--once', '--work'))
  const read = (): Board => JSON.parse(cli('board'))
  const reports = (): Board['activity'] => JSON.parse(cli('reports'))
  cli('feedback', '请精简标题')
  assert.deepEqual(read().inbox.map(n => [n.from, n.role]), [['human', 'partner']])
  // 每个席位先调用工具，再读取结果并给出摘要。一次巡检至多预留 8 次模型调用。
  assert.equal(sweep().saved, 8)
  assert.equal(sweep().saved, 2)
  const board = read()
  assert.deepEqual(board.inbox, [])
  const trace = ['partner', 'commander', 'editor', 'commander', 'partner']
  assert.deepEqual(board.activity?.filter(row => !row.report && !row.messages).map(row => row.role), trace)
  assert.deepEqual(board.activity?.find(row => row.messages)?.messages, [{ to: 'partner', text: '编辑任务已验收' }])
  assert.equal(board.seats.commander.boot, false)
  assert.equal(board.seats.editor.duty, '编辑标题')
  assert.ok(Object.values(board.seats).every(s => !s.session))
  assert.equal(board.cards.find(c => c.role === 'editor')?.stage, 'done')
  assert.deepEqual(board.alarms.map(a => [a.role, a.trigger.kind, a.reason]), [['editor', 'daily', '查看使用反馈']])
  assert.equal(sweep().requests, 0)
  assert.deepEqual(reports()?.map(row => row.report), ['已收到标题建议', '标题已改为本月简报'])
  cli('wake', 'partner', '汇报进展')
  assert.equal(sweep().saved, 2)
  assert.deepEqual(reports()?.map(row => row.report), ['已收到标题建议', '标题已改为本月简报', '回访确认，标题已验收'])
  assert.equal(sweep().requests, 0)
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [...trace, 'partner'].flatMap(role => [role, role]))
  assert.deepEqual(read().budget?.byRole, { partner: 6, commander: 4, editor: 2 })
  assert.deepEqual(read().inbox, [])
  assert.match(readFileSync(join(project, 'memory/members/M01/memory.md'), 'utf8'), /标题偏好待验证/)
  assert.doesNotMatch(JSON.stringify(read()), /标题偏好待验证/)
})
