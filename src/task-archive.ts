import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Board } from './board.ts'
import { has } from './contracts.ts'
import { activePlan } from './wake.ts'

type Card = Board['cards'][number]
export type ArchiveRequest = {
  op: 'archive' | 'restore' | 'list' | 'read', card?: number, rev?: number, reason?: string,
  query?: string, offset?: number, version?: number
}
export type ArchiveRow = {
  card: number, version: number, rev: number, meta: string, body: string, restored: string | null
}
export class ArchiveError extends Error {}

const connections = new WeakMap<Board, DatabaseSync>()
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
const size = 12
const digest = (body:string) => createHash('sha256').update(body).digest('hex')

// 与看板共用一个 SQLite 事务。每个版本只写入一次原件，恢复只补签恢复记录。
function initialize(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_archive (
      card INTEGER NOT NULL, version INTEGER NOT NULL, rev INTEGER NOT NULL,
      meta TEXT NOT NULL, body TEXT NOT NULL, restored TEXT, PRIMARY KEY(card, version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS task_archived ON task_archive(card) WHERE restored IS NULL;
    CREATE TABLE IF NOT EXISTS archived_receipts (receipt TEXT PRIMARY KEY, card INTEGER NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS receipt_by_card ON archived_receipts(card);
  `)
}
function save(db: DatabaseSync, row: ArchiveRow, card: Card) {
  db.prepare('INSERT INTO task_archive (card,version,rev,meta,body,restored) VALUES (?,?,?,?,?,?)')
    .run(row.card, row.version, row.rev, row.meta, row.body, row.restored)
  if (!row.restored && card.receipts?.length) {
    const index = db.prepare('INSERT INTO archived_receipts VALUES (?,?)')
    for (const r of card.receipts) index.run(r.id, row.card)
  }
}

export function attachTaskArchive(b: Board, db: DatabaseSync) {
  connections.set(b,db)
  if (b.taskHistory?.length) {
    initialize(db)
    for (const row of b.taskHistory) save(db,row,JSON.parse(row.body))
    delete b.taskHistory
  }
}
function database(b: Board) {
  const db=connections.get(b)
  if (db && !db.isOpen) throw new ArchiveError('任务档案请在看板事务内读取。')
  return db
}

// 有无 tasks 字段也区分从未建档和已全部恢复的实例，正常巡检不遍历历史。
export function archiveCount(b: Board) { return b.archivedCounts?.tasks ?? 0 }

function lookup(b: Board, card: number, version?: number): ArchiveRow | undefined {
  if (b.archivedCounts?.tasks === undefined || !positive(card)) return
  const db=database(b)
  if (!db) return b.taskHistory?.findLast(row => row.card===card && (!version || version===row.version))
  return (version
    ? db.prepare('SELECT * FROM task_archive WHERE card=? AND version=?').get(card,version)
    : db.prepare('SELECT * FROM task_archive WHERE card=? ORDER BY version DESC LIMIT 1').get(card)) as ArchiveRow | undefined
}
function original(row: ArchiveRow): Card {
  if (digest(row.body)!==JSON.parse(row.meta).digest) throw new ArchiveError('任务原件校验失败，请核对备份。')
  const c=JSON.parse(row.body) as Card
  if (c.id!==row.card || c.rev!==row.rev || !['done','declined'].includes(c.stage)) {
    throw new ArchiveError('任务原件与归档索引不符，请核对备份。')
  }
  return c
}
export function archivedTask(b: Board, id: number): Card | undefined {
  if (!archiveCount(b)) return
  const row=lookup(b,id)
  if (row && !row.restored) return original(row)
}
export function archivedReceiptCard(b: Board, id: string): Card | undefined {
  if (!archiveCount(b)) return
  const db=database(b)
  if (db) {
    const hit=db.prepare('SELECT card FROM archived_receipts WHERE receipt=?').get(id)
    if (hit) return archivedTask(b,Number(hit.card))
  } else {
    for (const row of b.taskHistory??[]) {
      if (row.restored) continue
      const card=original(row)
      if (card.receipts?.some(r=>r.id===id)) return card
    }
  }
}
function summary(row: Omit<ArchiveRow,'body'>) {
  const {staffing,digest,...meta}=JSON.parse(row.meta)
  return {card:row.card,version:row.version,rev:row.rev,...meta,archived:!row.restored,
    restored:row.restored ? JSON.parse(row.restored) : undefined}
}

// 默认只列已移出看板的任务。传入卡号后可查历次快照，包括已经恢复的旧版本。
function list(b: Board, card: number|undefined, query: string, offset: number) {
  if (b.archivedCounts?.tasks === undefined) return {entries:[]}
  const db=database(b)
  let rows: Omit<ArchiveRow,'body'>[]
  if (db) {
    const where=card ? 'card=?' : 'restored IS NULL'
    const search=query ? ' AND (instr(lower(meta),lower(?)) OR instr(lower(body),lower(?)))' : ''
    rows=db.prepare('SELECT card,version,rev,meta,restored FROM task_archive WHERE '+where+search+
      ' ORDER BY rowid DESC LIMIT ? OFFSET ?').all(...(card?[card]:[]),...(query?[query,query]:[]),size+1,offset) as typeof rows
  } else {
    rows=(b.taskHistory??[]).filter(r=>(card ? r.card===card : !r.restored) &&
      (!query || (r.meta+r.body).toLowerCase().includes(query.toLowerCase()))).reverse().slice(offset,offset+size+1)
  }
  return {entries:rows.slice(0,size).map(row=>{
    const item=summary(row)
    if (item.restored) item.restored.reason=item.restored.reason.slice(0,100)
    return {...item,title:item.title.slice(0,120),reason:item.reason.slice(0,100)}
  }),next:rows.length>size ? offset+size : undefined}
}

export function taskArchive(b: Board, role: string, req: ArchiveRequest, now: number) {
  const {op,card,rev,version,reason,offset=0,query=''}=req
  if (role!=='human' && !Object.hasOwn(b.seats,role)) throw new ArchiveError('岗位不存在。')
  if (!Number.isSafeInteger(offset) || offset<0 || (card!==undefined && !positive(card)) ||
      (version!==undefined && (!positive(version) || !card))) throw new ArchiveError('请核对卡号、归档版本或偏移。')
  if (op==='list') return list(b,card,query,offset)
  if (!card) throw new ArchiveError('请提供卡号。')
  const row=lookup(b,card,version)
  if (op==='read') {
    if (!row) throw new ArchiveError('找不到归档版本。')
    const text=JSON.stringify(original(row),(key,v)=>key==='owner' || key==='session' ? undefined : v)
    let end=Math.min(offset+4800,text.length)
    if (end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--
    return {...summary(row), text:text.slice(offset,end), next:end<text.length ? end : undefined}
  }
  if (b.paused || b.stopped || !has(b,role,'dispatch') || b.seats[role].suspended) {
    throw new ArchiveError('归档与恢复需要在岗的 dispatch 职权，暂停时不可变更。')
  }
  if (!positive(rev) || !reason?.trim()) throw new ArchiveError('请提供卡片版本 rev 和操作理由。')
  const stamp={at:new Date(now).toISOString(),by:role,member:b.seats[role].member,reason}
  const db=database(b)
  const live=b.cards.find(c=>c.id===card)
  if (op==='archive') {
    if (version!==undefined) throw new ArchiveError('新归档请只提供卡片 rev，归档版本由系统分配。')
    if (!live || live.rev!==rev || (row && !row.restored)) throw new ArchiveError('事项已变更或已归档，请重读最新版本。')
    if (!['done','declined'].includes(live.stage)) throw new ArchiveError('当前状态不可归档，仅允许已完成或已拒绝的任务。')
    if (live.pendingResource || live.owner) throw new ArchiveError('事项仍有在途资源或领取人。')
    if (b.alarms.some(a=>activePlan(a) && a.trigger.kind==='when' && a.trigger.card===card)) {
      throw new ArchiveError('请先撤销相关状态提醒。')
    }
    const body=JSON.stringify(live)
    const meta=JSON.stringify({...stamp,role:live.role,stage:live.stage,title:live.title,staffing:b.staffing?.length??0,digest:digest(body)})
    const saved:ArchiveRow={card,version:(row?.version??0)+1,rev,meta,body,restored:null}
    if (db) {
      if (b.archivedCounts?.tasks===undefined) initialize(db)
      save(db,saved,live)
    } else (b.taskHistory??=[]).push(saved)
    ;(b.archivedCounts??={}).tasks=archiveCount(b)+1
    b.cards=b.cards.filter(c=>c!==live)
    return {card,version:saved.version,rev,archived:true}
  }
  if (op!=='restore' || !row || row.restored || live || row.rev!==rev) {
    throw new ArchiveError('归档已恢复、版本已变更或不存在，请重读最新版本。')
  }
  const restored=original(row)
  // 保留原状态。若职责已被撤销，后续显式 reopen 由指挥官接回，不交给同名新岗。
  const start=JSON.parse(row.meta).staffing
  if (!Object.hasOwn(b.seats,restored.role) ||
      b.staffing?.slice(start).some(s=>s.action==='retire' && s.role===restored.role)) restored.retired=true
  restored.rev++
  const receipt=JSON.stringify(stamp)
  if (db) {
    db.prepare('UPDATE task_archive SET restored=? WHERE card=? AND version=? AND restored IS NULL')
      .run(receipt,card,row.version)
    db.prepare('DELETE FROM archived_receipts WHERE card=?').run(card)
  } else row.restored=receipt
  b.archivedCounts!.tasks=archiveCount(b)-1
  b.cards.push(restored)
  return {card,version:row.version,rev:restored.rev,archived:false,stage:restored.stage}
}
