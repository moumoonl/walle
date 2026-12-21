import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createMeter, estimateHold, exceedsBounds, fits, holdMeter, meterConfig, settleMeter } from '../src/resources/meter.ts'

const prices = { WALLE_CHAT_INPUT_RATE: '1000000', WALLE_CHAT_OUTPUT_RATE: '3000000', WALLE_CHAT_CACHED_RATE: '250000' }
const bound = { WALLE_CHAT_INPUT_BOUND: '100' }
const capped = meterConfig({ ...prices, ...bound, WALLE_CHAT_DAILY_TOKENS: '240', WALLE_CHAT_DAILY_MICROS: '320' })

test('无配置只计实际 token，缓存属于输入的一部分，无价格不推断费用', () => {
  const state = createMeter()
  const free = meterConfig({})
  const hold = estimateHold(free, 20)
  assert.equal(hold.tokens, undefined)
  holdMeter(state, hold)
  assert.equal(fits(state, estimateHold(capped, 20), capped), false)
  assert.deepEqual(settleMeter(state, hold, { input: 20, cached: 15, output: 8 }), {})
  assert.deepEqual([state.input, state.output, state.cached, state.tokens], [20, 8, 15, 28])
  assert.equal(state.costMicros, undefined)
  assert.equal(state.unpriced, 1)
  assert.equal(state.unbounded, 0)
  assert.equal(fits(state, hold, free), true)
  assert.equal(fits(state, estimateHold(capped, 20), capped), false)
  assert.equal(fits(state, estimateHold(capped, 20), { dailyTokens: 148 }), true)
})

test('缺上界、缺配对单价或无效计价单位会在调用前报错', () => {
  assert.throws(() => meterConfig({ WALLE_CHAT_DAILY_TOKENS: '1000' }), /INPUT_BOUND/)
  assert.throws(() => meterConfig({ ...prices, WALLE_CHAT_DAILY_MICROS: '1' }), /INPUT_BOUND/)
  assert.throws(() => meterConfig({ ...bound, WALLE_CHAT_DAILY_MICROS: '1' }), /INPUT_RATE/)
  assert.throws(() => meterConfig({ WALLE_CHAT_INPUT_BOUND: '0' }), /INPUT_BOUND/)
  for (const suffix of ['INPUT', 'OUTPUT', 'CACHED']) {
    assert.throws(() => meterConfig({ ['WALLE_CHAT_' + suffix + '_RATE']: '1' }), /INPUT_RATE/)
  }
  for (const text of ['', '-1', '0.05', '1e3', 'NaN', '9007199254740992']) {
    assert.throws(() => meterConfig({ ...bound, WALLE_CHAT_DAILY_TOKENS: text }), /DAILY_TOKENS/)
  }
  assert.throws(() => estimateHold(capped, 1.5), /正整数/)
  assert.throws(() => estimateHold(capped, Number.MAX_SAFE_INTEGER), /安全整数/)
})

test('两个并发预留刚好占满两项硬限，逆序结算释放差额，结算采用请求时的价格', () => {
  const config = structuredClone(capped)
  const a = estimateHold(config, 20)
  const b = estimateHold(config, 20)
  const state = createMeter()
  assert.deepEqual([a.tokens, a.costMicros], [120, 160])
  holdMeter(state, a)
  assert.equal(fits(state, b, { ...config, dailyTokens: 239 }), false)
  assert.equal(fits(state, b, { ...config, dailyMicros: 319 }), false)
  assert.equal(fits(state, b, config), true)
  holdMeter(state, b)
  assert.equal(fits(state, b, config), false)
  config.rates!.cached = 0
  const restored = JSON.parse(JSON.stringify(state))
  assert.deepEqual(settleMeter(restored, JSON.parse(JSON.stringify(b)), { input: 80, output: 8, cached: 40 }), { costMicros: 74 })
  assert.deepEqual([restored.heldTokens, restored.heldMicros], [120, 160])
  assert.equal(fits(restored, b, config), false)
  assert.deepEqual(settleMeter(restored, a, { input: 4, output: 1 }), { costMicros: 7 })
  assert.deepEqual([restored.tokens, restored.costMicros, restored.heldTokens, restored.heldMicros], [93, 81, 0, 0])
  assert.equal(fits(restored, b, config), true)
})

test('计价向上取整一次，最贵输入决定预留，单价乘积超出浮点精度时仍准确', () => {
  const rates = { input: 2, output: 9, cached: 7 }
  const hold = estimateHold({ inputBound: 1_000_000, rates }, 2)
  assert.equal(hold.costMicros, 8)
  const state = createMeter()
  holdMeter(state, hold)
  assert.equal(settleMeter(state, hold, { input: 100_000, cached: 50_000, output: 2 }).costMicros, 1)
  holdMeter(state, hold)
  assert.equal(settleMeter(state, hold, { input: 1_000_000, output: 0 }).costMicros, 7)
  assert.equal(state.cached, 50_000)
  const config = meterConfig({ WALLE_CHAT_INPUT_RATE: '9007199254740000', WALLE_CHAT_OUTPUT_RATE: '1' })
  const other = estimateHold(config, 1)
  const day = createMeter()
  holdMeter(day, other)
  const cost = settleMeter(day, other, { input: 1_000_000, cached: 1_000_000, output: 1 })
  assert.equal(cost.costMicros, 9_007_199_254_740_001)
  assert.doesNotThrow(() => JSON.stringify(day))
})

test('零上限与未配置有区别，零价格可以得到已知的零费用', () => {
  const config = meterConfig({ ...bound, WALLE_CHAT_DAILY_MICROS: '0', WALLE_CHAT_INPUT_RATE: '0', WALLE_CHAT_OUTPUT_RATE: '0' })
  const hold = estimateHold(config, 20)
  const state = createMeter()
  assert.equal(fits(state, hold, config), true)
  assert.equal(fits(state, hold, { ...config, dailyTokens: 0 }), false)
  holdMeter(state, hold)
  assert.deepEqual(settleMeter(state, hold, { input: 3, output: 2 }), { costMicros: 0 })
})

test('超时、缺失和异常用量均保留全部预留，不能把费用当成零', () => {
  for (const usage of [undefined, { input: 5, output: 2, cached: 8 }, { input: 2, output: -1 }]) {
    const state = createMeter()
    const hold = estimateHold(capped, 20)
    holdMeter(state, hold)
    assert.deepEqual(settleMeter(state, hold, usage), {})
    assert.equal(state.unknown, 1)
    assert.equal(state.costMicros, undefined)
    assert.deepEqual([state.heldTokens, state.heldMicros], [120, 160])
    assert.equal(fits(state, estimateHold(capped, 21), capped), false)
  }
})

test('实际输入或输出超过单次承诺值，照实结算并锁定本日，新的一天可重新计量', () => {
  for (const usage of [{ input: 101, output: 0 }, { input: 0, output: 21 }]) {
    const state = createMeter()
    const hold = estimateHold(capped, 20)
    holdMeter(state, hold)
    holdMeter(state, hold)
    assert.equal(exceedsBounds(hold, usage), true)
    assert.equal(settleMeter(state, hold, usage).costMicros, usage.input + 3 * usage.output)
    assert.equal(state.tokens, usage.input + usage.output)
    const later = { input: 100, output: 20 }
    assert.equal(exceedsBounds(hold, later), false)
    assert.equal(settleMeter(state, hold, later).costMicros, 160)
    assert.equal(state.heldTokens, 0)
    assert.equal(state.blocked, true)
    assert.equal(fits(state, hold, capped), false)
    assert.equal(fits(state, hold, {}), false)
    assert.equal(fits(createMeter(), hold, capped), true)
  }
})
