import { setTimeout as sleep } from 'node:timers/promises'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { transact } from './src/store.ts'
import { block, heading, problem, pulse, visual } from './src/terminal.ts'
import { boundPage } from './walle.ts'
import { refreshBalance } from './src/resources/balance.ts'
import { createRegistry, type Registry } from './src/resources/registry.ts'
import { sweep } from './src/sweep.ts'
import { workSweep, type WorkOptions } from './src/work.ts'
import { pollInterval } from './src/scheduler.ts'

export { sweep }

// 空闲时只看数据库文件的变化，不反复打开写事务。定时安排仍至少每分钟检查一次。
function boardStamp(root: string) {
  return statSync(join(root, '.walle', 'board.sqlite'), { bigint: true, throwIfNoEntry: false })?.mtimeNs
}

export async function main(args: string[], root = import.meta.dirname, hostEdit = false, health?: Health) {
  const json = args.includes('--json') || process.env.WALLE_GUARD_JSON === '1'
  args = args.filter(x => x !== '--json')
  if (args.includes('--help')) {
    const usage = 'node watchdog.ts [--once] [--model | --work]   默认只提醒。--model 生成简报。--work 并行调度岗位，发送组织与本人记忆至指定模型，并可使用获授权的外部资源。两种模型模式均可能产生费用。'
    console.log(json ? JSON.stringify({ usage }) : visual() ? heading('看门狗') + block(usage) : usage)
    return
  }
  const work = args.includes('--work')
  const once = args.includes('--once')
  if (args.some(x => !['--once', '--model', '--work'].includes(x)) || (work && args.includes('--model'))) {
    throw Error('用法为 node watchdog.ts [--once] [--model | --work]。')
  }
  const enabled = work || args.includes('--model')
  if (enabled && (!process.env.WALLE_CHAT_URL || !process.env.WALLE_CHAT_MODEL)) {
    throw Error('启用模型前须明确设置 WALLE_CHAT_URL 和 WALLE_CHAT_MODEL。')
  }
  const resources = enabled ? createRegistry({ root, env: process.env }) : undefined
  const page = boundPage(root)
  const stop = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => stop.abort())
  await watch({ root, page, resources, modelName: process.env.WALLE_CHAT_MODEL, signal: stop.signal,
    work, once, hostEdit, health, currentPage: () => boundPage(root), onResult(out) {
      console.log(visual() && !json ? heading('看门狗') + '\n' + block(pulse(out)) : JSON.stringify(out))
      if (once && (out.failed || ('errors' in out && out.errors.length))) process.exitCode = 1
    } })
}

type Result = Awaited<ReturnType<typeof workSweep> | ReturnType<typeof sweep>>

// 内嵌的本机试用窗口与命令行共用同一调度循环，模型凭据无需放入进程环境。
type Health = (event:'pulse'|'cycle', retain?: number) => void
type WatchOptions = {
  health?: Health,
  root: string, page: string, resources?: Registry, modelName?: string, signal: AbortSignal,
  recovery?: WorkOptions['recovery'], hostEdit?:boolean,
  work: boolean, once: boolean, currentPage?: () => string, onResult?: (result: Result) => void
}
export async function watch(opts: WatchOptions) {
  const { root, page, resources, signal, once } = opts
  const source = resources?.balance
  if (!source || signal.aborted) return runWatch(opts)
  const sample = async () => {
    try {
      if (signal.aborted || (opts.currentPage && opts.currentPage() !== page)) return
      await refreshBalance(root, page, source, { signal })
    } catch { console.error('余额采样未能保存，请检查工作目录和看板。') }
  }
  await sample()
  // 持续工作的 Pi 会话可能跨越多次采样，独立计时不依赖某一轮任务结束。
  const timer = once ? undefined : setInterval(sample, 60_000)
  try { return await runWatch(opts) }
  finally { clearInterval(timer) }
}

async function runWatch({ root, page, resources, modelName, signal, work, once, currentPage, onResult, recovery, hostEdit, health }: WatchOptions) {
  let start = true
  while (!signal.aborted) {
    if (currentPage && currentPage() !== page) throw Error('笔记绑定已变更，停止检查。')
    const options = { root, page, start, resources, hostEdit, guideRoot: import.meta.dirname }
    const stamp = work && !once ? boardStamp(root) : undefined
    const out = work
      ? await workSweep({ ...options, modelName, signal, live: !once, recovery, heartbeat:health ? ()=>health('pulse') : undefined })
      : await sweep(options)
    if (start || out.requests || out.limited || out.failed) onResult?.(out)
    const control = hostEdit && work ? transact(root,page,b=>({ready:!b.paused && b.draft?.ready,retain:b.retainBuilds})) : undefined
    health?.('cycle',control?.retain)
    if (control?.ready) {
      process.exitCode = 75
      return
    }
    if (once) return
    start = false
    try {
      const deadline = Date.now() + 60_000
      do {
        await sleep(work ? pollInterval : health ? 1000 : 60_000, undefined, { signal })
        health?.('pulse')
      } while (Date.now() < deadline && (!work || boardStamp(root) === stamp))
    }
    catch (err) { if (!signal.aborted) throw err }
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  const message = error instanceof Error ? error.message : '看门狗运行失败。'
  console.error(process.argv.includes('--json') ? JSON.stringify({ error: message }) : visual() ? problem(message) : message)
  process.exitCode = 1
})
