import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { showBoard } from '../src/views.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { principles } from '../survival/foundation.mjs'
import { editable } from '../survival/vault.mjs'
import { roleGuide } from '../src/context.ts'
import { change, emptyBoard } from '../src/board.ts'
import { contextUsage } from '../src/context-usage.ts'
import { fullHistory } from '../src/history.ts'
import { source } from '../src/source.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { record } from '../src/resources/ledger.ts'
import { runtimeFiles } from '../src/instance.ts'

const page='local:memory'
const code=join(import.meta.dirname,'..')
const at=Date.parse('2026-12-19T06:30:00Z')
function temp(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'walle-seed-'))
  t.after(()=>rmSync(root,{force:true,recursive:true}))
  return root
}

function create(root:string,...flags:string[]) {
  const command=spawnSync(process.execPath,[join(code,'walle.ts'),'new',root,'--no-setup',...flags],{encoding:'utf8',env:{}})
  assert.equal(command.status,0,command.stderr)
}

test('共同原则同步到母版文档，每个常驻和动态岗位只加载一次',()=>{
  assert.ok(principles.includes('进化既包括获得新的能力，也包括摆脱不再需要的复杂性。'))
  for (const name of ['AGENTS.md', 'README.md']) {
    const text = readFileSync(join(code,name),'utf8')
    for (const principle of principles) assert.equal(text.split(principle).length,2,name)
  }
  for (const role of ['partner','commander','custom']) {
    const guide=roleGuide(code,role)
    for (const principle of principles) assert.equal(guide.split(principle).length,2)
  }
})

test('普通演化保留程序与岗位的修改空间，共用契约受保护',()=>{
  const b=emptyBoard()
  for (const path of ['AGENTS.md','src/store.ts','src/board.ts','walle.ts']) {
    assert.equal(editable(path),false)
    assert.throws(()=>source(b,'commander',{op:'patch',path,version:0,before:'x',after:'y'},code),/共享契约/)
  }
  assert.equal(editable('src/scheduler.ts'),true)
  assert.equal(editable('roles/commander.md'),true)
  assert.equal(editable('survival/foundation.mjs'),false)
})

test('可从母版生成独立开发副本，日常运行实例仅带运行清单',t=>{
  const base=temp(t),live=join(base,'live'),dev=join(base,'dev')
  create(live)
  create(dev,'--development')
  const intro = readFileSync(join(live,'README.md'),'utf8')
  for (const principle of principles) assert.equal(intro.split(principle).length,2)
  for (const file of runtimeFiles) assert.ok(existsSync(join(live,file)),file)
  for (const name of ['test/foundation.test.ts','demo-agent.ts','docs/cli.md','examples/release-check/check.ts','install.sh','deploy/upgrade.mjs']) {
    assert.ok(existsSync(join(dev,name)),name)
    assert.ok(!existsSync(join(live,name)),name)
  }
  const pkg=JSON.parse(readFileSync(join(live,'package.json'),'utf8'))
  assert.equal(pkg.repository,undefined)
  assert.deepEqual(Object.keys(pkg.scripts),['start','check'])
  assert.ok(!existsSync(join(live,'.walle-id')))
})

test('已登记的组织丢库、串库或清空看板时停止，不能遗忘停机指令或重新出账',async t=>{
  const root=temp(t),other=temp(t)
  const file=join(root,'.walle/board.sqlite')
  transact(root,page,b=>change(b,['stop'],at))
  transact(other,page,()=>{})
  renameSync(file,file+'.bak')
  let requests=0
  const run=()=>workSweep({root,page,start:true,work:async()=>{requests++;return ''}})
  await assert.rejects(run(),/组织身份/)
  assert.ok(!existsSync(file))
  copyFileSync(join(other,'.walle/board.sqlite'),file)
  await assert.rejects(run(),/组织身份/)
  copyFileSync(file+'.bak',file)
  assert.ok(transact(root,page,b=>b.stopped))
  const db=new DatabaseSync(file)
  db.exec('DELETE FROM board')
  db.close()
  await assert.rejects(run(),/组织身份/)
  assert.equal(requests,0)
})

test('受守护的工作班次可以推进提醒，不得改写人的约定和停机开关',t=>{
  const root=temp(t)
  transact(root,page,b=>{
    b.alarms=[{id:1,role:'partner',scheduledBy:'human',purpose:'partner-report',reason:'报备',trigger:{kind:'daily',clock:'09:00',due:at}}]
  })
  const previous=process.env.WALLE_GUARDED
  process.env.WALLE_GUARDED='1'
  try {
    transact(root,page,b=>{const a=b.alarms[0].trigger;if (a.kind==='daily') a.due+=86400000})
    assert.throws(()=>transact(root,page,b=>b.alarms=[]),/报备/)
    assert.throws(()=>transact(root,page,b=>b.paused=true),/停机/)
    assert.throws(()=>transact(root,page,b=>b.operating={maxWorkers:999}),/硬限/)
  } finally {
    if (previous===undefined) delete process.env.WALLE_GUARDED
    else process.env.WALLE_GUARDED=previous
  }
})

test('历史轮换不修改累计消耗、交接顺序和查询结果，当日流水与未结算预留不离开看板',t=>{
  const root=temp(t)
  const count=transact(root,page,b=>{
    for(let i=0;i<600;i++){
      const row=record(b,at+Math.floor(i/300)*86400000,{resource:'llm',role:'partner',member:'M01',
        capability:'work',units:1,status:'ok',code:'ok',usage:{input:5,output:1}})
      ;(b.activity??=[]).push({at:row.at,role:'partner',member:'M01',summary:String(i)})
      ;(b.toolLog??=[]).push({at:row.at,role:'partner',member:'M01',step:1,index:1,run:row.id,ok:true,name:'read_context',summary:String(i)})
    }
    b.resources!.ledger[200].status='reserved'
    return fullHistory(b).ledger
  })
  assert.equal(count.length,600)
  transact(root,page,b=>{
    assert.equal(b.archivedCounts?.ledger,200)
    assert.equal(b.resources!.ledger[0].status,'reserved')
    assert.equal(b.activity?.length,128)
    assert.equal(b.toolLog?.length,128)
    assert.equal(fullHistory(b).activity[0].summary,'0')
    assert.equal(fullHistory(b).toolLog.at(-1)?.summary,'599')
    assert.equal(contextUsage(b).total,3600)
    assert.equal(contextUsage(b).lookups,600)
    b.resources!.ledger[0].status='ok'
  })
  transact(root,page,b=>{
    assert.equal(b.archivedCounts?.ledger,300)
    assert.equal(b.resources!.ledger.length,300)
    assert.equal(contextUsage(b).total,3600)
  })
})

test('生产配置默认不将模拟工具当作现实资源，可显式启用演示',()=>{
  const env={WALLE_CHAT_URL:'https://example.invalid/api',WALLE_CHAT_MODEL:'offline'}
  assert.equal(createRegistry({env}).tools.size,0)
  assert.equal(createRegistry({env:{...env,WALLE_SIMULATOR_DAILY_LIMIT:'2'}}).tools.get('simulator')?.dailyLimit,2)
})

test('孤立的外部请求只提醒指挥官一次，不复发、不假定成功',async t=>{
  const root=join(temp(t),'live')
  create(root)
  transact(root,page,b=>{
    const id=record(b,at-200000,{resource:'external',role:'commander',member:'M02',capability:'run',
      status:'reserved',units:1,code:'in_flight',card:1}).id
    b.cards.push({id:1,rev:1,kind:'task',role:'commander',stage:'ready',criteria:'核实',title:'无回执',pendingResource:id,notes:[]})
    b.sequence=1
  })
  let calls=0
  const run=()=>workSweep({root,page,start:false,now:()=>at,work:async(_system,input)=>{
    assert.match(input,/resource:unknown/)
    calls++
    return JSON.stringify({summary:'需要进一步核实',actions:[],next:[],memory:{}})
  }})
  assert.equal((await run()).saved,1)
  assert.equal((await run()).requests,0)
  assert.equal(calls,1)
  assert.ok(transact(root,page,b=>b.cards[0].pendingResource))
})

test('终端等待反馈能区分明确暂缓和遗漏，返回约定时间和原因',async t=>{
  const root=join(temp(t),'live')
  create(root)
  const until=new Date(Date.now()+3600000).toISOString()
  const response=promisify(execFile)(process.execPath,['walle.ts','feedback','进展怎样','--wait','--json'],
    {cwd:root,env:{},timeout:8000,encoding:'utf8'})
  for (let i=0;i<100;i++) {
    await delay(20)
    const view=transact(root,page,b=>{
      const c=b.cards[0]
      if (!c) return
      const now=Date.now()
      change(b,['join','partner','manual','offline'],now)
      const sid=b.seats.partner.session!.id
      change(b,['as',sid,'defer',String(c.id),String(c.rev),'等待回执',until],now)
      change(b,['leave',sid],now)
      return showBoard(b)
    })
    if (view) { assert.match(view,/暂缓.*等待回执/); break }
  }
  const answer=JSON.parse((await response).stdout)
  assert.equal(answer.status,'deferred')
  assert.equal(answer.until,until)
  assert.equal(answer.reason,'等待回执')
})
