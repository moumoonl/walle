import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { change, type Board } from '../src/board.ts'
import { agentStatus } from '../src/context.ts'
import { transact } from '../src/store.ts'
import { createRegistry, offlineRegistry, type ModelFn } from '../src/resources/registry.ts'
import { workSweep } from '../src/work.ts'

const decide = (actions: unknown[] = []) => JSON.stringify({ summary: '已复核', actions, memory: {}, next: [] })

function setup(t: TestContext, names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-scheduler-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'team')
  execFileSync(process.execPath, [join(import.meta.dirname, '../walle.ts'), 'new', root], { env: {} })
  const page = 'local:memory'
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  const read = () => edit(b => b)
  const command = (...args: string[]) => edit(b => change(b, args, Date.now()))
  command('join', 'commander', 'manual', 'local')
  const sid = read().seats.commander.session!.id
  const control = (...args: string[]) => command('as', sid, ...args)
  for (const name of names) {
    control('create', name, '复核资料')
    control('task', name, '提供依据', name)
  }
  const run = (work: ModelFn, options = {}) => workSweep({ root, page, start: false, dailyLimit: 30, work, ...options })
  const state = (role: string) => edit(b => agentStatus(b, offlineRegistry(async () => ''), Date.now())
    .agents.find(a => a.role === role)!.phase)
  return { root, page, read, command, control, state, run }
}

async function until(ready: () => boolean) {
  const deadline = Date.now() + 5_000
  while (!ready()) {
    if (Date.now() >= deadline) assert.fail('等待调度状态超时')
    await sleep(10)
  }
}

test('两个巡检共享并发数，运行中扩容、缩容和暂停单岗不会丢任务或重复派工', async t => {
  const { control, state, read, run } = setup(t, ['first', 'second', 'third'])
  const gates = new Map(['first', 'second'].map(role => [role, Promise.withResolvers<void>()]))
  const seen: string[] = []
  const model: ModelFn = async (_, input) => {
    const { role } = JSON.parse(input)
    seen.push(role)
    await gates.get(role)?.promise
    return decide()
  }
  control('parallel', '1')
  const pending = run(model)
  try {
    await until(() => seen.length === 1)
    assert.equal(state('first'), 'running')
    assert.equal(state('second'), 'waiting_slot')
    assert.equal((await run(async () => decide())).requests, 0)
    control('parallel', '2')
    await until(() => seen.length === 2)
    control('parallel', '1')
    control('suspend', 'third')
    gates.get('second')!.resolve()
    await until(() => state('second') === 'idle')
    assert.equal(state('first'), 'running')
    assert.equal(state('third'), 'suspended')
    control('resume', 'third')
    assert.equal(state('third'), 'waiting_slot')
    assert.equal((await run(async () => decide())).requests, 0)
  } finally {
    for (const gate of gates.values()) gate.resolve()
    await pending
  }
  assert.deepEqual(seen, ['first', 'second', 'third'])
  assert.equal(read().budget?.calls, 3)
  assert.equal(read().inbox.length, 0)
})

test('单岗正在用工具时收到暂停，保留回执，恢复后只处理回执不重发', async t => {
  const { command, control, read, state, run } = setup(t, ['author', 'other'])
  control('grant', 'author', 'simulator', 'measure', '1')
  const model: ModelFn = async (_, input) => {
    const { role, cards } = JSON.parse(input)
    if (role === 'other') return decide()
    if (cards[0].receipts) return decide([['submit', cards[0].id, '核对完成']])
    control('suspend', 'author')
    return decide([['use', cards[0].id, 'simulator', 'measure', 'abc']])
  }
  assert.equal((await run(model)).saved, 2)
  assert.equal(state('other'), 'idle')
  assert.equal(state('author'), 'suspended')
  assert.equal(read().inbox[0].receipt, read().cards[0].receipts![0].id)
  command('feedback', '请核对')
  assert.equal((await run(async (_, input) => {
    assert.equal(JSON.parse(input).role, 'partner')
    return decide()
  })).saved, 1)
  control('resume', 'author')
  assert.equal((await run(model)).saved, 1)
  assert.equal(read().cards[0].receipts!.length, 1)
  assert.equal(read().cards[0].stage, 'review')
})

test('一个执行岗返回无效决定仅挂起该岗，其他岗位照常完成', async t => {
  const { state, run, read, control } = setup(t, ['bad', 'good'])
  const first = await run(async (_, input) => JSON.parse(input).role === 'bad' ? 'bad' : decide())
  assert.deepEqual([first.saved, first.failed], [1, 1])
  assert.equal(state('bad'), 'failed')
  assert.equal(state('good'), 'idle')
  assert.equal((await run(async () => decide())).requests, 0)
  control('for', 'bad', 'retry-work')
  assert.equal((await run(async () => decide())).saved, 1)
  assert.deepEqual(read().budget?.byRole, { bad: 2, good: 1 })
})

test('并发预留严格遵守项目日额度，人的来信优先于排队的执行岗', async t => {
  const { command, run, read } = setup(t, ['one', 'two', 'three'])
  command('feedback', '现在进展如何')
  const roles: string[] = []
  const first = await run(async (_, input) => {
    const { role } = JSON.parse(input)
    roles.push(role)
    return decide()
  }, { dailyLimit: 2 })
  assert.deepEqual([first.limited, first.requests, first.saved], [true, 2, 2])
  assert.deepEqual(roles, ['partner', 'one'])
  assert.equal(read().budget?.calls, 2)
  assert.deepEqual(read().inbox.map(n => n.role), ['two', 'three'])
  assert.ok(!read().resources!.ledger.some(r => r.status === 'reserved'))
})

test('不同岗位同时修改看板，只拒绝所引用事项已经过期的动作', async t => {
  const { control, read, run } = setup(t, ['changed', 'unchanged'])
  const out = await run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    const card = cards.find((c: {role: string}) => c.role === role)
    if (role === 'changed') control('note', String(card.id), String(card.rev), '补充一条要求')
    return decide([['submit', card.id, '已完成']])
  })
  assert.deepEqual([out.saved, out.stale, out.failed], [1, 1, 0])
  assert.deepEqual(read().cards.map(c => c.stage), ['ready', 'review'])
  assert.ok(read().inbox.some(n => n.role === 'changed'))
})

test('单次巡检并发预留最多八次，后续巡检继续处理剩余岗位', async t => {
  const names = Array.from({ length: 11 }, (_, i) => 'seat-' + i)
  const { control, run, read } = setup(t, names)
  control('parallel', '4')
  const model = async () => decide()
  const out = await run(model)
  assert.deepEqual([out.requests, out.saved, out.pending], [8, 8, 3])
  assert.equal((await run(model)).saved, 3)
  assert.ok(Object.values(read().budget!.byRole!).every(n => n === 1))
})

test('工具回执到达时已有人来信，最后一次额度优先给伙伴，回执下次再接', async t => {
  const { control, command, read, run } = setup(t, ['proof'])
  control('grant', 'proof', 'simulator', 'measure', '1')
  const out = await run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    if (role === 'partner') return decide([['reply', cards[1].id, '正在核对']])
    command('feedback', '进展如何')
    return decide([['use', cards[0].id, 'simulator', 'measure', 'xyz']])
  }, { dailyLimit: 2 })
  assert.deepEqual([out.saved, out.limited], [2, true])
  const b = read()
  assert.equal(b.activity?.at(-1)?.report, '正在核对')
  assert.equal(b.inbox[0].receipt, b.cards[0].receipts![0].id)
  assert.equal((await run(async () => decide())).saved, 1)
})

test('并发追加公共知识与交接不让伙伴的答复或另一份交付失效', async t => {
  const { root, command, read, run } = setup(t, ['east', 'west'])
  command('feedback', '材料收到了吗')
  const releases = ['partner', 'east', 'west'].map(() => Promise.withResolvers<void>())
  const started: string[] = []
  const pending = run(async (_, input) => {
    const { role, cards } = JSON.parse(input)
    started.push(role)
    await releases[['partner', 'east', 'west'].indexOf(role)].promise
    const op = role === 'partner' ? 'reply' : 'submit'
    const card = cards.find((c: { role: string }) => c.role === role)
    return JSON.stringify({ summary: role, actions: [[op, card.id, '已收到']],
      memory: { knowledge: role + ' 独立记录', history: role + ' 完成交接' }, next: [] })
  })
  try {
    await until(() => started.length === 3)
    releases[1].resolve()
    await until(() => read().activity?.length === 1)
    releases[2].resolve()
    await until(() => read().activity?.length === 2)
  } finally {
    for (const gate of releases) gate.resolve()
    await pending
  }
  assert.equal((await pending).saved, 3)
  assert.equal(read().activity?.at(-1)?.report, '已收到')
  for (const file of ['knowledge', 'history']) {
    const text = readFileSync(join(root, 'memory/organization', file + '.md'), 'utf8')
    for (const role of started) assert.equal(text.split(role).length, 2)
  }
})

test('个人文件损坏时隔离原件并通知本人，两个岗位仍能继续工作', async t => {
  const { root, read, run, state } = setup(t, ['normal', 'broken'])
  const path = join(root, 'memory/members', read().seats.broken.member)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'memory.md'), '归属错误的个人材料')
  const warnings:string[] = []
  const out = await run(async (_,input) => {
    assert.doesNotMatch(input,/归属错误的个人材料/)
    const {role,memory} = JSON.parse(input)
    if (memory.learning.warnings) warnings.push(role)
    return decide()
  })
  assert.deepEqual(warnings,['broken'])
  assert.deepEqual([out.saved, out.failed, out.requests], [2, 0, 2])
  assert.equal(state('broken'), 'idle')
  assert.equal(state('normal'), 'idle')
  assert.doesNotMatch(JSON.stringify(out), /归属错误的个人材料/)
  assert.equal(readFileSync(join(path,'memory.md'),'utf8'),'归属错误的个人材料')
})

test('停止看门狗时取消各个在途模型请求，保留收件箱且不遗留会话', async t => {
  const { root, page, read, run } = setup(t, ['red', 'blue'])
  const signals: AbortSignal[] = []
  const stop = new AbortController()
  const model = offlineRegistry(async () => decide()).model
  model.execute = async input => {
    signals.push(input.signal!)
    await sleep(5000, undefined, { signal: input.signal })
    return { value: decide() }
  }
  const pending = workSweep({ root, page, start: false, resources: createRegistry({ model }), signal: stop.signal })
  try {
    await until(() => signals.length === 2)
    assert.notEqual(signals[0], signals[1])
  } finally { stop.abort() }
  const summary = await pending
  assert.deepEqual([summary.pending, summary.saved, summary.errors.length], [2, 0, 0])
  assert.ok(signals.every(signal => signal.aborted))
  const b = read()
  assert.ok(!b.seats.red.session && !b.seats.blue.session)
  assert.equal((await run(async () => decide())).saved, 2)
})
