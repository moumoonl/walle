import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { registration, registrations, validId, validKey, type Registration } from './program-config.ts'

type Slot = {resource:string,key:string,binding:string,value:string|null}
type Status = 'configured' | 'environment' | 'missing' | 'removed' | 'stale'
const stat=(path:string)=>lstatSync(path,{throwIfNoEntry:false})
const filename=(id:string,key:string)=>createHash('sha256').update(id+'\0'+key).digest('hex')+'.json'
const privateMode=(s:Stats)=>process.platform==='win32' || (s.mode&0o077)===0 && s.uid===process.getuid?.()
const invalid=()=>Error('凭据存储异常，请检查文件、归属及访问权限。')
const validValue=(value:string)=>typeof value==='string' && value.trim() && value.isWellFormed() &&
  !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value)<=16_384

// 仅本地管理命令可以写入。读取和列举均不创建目录。凭据不进入工作区、看板和模型资料。
function directory(root:string,create=false) {
  const base=join(root,'.walle'),dir=join(base,'credentials')
  for (const path of [base,dir]) {
    if (!stat(path)) {
      if (!create) return
      mkdirSync(path,{mode:0o700,recursive:true})
    }
    const info=lstatSync(path)
    if (!info.isDirectory() || (path===dir && !privateMode(info))) throw invalid()
  }
  return dir
}

function readSlot(dir:string,name:string):Slot|undefined {
  const path=join(dir,name), st=stat(path)
  if (!st) return
  if (!st.isFile() || st.nlink!==1 || !privateMode(st)) throw invalid()
  const fd=openSync(path,constants.O_NOFOLLOW|constants.O_RDONLY)
  try {
    const info=fstatSync(fd)
    if (info.dev!==st.dev || info.ino!==st.ino || info.nlink!==1 || !privateMode(info) || info.size>65_536) throw invalid()
    const row=JSON.parse(readFileSync(fd,'utf8')) as Slot
    if (!validId(row.resource) || !validKey(row.key) || filename(row.resource,row.key)!==name ||
        !/^[0-9a-f]{64}$/.test(row.binding) || row.value!==null && !validValue(row.value)) throw invalid()
    return row
  } catch { throw invalid() }
  finally { closeSync(fd) }
}

// 删除时原子替换为无值记录，以免旧环境变量在下一次调用中重新生效。
function store(root:string,row:Slot) {
  const dir=directory(root,true)!
  const name=filename(row.resource,row.key)
  readSlot(dir,name)
  const tmp=join(dir,'.'+randomUUID())
  try {
    writeFileSync(tmp,JSON.stringify(row),{mode:0o600,flag:'wx',flush:true})
    renameSync(tmp,join(dir,name))
  } catch {
    try { unlinkSync(tmp) } catch {}
    throw invalid()
  }
  return {resource:row.resource,key:row.key,status:row.value===null?'removed':'configured'}
}

function declared(root:string,id:string,key:string) {
  const reg=registration(root,id)
  if (!reg.config.env.includes(key)) throw Error('该资源未声明此环境变量，请核对 resource.json 中的 env。')
  return reg
}

export function putCredential(root:string,id:string,key:string,value:string,expected?:string) {
  const {binding}=declared(root,id,key)
  if (expected && binding!==expected) throw Error('资源配置已变更，请核对后重新绑定。')
  if (!validValue(value)) throw Error('请提供非空的单行凭据，最多 16 KiB。')
  return store(root,{resource:id,key,binding,value})
}

// 仅适配器在启动受信程序时取值，模型和命令行只取状态。
export function resolveCredential(root:string,reg:Registration,key:string,env:NodeJS.ProcessEnv):{status:Status,value?:string} {
  if (!reg.config.env.includes(key)) return {status:'missing'}
  try {
    const dir=directory(root)
    const row=dir && readSlot(dir,filename(reg.id,key))
    if (!row) return env[key] ? {status:'environment',value:env[key]} : {status:'missing'}
    if (row.value===null) return {status:'removed'}
    if (row.binding===reg.binding) return {status:'configured',value:row.value}
  } catch { /* 存储异常时禁止回退到旧的环境变量。 */ }
  return {status:'stale'}
}

function list(root:string) {
  const dir=directory(root)
  const items=new Map<string,{resource:string,key:string,status:Status}>()
  for (const reg of registrations(root,()=>{})) for (const key of reg.config.env) {
    const {status}=resolveCredential(root,reg,key,process.env)
    items.set(filename(reg.id,key),{resource:reg.id,key,status})
  }
  // 保留已卸载工具的条目，便于部署者清理。
  if (dir) for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{64}\.json$/.test(name) || items.has(name)) continue
    const row=readSlot(dir,name)
    if (row) items.set(name,{resource:row.resource,key:row.key,status:row.value===null?'removed':'stale'})
  }
  return {entries:[...items.values()]}
}

async function input(id:string,key:string) {
  const stream=process.stdin
  const tty=stream.isTTY,raw=stream.isRaw
  let value=''
  if (tty) {
    stream.setRawMode(true)
    process.stderr.write('  › '+id+' / '+key+'  输入凭据（不回显，Ctrl+C 取消）  ')
  }
  try {
    stream.setEncoding('utf8')
    for await (const part of stream.iterator({destroyOnReturn:false})) {
      if (!tty) value+=part
      else for (const c of String(part)) {
        if (c==='\u0003' || c==='\u0004') throw Error('已取消，凭据未更新。')
        if (c==='\r' || c==='\n') return value
        if (c==='\b' || c==='\u007f') value=Array.from(value).slice(0,-1).join('')
        else value+=c
      }
      if (value.length>16_386) throw Error('凭据过长，未保存。')
    }
    if (tty) throw Error('输入中断，凭据未更新。')
    return value.replace(/\r?\n$/,'')
  } finally {
    stream.pause()
    if (tty) { stream.setRawMode(raw); process.stderr.write('\n') }
  }
}

export async function credentialCommand(root:string,args:string[]) {
  const [op='list',id,key]=args
  if (op==='list' && args.length<=1) return list(root)
  if (args.length!==3 || !validId(id) || !validKey(key)) throw Error('请提供操作、资源 ID 和环境变量名。凭据仅通过标准输入接收。')
  if (op==='set') {
    const {binding}=declared(root,id,key)
    const value=await input(id,key)
    return putCredential(root,id,key,value,binding)
  }
  if (op==='remove') {
    const dir=directory(root)
    const current=dir && readSlot(dir,filename(id,key))
    const {binding}=current || declared(root,id,key)
    return store(root,{resource:id,key,binding,value:null})
  }
  throw Error('凭据命令支持 list、set、remove。')
}
