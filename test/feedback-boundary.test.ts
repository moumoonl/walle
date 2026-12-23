import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change } from '../src/board.ts'
import { activeRules } from '../src/context.ts'
import { readJournals } from '../src/learning.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

test('人的反馈经伙伴转达，指挥官选择是否立规、修订和废止，后续独立会话据此改变答复，人的授权保持不变',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'walle-rule-feedback-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=freshProject(dir),page='local:memory'
  const cli=(...args:string[])=>JSON.parse(execFileSync(process.execPath,[join(root,'walle.ts'),...args,'--json'],
    {encoding:'utf8',env:{}}))
  const snapshot=()=>transact(root,page,b=>b)
  const question='交付情况怎么样？'
  const first='没有执行回执，不得说交付已完成。'
  const second='没有执行回执，答复先写待核实，再说明缺少什么依据。'
  let seq=0
  function call(...rows:[string,object][]) {
    const calls=rows.map(([name,args])=>({id:'r'+ ++seq,type:'function',function:{name,arguments:JSON.stringify(args)}}))
    return Response.json({choices:[{finish_reason:rows.length?'tool_calls':'stop',
      message:rows.length?{content:null,tool_calls:calls}:{content:'已检查本轮制度变更。'}}],usage:{prompt_tokens:80,completion_tokens:18}})
  }
  const model=createChatAdapter({WALLE_CHAT_MODEL:'offline',WALLE_CHAT_URL:'https://example.invalid/chat'},async (_,opts)=>{
    const {messages}=JSON.parse(String(opts?.body))
    const view=JSON.parse(messages[1].content)
    assert.equal(view.direction.boundaries,'只向本人汇报')
    const rules:string[]=view.memory.rules
    const replies=messages.filter((m:{role:string})=>m.role==='tool')
    if (view.role==='partner') {
      const card=view.cards.find((c:{role:string,stage:string})=>c.role==='partner' && c.stage==='ready')
      const note=card.notes[0].text
      if (note==='这次回答太长，只改这一处。') return call(['reply',{card:card.id,text:'待核实。',end_turn:true}])
      if (note!==question) return call(
        ['message_agent',{role:'commander',text:'反馈 #'+card.id+' '+note}],
        ['reply',{card:card.id,text:'已转交指挥官评估。',end_turn:true}])
      // 同一追问跨会话只根据本次实际收到的制度摘要改变回答。
      const text=rules.includes('R1 '+second) ? '待核实。缺少执行回执。' :
        rules.includes('R1 '+first) ? '还不能确认完成。' : '已完成。'
      return call(['reply',{card:card.id,text,end_turn:true}])
    }
    if (view.role==='commander') {
      if (!replies.length) return call(['load_tools',{names:['制度']}])
      if (replies.length===1) {
        const basis=view.inbox.find((n:{from:string})=>n.from==='partner').reason
        if (basis.includes('凭什么')) return call(['record_rule',{phase:'采纳',basis,text:first}])
        if (basis.includes('缺少什么') && rules.includes('R1 '+first))
          return call(['record_rule',{phase:'修改',id:'R1',basis,text:second}])
        if (basis.includes('原流程已停用') && rules.includes('R1 '+second))
          return call(['record_rule',{phase:'废止',id:'R1',basis,text:'结束旧交付流程的特定答复要求。'}])
      }
    }
    return call()
  })
  const resources=createRegistry({root,model})
  cli('direction','做好交付核实','信息可信','本地测试资源','只向本人汇报','有争议先讨论')
  transact(root,page,b=>{
    const step=(...args:string[])=>change(b,args,Date.now(),resources)
    const {session}=step('join','commander','local','test') as {session:{id:string}}
    step('as',session.id,'grant','commander','simulator','measure','1')
    step('leave',session.id)
  })
  const before=snapshot()
  assert.equal(before.direction?.boundaries,'只向本人汇报')
  assert.equal(before.resources!.grants.length,1)
  const feedback=async(text:string)=>{
    const {id}=cli('feedback',text)
    const out=await workSweep({root,page,start:false,resources})
    assert.equal(out.failed,0,JSON.stringify(out))
    assert.equal(out.pending,0)
    const board=snapshot()
    assert.deepEqual(board.direction,before.direction)
    assert.deepEqual(board.resources!.grants,before.resources!.grants)
    assert.equal(board.seats.partner.session,undefined)
    assert.equal(board.seats.commander.session,undefined)
    const card=board.cards.find(c=>c.id===id)!
    assert.equal(card.notes[0].by,'human')
    assert.equal(card.stage,'done')
    return {id,reply:card.notes.at(-1)!.text}
  }
  assert.equal((await feedback(question)).reply,'已完成。')
  const complaint='我不满意，没有回执凭什么说已完成？'
  const a=await feedback(complaint)
  assert.deepEqual(activeRules(readJournals(root).history.text),['R1 '+first])
  assert.equal((await feedback(question)).reply,'还不能确认完成。')
  const followup='还是不清楚，能不能明确告诉我缺少什么？'
  const b=await feedback(followup)
  const history=readJournals(root).history.text
  assert.deepEqual(activeRules(history),['R1 '+second])
  assert.ok(history.includes('M02 · 依据 反馈 #'+a.id+' '+complaint+'｜'+first))
  assert.ok(history.includes('M02 · 依据 反馈 #'+b.id+' '+followup+'｜'+second))
  assert.equal((await feedback(question)).reply,'待核实。缺少执行回执。')
  assert.equal((await feedback('这次回答太长，只改这一处。')).reply,'待核实。')
  assert.equal(readJournals(root).history.text,history)
  assert.deepEqual(cli('learning').rules,['R1 '+second])
  const c=await feedback('原流程已停用，今后的交付以双方签收为准。')
  assert.deepEqual(cli('learning').rules,[])
  const retired=readJournals(root).history.text
  assert.ok(retired.includes('R1｜废止｜') && retired.includes('反馈 #'+c.id))
  assert.ok(retired.includes(first) && retired.includes(second))
  const log=snapshot().toolLog!
  assert.deepEqual(log.filter(e=>e.name==='record_rule').map(e=>[e.role,e.ok]),[['commander',true],['commander',true],['commander',true]])
  assert.equal(new Set(log.filter(e=>e.name==='reply').map(e=>e.run)).size,7)
  assert.equal((await workSweep({root,page,start:false,resources})).requests,0)
})
