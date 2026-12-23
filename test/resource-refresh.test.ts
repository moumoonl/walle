import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { change, type Board } from '../src/board.ts'
import { capability, type CapabilityRequest } from '../src/capabilities.ts'
import { transact } from '../src/store.ts'
import { catalog } from '../src/resources/gateway.ts'
import { createRegistry, refreshPrograms } from '../src/resources/registry.ts'
import { dispatch } from '../src/resources/dispatch.ts'
import type { PendingProgram, Receipt } from '../src/resources/types.ts'
import { simulator } from '../adapters/simulator.ts'

function setup(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'walle-live-resources-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const page='local:memory', now=()=>Date.parse('2026-12-22T00:00Z')
  const reg=createRegistry({root,tools:[{adapter:simulator,dailyLimit:8}]})
  const marker=join(root,'executed')
  const guide='使用说明。'.repeat(100)+'仅详情展示'
  const config=(name:string)=>join(root,'resources',name,'resource.json')
  function install(name='local',output='v1',dailyLimit?:number) {
    const dir=join(root,'resources',name)
    mkdirSync(dir,{recursive:true})
    const source="require('node:fs').writeFileSync("+JSON.stringify(marker)+",'ok');console.log("+JSON.stringify(output)+")"
    writeFileSync(config(name),JSON.stringify({name:'样本',command:process.execPath,args:['-e',source],dailyLimit}))
    writeFileSync(join(dir,'RESOURCE.md'),guide)
  }
  const edit=<T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const step=(...args:string[])=>edit(b=>change(b,args,now(),reg))
  step('join','commander','local','test')
  const cmd=(...args:string[])=>step('as',edit(b=>b.seats.commander.session!.id),...args)
  const grant=(num=3)=>cmd('grant','commander','local','run',String(num))
  const revoke=()=>cmd('revoke','commander','local','run')
  cmd('task','测试','核对回执')
  const use=()=>{
    const {id,rev}=edit(b=>b.cards[0])
    return cmd('use',String(id),String(rev),'local','run','sample') as PendingProgram | Receipt
  }
  const send=(job:PendingProgram | Receipt)=>{
    assert.ok('pending' in job)
    return dispatch(root,page,job,now,false)
  }
  const manage=(req:CapabilityRequest)=>edit(b=>capability(root,b,'commander',req,now(),reg))
  return {marker,config,install,reg,edit,now,grant,revoke,use,send,guide,manage,cmd,
    info:()=>edit(b=>catalog(reg,b,now()))}
}

test('刷新只替换有效目录资源，坏配置不会影响其他工具或冒用宿主工具',t=>{
  const {reg,install,config,info}=setup(t)
  assert.equal(reg.tools.size,1)
  install('local')
  install('buddy')
  install('simulator')
  refreshPrograms(reg)
  assert.equal(reg.tools.get('simulator')?.adapter,simulator)
  assert.equal(reg.tools.size,3)
  writeFileSync(config('local'),'{"private":"不应回显"}')
  refreshPrograms(reg)
  assert.equal(reg.tools.has('local'),false)
  assert.equal(reg.tools.has('buddy'),true)
  assert.match(info().warnings.join(),/跳过 2/)
  assert.doesNotMatch(JSON.stringify(info()),/不应回显/)
  rmSync(config('simulator'))
  rmSync(config('buddy'))
  install()
  refreshPrograms(reg)
  assert.equal(reg.tools.has('buddy'),false)
  assert.equal(reg.tools.has('local'),true)
  assert.equal(reg.programWarning,undefined)
})

test('工具可不设宿主日限额，岗位额度仍计次，完整说明可按需阅读',async t=>{
  const {reg,install,grant,send,use,edit,info,now,guide}=setup(t)
  install()
  refreshPrograms(reg)
  grant(1)
  const tool=()=>info().tools.find(x=>x.id==='local')!
  assert.equal(tool().dailyLimit,null)
  assert.equal(tool().remaining,null)
  assert.equal(tool().guide,guide)
  const brief=edit(b=>catalog(reg,b,now(),'commander')).tools.find(x=>x.id==='local')!
  assert.ok(brief.guideTruncated)
  assert.doesNotMatch(brief.guide!,/仅详情展示/)
  assert.equal((await send(use())).output?.trim(),'v1')
  assert.equal((use() as Receipt).code,'role_limit')
  assert.equal(tool().used,1)
  assert.equal(info().grants[0].remaining,0)
})

test('替换同名程序阻断旧授权和待发委托，新程序重授权才可运行',async t=>{
  const {marker,reg,install,grant,send,use,edit,info}=setup(t)
  install()
  refreshPrograms(reg)
  grant()
  const job=use()
  install('local','v2',2)
  const result=await send(job)
  assert.equal(result.status,'denied')
  assert.equal(edit(b=>b.resources!.ledger.find(r=>r.id===result.id)!.units),0)
  assert.equal(existsSync(marker),false)
  assert.equal(info().grants.length,0)
  assert.equal((use() as Receipt).code,'grant_stale')
  assert.throws(()=>grant(3),/岗位限额/)
  grant(2)
  assert.equal((await send(use())).output?.trim(),'v2')
})

test('撤销后重授同名程序、卸载资源都会终止旧预留，旧实例授权需要重新核对',async t=>{
  const {marker,reg,install,config,grant,revoke,send,use,edit}=setup(t)
  install()
  refreshPrograms(reg)
  grant()
  edit(b=>{ delete b.resources!.grants[0].fingerprint })
  assert.equal((use() as Receipt).code,'grant_stale')
  grant()
  const old=use()
  revoke()
  grant()
  assert.equal((await send(old)).status,'denied')
  const next=use()
  rmSync(config('local'))
  assert.equal((await send(next)).status,'denied')
  assert.equal(existsSync(marker),false)
  assert.equal(edit(b=>b.resources!.ledger.reduce((sum,row)=>sum+row.units,0)),0)
})

test('受管资源只有登记版本可用，停用期间撤回授权并阻止预留启动',async t=>{
  const {reg,install,grant,send,use,info,manage,marker}=setup(t)
  install()
  refreshPrograms(reg)
  const id='已核对'
  manage({op:'register',id,resource:'local'})
  grant()
  const old=use()
  manage({op:'retire',id,version:1,reason:'不再使用'})
  assert.deepEqual(info().grants,[])
  assert.equal((await send(old)).status,'denied')
  assert.equal(existsSync(marker),false)
  assert.equal(info().tools.find(t=>t.id==='local')?.status,'disabled')
  assert.equal((use() as Receipt).code,'capability_disabled')
  assert.throws(()=>grant(),/停用/)
  manage({op:'register',id,version:2})
  install('local','更新后的程序')
  refreshPrograms(reg)
  assert.throws(()=>grant(),/配置有变/)
  manage({op:'register',id,version:3})
  grant()
  assert.equal((await send(use())).output?.trim(),'更新后的程序')
})

test('宿主注入工具保留原有授权动作，显式停用后不能改名绕过',t=>{
  const {cmd,manage,info}=setup(t)
  const grant=()=>cmd('grant','commander','simulator','measure','1')
  grant()
  assert.equal(info().grants.length,1)
  manage({op:'retire',id:'resource:simulator',version:0,reason:'停用演示'})
  assert.throws(grant,/停用/)
  assert.throws(()=>manage({op:'register',id:'other',resource:'simulator'}),/独立的能力记录/)
  assert.equal(info().tools[0].status,'disabled')
  assert.equal(info().grants.length,0)
})
