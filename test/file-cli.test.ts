import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { display } from '../src/views.ts'

function team(t: TestContext) {
  const base=mkdtempSync(join(tmpdir(),'walle-file-cli-'))
  t.after(()=>rmSync(base,{recursive:true,force:true}))
  const root=join(base,'team'), files=join(root,'workspace')
  const invoke=(...args:string[])=>execFileSync(process.execPath,args,{env:{},encoding:'utf8',cwd:base})
  invoke(join(import.meta.dirname,'..','walle.ts'),'new',root,'--no-setup')
  const run=(...args:string[])=>JSON.parse(invoke(join(root,'walle.ts'),...args,'--json'))
  return {root,files,run}
}

test('CLI 文件版本可复制，预览按 UTF-8 字节续读，空文件和二进制只查摘要',t=>{
  const {files,run}=team(t)
  const path='共享 数据.txt', body='🌱甲'.repeat(160000)
  writeFileSync(join(files,path),body)
  const stat=run('workspace','stat',path)
  assert.equal(stat.revision,createHash('sha256').update(body).digest('hex'))
  assert.equal(stat.bytes,Buffer.byteLength(body))
  const info=display('workspace',JSON.stringify(stat))
  assert.ok(info.includes(stat.revision))
  assert.doesNotMatch(info,/暂无记录|🌱/)
  const page=run('workspace','preview',path)
  assert.equal(page.next,Buffer.byteLength(page.text))
  assert.match(display('workspace',JSON.stringify(page)),/字节偏移/)
  const next=run('workspace','preview',path,String(page.next))
  assert.ok(body.startsWith(page.text+next.text))
  for (const bytes of [Buffer.alloc(0),Buffer.from([0,255])]) {
    writeFileSync(join(files,'记录.bin'),bytes)
    const meta=run('workspace','stat','记录.bin')
    assert.match(display('workspace',JSON.stringify(meta)),new RegExp(bytes.length+' 字节'))
    assert.ok(!('text' in meta))
  }
})

test('按接入文档的压缩示例人工委托，检查终端、看板和工作区请求编号',t=>{
  const {root,files,run}=team(t)
  const example=readFileSync(join(root,'resources','README.md'),'utf8').split('## 交换文件')[1]
  const source=example.match(/```js\n([\s\S]*?)\n```/)![1]
  const dir=join(root,'resources','compress'), script=join(dir,'gzip.mjs')
  mkdirSync(dir)
  writeFileSync(script,source)
  writeFileSync(join(dir,'resource.json'),JSON.stringify({name:'压缩文件',command:process.execPath,args:[script],files:true}))
  writeFileSync(join(dir,'RESOURCE.md'),'压缩一份文件为 gzip。')
  assert.match(display('resources',JSON.stringify(run('resources'))),/run · 文件/)
  const data=Buffer.from([0,1,2,255,128]), path='原件.bin', out='交付/压缩.gz'
  writeFileSync(join(files,path),data)
  const {revision}=run('workspace','stat',path)
  const sid=run('join','commander','local','offline').session.id
  const as=(...args:string[])=>run('as',sid,...args)
  as('grant','commander','compress','run','shared')
  const task=as('task','执行压缩','核对输出')
  const receipt=as('use',String(task.id),String(task.rev),'compress','run','压缩',
    JSON.stringify({inputs:[{path,revision}],outputs:[out]}))
  assert.equal(receipt.status,'ok',receipt.code)
  assert.deepEqual(gunzipSync(readFileSync(join(files,out))),data)
  assert.equal(receipt.inputs[0].revision,revision)
  assert.equal(receipt.outputs[0].revision,run('workspace','stat',out).revision)
  const board=display('board',JSON.stringify(run('board')))
  for (const value of [path,out,receipt.id,revision.slice(0,12)]) assert.ok(board.includes(value))
  const history=run('workspace','history',out)
  assert.equal(history.entries[0].requestId,receipt.id)
  assert.ok(display('workspace',JSON.stringify(history)).includes(receipt.id))
})
