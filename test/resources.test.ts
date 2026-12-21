import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { change, emptyBoard } from '../src/board.ts'
import { canRequest, catalog } from '../src/resources/gateway.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { simulator } from '../adapters/simulator.ts'
import type { Receipt, SimulationAdapter } from '../src/resources/types.ts'

const now = Date.parse('2026-12-19T11:15:00+08:00')
function setup(dailyLimit = 4) {
  const board = emptyBoard()
  let at = now
  let executions = 0
  const adapter: SimulationAdapter = {
    ...simulator,
    execute(input) {
      executions++
      return simulator.execute(input)
    },
  }
  const reg = createRegistry({ tools: [{ adapter, dailyLimit }] })
  const run = (...args: (string | number)[]) => change(board, args.map(String), at, reg)
  const joinSeat = (role: string) => {
    run('join', role, 'test', 'offline')
    return board.seats[role].session!.id
  }
  const c = joinSeat('commander')
  const cmd = (...args: (string | number)[]) => run('as', c, ...args)
  cmd('create', 'worker', '测量')
  cmd('task', '核对样本', '给出结果', 'worker')
  const card = board.cards[0]
  const w = joinSeat('worker')
  const use = (sid = w, rev = card.rev) =>
    run('as', sid, 'use', card.id, rev, 'simulator', 'measure', '不留在账本') as Receipt
  const grant = (n: number) => cmd('grant', 'worker', 'simulator', 'measure', n)
  return { board, reg, run, cmd, c, w, card, joinSeat, use, grant, executions: () => executions,
    tomorrow() { at += 86_400_000 } }
}

test('先校验岗位、卡片归属和版本，再校验授权和限额。拒绝不调用适配器', () => {
  const { board, reg, run, cmd, c, w, card, use, grant, executions, tomorrow } = setup()
  assert.equal(catalog(reg, board, now, 'worker').tools.length, 0)
  assert.equal(use().code, 'not_granted')
  assert.throws(() => run('as', w, 'grant', 'worker', 'simulator', 'measure', '1'))
  assert.throws(() => cmd('grant', 'worker', 'llm', 'work', '1'))
  assert.throws(() => cmd('grant', 'worker', 'simulator', 'missing', '1'))
  assert.throws(() => grant(5))
  assert.throws(() => use(c), /worker/)
  grant(1)
  assert.equal(catalog(reg, board, now, 'worker').tools.length, 1)
  assert.equal(executions(), 0)
  const rev = card.rev
  assert.equal(use().output, '5')
  assert.throws(() => use(w, rev), /已变更/)
  assert.equal(use().code, 'role_limit')
  assert.equal(executions(), 1)
  cmd('revoke', 'worker', 'simulator', 'measure')
  assert.equal(use().code, 'not_granted')
  grant(1)
  assert.equal(use().code, 'role_limit')
  assert.equal(catalog(reg, board, now).grants[0].remaining, 0)
  assert.doesNotMatch(JSON.stringify(board.resources), /不留在账本/)
  tomorrow()
  assert.equal(use().status, 'ok')
  assert.equal(executions(), 2)
})

test('换人和撤岗清除授权，同名再设岗不能绕开当日总用量', () => {
  const { board, run, cmd, w, card, joinSeat, use, grant, executions } = setup(1)
  grant(1)
  run('leave', w)
  run('appoint', 'worker', 'M09')
  const updated = joinSeat('worker')
  assert.equal(use(updated).code, 'not_granted')
  grant(1)
  assert.equal(use(updated).status, 'ok')
  run('leave', updated)
  cmd('assign', card.id, card.rev, 'commander')
  cmd('retire', 'worker', '结束')
  assert.deepEqual(board.resources?.grants, [])
  cmd('create', 'worker', '再检查')
  const newer = joinSeat('worker')
  cmd('assign', card.id, card.rev, 'worker')
  assert.equal(use(newer).code, 'not_granted')
  grant(1)
  assert.equal(use(newer).code, 'project_limit')
  assert.equal(executions(), 1)
  assert.equal(board.resources?.ledger.filter(r => r.code === 'staff_change').length, 2)
})

test('宿主可独立注册新的模拟能力与更严的策略，不能放宽硬限制', () => {
  const { board, w, card, grant, executions } = setup()
  grant(3)
  const reg = createRegistry({ policies: [ctx => ctx.role === 'worker' ? 'restricted' : undefined] })
  const denied = change(board, ['as', w, 'use', String(card.id), String(card.rev), 'simulator', 'measure', 'sample'], now, reg) as Receipt
  assert.equal(denied.code, 'restricted')
  assert.equal(canRequest(reg, board, 'worker', 'work', now, 8), false)
  assert.equal(executions(), 0)
  const local: SimulationAdapter = {
    ...simulator, descriptor: { id: 'local', name: '离线适配器', kind: 'tool', capabilities: ['count'] },
    estimate: () => 2,
    execute() { throw Error('不可回显的适配器细节') },
  }
  const tools = [{ adapter: local, dailyLimit: 2 }]
  assert.throws(() => createRegistry({ tools: [...tools, ...tools] }), /重复/)
  const other = createRegistry({ tools })
  const commander = board.seats.commander.session!.id
  change(board, ['as', commander, 'grant', 'worker', 'local', 'count', '2'], now, other)
  const count = () => change(board, ['as', w, 'use', String(card.id), String(card.rev), 'local', 'count', 'x'], now, other) as Receipt
  assert.equal(count().status, 'failed')
  assert.equal(count().code, 'project_limit')
  assert.equal(catalog(other, board, now).tools[0].used, 2)
  assert.doesNotMatch(JSON.stringify(board), /不可回显/)
})

test('新模板 CLI 复用授权与账本，不透露密钥，能核对实际回执', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'walle-resource-cli-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'org')
  execFileSync(process.execPath, [join(import.meta.dirname, '../walle.ts'), 'new', root], { env: {} })
  const run = (...args: (string | number)[]) => {
    const text = execFileSync(process.execPath, ['walle.ts', ...args.map(String)], {
      cwd: root, encoding: 'utf8', env: { WALLE_SIMULATOR_DAILY_LIMIT: '1', WALLE_CHAT_KEY: 'test-secret-only' },
    })
    assert.doesNotMatch(text, /test-secret-only/)
    return JSON.parse(text)
  }
  const c = run('join', 'commander', 'manual', 'test').session.id
  run('as', c, 'create', 'worker', '测量')
  run('as', c, 'grant', 'worker', 'simulator', 'measure', 1)
  const task = run('as', c, 'task', '核对', '出示结果', 'worker')
  const w = run('join', 'worker', 'manual', 'test').session.id
  const receipt = run('as', w, 'use', task.id, task.rev, 'simulator', 'measure', 'x🙂')
  assert.equal(receipt.output, '2')
  assert.equal(run('resources').tools[0].remaining, 0)
  assert.equal(run('ledger').at(-1).id, receipt.id)
  run('as', c, 'revoke', 'worker', 'simulator', 'measure')
  assert.deepEqual(run('resources').grants, [])
})

test('授权前不把正文交给估算器，估算失败也产生零消耗回执', () => {
  const { reg, use, executions, grant, board } = setup()
  let estimates = 0
  reg.tools.get('simulator')!.adapter.estimate = () => {
    estimates++
    throw Error('不应持久化的内部错误')
  }
  assert.equal(use().code, 'not_granted')
  assert.equal(estimates, 0)
  grant(1)
  assert.equal(use().code, 'invalid_estimate')
  assert.equal(estimates, 1)
  assert.equal(executions(), 0)
  assert.equal(board.resources?.ledger.at(-1)?.units, 0)
  assert.doesNotMatch(JSON.stringify(board), /不应持久化的内部错误/)
})

test('工具下线期间仍可撤权，重新注册不能继承这份授权', () => {
  const { reg, cmd, use, grant, executions } = setup()
  grant(1)
  const tool = reg.tools.get('simulator')!
  reg.tools.delete('simulator')
  cmd('revoke', 'worker', 'simulator', 'measure')
  reg.tools.set('simulator', tool)
  assert.equal(use().code, 'not_granted')
  assert.equal(executions(), 0)
})
