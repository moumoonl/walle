import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { emptyBoard } from '../src/board.ts'
import { agentStatus } from '../src/context.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { table } from '../src/terminal.ts'
import { display, showAgents, showBoard } from '../src/views.ts'

test('所有查询支持前后置 JSON，管道保持原有输出，状态不泄露凭据', t => {
  const dir = mkdtempSync(join(tmpdir(), 'walle-ui-'))
  const root = join(dir, 'team')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function run(args: string[], fail = false) {
    const r = spawnSync(process.execPath, [join(args[0] === 'new' ? join(import.meta.dirname, '..') : root, 'walle.ts'), ...args], {
      cwd: dir, input: '', encoding: 'utf8', env: { WALLE_CHAT_KEY: 'dummy-private-key', TERM: 'xterm-256color' },
    })
    assert.equal(r.status, fail ? 1 : 0, r.stderr)
    assert.doesNotMatch(r.stdout + r.stderr, /dummy-private-key|\x1b/)
    return fail ? r.stderr : r.stdout
  }
  run(['new', root, '--no-setup'])
  for (const cmd of ['board','direction','usage','agents','ledger','reports','resources','learning']) {
    const legacy = JSON.parse(run([cmd]))
    for (const argv of [[cmd,'--json'],['--json',cmd]]) {
      const value = JSON.parse(run(argv))
      if (cmd === 'resources') {
        // 两次启动之间磁盘剩余量和采样时间可以变化。
        for (const disk of [legacy.disk,value.disk]) {
          assert.ok(Number.isFinite(Date.parse(disk.sampledAt)))
          assert.ok(disk.availableBytes>=0 && disk.totalBytes>=disk.availableBytes)
        }
        assert.match(display(cmd,JSON.stringify(value)),/磁盘/)
        assert.deepEqual({...value,disk:undefined},{...legacy,disk:undefined})
      } else assert.deepEqual(value,legacy)
    }
    if (cmd !== 'agents') assert.match(display(cmd, JSON.stringify(legacy)), /WALLE/)
  }
  assert.equal(JSON.parse(run(['status','--json'])).keySet, true)
  assert.equal(JSON.parse(run(['balance','--json'])), null)
  assert.equal(JSON.parse(run(['setup','--check','--json'])).tasks, 0)
  assert.match(JSON.parse(run(['chat','--json'], true)).error, /交互/)
  assert.match(JSON.parse(run(['--json','wake','nobody'], true)).error, /partner/)
})

test('交付关系含环仍显示全部岗位，看板按状态分组，过滤终端控制符', () => {
  const b = emptyBoard()
  for (const [role, deliverTo] of [['author','editor'],['editor','author']]) {
    b.seats[role] = { member: role, boot: false, contract: { role, deliverTo, terms: '复核', at: '', by: 'M02', powers: [], revision: 1 } }
  }
  const out = showAgents(agentStatus(b, createRegistry({ env: {} }), Date.now()), b.seats)
  assert.match(out, /↻ author[\s\S]*└─ editor/)
  b.cards.push({ id: 1, rev: 2, title: '\x1b[2J核验结果', criteria: '回执', role: 'editor', stage: 'review', kind: 'task', notes: [] })
  const board = showBoard(b)
  assert.match(board, /待验收[\s\S]*#1  核验结果/)
  assert.doesNotMatch(board, /\x1b\[2J/)
  const compact = table(['岗位','工作'], [['中文岗位','部署']], 12)
  assert.match(compact, /岗位 中文岗位/)
  assert.match(display('reports', JSON.stringify([{ role:'partner', member:'M01', report:'保留\n多行内容' }])), /保留\n.*多行内容/)
})
