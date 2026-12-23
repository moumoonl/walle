import { createHash, randomBytes } from 'node:crypto'
import { database, transact } from '../src/store.ts'
import { change, type Board } from '../src/board.ts'
import { containsCredential, credentialHint, enqueue, mailbox, type Channel, type Incoming } from '../src/communication.ts'
import { canRequest } from '../src/resources/gateway.ts'
import type { Registry } from '../src/resources/registry.ts'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')

export function pair(root: string, account: string, now = Date.now()) {
  return database(root, db => {
    if (mailbox(db)?.peer) throw Error('已有绑定，请先在本地解绑。')
    const text = '绑定 ' + randomBytes(12).toString('hex')
    db.prepare('INSERT OR REPLACE INTO channel(id,account,challenge,expires) VALUES(1,?,?,?)')
      .run(account, digest(text), now + 600_000)
    return text
  })
}

export function unpair(root: string) {
  database(root, db => {
    mailbox(db)
    db.exec('DELETE FROM channel; DELETE FROM channel_outbox; DELETE FROM channel_inbox')
  })
}

export function status(root: string, account: string) {
  return database(root, db => {
    const row = mailbox(db)
    const counts = db.prepare(`SELECT count(*) AS pending, count(*) FILTER (WHERE attempts>0) AS attempted
      FROM channel_outbox`).get()
    return { bound: !!row?.peer, mismatch: !!row && row.account !== account,
      pairing: Number(row?.expires) > Date.now(), delivered: Number(row?.delivered ?? 0), pending: Number(counts?.pending), attempted: Number(counts?.attempted) }
  })
}

export function testMessage(root: string, account: string) {
  database(root, db => {
    const row = mailbox(db)
    if (!row?.peer || row.account !== account) throw Error('请先绑定。')
    enqueue(db, '【Walle】通信测试成功。可以直接回复我，消息会交给伙伴。')
  })
}

// 只有经平台验证的单聊用户可进入这里。校验、去重、反馈卡及唤醒同进同退。
export function receive(root: string, page: string, account: string, event: Incoming, now = Date.now()) {
  if (!event.peer || !event.id) return
  const text = event.text?.trim()
  return transact(root, page, (b, db) => {
    const row = mailbox(db)
    if (!row || row.account !== account) return
    if (!row.peer) {
      if (!text || Number(row.expires) <= now || digest(text) !== row.challenge) return
      db.prepare('UPDATE channel SET peer=?, challenge=NULL, expires=NULL').run(event.peer)
      enqueue(db, '【Walle】已绑定。私聊文字会进入共享看板并交给伙伴，可能消耗模型额度。请勿发送密钥。')
      return
    }
    if (row.peer !== event.peer || /^绑定\s/.test(text ?? '')) return
    const id = digest(event.id)
    if (!db.prepare('INSERT OR IGNORE INTO channel_inbox(event,at) VALUES(?,?)').run(id, now).changes) return
    if (!text || b.paused || b.seats.partner.suspended) {
      enqueue(db, !text ? '暂时只接收文字，未创建反馈卡。' : '组织或伙伴已暂停，未创建反馈卡。恢复后请重发。')
      return
    }
    if (containsCredential(text)) {
      enqueue(db, '疑似包含密钥，未创建反馈卡。' + credentialHint)
      return
    }
    const card = change(b, ['feedback', text], now) as Board['cards'][number]
    db.prepare('UPDATE channel_inbox SET card=? WHERE event=?').run(card.id, id)
    enqueue(db, '已交给伙伴 #' + card.id + '，等待处理。')
    return card.id
  })
}

// 同一时间只投递队首。发送中崩溃后租约到期重投，保持平台幂等键不变。
// 失败项退避时允许后续告警通过，避免单条内容阻塞整个通道。
export async function deliver(root: string, channel: Channel, now = Date.now()) {
  const job = database(root, db => {
    const row = mailbox(db)
    if (!row?.peer || row.account !== channel.account) return
    const item = db.prepare('SELECT * FROM channel_outbox WHERE due<=? ORDER BY id LIMIT 1').get(now)
    if (!item) return
    db.prepare('UPDATE channel_outbox SET due=?, attempts=attempts+1 WHERE uuid=?').run(now+90_000, item.uuid)
    return { peer: String(row.peer), uuid: String(item.uuid), text: String(item.body), attempts: Number(item.attempts) }
  })
  if (!job) return 'idle'
  try {
    await channel.send(job.peer, job.text, job.uuid)
  } catch {
    const delay = Math.min(900_000, 5000 * 2 ** Math.min(job.attempts, 8))
    database(root, db => db.prepare('UPDATE channel_outbox SET due=? WHERE uuid=? AND attempts=?')
      .run(now + delay, job.uuid, job.attempts + 1))
    return 'retry'
  }
  database(root, db => {
    if (db.prepare('DELETE FROM channel_outbox WHERE uuid=?').run(job.uuid).changes) {
      db.exec('UPDATE channel SET delivered=delivered+1')
    }
  })
  return 'sent'
}

// 只报告可观察状态。故障详情、模型输入、进程输出和错误原文留在本地。
export function monitor(root: string, account: string, reg: Registry, service?: string, now = Date.now()) {
  database(root, db => {
    const row = mailbox(db)
    if (!row?.peer || row.account !== account) return
    const previous = new Set<string>(JSON.parse(String(row.alerts ?? '[]')))
    const current: string[] = []
    function alert(id: string, text: string) {
      current.push(id)
      if (!previous.has(id)) enqueue(db, '【Walle 异常】' + text)
    }
    if (service && service !== 'stopped') alert('service:' + service, '工作服务异常退出或重启。请检查 walle status 和 walle logs。')
    const data = db.prepare('SELECT body FROM board WHERE id=1').get()
    if (data) {
      const b: Board = JSON.parse(String(data.body))
      if (service === 'stopped' && b.cards.some(c => c.stage === 'ready' && c.notes[0]?.by === 'human')) {
        alert('stopped', '工作服务已停止。反馈已记录，启动 walle start 后才能处理。')
      }
      if (!b.paused && !b.seats.partner.suspended && !canRequest(reg, b, 'partner', 'work', now)) {
        alert('budget', '伙伴当前无法申请下一次模型调用。请用 walle usage 核对共享额度、用量和预留。')
      }
      if (b.inbox.some(n => n.workError)) alert('work', '有岗位工作失败。请用 walle agents 核对失败与待处理任务。')
      if (b.inbox.some(n => n.cause.startsWith('repair:'))) alert('repair', '运行版本发生异常，已触发修复提醒。请检查 walle logs。')
    }
    const next = JSON.stringify(current)
    if (row.alerts !== next) db.prepare('UPDATE channel SET alerts=?').run(next)
  })
}
