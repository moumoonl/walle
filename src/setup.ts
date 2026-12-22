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
import { schedule } from './wake.ts'

type Direction = Required<Omit<NonNullable<Board['direction']>, 'at'>>
const fields: [keyof Direction, string, string, string?][] = [
  ['goal', '长期目标', '长期为谁解决什么问题？希望有什么持续的变化？'],
  ['value', '价值判断', '怎样知道做得更好？有现在的基准或一个反例吗？', '待核对实际效果'],
  ['resources', '可用资源', '为实现这个目标，你能提供哪些材料、工具、时间或经费？', '待讨论，先核对已接入资源'],
  ['feedback', '反馈来源', '谁能验证结果？从哪里、多久能得到一次实际反馈？', '待确定'],
  ['environment', '环境管理', '在哪里运行？谁能改动、安装、备份和恢复环境？', '由人维护运行环境，变更前先沟通'],
  ['boundaries', '硬边界', '哪些事绝不能做，哪些必须先征得你同意？包括数据、支出和对外操作。'],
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

function readiness(root: string, b: Board, reg: Registry) {
  const summary = catalog(reg, b, Date.now(), 'partner')
  const { model, tools, warnings } = summary
  const toolStatus = tools.map(t => t.id + (t.external ? ' 外部' : ' 模拟') +
    (t.status === 'ready' ? ' 今日剩余 ' + t.remaining : ' 配置不完整'))
  return [
    '工作目录 ' + root,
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

export const interactive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY)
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
  const b = snapshot(root, page)
  const reg = createRegistry({ root, env: process.env })
  if (mode === '--check') return readiness(root, b, reg)
  const quick = mode === '--quick'
  const first = mode === '--first'
  const limits = mode === '--limits'
  if (b.stopped) throw Error('组织已停止。请先确认是否要 resume，再运行 setup。')
  const original = settings(b)
  const draft: Partial<Direction> = limits ? { ...b.direction } : {}
  const cancelled = '未更改方向和定时计划，也未调整预算。'
  const info = catalog(reg, b, Date.now(), 'partner')
  if (quick || first || limits) {
    console.log((first ? '第一次和伙伴约定工作方式' : limits ? '调整资源约定' : '快速引导') + '\n' + budgetSummary(info))
    if (first || limits) {
      for (const warning of info.warnings) console.log(warning)
      if (reg.meter.dailyTokens !== undefined || reg.meter.dailyMicros !== undefined) console.log('宿主另有硬限，详见 status。')
    }
  } else console.log(readiness(root, b, reg))
  console.log('回车沿用括号中的值，/quit 取消。本地填写不调用模型。请勿输入密钥、口令或私密材料。')
  if (!limits) console.log('方向会由组织共享，启动后可能发送给模型。')
  console.log('输入 ? 或 ? 加问题可咨询伙伴。会向模型发送目标、价值判断、资源用量、工具 ID 和本题问题，可能产生费用。')
  const input = shared ?? terminalInput()
  const { rl, lines } = input
  async function ask(label: string, fallback = '', topic?: string) {
    for (;;) {
      rl.setPrompt(label + (fallback ? ' [' + fallback + ']' : '') + ' > ')
      if (!input.closed) rl.prompt()
      const line = await lines.next()
      if (line.done || line.value.trim() === '/quit') return
      const value = line.value.trim() || fallback
      if (!value) console.log('请填写这一项。')
      else if (value.length > 2048) console.log('请精简至 2048 字符以内。')
      else if (containsCredential(value)) console.log('请移除密钥后再填写。')
      else if (topic && line.value.trim() && /^[?？](?:\s|$)/.test(value)) {
        console.log(await consult(root, page, reg, draft, topic, value.slice(1).trim()))
      } else return value
    }
  }
  try {
    for (const [field, label, prompt, fallback] of fields) {
      if (limits) break
      if ((quick || first) && fallback && field !== 'resources' && !(first && field === 'feedback')) {
        draft[field] = original.direction?.[field] ?? fallback
        continue
      }
      const value = await ask(label + ' · ' + prompt, original.direction?.[field] ?? fallback, label)
      if (value === undefined) return cancelled
      draft[field] = value
    }
    let operating = original.operating
    if (limits || first) {
      if (limits) {
        console.log('仅在你需要额外限制时设置每日 Token 预算。off 关闭这项限制，宿主硬限另计。')
        console.log('设置后，已记录用量达标或用量不明时暂停新请求，在途请求仍会结算。')
      } else {
        console.log('默认不设每日 Token 或请求次数上限。资金安排由指挥官决定，后台可能用完账户余额。')
        if (reg.balance) console.log('余额耗尽后看门狗继续运行，确认资金恢复后自动唤醒。')
      }
      const amount = async (label: string, fallback: string, workers = false) => {
        for (;;) {
          const value = await ask(label, fallback, label)
          if (value === undefined) return
          if (!workers && value === 'off') return 'off'
          const n = Number(value)
          if (/^\d+$/.test(value) && Number.isSafeInteger(n) && (workers || n > 0)) {
            if (!workers || reg.maxWorkers === undefined || n <= reg.maxWorkers) return n
            console.log('宿主另设并发硬上限 ' + reg.maxWorkers + '，请先核对 walle config。')
          } else console.log(workers ? '请填非负整数。' : '请填正整数或 off。')
        }
      }
      const tokens = limits
        ? await amount('可选的每日 Token 上限，填正整数或 off', String(operating?.dailyTokens ?? 'off'))
        : operating?.dailyTokens ?? 'off'
      if (tokens === undefined) return cancelled
      const workers = await amount('动态岗位最多同时工作几个？指挥官决定实际并发，0 暂停动态岗位', String(info.parallelism.max), true)
      if (typeof workers !== 'number') return cancelled
      operating = { dailyTokens: tokens === 'off' ? undefined : tokens, maxWorkers: workers }
      const current = catalog(reg, snapshot(root, page), Date.now(), 'partner').model.meter
      if (tokens !== 'off' && (current.unknown || current.tokens >= tokens)) {
        console.log('注意，今日已记录 ' + current.tokens + ' Token，用量不明 ' + current.unknown + ' 次。按此预算将暂停新请求。')
      }
    }
    let clock = original.clock
    while (!limits) {
      const value = await ask('每天何时唤醒伙伴报备？填 HH:mm（UTC+8），off 关闭', original.clock, '报备时间')
      if (value === undefined) return cancelled
      if (value !== 'off') {
        try { nextDaily(value, Date.now()) } catch { console.log('请填写 00:00 到 23:59 或 off。'); continue }
      }
      clock = value
      break
    }
    console.log('\n请核对本次约定')
    if (operating) console.log('动态岗位并发上限 ' + operating.maxWorkers +
      (limits || operating.dailyTokens !== undefined ? '，人工 Token 日限 ' + (operating.dailyTokens ?? '关闭') : ''))
    if (limits) {
      const answer = await ask('保存预算和并发上限？后台可能立即恢复模型调用。输入 y 或 确认', 'n')
      if (!answer || !/^(y|yes|确认)$/i.test(answer)) return cancelled
      transact(root, page, board => {
        if (board.stopped || JSON.stringify(settings(board)) !== JSON.stringify(original)) throw Error('工作约定已变更，请重新核对。')
        board.operating = operating
      })
      return '已保存。下次调度生效，已发出的请求继续结算。'
    }
    for (const [field, label] of fields) console.log(label + ' · ' + draft[field])
    console.log('伙伴报备 · ' + describe(clock) + '，在本地 reports 查看。提醒需要看门狗运行，生成报告需要模型和可用额度。')
    const answer = await ask('保存并通知伙伴？若工作进程已运行，可能立即消耗额度。输入 y 或 确认', 'n')
    if (!answer || !/^(y|yes|确认)$/i.test(answer)) return cancelled
    const saved = transact(root, page, board => {
      const changed = save(board, original, draft as Direction, clock, Date.now())
      if (first) board.operating = operating
      return changed || first
    })
    if (quick || first || shared) return saved ? '已保存，伙伴将在工作进程启动后接手。' : '约定没有变化，未重复提醒。'
    const next = process.execArgv.some(arg => arg.startsWith('--env-file'))
      ? '请继续用相同的 --env-file 配置运行 walle.ts setup --check 和 guard.mjs --work --once，命令见 README 的 VPS 首次部署。'
      : '运行 node walle.ts setup --check 查看准备情况。配置完成后可用 node guard.mjs --work --once 试跑一批。'
    return (saved ? '已保存，伙伴收到待处理提醒。' : '约定没有变化，未重复提醒。') + '\n' + next
  } finally {
    if (!shared) rl.close()
  }
}
