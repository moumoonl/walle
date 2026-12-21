import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change, type Board } from '../src/board.ts'
import { engine,program,runPrograms, type ProgramRequest } from '../src/programs.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { roleTools } from '../src/role-tools.ts'
import { canWake } from '../src/wake.ts'
import { source } from '../src/source.ts'
import { permissions } from '../src/contracts.ts'
import { workSweep } from '../src/work.ts'

const now = Date.parse('2026-12-20T10:30Z')
const page = 'local:memory'
async function team(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'walle-organization-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root = freshProject(dir)
  const vm = await engine()
  const reg = createRegistry()
  const edit = <T>(fn:(b:Board)=>T) => transact(root,page,fn)
  const step = (...args:(string|number)[]) => edit(b => change(b,args.map(String),now,reg) as any)
  const login = (role:string) => step('join',role,'local','offline').session.id
  const sid = login('commander')
  const cmd = (...args:(string|number)[]) => step('as',sid,...args)
  cmd('create','relay','汇总交接')
  cmd('create','writer','生产')
  const deploy = (req:Partial<ProgramRequest>,role='commander') => edit(b => program(b,role,{
    op:'install', name:'router', description:'自行组织', event:'user.ready', version:0,...req
  },now,reg,vm))
  const run = () => runPrograms(root,page,reg,()=>now,5)
  return {root,step,login,cmd,deploy,run,edit,sid,read:()=>edit(b=>b)}
}

test('契约让执行岗直接交付给另一个岗位，复核人可派工、验收和转交，换人继承手册',async t=>{
  const {step,cmd,login,read} = await team(t)
  cmd('contract','relay',0,'review,dispatch,staff,link,delegate,resources,schedule','commander','核实后自行组织')
  const relay = login('relay')
  const order = (...a:(string|number)[])=>step('as',relay,...a)
  order('contract','writer',0,'link','relay','统一交接')
  assert.throws(()=>order('contract','writer',1,'evolve','relay','超出自己职权'))
  order('create','other','临时岗位')
  order('alarm','report','writer','等写作岗交接')
  assert.equal(read().alarms[0].role,'relay')
  assert.equal(read().alarms[0].scheduledBy,'relay')
  order('grant','writer','simulator','measure',2)
  const card = order('task','交付','有依据','writer')
  const writer = login('writer')
  step('as',writer,'claim',card.id,1)
  step('as',writer,'submit',card.id,2,'已交付')
  assert.deepEqual(read().inbox.filter(n=>n.submitted && canWake(n)).map(n=>n.role),['relay'])
  assert.equal(read().alarms.length,0)
  order('approve',card.id,3,'已核对')
  order('tell','writer','已收到')
  order('playbook',0,'核实后汇总')
  assert.throws(()=>order('playbook',0,'过期覆盖'))
  assert.throws(()=>order('tell','human','越过伙伴'))
  assert.equal(read().cards[0].stage,'done')
  step('leave',relay)
  step('appoint','relay','M09')
  assert.equal(read().seats.relay.playbook?.text,'核实后汇总')
  cmd('contract','relay',1,'-','commander','卸任')
  assert.throws(()=>step('as',login('relay'),'create','new','超权'))
  assert.equal(roleTools('relay',permissions(read(),'relay')).some(t=>t.name==='approve'),false)
  assert.equal(read().contractHistory?.length,3)
})

test('同一事件只执行一次，版本冲突被拒，资源超限整批回滚并走备用唤醒',async t=>{
  const {cmd,read,deploy,run} = await team(t)
  const source = '(e,c)=>({actions:[["task",e.data.text,"核对","relay"]]})'
  deploy({source})
  assert.throws(()=>deploy({source}),/版本/)
  assert.throws(()=>deploy({source:'bad syntax',version:1}))
  cmd('emit','user.ready','第一份')
  await Promise.all([run(),run()])
  assert.equal(read().cards.length,1)
  deploy({source:'()=>({actions:[["task","半成品","检查","relay"],["grant","relay","simulator","measure",999]]})',version:1})
  cmd('emit','user.ready','第二份')
  await run()
  const b = read()
  assert.equal(b.cards.length,1)
  assert.equal(b.programs![0].current?.source,source)
  assert.equal(b.programs![0].version,3)
  assert.ok(b.inbox.some(n=>n.role==='commander' && n.cause==='repair:router' && canWake(n)))
  cmd('emit','user.ready','第三份')
  await run()
  assert.deepEqual(read().cards.map(c=>c.title),['第一份','第三份'])
  assert.equal(read().events?.length,0)
})

test('自写工具可试运行，死循环中断并停用，不影响其他岗位，暂停期间不执行程序',async t=>{
  const {cmd,deploy,run,read,step} = await team(t)
  const source='e=>({output:e.data.text.toUpperCase()})'
  deploy({event:'tool',source})
  assert.deepEqual(deploy({op:'run',text:'hello'},'writer'),{actions:[],output:'HELLO'})
  assert.throws(()=>deploy({source,name:'other'},'writer'),/evolve/)
  deploy({name:'loop',source:'()=>{while(true){}}'})
  cmd('emit','user.ready','检查')
  step('pause')
  await run()
  assert.equal(read().events?.length,1)
  step('resume')
  await run()
  assert.ok(read().programs?.find(p=>p.name==='loop')?.fault)
  assert.deepEqual(deploy({op:'run',text:'ok'}),{actions:[],output:'OK'})
})

test('时钟按分钟合并，换人后旧程序不继承部署权',async t=>{
  const {root,deploy,run,read,cmd,step} = await team(t)
  cmd('contract','relay',0,'evolve,dispatch','commander','试验时间安排')
  deploy({event:'tick',source:'()=>({actions:[["task","值班","核对","writer"]]})'},'relay')
  await run()
  await run()
  assert.equal(read().cards.length,1)
  step('appoint','relay','M07')
  await runPrograms(root,page,createRegistry(),()=>now+86400000,5)
  assert.equal(read().cards.length,1)
  assert.ok(read().programs![0].fault)
})

test('原生 Pi 同一套工具贯通目标、授权、编程、交接和修复唤醒，耗尽后无模型特权',async t=>{
  const {root,cmd,read,step,sid}=await team(t)
  step('direction','长期改善','可验证的价值','共享模型','遵守约定','可能用尽')
  cmd('boot','off')
  step('leave',sid)
  let calls=0
  const reg=createRegistry({ model:{
    descriptor:{name:'离线',kind:'model',id:'llm',capabilities:['work']},nativeTools:true,
    status:()=> 'ready',estimate:()=>1,async execute(input){
      const view=JSON.parse(input.payload)
      const tools=input.tools!.map(t=>t.name)
      assert.equal(view.direction.goal,'长期改善')
      const call=(name:string,args:object)=>({id:'i'+(++calls),name,arguments:JSON.stringify(args)})
      const done={value:'完成',usage:{input:30,output:10}}
      if(view.role==='partner')return {...done,value:'',toolCalls:[call('message_agent',{role:'commander',text:'核对方向',end_turn:true})]}
      if(view.role==='commander' && !view.programs?.length) return {...done,value:'',toolCalls:[
        call('set_contract',{role:'relay',version:0,powers:['review','dispatch','link'],deliverTo:'commander',terms:'统一接收'}),
        call('set_contract',{role:'writer',version:0,powers:[],deliverTo:'relay',terms:'交接'}),
        call('program',{name:'broken',op:'install',event:'submit',version:0,description:'修复测试',source:'()=>{throw Error("test")}' }),
        call('create_task',{role:'writer',title:'测试',criteria:'收到',end_turn:true})]}
      if(view.role==='writer')return {...done,value:'',toolCalls:[call('submit',{card:view.cards[0].id,text:'完成',end_turn:true})]}
      if(view.role==='relay' && view.cards[0]?.stage==='review'){
        assert.ok(tools.includes('approve'))
        assert.ok(!tools.includes('grant_resource'))
        return {...done,value:'',toolCalls:[call('approve',{card:view.cards[0].id,reason:'检查'})]}
      }
      return done
    }
  }})
  const run=(dailyLimit:number)=>workSweep({root,page,start:false,resources:reg,dailyLimit,now:()=>now})
  const out=await run(5)
  assert.equal(out.failed,0)
  assert.equal(read().cards[0]?.stage,'done')
  assert.ok(read().programs![0].fault)
  assert.equal((await run(5)).requests,0)
  assert.ok(read().inbox.some(n=>n.cause==='repair:broken'))
  assert.equal((await run(6)).requests,1)
  assert.equal(read().inbox.length,0)
})

test('主看门狗语法损坏时独立入口唤醒一次，仍使用原本的看板、预算和停机状态',async t=>{
  const {root,cmd,sid,step,read,edit} = await team(t)
  const guard = (...args:string[]) => spawnSync(process.execPath,['guard.mjs',...args],{cwd:root,env:{},encoding:'utf8'})
  cmd('boot','off')
  step('leave',sid)
  edit(b=>{b.budget={day:'2026-12-20',calls:99}})
  const init=guard('checkpoint')
  assert.equal(init.status,0,init.stderr)
  writeFileSync(join(root,'watchdog.ts'),'bad syntax (')
  for (let i=0;i<2;i++) {
    const result=guard('--once')
    assert.equal(result.status,0,result.stderr)
    assert.match(result.stderr,/切换至恢复版本/)
  }
  assert.equal(read().inbox.filter(n=>n.cause==='repair:host').length,1)
  assert.equal(read().budget?.calls,99)
  step('stop')
  assert.equal(guard('--once').status,0)
  assert.equal(read().inbox.length,0)
  assert.equal(read().stopped,true)
})

test('宿主改版须启用。坏草稿留待修复，新版独立运行，源目录和共享账本原样保留',async t=>{
  const {root,step,cmd,sid,read,edit}=await team(t)
  cmd('boot','off')
  cmd('limit',0)
  step('leave',sid)
  const tools=(opt:boolean)=>roleTools('commander',undefined,opt).find(t=>t.name==='source')
  assert.equal(tools(false),undefined)
  const revise=(args:Record<string,unknown>)=>edit(b=>source(b,'commander',tools(true)!.toDecision(args).source!,root))
  const guard=()=>spawnSync(process.execPath,['guard.mjs','--work','--once'],{cwd:root,encoding:'utf8',env:{
    WALLE_SELF_EDIT:'1', WALLE_CHAT_URL:'https://example.invalid/chat', WALLE_CHAT_MODEL:'offline'
  }})
  const path='src/resources/budget.ts'
  const original=readFileSync(join(root,path),'utf8')
  const before='export function available'
  assert.throws(()=>revise({op:'read',path:'../outside.ts'}))
  revise({op:'patch',path,version:0,before,after:'-- broken ('})
  revise({op:'publish',version:1,reason:'故障演练'})
  const first=guard()
  assert.equal(first.status,0,first.stderr)
  assert.equal(read().releases?.[0].status,'failed')
  assert.ok(read().releases?.[0].failedAt?.includes(path))
  assert.ok(read().inbox.some(n=>n.cause==='repair:source'))
  revise({op:'patch',path,version:2,before:'-- broken (',after:'// 修复后\n'+before})
  revise({op:'publish',version:3,reason:'验证修复'})
  const second=guard()
  assert.equal(second.status,0,second.stderr)
  assert.equal(read().releases?.at(-1)?.status,'loaded')
  const base=join(root,'.walle','rescue')
  const chosen=readFileSync(join(base,'active'),'utf8')
  assert.match(readFileSync(join(base,chosen,path),'utf8'),/修复后/)
  assert.equal(guard().status,0)
  writeFileSync(join(base,chosen,'watchdog.ts'),'syntax error !')
  const failed = guard()
  assert.equal(failed.status,0,failed.stderr)
  assert.equal(read().releases?.at(-1)?.status,'rolled_back')
  assert.ok(read().inbox.some(n=>n.cause==='repair:host'))
  assert.equal(readFileSync(join(root,path),'utf8'),original)
  assert.equal(read().budget,undefined)
})
