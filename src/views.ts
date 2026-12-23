import type { Board, Stage } from './board.ts'
import type { agentStatus } from './context.ts'
import type { contextUsage } from './context-usage.ts'
import type { learningView } from './learning.ts'
import type { balanceView } from './resources/balance.ts'
import type { catalog } from './resources/gateway.ts'
import type { FileRef, LedgerEntry, Receipt } from './resources/types.ts'
import { accent, bar, block, bold, clean, count, heading, muted, section, stamp, success, table, warn } from './terminal.ts'

type Resources = ReturnType<typeof catalog>
type Account = ReturnType<typeof balanceView>
type Roster = ReturnType<typeof agentStatus>
type Usage = ReturnType<typeof contextUsage> & { today: Resources['model']['meter'] & { day: string, tokenTarget: number | null } }
type WorkspaceEntry = {
  path: string, kind?: string, bytes?: number, destination?: string,
  revision?: string, excerpt?: string, requestId?: string
} & ({op?: undefined} | {op: string, actor: string, status: string, at: string})
const roleName = (role: string) => role === 'commander' ? '指挥官' : role === 'partner' ? '伙伴' : role === 'human' ? '你' : clean(role)
const stages: Record<Stage, string> = {
  active: '进行中', review: '待验收', waiting: '等待中', ready: '待领取', suggested: '待决策', done: '已完成', declined: '已拒绝',
}
const phases = new Map(Object.entries({
  idle: '空闲', running: '工作中', queued: '已排队', suspended: '已挂起', manual: '手动会话',
  deferred: '已暂缓', paused: '已暂停', stopped: '已停止', failed: '失败', limited: '受限', expired: '会话过期',
  waiting_resource: '等待资源', waiting_slot: '等待空位', waiting_funds: '等待充值',
  ok: '成功', granted: '已授权', reserved: '已预留', revoked: '已撤销', denied: '拒绝', unknown: '结果未知',
  disabled:'已停用', offered:'待研究', retired:'已淘汰', changed:'版本已变', missing:'未提供',
  configured:'已配置', environment:'环境提供', removed:'已移除',
  ready: '已就绪', unconfigured: '未配置', error: '错误', active: '运行中', inactive: '未运行',
}))
const state = (name: string) => phases.get(name) ?? clean(name)
const empty = (text: string) => '  ' + muted(text)
const money = (n?: number | null) => n == null ? '待采样' : '¥' + count(n)
const lines = (...parts: (string | undefined | false)[]) => parts.filter(Boolean).join('\n')
const capacity = (p: Roster['parallelism']) => lines(
  '动态岗位  ' + p.active.length + ' / ' + p.limit + '  ' + bar(p.active.length, p.limit),
  '并发上限 ' + p.max + '  ·  可用 ' + p.available + '  ·  排队 ' + p.queued.length,
)

function filesOnCard(receipts?: Receipt[]) {
  const last=receipts?.findLast(r=>r.inputs?.length || r.outputs?.length)
  if (!last) return ''
  const files=(label:string,items?:FileRef[])=>(items??[]).map(f=>
    label+'  '+clean(f.path)+'  ·  '+count(f.bytes)+' 字节  ·  '+muted(clean(f.revision.slice(0,12))))
  return lines('最近文件回执  '+clean(last.resource)+'  ·  '+state(last.status)+
    (last.status==='ok'?'':' '+clean(last.code))+'  ·  '+clean(last.id),
    ...files('输入',last.inputs),...files('产出',last.outputs))
}

export function showBoard(b: Board & {view?:ReturnType<typeof import('./panels.ts').panelMeta>}) {
  const { cards,view } = b
  const id=view?.id??'global'
  const sections=new Map<string,Board['cards']>()
  const custom=cards.some(c=>c.panels?.[id]?.pin || c.panels?.[id]?.group)
  if (!custom) for (const stage of Object.keys(stages) as Stage[]) sections.set(stages[stage],[])
  for (const card of cards) {
    const slot=card.panels?.[id]
    const label=(slot?.pin?'置顶 · ':'') + (slot?.group||stages[card.stage])
    if (!sections.has(label)) sections.set(label,[])
    sections.get(label)!.push(card)
  }
  const groups = [...sections].map(([title,group]) => {
    if (!group.length) return ''
    return section(clean(title) + '  ' + group.length, group.map(c => {
      const last = c.notes.at(-1)
      return lines(bold('#' + c.id + '  ' + clean(c.title)) + '  ·  ' + roleName(c.role) + muted('  v' + c.rev) +
        (c.panels?.[id]?.group ? '  ·  '+stages[c.stage] : ''),
        c.criteria && '验收  ' + clean(c.criteria),
        c.pendingResource && '等待  ' + clean(c.pendingResource),
        filesOnCard(c.receipts),
        c.deferred && warn('暂缓  '+clean(c.deferred.reason)+(c.deferred.until?'  ·  '+clean(c.deferred.until):'  ·  未定时间')),
        last && last.action!=='defer' && '最近  ' + roleName(last.by) + '  ' + clean(last.text))
    }).join('\n\n'))
  })
  return lines(heading(view ? clean(view.title)+(view.archived?' · 已封存':'') : '共享看板'),
    view && muted('  '+clean(id)+'  ·  v'+view.version+'  ·  '+(view.mode==='manual'?'手动收录':'默认全部')),
    b.direction && block(bold(clean(b.direction.goal))),
    view?.summary && section('看板摘要',clean(view.summary)),
    '  ' + (b.stopped ? warn('已停止') : b.paused ? warn('已暂停') : '工作开放') + '  ·  ' + cards.length + ' 张卡片  ·  ' + b.inbox.length + ' 条提醒  ·  ' + b.alarms.length + ' 个计划',
    !cards.length && empty('此视图暂无任务。用 walle boards 查看其他看板。'), ...groups,
    !!b.inbox.length && section('收件箱', b.inbox.map(n => '#' + n.id + '  ' + roleName(n.role) + '  ' + clean(n.reason) +
      (n.workError ? warn('  ' + clean(n.workError.reason)) : '')).join('\n')),
    !!b.alarms.length && section('唤醒计划 · UTC+8', b.alarms.map(({ id, role, trigger: t, reason }) => {
      const when = t.kind === 'daily' ? '每天 ' + t.clock : t.kind === 'at' ? stamp(new Date(t.due).toISOString()) :
        t.kind === 'when' ? '#' + t.card + ' ' + stages[t.stage] : t.kind === 'report' ? roleName(t.from) + ' 交付' : t.event
      return '#' + id + '  ' + roleName(role) + '  ·  ' + clean(when) + '  ' + clean(reason)
    }).join('\n')), empty('查看原卡用 walle board '+clean(id)+' --json，已归档任务用 walle archive。'))
}

// 交付目标由岗位契约决定。环和断开的成员也必须显示，每个席位只展开一次。
export function showAgents({ agents, parallelism }: Roster, seats: Board['seats']) {
  const visited = new Set<string>()
  const rows = [accent('Walle') + '  ·  ' + agents.length + ' 个岗位']
  const walk = (a: Roster['agents'][number], prefix: string, joint: string) => {
    if (visited.has(a.role)) return
    visited.add(a.role)
    const seat = seats[a.role]
    const to = seat?.contract?.deliverTo
    const phase = state(a.phase)
    rows.push(prefix + joint + bold(roleName(a.role)) + '  ' + muted(clean(a.member)) + '  ' +
      (a.failed ? warn(phase) : a.phase === 'running' ? success(phase) : phase) +
      (a.pending ? '  待办 ' + a.pending : '') + (a.failed ? warn('  失败 ' + a.failed) : '') +
      (to ? '  → ' + roleName(to) : '') + (seat?.duty ? '  ·  ' + clean(seat.duty) : ''))
    const children = agents.filter(x => !visited.has(x.role) && x.role !== 'partner' && x.role !== 'commander' &&
      (seats[x.role]?.contract?.deliverTo ?? 'commander') === a.role)
    children.forEach((child, i) => walk(child, prefix + (joint === '├─ ' ? '│  ' : joint ? '   ' : ''), i === children.length - 1 ? '└─ ' : '├─ '))
  }
  const fixed = agents.filter(a => ['partner','commander'].includes(a.role))
  fixed.forEach((a, i) => walk(a, '', i === fixed.length - 1 ? '└─ ' : '├─ '))
  for (const a of agents) if (!visited.has(a.role)) walk(a, '', '↻ ')
  return lines(heading('岗位与协作'), block(capacity(parallelism)), section('岗位与交付去向', rows.join('\n')),
    empty('伙伴和指挥官不占动态岗位并发。用 walle limits 调整上限。'))
}

function accountRows(a: NonNullable<Account>) {
  return lines(a.stale && warn('余额缺失或已过期，不能据此判断当前可用资金。'), a.error && warn(clean(a.error)),
    a.waitingForFunds && warn('等待充值 · 看门狗确认余额恢复后将自动唤醒。'),
    bold((a.stale ? '上次余额  ' : '账户余额  ') + money(a.balance)) + '  ·  今日消耗 ' + money(a.todaySpent),
    '日均消耗  ' + money(a.dailyAverage) + '  ·  预计可用 ' + (a.estimatedDays == null ? '暂无法估算' : a.estimatedDays + ' 天'),
    muted('最近采样  ' + stamp(a.asOf) + '（UTC+8）'))
}

export function showBalance(a: Account) {
  if (!a) return lines(heading('账户余额'), block('未接入 DeepSeek 官方余额查询。可用 walle config 配置密钥。'))
  return lines(heading('DeepSeek 账户 · 人民币'), block(accountRows(a)),
    a.balance != null && '  充值 ' + money(a.toppedUp) + '  ·  赠金 ' + money(a.granted),
    a.daily && section('近 7 日 · UTC+8', table(['日期', '消耗', '观测小时', '跳过区间'], a.daily.map(d =>
      [d.day, d.observedMs ? money(d.spent) : '待采样', (d.observedMs / 3600000).toFixed(2), String(d.skipped)]))),
    a.daily && '  累计 ' + money(a.cumulative) + '  ·  未分配到具体日期 ' + money(a.unallocated),
    empty('按专用账户余额减少量统计，赠金到期可能计入。'),
    empty('有效观测至少 1 小时且有消耗后才估算可用天数，不足一天时波动较大。'))
}

export function metering({ model, parallelism, warnings }: Resources) {
  const m = model.meter
  return lines(
    '今日用量  ' + bold(count(m.tokens) + ' Token') + '  ·  输入 ' + count(m.input) + '  ·  输出 ' + count(m.output),
    '模型请求  ' + count(model.used) + (model.dailyLimit == null ? ' 次' : ' / ' + model.dailyLimit + ' 次'),
    model.tokenTarget != null && '人工日限  ' + count(model.tokenTarget) + '  ' + bar(m.tokens, model.tokenTarget),
    model.dailyTokens != null && '宿主日限  ' + count(model.dailyTokens) + ' Token',
    model.dailyMicros != null && '每日费用上限  ' + count(model.dailyMicros / 1e6),
    m.costMicros != null && '本地已计价  ' + count(m.costMicros / 1e6),
    capacity(parallelism), model.account && accountRows(model.account),
    ...warnings.filter(w => !model.account || (!w.startsWith('余额缺失') && !w.startsWith('等待 DeepSeek'))).map(w => warn('! ' + clean(w))))
}

function storage(disk:Resources['disk']) {
  if (!disk) return ''
  if (!disk.usedBytes) return section('磁盘', '暂时无法读取所在卷。')
  const size=(n:number)=>Math.abs(n)>=2**30 ? (n/2**30).toFixed(2)+' GiB' : (n/2**20).toFixed(2)+' MiB'
  const used=disk.usedBytes
  return section('磁盘 · 所在卷',lines(
    '可用 '+size(disk.availableBytes)+' / '+size(disk.totalBytes)+'  ·  '+stamp(disk.sampledAt),
    '恢复副本 '+size(used.recovery)+'  ·  看板 '+size(used.board)+'  ·  记忆 '+size(used.memory)+'  ·  工作区 '+size(used.workspace??0),
    '本地日志 '+size(used.logs)+'  ·  临时文件 '+size(used.temporary)+'  ·  额外保留 '+disk.extraBuilds+' 版',
    disk.volumeGrowthBytesPerDay==null ? '增长趋势等待更多采样' : '全卷日均净增长 '+size(disk.volumeGrowthBytesPerDay)+
      (disk.estimatedDaysFree==null?'':'  ·  预计可用 '+disk.estimatedDaysFree+' 天'),
    disk.partial && warn('部分目录未计入统计。')))
}

function resources(r: Resources) {
  return lines(heading('资源与授权'), block(clean(r.model.name) + '  ·  ' + state(r.model.status) + '\n' + metering(r)),
    storage(r.disk),
    section('可用工具 · 授权另计', table(['资源', '类别', '状态', '已用 / 日限', '能力'], r.tools.map(t =>
      [t.id, t.external ? '外部' : '模拟', state(t.status), t.used + ' / ' + (t.dailyLimit??'不限'), t.capabilities.join('、')+('files' in t && t.files?' · 文件':'')]))),
    section('岗位授权', table(['岗位', '成员', '资源', '能力', '上限'], r.grants.map(g =>
      [roleName(g.role), g.member, g.resource, g.capability, g.limit===null?'共享':String(g.limit)]))))
}

function usage(u: Usage) {
  const t = u.today
  return lines(heading('模型用量 · UTC+8'), block(lines(
    bold('今日 ' + count(t.tokens) + ' Token') + '  ·  输入 ' + count(t.input) + '  ·  输出 ' + count(t.output),
    t.tokenTarget != null && '人工日限  ' + count(t.tokenTarget) + '  ' + bar(t.tokens, t.tokenTarget),
    t.unknown > 0 && warn('未确认用量 ' + t.unknown + ' 次，请核对账单。'))),
    section('累计 · ' + count(u.requests) + ' 次请求', table(['岗位', '请求', '输入', '输出', '合计', '用量占比'], u.byRole.map(r =>
      [roleName(r.role), count(r.requests), count(r.input), count(r.output), count(r.total), u.total ? Math.round(r.total / u.total * 100) + '%' : '—']))),
    '  共 ' + count(u.total) + ' Token  ·  缓存命中 ' + count(u.cached) + '  ·  缺失用量 ' + u.missingUsage + ' 次',
    section('上下文 · 字符数', lines('已测 ' + u.chars.measured + ' 次  ·  回查 ' + u.lookups + ' 次',
      '系统 ' + count(u.chars.system) + '  ·  快照 ' + count(u.chars.snapshot) + '  ·  工具 ' + count(u.chars.tools) + '  ·  历史 ' + count(u.chars.history))),
    !!u.calls.length && section('最近请求 · 最多 10 条', table(['岗位', '步骤', '状态', '输入', '输出', '上下文字符'], u.calls.slice(-10).reverse().map(c =>
      [roleName(c.role), count(c.piStep), state(c.status), count(c.usage?.input), count(c.usage?.output), count(c.chars?.total)]))),
    empty('逐次用量和完整上下文统计可用 walle usage --json 查看。'))
}

function ledger(rows: LedgerEntry[]) {
  return lines(heading('资源账本 · UTC+8'), block('累计 ' + rows.length + ' 条记录  ·  最多显示最近 30 条'),
    section('最近记录', table(['时间', '编号', '岗位', '资源 / 能力', '结果', '数量'], rows.slice(-30).reverse().map(r =>
      [stamp(r.at), r.id, roleName(r.role), r.resource + '/' + r.capability, state(r.status) + ' ' + r.code,
        r.usage ? count(r.usage.input + r.usage.output) + ' Token' : r.resource === 'llm' ? '待核对' : String(r.units)]))),
    empty('完整历史与计价明细可用 walle ledger --json 查看。'))
}

function direction(d: Board['direction']) {
  return lines(heading('长期约定'), d ? lines(block(bold(clean(d.goal))),
    section('成果与反馈', lines('价值判断  ' + clean(d.value), '反馈来源  ' + clean(d.feedback ?? '待讨论'), '汇报重点  ' + clean(d.reportFocus ?? '待讨论'))),
    section('资源与边界', lines('可用资源  ' + clean(d.resources), '环境管理  ' + clean(d.environment ?? '待讨论'),
      '明确边界  ' + clean(d.boundaries), '风险取舍  ' + clean(d.risks))),
    empty('更新于 ' + stamp(d.at) + '（UTC+8）  ·  walle setup 修改约定')) : empty('尚未约定目标。运行 walle chat 开始。'))
}

function learning({ rules, learning: l }: { rules: string[], learning: ReturnType<typeof learningView> }) {
  return lines(heading('经验与制度'),
    section('现行制度', rules.map(clean).join('\n')),
    section('待定与试行', l.pendingRules.map(r => clean([r.id, r.phase, r.decision, r.experiment].filter(Boolean).join('  '))).join('\n')),
    section('环境认知', l.environment.map(e => clean(e.id + '  ' + e.kind + '  ' + e.text + '\n依据  ' + e.basis)).join('\n\n')),
    section('进行中的试验', l.experiments.map(x => clean(x.id + '  ' + x.hypothesis + '\n方案  ' + x.plan + '  ·  反馈 ' + x.feedback.length + ' 条')).join('\n\n')),
    section('最近结论', l.recentResults.map(x => clean(x.id + '  ' + x.result?.verdict + '  ' + x.result?.reason)).join('\n')),
    section('有效经验', l.lessons.map(k => clean(k.id + '  ' + k.text + '\n适用  ' + k.scope + '  ·  来自 ' + k.experiment)).join('\n\n')),
    !!l.sharing.length && section('信息共享', l.sharing.map(s => clean(s.rule + '  ' + s.phase + '  ' + s.scope + ' → ' + s.to)).join('\n')))
}

function reports(rows: NonNullable<Board['activity']>) {
  return lines(heading('工作报告 · UTC+8'), !rows.length && empty('尚未收到报告。用 walle agents 查看工作进度。'),
    ...rows.slice(-10).reverse().map(r => section(stamp(r.at) + '  ·  ' + roleName(r.role) + '  ' + clean(r.member), clean(r.report ?? r.summary))),
    rows.length > 10 && empty('仅显示最新 10 份，共 ' + rows.length + ' 份。完整历史见 walle reports --json。'))
}

const actions = new Map(Object.entries({
  pause: '已暂停工作', resume: '已恢复工作', stop: '组织已停止', tick: '已检查提醒', feedback: '反馈已记录',
  'retry-work': '已安排重试', wake: '唤醒请求已登记', appoint: '已更新任职', leave: '已离开会话',
  check: '组织检查', bind: '页面绑定', new: '创建组织', brief: '岗位交接', start: '组织概况',
  help: '命令帮助', '--help': '命令帮助', '-h': '命令帮助',
}))

// 仅渲染公开投影。低层会话和 as 协议保持原格式，避免丢失凭据或破坏自动化。
export function display(action: string, text: string): string {
  switch (action) {
    case 'direction': return direction(JSON.parse(text))
    case 'reports': return reports(JSON.parse(text))
    case 'board': return showBoard(JSON.parse(text))
    case 'boards': {
      const {entries,next}=JSON.parse(text)
      return lines(heading('看板目录'),...entries.map((p:ReturnType<typeof import('./panels.ts').panelMeta> & {count:number})=>
        section(clean(p.title)+'  ·  '+clean(p.id)+'  v'+p.version,
          lines((p.archived?'已封存  ·  ':'')+p.count+' 张卡片',p.summary?clean(p.summary):''))),
        next!=null && empty('下一页  walle boards '+next))
    }
    case 'archive': {
      const data=JSON.parse(text)
      if (!data.entries) return lines(heading('任务档案  #'+data.card+'  ·  第 '+data.version+' 版'),
        section(clean(data.title),clean(data.reason)+'  ·  '+clean(data.member)+'  ·  '+stamp(data.at)),
        block(clean(data.text)),data.next!=null && empty('续读  walle archive '+data.card+' '+data.next+' '+data.version))
      return lines(heading('任务档案'),!data.entries.length && empty('暂无归档任务。'),
        ...data.entries.map((r:Record<string,string>)=>section('#'+r.card+'  '+clean(r.title),
          clean(r.reason)+'  ·  '+clean(r.member)+'  ·  '+stamp(r.at))),
        data.next!=null && empty('下一页  walle archive list '+data.next))
    }
    case 'workspace': {
      const data=JSON.parse(text)
      const entries=data.entries??[]
      return lines(heading('组织工作区'+(data.path?'  /  '+clean(data.path):'')),
        data.bytes!=null && block(lines('文件大小  '+count(data.bytes)+' 字节',
          data.revision && 'SHA-256  '+clean(data.revision),
          data.offset!=null && '预览起点  '+count(data.offset)+' 字节')),
        data.text!==undefined ? block(clean(data.text)) : data.bytes==null && !entries.length && empty('暂无记录。'),
        ...entries.map((e:WorkspaceEntry)=>block(lines(
          e.op ? clean(e.actor)+'  '+clean(e.op)+'  ·  '+clean(e.status)+'  '+stamp(e.at) : '',
          clean(e.path)+(e.kind==='directory'?'/':'')+(e.destination?' → '+clean(e.destination):''),
          e.bytes!=null && count(e.bytes)+' 字节',
          e.requestId && muted('请求 '+clean(e.requestId)),
          e.revision && muted('版本 '+clean(e.revision)),
          e.excerpt && clean(e.excerpt)))),
        data.next!=null && empty(data.offset!=null?'继续预览时在路径后加字节偏移 '+data.next :
          '继续读取时在路径或搜索词后加偏移 '+data.next+'，根目录用 .'))
    }
    case 'credential': {
      const data=JSON.parse(text)
      const rows=data.entries??[data]
      return lines(heading('本地凭据'),rows.length?table(['资源','变量名','状态'],
        rows.map((r:Record<string,string>)=>[clean(r.resource),clean(r.key),r.status==='stale'?'待重新绑定':state(r.status)])):
        empty('当前没有资源声明凭据。'),empty('仅显示绑定状态。请勿向聊天或工作区粘贴凭据。'))
    }
    case 'abilities': {
      const data=JSON.parse(text)
      const info=(c:Record<string,string>)=>lines(
        clean(c.id)+'  ·  v'+c.version+'  ·  '+(c.state==='active'?'在用':state(c.state))+
          (c.availability && c.availability!==c.state?'  ·  '+state(c.availability):'')+
          (c.origin==='host'?'  ·  宿主提供':c.origin==='partner'?'  ·  伙伴转交':'  ·  组织'),
        c.resource && '外部资源  '+clean(c.resource),c.program && '组织程序  '+clean(c.program),
        c.op && clean(c.op)+'  '+clean(c.by)+'  '+stamp(c.at), c.reason && clean(c.reason))
      if (!data.entries) return lines(heading(clean(data.title)),block(info(data)),data.text && section('说明',clean(data.text)),
        data.next!=null && empty('续读  walle abilities read '+clean(data.id)+' '+data.next+' '+data.version))
      return lines(heading(data.total===undefined?'能力历史':'能力目录'),!data.entries.length && empty('没有匹配的记录。'),
        ...data.entries.map((c:Record<string,string>)=>section(clean(c.title),info(c))),
        data.next!=null && empty('下一页偏移 '+data.next),empty('walle abilities read ID 读说明  ·  history ID 查依据'))
    }
    case 'resources': return resources(JSON.parse(text))
    case 'usage': return usage(JSON.parse(text))
    case 'ledger': return ledger(JSON.parse(text))
    case 'learning': return learning(JSON.parse(text))
    case 'pause': case 'resume': case 'stop': return '\n  ' + success('✓ ' + actions.get(action))
    case 'feedback': case 'retry-work': case 'wake': case 'tick': case 'appoint': case 'leave': {
      const data = JSON.parse(text)
      const entries = Array.isArray(data) ? data : [data]
      return lines(heading(actions.get(action)!), !entries.length && empty('暂无待处理提醒。'), ...entries.map(item => block(lines(
        item?.id != null && '#' + item.id, item?.role && roleName(item.role), item?.status && state(item.status),
        clean(item?.reply ?? item?.message ?? item?.title ?? item?.reason ?? item?.released ?? item?.member ?? '已处理')))))
    }
    default: return actions.has(action) ? lines(heading(actions.get(action)!), block(clean(text))) : text
  }
}
