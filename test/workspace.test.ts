import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspace, WorkspaceError, type WorkspaceRequest } from '../src/workspace.ts'
import { diskView } from '../src/resources/disk.ts'
import { launch } from '../survival/runtime.mjs'

const at=Date.parse('2026-12-01T01:02:03.000Z')
const api=new URL('../src/workspace.ts',import.meta.url).href
function team(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'walle-ww-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const run=(req:WorkspaceRequest,actor='M02')=>workspace(root,req,actor,at) as any
  return {root,run}
}

test('组织自建目录、检索中文正文、迁移目录和文稿，历史与磁盘统计独立于看板', t=>{
  const {root,run}=team(t)
  assert.deepEqual(run({op:'list'}).entries,[])
  assert.ok(!existsSync(join(root,'workspace')))
  assert.ok(!existsSync(join(root,'.walle')))
  const folder='项目/协作'
  const empty=run({op:'mkdir',path:folder})
  const file=run({op:'write',path:folder+'/复核.md',text:'# 复核\n先对照甲方回执。'},'M05')
  assert.equal(run({op:'search',query:'甲方'}).entries[0].path,file.path)
  assert.equal(run({op:'search',path:'项目',query:'复核'}).entries[0].kind,'file')
  assert.throws(()=>run({op:'remove',path:folder,revision:empty.revision}),/空目录/)
  const list=run({op:'list',path:folder})
  const moved=run({op:'move',path:folder,to:'知识/交付',revision:list.revision})
  assert.ok(!existsSync(join(root,'workspace',folder)))
  const dest=moved.path+'/复核.md'
  const draft=run({op:'read',path:dest})
  const done=run({op:'move',path:dest,to:'新手指南.md',revision:draft.revision})
  assert.equal(run({op:'read',path:done.path}).text,draft.text)
  assert.equal(run({op:'history',path:done.path}).entries[0].path,dest)
  const remove=run({op:'list',path:moved.path})
  run({op:'remove',path:moved.path,revision:remove.revision})
  assert.ok(!existsSync(join(root,'workspace',moved.path)))
  assert.ok(!existsSync(join(root,'.walle/board.sqlite')))
  assert.ok(diskView(root).usedBytes!.workspace>0)
})

test('旧稿、移除和恢复跨会话保留，恢复到使用中的路径不会覆盖新文稿',t=>{
  const {root,run}=team(t)
  const path='日志/反馈.txt'
  const first=run({op:'write',path,text:'原始反馈'},'M11')
  assert.throws(()=>run({op:'write',path,text:'误写'}),/版本冲突/)
  const second=run({op:'write',path,text:'修改后',revision:first.revision},'M12')
  assert.throws(()=>run({op:'write',path,text:'再次误写',revision:first.revision}),/版本冲突/)
  assert.throws(()=>run({op:'remove',path,revision:first.revision}),/版本冲突/)
  assert.throws(()=>run({op:'restore',path,revision:first.revision}),/不能覆盖/)
  run({op:'remove',path,revision:second.revision})
  assert.ok(!existsSync(join(root,'workspace',path)))
  assert.equal(run({op:'read',path,revision:first.revision}).text,'原始反馈')
  const history=run({op:'history',path}).entries
  assert.deepEqual(history.map((r:any)=>r.actor),['M02','M12','M11'])
  assert.deepEqual(history.map((r:any)=>r.status),['done','done','done'])
  assert.equal(history[1].previous,first.revision)
  assert.throws(()=>run({op:'restore',path:'无关路径',revision:first.revision}),/没有可验证/)
  run({op:'restore',path,revision:second.revision})
  run({op:'restore',path,revision:first.revision,to:'另一份.txt'})
  assert.equal(run({op:'read',path}).text,'修改后')
  assert.equal(run({op:'read',path:'另一份.txt'}).text,'原始反馈')
  assert.throws(()=>run({op:'move',path,to:'另一份.txt',revision:second.revision}),/不能覆盖/)
})

test('工作区目录、全文检索、版本历史与长文本可以分页读取，多字节字符不拆开',t=>{
  const {run}=team(t)
  const text='甲'.repeat(3999)+'🌱'+'乙'.repeat(4600)
  const path='长文本.md'
  run({op:'write',path,text})
  let data='',offset=0
  do {
    const page=run({op:'read',path,offset})
    assert.ok(page.text.isWellFormed())
    data+=page.text
    offset=page.next
  } while (offset!==undefined)
  assert.equal(data,text)
  for (let i=0;i<21;i++) run({op:'write',path:'文稿'+i,text:'已核实'})
  for (const op of ['list','search','history'] as const) {
    const page=run({op,query:'核实'})
    assert.equal(page.entries.length,20)
    const page2=run({op,query:'核实',offset:page.next})
    assert.equal(page2.entries.length,op==='search'?1:2)
    assert.equal(page2.next,undefined)
    assert.equal(new Set([...page.entries,...page2.entries].map(r=>r.path)).size,op==='search'?21:22)
  }
})

test('工作区拒绝越界、链接及非文本，不从列表和搜索泄露链接文件内容', t=>{
  const {root,run}=team(t)
  const path=join(root,'workspace')
  for (const bad of ['','../a','x/../a','x//a','./a','/absolute','C:\\secret','a\0b']) {
    assert.throws(()=>run({op:'write',path:bad,text:'x'}),WorkspaceError)
  }
  mkdirSync(path)
  const outside=join(root,'outside')
  mkdirSync(outside)
  writeFileSync(join(outside,'private'),'敏感原件')
  symlinkSync(outside,join(path,'alias'),'dir')
  linkSync(join(outside,'private'),join(path,'copy'))
  assert.throws(()=>run({op:'read',path:'alias/private'}),/链接/)
  assert.throws(()=>run({op:'write',path:'alias/wrong',text:'x'}),/链接/)
  assert.throws(()=>run({op:'read',path:'copy'}),/链接/)
  assert.deepEqual(run({op:'list'}).entries,[])
  assert.deepEqual(run({op:'search',query:'敏感原件'}).entries,[])
  assert.throws(()=>run({op:'write',path:'invalid',text:'a\0b'}),/文本/)
  assert.throws(()=>run({op:'write',path:'large',text:'a'.repeat(1024*1024+1)}),/文本/)
  assert.equal(readFileSync(join(outside,'private'),'utf8'),'敏感原件')
  assert.ok(!existsSync(join(outside,'wrong')))
})

test('两个独立岗位并发提交相同版本，只接受一个，未采纳的改动不会冒充历史事实',async t=>{
  const {root,run}=team(t)
  const path='公共.md'
  const {revision}=run({op:'write',path,text:'初稿'})
  const store=new URL('../src/store.ts',import.meta.url).href
  const script=`
    import {transact} from ${JSON.stringify(store)}
    import {workspace} from ${JSON.stringify(api)}
    const actor=process.argv[1]
    try {transact(process.cwd(),'local:memory',()=>workspace(process.cwd(),{op:'write',path:'公共.md',text:actor,revision:'${revision}'},actor,Date.now()));console.log('accepted')}
    catch(e){if(!e.message.includes('版本冲突')) throw e; console.log('conflict')}
  `
  const answers=await Promise.all(['M03','M04'].map(actor=>promisify(execFile)(process.execPath,
    ['--input-type=module','-e',script,actor],{cwd:root,env:{},timeout:10000})))
  assert.deepEqual(answers.map(p=>p.stdout.trim()).sort(),['accepted','conflict'])
  const {entries}=run({op:'history',path})
  assert.equal(entries.length,2)
  assert.equal(entries[0].actor,run({op:'read',path}).text)
})

test('守护进程启用自主改版时可从零创建和更新共享文件，其他安装文件仍不可写',async t=>{
  const {root,run}=team(t)
  mkdirSync(join(root,'.walle'))
  writeFileSync(join(root,'watchdog.ts'),`
    import {workspace} from ${JSON.stringify(api)}
    import {writeFileSync} from 'node:fs'
    export async function main(args,root,edit,health) {
      const path='应用/草稿.md'
      const {revision}=workspace(root,{op:'write',path,text:'第一版'},'M02',Date.now())
      workspace(root,{op:'write',path,revision,text:'第二版'},'M03',Date.now())
      try { writeFileSync(root+'/unsafe','denied') }
      catch(err) { if(err.code!=='ERR_ACCESS_DENIED') throw err }
      health('cycle')
    }
  `)
  const out=await launch(root,root,['--once'],true,()=>{},new AbortController().signal)
  assert.equal(out.done,true)
  assert.equal(run({op:'read',path:'应用/草稿.md'}).text,'第二版')
  assert.ok(!existsSync(join(root,'unsafe')))
})

test('按版本追加长文，拒绝并发旧版本，不改变换行或历史原文',t=>{
  const {run}=team(t)
  const path='观察.md', text='一'.repeat(7000), delta='\n第二次观察\n'+'二'.repeat(5000)
  const {revision}=run({op:'write',path,text})
  const newer=run({op:'append',path,text:delta,revision})
  assert.throws(()=>run({op:'append',path,text:'旧会话追加',revision}),/版本冲突/)
  assert.throws(()=>run({op:'append',path,text:delta}),/版本冲突/)
  assert.equal(run({op:'read',path,offset:6999,revision}).text,'一')
  assert.equal(run({op:'read',path,offset:7000}).text,delta.slice(0,4000))
  const row=run({op:'history',path}).entries[0]
  assert.equal(row.op,'append')
  assert.equal(row.previous,revision)
  assert.equal(row.revision,newer.revision)
})

test('变更在文件落盘后未能确认，历史保留未决状态和原稿，原件损坏时拒绝继续覆盖',t=>{
  const {run,root}=team(t)
  const path='订单.md'
  const {revision}=run({op:'write',path,text:'原稿'})
  const db=new DatabaseSync(join(root,'.walle/workspace.sqlite'))
  try {
    db.exec("CREATE TRIGGER test_fail BEFORE UPDATE ON changes BEGIN SELECT RAISE(ABORT,'failed'); END;")
    assert.throws(()=>run({op:'write',path,text:'新稿',revision}),/未确认/)
    db.exec('DROP TRIGGER test_fail')
    const row=run({op:'history',path}).entries[0]
    assert.equal(row.status,'pending')
    assert.equal(run({op:'read',path,revision}).text,'原稿')
    assert.equal(run({op:'read',path}).text,'新稿')
    db.prepare('UPDATE versions SET body=? WHERE revision=?').run('损坏的版本',row.revision)
    assert.throws(()=>run({op:'remove',path,revision:row.revision}),/旧稿校验/)
    assert.equal(run({op:'read',path}).text,'新稿')
  } finally { db.close() }
})
