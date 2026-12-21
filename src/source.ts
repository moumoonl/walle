import { realpathSync, readFileSync, readdirSync, lstatSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Board } from './board.ts'
import { has } from './contracts.ts'

export class SourceError extends Error {}
export type Draft = { version:number, files:Record<string,string>, ready?:boolean, reason?:string, base?:string, publisher?:string, member?:string }
export type SourceRequest = {
  op:'list'|'read'|'patch'|'drop'|'publish', version?:number, path?:string, offset?:number,
  before?:string, after?:string, reason?:string
}

export function sources(root:string) {
  const paths = ['watchdog.ts','walle.ts','AGENTS.md','package.json']
  for (const folder of ['src','adapters','roles']) {
    for (const entry of readdirSync(join(root,folder),{recursive:true,withFileTypes:true})) {
      if (entry.isFile() && /\.(ts|md)$/.test(entry.name)) paths.push(relative(root,join(entry.parentPath,entry.name)))
    }
  }
  return paths
}

// 原目录保持不变。改动落在看板草稿中，由外部入口建立独立运行副本。
export function source(b:Board, role:string, req:SourceRequest, root:string) {
  root=realpathSync(root)
  if (!has(b,role,'evolve') || b.paused) throw new SourceError('未获演化职权或已暂停。')
  const d:Draft = b.draft ?? {version:0,files:{}}
  const {op,path='',before,after,reason}=req
  if (op==='list') return {version:d.version,ready:d.ready,files:sources(root).filter(x=>x!=='package.json'),
    changed:Object.keys(d.files),stale:!!d.base && d.base!==root}
  if (op!=='read' && (d.version!==req.version || d.ready)) throw new SourceError('草稿已提交或版本变化。')
  if (op==='drop') {
    b.draft={version:d.version+1,files:{}}
    return {version:b.draft.version}
  }
  if (d.base && d.base!==root) throw new SourceError('运行版本已切换，须丢弃失效草稿。')
  if (op==='publish') {
    if (!reason?.trim() || !Object.keys(d.files).length) throw new SourceError('需要改动及部署理由。')
    d.ready=true
    d.reason=reason
    d.publisher=role
    d.member=b.seats[role].member
    d.version++
    return {queued:true,version:d.version}
  }
  if (!/^(?:src\/(?:resources\/)?|adapters\/(?:llm\/)?)[a-zA-Z0-9_-]+\.ts$/.test(path) &&
      !/^(watchdog\.ts|walle\.ts|AGENTS\.md|roles\/[a-z]+\.md)$/.test(path)) throw new SourceError('路径超出应用源码。')
  const target=join(root,path)
  let text=d.files[path]
  if (text===undefined) {
    const file=lstatSync(target,{throwIfNoEntry:false})
    if (file && (!file.isFile() || file.nlink!==1 || !sources(root).includes(path))) throw new SourceError('只处理普通源码文件。')
    text=file ? readFileSync(target,'utf8') : ''
  }
  if (op==='read') {
    const offset=req.offset ?? 0
    return {version:d.version,text:text.slice(offset,offset+6000),next:offset+6000<text.length?offset+6000:undefined}
  }
  if (op!=='patch' || (!before && text) || (before && (!text.includes(before) || text.indexOf(before)!==text.lastIndexOf(before)))) {
    throw new SourceError('已有文件需匹配唯一原文。新文件省略 before。')
  }
  const updated=before ? text.replace(before,()=>after??'') : after??''
  if (!updated.trim() || updated.length>128000) throw new SourceError('源码为空或过长。')
  d.files[path]=updated
  d.base=root
  d.version++
  b.draft=d
  return {version:d.version,path,length:updated.length}
}
