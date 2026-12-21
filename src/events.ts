import type { Board } from './board.ts'

export type Code = { source: string, description: string, event: string, role: string, member: string }
export type Automation = {
  name: string, version: number, current?: Code, previous?: Code, failed?: Code, fault?: string,
  verified?: boolean
}
export type EventJob = {
  id: number, name: string, version: number, topic: string, from: string, at: string, data: object
}

// 事件与引起它的提交一起落盘。订阅按当时的程序版本绑定，改版不重放旧委托。
export function publish(b: Board, topic: string, from: string, now: number, data: object) {
  let queued = 0
  for (const p of b.programs ?? []) {
    if (!p.current || p.current.event !== topic || topic === 'tool') continue
    ;(b.events ??= []).push({ id: ++b.sequence, name: p.name, version: p.version,
      topic, from, at: new Date(now).toISOString(), data })
    queued++
  }
  return queued
}

export function pulse(b: Board, now: number) {
  const minute = Math.floor(now / 60000)
  if (!b.paused && minute > (b.lastPulse ?? -1) && publish(b, 'tick', 'clock', now, {})) b.lastPulse = minute
}
