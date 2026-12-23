// 这个目录只由守护进程管理。启动、选版和清理都不需要打开组织数据库。
import { copyFileSync, statfsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { protectedFile, contractVersion } from './foundation.mjs'
import { DatabaseSync } from 'node:sqlite'

export const editable = name => typeof name === 'string' && !protectedFile(name) && (
  /^(?:src\/(?:resources\/)?|adapters\/(?:llm\/)?)[a-zA-Z0-9_-]+\.ts$/.test(name) ||
  /^(watchdog\.ts|walle\.ts|AGENTS\.md|roles\/[a-z]+\.md)$/.test(name))
const build = /^build-[a-zA-Z0-9]{6}$/
const regular = path => lstatSync(path,{throwIfNoEntry:false})?.isFile()

export function copySources(base, dir) {
  const files = ['watchdog.ts','walle.ts','AGENTS.md','package.json','survival/foundation.mjs']
  for (const folder of ['src','adapters','roles']) {
    const source = join(base,folder)
    if (!lstatSync(source).isDirectory()) throw Error('源码路径异常。')
    for (const entry of readdirSync(source,{recursive:true,withFileTypes:true})) {
      if (entry.isFile() && /\.(ts|md)$/.test(entry.name)) files.push(relative(base,join(entry.parentPath,entry.name)))
    }
  }
  const hash = createHash('sha256')
  for (const name of files.sort()) {
    const file = join(base,name)
    if (!regular(file)) throw Error('缺少普通源码文件。')
    mkdirSync(dirname(join(dir,name)),{recursive:true})
    copyFileSync(file,join(dir,name))
    hash.update(name).update('\0').update(readFileSync(file)).update('\0')
  }
  return hash.digest('hex')
}

export function openVault(root) {
  const dir = join(root,'.walle','rescue')
  mkdirSync(dir,{recursive:true,mode:0o700})
  if (![dirname(dir),dir].every(p=>lstatSync(p).isDirectory())) throw Error('恢复目录不能使用链接。')
  // 只作互斥锁。进程崩溃时操作系统释放，和 board.sqlite 没有共享的锁或事务。
  const lock = new DatabaseSync(join(dir,'guard.lock'))
  try { lock.exec('BEGIN IMMEDIATE') }
  catch { lock.close(); throw Error('已有守护进程管理此组织，不能同时发布或创建检查点。') }
  const path = id => join(dir,id)
  const directory = id => typeof id==='string' && build.test(id) && lstatSync(path(id),{throwIfNoEntry:false})?.isDirectory()
  const valid = id => directory(id) && read(id+'/.snapshot')==='contract-'+contractVersion
  function read(key) {
    try { return readFileSync(path(key),'utf8').trim() } catch { return '' }
  }
  function write(key,value) {
    const tmp = path(key+'.tmp')
    rmSync(tmp,{force:true})
    writeFileSync(tmp,value,{mode:0o600,flag:'wx',flush:true})
    renameSync(tmp,path(key))
  }
  // state.json 是唯一提交点，current / active 仅作旧版本兼容和人工救援。
  let state
  try { state = JSON.parse(read('state.json')) } catch {}
  if (!state || state.format !== 1) {
    state = {format:1, factory:read('factory') || read('current'), current:read('current'),
      active:read('active'), stable:read('stable'), previous:read('previous')}
  }
  if ((state.active && directory(state.active) && !valid(state.active)) ||
      (state.pending && directory(state.pending.build) && !valid(state.pending.build))) {
    lock.close()
    throw Error('自主版本与当前母版数据契约不同，已停止。请保留原实例并单独迁移。')
  }
  const hadActive=!!state.active
  const keys = ['factory','current','stable','previous','active','failed']
  for (const key of keys) if (!(key==='failed'?directory:valid)(state[key])) delete state[key]
  if (state.pending && !valid(state.pending.build)) delete state.pending
  state.events = Array.isArray(state.events) ? state.events.slice(-32) : []
  state.extra = Array.isArray(state.extra) ? state.extra.filter(valid) : []
  if (!state.factory && state.current) state.factory=state.current
  if (!state.current && state.factory) state.current=state.factory
  if (hadActive && !state.active) state.active=state.stable??state.previous??state.current
  function save() {
    write('state.json', JSON.stringify(state))
    for (const key of keys) {
      if (!state[key]) rmSync(path(key),{force:true})
      else if (read(key)!==state[key]) write(key,state[key])
    }
  }
  function event(kind, id, info={}) {
    state.events = [...state.events.slice(-31),{at:new Date().toISOString(),kind,build:id,...info}]
  }
  function collect() {
    const keep = new Set([...keys.map(k=>state[k]),state.pending?.build,...state.extra])
    for (const name of readdirSync(dir)) {
      if (keep.has(name) || !directory(name)) continue
      // 只删除自己的临时/历史代码包。未知文件夹、链接和组织数据不属于清理范围。
      if (!regular(join(path(name),'.snapshot')) && !regular(join(path(name),'watchdog.ts'))) continue
      rmSync(path(name),{recursive:true,force:true})
    }
  }
  function snapshot(base) {
    const dest=mkdtempSync(join(dir,'build-'))
    try {
      writeFileSync(join(dest,'.snapshot'),'contract-'+contractVersion)
      const hash=copySources(base,dest)
      return {id:relative(dir,dest),dir:dest,hash}
    } catch (error) {
      rmSync(dest,{recursive:true,force:true})
      throw error
    }
  }
  function sampleSpace() {
    const now=Date.now()
    if (now-(state.space?.at(-1)?.at??0)<3600_000) return
    try {
      const fs=statfsSync(root)
      state.space=[...(state.space??[]).slice(-167),{at:now,available:fs.bavail*fs.bsize}]
      save()
    } catch { console.error('磁盘采样失败，检查可用空间。') }
  }
  function promote(id) {
    if (!id || state.stable===id) return
    if (state.previous && state.previous!==id) state.extra.unshift(state.previous)
    state.extra=[...new Set(state.extra.filter(x=>x!==id && x!==state.factory && x!==state.current))].slice(0,state.retain ?? 0)
    state.previous=state.stable
    state.stable=id
    event('healthy',id)
    save()
    collect()
  }
  return {dir,path,state,valid,save,event,snapshot,collect,promote,sampleSpace,close:()=>lock.close()}
}
