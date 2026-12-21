import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change } from '../src/board.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

type Request = { messages: { role: string, content: string, tool_call_id?: string }[], tools: { function: { name: string } }[] }
function fixture(t: TestContext, respond: (step: number, body: Request) => Response, dailyLimit = 12) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-native-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = freshProject(dir)
  const page = 'local:memory'
  const requests: Request[] = []
  const model = createChatAdapter({ WALLE_CHAT_MODEL: 'offline', WALLE_CHAT_URL: 'https://example.invalid/chat' },
    async (_, options) => {
      const body = JSON.parse(String(options?.body))
      requests.push(body)
      return respond(requests.length, body)
    })
  const reg = createRegistry({ model })
  return {
    requests, read: () => transact(root, page, b => b),
    run: (start = true) => workSweep({ root, page, start, resources: reg, dailyLimit }),
    step: (...args: string[]) => transact(root, page, b => change(b, args, Date.now(), reg)),
  }
}
function calls(...specs: [string, object | string][]) {
  return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { content: null,
    tool_calls: specs.map(([name, args], i) => ({ type: 'function', id: 'c' + i, function: {
      name, arguments: typeof args === 'string' ? args : JSON.stringify(args),
    } })),
  } }], usage: { prompt_tokens: 120, completion_tokens: 40 } })
}
function summary(text = '已核对') {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: text } }] })
}

test('原生 Pi 逐项提交，错误只退回本项，同一循环重新授权，成功动作不重放', async t => {
  const { run, read, requests } = fixture(t, n => {
    if (n === 1) return calls(
      ['create_role', { role: 'editor', duty: '编辑' }],
      ['grant_resource', { role: 'editor', resource: 'simulator', capability: 'measure', limit: 88 }],
      ['set_parallelism', { count: 1 }],
      ['publish_report', { text: '隐私样本不应写入' }],
      ['create_role', '{'],
    )
    if (n === 2) return calls(['grant_resource', { role: 'editor', resource: 'simulator', capability: 'measure', limit: 1 }])
    return summary()
  })
  const out = await run()
  const b = read()
  assert.equal(out.requests, 3)
  assert.deepEqual(requests.map(r => JSON.parse(r.messages[1].content).resources.model.used), [1, 2, 3])
  assert.deepEqual(requests.map(r => JSON.parse(r.messages[1].content).budget.calls), [1, 2, 3])
  assert.equal(out.failed, 0)
  assert.equal(b.staffing?.length, 1)
  assert.equal(b.parallel, 1)
  assert.equal(b.resources!.grants[0].limit, 1)
  assert.deepEqual(b.toolLog?.map(x => x.ok), [true, false, true, false, false, true])
  const results = requests[1].messages.filter(m => m.role === 'tool')
  assert.deepEqual(results.map(m => m.tool_call_id), ['c0','c1','c2','c3','c4'])
  assert.deepEqual(results.map(m => JSON.parse(m.content).ok), [true, false, true, false, false])
  assert.equal(JSON.parse(requests[1].messages[1].content).seats.editor.member, 'M03')
  assert.equal(requests[0].tools.some(t => t.function.name === 'publish_report'), false)
  assert.equal(new Set(b.toolLog!.map(x => x.run)).size, 1)
  assert.deepEqual(b.resources!.ledger.filter(r => r.resource === 'llm').map(r => r.piStep), [1,2,3])
  assert.equal(b.inbox.length, 0)
  assert.doesNotMatch(JSON.stringify(b), /隐私样本不应写入/)
})

test('模型请求失败保留已提交的动作和原始提醒，不让文本批量决定修改看板', async t => {
  for (const bad of [summary('{"summary":"旧协议","actions":[["parallel",0]],"next":[],"memory":{}}'), new Response(null, { status: 503 })]) {
    const { run, read } = fixture(t, n => n === 1 ? calls(['set_parallelism', { count: 3 }]) : bad)
    const result = await run()
    assert.equal(result.failed, 1)
    const b = read()
    assert.equal(b.parallel, 3)
    assert.equal(b.inbox.length, 1)
    assert.ok(b.inbox[0].workError)
    assert.equal(b.seats.commander.session, undefined)
    assert.equal((await run(false)).requests, 0)
  }
})

test('额度用尽时结束本步并释放会话，保留未确认提醒和已提交的工具结果', async t => {
  const { run, read } = fixture(t, () => calls(['set_parallelism', { count: 1 }]), 1)
  const result = await run()
  assert.equal(result.limited, true)
  assert.equal(result.requests, 1)
  assert.equal(read().parallel, 1)
  assert.equal(read().inbox.length, 1)
  assert.equal(read().seats.commander.session, undefined)
})

test('工具回执与提交分步，先拿真实结果再交付；越权、超限和猜测不可冒充成功', async t => {
  let id: number
  const { run, read, step, requests } = fixture(t, n => {
    if (n === 1) return calls(['use_resource', { card: id, resource: 'simulator', capability: 'measure', text: 'abc' }],
      ['submit', { card: id, text: '猜测' }])
    if (n === 2) return calls(['use_resource', { card: id, resource: 'simulator', capability: 'measure', text: 'def' }])
    if (n === 3) return calls(['submit', { card: id, text: '已读回执' }], ['approve', { card: id, reason: '核实' }])
    return summary()
  })
  const sid = (step('join', 'commander', 'manual', 'test') as {session:{id:string}}).session.id
  step('as', sid, 'grant', 'commander', 'simulator', 'measure', '1')
  id = (step('as', sid, 'task', '测量', '读回执') as {id:number}).id
  step('leave', sid)
  await run()
  const b = read()
  assert.deepEqual(b.cards[0].receipts?.map(r => r.status), ['ok','denied'])
  assert.equal(b.cards[0].stage, 'done')
  assert.doesNotMatch(JSON.stringify(b), /猜测/)
  assert.deepEqual(b.toolLog?.map(l => l.ok), [true,false,false,true,true])
  const response = requests[1].messages.find(m => m.role === 'tool')!
  assert.equal(JSON.parse(response.content).result.id, b.cards[0].receipts![0].id)
})

test('最后一项主动结束能节省推理，前项报错时仍给同席纠错机会', async t => {
  for (const mistake of [false, true]) {
    const { run, step, read } = fixture(t, n => {
      if (n > 1) return summary('已看到错误，无需重试')
      const end: [string, object] = ['reply', { card: 1, text: '已答复', end_turn: true }]
      return mistake ? calls(['create_role', { role: 'wrong', duty: '越权' }], end) : calls(end)
    })
    step('feedback', '请核对')
    const out = await run(false)
    assert.equal(out.requests, mistake ? 2 : 1)
    assert.equal(read().cards[0].stage, 'done')
    assert.equal(read().activity?.filter(a => a.report).length, 1)
    assert.equal(read().inbox.length, 0)
    assert.equal(read().seats.wrong, undefined)
  }
})

test('原生工具由模型浏览目录和批量取原文，回查在下一步生效。每段长度与实际请求一致', async t => {
  const { run, step, requests, read } = fixture(t, n => {
    if (n === 1) return calls(['search_context', { scope:'cards', query:'历史依据' }])
    if (n === 2) return calls(['read_context', { refs:['card:1','knowledge'] }],
      ['reopen', { card:1, reason:'不应跳过读取' }])
    if (n === 3) return calls(['reopen', { card:1, reason:'已核对' }])
    if (n === 4) return calls(['create_task', { role:'commander', title:'延伸', criteria:'核验', goal:1, dependsOn:[1] }])
    return summary()
  })
  const sid = (step('join','commander','manual','test') as {session:{id:string}}).session.id
  step('as',sid,'task','旧卡','历史依据')
  step('as',sid,'claim','1','1')
  step('as',sid,'submit','1','2','旧交付')
  step('as',sid,'approve','1','3','确认')
  step('leave',sid)
  const result = await run()
  assert.equal(result.failed,0)
  const b = read()
  assert.deepEqual(b.toolLog?.map(r=>[r.name,r.ok]),[
    ['search_context',true],['read_context',true],['reopen',false],['reopen',true],['create_task',true],
  ])
  assert.equal(b.cards[1].goal,1)
  assert.deepEqual(b.cards[1].dependsOn,[1])
  assert.equal(JSON.parse(requests[0].messages[1].content).directory.cards[0].ref,'card:1')
  assert.doesNotMatch(requests[0].messages[1].content,/历史依据/)
  assert.match(requests[2].messages.filter(m=>m.role==='tool').at(-2)!.content,/历史依据/)
  const entries = b.resources!.ledger.filter(r=>r.resource==='llm')
  assert.equal(entries.length,5)
  entries.forEach((r,i)=>{
    const m = requests[i].messages
    assert.equal(r.context!.snapshot,m[1].content.length)
    assert.equal(r.context!.system,m[0].content.length)
    assert.equal(r.context!.tools,JSON.stringify(requests[i].tools).length)
    assert.equal(r.context!.history,i?JSON.stringify(m.slice(2)).length:0)
    assert.doesNotMatch(JSON.stringify(r.context),/历史依据|旧交付|knowledge/)
  })
})

test('交付晚于指挥官本次唤醒，实际复核后只确认对应提醒，下一次无需重复唤醒', async t => {
  let card: string, worker: string
  const { run, read, step } = fixture(t, n => {
    if (n === 1) {
      step('as',worker,'claim',card,'1')
      step('as',worker,'submit',card,'2','结果已核对')
      step('leave',worker)
      return calls(['set_parallelism',{count:1}])
    }
    if (n === 2) return calls(['approve',{card:Number(card),reason:'已核对迟到的交付'}])
    return summary()
  })
  const sid = (step('join','commander','manual','test') as {session:{id:string}}).session.id
  step('as',sid,'create','editor','编辑')
  card = String((step('as',sid,'task','编辑','核验','editor') as {id:number}).id)
  step('leave',sid)
  worker = (step('join','editor','manual','test') as {session:{id:string}}).session.id
  const n = read().inbox.find(n=>n.role==='editor')!
  step('as',worker,'ack',String(n.id),String(n.count))
  const result = await run()
  assert.equal(result.requests,3)
  assert.equal(result.failed,0)
  assert.equal(read().cards[0].stage,'done')
  assert.equal(read().inbox.length,0)
})

test('成员提出改进，指挥官自行试行资料共享，引用真实用量、采纳、再废止；提议不自动生效', async t => {
  let id: number
  const rule = (phase:string) => ({id:'R1',phase,reference:phase==='采纳'?'K1':'X1',text:'交接时附上同类验收索引'})
  const { run, step, requests, read } = fixture(t,(n,body)=>{
    const view = JSON.parse(body.messages[1].content)
    if (n===1) return calls(['submit',{card:id,text:'实测资料',improvement:'下次能提前看到同类交付会更好',end_turn:true}])
    if (n===2) return calls(
      ['start_experiment',{experiment:'X1',hypothesis:'同类交付可减少重复阅读',plan:'观察后续请求并核对质量',
        share:{to:'commander',scope:'cards',query:'实测资料'}}],
      ['record_rule',rule('提议')])
    if (n===3) return calls(['record_rule',rule('试行')])
    if (n===4) return calls(['approve',{card:id,reason:'交付已核对'}])
    if (n===5) return calls(
      ['record_evidence',{experiment:'X1',source:'usage',usageRef:view.directory.lastUsage.ref}],
      ['conclude_experiment',{experiment:'X1',verdict:'支持',reason:'本次核对完成，使用量符合本次试验条件'}],
      ['record_lesson',{experiment:'X1',lesson:'K1',scope:'复用同类资料',text:'附带索引'}],
      ['record_rule',rule('采纳')])
    if (n===6) return calls(['record_rule',rule('废止')],['forget_lesson',{lesson:'K1',reason:'工作范围已改变'}])
    return summary()
  })
  const sid = (step('join','commander','manual','test') as {session:{id:string}}).session.id
  step('as',sid,'create','editor','提交样本')
  id = (step('as',sid,'task','准备样本','提供数据','editor') as {id:number}).id
  step('leave',sid)
  const result = await run(false)
  const b = read()
  assert.equal(result.failed,0)
  assert.equal(result.requests,7,JSON.stringify(b.toolLog))
  assert.deepEqual(b.toolLog?.filter(t=>!t.ok),[])
  const views = requests.map(r=>JSON.parse(r.messages[1].content))
  assert.equal(views[0].role,'editor')
  assert.equal(views[1].directory.improvements[0].by,'M03')
  assert.match(views[1].directory.improvements[0].text,/同类交付/)
  assert.equal(views[2].directory.shared,undefined)
  assert.equal(views[3].directory.shared.items[0].phase,'试行')
  assert.equal(views[3].directory.shared.items[0].matches[0].ref,'card:'+id)
  assert.equal(views[5].directory.shared.items[0].phase,'采纳')
  assert.equal(views[5].memory.learning.adopted.R1,'K1')
  assert.equal(views[6].directory.shared,undefined)
  assert.deepEqual(views[6].memory.rules,[])
  assert.equal(b.inbox.length,0)
})
