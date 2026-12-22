import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Board } from './board.ts'

// 此接口只描述人的私聊入口。其他外发工具仍走资源目录，不能生成 human 事件。
export type Incoming = { peer: string, id: string, text?: string }
export interface Channel {
  account: string
  connect(receive: (event: Incoming) => void): Promise<void>
  send(peer: string, text: string, uuid: string): Promise<void>
  close(): void
}

type Publication = { kind: 'report', text: string } | { kind: 'reply', card: number, text: string }
const pending = new WeakMap<Board, Publication[]>()
export function stagePublication(b: Board, message: Publication) {
  const rows = pending.get(b) ?? []
  rows.push(message)
  pending.set(b, rows)
}

// 和看板共用事务。地址、配对信息和发送状态不进入 Board、模型快照或活动流水。
export function mailbox(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS channel (
      id INTEGER PRIMARY KEY CHECK(id=1), account TEXT NOT NULL, peer TEXT,
      challenge TEXT, expires INTEGER, alerts TEXT, delivered INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS channel_inbox (
      event TEXT PRIMARY KEY, card INTEGER UNIQUE, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS channel_outbox (
      id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, body TEXT NOT NULL,
      attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0
    )`)
  return db.prepare('SELECT * FROM channel WHERE id=1').get()
}

export function enqueue(db: DatabaseSync, body: string) {
  // 按码点切分，给平台的文本长度限制和序号留余量。
  const chars = Array.from(body)
  const parts = Math.ceil(chars.length / 3000)
  const insert = db.prepare('INSERT INTO channel_outbox(uuid,body) VALUES (?,?)')
  for (let i = 0; i < parts; i++) {
    const prefix = parts > 1 ? `[${i+1}/${parts}] ` : ''
    insert.run(randomUUID(), prefix + chars.slice(i*3000, (i+1)*3000).join(''))
  }
}

export function flushPublications(db: DatabaseSync, b: Board) {
  const events = pending.get(b)
  if (!events || !mailbox(db)?.peer) return
  for (const event of events) {
    if (event.kind === 'report') enqueue(db, '【伙伴汇报】\n' + event.text)
    else if (db.prepare('SELECT 1 FROM channel_inbox WHERE card=?').get(event.card)) {
      enqueue(db, '【伙伴答复 #' + event.card + '】\n' + event.text)
    }
  }
}
