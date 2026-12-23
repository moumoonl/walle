import type { Board } from './board.ts'
import { has, receiver } from './contracts.ts'

export class PanelError extends Error {}
type Card = Board['cards'][number]
type Panel = {
  id: string, version: number, title: string, summary: string, mode: 'all' | 'manual',
  archived?: true, by?: string, at?: string
}
export type Panels = Record<string, Panel>
// 视图只在卡上记显式选择。归档和恢复携带原有分组，没有另一份任务、锁或状态要同步。
export type PanelLinks = Record<string, { visible: boolean, group?: string, pin?: boolean }>
export type PanelRequest = {
  op: 'list' | 'read' | 'create' | 'update' | 'archive' | 'restore' | 'show' | 'hide'
  id?: string, version?: number, title?: string, summary?: string, mode?: Panel['mode'],
  cards?: number[], group?: string, pin?: boolean, offset?: number
}

const globalPanel: Panel = { id:'global', title:'全局看板', version:0, summary:'', mode:'all' }
const excerpt = (s:string, n:number) => s.length > n ? s.slice(0,n)+'…' : s
const visible = (c: Card, p: Panel) => c.panels?.[p.id]?.visible ?? p.mode === 'all'
function known(b: Board, id: string) {
  return b.panels && Object.hasOwn(b.panels, id) ? b.panels[id] : id==='global' ? globalPanel : undefined
}
export function panelMeta(b: Board, id='global'): Panel {
  const p=known(b,id)
  if (!p) throw new PanelError('未找到看板，请先查看目录。')
  return { ...p }
}

function others(b: Board) {
  return Object.values(b.panels ?? {}).filter(p=>p.id!=='global')
}

// 分组按首次出现的次序展示。置顶与常规分开，组内保留卡片顺序，不改变派工或执行次序。
export function panelCards(b: Board, id='global'): Board['cards'] {
  const p=panelMeta(b,id)
  const pinned=new Map<string,Card[]>(), normal=new Map<string,Card[]>()
  for (const c of b.cards) {
    if (!visible(c,p)) continue
    const link=c.panels?.[id], group=link?.group ?? ''
    const groups=link?.pin ? pinned : normal
    if (!groups.has(group)) groups.set(group,[])
    groups.get(group)!.push(c)
  }
  return [...pinned.values(),...normal.values()].flat()
}

// 展示范围不影响本人未结事项、交付接收人和定向通知。旧会话与手工接班也沿用同一范围。
export function responsible(b: Board, role: string, c: Card) {
  return c.stage!=='done' && c.stage!=='declined' &&
    (c.role===role || (c.stage==='review' && receiver(b,c.role)===role))
}

export function roleCards(b:Board,role:string,inbox:Board['inbox']) {
  const shown=panelCards(b)
  const linked=new Set(inbox.flatMap(n=>n.cardIds ?? (n.reviewCard ? [n.reviewCard] : [])))
  const relevant=b.cards.filter(c=>responsible(b,role,c) || linked.has(c.id) || c.pendingResource)
  return [...new Set([...shown,...relevant])]
}

export function panelInbox(b:Board,ids:Set<number>): Board['inbox'] {
  return b.inbox.flatMap(n=>{
    const refs=n.cardIds ?? (n.reviewCard ? [n.reviewCard] : [])
    const cardIds=refs.filter(id=>ids.has(id))
    if (!cardIds.length) return []
    if (cardIds.length===refs.length) return [n]
    // 合并提醒只摘取当前看板涉及的编号，不把其他任务的消息原文带过来。
    return [{id:n.id,role:n.role,alarm:n.alarm,created:n.created,from:n.from,
      cause:'shared',reason:'关联提醒 #'+cardIds.join('、#'),cardIds,count:cardIds.length}]
  })
}

export function cardPanels(b: Board, card: number): string[] {
  const c=b.cards.find(c=>c.id===card)
  return c ? others(b).filter(p=>!p.archived && visible(c,p)).map(p=>p.id) : []
}

// 自动简报只传全局重点与几张相关看板的索引。目录和原卡按需展开。
export function panelIndex(b: Board, role: string, inbox: Board['inbox']=[]) {
  const all=others(b), active=all.filter(p=>!p.archived)
  const focus=new Set(inbox.flatMap(n=>n.cardIds ?? (n.reviewCard ? [n.reviewCard] : [])))
  const priority=new Map<string,number>()
  const pins=new Map<string,number[]>()
  for (const c of b.cards) {
    if (!c.panels) continue
    const mine=responsible(b,role,c)
    for (const [id,link] of Object.entries(c.panels)) {
      if (!link.visible) continue
      const rank=focus.has(c.id) ? 3 : mine ? 2 : link.pin ? 1 : 0
      priority.set(id,Math.max(rank,priority.get(id) ?? 0))
      if (link.pin) {
        if (!pins.has(id)) pins.set(id,[])
        if (pins.get(id)!.length<4) pins.get(id)!.push(c.id)
      }
    }
  }
  const first=active.sort((a,b)=>(priority.get(b.id) ?? 0)-(priority.get(a.id) ?? 0) ||
    (b.at ?? '').localeCompare(a.at ?? '')).slice(0,5)
  const brief=(p:Panel)=>({id:p.id,version:p.version,title:excerpt(p.title,60),mode:p.mode,
    summary:p.summary ? excerpt(p.summary,p.id==='global'?360:140) : undefined, pins:pins.get(p.id)})
  return {global:brief(panelMeta(b)),entries:first.map(brief),omitted:active.length-first.length,
    archived:all.length-active.length}
}

function rows<T>(items:T[], offset:number) {
  const entries=items.slice(offset,offset+16)
  const next=offset+entries.length
  return {entries,total:items.length,next:next<items.length?next:undefined}
}

function validateText(value: string, max: number, multi=false) {
  if (typeof value!=='string' || value.length>max || value.includes('\0') || (!multi && /[\r\n]/.test(value))) {
    throw new PanelError('看板文本无效或超过 '+max+' 字。')
  }
  return value.trim()
}

export function panel(b: Board, role: string, req: PanelRequest, now: number) {
  const {op,id='global',offset=0}=req
  if (!Number.isSafeInteger(offset) || offset<0) throw new PanelError('看板偏移须为非负整数。')
  if (op==='list') {
    const panels=[panelMeta(b),...others(b).sort((a,b)=>Number(!!a.archived)-Number(!!b.archived))]
    const page=rows(panels,offset)
    return {...page,entries:page.entries.map(p=>({...p,summary:excerpt(p.summary,120),
      count:b.cards.filter(c=>visible(c,p)).length}))}
  }
  if (op==='read') {
    const p=panelMeta(b,id)
    const {entries,...page}=rows(panelCards(b,id),offset)
    const cards=entries.map(c=>({id:c.id,rev:c.rev,title:excerpt(c.title,128),stage:c.stage,role:c.role,
      group:c.panels?.[id]?.group,pin:!!c.panels?.[id]?.pin,goal:c.goal,dependsOn:c.dependsOn}))
    return {...p,...page,cards}
  }

  if (b.paused || b.stopped || !Object.hasOwn(b.seats,role) || b.seats[role].suspended || !has(b,role,'dispatch')) {
    throw new PanelError('管理看板须由在职、有 dispatch 职权的岗位在组织运行时操作。')
  }
  if (!['create','update','show','hide','archive','restore'].includes(op)) throw new PanelError('未知看板操作。')
  if (typeof id!=='string' || !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(id) ||
      Object.hasOwn(Object.prototype,id) || ['owner','session','delivered','balanceHistory'].includes(id)) {
    throw new PanelError('看板标识须为 1 至 64 个字母、汉字、数字、短横线或下划线，首位用字母、汉字或数字，避免保留名。')
  }
  const old=known(b,id)
  if (op==='create') {
    if (old) throw new PanelError('看板标识已被使用。封存看板可恢复。')
    if (req.version!==undefined && req.version!==0) throw new PanelError('创建看板的初始版本为 0。')
  } else {
    if (!old) throw new PanelError('看板不存在。')
    if (req.version!==old.version) throw new PanelError('看板版本已变化，请重读后再修改。')
    if (old.archived && op!=='restore') throw new PanelError('请先恢复已封存的看板。')
    if (!old.archived && op==='restore') throw new PanelError('该看板未封存。')
    if (op==='archive' && id==='global') throw new PanelError('全局看板不能封存。')
  }
  if (op!=='create' && op!=='update' && (req.title!==undefined || req.summary!==undefined || req.mode!==undefined)) {
    throw new PanelError('调整标题、摘要或收录方式请用 update。')
  }
  const next:Panel={id,title:'',summary:'',mode:'manual',...old,
    version:(old?.version ?? 0)+1,by:b.seats[role].member,at:new Date(now).toISOString()}
  if (op==='create' || op==='update') {
    if (req.title!==undefined) next.title=validateText(req.title,160)
    if (!next.title) throw new PanelError('请填写看板标题。')
    if (req.summary!==undefined) next.summary=validateText(req.summary,4096,true)
    if (req.mode!==undefined) {
      if (req.mode!=='all' && req.mode!=='manual') throw new PanelError('收录方式须为 all 或 manual。')
      next.mode=req.mode
    }
    if (op==='update' && req.mode===undefined && req.title===undefined && req.summary===undefined) {
      throw new PanelError('请填写标题、摘要或收录方式。')
    }
  } else if (op==='archive') next.archived=true
  else if (op==='restore') delete next.archived

  // 批量修改先校验全部目标。看板版本只约束展示选择，任务的执行版本由看板动作独立维护。
  if (op==='show' || op==='hide' || (op==='create' && req.cards!==undefined)) {
    if (!Array.isArray(req.cards) || !req.cards.length || req.cards.some(id=>!Number.isSafeInteger(id) || id<1)) {
      throw new PanelError('请提供要调整的卡号数组。')
    }
    const ids=new Set(req.cards)
    const cards=b.cards.filter(c=>ids.has(c.id))
    if (cards.length!==ids.size) throw new PanelError('任务不存在或已归档，请重读看板。')
    const group=req.group===undefined ? undefined : validateText(req.group,80)
    if (req.pin!==undefined && typeof req.pin!=='boolean') throw new PanelError('pin 须为布尔值。')
    for (const c of cards) {
      const link={...c.panels?.[id],visible:op!=='hide'}
      if (group!==undefined) link.group=group || undefined
      if (req.pin!==undefined) link.pin=req.pin
      ;(c.panels??={})[id]=link
    }
  } else if (req.cards!==undefined || req.group!==undefined || req.pin!==undefined) {
    throw new PanelError('调整收录、分组和置顶请用 show 或 hide 并填写卡号。')
  }
  ;(b.panels??={})[id]=next
  // 沿用活动档案和历史检索，不推送为定向消息。旧版摘要与分组操作可按看板标识查回。
  const record={op,...next,cards:req.cards,group:req.group,pin:req.pin}
  ;(b.activity??=[]).push({role,member:b.seats[role].member,at:next.at!,summary:'看板变更 '+JSON.stringify(record)})
  return {...next,count:b.cards.filter(c=>visible(c,next)).length}
}
