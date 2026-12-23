import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadPrograms } from '../adapters/program.ts'
import { credentialCommand, putCredential } from '../src/credentials.ts'

const key='EXAMPLE_TOKEN'
const task={capability:'run',text:'任务'}
const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
function fixture(t:TestContext,project=false) {
  const tmp=mkdtempSync(join(tmpdir(),'walle-credentials-'))
  t.after(()=>rmSync(tmp,{recursive:true,force:true}))
  const root=join(tmp,'team')
  if (project) {
    const init=spawnSync(process.execPath,[join(import.meta.dirname,'../walle.ts'),'new',root,'--no-setup'],{env:{}})
    assert.equal(init.status,0)
  }
  const vault=join(root,'.walle','credentials')
  const slot=()=>join(vault,readdirSync(vault)[0])
  function install(id:string,body="console.log(require('node:crypto').createHash('sha256').update(process.env.EXAMPLE_TOKEN).digest('hex'))") {
    const folder=join(root,'resources',id)
    mkdirSync(folder,{recursive:true})
    writeFileSync(join(folder,'RESOURCE.md'),'仅在本地核对。')
    writeFileSync(join(folder,'resource.json'),JSON.stringify({
      name:'本地程序',command:process.execPath,args:['-e',body],env:[key]
    }))
    return folder
  }
  const folder=install('lookup')
  const adapter=(legacy?:string)=>loadPrograms(root,{[key]:legacy}).find(e=>e.adapter.descriptor.id==='lookup')!.adapter
  const command=(...args:string[])=>credentialCommand(root,args)
  return {root,vault,slot,install,folder,adapter,command}
}

test('凭据仅与资源和声明的变量绑定，轮换及撤销对同一已加载程序即时生效',async t=>{
  const {root,vault,slot,install,adapter,command}=fixture(t)
  install('other')
  const tool=adapter()
  assert.equal(tool.status(),'unconfigured')
  assert.ok(!existsSync(vault))
  const first=randomUUID(),second=randomUUID()
  assert.deepEqual(putCredential(root,'lookup',key,first),{resource:'lookup',key,status:'configured'})
  assert.equal(tool.status(),'ready')
  assert.equal(loadPrograms(root).find(e=>e.adapter.descriptor.id==='other')?.adapter.status(),'unconfigured')
  assert.deepEqual(tool.credentialStatus!(),[{key,status:'configured'}])
  assert.ok(!JSON.stringify([tool,await command('list')]).includes(first))
  assert.equal((await tool.execute(task)).value.trim(),hash(first))
  if (process.platform!=='win32') {
    assert.equal(statSync(vault).mode&0o777,0o700)
    assert.equal(statSync(slot()).mode&0o777,0o600)
  }
  putCredential(root,'lookup',key,second)
  assert.equal((await tool.execute(task)).value.trim(),hash(second))
  const older=adapter(first)
  assert.equal((await older.execute(task)).value.trim(),hash(second))
  assert.deepEqual(await command('remove','lookup',key),{resource:'lookup',key,status:'removed'})
  for (const x of [tool,older,adapter(first)]) {
    assert.equal(x.status(),'unconfigured')
    assert.deepEqual(x.credentialStatus!(),[{key,status:'removed'}])
    await assert.rejects(x.execute(task),{code:'failed'})
  }
  assert.equal(readdirSync(vault).length,1)
  assert.ok(!readFileSync(slot(),'utf8').includes(second))
})

test('可执行参数改变后旧绑定失效，已卸载的工具仍可清理凭据',async t=>{
  const {root,folder,install,adapter,command}=fixture(t)
  putCredential(root,'lookup',key,randomUUID())
  const old=adapter()
  writeFileSync(join(folder,'RESOURCE.md'),'说明更新')
  assert.notEqual(old.fingerprint,adapter().fingerprint)
  assert.equal(adapter().status(),'ready')
  install('lookup',"console.log('changed')")
  const changed=adapter(randomUUID())
  assert.deepEqual(changed.credentialStatus!(),[{key,status:'stale'}])
  await assert.rejects(changed.execute(task),{code:'failed'})
  rmSync(folder,{recursive:true})
  assert.deepEqual(await command('list'),{entries:[{resource:'lookup',key,status:'stale'}]})
  await command('remove','lookup',key)
  assert.deepEqual(await command('list'),{entries:[{resource:'lookup',key,status:'removed'}]})
})

test('受信程序误回显本地或旧环境凭据时，工具结果仅返回固定错误',async t=>{
  const {root,install,adapter}=fixture(t)
  for (const output of ['process.env.EXAMPLE_TOKEN','JSON.stringify({value:process.env.EXAMPLE_TOKEN})']) {
    const secret=randomUUID()+'"'+randomUUID()
    install('lookup','console.log('+output+')')
    const check=async()=>assert.rejects(adapter(secret).execute(task),(err:Error)=>err.message==='failed')
    await check()
    putCredential(root,'lookup',key,secret)
    await check()
  }
})

test('凭据拒绝未声明的变量、跨目录、链接、宽权限和损坏的记录，不回退到环境变量', {skip:process.platform==='win32'}, t=>{
  const {root,slot,adapter,vault,folder}=fixture(t)
  const value=randomUUID()
  for (const [id,name] of [['lookup','OTHER'],['lookup','WALLE_CHAT_KEY'],['../lookup',key],['missing',key]]) {
    assert.throws(()=>putCredential(root,id,name,value))
  }
  assert.ok(!existsSync(vault))
  symlinkSync(folder,join(root,'.walle'))
  assert.throws(()=>putCredential(root,'lookup',key,value))
  assert.ok(!existsSync(join(folder,'credentials')))
  rmSync(join(root,'.walle'))
  putCredential(root,'lookup',key,value)
  const file=slot()
  const tool=adapter(value)
  const blocked=()=>{
    assert.equal(tool.status(),'unconfigured')
    assert.throws(()=>putCredential(root,'lookup',key,value), (err:Error)=>!err.message.includes(value))
  }
  chmodSync(file,0o644)
  blocked()
  chmodSync(file,0o600)
  linkSync(file,join(root,'copy'))
  blocked()
  rmSync(file)
  symlinkSync(join(root,'copy'),file)
  blocked()
  rmSync(file)
  writeFileSync(file,'malformed'+value,{mode:0o600})
  blocked()
})

test('命令只通过标准输入接收单行秘密，成功、异常和列表均不输出凭据',t=>{
  const {root,adapter}=fixture(t,true)
  const secret=randomUUID()
  function run(args:string[],input='') {
    const p=spawnSync(process.execPath,['walle.ts','credential',...args,'--json'],
      {input,cwd:root,encoding:'utf8',env:{}})
    assert.ok(!(p.stdout+p.stderr).includes(secret))
    return p
  }
  const args=['set','lookup',key]
  assert.notEqual(run([...args,secret]).status,0)
  assert.notEqual(run(args,secret+'\nline2').status,0)
  assert.notEqual(run(args).status,0)
  assert.equal(adapter().status(),'unconfigured')
  assert.equal(run(args,secret+'\n').status,0)
  assert.equal(adapter().status(),'ready')
  assert.equal(run(['list']).status,0)
  assert.equal(run(['remove','lookup',key]).status,0)
})

test('注册时阻断工具说明中明显的明文凭据，允许变量名与占位符',t=>{
  const {root,folder}=fixture(t)
  const doc=join(folder,'RESOURCE.md')
  const secret='sk-'+randomUUID()
  writeFileSync(doc,'请使用 '+secret)
  assert.throws(()=>loadPrograms(root),(err:Error)=>!err.message.includes(secret))
  writeFileSync(doc,'请从环境变量 EXAMPLE_TOKEN 读取，示例 token=<token>。')
  assert.equal(loadPrograms(root).length,1)
})
