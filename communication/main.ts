import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { block, clean, heading, problem, success, visual } from '../src/terminal.ts'
import { boundPage } from '../walle.ts'
import { createRegistry } from '../src/resources/registry.ts'
import type { Channel } from '../src/communication.ts'
import { accountId, checkCredentials, credentials, feishu } from './feishu.ts'
import { deliver, monitor, pair, receive, status, testMessage, unpair } from './gateway.ts'

const root = join(import.meta.dirname, '..')
const managed = process.argv.includes('--managed')

// 仅读取核算额度所需字段。工作服务和通信服务不继承对方的环境变量。
function limits() {
  const env = managed ? parseEnv(readFileSync(join(root, '../walle.env'), 'utf8')) : process.env
  return createRegistry({ env: Object.fromEntries(Object.entries(env).filter(([k]) =>
    /^WALLE_CHAT_(DAILY_LIMIT|DAILY_TOKENS|DAILY_MICROS|INPUT_BOUND|INPUT_RATE|OUTPUT_RATE|CACHED_RATE)$/.test(k))) })
}

const json = process.argv.includes('--json')
function message(text: string) {
  console.log(json ? JSON.stringify({ message: text }) : visual() ? '  ' + success('✓ ') + clean(text) : text)
}

let restarts = 0
function serviceFault() {
  if (!managed) return
  const result = execFileSync('systemctl', ['show', 'walle.service', '-p', 'ActiveState,Result,NRestarts'],
    { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })
  const state = parseEnv(result)
  if (state.ActiveState === 'inactive' && state.Result === 'success') return 'stopped'
  const count = Number(state.NRestarts)
  const restarted = count > restarts
  restarts = count
  if (state.ActiveState === 'failed' || state.Result !== 'success' || restarted) return String(count)
}

async function serve(channel: Channel) {
  const page = boundPage(root)
  const account = channel.account
  let done = false
  const stop = () => { done = true; channel.close() }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  await channel.connect(event => {
    if (done) return
    try { receive(root, page, account, event) }
    catch {
      console.error('私聊未能写入看板，请检查存储。')
      throw Error('未能保存私聊。')
    }
  })
  let check = 0
  while (!done) {
    if (Date.now() >= check) {
      check = Date.now() + 15_000
      let service: string | undefined
      try { service = serviceFault() }
      catch { console.error('未能检查工作服务状态。') }
      try { monitor(root, account, limits(), service) }
      catch { console.error('未能检查工作状态或额度。') }
    }
    const result = await deliver(root, channel)
    if (result === 'retry') console.warn('消息未获确认，已安排重试。请核对机器人权限和可用范围。')
    await sleep(result === 'idle' ? 1500 : 1100)
  }
}

async function main(command: string) {
  if (command === 'unpair') {
    unpair(root)
    return message('已解除绑定并清空待发送队列。看板和历史报告已保留。')
  }
  const config = credentials()
  const account = accountId(config)
  const state = status(root, account)
  if (command === 'status') {
    const service = process.env.WALLE_UNIT_STATE || null
    if (json || !visual()) return console.log(JSON.stringify(json ? { ...state, configured: true, service } : state))
    return console.log(heading('飞书私聊') + '\n' + block([
      '服务  ' + (service === 'active' ? '运行中' : service === 'inactive' ? '未运行' : clean(service ?? '未查询')),
      '绑定  ' + (state.mismatch ? '应用不匹配，请先解绑' : state.bound ? '已绑定' : state.pairing ? '等待配对' : '未绑定'),
      '队列  待发送 ' + state.pending + '  ·  已尝试 ' + state.attempted + '  ·  已投递 ' + state.delivered,
      state.bound ? 'walle channel test 测试投递' : 'walle channel pair 生成配对口令',
    ].join('\n')))
  }
  if (state.mismatch) {
    const error = '切换应用前请先运行 walle channel unpair。'
    console.error(json ? JSON.stringify({ error }) : problem(error))
    process.exitCode = 1
    return
  }
  switch (command) {
    case 'check': return checkCredentials(config)
    case 'serve': return serve(await feishu(config))
    case 'test':
      testMessage(root, account)
      return message('测试消息已排队，请在飞书核对。')
    case 'pair':
      if (state.bound) return message('已绑定。用 walle channel test 测试投递。')
      if (json) return console.log(JSON.stringify({ code: pair(root, account), expiresInMinutes: 10 }))
      if (visual()) console.log(heading('飞书配对'))
      console.log('在飞书里私聊机器人，发送下面这一整行。10 分钟内有效，切勿分享。')
      return console.log(pair(root, account))
    default: throw Error('未知命令。')
  }
}

if (import.meta.main) {
  main(process.argv[2]).catch(() => {
    const error = '通信操作未完成，请核对应用配置、绑定状态、网络和本地存储。'
    console.error(json ? JSON.stringify({ error }) : visual() ? problem(error) : error)
    process.exit(1)
  })
}
