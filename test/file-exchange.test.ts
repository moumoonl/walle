import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash,randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { change, type Board } from '../src/board.ts'
import { transact } from '../src/store.ts'
import { credentialCommand,putCredential } from '../src/credentials.ts'
import { fileInfo } from '../src/file-exchange.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { dispatch } from '../src/resources/dispatch.ts'
import type { PendingProgram, Receipt } from '../src/resources/types.ts'

function setup(t:TestContext, files=true) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'walle-io-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const page='local:memory', now=Date.now
  const dir=join(root,'resources','io'),work=join(root,'workspace'),marker=join(root,'started')
  mkdirSync(dir,{recursive:true})
  mkdirSync(work)
  const source=[
    "const fs=require('node:fs'),task=fs.readFileSync(0,'utf8')",
    "fs.writeFileSync("+JSON.stringify(marker)+",process.cwd())",
    "const {inputs,outputs}=JSON.parse(process.env.WALLE_FILES)",
    "const dest=outputs[0]?.file",
    "if(task==='missing') fs.writeFileSync(dest,'only one')",
    "else if(task==='leak') fs.writeFileSync(dest,'x'.repeat(262140)+process.env.EXAMPLE_KEY)",
    "else if(task==='link') fs.symlinkSync(process.execPath,dest)",
    "else if(task==='hardlink'){fs.writeFileSync('file','test');fs.linkSync('file',dest)}",
    "else if(task==='failure'){fs.writeFileSync(dest,'test');process.exitCode=9}",
    "else if(task==='hang'){fs.writeFileSync(dest,'test');setInterval(()=>{},1000)}",
    "else if(task==='wait'){fs.writeFileSync(dest,'test');setTimeout(()=>{},250)}",
    "else if(task==='copy'){fs.copyFileSync(inputs[0].file,dest);fs.writeFileSync(inputs[0].file,'changed');fs.writeFileSync('extra','ignored')}",
    "else if(task==='echo'){process.stdout.write('file input '+fs.statSync(inputs[0].file).size)}",
    "else for (const {file} of outputs) fs.writeFileSync(file,task)",
  ].join('\n')
  writeFileSync(join(dir,'resource.json'),JSON.stringify({files,name:'交接',command:process.execPath,args:['-e',source],env:['EXAMPLE_KEY']}))
  writeFileSync(join(dir,'RESOURCE.md'),'测试')
  const secret=randomUUID()
  putCredential(root,'io','EXAMPLE_KEY',secret)
  const reg=createRegistry({root})
  const edit=<T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const step=(...args:string[])=>edit(b=>change(b,args,now(),reg))
  step('join','commander','local','test')
  const cmd=(...args:string[])=>step('as',edit(b=>b.seats.commander.session!.id),...args)
  cmd('grant','commander','io','run','shared')
  const send=async(text:string,plan:unknown,signal?:AbortSignal)=>{
    const {id,rev}=cmd('task','检查','实际文件') as {id:number,rev:number}
    const job=cmd('use',String(id),String(rev),'io','run',text,JSON.stringify(plan)) as PendingProgram|Receipt
    return 'pending' in job ? dispatch(root,page,job,now,false,signal) : job
  }
  const started=async()=>{
    for(let i=0;i<500 && !existsSync(marker);i++) await wait(10)
    assert.ok(existsSync(marker))
    return readFileSync(marker,'utf8')
  }
  const spent=()=>edit(b=>b.resources!.ledger.reduce((sum,row)=>sum+row.units,0))
  return {work,root,edit,send,cmd,spent,marker,started,secret}
}

test('文件须由程序声明，纯文本工具不会静默忽略文件参数',async t=>{
  const {send,spent,marker}=setup(t,false)
  assert.equal((await send('test',{outputs:['new']})).code,'files_unsupported')
  assert.equal(spent(),0)
  assert.ok(!existsSync(marker))
})

test('既有纯文本工具开启文件收发后须重绑本地凭据，关闭时旧配置仍然兼容',async t=>{
  const {root}=setup(t,false)
  const resource=join(root,'resources','io','resource.json')
  const config=JSON.parse(readFileSync(resource,'utf8'))
  const status=async()=> (await credentialCommand(root,['list']) as {entries:{status:string}[]}).entries[0].status
  assert.equal(await status(),'configured')
  delete config.files
  writeFileSync(resource,JSON.stringify(config))
  assert.equal(await status(),'configured')
  writeFileSync(resource,JSON.stringify({...config,files:true}))
  assert.equal(await status(),'stale')
})

test('拒绝未核实输入、旧版、链接、越界和已有路径，未启动不计费',async t=>{
  const {work,root,send,spent,marker,edit}=setup(t)
  const path='原件'
  writeFileSync(join(work,path),'data')
  const {revision}=await fileInfo(root,path)
  writeFileSync(join(work,path),'updated')
  assert.equal((await send('echo',{inputs:[{path,revision}]})).code,'input_changed')
  assert.equal((await send('test',{outputs:[path]})).code,'output_exists')
  assert.equal((await send('test',{outputs:['a','a/b']})).code,'invalid_files')
  assert.equal((await send('test',{inputs:[{path}]})).code,'invalid_files')
  assert.equal((await send('test',{outputs:['../bad']})).code,'invalid_path')
  symlinkSync(root,join(work,'alias'),'dir')
  linkSync(join(work,path),join(work,'hardlink'))
  assert.equal((await send('test',{outputs:['alias/new']})).code,'invalid_path')
  assert.equal((await send('echo',{inputs:[{path,revision}]})).code,'invalid_path')
  assert.equal(readFileSync(join(work,path),'utf8'),'updated')
  assert.ok(edit(b=>b.resources!.ledger.every(row=>!row.startedAt)))
  assert.equal(spent(),0)
  assert.ok(!existsSync(marker))
})

test('输入副本与原件隔离，按块交接大文件，允许仅输入、空标准输出及多层路径',async t=>{
  const {work,root,send,spent,started}=setup(t)
  const path='大 文件.bin',out='成果/深层/复件.bin'
  const original=Buffer.alloc(12*1024*1024+19,0xf7)
  writeFileSync(join(work,path),original)
  const revision=createHash('sha256').update(original).digest('hex')
  const inputs=[{path,revision}]
  const result=await send('copy',{inputs,outputs:[out]})
  assert.equal(result.status,'ok',result.code)
  assert.deepEqual(result.outputs,[{path:out,revision,bytes:original.length}])
  assert.ok(readFileSync(join(work,path)).equals(original))
  assert.ok(readFileSync(join(work,out)).equals(original))
  assert.ok(!existsSync(join(work,'extra')))
  assert.ok(!existsSync(await started()))
  assert.deepEqual(readdirSync(join(root,'.walle','workspace-staging')),[])
  assert.equal((await send('echo',{inputs})).output,'file input '+original.length)
  assert.equal(spent(),2)
})

test('少交文件、链接、程序失败或跨块回显凭据都不发布残缺成果',async t=>{
  const {work,root,send,secret,spent}=setup(t)
  for (const [text,code] of [['missing','missing_output'],['link','invalid_file'],['hardlink','invalid_file'],['failure','failed'],['leak','credential_echo']]) {
    const result=await send(text,{outputs:text==='missing'?['one','two']:['one']})
    assert.equal(result.code,code,text)
    assert.equal(result.status,'failed')
    assert.ok(!result.outputs)
    assert.deepEqual(readdirSync(work),[])
    assert.deepEqual(readdirSync(join(root,'.walle','workspace-staging')),[])
  }
  assert.equal(spent(),5)
  assert.ok(!readFileSync(join(root,'.walle','board.sqlite')).includes(secret))
})

test('并发写同一路径仅有一份真实回执，另一批不覆盖、不留下其他文件',async t=>{
  const {work,send}=setup(t)
  const results=await Promise.all(['A','B'].map(id=>send(id,{outputs:[id,'公共/交付']})))
  const winner=readFileSync(join(work,'公共/交付'),'utf8')
  assert.ok(winner==='A' || winner==='B')
  assert.ok(existsSync(join(work,winner)))
  assert.ok(!existsSync(join(work,winner==='A'?'B':'A')))
  assert.deepEqual(results.map(r=>r.code).sort(),['ok','output_exists'])
  assert.equal(results.find(r=>r.status==='ok')!.outputs![0].path,winner)
})

test('中途撤权或取消后不发布文件，保留执行代价和失败回执',async t=>{
  const {work,cmd,send,started,marker,spent}=setup(t)
  const controller=new AbortController()
  const first=send('hang',{outputs:['cancel']},controller.signal)
  const temp=await started()
  controller.abort()
  assert.equal((await first).code,'cancelled')
  assert.ok(!existsSync(temp))
  rmSync(marker)
  const second=send('wait',{outputs:['revoke']})
  await started()
  cmd('revoke','commander','io','run')
  assert.equal((await second).code,'publication_cancelled')
  assert.deepEqual(readdirSync(work),[])
  assert.equal(spent(),2)
})
