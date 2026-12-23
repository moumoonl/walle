import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Board } from './board.ts'
import type { Registry } from './resources/registry.ts'
import { has } from './contracts.ts'
import { containsCredential } from './communication.ts'
import { archivedTask } from './task-archive.ts'
import { record } from './resources/ledger.ts'
import { notify } from './wake.ts'
import { workspaceSnapshot } from './workspace.ts'

export class CapabilityError extends Error {}
export type CapabilityRequest = {
  op:'list'|'read'|'history'|'offer'|'register'|'note'|'retire'
  id?:string, title?:string, version?:number, text?:string, path?:string, revision?:string,
  card?:number, receipt?:string, reason?:string, resource?:string, program?:string, query?:string, offset?:number
}
type Reference = {card:number,rev:number,receipt?:string,status?:string}
export type Capability = {
  id:string, title:string, version:number, state:'offered'|'active'|'retired',
  origin:'partner'|'organization'|'host', resource?:string, program?:string,
  binding?:string|number, at?:string, by?:string, member?:string
}
type Revision = Capability & {op:string, reason?:string, ref?:Reference, path?:string, digest?:string, guideDigest?:string}
const databases = new WeakMap<Board,DatabaseSync>()
const hash = (s:string) => createHash('sha256').update(s).digest('hex')
const fail = (s:string):never=>{throw new CapabilityError(s)}
export function attachCapabilities(b:Board,db:DatabaseSync) { databases.set(b,db) }

// 明细及原文随登记操作在同一事务提交。看板只保存当前索引，版本共用相同正文。
function archive(b:Board) {
  const db=databases.get(b)
  if (!db?.isOpen) return fail('能力记录需要在组织事务内访问。')
  db.exec('CREATE TABLE IF NOT EXISTS capability_history(id TEXT, version INTEGER, meta TEXT NOT NULL, PRIMARY KEY(id,version)) WITHOUT ROWID;'+
    'CREATE TABLE IF NOT EXISTS capability_text(digest TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID')
  return db
}
function revision(b:Board,id:string,version:number):Revision {
  const row=archive(b).prepare('SELECT meta FROM capability_history WHERE id=? AND version=?').get(id,version)
  if (!row) return fail('没有找到对应的能力版本。')
  return JSON.parse(String(row.meta))
}
function original(b:Board,digest?:string) {
  if (!digest) return ''
  const row=archive(b).prepare('SELECT body FROM capability_text WHERE digest=?').get(digest)
  if (!row || typeof row.body!=='string' || hash(row.body)!==digest) return fail('能力原件校验失败，请核对备份。')
  return row.body
}

function storeText(db:DatabaseSync,text:string) {
  const digest=hash(text)
  const result=db.prepare('INSERT OR IGNORE INTO capability_text VALUES(?,?)').run(digest,text)
  if (!result.changes && db.prepare('SELECT body FROM capability_text WHERE digest=?').get(digest)?.body!==text)
    return fail('能力原件已损坏，不能继续覆盖。')
  return digest
}

// 已有资源及纯工具无需搬迁。纳入管理后以登记时的实际版本为准，改名不能恢复已撤销权限。
export function externalAllowed(b:Board,resource:string,fingerprint?:string):boolean {
  const item=b.capabilities?.find(c=>c.resource===resource)
  return !item || (item.state==='active' && item.binding===fingerprint)
}
export function programAllowed(b:Board,name:string,version:number) {
  const item=b.capabilities?.find(c=>c.program===name)
  return !item || (item.state==='active' && item.binding===version)
}
function canRead(b:Board,role:string,resource?:string,reg?:Registry) {
  if (!resource || role==='human' || role==='partner' || has(b,role,'resources')) return true
  const a=reg?.tools.get(resource)?.adapter
  if (!a) return false
  const fp=a.external?a.fingerprint:undefined
  return externalAllowed(b,resource,fp) && b.resources?.grants.some(g=>
    g.role===role && g.member===b.seats[role]?.member && g.resource===resource && g.fingerprint===fp)
}
function directory(b:Board,role:string,reg:Registry):Capability[] {
  const rows=(b.capabilities??[]).filter(c=>canRead(b,role,c.resource,reg))
  for (const [id,{adapter}] of reg.tools) {
    if (!canRead(b,role,id,reg) || rows.some(c=>c.resource===id)) continue
    rows.push({id:'resource:'+id,title:adapter.descriptor.name,resource:id,version:0,state:'active',origin:'host'})
  }
  for (const p of b.programs??[]) {
    if (p.current?.event!=='tool' || rows.some(c=>c.program===p.name)) continue
    rows.push({id:'program:'+p.name,title:p.current.description.slice(0,160),program:p.name,version:0,state:'active',origin:'organization'})
  }
  return rows
}
function summary(b:Board,reg:Registry,item:Capability) {
  const {binding,...row}=item
  let availability:string|undefined
  if (row.resource) {
    const adapter=reg.tools.get(row.resource)?.adapter
    availability=!adapter?'missing':row.version && binding!==(adapter.external?adapter.fingerprint:undefined)?'changed':adapter.status()
  } else if (row.program) {
    const p=b.programs?.find(p=>p.name===row.program && p.current?.event==='tool')
    availability=!p?'missing':row.version && binding!==p.version?'changed':'ready'
  }
  return {...row,availability:row.state==='retired'?'retired':availability}
}

export function capabilityBrief(b:Board,role:string) {
  // 原有的资源、程序各有专用索引，只额外提示组织自行登记的项目。
  const rows=b.capabilities?.filter(c=>c.state!=='retired' && canRead(b,role,c.resource))
  if (!rows?.length) return
  return {count:rows.length,entries:rows.slice(-6).map(({id,title,version,state})=>({id,title:title.slice(0,80),version,state}))}
}

function sourceRef(b:Board,req:CapabilityRequest) {
  if (req.card===undefined) {
    if (req.receipt) return fail('引用回执须同时提供卡号。')
    return {}
  }
  const card=b.cards.find(c=>c.id===req.card)??archivedTask(b,req.card)
  if (!card) return fail('找不到来源卡片。')
  const receipt=card.receipts?.find(r=>r.id===req.receipt)
  if (req.receipt && !receipt) return fail('回执不属于指定的任务。')
  const ref:Reference={card:card.id,rev:card.rev,receipt:receipt?.id,status:receipt?.status}
  const human=card.notes[0]?.by==='human' ? card.notes[0].text : undefined
  return {ref,human,output:receipt?.output}
}
function paginate<T>(items:T[],offset:number) {
  return {entries:items.slice(offset,offset+16),next:items.length>offset+16 ? offset+16 : undefined}
}
function page(text:string,offset:number) {
  let end=Math.min(offset+4000,text.length)
  if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--
  return {text:text.slice(offset,end),next:end<text.length?end:undefined}
}

export function capability(root:string,b:Board,role:string,req:CapabilityRequest,now:number,reg:Registry) {
  const {op,id,version,offset=0}=req
  if (role!=='human' && !Object.hasOwn(b.seats,role)) return fail('岗位不存在。')
  if (!Number.isSafeInteger(offset) || offset<0 || (version!==undefined && (!Number.isSafeInteger(version)||version<0)))
    return fail('无效的版本或偏移。')
  const items=directory(b,role,reg)
  if (op==='list') {
    const q=req.query?.trim().toLowerCase()
    const rows=q?items.filter(c=>[c.id,c.title,c.resource,c.program,c.state].join(' ').toLowerCase().includes(q)):items
    const result=paginate(rows,offset)
    return {...result,total:rows.length,entries:result.entries.map(c=>summary(b,reg,c))}
  }
  if (!id) return fail('请填写能力 id。')
  const old=items.find(c=>c.id===id)??items.find(c=>(c.resource && 'resource:'+c.resource===id)||(c.program && 'program:'+c.program===id))
  if (op==='read' || op==='history') {
    if (!old) return fail('该能力没有登记或本席不可见。')
    if (op==='history') {
      const rows=old.version ? archive(b).prepare('SELECT meta FROM capability_history WHERE id=? ORDER BY version DESC LIMIT 17 OFFSET ?')
        .all(old.id,offset).map(r=>JSON.parse(String(r.meta)) as Revision) : []
      return {entries:rows.slice(0,16).map(({binding,digest,guideDigest,...r})=>({...r,reason:r.reason?.slice(0,200)})),next:rows.length>16?offset+16:undefined}
    }
    const n=version??old.version
    if (n===0 && old.version) return fail('请指定登记后的版本号。')
    const r=n ? revision(b,old.id,n) : undefined
    const material=r?original(b,r.digest):''
    const current=n===old.version
    const entry=summary(b,reg,r??old)
    const adapter=old.resource ? reg.tools.get(old.resource)?.adapter : undefined
    const script=b.programs?.find(p=>p.name===old.program)?.current
    // 历史查询固定在登记时的说明。默认阅读当前说明，可对照 changed 后决定是否重新登记。
    const live=adapter?.external ? adapter.guide : script?.description
    const guide=current && version===undefined && live ? live : r ? original(b,r.guideDigest) : live
    const body=material+(guide && material!==guide?(material?'\n\n':'')+guide:'')
    return {...entry,op:r?.op,path:r?.path,ref:r?.ref,reason:r?.reason,
      ...page(body,offset),current,capabilities:current?adapter?.descriptor.capabilities:undefined,
      ...(current && adapter?.external && adapter.files ? {files:true} : {})}
  }
  if (role==='human' || b.paused || b.stopped || b.seats[role].suspended) return fail('仅运行中的在岗成员可操作。')
  if (!['offer','register','note','retire'].includes(op)) return fail('未知的能力操作。')
  if (old && old.id!==id) return fail('该工具已绑定，请使用目录中的 id '+old.id)
  if (!old && (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,63}$/u.test(id) || b.capabilities?.some(c=>c.id===id)))
    return fail('请选择未被占用的 id，使用 1 至 64 位文字、数字、点、短横线或下划线。')
  if ((old && version!==old.version) || (!old && version!==undefined && version!==0)) return fail('能力版本已变化，请重新读取。')
  if (op==='offer' && old) return fail('已存在的能力可用 note 补充反馈。')
  if (!old && (op==='retire'||op==='note')) return fail('找不到已登记的能力。')
  if (op!=='register' && (req.resource || req.program)) return fail('只有 register 可以绑定已接入的资源或纯工具。')
  if ((op==='note'||op==='retire') && (req.path||req.text||req.title)) return fail('备注或停用请用 reason，不能同时修改内容。')
  if (op==='note' && !req.reason && !req.receipt) return fail('请填写判断依据，或引用实际回执。')
  if (op==='note' && !old?.version) return fail('请先登记该能力。')
  const resource=old?.resource??req.resource, program=old?.program??req.program
  if ((resource && program) || (req.resource && req.resource!==resource) || (req.program && req.program!==program))
    return fail('同一能力只绑定一个工具，请分别登记。')
  if (op==='register'||op==='retire') {
    const allowed=resource ? has(b,role,'resources') : program ? has(b,role,'evolve') :
      has(b,role,'govern') || has(b,role,'resources')
    if (!allowed) return fail('登记或停用需要对应的资源、编程或治理职权。')
  }
  if (b.capabilities?.some(c=>c.id!==id && ((resource && c.resource===resource)||(program && c.program===program))))
    return fail('该工具有独立的能力记录，请在原记录上变更。')
  const {ref,human,output}=sourceRef(b,req)
  const previous=old?.version ? revision(b,id,old.version) : undefined
  const title=(req.title??old?.title??id).trim()
  if (!title || title.length>160 || /[\r\n]/.test(title)) return fail('请提供简短的能力标题。')
  let text:string|undefined, path=previous?.path, binding=old?.binding
  let guide:string|undefined
  if (op==='register'||op==='offer') {
    if (req.path) {
      if (req.text) return fail('正文与文档路径只需提供一项。')
      const file=workspaceSnapshot(root,req.path)
      if (req.revision && req.revision!==file.revision) return fail('工作区文件已变更。')
      text=file.text
      path=req.path
    } else {
      if (req.revision) return fail('请同时提供工作区 path。')
      text=req.text??(req.receipt?output:!previous?human:undefined)
      if (text!==undefined) path=undefined
    }
    if (resource) {
      const adapter=reg.tools.get(resource)?.adapter
      if (!adapter) return fail('尚未接入此资源，请查目录或先提交线索。')
      binding=adapter.external?adapter.fingerprint:undefined
      guide=adapter.external?adapter.guide:undefined
    }
    if (program) {
      const tool=b.programs?.find(p=>p.name===program && p.current?.event==='tool')
      if (!tool) return fail('请先通过 program 安装组织纯工具。')
      binding=tool.version
      guide=tool.current?.description
    }
    if (!text?.trim() && !previous?.digest && !resource && !program) return fail('请提供说明、工作文档、人的反馈卡或有效回执。')
  }
  if ([id,title,req.reason,req.path,text,guide].some(x=>x && containsCredential(x))) return fail('疑似包含凭据，请在本地单独配置。')
  const at=new Date(now).toISOString(), member=b.seats[role].member
  const next:Capability={id,title,resource,program,binding,version:(old?.version??0)+1,
    state:op==='offer'?'offered':op==='retire'?'retired':op==='register'?'active':old!.state,
    origin:old?.origin??(role==='partner' && human?'partner':'organization'),at,by:role,member}
  const db=archive(b)
  const digest=text!==undefined ? storeText(db,text) : previous?.digest
  const guideDigest=guide!==undefined ? storeText(db,guide) : previous?.guideDigest
  const item:Revision={...next,op,path,digest,guideDigest,reason:req.reason,ref:ref??(op==='register' && text===undefined?previous?.ref:undefined)}
  db.prepare('INSERT INTO capability_history VALUES(?,?,?)').run(id,next.version,JSON.stringify(item))
  b.capabilities=[...(b.capabilities??[]).filter(c=>c.id!==id),next]
  if (resource && (op==='retire'||(old?.resource && old.version && old.binding!==binding))) {
    // 不主动重放或取消已经发出的请求。新调用以及尚未启动的预留会重新核权。
    const state=b.resources
    if (state) state.grants=state.grants.filter(g=>{
      if (g.resource!==resource) return true
      record(b,now,{...g,operator:member,status:'revoked',code:'capability_change',units:0})
      return false
    })
  }
  if (op==='offer' && role==='partner') notify(b,'commander','capability:'+id,'伙伴转交新能力 '+id+'，请查阅说明并自主决定如何处理。',now,role)
  return summary(b,reg,next)
}
