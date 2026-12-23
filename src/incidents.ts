import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Board } from './board.ts'
import { SourceError } from './source.ts'

type Fault={at:string,kind:string,build:string,file?:string,line?:number,kindOfFault?:string,comparedWith?:string}
const clean=(text:string)=>text.replace(/sk-[\w-]{8,}|Bearer\s+\S+|^.*(?:password|api[_-]?key|secret|private[_-]?key)\s*[:=].*$/gim,'[已隐藏]')
function local(base:string,path:string) {
  const file=join(base,path)
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if (!stat?.isFile() || stat.size>1024*1024 || realpathSync(file)!==file) return
  return readFileSync(file,'utf8')
}

// 只查看现存快照中的程序文本。故障记录与发布历史并列，不能从异常位置断定责任或外部影响。
export function incidentArchive(root:string,b:Board,id?:string,offset=0) {
  if (!Number.isSafeInteger(offset) || offset<0) throw new SourceError('无效档案偏移。')
  const dir=join(realpathSync(root),'.walle','rescue')
  const raw=local(dir,'state.json')
  let events:Fault[]
  try { events=raw ? JSON.parse(raw).events.filter((e:Fault)=>e.kind==='fault').reverse() : [] }
  catch { throw new SourceError('恢复记录暂不可读。') }
  const entries=events.map(e=>({id:e.build+'@'+e.at,...e}))
  if (!id) return {entries:entries.slice(offset,offset+10),next:offset+10<entries.length?offset+10:undefined}
  const fault=entries.find(e=>e.id===id || e.build===id)
  if (!fault) throw new SourceError('未找到故障，先查阅档案目录。')
  const release=b.releases?.findLast(r=>r.build===fault.build)
  const files=new Set([fault.file,...(release?.files??[])])
  const lines=[JSON.stringify({fault,release,unresolved:b.cards.flatMap(c=>c.pendingResource?[c.pendingResource]:[])})]
  const read=(build:string|undefined,file:string)=>build && /^build-[a-zA-Z0-9]{6}$/.test(build)
    ? local(dir,join(build,file))?.split('\n') : undefined
  for (const file of files) {
    if (!file || !/^(?:(?:src(?:\/resources)?|adapters(?:\/llm)?)\/[\w-]+\.ts|roles\/[a-z]+\.md|watchdog\.ts)$/.test(file)) continue
    const bad=read(fault.build,file)
    const good=read(fault.comparedWith,file)
    if (!bad) { lines.push(file+' 没有可用的故障副本。'); continue }
    if (!good) {
      const pos=(fault.file===file ? fault.line??1 : 1)-1
      lines.push(file+' 缺少对照版本，仅显示附近源码。',...bad.slice(Math.max(0,pos-4),pos+5))
      continue
    }
    let start=0,end=0
    while(start<bad.length && bad[start]===good[start]) start++
    while(end<Math.min(bad.length,good.length)-start && bad.at(-1-end)===good.at(-1-end)) end++
    if (start===bad.length && bad.length===good.length) continue
    lines.push(file+' 从第 '+(start+1)+' 行开始，对照版本与故障版本变更范围',
      ...good.slice(start,good.length-end).map(s=>'- '+s), ...bad.slice(start,bad.length-end).map(s=>'+ '+s))
  }
  const text=clean(lines.join('\n'))
  return {id:fault.id,text:text.slice(offset,offset+3500),next:offset+3500<text.length?offset+3500:undefined}
}
