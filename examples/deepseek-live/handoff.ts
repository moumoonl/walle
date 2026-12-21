import type { Board } from '../../src/board.ts'
import { activePlan, notify } from '../../src/wake.ts'

// 本例明确约定先验收、再通知伙伴、最后由伙伴发布本地报告。
// 仅核对动作是否发生，不推断报告内容是否正确。通用看门狗没有此业务约定。
type TrialBoard = Board & { handoffReminder?: { at: string, card: number, rev: number, reason: string } }

export function deliveryState(b: TrialBoard) {
  const goal = b.cards.findLast(c => c.kind === 'suggestion')
  const approved = goal?.notes.findLast(n => n.action === 'approve')
  if (!goal || goal.stage !== 'done' || !approved) return { status: 'working' as const }
  const message = b.activity?.find(a => a.at >= approved.at && a.role === 'commander' &&
    a.messages?.some(m => m.to === 'partner'))
  const published = message && b.toolLog?.find(t => t.role === 'partner' && t.ok &&
    t.name === 'publish_report' && t.at >= message.at)
  return { status: published ? 'published' as const : message ? 'notified' as const : 'missing' as const,
    goal: goal.id, approved: approved.at, notified: message?.at, published: published?.at, reminder: b.handoffReminder }
}

// 独立验收最多提醒一次。新消息、其他卡和计划不动，永远由岗位决定如何回应。
export function checkTrialHandoff(b: TrialBoard, at: number, limit: number) {
  const delivery = deliveryState(b)
  if (delivery.status !== 'missing' || b.handoffReminder || b.stopped || b.paused || b.inbox.length ||
    b.alarms.some(activePlan) || b.cards.some(c => c.pendingResource || !['done','declined'].includes(c.stage)) ||
    Object.values(b.seats).some(s => s.session) || b.seats.commander.suspended ||
    (b.resources?.ledger.filter(r => r.resource === 'llm').length ?? 0) >= limit) return false
  const card = b.cards.find(c => c.id === delivery.goal)!
  const reason = '交接核对：目标 #' + card.id + ' 已验收。验收后没有指挥官向伙伴发送消息的执行记录，也没有伙伴发布最终报告的记录。记忆和摘要不能证明交付。请核对委托的交付要求与已有回执，按实际需要处理缺口，无需重复验收。'
  notify(b,'commander','delivery-check',reason,at)
  b.handoffReminder = { at:new Date(at).toISOString(), card:card.id, rev:card.rev, reason }
  return true
}
