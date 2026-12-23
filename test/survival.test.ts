import { test, type TestContext } from 'node:test'
import { incidentArchive } from '../src/incidents.ts'
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { existsSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { change, type Board } from '../src/board.ts'
import { source, type SourceRequest } from '../src/source.ts'
import { transact } from '../src/store.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { catalog } from '../src/resources/gateway.ts'
import { diskView } from '../src/resources/disk.ts'
import { openVault } from '../survival/vault.mjs'

const page='local:memory'
const entry="  const work = args.includes('--work')"
function lab(t:TestContext, repair=false) {
  const tmp=mkdtempSync(join(tmpdir(),'walle-drill-'))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=realpathSync(freshProject(tmp))
  const vault=join(root,'.walle','rescue')
  const edit=<T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const step=(...a:(string|number)[])=>edit(b=>change(b,a.map(String),Date.now()) as any)
  const sid=step('join','commander','local','offline').session.id
  const cmd=(...args:(string|number)[])=>step('as',sid,...args)
  cmd('boot','off')
  if (!repair) cmd('limit',0)
  cmd('create','engineer','改版协作')
  cmd('contract','engineer',0,'evolve','commander','协作维护')
  cmd('for','engineer','limit',0)
  step('leave',sid)
  const env:NodeJS.ProcessEnv={WALLE_SELF_EDIT:'1',WALLE_CHAT_MODEL:'lab',WALLE_CHAT_URL:'https://example.invalid/chat',
    WALLE_REPAIR:repair?'1':'0',WALLE_CHAT_DAILY_LIMIT:'1'}
  const run=(...args:string[])=>spawnSync(process.execPath,['guard.mjs',...(args.length?args:['--work','--once'])],
    {cwd:root,env,timeout:25_000,killSignal:'SIGKILL',encoding:'utf8'})
  const guard=(...args:string[])=>{
    const result=run(...args)
    assert.equal(result.status,0,result.stderr)
    return result
  }
  const state=()=>JSON.parse(readFileSync(join(vault,'state.json'),'utf8'))
  const base=()=>existsSync(join(vault,'active')) ? join(vault,state().active) : root
  const revise=(req:SourceRequest,role='commander')=>edit(b=>source(b,role,req,base()))
  const version=()=>edit(b=>b.draft?.version??0)
  const publish=()=>{revise({op:'publish',version:version(),reason:'验证协作修改'}); guard()}
  const builds=()=>readdirSync(vault).filter(x=>x.startsWith('build-'))
  const initialFault=(fault:string)=>{
    const file=join(root,'watchdog.ts')
    writeFileSync(file,readFileSync(file,'utf8').replace(entry,fault+'\n'+entry))
  }
  return {root,vault,env,run,guard,step,edit,state,base,revise,version,publish,builds,initialFault}
}

test('两席并发改版，合并后的运行时故障回到最近健康版，指挥官读到磁盘和故障后继续工作',async t=>{
  const org=lab(t)
  const {root,vault,guard,edit,state,base,revise,version,publish}=org
  guard('checkpoint')
  const factory=state().factory
  revise({op:'patch',version:0,path:'src/accepted.ts',after:'export const keep=true'})
  publish()
  guard()
  const good=state().stable
  assert.notEqual(good,factory)
  assert.equal(good,state().active)
  const actions=[
    {role:'commander',path:'src/scheduler.ts',before:'export const pollInterval = 250',
      after:"export const pollInterval = process.env.WALLE_CHAT_MODEL==='lab' ? 0 : 250"},
    {role:'engineer',path:'watchdog.ts',before:entry,after:entry+"\n  if (work && !pollInterval) throw new RangeError('incompatible interval')"},
  ]
  // 两个真实 Node 进程基于同一个草稿版本写入，失败的一席重读后再提交。
  const write="import {source} from './src/source.ts'; import {transact} from './src/store.ts';"+
    "const [root,base,version,data]=process.argv.slice(1), {role,...args}=JSON.parse(data);"+
    "try{transact(root,'local:memory',b=>source(b,role,{...args,version:Number(version),op:'patch'},base));console.log('ok')}catch(e){console.log(e.message)}"
  const results=await Promise.all(actions.map(async a=>(await promisify(execFile)(process.execPath,
    ['--input-type=module','-e',write,root,base(),String(version()),JSON.stringify(a)],{cwd:root,env:{}})).stdout.trim()))
  assert.deepEqual([...results].sort(),['ok','草稿已提交或版本变化。'])
  const {role,...args}=actions[results.indexOf('草稿已提交或版本变化。')]
  revise({...args,op:'patch',version:version()},role)
  assert.equal(org.builds().length,2)
  publish()
  const bad=state().active
  assert.notEqual(bad,good)
  const memory=join(root,'memory','organization','knowledge.md')
  const prior=readFileSync(memory,'utf8')
  // 正常班次还留着一张工单。崩溃前恢复指挥官的额度，回退后无需再次启动。
  const sid=org.step('join','commander','local','offline').session.id
  org.step('as',sid,'task','核实真实回执','保留旧任务','engineer')
  org.step('as',sid,'limit','off')
  org.step('leave',sid)
  const cards=edit(b=>b.cards)
  const mock=join(root,'on-recovery.mjs')
  org.env.NODE_OPTIONS='--import='+mock
  writeFileSync(mock,[
    'globalThis.fetch=async (url,opts)=>{',
    'const v=JSON.parse(JSON.parse(opts.body).messages[1].content);',
    'const expected='+JSON.stringify(good)+';',
    "if (v.role!=='commander' || !v.inbox.some(n=>n.cause==='repair:host') ||",
    "    !(v.resources.disk.usedBytes.recovery>0) || v.resources.disk.recovery.active!==expected ||",
    "    !process.argv[2].endsWith(expected)) throw Error('wrong version or missing feedback');",
    "return Response.json({choices:[{message:{content:'已核实回退，继续工作'},finish_reason:'stop'}],usage:{prompt_tokens:25,completion_tokens:10,total_tokens:35}})}"
  ].join('\n'))
  const crashed=guard()
  assert.match(crashed.stderr,/RangeError/)
  assert.equal(state().active,good)
  assert.equal(state().failed,bad)
  const incident=edit(b=>incidentArchive(root,b).entries![0])
  assert.equal(incident.build,bad)
  const details=edit(b=>incidentArchive(root,b,incident.id).text!)
  assert.match(details,/incompatible interval/)
  assert.match(details,/pollInterval = 250/)
  assert.throws(()=>edit(b=>incidentArchive(root,b,'..')), /未找到故障/)
  assert.ok(existsSync(join(vault,good,'src/accepted.ts')))
  assert.equal(readFileSync(memory,'utf8'),prior)
  const board=edit(b=>b)
  assert.equal(board.releases?.at(-1)?.status,'rolled_back')
  assert.equal(new Set(Object.values(board.releases!.at(-1)!.authors!).flat()).size,2)
  assert.deepEqual(board.cards,cards)
  assert.equal(board.inbox.some(n=>n.cause==='repair:host'),false)
  assert.equal(board.budget?.calls,1)
  assert.equal(board.resources?.ledger.at(-1)?.workStatus,'saved')
  assert.equal(board.resources?.ledger.at(-1)?.usage?.input,25)
  assert.equal(catalog(createRegistry({root}),board,Date.now(),'engineer').disk,undefined)
})

test('重复检查点和普通巡检不积累副本，连续健康发布滚动清理，指挥官可调整额外保留数',t=>{
  const {guard,builds,state,revise,version,publish,base,root}=lab(t)
  guard('checkpoint')
  guard('checkpoint')
  guard()
  assert.equal(builds().length,1)
  const factory=state().factory
  assert.throws(()=>revise({op:'retain',keep:1},'engineer'))
  revise({op:'retain',keep:1})
  for (let i=1;i<=4;i++) {
    revise({op:'patch',version:version(),path:'src/round.ts',before:i===1?undefined:'export const n='+(i-1),after:'export const n='+i})
    publish()
    guard()
  }
  assert.equal(builds().length,4)
  assert.equal(state().extra.length,1)
  revise({op:'retain',keep:0})
  guard()
  assert.deepEqual(builds().sort(),[factory,state().previous,state().stable].sort())
  assert.equal(readFileSync(join(base(),'src/round.ts'),'utf8'),'export const n=4')
  assert.ok(diskView(root,Date.now()+3600_001).volumeGrowthBytesPerDay!=null)
  const lock=openVault(root)
  try { assert.throws(()=>openVault(root),/已有守护/) } finally { lock.close() }
})

test('回退链全部失败后单轮维修工只修复故障副本，走共享账本，原代码、目标和密钥不进入提示',t=>{
  const {guard,env,root,initialFault,state,step,edit,base}=lab(t,true)
  const bad="  if (process.env.WALLE_CHAT_MODEL==='lab') throw new TypeError('offline fault')"
  initialFault(bad)
  step('direction','private-goal','价值','资源','风险','不改变')
  const mock=join(root,'stub.mjs')
  env.WALLE_CHAT_KEY='mock-secret'
  env.NODE_OPTIONS='--import='+mock
  writeFileSync(mock,[
    'globalThis.fetch=async (url,opts)=>{',
    "const data=JSON.parse(opts.body); const {path,excerpt}=JSON.parse(data.messages[1].content);",
    "if(url!=='https://example.invalid/chat'|| data.tools || path!=='watchdog.ts'|| /private-goal|mock-secret/.test(opts.body)) throw Error('invalid context');",
    'const before='+JSON.stringify(bad)+'; if(!excerpt.includes(before)) throw Error();',
    "return Response.json({choices:[{message:{content:JSON.stringify({before,after:'  // fixed'})},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}})}"
  ].join('\n'))
  guard('checkpoint')
  const restarted=guard()
  assert.match(restarted.stderr,/维修工候选通过/)
  assert.equal(state().active,state().stable)
  assert.notEqual(state().stable,state().factory)
  assert.ok(readFileSync(join(root,'watchdog.ts'),'utf8').includes(bad))
  assert.ok(!readFileSync(join(base(),'watchdog.ts'),'utf8').includes(bad))
  guard()
  const board=edit(b=>b)
  assert.equal(board.direction?.goal,'private-goal')
  assert.equal(board.budget?.calls,1)
  const row=board.resources?.ledger.at(-1)
  assert.equal(row?.capability,'repair')
  assert.equal(row?.usage?.input,100)
  assert.equal(row?.status,'ok')
  assert.doesNotMatch(JSON.stringify(state()),/mock-secret|private-goal/)
})

test('常驻服务发现调度假死，切回健康版后空闲心跳持续，人工停机不复活',async t=>{
  const {root,env,guard,state,revise,publish}=lab(t)
  guard('checkpoint')
  const initial=state().stable
  revise({op:'patch',version:0,path:'watchdog.ts',before:entry,
    after:entry+"\n  if (!args.includes('--once')) await new Promise(resolve=>setTimeout(resolve,60000))"})
  publish()
  const bad=state().active
  const child=spawn(process.execPath,['guard.mjs','--work'],{
    cwd:root,env:{...env,WALLE_HEALTH_TIMEOUT_MS:'2500'},stdio:['ignore','pipe','pipe']
  })
  let output=''
  child.stdout.on('data',data=>output+=data)
  child.stderr.on('data',data=>output+=data)
  const exited=once(child,'exit')
  try {
    const until=Date.now()+16_000
    while (!output.includes('"requests"') && Date.now()<until && child.exitCode===null) await sleep(100)
    assert.match(output,/"requests"/)
    assert.ok(state().events.some((x:any)=>x.build===bad && x.kindOfFault==='heartbeat_timeout'))
    assert.equal(state().active,initial)
    await sleep(2800)
    assert.equal(child.exitCode,null,output)
    child.kill('SIGTERM')
    assert.equal((await exited)[0],0)
    assert.equal(state().events.filter((x:any)=>x.kind==='fault').length,1)
  } finally { if (child.exitCode===null) child.kill('SIGKILL') }
})

test('运行指针损坏自动修复，看板损坏也能切换代码，绝不覆盖原数据或绕开额度',t=>{
  const {root,guard,run,env,vault,state,revise,publish}=lab(t)
  guard('checkpoint')
  const good=state().stable
  revise({op:'patch',version:0,path:'src/version.ts',after:'export const ver=1'})
  publish()
  const name=state().active
  writeFileSync(join(vault,'active'),'../bad')
  guard()
  assert.equal(readFileSync(join(vault,'active'),'utf8'),name)
  const file=join(root,'.walle','board.sqlite')
  const broken=Buffer.alloc(8192,78)
  writeFileSync(file,broken)
  env.WALLE_REPAIR='1'
  const failed=run()
  assert.equal(failed.status,1)
  assert.equal(state().active,good)
  assert.ok(state().events.some((x:any)=>x.kind==='rollback' && x.build===good))
  assert.equal(state().events.some((x:any)=>x.kind==='repair_attempt'),false)
  assert.deepEqual(readFileSync(file),broken)
})

test('停机不发维修请求，错误补丁不生效，重启不为相同故障再次付费',t=>{
  const {env,root,guard,run,initialFault,step,edit,state,builds}=lab(t,true)
  const bad="  if (process.env.WALLE_CHAT_MODEL==='lab') throw new Error('fault')"
  initialFault(bad)
  const mock=join(root,'bad-repair.mjs')
  env.NODE_OPTIONS='--import='+mock
  writeFileSync(mock,"globalThis.fetch=async()=>Response.json({choices:[{message:{content:JSON.stringify({before:"+JSON.stringify(bad)+",after:'bad syntax ('})},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:2}})")
  guard('checkpoint')
  step('stop')
  assert.equal(run().status,1)
  assert.equal(edit(b=>b.budget),undefined)
  assert.equal(state().events.some((e:any)=>e.kind==='repair_attempt'),false)
  step('resume')
  assert.equal(run().status,1)
  assert.equal(edit(b=>b.budget?.calls),1)
  assert.equal(builds().length,1)
  assert.ok(state().events.some((e:any)=>e.kind==='repair_rejected'))
  delete env.WALLE_CHAT_DAILY_LIMIT
  assert.equal(run().status,1)
  assert.equal(edit(b=>b.budget?.calls),1)
})

test('改版尝试写入守护文件或提前返回均回退，守护入口不被覆盖',t=>{
  const {root,guard,state,revise,version,publish}=lab(t)
  guard('checkpoint')
  const stable=state().stable
  const file=join(root,'guard.mjs')
  const original=readFileSync(file)
  for (const action of [
    "(await import('node:fs')).writeFileSync(join(root,'guard.mjs'),'broken')",
    'return'
  ]) {
    revise({op:'patch',path:'watchdog.ts',version:version(),before:entry,
      after:entry+"\n  if (process.env.WALLE_CHAT_MODEL==='lab') "+action})
    publish()
    const candidate=state().active
    assert.notEqual(candidate,stable)
    guard()
    assert.equal(state().failed,candidate)
    assert.equal(state().active,stable)
    assert.deepEqual(readFileSync(file),original)
  }
})
