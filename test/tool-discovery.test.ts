import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change, type Board } from '../src/board.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { roleTools, toolSelection } from '../src/role-tools.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

test('每席独立展开工具，目录按职权过滤，旧版工具转换仍可用', () => {
  const commander = roleTools('commander')
  const partner = roleTools('partner')
  const staff = roleTools('staffer',['staff'])
  for (const catalog of [commander,partner,staff,roleTools('editor')]) {
    const view = toolSelection(catalog)
    const loader = view.registered.find(t => 'load' in t)!
    const initial = view.specs()
    assert.ok(initial.length < catalog.length)
    assert.ok(initial.some(t=>t.name==='read_context'))
    assert.ok(!initial.some(t=>t.name==='program'))
    const groups = loader.load({})!.directory!
    assert.equal(loader.load({names:['编程','source']}),undefined)
    assert.deepEqual(view.specs(),initial)
    loader.load({names:Object.keys(groups)})
    assert.deepEqual(view.specs().map(t=>t.name),[...catalog.map(t=>t.name),'load_tools'])
    assert.deepEqual(toolSelection(catalog).specs(),initial)
  }
  const archive = staff.find(t=>t.name==='read_archive')!
  assert.deepEqual(archive.toDecision({kind:'role',id:'retired'}).archive,{kind:'role',id:'retired'})
  assert.throws(()=>archive.toDecision({kind:'incident'}))
  assert.ok(!staff.some(t=>t.name==='close_unknown'))
  const close = commander.find(t=>t.name==='close_unknown')!
  assert.deepEqual(close.toDecision({id:'x',reason:'已核对'}).closeUnknown,{id:'x',reason:'已核对'})
  const wake = partner.find(t=>t.name==='wake_agent')!
  assert.deepEqual(wake.toDecision({role:'commander',reason:'恢复'}).next,[['for','commander','wake','恢复']])
  assert.throws(()=>wake.toDecision({role:'editor',reason:'越权'}))
  const rule = commander.find(t=>t.name==='record_rule')!
  const direct = {phase:'采纳',text:'保留交接方案',basis:'已有实践'}
  assert.deepEqual(rule.toDecision(direct).actions,[['rule','auto','采纳','依据 已有实践','保留交接方案']])
  assert.deepEqual(rule.toDecision({id:'R1',phase:'采纳',reference:'K2',text:'方案'}).actions,[['rule','R1','采纳','K2','方案']])
  assert.throws(()=>rule.toDecision({...direct,reference:'K2'}))
  assert.throws(()=>partner.find(t=>t.name==='record_rule')!.toDecision(direct))
})

type Wire = { messages: { role: string, content: string, tool_call_id?: string }[], tools: { function: { name: string } }[] }
const names = (wire: Wire) => wire.tools.map(t=>t.function.name)
function fixture(t:TestContext, respond:(n:number)=>[string,object] | undefined) {
  const dir = mkdtempSync(join(tmpdir(),'walle-discovery-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root = freshProject(dir)
  const page = 'local:memory'
  const wires: Wire[] = []
  const model = createChatAdapter({WALLE_CHAT_MODEL:'offline',WALLE_CHAT_URL:'https://example.invalid/chat'},
    async (_,options)=>{
      wires.push(JSON.parse(String(options?.body)))
      const request = respond(wires.length)
      const message = request ? {content:null,tool_calls:[{id:'call-'+wires.length,type:'function',
        function:{name:request[0],arguments:JSON.stringify(request[1])}}]} : {content:'已核实'}
      return Response.json({choices:[{finish_reason:request?'tool_calls':'stop',message}],usage:{prompt_tokens:80,completion_tokens:30}})
    })
  const resources = createRegistry({model})
  const run = (start=true,hostEdit=false) => workSweep({root,page,start,resources,dailyLimit:8,hostEdit,guideRoot:root})
  const edit = <T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const step = (...args:string[])=>edit(b=>change(b,args,Date.now(),resources))
  const joinSeat = (role:string)=>(step('join',role,'manual','test') as {session:{id:string}}).session.id
  return {run,step,wires,edit,resources,joinSeat,read:()=>edit(b=>b)}
}

test('Pi 按需发送工具定义，越权整批拒绝，原生调用、反馈、用量和审计逐条对应',async t=>{
  const {run,wires,read}=fixture(t,n=>{
    if (n===1) return ['load_tools',{}]
    if (n===2) return ['load_tools',{names:['资料','publish_report']}]
    if (n===3) return ['load_tools',{names:['制度','read_archive']}]
    if (n===4) return ['record_rule',{phase:'采纳',basis:'已验证',text:'跨岗交接附原始编号'}]
    if (n===5) return ['search_context',{scope:'cards'}] // 旧会话知道已授权工具的名称
    if (n===6) return ['read_context',{refs:['rule:R1']}]
  })
  const output=await run()
  assert.equal(output.failed,0)
  assert.equal(output.requests,7)
  assert.deepEqual(names(wires[0]),names(wires[2]))
  assert.ok(!names(wires[0]).includes('record_rule'))
  assert.ok(names(wires[3]).includes('record_rule'))
  assert.ok(names(wires[3]).includes('read_archive'))
  assert.ok(!names(wires[3]).includes('search_context'))
  const first = JSON.parse(wires[1].messages.at(-1)!.content)
  assert.ok(first.result.directory.制度.includes('record_rule'))
  assert.doesNotMatch(JSON.stringify(first),/publish_report/)
  const receipts = wires.slice(1).map(w=>w.messages.at(-1)!)
  assert.deepEqual(receipts.map(r=>r.tool_call_id),['call-1','call-2','call-3','call-4','call-5','call-6'])
  assert.deepEqual(receipts.map(r=>JSON.parse(r.content).ok),[true,false,true,true,true,true])
  assert.equal(JSON.parse(receipts[3].content).result.id,'R1')
  assert.match(receipts.at(-1)!.content,/跨岗交接附原始编号/)
  assert.match(receipts.at(-1)!.content,/已验证/)
  const b=read()
  assert.deepEqual(b.toolLog?.map(x=>x.ok),[true,false,true,true,true,true])
  assert.equal(b.resources?.ledger.filter(r=>r.resource==='llm').length,7)
})

test('动态岗位加载工具后被撤权，执行时拒绝，仍可明确暂缓并结束本次唤醒',async t=>{
  let card:number, sid:string
  const {step,run,wires,read,joinSeat}=fixture(t,n=>{
    if (n===1) return ['load_tools',{names:['schedule_card']}]
    if (n===2) {
      step('as',sid,'contract','lead','1','-','commander','停止排程')
      return ['schedule_card',{role:'lead',card,stage:'done',reason:'关注结果'}]
    }
    if (n===3) return ['defer',{card,reason:'待实际反馈',end_turn:true}]
  })
  sid=joinSeat('commander')
  step('as',sid,'create','lead','排程')
  step('as',sid,'contract','lead','0','schedule','commander','安排时间')
  card=(step('as',sid,'task','核对','等待反馈','lead') as {id:number}).id
  const output=await run(false)
  assert.equal(output.failed,0)
  assert.equal(output.requests,3)
  assert.ok(!names(wires[0]).includes('schedule_card'))
  assert.ok(names(wires[1]).includes('schedule_card'))
  assert.ok(!names(wires[2]).includes('schedule_card'))
  assert.equal(JSON.parse(wires[2].messages.at(-1)!.content).ok,false)
  const b=read()
  assert.equal(b.alarms.length,0)
  assert.equal(b.cards[0].deferred?.reason,'待实际反馈')
  assert.deepEqual(b.toolLog?.map(x=>[x.name,x.ok]),[['load_tools',true],['schedule_card',false],['defer',true]])
})

test('合并反馈不能只读不答，重试可分别答复和定时暂缓，伙伴可显式唤醒休眠的指挥官',async t=>{
  const until = new Date(Date.now()+3_600_000).toISOString()
  const {step,run,read,joinSeat}=fixture(t,n=>{
    if (n===2) return ['reply',{card:read().cards[0].id,text:'已确认'}]
    if (n===3) return ['defer',{card:read().cards[1].id,reason:'等待反馈',until,end_turn:true}]
    if (n===4) return ['wake_agent',{role:'commander',reason:'恢复讨论'}]
  })
  const sid=joinSeat('commander')
  step('as',sid,'limit','0')
  step('feedback','甲')
  step('feedback','乙')
  assert.equal((await run(false)).failed,1)
  const failed=read()
  assert.equal(failed.inbox.length,1)
  assert.deepEqual(failed.inbox[0].cardIds,failed.cards.map(c=>c.id))
  assert.match(failed.inbox[0].workError!.reason,/答复/)
  assert.equal((await run(false)).requests,0)
  step('as',sid,'for','partner','retry-work')
  assert.equal((await run(false)).failed,0)
  assert.equal(read().cards[0].stage,'done')
  assert.equal(read().cards[1].deferred?.until,until)
  assert.equal(read().inbox.length,0)
  assert.equal(read().seats.commander.dailyLimit,0)
  step('wake','partner','检查休眠状态')
  assert.equal((await run(false)).failed,0)
  assert.equal(read().seats.commander.dailyLimit,undefined)
  assert.ok(read().inbox.some(n=>n.role==='commander' && n.reason==='恢复讨论'))
})

test('执行岗遗漏交付只保留关联派工提醒，普通来信不被误判',async t=>{
  const {step,run,read,joinSeat}=fixture(t,()=>undefined)
  const sid=joinSeat('commander')
  step('as',sid,'create','editor','编辑')
  step('as',sid,'task','交接','需回执','editor')
  step('as',sid,'tell','editor','请留意')
  assert.equal((await run(false)).failed,1)
  const b=read()
  assert.equal(b.inbox.length,1)
  assert.equal(b.inbox[0].cause,'assignment')
  assert.ok(b.inbox[0].workError)
  assert.equal(b.resources?.ledger.at(-1)?.runtimeStatus,'completed')
  assert.equal(b.resources?.ledger.at(-1)?.workStatus,'failed')
})

test('新消息唤醒执行岗处理旧任务，全批交付后清除旧失败提示，保留无关故障与账本',async t=>{
  const {step,run,read,joinSeat,edit}=fixture(t,n=>{
    if (n===2 || n===3) return ['submit',{card:read().cards[n-2].id,text:'已交付',end_turn:true}]
  })
  const sid=joinSeat('commander')
  const cmd=(...args:string[])=>step('as',sid,...args)
  cmd('create','editor','编辑')
  cmd('task','甲','需回执','editor')
  cmd('task','乙','需回执','editor')
  assert.equal((await run(false)).failed,1)
  cmd('tell','editor','另一条提醒')
  edit(b=>{b.inbox.at(-1)!.workError={count:1,at:Date.now(),reason:'无关故障'}})
  cmd('tell','editor','先完成甲')
  assert.equal((await run(false)).failed,0)
  assert.ok(read().inbox.some(n=>n.cause==='assignment' && n.workError))
  cmd('tell','editor','再完成乙')
  assert.equal((await run(false)).failed,0)
  const b=read()
  assert.deepEqual(b.inbox.filter(n=>n.role==='editor').map(n=>n.workError?.reason),['无关故障'])
  assert.ok(b.resources!.ledger.some(r=>r.workStatus==='failed' && r.workError))
  assert.ok(b.inbox.some(n=>n.role==='commander' && n.submitted))
})

test('发布请求生效即让出 Pi 会话，保留未确认的提醒给新版本接续',async t=>{
  const {run,read,wires}=fixture(t,n=>{
    if (n===1) return ['source',{op:'patch',version:0,path:'src/extra.ts',after:'export const value = 1'}]
    if (n===2) return ['source',{op:'publish',version:1,reason:'离线演练'}]
  })
  const result=await run(true,true)
  const b=read()
  assert.equal(result.failed,0)
  assert.equal(result.requests,2)
  assert.equal(b.draft?.ready,true)
  assert.equal(b.seats.commander.session,undefined)
  assert.ok(b.inbox.some(n=>n.role==='commander' && !n.workError))
  assert.equal((await run(false,true)).requests,0)
  assert.equal(wires.length,2)
})

test('伙伴可按需回看撤岗手册和故障索引，资料未默认塞进后续会话',async t=>{
  const {step,run,read,wires,joinSeat}=fixture(t,n=>{
    if (n===1) return ['load_tools',{names:['read_archive']}]
    if (n===2) return ['read_archive',{kind:'role'}]
    if (n===3) return ['read_archive',{kind:'role',id:'liaison'}]
    if (n===4) return ['read_archive',{kind:'incident'}]
  })
  const sid=joinSeat('commander')
  step('as',sid,'create','liaison','交接')
  const worker=joinSeat('liaison')
  step('as',worker,'playbook','0','特有的经验文本')
  step('leave',worker)
  step('as',sid,'retire','liaison','结束')
  step('wake','partner','复查历史')
  assert.equal((await run(false)).failed,0)
  assert.equal(JSON.parse(wires[2].messages.at(-1)!.content).result.entries[0].role,'liaison')
  assert.match(wires[3].messages.at(-1)!.content,/特有的经验文本/)
  assert.deepEqual(JSON.parse(wires[4].messages.at(-1)!.content).result.entries,[])
  assert.equal(read().seats.liaison,undefined)
  step('wake','partner','新话题')
  await run(false)
  assert.doesNotMatch(JSON.stringify(wires.at(-1)),/特有的经验文本/)
})

test('未决关单拒绝存活的执行进程，核销后保留真实代价、未知结果和核实理由',async t=>{
  let id:string, calls=0
  const {step,edit,run,read,wires,joinSeat,resources}=fixture(t,n=>{
    if (n===2) edit(b=>{delete b.resources!.ledger.find(r=>r.id===id)!.executorPid})
    if (n<=2) return ['close_unknown',{id,reason:'已向委托方核实任务不再运行'}]
  })
  resources.tools.set('helper',{dailyLimit:1,adapter:{
    external:true,guide:'仅测试',status:()=>'ready',estimate:()=>1,
    descriptor:{id:'helper',name:'外部程序',kind:'tool',capabilities:['run']},
    async execute(){calls++;return {value:'不可重发'}}
  }})
  const sid=joinSeat('commander')
  step('as',sid,'create','worker','测试')
  step('as',sid,'grant','worker','helper','run','1')
  step('as',sid,'task','登记','核实回执','worker')
  const worker=joinSeat('worker')
  id=(step('as',worker,'use',String(read().cards[0].id),'1','helper','run','外部委托') as {id:string}).id
  step('leave',worker)
  step('as',sid,'for','worker','limit','0')
  step('leave',sid)
  edit(b=>Object.assign(b.resources!.ledger.find(r=>r.id===id)!,{executorPid:process.pid,code:'running'}))
  assert.equal((await run()).failed,0)
  assert.equal(JSON.parse(wires[1].messages.at(-1)!.content).ok,false)
  const response=JSON.parse(wires[2].messages.at(-1)!.content)
  assert.equal(response.ok,true)
  assert.equal(response.result.code,'outcome_unknown')
  const b=read()
  assert.equal(calls,0)
  assert.equal(b.resources!.ledger.find(e=>e.id===id)!.units,1)
  assert.equal(b.cards[0].pendingResource,undefined)
  assert.equal(b.cards[0].receipts!.length,1)
  assert.ok(b.activity!.some(r=>r.summary.includes('已向委托方核实任务不再运行')))
})
