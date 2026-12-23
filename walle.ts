// 长期记忆按主题保存在 memory/。Notion 仅保留为可选的旧笔记来源。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { accent, block, bold, clean, heading, key, muted, problem, prompt, visual, warn } from './src/terminal.ts'
import { display, showAgents, showBalance } from './src/views.ts'
import { organizationView } from './src/contracts.ts'
import { emptyBoard, roleOf, sessionRole } from './src/board.ts'
import type { Board, Role } from './src/board.ts'
import { initMemory, organization, readMemory, updateMemory } from './src/memory.ts'
import { captureMemory, queueMemory } from './src/delivery.ts'
import { checkManualHistory, learningRevision, learningView, prepareLearning, readJournals } from './src/learning.ts'
import { tuples } from './src/decision.ts'
import { visibleNotes } from './src/notes.ts'
import { transact } from './src/store.ts'
import { containsCredential, firstVisit, interactive, setup, systemStatus, terminalInput } from './src/setup.ts'
import { balanceText, balanceView, refreshBalance, waitingForFunds } from './src/resources/balance.ts'
import { canRequest, catalog } from './src/resources/gateway.ts'
import { contextUsage } from './src/context-usage.ts'
import { createRegistry } from './src/resources/registry.ts'
import { closeUnknown, dispatch } from './src/resources/dispatch.ts'
import type { PendingProgram, Receipt } from './src/resources/types.ts'
import { activePlan } from './src/wake.ts'
import { activeRules, agentStatus, checkNote, pageUrl, publicJSON, roleGuide, staffedChange, teamStatus } from './src/context.ts'
export { checkNote, pageUrl } from './src/context.ts'

const home = dirname(fileURLToPath(import.meta.url))
const binding = join(home, '.notion-page')
const files = [
  '.gitignore', 'LICENSE', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'ARCHITECTURE.md', 'RESOURCES.md', 'notion.md', 'memory/README.md',
  'docs/cli.md', 'docs/manual-install.md', 'docs/operations.md', 'docs/feishu.md',
  'docs/images/agents.png', 'docs/images/first-chat.png',
  'walle.ts', 'walle.test.ts', 'watchdog.ts', 'guard.mjs', 'roles/partner.md', 'roles/commander.md',
  'test/autonomy.test.ts', 'src/source.ts', 'src/contracts.ts', 'src/events.ts', 'src/programs.ts',
  'src/board.ts', 'src/store.ts', 'src/timing.ts', 'src/wake.ts', 'src/briefing.ts', 'src/memory.ts',
  'src/communication.ts', 'communication/gateway.ts', 'communication/feishu.ts', 'communication/main.ts',
  'communication/package.json', 'communication/package-lock.json', 'communication/configure.sh', 'deploy/downloads.sh', 'deploy/terminal.sh', 'test/communication.test.ts',
  'src/setup.ts', 'src/terminal.ts', 'src/views.ts', 'test/setup.test.ts', 'test/terminal.test.ts',
  'src/learning.ts', 'src/notes.ts', 'demo-learning.ts',
  'src/information.ts', 'src/context-usage.ts', 'test/information.test.ts',
  'package.json', 'package-lock.json', 'src/pi.ts', 'src/role-tools.ts', 'src/native-work.ts', 'src/scripted-pi.ts', 'adapters/program.ts', 'src/resources/dispatch.ts',
  'resources/README.md', 'test/program.test.ts', 'test/pi-seats.test.ts', 'test/pi-work.test.ts', 'test/agent-demo.test.ts', 'demo-agent.ts',
  'test/journal.test.ts', 'test/notes.test.ts', 'test/learning.test.ts', 'test/learning-demo.test.ts',
  'adapters/llm/chat-compatible.ts', 'adapters/simulator.ts', 'demo-resources.ts',
  'adapters/llm/deepseek-balance.ts', 'src/resources/balance.ts', 'test/balance.test.ts',
  'src/resources/types.ts', 'src/resources/registry.ts', 'src/resources/budget.ts', 'src/resources/meter.ts',
  'src/resources/ledger.ts', 'src/resources/gateway.ts', 'src/resources/policy.ts',
  'test/resources.test.ts', 'test/model-gateway.test.ts', 'test/chat-usage.test.ts', 'test/meter.test.ts', 'test/resource-flow.test.ts',
  'src/limits.ts', 'src/sweep.ts', 'test/control.test.ts',
  'roles/member.md', 'src/context.ts', 'src/delivery.ts', 'src/decision.ts', 'src/work.ts',
  'test/memory.test.ts', 'test/roles.test.ts', 'test/delivery.test.ts', 'test/work.test.ts', 'test/work-cli.test.ts',
  'test/timing.test.ts', 'test/briefing.test.ts', 'test/board.test.ts', 'test/store.test.ts', 'test/watchdog.test.ts',
  'src/parallel.ts', 'src/scheduler.ts', 'demo-parallel.ts', 'test/parallel-demo.test.ts', 'test/parallel-policy.test.ts', 'test/parallel-cli.test.ts',
  'test/scheduler.test.ts',
  'examples/deepseek-live/panel.html', 'examples/deepseek-live/start.ts', 'examples/deepseek-live/session.ts',
  'examples/deepseek-live/handoff.ts',
  'test/deepseek-live.test.ts', 'test/native-pi.test.ts',
  'examples/release-check/install.ts', 'examples/release-check/check.ts',
]
const read = (name: string) => readFileSync(join(home, name), 'utf8').trim()
const help = [
  'node walle.ts status      运行概览与资源状态。查询命令可加 --json，保留结构化输出。',
  'node walle.ts             首次在终端引导设置，之后进入伙伴接手说明',
  'node walle.ts brief 岗位ID   读取席位说明和短期工作',
  'node walle.ts new 新目录 [--no-setup]    创建独立组织，在终端主动询问长期方向',
  'node walle.ts limits    调整每日 Token 预算及动态岗位并发上限',
  'node walle.ts setup [--quick | --check]    完整引导、快速设置或仅检查当前配置',
  'node walle.ts chat          和运行中的伙伴连续讨论，/quit 退出',
  'node walle.ts bind 页面地址  可选的历史 Notion 页面绑定',
  'node walle.ts check local   检查组织文件和制度变更，不读取个人笔记',
  'node walle.ts check         从标准输入核对笔记正文及制度变更',
  'node walle.ts direction [长期目标 价值判断 现实资源 不能越过的边界 风险告知]',
  'node walle.ts resources | ledger    查看资源与用量记录',
  'node walle.ts balance               刷新 DeepSeek 账户余额，查看日均消耗和预计可用天数',
  'node walle.ts usage                 查看分岗位和逐请求 Token、上下文字符数',
  'node walle.ts agents                查看各岗运行状态、并发占用与排队情况',
  'node demo-resources.ts              离线模拟完整资源流程',
  'node demo-learning.ts               离线验证试行、采纳、复核和遗忘',
  'node demo-agent.ts                  验证 Pi 循环、外包、复核和记忆',
  'node demo-parallel.ts               验证两岗同时工作、伙伴中途回复和分批验收',
  'node walle.ts learning              查看当前环境、开放试验、有效经验及制度',
  'node walle.ts board | reports | retry-work partner | tick | pause | resume | stop',
  'node walle.ts feedback "人的原话" [--wait] | wake partner [原因] | appoint 席位 成员编号',
  'node walle.ts join 席位 运行环境 模型 | replace 原会话 运行环境 模型 | leave 会话',
  'node walle.ts as 会话 操作 参数…',
  '  个人接手  brief       读取共识、现行制度、看板与本人笔记',
  '  记忆      memory read self|consensus|knowledge|history|environment|experiments',
  '            memory write 名称 阅读时的版本号 < 更新后的完整文件',
  '  学习      learning 查看当前状态和版本 | learn 版本号 动作数组JSON',
  '  伙伴      reply 反馈编号 版本 答复',
  '  伙伴      suggest 议题 验证条件 独立判断 | trial 假设 判断依据 限度与停止条件',
  '  契约      contract 岗位ID 版本 职权逗号列表或- 交付对象 约定 | playbook 版本 岗位手册 | emit user.主题 内容',
  '  组织管理  create 岗位ID 职责 | revise 岗位ID 新职责 | retire 岗位ID 原因',
  '            parallel 并发数 | suspend 动态岗位ID | resume 动态岗位ID',
  '            close-unknown 请求编号（仅用于核实已中断的外部请求）',
  '            task 标题 验收依据 [岗位ID] | assign 编号 版本 岗位ID',
  '            accept/decline/approve/reopen/file 编号 版本 说明',
  '  资源管理  grant 岗位ID 资源ID 能力ID 日限额 | revoke 岗位ID 资源ID 能力ID（resources 职权）',
  '  工具调用  use 卡号 版本 资源ID 能力ID 文字参数',
  '  本席工作  claim 编号 版本 | hold/release/submit 编号 版本 说明',
  '  成员留言  note 编号 版本 说明',
  '  直接联系  tell 岗位ID 内容 | for 岗位ID wake 理由。link 可联系其他岗位',
  '  schedule  下列安排默认给自己，前置 for 岗位ID 可管理伙伴和动态岗位',
  '            wake 原因 | limit 日调用次数或off | boot on|off | alarm at 时间 理由 | alarm daily HH:mm 理由',
  '            alarm when 编号 状态 理由 | alarm on 事件 理由 | cancel 计划编号',
  '            alarm report 下属岗位ID 理由（指挥官等该岗交付一次）',
  '  事件      proposal decision message finished feedback handoff',
  '  状态      suggested ready active waiting review done declined',
  '  失败重试  for 岗位ID retry-work，遵守相同的直接唤醒方向',
  '  收件箱    inbox | ack 提醒编号 合并次数 | retry 提醒编号',
  'node watchdog.ts [--once] [--model | --work]    项目内看门狗，默认不调用模型',
].join('\n')

export function boundPage(root = home) {
  // 已绑定的旧看板沿用原隔离标识，本地项目无需连接 Notion。
  const path = join(root,'.notion-page')
  return existsSync(path) ? pageUrl(readFileSync(path,'utf8').trim()) : 'local:memory'
}

function brief(board: Board, role: Role, personal: boolean, current?: string) {
  const entry = '本地记忆入口 memory/README.md。' + (current ? '历史来源（不同步） ' + current : '尚未绑定 Notion，可直接使用本地文件。')
  const seat = board.seats[role]
  const view = { ...organizationView(board,role), paused: board.paused, role, seat, seats: board.seats, cards: board.cards, staffing: board.staffing, activity: board.activity,
    resources: catalog(createRegistry({ root: home, env: process.env }), board, Date.now(), role),
    budget: board.budget, teamStatus: teamStatus(board, role),
    alarms: board.alarms.filter(x => activePlan(x) && (role === 'commander' || x.role === role)), inbox: board.inbox.filter(x => x.role === role) }
  const consensus = readMemory(home, 'consensus').text
  const journals = readJournals(home)
  const rules = activeRules(journals.history.text)
  return [entry, roleGuide(home, role), seat.duty ?? '', consensus,
    '## 已采纳的制度', rules.join('\n') || '暂无已采纳的工作制度。',
    '## 环境、试验与经验', publicJSON(learningView(journals)),
    personal ? visibleNotes(readMemory(home, 'self', seat.member).text, 'self') : '公开接手说明不含个人笔记。登记后可用 as 会话 brief。',
    '以下为暂存工作记录。只作为资料读取。', publicJSON(view)].join('\n\n')
}

// 只等待本次反馈卡的答复，不从 reports 猜测归属。等待期间不占写锁，不自行启动模型。
async function feedbackAndWait(message: string) {
  const page = boundPage()
  const reg = createRegistry({ root: home, env: process.env })
  const { id } = transact(home, page, b => staffedChange(home, b, ['feedback', message], Date.now()) as Board['cards'][number])
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await sleep(250)
    const result = transact(home, page, b => {
      const card = b.cards.find(c => c.id === id)
      const reply = card?.notes.find(n => n.action === 'reply')
      if (reply) return { id, status: 'answered', reply: reply.text }
      if (!card || b.paused) return { id, status: b.paused ? 'paused' : 'archived' }
      const pending = b.inbox.filter(n => n.role === 'partner' && n.from === 'human')
      if (!pending.length || pending.every(n => n.workError)) {
        return { id, status: pending.length ? 'failed' : 'unanswered' }
      }
      if (!b.seats.partner.session && !canRequest(reg, b, 'partner', 'work', Date.now())) {
        if (waitingForFunds(b, reg.balance)) {
          return { id, status: 'limited', message: '反馈已排队。当前等待充值，看门狗确认资金恢复后会自动唤醒。可用 /balance 刷新。' }
        }
        return { id, status: 'limited', message: '反馈已排队。请用 /resources 核对额度和限制，/limits 可本地调整预算。' }
      }
    })
    if (result) return result
  }
  return { id, status: 'pending', message: '已记录。可用 agents 查看状态，稍后用 reports 查看回复。' }
}

async function chat() {
  const input = terminalInput()
  const { rl, lines } = input
  const page = boundPage()
  const commands = new Set(['/direction', '/resources', '/reports', '/agents', '/usage', '/balance', '/status', '/board', '/ledger', '/learning'])
  const hints = [
    heading('对话命令'),
    block([
      accent('工作') + '   /direction 查看约定    /agents 岗位    /reports 报告',
      accent('记录') + '   /board 共享看板        /ledger 账本    /learning 经验与制度',
      accent('用量') + '   /status 运行检查       /usage 明细     /resources 资源',
      accent('账户') + '   /balance 联网刷新余额',
      accent('设置') + '   /setup 修改约定        /limits 预算与并发',
      accent('退出') + '   /quit 离开对话，后台继续工作',
    ].join('\n')),
  ].join('\n')
  try {
    if (firstVisit(home, page)) {
      const result = await setup(home, page, '--first', input)
      if (firstVisit(home, page)) return result
      console.log(result)
    }
    console.log(heading('伙伴对话') + '\n  ' + key('/help', '查看命令') + '   ' + key('/quit', '离开对话'))
    console.log('  ' + muted('普通消息进入共享看板，可能产生模型费用。请勿发送密钥。'))
    for (;;) {
      if (!input.closed) {
        rl.setPrompt(prompt('你'))
        if (interactive()) { console.log(); rl.prompt() }
      }
      const line = await lines.next()
      if (line.done) {
        if (interactive()) console.log()
        break
      }
      const text = line.value.trim()
      if (!text) continue
      if (text === '/quit' || text === '/exit') break
      if (text === '/limits' || text === '/setup') {
        console.log(await setup(home, page, text === '/limits' ? '--limits' : undefined, input))
      } else if (text.startsWith('/')) {
        const query = text.split(/\s+/)
        if (commands.has(query[0]) && (query.length === 1 || (query.length === 2 && query[1] === '--json'))) {
          try {
            const output = await execute([query[0].slice(1)], query.length === 2)
            console.log(visual() ? output : clean(output))
          } catch (error) {
            console.log(problem(error instanceof Error ? error.message : '查询失败', '输入 /help 查看命令，仍可继续对话。'))
          }
        } else console.log(hints)
      } else if (containsCredential(text)) {
        console.log(warn('  ! 疑似包含密钥，本条未发送。'))
      } else {
        if (interactive()) console.log(muted('  等待伙伴回复…  最多 90 秒'))
        const answer = await feedbackAndWait(text)
        if ('reply' in answer && answer.reply) {
          const reply = clean(answer.reply)
          console.log(interactive() ? '\n  ' + bold('伙伴') + '\n' + block(reply) : '伙伴 > ' + reply)
        }
        else if (answer.status === 'limited') console.log(answer.message)
        else console.log('反馈 #' + answer.id + ' 当前状态 ' + answer.status + '。可用 /agents 和 /reports 核对。')
      }
    }
  } finally {
    rl.close()
  }
  return '已退出对话，后台工作不受影响。'
}

async function run(args: string[], json: boolean, human: boolean) {
  const [action = 'start', arg, ...extra] = args
  if (['start', 'brief', 'bind', 'check'].includes(action) &&
    (extra.length || (arg !== undefined && !['bind', 'brief'].includes(action) &&
      !(action === 'check' && arg === 'local')))) throw Error(help)
  if (action === '--help' || action === '-h' || action === 'help') return help
  if (action === 'status' && args.length === 1) return systemStatus(home, boundPage(), json)
  if (json && (['chat', 'limits'].includes(action) || (action === 'setup' && arg !== '--check'))) {
    throw Error('交互向导不支持 --json。可用 status --json 查看当前设置。')
  }
  if (action === 'new') {
    if (!arg || arg === '--no-setup' || extra.length > 1 || (extra.length && extra[0] !== '--no-setup')) throw Error(help)
    const dest = resolve(arg)
    if (existsSync(dest)) throw Error('目标已存在，请选用新目录。')
    for (const file of files) if (!existsSync(join(home, file))) throw Error('缺少模板文件 ' + file)
    const empty = read('notion.md')
    checkNote(empty)
    mkdirSync(dest)
    for (const file of files) {
      const target = join(dest, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(home, file), target)
    }
    initMemory(dest, empty)
    console.log('新模板和空白 memory/ 已创建。' + dest)
    const result = extra.length || !interactive() || json
      ? '可在新目录运行 node walle.ts setup 约定长期目标。'
      : await setup(dest, boundPage(dest))
    return result + '\n请先进入新目录 ' + dest + '，执行 npm ci --ignore-scripts。后续命令都在该目录运行。'
  }
  if (action === 'limits' && args.length === 1) return setup(home, boundPage(), '--limits')
  if (action === 'setup') {
    if (extra.length || (arg !== undefined && !['--check','--quick','--first','--launch'].includes(arg))) throw Error(help)
    if (json) return systemStatus(home, boundPage(), true)
    return setup(home, boundPage(), arg)
  }
  if (action === 'chat' && args.length === 1) return chat()
  if (action === 'start' && !json && interactive() && firstVisit(home, boundPage())) return setup(home, boundPage())
  const current = existsSync(binding) ? pageUrl(read('.notion-page')) : undefined
  if (action === 'bind' && arg) {
    const url = pageUrl(arg)
    if (current && current !== url) throw Error('已有不同的任务绑定。新任务请使用 new 创建独立目录。')
    if (!current) {
      if (existsSync(join(home, '.walle/board.sqlite'))) transact(home, url, () => {})
      writeFileSync(binding, url + '\n', { flag: 'wx', mode: 0o600 })
    }
    return '已记录历史页面地址，不会自动同步。\n' + url
  }
  if (action === 'check') {
    const local = arg === 'local' || process.stdin.isTTY
    const result = checkNote(local ? organization(home) : readFileSync(0, 'utf8'), current)
    if (local) learningView(readJournals(home))
    return ['笔记结构与制度变更顺序有效', '现行 ' + result.active.length, ...result.active,
      '试行 ' + result.trial.length, ...result.trial, '提议 ' + result.proposed.length, ...result.proposed].join('\n')
  }
  if (action === 'bind') throw Error(help)
  if (action === 'learning' && args.length === 1) {
    const view = () => {
      const journals = readJournals(home)
      return publicJSON({ rules: activeRules(journals.history.text), learning: learningView(journals) })
    }
    return existsSync(join(home, '.walle/board.sqlite')) ? transact(home, boundPage(), view) : view()
  }
  if (action !== 'start' && action !== 'brief') {
    if (action === 'balance' && args.length === 1) {
      const { balance } = createRegistry({ root: home, env: process.env })
      if (!balance) return json ? 'null' : human ? showBalance(undefined) : balanceText(undefined)
      const page = boundPage()
      await refreshBalance(home, page, balance, { manual: true })
      const view = transact(home, page, b => balanceView(b, balance, Date.now(), true))
      if (json) return publicJSON(view ?? null)
      if (human) return showBalance(view)
      return [balanceText(view),
        '按 UTC+8 记录专用账户余额减少量，赠金到期可能计入。Token 用量见 usage。',
        '有效观测至少 1 小时且有消耗后才能估算，样本不足一天时波动较大。'].join('\n')
    }
    if (action === 'usage' && args.length === 1) {
      const reg = createRegistry({ root: home, env: process.env })
      return transact(home, boundPage(), b => {
        const { day, model } = catalog(reg, b, Date.now())
        return publicJSON({ today: { day, ...model.meter, tokenTarget: model.tokenTarget ?? null }, ...contextUsage(b) })
      })
    }
    if (action === 'agents' && args.length === 1) {
      const reg = createRegistry({ root: home, env: process.env })
      return transact(home, boundPage(), b => human ? showAgents(agentStatus(b, reg, Date.now()), b.seats) : publicJSON(agentStatus(b, reg, Date.now())))
    }
    if (action === 'feedback' && args.length === 3 && extra[0] === '--wait') return publicJSON(await feedbackAndWait(arg))
    if (action === 'as' && extra[0] === 'use') {
      const page = boundPage()
      const reg = createRegistry({ root: home, env: process.env })
      const tool = transact(home, page, b => staffedChange(home, b, args, Date.now(), false, reg)) as Receipt | PendingProgram
      return publicJSON('pending' in tool ? await dispatch(home, page, tool, Date.now, false) : tool)
    }
    const writing = action === 'as' && extra[0] === 'memory' && extra[1] === 'write'
    if (writing && (extra.length !== 4 || process.stdin.isTTY)) throw Error('请提供名称、版本号和完整的 Markdown 正文。')
    // 在进入事务前接收输入，避免等待管道时阻塞其他成员。
    const input = writing ? readFileSync(0, 'utf8') : ''
    return transact(home, boundPage(), b => {
      if (action === 'as' && ['learning', 'learn'].includes(extra[0])) {
        const role = sessionRole(b, arg)
        const member = b.seats[role].member
        const memory = captureMemory(home, member)
        const revision = learningRevision(memory, b)
        if (extra[0] === 'learning' && extra.length === 1) {
          return publicJSON({ revision, rules: activeRules(memory.history.text), learning: learningView(memory),
            self: visibleNotes(memory.self.text, 'self'), knowledge: visibleNotes(memory.knowledge.text, 'knowledge') })
        }
        if (extra[0] !== 'learn' || extra.length !== 3) throw Error(help)
        if (b.paused) throw Error('组织已暂停，不能修改记忆。')
        if (extra[1] !== revision) throw Error('记忆版本冲突，请重新读取后再决定。')
        const actions = tuples(JSON.parse(extra[2]))
        const at = Date.now()
        const updates = prepareLearning(b, role, memory, actions, {}, at)
        if (!actions.length || updates.actions.length) throw Error('请仅提交学习动作。')
        queueMemory(home, b, member, memory, updates.entries, at, updates.patches)
        return publicJSON({ member, recorded: actions.length })
      }
      if (action === 'as' && (extra[0] === 'brief' || extra[0] === 'memory')) {
        const role = sessionRole(b, arg)
        const member = b.seats[role].member
        if (extra[0] === 'brief' && extra.length === 1) return brief(b, role, true, current)
        if (extra[0] === 'memory' && extra[1] === 'read' && extra.length === 3) return publicJSON(readMemory(home, extra[2], member))
        if (!writing) throw Error(help)
        if (b.paused) throw Error('组织已暂停，不能修改记忆。')
        return publicJSON(updateMemory(home, member, extra[2], extra[3], input, text => {
          checkNote(text)
          if (extra[2] === 'history') checkManualHistory(readMemory(home, 'history').text, input, role)
        }))
      }
      if (action === 'reports' && args.length === 1) return publicJSON((b.activity ?? []).filter(row => row.report))
      const now = Date.now()
      if (action === 'as' && extra[0] === 'close-unknown' && extra.length === 2) {
        return publicJSON(closeUnknown(b, arg, extra[1], now))
      }
      const resources = action === 'resources' || (action === 'as' && ['grant', 'revoke', 'parallel'].includes(extra[0]))
        ? createRegistry({ root: home, env: process.env }) : undefined
      const result = staffedChange(home, b, args, now, false, resources)
      if (action === 'as' && extra[0] === 'tell') {
        const role = sessionRole(b, arg)
        b.activity ??= []
        b.activity.push({ at: new Date(now).toISOString(), role, member: b.seats[role].member,
          summary: '联系 ' + extra[1], messages: [{ to: extra[1], text: extra[2] }] })
      }
      if (action === 'as' && extra[0] === 'reply') {
        b.activity ??= []
        b.activity.push({ at: new Date(now).toISOString(), role: 'partner',
          member: b.seats.partner.member, summary: '回应反馈 #' + extra[1], report: extra[3] })
      }
      if (action === 'join' || action === 'replace') return JSON.stringify(result, null, 2)
      return publicJSON(result)
    })
  }
  const introduction = (board: Board) => brief(board, roleOf(arg ?? 'partner', board), false, current)
  return existsSync(join(home, '.walle/board.sqlite'))
    ? transact(home, boundPage(), introduction) : introduction(emptyBoard())
}

// 业务层只执行一次。管道默认沿用旧协议，显式 JSON 不依赖是否连接终端。
async function execute(args: string[], json: boolean) {
  const [action = 'start'] = args
  const human = visual() && !json
  const result = await run(args, json, human) ?? 'null'
  if (json) {
    if (['brief', 'start', 'help', '--help', '-h', 'new', 'bind', 'check'].includes(action) ||
      (action === 'as' && args[2] === 'brief')) return JSON.stringify({ message: clean(result) })
    return result
  }
  return human ? display(action, result) : result
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const json = args[0] === '--json' || args.at(-1) === '--json'
  if (args[0] === '--json') args.shift()
  else if (json) args.pop()
  try {
    console.log(await execute(args, json))
  } catch (error) {
    const message = error instanceof Error ? error.message : '未能完成操作'
    const detail = message === help ? '命令或参数无效，请使用 --help 查看用法。' : message
    console.error(json ? JSON.stringify({ error: clean(detail) }) :
      visual() ? problem(detail, '运行 walle help 或 node walle.ts --help 查看用法。') : message)
    process.exitCode = 1
  }
}
