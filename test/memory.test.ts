import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

function setup(t: TestContext) {
  const tmp = mkdtempSync(join(tmpdir(), 'walle-notes-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = join(tmp, 'work')
  const cli = join(root, 'walle.ts')
  const spawnOptions = { cwd: tmp, env: {}, timeout: 15000 }
  const create = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'walle.ts'), 'new', root], spawnOptions)
  assert.equal(create.status, 0, create.stderr.toString())
  function call(args: string[], input = '') {
    return spawnSync(process.execPath, [cli, ...args], { ...spawnOptions, input, encoding: 'utf8' })
  }
  function run(...args: string[]) {
    const out = call(args)
    assert.equal(out.status, 0, out.stderr)
    return out.stdout
  }
  function get(sid: string, name: string): { revision: string, text: string } {
    return JSON.parse(run('as', sid, 'memory', 'read', name))
  }
  function write(sid: string, name: string, version: string, text: string) {
    return call(['as', sid, 'memory', 'write', name, version], text)
  }
  const p = JSON.parse(run('join', 'partner', 'test', 'a')).session.id
  const c = JSON.parse(run('join', 'commander', 'test', 'b')).session.id
  return { root, cli, tmp, call, run, get, write, p, c }
}

test('个人记忆跟随成员编号。换会话保留，换任职者隔离，换岗后可继续使用', t => {
  const { p, c, run, get, write, call } = setup(t)
  const first = get(p, 'self')
  assert.equal(write(p, 'self', first.revision, first.text + '\n仅本人可见的标记').status, 0)
  assert.match(run('as', p, 'brief'), /仅本人可见的标记/)
  for (const view of [run('brief', 'partner'), run('brief', 'commander'), run('as', c, 'brief'), run('board')]) {
    assert.ok(!view.includes('仅本人可见的标记') && !view.includes(p) && !view.includes(c))
  }
  const next = JSON.parse(run('replace', p, 'another-app', 'model')).session.id
  assert.match(run('as', next, 'brief'), /仅本人可见的标记/)
  assert.match(call(['as', p, 'brief']).stderr, /已失效/)
  assert.match(write(p, 'self', first.revision, first.text).stderr, /已失效/)
  run('leave', next)
  run('appoint', 'partner', 'M03')
  const third = JSON.parse(run('join', 'partner', 'test', 'a')).session.id
  assert.match(get(third, 'self').text, /^# M03/)
  assert.doesNotMatch(get(third, 'self').text, /仅本人可见的标记/)
  run('leave', c)
  run('appoint', 'commander', 'M01')
  const returned = JSON.parse(run('join', 'commander', 'test', 'a')).session.id
  assert.match(get(returned, 'self').text, /仅本人可见的标记/)
})

test('读取接受自己的笔记、三份组织文档和两份只读日志，新任务不带走原笔记与共享结论', t => {
  const { p, c, root, tmp, get, write, call, run } = setup(t)
  for (const bad of ['M01', '../members/M01/memory.md', 'members/M01', 'constructor']) {
    assert.notEqual(call(['as', c, 'memory', 'read', bad]).status, 0)
  }
  const fresh = join(tmp, 'fresh')
  for (const [name, path] of [['self', 'members/M01/memory.md'], ['knowledge', 'organization/knowledge.md']]) {
    const doc = get(p, name)
    assert.equal(write(p, name, doc.revision, doc.text + '\n旧资料标识').status, 0)
    assert.match(readFileSync(join(root, 'memory', path), 'utf8'), /旧资料标识/)
  }
  assert.match(get(c, 'knowledge').text, /旧资料标识/)
  assert.doesNotMatch(run('brief', 'commander'), /旧资料标识/)
  run('new', fresh)
  for (const path of ['members/M01/memory.md', 'organization/knowledge.md']) {
    assert.doesNotMatch(readFileSync(join(fresh, 'memory', path), 'utf8'), /旧资料标识/)
  }
})

test('两进程同版本写共享文件，只允许其一提交，另一方需重读合并', async t => {
  const { p, c, cli, get, write } = setup(t)
  const doc = get(p, 'knowledge')
  const attempt = (sid: string, word: string) => new Promise<{ code: number | null, err: string }>((resolve, reject) => {
    const proc = spawn(process.execPath, [cli, 'as', sid, 'memory', 'write', 'knowledge', doc.revision], { env: {}, timeout: 15000 })
    let err = ''
    proc.stderr.on('data', chunk => { err += chunk })
    proc.on('error', reject)
    proc.once('close', code => resolve({ code, err }))
    proc.stdin.end(doc.text + '\n' + word)
  })
  const results = await Promise.all([attempt(p, '第一条记录'), attempt(c, '第二条记录')])
  assert.equal(results.filter(r => r.code === 0).length, 1)
  assert.match(results.find(r => r.code !== 0)!.err, /版本冲突/)
  const updated = get(c, 'knowledge')
  const missing = results[0].code === 0 ? '第二条记录' : '第一条记录'
  assert.ok(!updated.text.includes(missing))
  assert.equal(write(c, 'knowledge', updated.revision, updated.text + '\n' + missing).status, 0)
  assert.match(get(p, 'knowledge').text, /第一条记录/)
  assert.match(get(p, 'knowledge').text, /第二条记录/)
})

test('保留历史、拒绝缺失必填字段与非法制度变化，仅把现行制度加入接手说明', t => {
  const { p, c, get, write, run } = setup(t)
  const common = get(p, 'consensus')
  assert.match(write(p, 'consensus', common.revision, common.text.replace(/^\*\*状态.*$/m, '')).stderr, /状态/)
  assert.equal(get(c, 'consensus').revision, common.revision)
  const log = get(c, 'history')
  const insert = (body: string, extra: string) => body.replace('## 交接历史', extra + '\n\n## 交接历史')
  assert.match(write(c, 'history', log.revision, insert(log.text, 'R1｜采纳｜未知｜越级')).stderr, /不能从初始/)
  const rules = 'R1｜提议｜原始依据｜暂定做法\nR1｜试行｜样本｜限一轮\nR1｜采纳｜证据｜生效标记'
  assert.equal(write(c, 'history', log.revision, insert(log.text, rules) + '\n一次交接').status, 0)
  assert.match(run('brief', 'partner'), /生效标记/)
  assert.doesNotMatch(run('brief', 'partner'), /暂定做法|一次交接/)
  const now = get(p, 'history')
  assert.match(write(p, 'history', now.revision, log.text).stderr, /只能/)
  assert.equal(write(p, 'history', now.revision, insert(now.text, 'R1｜废止｜不再适用｜停止沿用')).status, 0)
  assert.doesNotMatch(run('brief', 'partner'), /生效标记/)
  run('pause')
  assert.match(write(p, 'consensus', common.revision, common.text).stderr, /暂停/)
})

test('不会通过链接把另一成员的笔记读入当前会话', { skip: process.platform === 'win32' }, t => {
  const { root, call, p } = setup(t)
  const file = join(root, 'memory/members/M01/memory.md')
  rmSync(file)
  symlinkSync('../M02/memory.md', file)
  assert.match(call(['as', p, 'brief']).stderr, /链接/)
})
