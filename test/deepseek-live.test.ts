import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createTrial, freshProject, task } from '../examples/deepseek-live/session.ts'
import type { Board } from '../src/board.ts'

test('试用窗口使用原生工具与真实回执协议，指挥官工作中伙伴可答复，结束后不再接单', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'walle-deepseek-test-'))
  const gate = Promise.withResolvers<void>()
  let stop: (() => Promise<void> | undefined) | undefined
  t.after(async () => {
    gate.resolve()
    try { await stop?.() } finally { rmSync(parent, { recursive: true, force: true }) }
  })
  const root = freshProject(parent)
  const key = 'offline-test-only-credential'
  const base = 'https://api.deepseek.com'
  const model = 'deepseek-v4-flash'
  const calls: string[] = []
  const requests: RequestInit[] = []
  // 仅替换 HTTP。暂扣指挥官响应，确保中途答复不依赖指挥官完成。
  const trial = createTrial(root, async (url, options = {}) => {
    calls.push(String(url))
    if (new Headers(options.headers).get('Authorization') !== 'Bearer ' + key) {
      return new Response(null, { status: 401 })
    }
    if (String(url) === base + '/models') return Response.json({ data: [{ id: model }] })
    requests.push(options)
    const { messages } = JSON.parse(String(options.body))
    const { role, cards }: { role: string, cards: Board['cards'] } = JSON.parse(messages[1].content)
    if (role === 'commander') await gate.promise
    const usage = { prompt_tokens: 21, completion_tokens: 8 }
    // 收到逐项结果后，用普通文本结束本次唤醒。
    if (role === 'partner' && !messages.some((m: { role: string }) => m.role === 'tool')) {
      const card = cards.find(c => c.role === 'partner' && c.stage === 'ready')!
      const initial = card.notes[0].text === task
      const invoke = (name: string, args: object) => ({
        type: 'function', id: 'call_' + name + '_' + card.id,
        function: { name, arguments: JSON.stringify(args) },
      })
      const tool_calls = [invoke('reply', { card: card.id, text: initial ? '已接单' : '指挥官仍在工作' })]
      if (initial) tool_calls.push(invoke('message_agent', { role: 'commander', text: '请安排试用验收' }))
      return Response.json({ choices: [{ finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls } }], usage })
    }
    return Response.json({ choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: '已核对本次提醒。' } }], usage })
  })
  stop = trial.end
  async function waitFor(done: (s: ReturnType<typeof trial.state>) => boolean) {
    const until = Date.now() + 10_000
    do {
      const state = trial.state()
      assert.equal(state.error, '')
      if (done(state)) return state
      await sleep(30)
    } while (Date.now() < until)
    assert.fail('未等到试用窗口的预期状态')
  }

  assert.match(await trial.start('bad') ?? '', /格式/)
  assert.equal(calls.length, 0)
  assert.match(await trial.start('invalid-credential') ?? '', /拒绝/)
  assert.equal(trial.state().phase, 'ready')
  assert.equal(trial.state().used, 0)
  assert.deepEqual(trial.state().cards, [])
  assert.equal(await trial.start(key), undefined)
  const running = await waitFor(s => s.agents.some(a => a.role === 'commander' && a.phase === 'running') &&
    s.agents.some(a => a.role === 'partner' && a.phase === 'idle'))
  assert.equal(running.model, model)
  assert.equal(running.limit, 24)
  assert.equal(running.parallelism.max, 4)
  assert.match(trial.message('不要记录 ' + key) ?? '', /密钥/)
  assert.equal(trial.message('进展如何？'), undefined)
  const mid = await waitFor(s => s.chat.some(m => m.text === '指挥官仍在工作'))
  assert.equal(mid.agents.find(a => a.role === 'commander')?.phase, 'running')
  assert.deepEqual(mid.chat.filter(m => m.from === 'human').map(m => m.text), [task, '进展如何？'])
  assert.deepEqual(mid.chat.filter(m => m.from === 'partner').map(m => m.text), ['已接单', '指挥官仍在工作'])
  gate.resolve()
  const final = await waitFor(s => s.agents.every(a => a.phase === 'idle'))
  assert.equal(final.used, 5)
  assert.equal(final.tokens, 5 * 29)
  assert.deepEqual(final.toolLog.map(r => [r.role, r.name, r.ok]), [
    ['partner', 'reply', true], ['partner', 'message_agent', true], ['partner', 'reply', true],
  ])
  assert.ok(final.toolLog.every(r => r.at && r.run && r.step > 0 && r.summary))
  assert.equal(final.toolLog[0].run, final.toolLog[1].run)
  assert.notEqual(final.toolLog[0].run, final.toolLog[2].run)
  await trial.end()
  assert.equal(trial.state().phase, 'ended')
  assert.ok(trial.message('结束后再问'))
  assert.ok(await trial.start(key))
  assert.deepEqual(calls, [base + '/models', base + '/models', ...Array(5).fill(base + '/chat/completions')])
  const returned: string[] = []
  for (const request of requests) {
    const body = JSON.parse(String(request.body))
    assert.equal(request.method, 'POST')
    assert.equal(request.redirect, 'error')
    assert.equal(body.model, model)
    assert.deepEqual(body.thinking, { type: 'disabled' })
    assert.equal(body.response_format, undefined)
    assert.ok(body.tools.length > 0)
    const names = body.tools.map((t: { type: string, function: { name: string } }) => {
      assert.equal(t.type, 'function')
      return t.function.name
    })
    const { role } = JSON.parse(body.messages[1].content)
    assert.equal(names.includes('reply'), role === 'partner')
    const replies = body.messages.filter((m: { role: string }) => m.role === 'tool')
    const prev = body.messages.find((m: { role: string }) => m.role === 'assistant')
    if (replies.length) {
      assert.deepEqual(replies.map((m: { tool_call_id: string }) => m.tool_call_id),
        prev.tool_calls.map((c: { id: string }) => c.id))
      for (const m of replies) {
        assert.ok(m.content)
        returned.push(m.tool_call_id)
      }
    }
    assert.ok(!String(request.body).includes(key))
  }
  assert.equal(new Set(returned).size, 3)
  assert.ok(!JSON.stringify([running, mid, final, trial.state()]).includes(key))
  assert.ok(!readFileSync(join(root, '.walle', 'board.sqlite')).includes(key))
})

test('独立窗口配置 36 次预算，用户预填的问题只在两个执行岗同时活动时发出一次', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'walle-overlap-test-'))
  const root = freshProject(parent)
  const question = '哪两个岗位已经开始工作？'
  const tool = (name: string, args: object) => ({ id: crypto.randomUUID(), type: 'function',
    function: { name, arguments: JSON.stringify(args) } })
  let questionCount = 0
  const trial = createTrial(root, async (url, options) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'deepseek-flash' }] })
    const { messages } = JSON.parse(String(options?.body))
    const { role, cards, resources } = JSON.parse(messages[1].content) as {role: string, cards: Board['cards'], resources: {parallelism: {active: string[]}}}
    const calls = []
    if (messages.length === 2 && role === 'commander') {
      for (const role of ['first', 'second']) {
        calls.push(tool('create_role', { role, duty: '核对' }), tool('create_task', { role, title: '核对', criteria: '实测' }))
      }
    } else if (messages.length === 2 && role === 'partner') {
      const c = cards.find(c => c.role === 'partner' && c.stage === 'ready')!
      if (c.notes[0].text === question) questionCount++
      else calls.push(tool('message_agent', { role: 'commander', text: '开始' }))
      calls.push(tool('reply', { card: c.id, text: '已收到', end_turn: true }))
    } else if (role !== 'commander') await sleep(120)
    return Response.json({ choices: [{ message: calls.length ? { tool_calls: calls, content: null } : { content: '暂时待机' } }] })
  }, 36)
  t.after(async () => { try { await trial.end() } finally { rmSync(parent, {recursive:true,force:true}) } })
  assert.match(await trial.start('offline-window-key', '误贴 offline-window-key') ?? '', /密钥/)
  assert.equal(await trial.start('offline-window-key', question), undefined)
  for (let n = 0; n < 150; n++) {
    const state = trial.state()
    if (state.agents.length === 4 && state.agents.every(a => a.phase === 'idle')) break
    await sleep(40)
  }
  const s = trial.state()
  assert.equal(s.limit, 36)
  assert.match(s.task, /36 次/)
  assert.equal(s.questionPending, false)
  assert.equal(questionCount, 1)
  assert.equal(s.chat.filter(c => c.text === question).length, 1)
  assert.equal(s.chat.filter(c => c.from === 'partner').length, 2)
})

test('试用窗口核对实际交接，摘要不能替代通知。提醒最多一次，由岗位决定是否发消息和汇报', async t => {
  for (const respond of [true,false]) {
    const parent = mkdtempSync(join(tmpdir(),'walle-handoff-'))
    const root = freshProject(parent)
    let reminders = 0
    const tool = (name:string, args:object) => ({ id:crypto.randomUUID(),type:'function',
      function:{ name, arguments:JSON.stringify(args) } })
    const trial = createTrial(root, async (url, options) => {
      if (String(url).endsWith('/models')) return Response.json({data:[{id:'deepseek-flash'}]})
      const { messages } = JSON.parse(String(options?.body))
      const { role, cards, inbox } = JSON.parse(messages[1].content) as Pick<Board,'cards'|'inbox'> & {role:string}
      const calls = []
      if (role === 'partner') {
        const feedback = cards.find(c=>c.role==='partner' && c.stage==='ready')
        if (feedback) calls.push(tool('reply',{card:feedback.id,text:'收到'}),
          tool('propose_goal',{title:'验收样本',criteria:'核对',reason:'委托',end_turn:true}))
        else calls.push(tool('publish_report',{text:'本地报告',end_turn:true}))
      } else if (inbox.some(n=>n.cause==='delivery-check')) {
        reminders++
        if (respond) calls.push(tool('message_agent',{role:'partner',text:'请核对样本',end_turn:true}))
      } else {
        const c = cards.find(c=>c.stage==='suggested')
        if (c) calls.push(tool('accept_goal',{card:c.id,reason:'范围明确'}),
          tool('submit',{card:c.id,text:'已核对'}),tool('approve',{card:c.id,reason:'通过'}))
      }
      return Response.json({choices:[{message:calls.length ? {tool_calls:calls,content:null} :
        {content:'摘要声称已经通知伙伴并发布报告'}}]})
    })
    t.after(async () => { try { await trial.end() } finally { rmSync(parent,{recursive:true,force:true}) } })
    assert.equal(await trial.start('offline-window-key'),undefined)
    const deadline = Date.now()+8000
    while (Date.now()<deadline) {
      const s = trial.state()
      if (reminders && s.agents.every(a=>a.phase==='idle') && (!respond || s.delivery.status==='published')) break
      await sleep(40)
    }
    await sleep(120)
    const s = trial.state()
    assert.equal(reminders,1)
    assert.equal(s.delivery.status,respond ? 'published':'missing')
    assert.equal(s.toolLog.filter(r=>r.name==='message_agent'&&r.ok).length,respond?1:0)
    assert.equal(s.toolLog.filter(r=>r.name==='publish_report'&&r.ok).length,respond?1:0)
    assert.ok(s.agents.every(a=>a.phase==='idle'))
    await trial.end()
  }
})
