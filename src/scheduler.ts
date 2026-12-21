// 同一个 Node 进程内每次运行都有独立的取消信号。跨进程的占用情况由看板事务决定。
export type Running = { sid?: string, stop: AbortController, signal: AbortSignal }
export const pollInterval = 250

// 谁先结束就先腾出名额。没有岗位结束时也定期检查新消息、定时计划和已失效的会话。
// 使用一个可唤醒的定时器，避免每次轮询都给长时间等待的 Promise 追加监听器。
export async function schedule<Job extends { role: string, sid: string }>(
  signal: AbortSignal | undefined, poll: (running: ReadonlyMap<string, Running>) => void,
  take: (running: ReadonlyMap<string, Running>) => Job | undefined,
  execute: (job: Job, task: Running, running: ReadonlyMap<string, Running>) => Promise<void>,
) {
  const running = new Map<string, Running>()
  let wake: (() => void) | undefined
  let fatal: unknown
  const stop = () => {
    for (const task of running.values()) task.stop.abort()
    wake?.()
  }
  const wait = () => new Promise<void>(resolve => {
    const timer = setTimeout(() => wake?.(), pollInterval)
    wake = () => {
      clearTimeout(timer)
      wake = undefined
      resolve()
    }
  })
  signal?.addEventListener('abort', stop, { once: true })
  try {
    do {
      if (signal?.aborted || fatal) break
      poll(running)
      while (!signal?.aborted && !fatal) {
        const job = take(running)
        if (!job) break
        const controller = new AbortController()
        const task = { sid: job.sid, stop: controller, signal: controller.signal }
        running.set(job.role, task)
        execute(job, task, running).catch(error => {
          // 普通岗位失败由工作循环独立记录。只有存储等无法继续的错误才结束整轮。
          fatal ??= error
        }).finally(() => {
          running.delete(job.role)
          wake?.()
        })
      }
      if (!running.size) break
      await wait()
    } while (true)
  } finally {
    signal?.removeEventListener('abort', stop)
    stop()
    while (running.size) await wait()
  }
  if (fatal) throw fatal
}
