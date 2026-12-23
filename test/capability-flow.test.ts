import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'
import { display } from '../src/views.ts'

test('Pi 从伙伴转交到自主引入文档、编写并使用工具、外部执行、停用与汇报',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'walle-intake-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=freshProject(dir), page='local:memory', secret=randomUUID()
  function cli(cmd:string,...args:string[]) {
    const input=cmd==='credential' && args[0]==='set'?secret+'\n':''
    const out=execFileSync(process.execPath,[join(root,'walle.ts'),cmd,...args,'--json'],{env:{},encoding:'utf8',input})
    assert.ok(!out.includes(secret))
    if (cmd==='abilities'||cmd==='credential') assert.ok(display(cmd,out).length>0)
    return JSON.parse(out)
  }
  const sequence:Record<string,number>={partner:0,commander:0,analyst:0}
  const wires:string[]=[]
  let id=0, card=0
  const results:unknown[]=[]
  function call(...rows:[string,object][]) {
    const calls=rows.map(([name,args])=>({id:'p'+ ++id,type:'function',function:{name,arguments:JSON.stringify(args)}}))
    return Response.json({choices:[{finish_reason:rows.length?'tool_calls':'stop',
      message:rows.length?{content:null,tool_calls:calls}:{content:'已看完'}}],usage:{prompt_tokens:70,completion_tokens:15}})
  }
  const key='校对流程'
  const load:[string,object]=['load_tools',{names:['能力','编程']}]
  const model=createChatAdapter({WALLE_CHAT_MODEL:'offline',WALLE_CHAT_URL:'https://example.invalid/chat'},async (_,opts)=>{
    wires.push(String(opts?.body))
    const {messages}=JSON.parse(wires.at(-1)!)
    const view=JSON.parse(messages[1].content)
    const n=++sequence[view.role]
    const last=messages.filter((m:{role:string})=>m.role==='tool').map((m:{content:string})=>JSON.parse(m.content))
    results.push(...last)
    if (view.role==='partner') {
      if (n===1) return call(load)
      if (n===2) return call(['capability',{op:'offer',id:key,card:view.cards[0].id,title:'最初的校对办法'}],
        ['reply',{card:view.cards[0].id,text:'已交给指挥官研究。',end_turn:true}])
      if (n===3) return call(['publish_report',{text:'已核实两项资料，保留经验，停止使用试用工具。',end_turn:true}])
    }
    if (view.role==='commander') {
      if (n===1 || n===4) return call(load)
      if (n===2) return call(['capability',{op:'read',id:key}],['create_role',{role:'analyst',duty:'整理资料'}],
        ['program',{op:'install',event:'tool',name:'count-lines',version:0,description:'统计行数',
          source:'e => ({output:e.data.text.split("\\n").length})'}])
      if (n===3) return call(['capability',{op:'register',id:key,version:1}],
        ['capability',{op:'register',id:'计数器',program:'count-lines'}],
        ['capability',{op:'register',id:'参考资料',resource:'reference'}],
        ['grant_resource',{role:'analyst',resource:'reference',capability:'run',limit:'shared'}],
        ['create_task',{role:'analyst',title:'核对资料',criteria:'读取资料与实测行数',end_turn:true}])
      if (n===5) return call(['capability',{op:'read',id:'新方法'}],['approve',{card,reason:'已查阅实际回执'}])
      if (n===6) return call(['capability',{op:'register',id:'新方法',version:1,reason:'采纳本次取得的说明'}],
        ['capability',{op:'retire',id:'参考资料',version:1,reason:'试用结束'}],
        ['message_agent',{role:'partner',text:'请向人汇报',end_turn:true}])
    }
    if (view.role==='analyst') {
      if (n===1) return call(load)
      if (n===2) {
        card=view.cards.find((c:{role:string})=>c.role==='analyst').id
        return call(['capability',{op:'read',id:key}],['capability',{op:'read',id:'resource:reference'}],
          ['program',{op:'run',name:'count-lines',text:'第一行\n第二行'}],
          ['use_resource',{card,resource:'reference',capability:'run',text:'取说明'}])
      }
      if (n===3) return call(['capability',{op:'offer',id:'新方法',card,receipt:last.at(-1)?.result?.id}],
        ['submit',{card,text:'行数 '+last.at(-2)?.result?.output+'，已取得校验说明。',end_turn:true}])
    }
    return call()
  })
  // 先创建注册表再安装和绑定。后续巡检必须能发现新增工具。
  const resources=createRegistry({root,model,tools:[]})
  const folder=join(root,'resources','reference')
  mkdirSync(folder)
  writeFileSync(join(folder,'resource.json'),JSON.stringify({
    command:process.execPath,name:'本地参考服务',env:['REFERENCE_TOKEN'],
    args:['-e',"if(!process.env.REFERENCE_TOKEN || require('fs').readFileSync(0,'utf8')!=='取说明')process.exit(1); process.stdout.write('两个样本应分别记录来源')"]
  }))
  writeFileSync(join(folder,'RESOURCE.md'),'资料服务使用方法。'.repeat(26)+'完整说明末尾')
  assert.equal(cli('credential','set','reference','REFERENCE_TOKEN').status,'configured')
  transact(root,page,b=>{b.seats.commander.boot=false})
  cli('feedback','我提供一个校对流程，请按来源核对样本。')
  const run=()=>workSweep({root,page,start:false,resources})
  for (let round=0;round<4;round++) {
    const out=await run()
    assert.deepEqual(transact(root,page,b=>b.toolLog?.filter(t=>!t.ok)),[])
    assert.equal(out.failed,0,JSON.stringify(out))
    if (!out.pending) break
  }
  assert.deepEqual(sequence,{partner:3,commander:6,analyst:3})
  assert.equal((await run()).requests,0)
  assert.ok(!wires.join('').includes(secret))
  assert.ok(!readFileSync(join(root,'.walle','board.sqlite')).includes(secret))
  assert.ok(!wires[0].includes('完整说明末尾'))
  assert.match(JSON.stringify(results),/完整说明末尾/)
  const list=cli('abilities').entries
  assert.equal(list.find((item:{id:string})=>item.id==='参考资料').state,'retired')
  assert.match(cli('abilities','read',key).text,/按来源核对样本/)
  assert.equal(cli('abilities','read',key).origin,'partner')
  assert.equal(cli('abilities','read','新方法').text,'两个样本应分别记录来源')
  assert.equal(cli('abilities','read','新方法').origin,'organization')
  assert.equal(cli('abilities','history','新方法').entries[1].ref.status,'ok')
  assert.match(JSON.stringify(cli('board')),/行数 2/)
  assert.equal(cli('resources').grants.length,0)
  assert.match(JSON.stringify(cli('reports')),/已核实两项资料/)
  assert.equal(cli('credential','remove','reference','REFERENCE_TOKEN').status,'removed')
})
