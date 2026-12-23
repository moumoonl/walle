import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync,
  writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export class WorkspaceError extends Error {}
export class WorkspaceConflict extends WorkspaceError {}
export type WorkspaceRequest = {
  op: 'list'|'stat'|'preview'|'read'|'search'|'history'|'mkdir'|'write'|'append'|'move'|'remove'|'restore'
  path?: string, text?: string, to?: string, revision?: string, offset?: number, query?: string, archive?: boolean
}

const limit = 1024 * 1024
const digest = (text:string) => createHash('sha256').update(text).digest('hex')
const dirRevision = (s:Stats) => digest([s.dev,s.ino,s.mtimeMs,s.ctimeMs].join('/'))
const fail = (message:string):never => { throw new WorkspaceError(message) }

// 路径始终相对于本实例的 workspace。不能借用上级目录、符号链接、硬链接或设备。
function relative(value: string | undefined, rootOK=false) {
  if (rootOK && (value===undefined || value==='')) return ''
  if (!value || typeof value!=='string' || !value.isWellFormed() || /[\\:\x00-\x1f\x7f]/.test(value) ||
      value.split('/').some(p=>p==='' || p==='.' || p==='..')) return fail('工作区只接受以 / 分隔的相对路径。')
  return value
}
function inspect(path:string) {
  const st=lstatSync(path,{throwIfNoEntry:false})
  if (st && !st.isDirectory() && !(st.isFile() && st.nlink===1)) return fail('工作区不允许链接或特殊文件。')
  return st
}
function locate(root:string,path:string) {
  let file=root
  for (const part of ['workspace',...(path ? path.split('/') : [])]) {
    file=join(file,part)
    const st=inspect(file)
    if (st && !st.isDirectory() && file!==join(root,'workspace',path)) return fail('父路径不是目录。')
  }
  return file
}

// 外部交换只接受普通文件或待创建的文件，目录本身不能作为输入或交付。
export function workspacePath(root:string,path:string) {
  const file=locate(realpathSync(root),relative(path))
  if (inspect(file)?.isDirectory()) throw new WorkspaceConflict('工作区文件路径不能是目录。')
  return file
}

function sameFile(a:Stats,b:Stats) {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs
}
function opened<T>(file:string,st:Stats,fn:(fd:number)=>T):T {
  if (!st.isFile()) return fail('请选择工作区文件。')
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW)
  try {
    if (!sameFile(st,fstatSync(fd))) return fail('文件已变更，请重新读取。')
    const result=fn(fd)
    if (!sameFile(st,fstatSync(fd)) || !sameFile(st,lstatSync(file))) return fail('读取期间文件已变更。')
    return result
  } finally { closeSync(fd) }
}
function hashFile(file:string,st:Stats) {
  return opened(file,st,fd=>{
    const hash=createHash('sha256')
    const chunk=Buffer.allocUnsafe(Math.min(st.size,256*1024))
    let total=0,n
    while (total<st.size && (n=readSync(fd,chunk,0,chunk.length,null))) {
      hash.update(chunk.subarray(0,n))
      total+=n
    }
    if (total!==st.size) return fail('文件未读取完整。')
    return hash.digest('hex')
  })
}
// 大文本文档只读请求的一页。流式解码留下末尾不完整的字符，由下一页重新读取。
function preview(file:string,st:Stats,path:string,offset:number) {
  return opened(file,st,fd=>{
    if (offset>st.size) return fail('偏移超过文件大小。')
    const data=Buffer.allocUnsafe(Math.min(4000,st.size-offset))
    const n=readSync(fd,data,0,data.length,offset)
    let text:string
    try {
      text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,n),{stream:offset+n<st.size})
    } catch { return fail('请从 UTF-8 字符边界预览文本，二进制文件请交给工具处理。') }
    if ((!text && offset<st.size) || /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text))
      return fail('不是可预览的文本，请交给工具处理。')
    const end=offset+Buffer.byteLength(text)
    return {path,bytes:st.size,offset,text,next:end<st.size?end:undefined}
  })
}
function smallText(file:string,s:Stats) {
  if (!s.isFile() || s.size>limit) return
  const data=opened(file,s,fd=>readFileSync(fd))
  const text=data.toString('utf8')
  if (text.includes('\0') || !Buffer.from(text).equals(data)) return
  return {text,revision:digest(text)}
}
function document(file:string,s:Stats) {
  return smallText(file,s)??fail('文稿操作仅支持不超过 1 MiB 的 UTF-8 文本，可用 stat 获取文件引用或 preview 按字节预览。')
}
// 登记为能力时读取一份完整快照，沿用工作区的路径、大小、链接及编码检查。
export function workspaceSnapshot(root:string,path:string) {
  try {
    const file=locate(realpathSync(root),relative(path))
    const st=inspect(file)
    if (!st?.isFile()) return fail('工作文档不存在。')
    return document(file,st)
  } catch (err) {
    if (err instanceof WorkspaceError) throw err
    throw new WorkspaceError('无法读取工作文档。')
  }
}
function page(path:string,text:string,offset:number) {
  let end=Math.min(offset+4000,text.length)
  if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--
  return {path,revision:digest(text),text:text.slice(offset,end),next:end<text.length?end:undefined}
}

// 目录展示各种文件，搜索只展开小文稿的匹配片段。
function* walk(dir:string,path:string,deep:boolean):Generator<{path:string,file:string,stat:Stats}> {
  for (const name of readdirSync(dir).sort()) {
    const file=join(dir,name)
    const child=path ? path+'/'+name : name
    let stat
    try { relative(child); stat=inspect(file) } catch { continue }
    if (!stat) continue
    yield {path:child,file,stat}
    if (deep && stat.isDirectory()) yield* walk(file,child,true)
  }
}
function browse(root:string,req:WorkspaceRequest,offset:number) {
  const search=req.op==='search'
  const path=relative(req.path,true)
  const dir=locate(root,path)
  const st=inspect(dir)
  if ((path && !st) || (st && !st.isDirectory())) return fail('请指定现有工作目录。')
  const query=search ? req.query?.trim().toLowerCase() : undefined
  if (search && !query) return fail('搜索需要 query。')
  const entries:{path:string,kind:string,bytes?:number,excerpt?:string}[]=[]
  let cursor=0,bytes=0,next:number|undefined
  if (st) for (const item of walk(dir,path,search)) {
    if (cursor<offset) { cursor++; continue }
    if (entries.length>=20 || cursor-offset>=200 || bytes>=4*limit) { next=cursor; break }
    cursor++
    const {stat,file}=item
    let excerpt
    if (query && !item.path.toLowerCase().includes(query)) {
      if (!stat.isFile() || stat.size>limit) continue
      bytes+=stat.size
      try {
        const {text}=document(file,stat)
        const pos=text.toLowerCase().indexOf(query)
        if (pos===-1) continue
        excerpt=text.slice(Math.max(0,pos-60),pos+100)
      } catch { continue }
    }
    entries.push({path:item.path,kind:stat.isFile()?'file':'directory',bytes:stat.isFile()?stat.size:undefined,excerpt})
  }
  return {path,entries,next,revision:st?dirRevision(st):undefined}
}

// 工作区历史独立于看板热数据。每个版本按内容去重，保留路径、变更前版本及真实操作者。
function journal(root:string,write:boolean) {
  const dir=join(root,'.walle')
  const path=join(dir,'workspace.sqlite')
  if (inspect(dir)?.isFile()) return fail('工作区档案目录异常。')
  for (const suffix of ['','-journal','-wal','-shm']) inspect(path+suffix)
  if (!write && !inspect(path)) return
  if (write && !inspect(dir)) mkdirSync(dir,{recursive:true,mode:0o700})
  const db=new DatabaseSync(path,{readOnly:!write})
  if (write) try {
    db.exec(`CREATE TABLE IF NOT EXISTS versions(revision TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS changes(id INTEGER PRIMARY KEY,at TEXT,actor TEXT,op TEXT,path TEXT,
        destination TEXT,previous TEXT,revision TEXT,status TEXT,requestId TEXT);
      CREATE INDEX IF NOT EXISTS src ON changes(path);
      CREATE INDEX IF NOT EXISTS dst ON changes(destination);`)
    if (!db.prepare('PRAGMA table_info(changes)').all().some(c=>c.name==='requestId'))
      db.exec('ALTER TABLE changes ADD COLUMN requestId TEXT')
  } catch (err) { db.close(); throw err }
  return db
}

type StagedFile={path:string,staged:string,revision:string,bytes:number}
// 外部程序已退出，输出已在锁外复制、校验并封存于本实例的私有临时目录。
// 调用方持有看板写锁。在此仅做元数据检查，排他发布，拒绝覆盖已落地文件。
export function publishFiles(root:string,files:StagedFile[],actor:string,now:number,requestId:string):void {
  if (!files.length) return
  root=realpathSync(root)
  const live=join(root,'.walle'),area=join(live,'workspace-staging')
  if (!inspect(live)?.isDirectory() || !inspect(area)?.isDirectory()) fail('缺少文件交接目录。')
  const paths=new Set(files.map(f=>f.path))
  if (paths.size!==files.length || new Set(files.map(f=>f.staged)).size!==files.length)
    throw new WorkspaceConflict('交付文件不能重复。')
  const items=files.map(f=>{
    const target=workspacePath(root,f.path)
    for (let p=dirname(f.path);p!=='.';p=dirname(p)) if (paths.has(p)) throw new WorkspaceConflict('交付的目录和文件重名。')
    if (inspect(target)) throw new WorkspaceConflict('目标路径已存在，不能覆盖。')
    const dir=dirname(f.staged)
    if (dirname(dir)!==area || f.staged!==join(dir,basename(f.staged)) || !/^\d+$/.test(basename(f.staged)) ||
        !inspect(dir)?.isDirectory()) return fail('交接文件路径无效。')
    const st=inspect(f.staged)
    if (!st?.isFile() || st.size!==f.bytes || !/^[a-f0-9]{64}$/.test(f.revision)) return fail('交接文件已变更。')
    return {...f,st,target}
  })
  const db=journal(root,true)!
  const published:typeof items=[],created:string[]=[]
  try {
    db.exec('BEGIN IMMEDIATE')
    const insert=db.prepare("INSERT INTO changes(at,actor,op,path,revision,status,requestId) VALUES(?,?,'publish',?,?,'pending',?)")
    const ids=items.map(f=>insert.run(new Date(now).toISOString(),actor,f.path,f.revision,requestId).lastInsertRowid)
    db.exec('COMMIT')
    for (const item of items) {
      const folder=dirname(item.target)
      const first=mkdirSync(folder,{recursive:true,mode:0o700})
      if (first) for (let p=folder;p.length>=first.length && p!==dirname(p);p=dirname(p)) created.push(p)
      if (inspect(workspacePath(root,item.path))) throw new WorkspaceConflict('交付路径已被占用，不能覆盖。')
      linkSync(item.staged,item.target)
      published.push(item)
      unlinkSync(item.staged)
    }
    db.exec('BEGIN IMMEDIATE')
    const done=db.prepare("UPDATE changes SET status='done' WHERE id=?")
    for (const id of ids) done.run(id)
    db.exec('COMMIT')
  } catch (error) {
    // 整批失败只撤销本次创建的文件；突然中断或状态不明时保留 pending 记录供核实。
    for (const {target,st} of published) try {
      const next=lstatSync(target)
      if (next.ino===st.ino && next.dev===st.dev) unlinkSync(target)
    } catch {}
    for (const dir of created.sort((a,b)=>b.length-a.length)) try { rmdirSync(dir) } catch {}
    if (error instanceof WorkspaceConflict || (error as NodeJS.ErrnoException).code==='EEXIST')
      throw new WorkspaceConflict('交付路径已被占用，不能覆盖。')
    fail('文件交付未确认，请检查工作区及历史记录。')
  } finally { db.close() }
}

function history(root:string,path:string,offset:number) {
  const db=journal(root,false)
  if (!db) return {entries:[]}
  try {
    const rows=db.prepare('SELECT * FROM changes '+(path?'WHERE path=? OR destination=? ':'')+
      'ORDER BY id DESC LIMIT 21 OFFSET ?').all(...(path?[path,path]:[]),offset)
    return {entries:rows.slice(0,20),next:rows.length>20?offset+20:undefined}
  } finally { db.close() }
}
function archivePath(root:string,revision:string) {
  const dir=join(root,'.walle','workspace-files')
  if (inspect(dir)?.isFile() || !/^[a-f0-9]{64}$/.test(revision)) return fail('工作区原件目录或版本无效。')
  return join(dir,revision)
}
// 大文件和二进制原件只在移除时归档；同一份内容只留一份。
function archive(root:string,file:string,st:Stats,revision:string) {
  const target=archivePath(root,revision),saved=inspect(target)
  if (saved && hashFile(target,saved)!==revision) return fail('历史原件校验失败，已保留工作文件。')
  if (!sameFile(st,lstatSync(file))) return fail('文件已变更，请重新读取。')
  if (saved) unlinkSync(file)
  else {
    mkdirSync(dirname(target),{recursive:true,mode:0o700})
    renameSync(file,target)
  }
}
function prior(root:string,path:string,revision?:string):{text?:string,file?:string} {
  if (!revision) return fail('请从 history 选择要恢复的 revision。')
  const db=journal(root,false)
  try {
    if (!db || !db.prepare(`SELECT 1 FROM changes WHERE (path=? AND (previous=? OR revision=?))
      OR (destination=? AND revision=?)`).get(path,revision,revision,path,revision)) return fail('该路径没有可验证的此版文件。')
    const row=db.prepare('SELECT body FROM versions WHERE revision=?').get(revision)
    if (row) {
      if (typeof row.body!=='string' || digest(row.body)!==revision) return fail('该路径没有可验证的此版文稿。')
      return {text:row.body}
    }
    const saved=archivePath(root,revision)
    if (inspect(saved)?.isFile()) return {file:saved}
    // 已移动但没有移除的原件仍在工作区，恢复时核对内容。
    const last=db.prepare(`SELECT COALESCE(destination,path) AS path FROM changes
      WHERE revision=? AND status='done' AND op NOT IN ('remove','discard') ORDER BY id DESC LIMIT 1`).get(revision)
    if (typeof last?.path==='string') {
      const file=workspacePath(root,last.path)
      if (inspect(file)?.isFile()) return {file}
    }
    return fail('该路径没有可验证的此版文件。')
  } finally { db?.close() }
}

function restoreFile(source:string,target:string,revision:string) {
  if (!inspect(source)?.isFile()) return fail('未找到可恢复的原件。')
  const tmp=join(dirname(target),'.walle-'+randomUUID())
  try {
    copyFileSync(source,tmp,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE)
    if (hashFile(tmp,inspect(tmp)!)!==revision) return fail('恢复文件校验未通过。')
    linkSync(tmp,target)
  } finally { try { unlinkSync(tmp) } catch {} }
}

function atomic(file:string,text:string) {
  const tmp=join(dirname(file),'.walle-'+randomUUID())
  try {
    writeFileSync(tmp,text,{flag:'wx',mode:0o600,flush:!process.permission})
    renameSync(tmp,file)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

// 调用方在看板写锁内核实身份和权限。先保存旧稿与变更意图，再落盘，最后确认。
// 进程在两步间中断时留下 pending 供核实，不声称变更成功，也不会自动重放。
function perform(root:string,req:WorkspaceRequest,actor:string,now:number) {
  const {op,offset=0}=req
  if (!Number.isSafeInteger(offset) || offset<0) return fail('无效的工作区偏移。')
  if (req.archive!==undefined && (typeof req.archive!=='boolean' || op!=='remove')) return fail('archive 仅供 remove 指定布尔值。')
  if (op==='list' || op==='search') return browse(root,req,offset)
  const path=relative(req.path,op==='history')
  if (op==='history') return history(root,path,offset)
  if (op==='read' && req.revision) {
    const {text,file}=prior(root,path,req.revision)
    if (text!==undefined) return page(path,text,offset)
    const st=inspect(file!)
    const old=st && document(file!,st)
    if (old?.revision!==req.revision) return fail('没有可验证的此版文稿。')
    return page(path,old.text,offset)
  }
  const to=op==='move' ? relative(req.to) : op==='restore' && req.to!==undefined ? relative(req.to) : undefined
  const file=locate(root,path)
  const target=to?locate(root,to):file
  const st=inspect(file)
  if (op==='stat' || op==='preview') {
    if (!st?.isFile()) return fail('请指定已有的普通文件。')
    if (op==='preview') return preview(file,st,path,offset)
    return {path,bytes:st.size,revision:hashFile(file,st),extension:extname(path).slice(1)}
  }
  if (op==='read') {
    if (!st) return fail('未找到工作文档，可用 history 查阅旧稿。')
    return page(path,document(file,st).text,offset)
  }
  if (!['mkdir','write','append','move','remove','restore'].includes(op)) return fail('未知工作区操作。')
  if ((op==='move' || op==='mkdir' || op==='restore') && inspect(target)) return fail('目标路径已存在，不能覆盖。')
  if (op==='move' && to!.startsWith(path+'/')) return fail('不能把目录移到自身内部。')
  if ((op==='write' || op==='append') && st?.isDirectory()) return fail('目录不能改写成文件。')
  if (!st && (op==='move' || op==='remove' || op==='append')) return fail('工作区路径不存在。')
  const discard=op==='remove' && req.archive===false
  if (discard && (!st?.isFile() || !req.revision)) return fail('不留原件仅限明确指定 revision 的普通文件。')
  if (st?.isDirectory() && op==='remove' && readdirSync(file).length) return fail('只能移除空目录。请先整理内容。')
  let old:ReturnType<typeof smallText>,before:string|undefined
  if (st?.isDirectory()) before=dirRevision(st)
  else if (st && op!=='restore') {
    if (!discard) old=op==='move'||op==='remove'?smallText(file,st):document(file,st)
    before=old?.revision??hashFile(file,st)
  }
  if (op!=='restore' && before!==req.revision) return fail('工作区版本冲突，请重新 stat 文件或 list 目录，再携带最新 revision。')
  const priorVersion=op==='restore'?prior(root,path,req.revision):undefined
  let text=priorVersion?.text
  if (op==='write' || op==='append') {
    if (typeof req.text!=='string' || req.text.includes('\0') || !req.text.isWellFormed()) return fail('请提供 UTF-8 文本。')
    text=op==='append'?old!.text+req.text:req.text
    if (Buffer.byteLength(text)>limit) return fail('单份 UTF-8 文本最多 1 MiB。')
  }
  const revision=op==='restore'?req.revision:text===undefined?before:digest(text)
  const db=journal(root,true)!
  try {
    db.exec('BEGIN IMMEDIATE')
    function save(id:string,body:string) {
      const result=db.prepare('INSERT OR IGNORE INTO versions VALUES(?,?)').run(id,body)
      if (!result.changes && db.prepare('SELECT body FROM versions WHERE revision=?').get(id)?.body!==body)
        fail('旧稿校验未通过，已保留工作文件。')
    }
    if (old) save(old.revision,old.text)
    if (text!==undefined) save(revision!,text)
    const {lastInsertRowid:id}=db.prepare(`INSERT INTO changes(at,actor,op,path,destination,previous,revision,status)
      VALUES(?,?,?,?,?,?,?,'pending')`).run(new Date(now).toISOString(),actor,discard?'discard':op,path,to??null,op==='restore'?null:before??null,revision??null)
    db.exec('COMMIT')
    mkdirSync(dirname(target),{recursive:true,mode:0o700})
    if (op==='mkdir') mkdirSync(target,{mode:0o700})
    else if (op==='move') renameSync(file,target)
    else if (op==='remove') {
      if (st!.isDirectory()) rmdirSync(file)
      else if (old || discard) {
        if (!sameFile(st!,lstatSync(file))) return fail('文件已变更，请重新读取。')
        unlinkSync(file)
      }
      else archive(root,file,st!,before!)
    }
    else if (priorVersion?.file) restoreFile(priorVersion.file,target,revision!)
    else atomic(target,text!)
    const current=op!=='remove' && inspect(target)
    const after=current && current.isDirectory()?dirRevision(current):revision
    db.prepare("UPDATE changes SET status='done',revision=? WHERE id=?").run(after??null,id)
    return {id,path:to??path,revision:after}
  } finally { db.close() }
}

export function workspace(root:string,req:WorkspaceRequest,actor:string,now:number) {
  try { return perform(realpathSync(root),req,actor,now) }
  catch (err) {
    if (err instanceof WorkspaceError) throw err
    throw new WorkspaceError('工作区读写异常，核对目录、权限、磁盘与 history，操作结果未确认。')
  }
}
