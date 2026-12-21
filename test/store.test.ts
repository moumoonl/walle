import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { change } from '../src/board.ts'
import { transact } from '../src/store.ts'

const page = 'https://app.notion.com/p/' + 'a'.repeat(32)
const start = Date.parse('2026-12-18T08:00+08:00')

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = () => transact(root, page, b => b)
  const step = (args: string[], now = start) => transact(root, page, b => change(b, args, now))
  step(['join', 'commander', 'test', 'offline'])
  const sid = state().seats.commander.session!.id
  return { root, state, step, sid }
}

// 两个进程都加载好模块后再同时放行。它们代表同一席位并发提交的两次领取。
const claimFixture = `
  const [store, board, page, sid, now] = process.argv.slice(1)
  const { transact } = await import(store)
  const { change } = await import(board)
  process.once('message', () => {
    try {
      transact(process.cwd(), page, b => change(b, ['as', sid, 'claim', '1', '1'], Number(now)))
    } catch (error) {
      if (!error.message.includes('事项已变更')) throw error
      process.exitCode = 10
    } finally {
      process.disconnect()
    }
  })
  process.send('ready')
`

test('独立进程竞争领取同版本事项，仅一次提交成功，另一方明确收到版本冲突', async t => {
  const { root, state, step, sid } = fixture(t)
  step(['as', sid, 'task', '核对结果', '交付一份记录'])
  const modules = ['store', 'board'].map(name => new URL('../src/' + name + '.ts', import.meta.url).href)
  const children = [1, 2].map(() => spawn(process.execPath,
    ['--input-type=module', '-e', claimFixture, ...modules, page, sid, String(start)],
    { cwd: root, env: {}, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], timeout: 10_000 }))
  let ready = 0
  const codes = await Promise.all(children.map(child => new Promise<number | null>((resolve, reject) => {
    let error = ''
    child.stderr!.on('data', chunk => { error += chunk })
    child.once('message', message => {
      if (message === 'ready' && ++ready === children.length) {
        for (const peer of children) peer.send('go')
      }
    })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0 && code !== 10) t.diagnostic(error)
      resolve(code)
    })
  })))
  assert.deepEqual(codes.sort(), [0, 10])
  const card = state().cards[0]
  assert.deepEqual([card.stage, card.rev, card.owner], ['active', 2, sid])
  assert.equal(card.notes.filter(n => n.action === 'claim').length, 1)
})

test('本地看板拒绝误用其他页面，原始任务与绑定不变', t => {
  const { root, state, step, sid } = fixture(t)
  step(['as', sid, 'task', '原目标', '可检查'])
  const old = state()
  const otherPage = 'https://app.notion.com/p/' + 'b'.repeat(32)
  assert.throws(() => transact(root, otherPage, b => change(b, ['stop'], start)), /绑定不一致/)
  assert.deepEqual(state(), old)
})

test('事务中途失败会撤销已写入内存的事项和提醒，并释放写锁', t => {
  const { root, state, step, sid } = fixture(t)
  step(['as', sid, 'for', 'partner', 'alarm', 'on', 'feedback', '关注反馈'])
  const old = state()
  assert.throws(() => transact(root, page, b => {
    change(b, ['feedback', '未完成提交'], start)
    assert.deepEqual(b.inbox.map(n => n.role), ['partner'])
    assert.equal(b.cards.length, 1)
    throw Error('模拟事务中断')
  }), /模拟事务中断/)
  assert.deepEqual(state(), old)
  step(['feedback', '正式提交'])
  const updated = state()
  assert.deepEqual(updated.inbox.map(n => n.role), ['partner'])
  assert.equal(updated.inbox[0].reason, '关注反馈')
  assert.equal(updated.cards.length, 1)
  assert.equal(updated.cards[0].notes[0].text, '正式提交')
})

test('停机一周重开数据库，只补一份每日提醒，读取和确认在新连接中仍然有效', t => {
  const { state, step, sid } = fixture(t)
  step(['as', sid, 'alarm', 'daily', '09:00', '复核进度'])
  const later = Date.parse('2026-12-25T09:15+08:00')
  step(['tick'], later)
  const first = state()
  assert.equal(first.inbox.length, 1)
  assert.equal(first.inbox[0].count, 1)
  assert.equal(first.inbox[0].due, '2026-12-18T01:00:00.000Z')
  assert.deepEqual(first.alarms[0].trigger, { kind: 'daily', clock: '09:00', due: Date.parse('2026-12-26T09:00+08:00') })
  step(['tick'], later)
  assert.deepEqual(state(), first)
  step(['as', sid, 'ack', String(first.inbox[0].id), '1'], later)
  assert.deepEqual(state().inbox, [])
  step(['tick'], Date.parse('2026-12-26T09:00+08:00'))
  assert.notEqual(state().inbox[0].id, first.inbox[0].id)
})
