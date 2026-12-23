import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { containsCredential } from './communication.ts'
import type { FilePlan, FileRef } from './resources/types.ts'
import { workspacePath, WorkspaceError } from './workspace.ts'

export class ExchangeError extends Error {
  readonly code:string
  constructor(code:string) { super(code); this.code=code }
}
const fail=(code:string):never=>{throw new ExchangeError(code)}
const validPath=(path:unknown):path is string=>typeof path==='string' && !!path.trim() &&
  path.isWellFormed() && !containsCredential(path)

// 只接受路径与输入版本。绝对位置、临时文件名及回执均由宿主生成。
export function filePlan(raw:string):FilePlan {
  if (raw.length>8192) return fail('invalid_files')
  let plan
  try { plan=JSON.parse(raw) } catch { return fail('invalid_files') }
  if (!plan || typeof plan!=='object' || Object.keys(plan).some(k=>k!=='inputs' && k!=='outputs'))
    return fail('invalid_files')
  const {inputs=[],outputs=[]}=plan
  if (!Array.isArray(inputs) || !Array.isArray(outputs) || (!inputs.length && !outputs.length) ||
      !inputs.every(x=>x && Object.keys(x).length===2 && validPath(x.path) &&
        typeof x.revision==='string' && /^[0-9a-f]{64}$/.test(x.revision)) ||
      !outputs.every(validPath) || new Set(outputs).size!==outputs.length ||
      outputs.some(p=>outputs.some(other=>other.startsWith(p+'/')))) return fail('invalid_files')
  return {inputs,outputs}
}

// 输入复制与输出收集均在看板事务外进行。哈希对应实际交接的字节，凭据即使跨块也能识别。
async function transfer(source:string, target?:string, signal?:AbortSignal, secrets:Buffer[] = []) {
  const st=lstatSync(source,{throwIfNoEntry:false})
  if (!st?.isFile() || st.nlink!==1) return fail('invalid_file')
  const from=await open(source,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info=await from.stat()
    if (!info.isFile() || info.nlink!==1 || info.dev!==st.dev || info.ino!==st.ino) return fail('invalid_file')
    const to=target ? await open(target,'wx',0o600) : undefined
    try {
      const hash=createHash('sha256')
      const buffer=Buffer.allocUnsafe(256*1024)
      const overlap=secrets.reduce((n,key)=>Math.max(n,key.length-1),0)
      let tail=Buffer.alloc(0), bytes=0
      for (;;) {
        signal?.throwIfAborted()
        const {bytesRead}=await from.read(buffer,0,buffer.length,null)
        if (!bytesRead) break
        const part=buffer.subarray(0,bytesRead)
        bytes+=bytesRead
        if (bytes>info.size) return fail('file_changed')
        hash.update(part)
        if (secrets.length) {
          const window=tail.length ? Buffer.concat([tail,part]) : part
          if (secrets.some(key=>window.includes(key))) return fail('credential_echo')
          if (overlap) tail=Buffer.from(window.subarray(-overlap))
        }
        if (to) await to.writeFile(part)
      }
      const after=await from.stat()
      if (bytes!==info.size || info.mtimeMs!==after.mtimeMs || info.ctimeMs!==after.ctimeMs)
        return fail('file_changed')
      if (to && !process.permission) await to.sync()
      return {bytes,revision:hash.digest('hex')}
    } finally { await to?.close() }
  } finally { await from.close() }
}

export async function fileInfo(root:string,path:string,signal?:AbortSignal) {
  try {
    const file=workspacePath(root,path)
    return {path,...await transfer(file,undefined,signal),extension:extname(path).slice(1)}
  } catch (error) {
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError('无法核实文件，请检查路径或重试。')
  }
}

type Manifest = {inputs:(FileRef & {file:string})[],outputs:{path:string,file:string}[]}

// 每次调用一份私有副本。工具只拿到相对路径清单，不能通过回执指定额外要导入的宿主路径。
export class FileExchange {
  readonly root:string
  readonly plan:FilePlan
  readonly manifest:Manifest={inputs:[],outputs:[]}
  readonly staged:(FileRef & {staged:string})[]=[]
  dir=''
  private staging=''
  constructor(root:string,plan:FilePlan) {
    this.root=realpathSync(root)
    this.plan=plan
  }

  async prepare(signal?:AbortSignal) {
    this.dir=realpathSync(mkdtempSync(join(tmpdir(),'walle-program-')))
    for (const [i,path] of this.plan.outputs.entries()) {
      if (lstatSync(workspacePath(this.root,path),{throwIfNoEntry:false})) fail('output_exists')
      const folder='output/'+i
      mkdirSync(join(this.dir,folder),{recursive:true,mode:0o700})
      this.manifest.outputs.push({path,file:folder+'/'+basename(path)})
    }
    for (const [i,{path,revision}] of this.plan.inputs.entries()) {
      const folder='input/'+i
      mkdirSync(join(this.dir,folder),{recursive:true,mode:0o700})
      const file=folder+'/'+basename(path)
      const info=await transfer(workspacePath(this.root,path),join(this.dir,file),signal)
      if (revision!==info.revision) fail('input_changed')
      this.manifest.inputs.push({path,file,...info})
    }
  }

  async collect(values:string[],signal?:AbortSignal) {
    if (!this.manifest.outputs.length) return
    const base=join(this.root,'.walle','workspace-staging')
    if (!lstatSync(join(this.root,'.walle')).isDirectory()) fail('invalid_staging')
    mkdirSync(base,{recursive:true,mode:0o700})
    if (!lstatSync(base).isDirectory()) fail('invalid_staging')
    this.staging=mkdtempSync(join(base,'job-'))
    const secrets=values.map(v=>Buffer.from(v))
    for (const [i,{path,file}] of this.manifest.outputs.entries()) {
      const source=join(this.dir,file)
      for (const parent of [this.dir,join(this.dir,'output'),join(this.dir,'output',String(i))])
        if (!lstatSync(parent,{throwIfNoEntry:false})?.isDirectory()) fail('invalid_output')
      if (!lstatSync(source,{throwIfNoEntry:false})) fail('missing_output')
      const staged=join(this.staging,String(i))
      const info=await transfer(source,staged,signal,secrets)
      this.staged.push({path,staged,...info})
    }
  }

  // 交付结果已单独记录。清理临时目录失败不能把已完成的外部操作伪装成未执行。
  dispose() {
    for (const path of [this.dir,this.staging]) if (path) {
      try { rmSync(path,{recursive:true,force:true}) }
      catch { process.stderr.write('文件交接临时目录未清理，请核对磁盘与文件权限。\n') }
    }
  }
}
