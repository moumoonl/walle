import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { change } from '../src/board.ts'
import { transact } from '../src/store.ts'
import { sweep } from '../watchdog.ts'

function calendar(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-watch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const page = 'local-test-only'
  let time = Date.parse('2026-12-18T01:00:00+08:00')
  const now = () => time
  const options = { root, page, start: false, now }
  const read = () => transact(root, page, b => b)
  const run = (...args: string[]) => transact(root, page, b => change(b, args, now()))
  run('join', 'commander', 'test', 'test')
  const sid = read().seats.commander.session!.id
  const cmd = (...args: string[]) => run('as', sid, ...args)
  return { options, read, run, cmd, advance: (ms: number) => { time += ms } }
}

test('项目启动只提醒指挥官一次，指挥官可修改启动偏好', async t => {
  const { options, read, cmd } = calendar(t)
  const boot = { ...options, start: true }
  assert.equal((await sweep(boot)).requests, 0)
  await sweep(boot)
  assert.deepEqual(read().inbox.map(n => n.role), ['commander'])
  cmd('ack', String(read().inbox[0].id), '1')
  cmd('boot', 'off')
  assert.equal((await sweep(boot)).pending, 0)
})

test('一周后复机只补一份。两个检查同时发生也只能生成一次简报，不包含私有资料', async t => {
  const { options, read, cmd, advance } = calendar(t)
  cmd('task', '不发送的原文', '私有条件')
  cmd('alarm', 'daily', '02:00', '回顾投入成本')
  advance(7 * 86_400_000)
  let count = 0
  const model = async (system: string, payload: string) => {
    count++
    assert.match(system, /指挥官/)
    assert.match(payload, /回顾投入成本/)
    assert.doesNotMatch(payload, /私有条件|不发送的原文|local-test-only/)
    await new Promise(resolve => setImmediate(resolve))
    return '需核实'
  }
  const jobs = await Promise.all([sweep({ ...options, model }), sweep({ ...options, model })])
  assert.equal(jobs[0].saved + jobs[1].saved, 1)
  assert.equal(count, 1)
  assert.equal(read().inbox[0].briefing?.text, '需核实')
  assert.equal(read().cards[0].stage, 'ready')
  assert.equal((await sweep({ ...options, model })).requests, 0)
})

test('暂停期间不发起请求，运行中暂停后不采纳迟到的简报', async t => {
  const { options, read, run } = calendar(t)
  let calls = 0
  const opts = { ...options, start: true, model: async () => {
    calls++
    run('pause')
    run('resume')
    return '迟到'
  } }
  run('pause')
  await sweep(opts)
  assert.equal(calls, 0)
  run('resume')
  await sweep(opts)
  assert.equal(calls, 1)
  assert.equal(read().inbox[0].briefing?.state, 'failed')
  assert.equal(read().inbox[0].briefing?.text, undefined)
})

test('失败时不自动重复收费。主动重试仍受跨重启预算限制', async t => {
  const { options, read, cmd, advance } = calendar(t)
  const opts = { ...options, start: true, dailyLimit: 1, model: async () => { throw Error('隐藏细节') } }
  assert.equal((await sweep(opts)).failed, 1)
  assert.doesNotMatch(JSON.stringify(read()), /隐藏细节/)
  assert.equal((await sweep(opts)).requests, 0)
  cmd('retry', String(read().inbox[0].id))
  assert.equal((await sweep(opts)).limited, true)
  advance(86_400_000)
  assert.equal((await sweep({ ...opts, model: async () => '已复核' })).saved, 1)
  assert.equal(read().inbox.length, 1)
})

test('事件合并后拒绝过期简报，最新版本可以重新处理', async t => {
  const { options, read, cmd, run } = calendar(t)
  cmd('for', 'partner', 'alarm', 'on', 'feedback', '核对反馈')
  run('feedback', '先看甲')
  const old = await sweep({ ...options, model: async () => {
    run('feedback', '甲的依据有更正')
    return '旧版'
  } })
  assert.equal(old.saved, 0)
  assert.equal(read().inbox[0].count, 2)
  await sweep({ ...options, model: async () => '已知发生两次变化' })
  assert.equal(read().inbox[0].briefing?.count, 2)
})
