import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change, type Board } from '../src/board.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

test('Pi 多岗接力，跨板交付与归档，重新接手和跨进程读取原稿', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'walle-coordination-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=freshProject(dir), page='local:memory'
  const edit=<T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const cli=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[join(root,'walle.ts'),...args,'--json'],{env:{},encoding:'utf8'}))
  const path='小组自定/交接.md'
  const load=['load_tools',{names:['看板','工作区']}] as const
  const views:Record<string,any[]>={commander:[],writer:[],partner:[]}
  const feedback:Record<string,any[]>={commander:[],writer:[],partner:[]}
  let now=Date.now()
  const checkAt=now+60_000
  let id=0, i=0
  function calls(...specs:(readonly [string,object])[]) {
    const tool_calls=specs.map(([name,args])=>({type:'function',id:'call-'+ ++i,
      function:{name,arguments:JSON.stringify(args)}}))
    const message=specs.length ? {content:null,tool_calls} : {content:'已核对'}
    return Response.json({choices:[{finish_reason:specs.length?'tool_calls':'stop',message}],
      usage:{prompt_tokens:120,completion_tokens:30}})
  }
  const model=createChatAdapter({WALLE_CHAT_MODEL:'offline',WALLE_CHAT_URL:'https://example.invalid/chat'},async (_,opts)=>{
    const {messages}=JSON.parse(String(opts?.body))
    const view=JSON.parse(messages[1].content)
    const {role}=view
    const n=views[role].push(view)
    const results=messages.filter((m:{role:string})=>m.role==='tool').map((m:{content:string})=>JSON.parse(m.content))
    feedback[role].push(...results)
    if (role==='commander') {
      if (n===1) return calls(load,['create_role',{role:'writer',duty:'核对一份草稿'}],
        ['set_parallelism',{count:0}],['create_task',{role:'writer',title:'复查',criteria:'留下核对结果'}])
      if (n===2) id=results.at(-1)?.result.card
      if (n===2) return calls(['task_board',{op:'create',id:'交付',title:'工作进度',cards:[id],group:'初稿',pin:true}],
        ['task_board',{op:'create',id:'核验',title:'核验',cards:[id]}],
        ['task_board',{op:'hide',id:'global',version:0,cards:[id]}],
        ['workspace',{op:'write',path,text:'原始稿件'}])
      if (n===3) return calls(['schedule_time',{role:'commander',kind:'at',time:new Date(checkAt).toISOString(),reason:'继续核对'}],
        ['set_parallelism',{count:1}])
    }
    if (role==='writer') {
      if (n===1) return calls(load)
      if (n===2) return calls(['task_board',{op:'read',id:'核验'}],['workspace',{op:'read',path}])
      if (n===3) return calls(['workspace',{op:'append',path,revision:results.at(-1)?.result?.revision,text:'，已核对'}],
        ['submit',{card:id,text:'草稿核实完毕',end_turn:true}])
    }
    if (role==='commander' && view.inbox.some((m:{reason:string})=>m.reason==='继续核对')) {
      const card=view.cards.find((c:{id:number})=>c.id===id)
      if (card?.stage==='review') return calls(load,['approve',{card:id,reason:'已核对交付'}])
      if (results.at(-1)?.result?.stage==='done') return calls(
        ['task_archive',{op:'archive',card:id,rev:results.at(-1).result.rev,reason:'本次核验结束'}],
        ['task_board',{op:'archive',id:'核验',version:1}],
        ['message_agent',{role:'partner',text:'请回查卡片 #'+id,end_turn:true}])
    }
    if (role==='partner') {
      if (n===1) return calls(load)
      if (n===2) return calls(['task_archive',{op:'read',card:id}],['read_context',{refs:['card:'+id]}])
      if (n===3) return calls(['publish_report',{text:'已查阅原始交付',end_turn:true}])
    }
    return calls()
  })
  const resources=createRegistry({model})
  const run=async(start=false)=>{
    const out=await workSweep({root,page,start,resources,now:()=>now})
    assert.deepEqual(edit(b=>b.toolLog?.filter(t=>!t.ok)),[])
    assert.equal(out.failed,0,JSON.stringify(out))
  }
  await run(true)
  assert.equal(views.writer[0].directory.visibleCards,0)
  assert.equal(views.writer[0].cards[0].id,id)
  assert.equal(views.writer[0].directory.boards.entries.length,2)
  assert.doesNotMatch(JSON.stringify(views.writer[0]),/原始稿件/)
  assert.equal(cli('board').cards.length,0)
  for (const id of ['交付','核验']) assert.equal(cli('board',id).cards[0].stage,'review')
  assert.equal(cli('workspace','read',path).text,'原始稿件，已核对')
  const versions=cli('workspace','history',path).entries
  assert.equal(versions.length,2)
  assert.equal(cli('workspace','read',path,'0',versions[1].revision).text,'原始稿件')
  // 模拟一次只读交付后结束会话。下一次普通提醒仍应能看到已从全局隐藏的待验收卡。
  assert.equal(edit(b=>b.inbox.length),0)
  assert.equal(edit(b=>b.alarms.length),1)
  now=checkAt
  await run()
  assert.equal(cli('archive').entries.length,1)
  assert.match(cli('archive',String(id)).text,/草稿核实完毕/)
  assert.equal(cli('board','交付').cards.length,0)
  assert.equal(cli('boards').entries.find((p:{id:string})=>p.id==='核验').archived,true)
  assert.equal(views.partner[0].directory.archivedTasks,1)
  assert.doesNotMatch(JSON.stringify(views.partner[0]),/草稿核实完毕/)
  assert.match(JSON.stringify(feedback.partner.at(-1)),/草稿核实完毕/)
  assert.match(JSON.stringify(cli('reports')),/已查阅原始交付/)
  assert.equal(edit(b=>b.inbox.length),0)
  assert.equal(edit(b=>b.alarms.length),0)
  assert.equal((await workSweep({root,page,start:false,resources,now:()=>now})).requests,0)
  const sid=edit(b=>{
    change(b,['join','commander','manual','test'],now)
    return b.seats.commander.session!.id
  })
  const rev=cli('archive',String(id)).rev
  cli('as',sid,'task_archive',JSON.stringify({op:'restore',card:id,rev,reason:'继续引用'}))
  assert.equal(cli('board','交付').cards[0].stage,'done')
  assert.equal(cli('board','交付').cards[0].panels['交付'].pin,true)
  assert.equal(cli('board').cards.length,0)
  assert.equal(cli('archive',String(id)).archived,false)
  assert.equal(edit(b=>b.inbox.length),0)
  assert.deepEqual(readdirSync(join(freshProject(dir),'workspace')),[])
})
