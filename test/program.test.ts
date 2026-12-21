import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { loadPrograms, ProgramError } from '../adapters/program.ts'

const task = { capability: 'run', text: '测量 $HOME * "双引号"\n第二行' }
const guide = '通过标准输入接收一段文字。'
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'walle-program-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.deepEqual(loadPrograms(root), [])
  const dir = join(root, 'resources', 'reader')
  mkdirSync(dir, { recursive: true })
  const config = join(dir, 'resource.json')
  const doc = join(dir, 'RESOURCE.md')
  writeFileSync(doc, guide)
  const set = (extra = {}) => writeFileSync(config, JSON.stringify({
    name: '离线文字工具', command: process.execPath, dailyLimit: 2, ...extra,
  }))
  set()
  return { root, dir, config, doc, set }
}

test('外部程序只接收任务文本、固定参数和显式声明的环境，执行完清除临时目录', async t => {
  const { root, set } = fixture(t)
  const code = `
    const fs = require('node:fs')
    const text = fs.readFileSync(0, 'utf8')
    fs.writeFileSync('temporary.txt', text)
    console.error('不应出现在回执中')
    console.log(JSON.stringify({ text, args: process.argv.slice(1), home: process.env.HOME,
      cwd: process.cwd(), unwanted: process.env.WALLE_CHAT_KEY, chosen: process.env.LOCALE }))
  `
  set({ args: ['-e', code, '--', '固定的参数'], env: ['LOCALE'] })
  assert.equal(loadPrograms(root)[0].adapter.status(), 'unconfigured')
  const [{ adapter, dailyLimit }] = loadPrograms(root, { LOCALE: '中文', WALLE_CHAT_KEY: '不可输出' })
  assert.equal(adapter.status(), 'ready')
  assert.deepEqual(adapter.descriptor, { id: 'reader', name: '离线文字工具', kind: 'tool', capabilities: ['run'] })
  assert.equal(adapter.external, true)
  assert.equal(adapter.guide, guide)
  assert.equal(adapter.estimate(task), 1)
  assert.equal(dailyLimit, 2)
  const { value } = await adapter.execute(task)
  const result = JSON.parse(value)
  assert.equal(result.text, task.text)
  assert.equal(result.chosen, '中文')
  assert.deepEqual(result.args, ['固定的参数'])
  assert.doesNotMatch(value, /不可输出|不应出现在回执中/)
  assert.notEqual(result.cwd, root)
  assert.ok(!existsSync(result.home) && !existsSync(result.cwd))
  await assert.rejects(adapter.execute({ ...task, capability: 'other' }), { code: 'failed' })
})

test('配置文件固定资源指令，拒绝拼错的字段、相对路径和无效配额', async t => {
  const { root, set, doc } = fixture(t)
  for (const invalid of [
    { command: 'node' }, { args: [1] }, { shell: true }, { dailyLimit: -1 },
    { dailyLimit: 0.5 }, { timeoutMs: 0 }, { timeoutMs: 2147483648 },
    { env: ['WALLE_CHAT_KEY'] }, { env: ['HOME'] }, { name: '' },
  ]) {
    set(invalid)
    assert.throws(() => loadPrograms(root), /resource.json/)
  }
  set({ command: join(root, 'missing') })
  const [{ adapter }] = loadPrograms(root)
  assert.equal(adapter.status(), 'unconfigured')
  await assert.rejects(adapter.execute(task), { code: 'failed' })
  writeFileSync(doc, '')
  assert.throws(() => loadPrograms(root), /RESOURCE.md/)
})

test('拒绝通过链接加载资源配置与说明', { skip: process.platform === 'win32' }, t => {
  const { root, dir, doc } = fixture(t)
  const other = join(root, 'notes')
  writeFileSync(other, '个人资料')
  rmSync(doc)
  symlinkSync(other, doc)
  assert.throws(() => loadPrograms(root), /RESOURCE.md/)
  rmSync(dir, { recursive: true })
  symlinkSync(root, dir)
  assert.throws(() => loadPrograms(root), /链接/)
})

test('失败回执不返回进程输出，超限不截断成成功，超时与取消各自标明', async t => {
  const { root, set } = fixture(t)
  const run = (code: string, timeoutMs = 3000, signal?: AbortSignal) => {
    set({ args: ['-e', code], timeoutMs })
    return loadPrograms(root)[0].adapter.execute(task, signal)
  }
  const failed = run("console.error('错误私文');console.log('无效答复');process.exitCode=1")
  await assert.rejects(failed, (err: unknown) => err instanceof ProgramError && err.code === 'failed' &&
    !/错误私文|无效答复/.test(String(err)))
  for (const length of [8193, 100000]) {
    await assert.rejects(run("process.stdout.write('x'.repeat(" + length + "))"), { code: 'output_too_large' })
  }
  const hang = 'setInterval(() => {}, 1000)'
  await assert.rejects(run(hang, 10), { code: 'timeout' })
  const abort = new AbortController()
  const pending = run(hang, 3000, abort.signal)
  abort.abort()
  await assert.rejects(pending, { code: 'cancelled' })
  await assert.rejects(run(hang, 3000, abort.signal), { code: 'cancelled' })
})
