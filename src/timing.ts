const dayMs = 86_400_000
const instant = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

// 先校验给定时区的日历日期，避免 Date.parse 把不存在的日期推到下个月。
export function parseInstant(value: string): number {
  const date = typeof value === 'string' && instant.exec(value)?.[1]
  if (!date) throw Error('唤醒时间须为带时区的 ISO 日期时间，例如 2026-12-18T09:00+08:00。')
  const ms = Date.parse(value)
  const midnight = new Date(date + 'T00:00:00Z')
  if (!Number.isFinite(ms) || !Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(date)) {
    throw Error('唤醒日期不存在。')
  }
  return ms
}

// 每日固定 UTC+08:00。直接算出严格晚于参照时刻的下一次，不按缺席天数补发。
export function nextDaily(time: string, afterMs: number): number {
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw Error('每日唤醒时间须为 HH:mm，例如 09:00。')
  }
  if (!Number.isInteger(afterMs) || !Number.isFinite(new Date(afterMs).getTime())) {
    throw Error('参照时刻须为有效的整数毫秒时间戳。')
  }
  const [hour, minute] = time.split(':').map(Number)
  const offset = ((hour - 8) * 60 + minute) * 60_000
  const next = (Math.floor((afterMs - offset) / dayMs) + 1) * dayMs + offset
  if (!Number.isFinite(new Date(next).getTime())) throw Error('下次唤醒时间超出日期范围。')
  return next
}
