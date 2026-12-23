import type { DatabaseSync } from 'node:sqlite'
import type { Board } from './board.ts'

// 近期活动与工作共用事务。历史仅追加，按需查原文，编号不随轮换改变。
const kinds = ['activity','ledger','toolLog','roleArchives'] as const
type Kind = typeof kinds[number]
const databases = new WeakMap<Board,DatabaseSync>()
function rows(b:Board, kind:Kind) {
  return (kind==='ledger' ? b.resources?.ledger : b[kind]) ?? []
}
export function attachHistory(b:Board,db:DatabaseSync) { databases.set(b,db) }

export function historyCount(b:Board, kind:Kind) {
  return (b.archivedCounts?.[kind]??0)+rows(b,kind).length
}
function read<T>(b:Board,kind:Kind,tail:T[]):T[] {
  const count=b.archivedCounts?.[kind]??0
  if (!count) return tail
  const db=databases.get(b)
  if (!db?.isOpen) throw Error('请在看板事务内按需查阅历史。')
  const records=db.prepare('SELECT body FROM history WHERE kind=? ORDER BY seq').all(kind)
  if (records.length!==count) throw Error('历史记录数量不符，请核实存档。')
  return records.map(r=>JSON.parse(String(r.body)) as T).concat(tail)
}
export function fullHistory(b:Board) {
  return {
    get activity(){return read(b,'activity',b.activity??[])},
    get ledger(){return read(b,'ledger',b.resources?.ledger??[])},
    get toolLog(){return read(b,'toolLog',b.toolLog??[])},
    get roleArchives(){return read(b,'roleArchives',b.roleArchives??[])},
  }
}

export function archiveHistory(b:Board,db:DatabaseSync) {
  for (const kind of kinds) {
    const tail=rows(b,kind)
    const keep=kind==='roleArchives'?0:128
    if (tail.length<=keep*2) continue
    let n=tail.length-keep
    if (kind==='ledger') {
      // 保留全部当日流水和未完成结算的请求，确保日限额、回执核对和真实花费不受归档影响。
      const entries=b.resources!.ledger
      const day=entries.at(-1)!.day
      const first=entries.findIndex(r=>r.day===day || r.status==='reserved')
      n=Math.min(n,first)
    }
    if (n<=0) continue
    db.exec('CREATE TABLE IF NOT EXISTS history (kind TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,seq)) WITHOUT ROWID')
    const add=db.prepare('INSERT INTO history(kind,seq,body) VALUES(?,?,?)')
    const counts=b.archivedCounts??={}
    let seq=counts[kind]??0
    for (const item of tail.slice(0,n)) add.run(kind,++seq,JSON.stringify(item))
    // 查询也可能恰好触发首次归档，不改变调用方已经取得的数组。
    if (kind==='ledger') b.resources!.ledger=b.resources!.ledger.slice(n)
    else if (kind==='toolLog') b.toolLog=b.toolLog!.slice(n)
    else if (kind==='activity') b.activity=b.activity!.slice(n)
    else b.roleArchives=b.roleArchives!.slice(n)
    counts[kind]=seq
  }
}
