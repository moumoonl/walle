import { capability, CapabilityError } from './capabilities.ts'
import { panel, PanelError } from './panels.ts'
import { taskArchive, ArchiveError } from './task-archive.ts'
import { fileInfo } from './file-exchange.ts'
import { workspace, WorkspaceError } from './workspace.ts'
import { source, SourceError } from './source.ts'
import { engine, program, ProgramError } from './programs.ts'
import { has } from './contracts.ts'
import { change, roleArchive, type Board } from './board.ts'
import { incidentArchive } from './incidents.ts'
import { applyDecision, DecisionError, type Decision } from './decision.ts'
import { captureMemory, MemoryDeliveryError, queueMemory } from './delivery.ts'
import { LearningError, prepareLearning } from './learning.ts'
import { ensureMember } from './memory.ts'
import { lookupContext } from './information.ts'
import { runPi, type ToolFeedback } from './pi.ts'
import { balanceView, refreshBalance } from './resources/balance.ts'
import { closeUnknown, dispatch } from './resources/dispatch.ts'
import { canRequest, invokeMetered, settleModel } from './resources/gateway.ts'
import type { Registry } from './resources/registry.ts'
import type { Receipt } from './resources/types.ts'
import { transact } from './store.ts'
import { activePlan, canWake, notify } from './wake.ts'
import { checkReferences, outcome, reserveStep, StaleDecision, type Job, type WorkOptions } from './work.ts'

export { nativeInstructions } from './role-tools.ts'

type Counts = { requests: number, failed: number, saved: number, stale: number }
type Log = NonNullable<Board['toolLog']>[number]
const cardActions = new Set(['accept', 'decline', 'reply', 'defer', 'assign', 'submit', 'hold', 'release', 'approve', 'reopen', 'note'])
const hints: Record<string, string> = {
  create_role: '检查岗位是否已经存在。请使用小写英文字母开头的短标识。',
  grant_resource: '核对岗位、资源和能力是否存在，次数不能超过工具日上限。',
  set_parallelism: '请按 resources.parallelism.max 选择非负整数。',
  create_task: '请给已存在的执行岗或 commander 派工。',
  use_resource: '只能使用本席已授权的能力，卡片应为 ready，且没有在途委托。',
  message_agent: '请核对联系权限和目标岗位。不可直接唤醒人或自己。',
  submit: '只能提交本席 ready 卡，提交后为 review。',
  approve: '只能验收已经处于 review 的卡片。',
  reply: '只能答复来自人的待答卡，每张卡只答一次。',
  defer: '只能暂缓本席 ready 卡，需要唤醒时填写带时区的未来时间。',
}

class Rejected extends Error {}

// 新消息也能唤醒岗位完成旧卡。只清理整批已处理的失败提醒，历史失败仍保留在账本。
function settleFailedNotice(b: Board, op: string, id: number) {
  const review = op === 'approve' || op === 'reopen'
  if (!review && !['reply','submit','hold','defer','assign'].includes(op)) return
  b.inbox = b.inbox.filter(n => {
    const ids = n.cardIds
    if (!n.workError || !!n.submitted !== review || !ids?.includes(id) || ids.length !== n.count) return true
    return ids.some(key => {
      const card = b.cards.find(c => c.id === key)
      if (!card) return true
      if (review) return card.stage === 'review'
      return card.role === n.role && (card.stage === 'active' || (card.stage === 'ready' && !card.deferred))
    })
  })
}

// 申请模型调用时沿用原收件箱。直到本席收尾才确认旧提醒，期间新增的提醒另行交付。
export async function runSeat(first: Job, signal: AbortSignal, opts: WorkOptions, reg: Registry, limit: number,
  counts: Counts, take: () => boolean) {
  const { role, member, sid, piRun } = first
  const { root, page, now = Date.now } = opts
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  let job = first
  let completed = false
  let received = new Set<string>()
  const read = new Map<string, number>()
  const submitted = new Set<string>()

  function check(b: Board, at: number) {
    const seat = b.seats[role]
    if (signal.aborted || b.paused || seat?.member !== member || seat.session?.id !== sid ||
      at >= seat.session.leaseUntil!) throw new StaleDecision()
    return seat.session
  }
  function log(b: Board, name: string, index: number, ok: boolean, summary: string, receipt?: string) {
    const row: Log = { role, member, name, index: index + 1, run: piRun, step: job.piStep,
      at: new Date(now()).toISOString(), ok, summary, receipt }
    ;(b.toolLog ??= []).push(row)
  }
  function reject(name: string, index: number, summary: string) {
    edit(b => {
      check(b, now())
      log(b, name, index, false, summary)
    })
    return { ok: false, summary }
  }
  function recordReceipt(b: Board, name: string, index: number, result: Receipt) {
    const ok = result.status === 'ok'
    const summary = result.resource + ' · ' + result.status + ' · ' + result.code
    log(b, name, index, ok, summary, result.id)
    return { ok, summary, result }
  }

  async function execute(name: string, index: number, d: Decision): Promise<ToolFeedback> {
    const [op, id] = d.actions[0] ?? []
    const writes = Object.keys(d.memory).length > 0 ||
      ['archive','observe','experiment','evidence','conclude','lesson','forget','rule'].includes(op)
    // 同一响应中后续的调用还未读到工具回执，不能拿猜测的结果提交该卡或重复委托。
    if (received.has(id) && ['use', 'submit', 'hold', 'defer'].includes(op)) {
      return reject(name, index, '请先读取本轮返回的资源回执，再决定是否继续。')
    }
    try {
      if (d.workspace?.op==='stat') {
        const verify=(b:Board)=>{
          check(b,now())
          if (b.seats[role].suspended) throw new Rejected('岗位已暂停，请等待恢复。')
        }
        edit(verify)
        const result=await fileInfo(root,d.workspace.path!,signal)
        edit(b=>{ verify(b); log(b,name,index,true,'工作区 stat') })
        return {ok:true,summary:'工作区 stat',result}
      }
      if (d.balance) {
        const source = reg.balance
        if (!source) throw new Rejected('未配置 DeepSeek 人民币账户。')
        edit(b => {
          check(b, now())
          if (b.seats[role].suspended) throw new Rejected('岗位已暂停，请等待恢复。')
        })
        await refreshBalance(root, page, source, { manual: true, now, signal })
        return edit(b => {
          check(b, now())
          const result = balanceView(b, source, now(), true)
          const ok = !!result && !result.stale
          const summary = ok ? '已查询专用账户余额' : '余额刷新失败，旧读数仅供参考'
          log(b, name, index, ok, summary)
          return { ok, summary, result }
        })
      }
      const vm = d.program ? await engine().catch(()=>{ throw new Rejected('缺少 JS 运行环境，请检查安装。') }) : undefined
      const item = edit(b => {
        const at = now()
        const session = check(b, at)
        if (b.seats[role].suspended) throw new Rejected('岗位已暂停，请等待恢复。')
        if (d.capability) {
          const result=capability(root,b,role,d.capability,at,reg)
          const summary='能力目录 '+d.capability.op
          log(b,name,index,true,summary)
          return {answer:{ok:true,summary,result},staffing:job.staffing}
        }
        if (d.panel || d.taskArchive || d.workspace) {
          const result = d.panel ? panel(b,role,d.panel,at)
            : d.taskArchive ? taskArchive(b,role,d.taskArchive,at)
            : workspace(root,d.workspace!,member,at)
          const summary = d.panel ? '看板 '+d.panel.op+' '+(d.panel.id??'')
            : d.taskArchive ? '任务档案 '+d.taskArchive.op+(d.taskArchive.card?' #'+d.taskArchive.card:'')
            : '工作区 '+d.workspace!.op
          log(b,name,index,true,summary)
          return {answer:{ok:true,summary,result},staffing:job.staffing}
        }
        if (d.archive) {
          const {kind,id,offset} = d.archive
          if (role !== 'partner' && !has(b,role,kind === 'incident' ? 'evolve' : 'staff')) throw new Rejected('本席无该档案权限。')
          const result = kind === 'incident' ? incidentArchive(root,b,id,offset) : roleArchive(b,id,offset)
          log(b,name,index,true,d.summary)
          return {answer:{ok:true,summary:d.summary,result},staffing:job.staffing}
        }
        if (d.closeUnknown) {
          const {id,reason} = d.closeUnknown
          let result: Receipt
          try { result = closeUnknown(b,sid,id,at) }
          catch { throw new Rejected('确认持有资源管理权、请求未结算且执行进程已结束后才能关单。') }
          const summary = '已关闭未决委托 ' + id + '，外部结果仍未知，未重发。'
          ;(b.activity ??= []).push({role,member,at:new Date(at).toISOString(),summary:summary + '核实依据为' + reason})
          log(b,name,index,true,summary,id)
          return {answer:{ok:true,summary,result},staffing:job.staffing}
        }
        if (d.source && opts.hostEdit && opts.guideRoot) {
          const result = source(b,role,d.source,opts.guideRoot)
          const summary = d.source.op + ' ' + (d.source.path ?? '')
          log(b,name,index,true,summary)
          return { answer:{ok:true,summary,result},staffing:job.staffing }
        }
        if (d.program && vm) {
          const result = program(b,role,d.program,at,reg,vm,limit)
          const ok = !('status' in result && result.fault)
          const summary = d.program.op + ' ' + d.program.name
          log(b,name,index,ok,summary)
          return { answer:{ok,summary,result}, staffing:job.staffing }
        }
        if (d.lookup) {
          const result = lookupContext(b, captureMemory(root, member, true), d.lookup)
          if (d.lookup.kind === 'read') {
            if (!result.items.length) throw new Rejected('资料不存在或不可见，请用 search_context 核对编号。')
            for (const {ref, version} of result.items) {
              if (ref.startsWith('card:') && typeof version === 'number') read.set(ref.slice(5), version)
            }
          }
          log(b, name, index, true, d.summary)
          return { answer: { ok: true, summary: d.summary, result }, staffing: job.staffing }
        }
        if ((b.staffing?.length ?? 0) !== (job.staffing ?? 0) && has(b,role,'staff')) {
          throw new Rejected('任职信息已变更，下一轮请先核对岗位。')
        }
        try { checkReferences(b, job, d) } catch { throw new Rejected('卡片未展开或版本已变化，请核对最新快照或用 read_context 读取卡片。') }
        const before = b.cards.length
        const updates = prepareLearning(b, role, job.memory, d.actions, d.memory, at)
        const result = applyDecision(root, b, sid, { ...d, actions: updates.actions }, at, reg, d.actions, true)
        if (writes) {
          try { queueMemory(root, b, member, job.memory, updates.entries, at, updates.patches, job.versions, name === 'write_memory') }
          catch (error) {
            throw new Rejected(error instanceof Error && error.message.startsWith('记忆版本冲突')
              ? '记忆已被更新，请根据新快照复核后再追加。' : '记忆只接受非空纯正文，不含 Markdown 标题或文档标签。')
          }
        }
        if (op === 'create') ensureMember(root, b.seats[id].member)
        const card = before !== b.cards.length ? b.cards.at(-1) :
          cardActions.has(op) ? b.cards.find(c => String(c.id) === id) : undefined
        if (op === 'task' && card && d.links) {
          if (d.links.goal) card.goal = d.links.goal
          if (d.links.dependsOn?.length) card.dependsOn = d.links.dependsOn
        }
        if (op === 'submit' && card && d.improvement) card.notes.at(-1)!.improvement = d.improvement
        if (card) settleFailedNotice(b,op,card.id)
        // 另一岗位在本轮推理间隙交付，最新快照已送达且本席完成了这次复核。
        // 只确认明确关联的单条普通交付提醒。合并提醒、订阅和其他新消息保留。
        if (has(b,role,'review') && (op === 'approve' || op === 'reopen') && card) {
          const notice = b.inbox.find(n => n.role === role && n.reviewCard === card.id && n.count === 1 &&
            n.alarm === -2 && n.submitted && n.from === card.role && !job.inbox.some(old => old.id === n.id))
          if (notice) change(b, ['as',sid,'ack',String(notice.id),'1'], at)
        }
        if (result && 'pending' in result) {
          // 工具等待期间保留席位，不持有数据库事务。回执落盘后续租。
          session.leaseUntil = at + 180_000
          return { pending: result }
        }
        let answer: ToolFeedback
        if (result) answer = recordReceipt(b, name, index, result)
        else {
          const summary = card ? d.summary + ' #' + card.id + ' · ' + card.stage : d.summary
          const detail = card ? { card: card.id, stage: card.stage, role: card.role, rev: card.rev }
            : op === 'rule' ? {id:updates.patches.rules?.[0].split('｜',1)[0]}
            : op === 'create' ? { role: id, member: b.seats[id].member }
            : op === 'parallel' ? { requested: b.parallel }
            : op === 'contract' ? b.seats[id].contract : op === 'playbook' ? {revision:b.seats[role].playbook?.revision}
            : op === 'emit' ? {topic:id, queued:b.events?.filter(e=>e.topic===id).length ?? 0} : undefined
          answer = { ok: true, summary, result: detail }
          log(b, name, index, true, summary)
        }
        return { answer, card, staffing: b.staffing?.length ?? 0 }
      })
      if (op === 'use') received.add(id)
      if (item.pending) {
        const result = await dispatch(root, page, item.pending, now, false, signal)
        return edit(b => {
          const s = b.seats[role]?.session
          if (s?.id === sid && !b.paused) s.leaseUntil = now() + 90_000
          return recordReceipt(b, name, index, result)
        })
      }
      if (item.card && job.revisions.has(String(item.card.id))) job.revisions.set(String(item.card.id), item.card.rev)
      if (op === 'submit') submitted.add(id)
      if (writes) job.memory = captureMemory(root, member, true)
      job.staffing = item.staffing
      return item.answer
    } catch (err) {
      if (err instanceof CapabilityError || err instanceof PanelError || err instanceof ArchiveError || err instanceof WorkspaceError) return reject(name,index,err.message)
      if (err instanceof Rejected || err instanceof SourceError || err instanceof LearningError || err instanceof ProgramError) return reject(name, index, err.message)
      if (err instanceof DecisionError) return reject(name, index, hints[name] ?? '操作被拒绝，请核对当前卡片状态、权限和参数。')
      throw err
    }
  }

  try {
    await runPi({
      role, get powers() { return job.powers }, hostEdit:opts.hostEdit, modelName: opts.modelName ?? reg.model.descriptor.name, request: first.request, signal,
      reject, execute, canCheckBalance: !!reg.balance,
      onDiscover(index,summary) {
        edit(b => {
          check(b,now())
          log(b,'load_tools',index,true,summary)
        })
      },
      async invoke(input) {
        counts.requests++
        const response = await invokeMetered(reg, job.ticket, input, fn => edit(b => {
          fn(b)
          const entry = b.resources?.ledger.findLast(r => r.id === job.ticket)
          if (entry?.status === 'ok' && job.marks && b.seats[role]?.session?.id === sid) {
            ;(b.delivered ??= {})[member] = job.marks
          }
        }))
        completed = true
        return response
      },
      next() {
        const next = edit(b => {
          const at = now()
          check(b, at)
          outcome(b, job.ticket, true, 'saved')
          const pending = b.inbox.filter(n => job.inbox.some(old => old.id === n.id && old.count === n.count))
          if (!pending.length || (opts.hostEdit && b.draft?.ready) || !canRequest(reg, b, role, 'work', at, limit) || !take()) {
            change(b, ['leave', sid], at)
            return
          }
          return reserveStep(b, opts, reg, at, limit, role, job.request.system, pending, piRun, job.piStep + 1, read)
        })
        counts.saved++
        if (!next) return
        job = next
        read.clear()
        completed = false
        received = new Set()
        return next.request
      },
      finish(summary) {
        const incomplete = edit(b => {
          const at = now()
          check(b, at)
          let problem: string | undefined
          for (const n of job.inbox) {
            const row = b.inbox.find(row => row.id === n.id && row.count === n.count)
            if (!row) continue
            // 只核对通知显式关联的卡。一般消息、旧通知和其他岗位的任务不能据此判错。
            const open = row.cardIds && b.cards.find(c => row.cardIds!.includes(c.id) && c.role === role && c.stage === 'ready' && !c.deferred)
            if (open) {
              problem = '#' + open.id + (open.notes[0]?.by === 'human' ? ' 尚未答复' : ' 尚未处理') + '或明确暂缓，提醒已保留，可重试。'
              row.workError = {count:row.count,at,reason:problem}
            } else {
              change(b, ['as', sid, 'ack', String(n.id), String(n.count)], at)
            }
          }
          if (opts.recovery?.remindSelfReview && role === 'commander' && !b.inbox.some(n => n.role === role && canWake(n)) &&
              !b.alarms.some(a => a.role === role && activePlan(a)) &&
              b.cards.some(c => c.role === role && c.stage === 'review' && submitted.has(String(c.id)))) {
            notify(b, role, 'self-review', '本席提交的卡片仍待验收，请核实是否通过或需返工。', at)
          }
          if (summary) (b.activity ??= []).push({ role, member, at: new Date(at).toISOString(), summary })
          outcome(b, job.ticket, true, problem ? 'failed' : 'saved')
          if (problem) b.resources!.ledger.findLast(r=>r.id===job.ticket)!.workError = problem
          change(b, ['leave', sid], at)
          return problem
        })
        if (incomplete) counts.failed++
        else counts.saved++
      },
    })
  } catch (err) {
    if (err instanceof MemoryDeliveryError) throw err
    const stale = edit(b => {
      const at = now()
      const row = b.resources?.ledger.findLast(r => r.id === job.ticket)
      if (row?.status === 'reserved') settleModel(b, job.ticket, 'failed')
      const current = b.seats[role]?.session?.id === sid
      if (current) change(b, ['leave', sid], at)
      if (row?.code === 'insufficient_balance') {
        outcome(b, job.ticket, false, 'waiting_funds')
        // 保留尚未确认的提醒，已执行的工具和回执仍然在看板上。
        return 'waiting_funds'
      }
      const stale = signal.aborted || b.paused || !current || err instanceof StaleDecision
      outcome(b, job.ticket, completed, stale ? 'stale' : 'failed')
      if (!stale) {
        const reason = completed ? '本轮未正常收尾，请检查工具记录和看板，已生效的操作不会回滚。' : '工作请求失败，请检查模型连接和工具调用协议。'
        if (row) row.workError = reason
        for (const n of b.inbox) if (job.inbox.some(old => old.id === n.id && old.count === n.count)) {
          n.workError = { count: n.count, at, reason }
        }
      }
      return stale
    })
    if (stale === 'waiting_funds') return
    if (stale) counts.stale++
    else counts.failed++
  }
}
