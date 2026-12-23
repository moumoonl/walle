import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { change, emptyBoard, type Board } from './board.ts'
import { roleGuide } from './context.ts'
import { balanceText, waitingForFunds } from './resources/balance.ts'
import { catalog, invokeModel, reserveModel } from './resources/gateway.ts'
import { createRegistry, type Registry } from './resources/registry.ts'
import { transact } from './store.ts'
import { nextDaily } from './timing.ts'
import { accent, block, bold, clean, heading, interactive, key, muted, prompt, section, selectLine, success, visual, warn, wizardScreen } from './terminal.ts'
import { metering } from './views.ts'
import { schedule } from './wake.ts'

type Direction = Required<Omit<NonNullable<Board['direction']>, 'at'>>
const fields: [keyof Direction, string, string, string?][] = [
  ['goal', '长期目标', '你希望长期帮助谁，解决什么问题？'],
  ['value', '价值判断', '怎样知道做得更好？有现在的基准或一个反例吗？', '待核对实际效果'],
  ['resources', '可用资源', '为实现这个目标，你能提供哪些材料、工具、时间或经费？', '待讨论，先核对已接入资源'],
  ['feedback', '反馈来源', '谁能验证结果？从哪里、多久能得到一次实际反馈？', '待确定'],
  ['environment', '环境管理', '在哪里运行？谁能改动、安装、备份和恢复环境？', '由人维护运行环境，变更前先沟通'],
  ['boundaries', '硬边界', '哪些事绝不能做？哪些操作必须先征得你同意？'],
  ['risks', '风险取舍', '最担心什么损失？何时应该停下来或请你判断？', '风险不明时先与我讨论'],
  ['reportFocus', '汇报重点', '希望伙伴汇报什么？哪些异常值得单独提醒你？', '实际变化、反馈证据、资源消耗和需要我判断的问题'],
]

// 只管理引导创建的计划。时间直接读取看门狗，避免停机清除或调整计划后仍显示旧约定。
function settings(b: Board) {
  const alarm = b.alarms.find(a => a.purpose === 'partner-report' && a.role === 'partner')
  const clock = alarm?.trigger.kind === 'daily' ? alarm.trigger.clock : 'off'
  return { direction: b.direction, clock, id: alarm?.id, operating: b.operating }
}

function snapshot(root: string, page: string) {
  return existsSync(join(root, '.walle/board.sqlite')) ? transact(root, page, b => b) : emptyBoard()
}

function save(b: Board, original: ReturnType<typeof settings>, draft: Direction, clock: string, now: number) {
  if (b.stopped) throw Error('组织已停止。请先确认是否要 resume，再运行 setup。')
  if (JSON.stringify(settings(b)) !== JSON.stringify(original)) throw Error('方向、预算或报备计划已被修改，请重新核对。')
  if (clock === original.clock && fields.every(([key]) => original.direction?.[key] === draft[key])) return false
  const { goal, value, resources, boundaries, risks, environment, feedback, reportFocus } = draft
  change(b, ['direction', goal, value, resources, boundaries, risks], now)
  Object.assign(b.direction!, { environment, feedback, reportFocus })
  if (clock !== original.clock) {
    b.alarms = b.alarms.filter(a => a.id !== original.id)
    if (clock !== 'off') {
      const reason = '按人的报备约定核对实际进展和反馈，结合 direction.reportFocus 用 publish_report 汇报。'
      schedule(b, 'partner', ['daily', clock, reason], now, [], 'human').purpose = 'partner-report'
    }
  }
  return true
}

function describe(clock: string) {
  return clock === 'off' ? '不设每日提醒' : '每天 ' + clock + '（UTC+8）'
}

function budgetSummary({ model, parallelism }: ReturnType<typeof catalog>) {
  const calls = model.dailyLimit === null ? '未设请求次数上限' : '共享请求今日剩余 ' + model.remaining + '/' + model.dailyLimit
  const cost = model.meter.costMicros === undefined ? '' : '，已计价部分 ' + model.meter.costMicros / 1_000_000
  return [
    '今日已记录 ' + model.meter.tokens + ' Token（输入 ' + model.meter.input + '，输出 ' + model.meter.output + '）' + cost +
      '，人工 Token 日限 ' + (model.tokenTarget ?? '关闭') + '，按 UTC+8 计日',
    calls + '，动态岗位并发上限 ' + parallelism.max + '，当前调度上限 ' + parallelism.limit + '，工作中 ' + parallelism.active.length,
  ].join('\n')
}

export function systemStatus(root: string, page: string, json = false) {
  const b = snapshot(root, page)
  const reg = createRegistry({ root, env: process.env })
  const info = catalog(reg, b, Date.now(), 'partner')
  const service = process.env.WALLE_UNIT_STATE || null
  const status = {
    service, root, paused: b.paused, stopped: !!b.stopped,
    goal: b.direction?.goal ?? null, reporting: settings(b).clock,
    tasks: b.cards.length, pending: b.inbox.length, alarms: b.alarms.length,
    pi: existsSync(join(root, 'node_modules/@earendil-works/pi-agent-core/package.json')),
    configured: info.model.status === 'ready', keySet: !!process.env.WALLE_CHAT_KEY?.trim(), selfEdit: process.env.WALLE_SELF_EDIT === '1',
    resources: info,
  }
  if (json) return JSON.stringify(status)
  const unit = service === 'active' ? success('运行中') : service === 'inactive' ? '未运行' : service ? clean(service) : '未查询服务'
  return [
    heading('运行概览'),
    block('后台  ' + unit + '  ·  组织  ' + (b.stopped ? '已停止' : b.paused ? '已暂停' : '未暂停') +
      '\n目标  ' + (status.goal ? clean(status.goal) : '待约定，运行 walle chat 开始') +
      '\n任务  ' + status.tasks + ' 张卡片  ·  ' + status.pending + ' 条提醒  ·  ' + status.alarms + ' 个计划' +
      '\n报备  ' + describe(status.reporting)),
    section('资源与并发 · UTC+8', metering(info)),
    section('本地环境', [
      '目录  ' + clean(root),
      '内核  ' + (status.pi ? 'Pi 已安装' : '未找到 Pi，请检查依赖'),
      '模型  ' + (status.configured ? '已配置，未验证鉴权或工具调用' : '待配置') + '  ·  密钥' + (status.keySet ? '已设置' : '未设置'),
      '源码  ' + (status.selfEdit ? warn('允许修改，请核对隔离与备份') : '自主修改关闭'),
      '工具  ' + (info.tools.map(t => clean(t.id) + (t.status === 'ready' ? '' : '（未就绪）')).join('、') || '暂无'),
    ].join('\n')),
    '  ' + muted('walle agents 查看岗位  ·  walle resources 查看授权  ·  walle balance 联网刷新'),
  ].join('\n')
}

function readiness(root: string, b: Board, reg: Registry) {
  const summary = catalog(reg, b, Date.now(), 'partner')
  const { model, tools, warnings } = summary
  const toolStatus = tools.map(t => t.id + (t.external ? ' 外部' : ' 模拟') +
    (t.status === 'ready' ? ' 今日剩余 ' + t.remaining : ' 配置不完整'))
  return [
    '工作目录 ' + clean(root),
    b.direction ? '已记录方向，可用 direction 查看' : '尚未设定长期目标，请先进入 chat',
    ...(b.paused ? [b.stopped ? '组织已停止' : '组织已暂停，提醒等待恢复后处理'] : []),
    '引导设置的报备计划 ' + describe(settings(b).clock),
    existsSync(join(root, 'node_modules/@earendil-works/pi-agent-core/package.json'))
      ? '已找到本地 Pi 依赖' : '未找到本地 Pi 依赖，自动工作前请执行 npm ci --ignore-scripts',
    model.status === 'ready' ? '已配置模型地址与名称，未验证鉴权或工具调用' : '模型未配置或地址无效，请检查 WALLE_CHAT_URL 和 WALLE_CHAT_MODEL',
    process.env.WALLE_CHAT_KEY?.trim() ? '已设置 WALLE_CHAT_KEY' : '未设置 WALLE_CHAT_KEY，如接口要求鉴权请通过环境变量提供',
    process.env.WALLE_SELF_EDIT === '1' ? 'guard 工作模式将允许改动宿主代码，请先确认环境隔离与备份' : '宿主源码自修改关闭',
    budgetSummary(summary),
    ...(model.account ? [balanceText(model.account)] : []),
    '宿主每日 Token 硬上限 ' + (model.dailyTokens ?? '未设置') + '，每日费用上限 ' +
      (model.dailyMicros === undefined ? '未设置' : model.dailyMicros / 1_000_000 + '（按配置的货币计价）'),
    ...warnings,
    '已登记工具（授权另计） ' + (toolStatus.join('、') || '无'),
    '以上是当前终端配置。填写资源或边界不会接入工具、改变权限或设置账单限额。',
  ].join('\n')
}

// 咨询仅向模型发送必要的描述，不提供执行工具，也不让模型写入方向。
// 先提交请求预留，再等待模型。即使人后来取消设置，已发生的消耗仍然入账。
async function consult(root: string, page: string, reg: Registry, draft: Partial<Direction>, topic: string, question: string) {
  if (reg.model.status() !== 'ready') return '尚未配置可用的模型。可以先填写，之后再运行 setup 讨论。'
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  const budget = budgetSummary(catalog(reg, snapshot(root, page), Date.now(), 'partner'))
  const input = {
    mode: 'briefing' as const,
    system: roleGuide(root, 'partner') + '\n现在只做初始化咨询。结合目标和价值判断，针对本题提出最小可行建议和一个值得追问的问题。区分已登记工具与尚需提供的条件，模拟工具不能验证真实效果。不要索取凭据或声称执行了操作。预算建议要说明试跑依据、何时复查和并行超支风险。未知单价时不要换算金额。限 200 字。',
    payload: JSON.stringify({ goal: draft.goal, value: draft.value, topic, question, budget, tools: [...reg.tools.keys()] }),
  }
  const id = edit(b => reserveModel(reg, b, 'partner', input, Date.now()))
  if (!id && edit(b => waitingForFunds(b, reg.balance))) return '当前等待充值，可以继续离线填写。'
  if (!id) return '当前额度、暂停状态或资源策略不允许咨询，可以继续离线填写。'
  try {
    const answer = await invokeModel(reg, id, input, edit)
    return '伙伴建议（不会自动采纳）\n' + stripVTControlCharacters(answer).trim()
  } catch {
    return '咨询未成功，请核对 ledger 和模型配置。可以继续离线填写。'
  }
}

type Step = { id: keyof Direction | 'clock' | 'workers' | 'tokens', title: string, question: string, help?: string }
const examples: Partial<Record<keyof Direction, string>> = {
  goal: '例如，帮助新用户更快完成第一次部署。',
  resources: '例如，现有文档、测试环境和每周一小时答疑。',
  feedback: '例如，每周收集一次新用户的试用反馈。',
  boundaries: '例如，未经确认，不发布内容、不购买服务。',
}

function formatValue(id: Step['id'], value: string) {
  if (id === 'clock') return describe(value)
  if (id === 'workers') return value === '0' ? '暂停动态岗位' : '最多 ' + value + ' 个'
  if (id === 'tokens' && value === 'off') return '关闭（off）'
  return clean(value)
}

function funding({ model }: ReturnType<typeof catalog>, tokens: string) {
  const caps = [
    ...(tokens === 'off' ? [] : ['人工 ' + tokens + ' Token']),
    ...(model.dailyTokens === undefined ? [] : ['宿主 ' + model.dailyTokens + ' Token']),
    ...(model.dailyLimit === null ? [] : [model.dailyLimit + ' 次请求']),
    ...(model.dailyMicros === undefined ? [] : ['费用 ' + model.dailyMicros / 1_000_000]),
  ]
  return caps.length ? '每日上限  ' + caps.join(' · ') : '没有设置每日上限，指挥官可用完账户余额。'
}

export { interactive }
export function firstVisit(root: string, page: string) {
  const board = snapshot(root, page)
  return !board.direction && !board.paused && !board.seats.partner.session
}

export function containsCredential(value: string) {
  const key = process.env.WALLE_CHAT_KEY?.trim()
  return Boolean(key && value.includes(key)) || /\bsk-[\w-]{16,}|WALLE_CHAT_KEY\s*=/i.test(value)
}

export function terminalInput() {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive(), crlfDelay: Infinity })
  rl.on('SIGINT', () => rl.close())
  const input = { rl, lines: rl[Symbol.asyncIterator](), closed: false }
  rl.once('close', () => { input.closed = true })
  return input
}

export async function setup(root: string, page: string, mode?: string, shared?: ReturnType<typeof terminalInput>) {
  if (!existsSync(join(root, 'memory/organization/consensus.md'))) {
    throw Error('未找到组织记忆。请先执行 node walle.ts new ../my-team，再进入新目录。')
  }
  if (mode === '--check' && visual()) return systemStatus(root, page)
  const b = snapshot(root, page)
  const reg = createRegistry({ root, env: process.env })
  if (mode === '--check') return readiness(root, b, reg)
  const quick = mode === '--quick'
  const first = mode === '--first'
  const limits = mode === '--limits'
  if (b.stopped) throw Error('组织已停止。请先确认是否要 resume，再运行 setup。')
  const original = settings(b)
  const draft: Partial<Direction> = limits ? { ...b.direction } : {}
  const info = catalog(reg, b, Date.now(), 'partner')
  if (mode === '--launch') {
    const { model } = info
    return [heading('启动后台'), block([
      '伙伴报备  ' + describe(original.clock),
      '岗位并发  最多 ' + info.parallelism.max + ' 个动态岗位',
      funding(info, String(model.tokenTarget ?? 'off')),
    ].join('\n')),
      ...(existsSync(join(root, 'node_modules/@earendil-works/pi-agent-core/package.json')) ? [] : [warn('  本地 Pi 依赖缺失，请先检查 walle status。')]),
      ...(model.status === 'ready' && process.env.WALLE_CHAT_KEY?.trim() ? [] : [warn('  请核对模型配置和密钥。')]),
      ...(b.paused ? [warn('  组织仍在暂停中。')] : []),
      ...(process.env.WALLE_SELF_EDIT === '1' ? [warn('  已允许修改宿主代码，请确认环境隔离与备份。')] : []),
      ...(model.account?.waitingForFunds ? [warn('  等待充值，余额恢复后自动唤醒。')] : []),
    ].join('\n')
  }
  const name = first ? '首次约定' : limits ? '资源设置' : quick ? '快速设置' : '工作约定'
  const cancelled = '  ' + muted('已取消') + '  未更改任何约定。' + (first ? '运行 walle chat 可重新开始。' : '')
  const steps: Step[] = []
  const values: Partial<Record<Step['id'], string>> = {
    clock: original.clock, tokens: String(original.operating?.dailyTokens ?? 'off'), workers: String(info.parallelism.max),
  }
  if (limits) {
    steps.push({ id: 'tokens', title: '每日 Token 上限', question: '需要额外限制每天的模型用量吗？',
      help: '输入正整数，或输入 off 关闭。达到上限或用量不明时暂停新请求。' })
  } else {
    for (const [id, title, question, fallback] of fields) {
      values[id] = original.direction?.[id] ?? fallback
      if ((quick || first) && fallback && id !== 'resources' && !(first && id === 'feedback')) {
        draft[id] = values[id]
      } else steps.push({ id, title, question, help: examples[id] })
    }
  }
  if (limits || first) steps.push({ id: 'workers', title: '岗位并发', question: '最多允许几个动态岗位同时工作？',
    help: '输入人数，指挥官在上限内安排。填 0 可暂停动态岗位。' +
      (reg.maxWorkers === undefined ? '' : ' 宿主上限 ' + reg.maxWorkers + '。') })
  if (!limits) steps.push({ id: 'clock', title: '每日报备', question: '每天几点让伙伴向你汇报？（UTC+8）',
    help: [key('0', '关闭'), key('1', '09:00'), key('2', '18:30')].join('   ') + '\n也可以直接填 HH:mm，或用 off 关闭每日提醒。' })

  const input = shared ?? terminalInput()
  const { rl, lines } = input
  const screen = wizardScreen()
  let index = 0
  let editing = false
  let note = ''
  try {
    for (;;) {
      const step = steps[index]
      const fallback = step && values[step.id]
      const pageLines: string[] = []
      if (step) {
        pageLines.push(heading(name, index + 1, steps.length))
        if (limits && !index) pageLines.push('  今日 ' + info.model.meter.tokens + ' Token  ·  动态岗位并发上限 ' + info.parallelism.max + '\n')
        pageLines.push(block([
          bold(step.title) + '  ' + (fallback ? muted('可沿用') : warn('必填')),
          step.question,
          ...(step.help ? [step.id === 'clock' ? step.help : muted(step.help)] : []),
          ...(fallback ? ['', '回车沿用  ' + accent(formatValue(step.id, fallback))] : []),
        ].join('\n')))
        if (!index && !editing) pageLines.push('\n  本地填写免费。请勿输入密钥或私密材料。' + (limits ? '' : '\n  约定由组织共享，工作时可能发送给模型。'))
        const back = editing ? key('/back', '返回核对') : index ? key('/back', '上一步') : key('回车', '下一步')
        pageLines.push('', '  ' + [back, key('/status', '用量'), key('/quit', '取消')].join('   '),
          '  ' + key('?', '咨询伙伴（可能计费）') + muted('  可追加问题'),
          '  ' + muted('咨询会发送目标、价值判断、用量、工具 ID 和本题。'))
      } else {
        const current = catalog(reg, snapshot(root, page), Date.now(), 'partner')
        pageLines.push(heading('核对' + (limits ? '资源设置' : '工作约定')),
          block(steps.map(({ id, title }, i) => key(String(i + 1), id === 'boundaries' ? '硬性边界' : title) + '  ' + bold(formatValue(id, values[id]!))).join('\n')))
        if (quick || first) {
          const skipped = fields.filter(([id]) => !steps.some(s => s.id === id))
          pageLines.push('', '  ' + muted('其他约定 · 沿用已有值或默认值'),
            ...skipped.map(([id, title]) => '  ' + muted(title + '  ' + clean(draft[id]!))))
        }
        const meter = current.model.meter
        if (values.tokens !== 'off' && (meter.unknown || meter.tokens >= Number(values.tokens))) {
          pageLines.push(warn('  今日已记录 ' + meter.tokens + ' Token，用量不明 ' + meter.unknown + ' 次。此设置将暂停新请求。'))
        }
        pageLines.push('', warn(limits ? '  调整后可能立即恢复调用，在途请求继续结算。' : '  保存后通知伙伴。若后台正在运行，可能立即计费。'))
        if (first || limits) pageLines.push('  ' + funding(current, values.tokens!))
        if (reg.balance && first) pageLines.push('  余额耗尽后看门狗会继续运行，充值后自动唤醒。')
        pageLines.push('', '  ' + key('1–' + steps.length, '修改') + '   ' + key('Y', '保存') + '   ' + key('N / 回车', '不保存'))
      }
      if (note) pageLines.push('', block(note))
      screen.show(pageLines.join('\n') + (step ? '\n' : ''))
      note = ''
      let line: IteratorResult<string>
      if (!input.closed && interactive() && (!step || step.id === 'clock')) {
        const choices: [string, string][] = step ? [['','沿用'], ['0','关闭'], ['1','09:00'], ['2','18:30']] :
          [['','不保存'], ['y','保存'], ...steps.map<[string, string]>((s, i) => [String(i + 1), '修改' + s.title])]
        line = await selectLine(rl, lines, step ? '← → 选择或输入时间' : '← → 选择或输入选项', choices)
      } else {
        if (!input.closed && interactive()) {
          rl.setPrompt(prompt('你的回答'))
          rl.prompt()
        }
        line = await lines.next()
      }
      if (line.done) {
        if (interactive()) console.log()
        return cancelled
      }
      const answer = line.value.trim()
      if (answer === '/quit') return cancelled
      if (answer === '/back') {
        if (editing) { editing = false; index = steps.length }
        else if (index > 0) index--
        else note = warn('已经是第一项了。')
        continue
      }
      if (answer === '/status') {
        const current = catalog(reg, snapshot(root, page), Date.now(), 'partner')
        note = '当前用量 · 本地记录\n' + metering(current)
        continue
      }
      if (!step) {
        if (/^(y|yes|确认)$/i.test(answer)) break
        if (/^(n|no|取消)?$/i.test(answer)) return cancelled
        if (/^[1-9]$/.test(answer) && +answer <= steps.length) {
          index = +answer - 1
          editing = true
        } else note = warn('请输入 1 到 ' + steps.length + ' 修改，Y 保存，或 N 取消。')
        continue
      }
      let value = answer || fallback
      if (!value) note = warn('请填写' + step.title + '，写一句话即可。')
      else if (value.length > 2048) note = warn('请精简至 2048 字符以内。')
      else if (containsCredential(value)) note = warn('请移除密钥后再填写。')
      else if (/^[?？](?:\s|$)/.test(answer)) {
        console.log('  正在咨询伙伴…')
        note = clean(await consult(root, page, reg, draft, step.title, answer.slice(1).trim()))
      } else if (step.id === 'clock') {
        if (/^[012]$/.test(value)) value = ['off', '09:00', '18:30'][+value]
        if (value !== 'off') {
          try { nextDaily(value, Date.now()) } catch { note = warn('请填写 00:00 到 23:59 或 off。') }
        }
      } else if (step.id === 'workers' || step.id === 'tokens') {
        const workers = step.id === 'workers'
        if (workers || value !== 'off') {
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || (!workers && +value === 0)) {
            note = warn(workers ? '请填非负整数。' : '请填正整数或 off。')
          } else if (workers && reg.maxWorkers !== undefined && +value > reg.maxWorkers) {
            note = warn('宿主另设并发硬上限 ' + reg.maxWorkers + '，请先核对 walle config。')
          } else value = String(+value)
        }
      } else draft[step.id] = value
      if (note) continue
      values[step.id] = value
      index = editing ? steps.length : index + 1
      editing = false
    }

    const clock = values.clock!
    const operating = { dailyTokens: values.tokens === 'off' ? undefined : Number(values.tokens), maxWorkers: Number(values.workers) }
    if (limits) {
      transact(root, page, board => {
        if (board.stopped || JSON.stringify(settings(board)) !== JSON.stringify(original)) throw Error('工作约定已变更，请重新核对。')
        board.operating = operating
      })
      return '已保存。下次调度生效，已发出的请求继续结算。'
    }
    const saved = transact(root, page, board => {
      const changed = save(board, original, draft as Direction, clock, Date.now())
      if (first) board.operating = operating
      return changed || first
    })
    if (quick || first || shared) return saved ? '  ' + success('✓ 已保存') + '  伙伴将在工作进程启动后接手。' : '约定没有变化，未重复提醒。'
    const next = process.execArgv.some(arg => arg.startsWith('--env-file'))
      ? '请继续用相同的 --env-file 配置运行 walle.ts setup --check 和 guard.mjs --work --once，命令见 README 的 VPS 首次部署。'
      : '运行 node walle.ts setup --check 查看准备情况。配置完成后可用 node guard.mjs --work --once 试跑一批。'
    return (saved ? '已保存，伙伴收到待处理提醒。' : '约定没有变化，未重复提醒。') + '\n' + next
  } finally {
    screen.close()
    if (!shared) rl.close()
  }
}
