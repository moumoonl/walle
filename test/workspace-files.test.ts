import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { publishFiles, workspace, workspacePath, WorkspaceConflict, WorkspaceError, type WorkspaceRequest } from '../src/workspace.ts'

const now=Date.parse('2026-12-01T00:00:00Z')
function setup(t:TestContext) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'walle-files-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const dir=join(root,'workspace'),live=join(root,'.walle')
  const stage=join(live,'workspace-staging','local')
  mkdirSync(stage,{recursive:true})
  mkdirSync(dir)
  const run=(req:WorkspaceRequest)=>workspace(root,req,'worker',now) as any
  let n=0
  function output(path:string,data:Buffer) {
    const staged=join(stage,String(n++))
    writeFileSync(staged,data)
    return {path,staged,bytes:data.length,revision:createHash('sha256').update(data).digest('hex')}
  }
  const publish=(...files:ReturnType<typeof output>[])=>publishFiles(root,files,'publisher',now,'request-7')
  return {root,dir,live,run,output,publish}
}

test('一次交付多份材料，数据不进工作区索引，按字节预览大文本时保持 UTF-8 边界',t=>{
  const {dir,live,run,output,publish}=setup(t)
  const path='自定目录/导出.csv', bytes=Buffer.from('甲'.repeat(1333)+'🌱'+'已检查'.repeat(240000))
  const csv=output(path,bytes),bin=output('音频.ogg',Buffer.from([0,1,2,255]))
  publish(csv,bin)
  assert.equal(existsSync(csv.staged),false)
  assert.deepEqual(readFileSync(join(dir,path)),bytes)
  assert.deepEqual(run({op:'stat',path}),{path,bytes:csv.bytes,revision:csv.revision,extension:'csv'})
  assert.throws(()=>run({op:'read',path}),/preview/)
  const preview=run({op:'preview',path})
  assert.equal(preview.next,3999)
  assert.equal(preview.text,'甲'.repeat(1333))
  assert.ok(run({op:'preview',path,offset:preview.next}).text.startsWith('🌱已检查'))
  assert.throws(()=>run({op:'preview',path,offset:4000}),/字符边界/)
  assert.equal(run({op:'preview',path,offset:bytes.length-9}).text,'已检查')
  assert.throws(()=>run({op:'preview',path:bin.path}),/工具/)
  const {entries}=run({op:'history'})
  assert.equal(entries.length,2)
  assert.ok(entries.every((e:any)=>e.actor==='publisher' && e.op==='publish' && e.status==='done' && e.requestId==='request-7'))
  assert.equal(existsSync(join(live,'workspace-files')),false)
  assert.ok(!readFileSync(join(live,'workspace.sqlite')).includes('已检查'))
})

test('大文件可移动、校验、按内容去重归档与恢复，损坏的原件不能覆盖工作文件',t=>{
  const {dir,live,run,output,publish}=setup(t)
  const data=Buffer.alloc(2*1024*1024+5,255)
  const file=output('原件.mp4',data)
  publish(file)
  const {path,revision}=file
  assert.throws(()=>run({op:'move',path,to:'新目录/副本',revision:'旧版本'}),/版本冲突/)
  const moved=run({op:'move',path,to:'新目录/副本',revision})
  assert.equal(existsSync(join(dir,path)),false)
  assert.equal(run({op:'stat',path:moved.path}).revision,revision)
  assert.equal(existsSync(join(live,'workspace-files')),false)
  run({op:'restore',path,revision})
  assert.deepEqual(readFileSync(join(dir,path)),data)
  run({op:'remove',path:moved.path,revision})
  run({op:'remove',path,revision})
  const archive=join(live,'workspace-files')
  assert.deepEqual(readdirSync(archive),[revision])
  assert.throws(()=>run({op:'restore',path:'其他',revision}),/没有可验证/)
  run({op:'restore',path,revision,to:'核验.bin'})
  assert.deepEqual(readFileSync(join(dir,'核验.bin')),data)
  writeFileSync(join(archive,revision),'原件已损坏')
  assert.throws(()=>run({op:'restore',path,revision}),/校验/)
  assert.equal(existsSync(join(dir,path)),false)
  assert.throws(()=>run({op:'remove',path:'核验.bin',revision}),/校验/)
  assert.deepEqual(readFileSync(join(dir,'核验.bin')),data)
})

test('小二进制和空文件也可登记、移除和恢复，兼容升级前的工作区历史表',t=>{
  const {dir,live,run,output,publish}=setup(t)
  const db=new DatabaseSync(join(live,'workspace.sqlite'))
  db.exec("CREATE TABLE changes(id INTEGER PRIMARY KEY,at TEXT,actor TEXT,op TEXT,path TEXT,destination TEXT,previous TEXT,revision TEXT,status TEXT); INSERT INTO changes(actor,op,status,path) VALUES('old','mkdir','done','原目录')")
  db.close()
  for (const data of [Buffer.from([0,0xff]),Buffer.alloc(0)]) {
    const f=output('附件',data)
    publish(f)
    assert.equal(run({op:'stat',path:f.path}).bytes,data.length)
    run({op:'remove',path:f.path,revision:f.revision})
    run({op:'restore',path:f.path,revision:f.revision,to:'恢复'+f.bytes})
    assert.deepEqual(readFileSync(join(dir,'恢复'+f.bytes)),data)
  }
  assert.equal(run({op:'history'}).entries.at(-1).actor,'old')
})

test('批量交付拒绝路径冲突、链接、越界输入、特殊暂存位置和不一致的元数据',t=>{
  const {root,dir,output,publish}=setup(t)
  const first=output('新结果',Buffer.from('新'))
  const second=output('原文',Buffer.from('副本'))
  writeFileSync(join(dir,'原文'),'保留')
  assert.throws(()=>publish(first,second),WorkspaceConflict)
  assert.equal(readFileSync(join(dir,'原文'),'utf8'),'保留')
  assert.throws(()=>publish(first,{...second,path:'新结果/嵌套'}),WorkspaceConflict)
  assert.throws(()=>publish(first,{...second,path:'新结果'}),WorkspaceConflict)
  assert.throws(()=>publish({...first,path:'../逃逸'}),WorkspaceError)
  assert.throws(()=>publish({...first,staged:join(dir,'原文')}),WorkspaceError)
  assert.throws(()=>publish({...first,bytes:9}),WorkspaceError)
  symlinkSync(root,join(dir,'链接'),'dir')
  assert.throws(()=>workspacePath(root,'链接/逃逸'),WorkspaceError)
  assert.throws(()=>publish({...first,path:'链接/逃逸'}),WorkspaceError)
  linkSync(first.staged,join(dir,'硬链接'))
  assert.throws(()=>workspacePath(root,'硬链接'),WorkspaceError)
  assert.throws(()=>publish(first),WorkspaceError)
  assert.equal(existsSync(join(dir,'新结果')),false)
})

test('提交回执前出错，整批撤回并保留未决记录，其他交付不受影响',t=>{
  const {dir,live,run,output,publish}=setup(t)
  publish(output('其他交付',Buffer.from('已有成果')))
  const db=new DatabaseSync(join(live,'workspace.sqlite'))
  db.exec("CREATE TRIGGER fail_updates BEFORE UPDATE ON changes BEGIN SELECT RAISE(ABORT,'failed'); END;")
  db.close()
  assert.throws(()=>publish(output('分组/甲',Buffer.from('1')),output('乙',Buffer.from('2'))),/未确认/)
  assert.deepEqual(readdirSync(dir),['其他交付'])
  assert.deepEqual(run({op:'history'}).entries.map((e:any)=>e.status),['pending','pending','done'])
})

test('自改版守护子进程可交付和恢复二进制，不能用临时目录越权写入凭据',async t=>{
  const {root,dir}=setup(t)
  const source=new URL('../src/workspace.ts',import.meta.url).href
  const {launch}=await import('../survival/runtime.mjs')
  writeFileSync(join(root,'watchdog.ts'),`
    import {workspace,publishFiles} from ${JSON.stringify(source)}
    import {writeFileSync,readFileSync} from 'node:fs'
    import {createHash} from 'node:crypto'
    export async function main(args,root,edit,health) {
      const staged=root+'/.walle/workspace-staging/local/0'
      const bytes=Buffer.from([1,0,255])
      writeFileSync(staged,bytes)
      const revision=createHash('sha256').update(bytes).digest('hex')
      const path='交付/结果.bin'
      publishFiles(root,[{path,revision,bytes:bytes.length,staged}],'operator',Date.now(),'job-2')
      workspace(root,{op:'remove',path,revision},'operator',Date.now())
      workspace(root,{op:'restore',path,revision},'operator',Date.now())
      try { writeFileSync(root+'/.walle/credentials','forbidden') }
      catch(err) { if(err.code!=='ERR_ACCESS_DENIED') throw err }
      health('cycle')
    }
  `)
  const result=await launch(root,root,['--once'],true,()=>{},new AbortController().signal)
  assert.equal(result.done,true,JSON.stringify(result))
  assert.deepEqual(readFileSync(join(dir,'交付/结果.bin')),Buffer.from([1,0,255]))
  assert.equal(existsSync(join(root,'.walle','credentials')),false)
})

test('明确给出文件版本和 archive:false 时只记移除事实，已有原件和文稿历史仍在',t=>{
  const {dir,live,run,output,publish}=setup(t)
  const data=Buffer.alloc(1024*1024+5,17)
  const produced=output('候选.mp4',data)
  const {path,revision}=produced
  publish(produced)
  assert.throws(()=>run({op:'remove',path,archive:false}),/revision/)
  assert.throws(()=>run({op:'remove',path,archive:false,revision:'错版'}),/版本冲突/)
  assert.throws(()=>run({op:'remove',path,archive:'false' as any,revision}),/布尔值/)
  const folder=run({op:'mkdir',path:'空目录'})
  assert.throws(()=>run({op:'remove',path:'空目录',revision:folder.revision,archive:false}),/普通文件/)
  assert.ok(existsSync(join(dir,'空目录')))
  run({op:'remove',path,revision,archive:false})
  assert.ok(!existsSync(join(dir,path)))
  assert.ok(!existsSync(join(live,'workspace-files')))
  const row=run({op:'history',path}).entries[0]
  assert.deepEqual([row.actor,row.op,row.revision,row.status],['worker','discard',revision,'done'])
  assert.throws(()=>run({op:'restore',path,revision}),/没有可验证/)
  publish(output(path,data))
  run({op:'remove',path,revision})
  run({op:'restore',path,revision})
  run({op:'remove',path,revision,archive:false})
  assert.deepEqual(readFileSync(join(live,'workspace-files',revision)),data)
  run({op:'restore',path,revision})
  const draft=run({op:'write',path:'方法',text:'应保留的原件'})
  run({op:'remove',path:draft.path,revision:draft.revision,archive:false})
  assert.equal(run({op:'read',path:draft.path,revision:draft.revision}).text,'应保留的原件')
})
