import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { capability, type CapabilityRequest } from '../src/capabilities.ts'
import { change, type Board } from '../src/board.ts'
import { engine,program, type ProgramRequest } from '../src/programs.ts'
import { transact } from '../src/store.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { roleTools } from '../src/role-tools.ts'
import { workspace } from '../src/workspace.ts'
const now=Date.now()
function organization(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'walle-skills-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const reg=createRegistry({root})
  const edit=<T>(f:(b:Board)=>T)=>transact(root,'local:memory',f)
  const step=(...args:string[])=>edit(b=>change(b,args,now,reg))
  step('join','commander','local','model')
  const sid=edit(b=>b.seats.commander.session!.id)
  const cmd=(...args:string[])=>step('as',sid,...args)
  cmd('create','editor','协作')
  const use=(req:CapabilityRequest,role='commander')=>edit(b=>capability(root,b,role,req,now,reg))
  return {root,edit,reg,cmd,use,step}
}

test('伙伴转交并唤醒，材料有独立快照，离线重读不加载正文。修改冲突和事务异常保留原版',t=>{
  const {root,edit,reg,use,step}=organization(t)
  step('feedback','有一份新的手册')
  const card=edit(b=>b.cards[0].id)
  const path='教材/两次核对.md',id='核对',text='原文'+'例'.repeat(3997)+'🌊'+'长材料'.repeat(2300)
  const first=workspace(root,{op:'write',path,text},'M01',now)
  assert.ok('revision' in first)
  use({op:'offer',id,card,path,revision:first.revision},'partner')
  assert.ok(edit(b=>b.inbox.some(n=>n.role==='commander' && n.cause==='capability:'+id)))
  assert.doesNotMatch(JSON.stringify(edit(b=>b.capabilities)),/长材料/)
  workspace(root,{op:'write',path,text:'新版本',revision:first.revision},'M02',now)
  const register={op:'register',id,version:1} as const
  assert.throws(()=>use({...register,path,revision:first.revision}),/变更/)
  assert.throws(()=>use(register,'partner'),/职权/)
  assert.throws(()=>use(register,'editor'),/职权/)
  assert.throws(()=>edit(b=>{capability(root,b,'commander',register,now,reg);throw Error('中断')}),/中断/)
  use(register)
  assert.throws(()=>use(register),/版本/)
  let read='',offset=0
  do {
    const p=use({op:'read',id,offset},'editor')
    assert.ok('text' in p && p.text.isWellFormed())
    read+=p.text
    offset=p.next??0
  } while (offset)
  assert.equal(read,text)
  use({op:'note',id,reason:'样本还很少',version:2},'editor')
  use({op:'register',id,version:3,path})
  use({op:'retire',id,version:4,reason:'停止推荐'})
  const last=use({op:'read',id},'human')
  assert.ok('text' in last && last.text==='新版本' && last.state==='retired')
  const history=use({op:'history',id},'human')
  assert.ok('entries' in history && history.entries.length===5)
  const initial=use({op:'read',id,version:1},'human')
  assert.ok('text' in initial && initial.text.startsWith('原文') && initial.origin==='partner')
  assert.equal(edit(b=>b.capabilities?.length),1)
})

test('岗位可自主发现并提出建议，登记权随契约，不能伪造来源与回执，不能借说明接入命令',t=>{
  const {use,cmd,edit}=organization(t)
  const id='候选'
  use({op:'offer',id,text:'先核对两次'},'editor')
  const get=(role:string)=>roleTools(role).find(t=>t.name==='capability')!
  assert.throws(()=>get('partner').toDecision({op:'register',id}))
  assert.throws(()=>get('commander').toDecision({op:'register',id,command:'/bin/sh'}))
  assert.throws(()=>use({op:'register',id,version:1,resource:'absent'}),/接入/)
  assert.throws(()=>use({op:'note',id,version:1,receipt:'forged',card:999}),/来源/)
  assert.throws(()=>use({op:'offer',id:'bad',path:'../memory/anything'}),/相对路径/)
  assert.throws(()=>use({op:'offer',id:'bad',text:'API_KEY=not_a_real_secret'}),/凭据/)
  const from=edit(b=>b.seats.editor.member)
  cmd('contract','editor','0','govern','commander','可以维护手册')
  use({op:'register',id,version:1},'editor')
  assert.equal(edit(b=>b.capabilities![0].member),from)
  assert.throws(()=>use({op:'register',id:'越权',resource:'simulator'},'editor'),/职权/)
  cmd('contract','editor','1','-','commander','移交')
  assert.throws(()=>use({op:'retire',id,version:2},'editor'),/职权/)
  edit(b=>{b.paused=true})
  assert.throws(()=>use({op:'note',id,version:2,reason:'暂停'}),/在岗/)
  assert.ok(use({op:'read',id},'human'))
  assert.ok(!('value' in use({op:'list'},'editor')))
})

test('自建工具在目录可发现，停用和换版影响实际执行，恢复不重放，不能重名绕开',async t=>{
  const {reg,use,edit}=organization(t)
  const vm=await engine(),name='sum',id='program:'+name
  const run=(request:Omit<ProgramRequest,'name'>,role='commander')=>edit(b=>program(b,role,{name,...request},now,reg,vm))
  const source='e=>({output:Number(e.data.text)+1})'
  run({op:'install',version:0,description:'增加一',source,event:'tool'})
  const initial=use({op:'read',id},'editor')
  assert.ok('text' in initial && initial.text==='增加一')
  use({op:'register',id,version:0})
  const args={op:'run',text:'2'} as const
  const result=run(args,'editor')
  assert.ok('output' in result && result.output===3)
  run({op:'install',version:1,description:'增加二',source:source.replace('+1','+2'),event:'tool'})
  assert.throws(()=>run(args,'editor'),/版本/)
  const old=use({op:'read',id,version:1})
  assert.ok('text' in old && old.text==='增加一')
  use({op:'register',id,version:1})
  use({op:'retire',id,version:2})
  assert.throws(()=>run(args,'editor'),/停用/)
  assert.throws(()=>use({op:'register',id:'复用',program:name}),/独立/)
  use({op:'register',id,version:3})
  assert.equal(edit(b=>b.programLog?.filter(r=>r.event==='tool'&&r.status==='ok').length),1)
  const next=run(args,'editor')
  assert.ok('output' in next && next.output===4)
})

test('目录分页与搜索不加载内文，工具目录按岗位授权过滤',t=>{
  const {use,cmd}=organization(t)
  for (let n=0;n<19;n++) use({op:'register',id:'流程'+n,text:'不自动展开的手册'})
  const list=use({op:'list',query:'流程'})
  assert.ok('total' in list && list.total===19 && list.next===16)
  assert.doesNotMatch(JSON.stringify(list),/不自动展开/)
  assert.throws(()=>use({op:'read',id:'resource:simulator'},'editor'),/不可见/)
  cmd('grant','editor','simulator','measure','1')
  assert.ok(use({op:'read',id:'resource:simulator'},'editor'))
  cmd('revoke','editor','simulator','measure')
  assert.throws(()=>use({op:'read',id:'resource:simulator'},'editor'),/不可见/)
})
