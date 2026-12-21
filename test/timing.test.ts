import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { nextDaily, parseInstant } from '../src/timing.ts'

test('绝对时间支持分钟、秒、毫秒和正负时差', () => {
  assert.equal(parseInstant('1970-01-01T08:00+08:00'), 0)
  assert.equal(parseInstant('1969-12-31T18:30:01-05:30'), 1000)
  assert.equal(parseInstant('1970-01-01T00:00:00.009Z'), 9)
  assert.equal(parseInstant('2028-02-29T00:15:00.9+08:00'), Date.UTC(2028, 1, 28, 16, 15, 0, 900))
})

test('拒绝无时区、空白、不存在的日期、非法时刻和时差', () => {
  for (const value of [
    '', ' ', '2026-12-18', '2026-12-18T09:00', ' 2026-12-18T09:00Z', '2026-12-18T09:00Z\n',
    '2026-02-29T00:00+08:00', '2100-02-29T12:00Z', '2026-04-31T22:00-08:00', '2026-13-01T00:00Z',
    '2026-12-18T24:00Z', '2026-12-18T10:60Z', '2026-12-18T10:00:60Z', '2026-12-18T10:00:00.0001Z',
    '2026-12-18T09:00+0800', '2026-12-18T09:00+24:00', '2026-12-18T09:00-07:60',
  ]) assert.throws(() => parseInstant(value), /唤醒/, value)
})

test('每日提醒按东八区严格向后取时，跨年和闰日不受主机时区影响', () => {
  const spring = Date.UTC(2028, 1, 28, 16) // 东八区 2 月 29 日零点
  assert.equal(nextDaily('00:00', spring - 1), spring)
  assert.equal(nextDaily('00:00', spring), Date.UTC(2028, 1, 29, 16))
  assert.equal(nextDaily('08:30', Date.UTC(2026, 11, 31, 15, 59)), Date.UTC(2027, 0, 1, 0, 30))
  assert.equal(nextDaily('08:00', -1), 0)
})

test('停机一周，恢复时仅计算最近的下一次提醒', () => {
  const weekLater = Date.UTC(2026, 11, 18, 1) + 7 * 86_400_000
  assert.equal(nextDaily('09:00', weekLater - 1), Date.UTC(2026, 11, 25, 1))
  assert.equal(nextDaily('09:00', weekLater + 1), Date.UTC(2026, 11, 26, 1))
})

test('拒绝无法表达的每日提醒和无效的参照时刻', () => {
  for (const time of ['', '9:00', '09:00 ', '09:00:00', '24:00', '20:60']) {
    assert.throws(() => nextDaily(time, 0), /唤醒/)
  }
  for (const ms of [NaN, Infinity, 0.5, 8_640_000_000_000_000]) {
    assert.throws(() => nextDaily('00:00', ms), /时刻|超出/)
  }
})
