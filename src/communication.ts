import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Board } from './board.ts'

export const credentialHint = '请在本地运行 walle credential set 资源ID 环境变量名，只向伙伴说明用途与变量名。'

// 人的消息、方向和引导咨询会进入共享记录或模型。拦截常见误贴，不读取凭据库。
// 普通的变量名、操作说明中的占位符可以传给伙伴。无法识别任意一段无标记的口令。
export function containsCredential(value: string) {
  for (const raw of [process.env.WALLE_CHAT_KEY, process.env.FEISHU_APP_SECRET]) {
    const key = raw?.trim()
    if (key && value.includes(key)) return true
  }
  if (/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[baprs]-[\w-]{20,})|-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----/i.test(value)) return true
  const field = /(?:^|[^a-z0-9])(api[_-]?key|chat_key|(?:app|client)[_-]?secret|secret[_-]?key|(?:access|refresh|auth)[_-]?token|password|token|密码|密钥|口令)["']?[ \t]*[:=：][ \t]*["']?/gi
  const header = /\bauthorization["']?(?:\s*[:=]\s*["']?|\s+)(bearer|basic)\s+/gi
  for (const pattern of [field, header]) for (const match of value.matchAll(pattern)) {
    const literal = value.slice(match.index + match[0].length).match(/^[a-z0-9_./+=@!#%-]+/i)?.[0]
    if (!literal || /^(?:process\.env\.|env\.|os\.getenv|os\.environ|null$|undefined$|\.{3}$)/i.test(literal)) continue
    if (/^(?:[A-Z][A-Z0-9]*_)*(?:API_KEY|TOKEN|SECRET|PASSWORD)$/.test(literal)) continue
    if (match[1].toLowerCase() === 'token' && !/^[?&]/.test(match[0]) && /^\d+$/.test(literal)) continue
    return true
  }
  return false
}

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
