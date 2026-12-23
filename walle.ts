// 长期记忆按主题保存在 memory/。Notion 仅保留为可选的旧笔记来源。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { accent, block, bold, clean, heading, key, muted, problem, prompt, visual, warn } from './src/terminal.ts'
import { display, showAgents, showBalance } from './src/views.ts'
import { panel, panelCards, panelInbox, panelIndex, panelMeta, roleCards } from './src/panels.ts'
import { archivedTask, taskArchive } from './src/task-archive.ts'
import { capability, capabilityBrief, type CapabilityRequest } from './src/capabilities.ts'
import { credentialCommand } from './src/credentials.ts'
import { credentialHint } from './src/communication.ts'
import { workspace } from './src/workspace.ts'
import { organizationView, permissions } from './src/contracts.ts'
import { emptyBoard, roleOf, sessionRole } from './src/board.ts'
import type { Board, Role } from './src/board.ts'
import { initMemory, organization, readMemory, updateMemory } from './src/memory.ts'
import { captureMemory, queueMemory } from './src/delivery.ts'
import { checkManualHistory, learningRevision, learningView, prepareLearning, readJournals } from './src/learning.ts'
import { tuples } from './src/decision.ts'
import { visibleNotes } from './src/notes.ts'
import { hasBoard } from './src/identity.ts'
import { fullHistory } from './src/history.ts'
import { copyInstance } from './src/instance.ts'
import { transact } from './src/store.ts'
import { containsCredential, firstVisit, interactive, setup, systemStatus, terminalInput } from './src/setup.ts'
import { balanceText, balanceView, refreshBalance, waitingForFunds } from './src/resources/balance.ts'
import { canRequest, catalog } from './src/resources/gateway.ts'
import { contextUsage } from './src/context-usage.ts'
import { createRegistry } from './src/resources/registry.ts'
import { closeUnknown, dispatch } from './src/resources/dispatch.ts'
import type { PendingProgram, Receipt } from './src/resources/types.ts'
import { activePlan } from './src/wake.ts'
import { currentConsensus, activeRules, agentStatus, checkNote, pageUrl, publicJSON, roleGuide, staffedChange, teamStatus } from './src/context.ts'
export { checkNote, pageUrl } from './src/context.ts'

const home = dirname(fileURLToPath(import.meta.url))
const binding = join(home, '.notion-page')
const read = (name: string) => readFileSync(join(home, name), 'utf8').trim()
const help = [
  'node walle.ts status      运行概览与资源状态。查询命令可加 --json，保留结构化输出。',
  'node walle.ts             首次在终端引导设置，之后进入伙伴接手说明',
  'node walle.ts brief 岗位ID   读取席位说明和短期工作',
  'node walle.ts new 新目录 [--no-setup] [--development]    创建独立组织，在终端主动询问长期方向',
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
  ...(existsSync(join(home,'demo-agent.ts')) ? [
  'node demo-resources.ts              离线模拟完整资源流程',
  'node demo-learning.ts               离线验证试行、采纳、复核和遗忘',
  'node demo-agent.ts                  验证 Pi 循环、外包、复核和记忆',
  'node demo-parallel.ts               验证两岗同时工作、伙伴中途回复和分批验收',
  ] : []),
  'node walle.ts learning              查看当前环境、开放试验、有效经验及制度',
  'node walle.ts board [看板ID] | boards [偏移]    全局看板、指定看板和看板目录',
  'node walle.ts abilities [list [偏移]|read ID [偏移 [版本]]|history ID [偏移]|search 关键词 [偏移]]    能力目录',
  'node walle.ts credential list | set 资源ID 环境变量名 | remove 资源ID 环境变量名    只在本地输入凭据',
  'node walle.ts archive [list [偏移] | 卡号 [偏移 [版本]]]    任务档案与原件',
  'node walle.ts workspace [list|read|history|search] [路径或搜索词] [偏移] [文稿版本]    组织文件',
  'node walle.ts workspace stat 路径 | preview 路径 [字节偏移]    核对文件版本、分段预览 UTF-8 文本',
  'node walle.ts reports | retry-work partner | tick | pause | resume | stop',
  'node walle.ts feedback "人的原话" [--wait] | wake partner [原因] | appoint 席位 成员编号',
  'node walle.ts join 席位 运行环境 模型 | replace 原会话 运行环境 模型 | leave 会话',
  'node walle.ts as 会话 操作 参数…',
  '  协作      task_board | task_archive | workspace | capability    追加一个 JSON 参数，沿用同名 Pi 工具',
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
  '  资源管理  grant 岗位ID 资源ID 能力ID 日限额或shared | revoke 岗位ID 资源ID 能力ID（resources 职权）',
  '  工具调用  use 卡号 版本 资源ID 能力ID 文字参数 [文件清单JSON]',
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
  const inbox=board.inbox.filter(n=>n.role===role)
  const view = { ...organizationView(board,role), capabilities:capabilityBrief(board,role), paused: board.paused, role, seat, seats: board.seats, cards:roleCards(board,role,inbox), boards:panelIndex(board,role,inbox),
    resources: catalog(createRegistry({ root: home, env: process.env }), board, Date.now(), role),
    budget: board.budget, teamStatus: teamStatus(board, role),
    alarms: board.alarms.filter(x => activePlan(x) && (role === 'commander' || x.role === role)), inbox }
  const consensus = currentConsensus(readMemory(home, 'consensus').text, board.direction)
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
      const card = b.cards.find(c => c.id === id) ?? archivedTask(b,id)
      const reply = card?.notes.find(n => n.action === 'reply')
      if (reply) return { id, status: 'answered', reply: reply.text }
      if (!card || b.paused) return { id, status: b.paused ? 'paused' : 'archived' }
      if (card.deferred) {
        const {reason,until}=card.deferred
        return {id,status:'deferred',reason,until,message:'伙伴暂缓答复 #'+id+'  '+clean(reason)+(until?'  ·  将于 '+clean(until)+' 复核':'  ·  未约定时间')}
      }
      const pending = b.inbox.filter(n => n.role === 'partner' && (n.cardIds?.includes(id) ?? (n.from === 'human')))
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
  const commands = new Set(['/direction', '/resources', '/reports', '/agents', '/usage', '/balance', '/status', '/board', '/boards', '/archive', '/workspace', '/abilities', '/ledger', '/learning'])
  const hints = [
    heading('对话命令'),
    block([
      accent('工作') + '   /direction 查看约定    /agents 岗位    /reports 报告',
      accent('看板') + '   /board [看板ID]        /boards 目录    /archive [卡号] 档案',
      accent('能力') + '   /abilities 目录        /abilities read ID 详情',
      accent('记录') + '   /workspace 工作区      /ledger 账本    /learning 经验与制度',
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
        const asJSON=query.at(-1)==='--json'
        if (asJSON) query.pop()
        if (commands.has(query[0]) && (query.length === 1 || ['/board','/boards','/archive','/workspace','/abilities'].includes(query[0]))) {
          try {
            const output = await execute([query[0].slice(1),...query.slice(1)], asJSON)
            console.log(visual() ? output : clean(output))
          } catch (error) {
            console.log(problem(error instanceof Error ? error.message : '查询失败', '输入 /help 查看命令，仍可继续对话。'))
          }
        } else console.log(hints)
      } else if (containsCredential(text)) {
        console.log(warn('  ! 疑似包含密钥，本条未发送。'+credentialHint))
      } else {
        if (interactive()) console.log(muted('  等待伙伴回复…  最多 90 秒'))
        const answer = await feedbackAndWait(text)
        if ('reply' in answer && answer.reply) {
          const reply = clean(answer.reply)
          console.log(interactive() ? '\n  ' + bold('伙伴') + '\n' + block(reply) : '伙伴 > ' + reply)
        }
        else if (answer.status === 'limited' || answer.status === 'deferred') console.log(answer.message)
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
  if (action==='credential') return publicJSON(await credentialCommand(home,args.slice(1)))
  // 只读文件检查不需要持有看板写锁，尤其是计算大文件的版本时。
  if (action==='workspace' && (arg==='stat' || arg==='preview')) {
    const [path,pos]=extra
    if (!path || extra.length>(arg==='stat'?1:2)) throw Error('用法  workspace stat 路径 或 workspace preview 路径 [字节偏移]')
    return publicJSON(workspace(home,{op:arg,path,offset:Number(pos??0)},'human',Date.now()))
  }
  if (action==='abilities') {
    const [key,pos,version]=extra
    const op=arg??'list'
    let q:CapabilityRequest
    if (op==='list' && extra.length<=1) q={op,offset:Number(key??0)}
    else if (op==='search' && key && extra.length<=2) q={op:'list',query:key,offset:Number(pos??0)}
    else if ((op==='read' || op==='history') && key && extra.length<=(op==='read'?3:2)) {
      q={op,id:key,offset:Number(pos??0),version:version===undefined?undefined:Number(version)}
    } else throw Error(help)
    const reg=createRegistry({root:home,env:process.env})
    const view=(b:Board)=>publicJSON(capability(home,b,'human',q,Date.now(),reg))
    return hasBoard(home) ? transact(home,boundPage(),view) : view(emptyBoard())
  }
  if (action === 'status' && args.length === 1) return systemStatus(home, boundPage(), json)
  if (json && (['chat', 'limits'].includes(action) || (action === 'setup' && arg !== '--check'))) {
    throw Error('交互向导不支持 --json。可用 status --json 查看当前设置。')
  }
  if (action === 'new') {
    if (!arg || arg.startsWith('--') || extra.some(flag=>!['--no-setup','--development'].includes(flag))) throw Error(help)
    const dest = resolve(arg)
    const empty = read('notion.md')
    checkNote(empty)
    copyInstance(home, dest, extra.includes('--development'))
    initMemory(dest, empty)
    console.log('新实例已创建，包含空白记忆和独立工作区 workspace/。' + dest)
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
      if (hasBoard(home)) transact(home, url, () => {})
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
    return hasBoard(home) ? transact(home, boundPage(), view) : view()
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
    // 仅手工模拟岗位操作时载入 Pi 参数校验，部署前的状态与只读查询不依赖 node_modules。
    if (action==='as' && ['task_board','task_archive','workspace','capability'].includes(extra[0])) {
      if (extra.length!==2) throw Error(help)
      const {roleTools}=await import('./src/role-tools.ts')
      const params=JSON.parse(extra[1])
      return transact(home,boundPage(),b=>{
        const role=sessionRole(b,arg)
        if (b.paused || b.stopped || b.seats[role].suspended) throw Error('当前组织或岗位已暂停。')
        const tool=roleTools(role,permissions(b,role)).find(t=>t.name===extra[0])
        if (!tool) throw Error('当前岗位无此工具。')
        const d=tool.toDecision(params)
        if (d.capability) return publicJSON(capability(home,b,role,d.capability,Date.now(),createRegistry({root:home,env:process.env})))
        return publicJSON(d.panel ? panel(b,role,d.panel,Date.now()) :
          d.taskArchive ? taskArchive(b,role,d.taskArchive,Date.now()) :
          workspace(home,d.workspace!,b.seats[role].member,Date.now()))
      })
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
      if (action==='boards' && !extra.length) return publicJSON(panel(b,'human',{op:'list',offset:Number(arg??0)},Date.now()))
      if (action==='board' && !extra.length) {
        const view=panelMeta(b,arg)
        const cards=panelCards(b,view.id)
        // 无参数 JSON 入口保留原有自动化字段。具名视图不夹带其他任务的运行记录。
        if (!arg && !human) return publicJSON({...b,cards,view})
        const global=view.id==='global'
        const ids=new Set(cards.map(c=>c.id))
        return publicJSON({view,cards,direction:b.direction,paused:b.paused,stopped:b.stopped,
          inbox:global?b.inbox:panelInbox(b,ids),
          alarms:global?b.alarms:b.alarms.filter(a=>a.trigger.kind==='when' && ids.has(a.trigger.card) ||
            a.deferredCard!==undefined && ids.has(a.deferredCard))})
      }
      if (action==='archive' && extra.length<=2) {
        const offset=Number(extra[0]??0)
        const req=!arg || arg==='list' ? {op:'list' as const,offset} :
          {op:'read' as const,card:Number(arg),version:extra[1]?Number(extra[1]):undefined,offset}
        return publicJSON(taskArchive(b,'human',req,Date.now()))
      }
      if (action==='workspace') {
        const [value,pos,revision]=extra
        const op=arg??'list'
        if (extra.length>(op==='read'?3:2) || (op!=='list' && op!=='read' && op!=='history' && op!=='search')) throw Error(help)
        return publicJSON(workspace(home,{op,offset:Number(pos??0),revision,
          ...(op==='search'?{query:value}:{path:value==='.'?undefined:value})},'human',Date.now()))
      }
      if (action === 'reports' && args.length === 1) return publicJSON(fullHistory(b).activity.filter(row => row.report))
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
  return hasBoard(home)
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
