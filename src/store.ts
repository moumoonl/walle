import { flushPublications } from './communication.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { emptyBoard } from './board.ts'
import type { Board } from './board.ts'
import { deliverMemory, pendingMemory } from './delivery.ts'

// 一次只会有一个未交付的回合。文件写入在看板提交后进行，交付完成才允许下一次编辑。
function recover(db: DatabaseSync, root: string) {
  const row = db.prepare('SELECT body FROM memory_outbox WHERE id=1').get()
  if (!row) return false
  deliverMemory(root, String(row.body))
  db.exec('DELETE FROM memory_outbox WHERE id=1')
  return true
}

// 一份小型看板对应一行。事务只包围本地同步变更，绝不跨越模型请求。
export function transact<T>(root: string, page: string, edit: (b: Board, db: DatabaseSync) => T): T {
  return database(root, db => {
    db.exec('CREATE TABLE IF NOT EXISTS board (id INTEGER PRIMARY KEY CHECK(id=1), page TEXT NOT NULL, body TEXT NOT NULL)')
    db.exec('CREATE TABLE IF NOT EXISTS memory_outbox (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)')
    const read = db.prepare('SELECT page,body FROM board WHERE id=1')
    let old = read.get()
    if (old && old.page !== page) throw Error('本地看板和 Notion 绑定不一致。请用独立目录开始新目标。')
    while (recover(db, root)) {
      // 先提交恢复结果，避免本次操作失败后把已交付的记录恢复成待写。
      db.exec('COMMIT; BEGIN IMMEDIATE')
      old = read.get()
    }
    const state: Board = old ? JSON.parse(String(old.body)) : emptyBoard()
    const result = edit(state, db)
    flushPublications(db, state)
    const json = JSON.stringify(state)
    if (!old) db.prepare('INSERT INTO board VALUES (1,?,?)').run(page, json)
    else if (json !== old.body) db.prepare('UPDATE board SET body=? WHERE id=1').run(json)
    const pending = pendingMemory(state)
    if (pending) db.prepare('INSERT INTO memory_outbox VALUES (1,?)').run(pending)
    if (pending) {
      db.exec('COMMIT; BEGIN IMMEDIATE')
      recover(db, root)
    }
    return result
  })
}

// 通信投递与模型、记忆交付独立。文件交付故障时仍可发送已入队消息。
export function database<T>(root: string, edit: (db: DatabaseSync) => T): T {
  const dir = join(root, '.walle')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, 'board.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
    const result = edit(db)
    db.exec('COMMIT')
    return result
  } finally {
    // 有异常时 close 回滚未提交的事务。
    db.close()
  }
}
