import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 只接收非空的委托说明。检查内容、模板来源和执行参数全部由注册时指定。
const [source, kind] = process.argv.slice(2)
const scratch = mkdtempSync(join(tmpdir(), 'walle-check-'))
const team = join(scratch, 'trial')
const started = Date.now()

function node(cwd: string, args: string[]) {
  const { status, stdout, error } = spawnSync(process.execPath, args, {
    cwd, encoding: 'utf8', timeout: 95_000, shell: false, stdio: ['ignore', 'pipe', 'ignore'],
    env: { HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TMP: scratch, TEMP: scratch, PATH: process.env.PATH },
  })
  if (error || status === null) throw Error()
  return { ok: status === 0, text: stdout }
}

function regression() {
  const tests = readdirSync(join(team, 'test')).filter(f => f.endsWith('.test.ts')).sort()
  const run = node(team, ['--test', '--test-reporter=tap', 'walle.test.ts', ...tests.map(f => join('test', f))])
  const count = (key: string) => {
    const match = run.text.match(new RegExp('^# ' + key + ' (\\d+)$', 'm'))
    if (!match) throw Error()
    return Number(match[1])
  }
  const total = count('tests'), pass = count('pass'), fail = count('fail')
  const skipped = count('skipped'), cancelled = count('cancelled'), todo = count('todo')
  // 保留 TAP 序号和时长，测试名称、错误堆栈、任意子进程输出均不传出。
  const results = [...run.text.matchAll(/^(not ok|ok) (\d+) - .*\n  ---\n  duration_ms: ([\d.]+)/gm)]
    .map(([, status, id, ms]) => ({ id: Number(id), ms: Math.round(Number(ms)), passed: status === 'ok' }))
  const failedIds = results.filter(r => !r.passed).slice(0, 12).map(r => r.id)
  const slowest = results.sort((a, b) => b.ms - a.ms).slice(0, 3)
  const ok = run.ok && total > 0 && pass === total && !fail && !skipped && !cancelled && !todo
  return { status: ok ? 'passed' : 'failed', testFiles: tests.length + 1, total, pass, fail, skipped, cancelled, todo,
    failedIds, slowest, scope: '离线完整测试，编号对应本次 TAP 序号' }
}

function rehearsal(clean: boolean) {
  const manifest = JSON.parse(readFileSync(join(team, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(join(team, 'package-lock.json'), 'utf8'))
  const deps = Object.entries(manifest.dependencies)
  const lockConsistent = deps.length > 0 && deps.every(([id, version]) =>
    lock.packages[''].dependencies[id] === version && lock.packages['node_modules/' + id]?.version === version)
  const required = ['walle.ts', 'watchdog.ts', 'demo-parallel.ts', 'src/pi.ts', 'src/scheduler.ts', 'README.md',
    'roles/commander.md', 'roles/partner.md', 'roles/member.md', 'memory/README.md', 'test/parallel-cli.test.ts']
  const requiredPresent = required.filter(f => existsSync(join(team, f))).length
  const initialMemory = node(team, ['walle.ts', 'check', 'local']).ok
  const demo = node(team, ['demo-parallel.ts'])
  const roles = new Set([...demo.text.matchAll(/^worker-(\d+) · /gm)].map(match => match[1]))
  const midReply = demo.text.includes('都在等待工具回执')
  const idle = demo.text.includes('再次巡检请求 0 次，待处理提醒 0 条')
  const total = Number(demo.text.match(/两项均已验收，合计 (\d+) 字/)?.[1] ?? 0)
  const ok = clean && lockConsistent && requiredPresent === required.length && initialMemory &&
    demo.ok && roles.size === 2 && midReply && idle && total === 6
  return { status: ok ? 'passed' : 'failed', clean, requiredFiles: required.length, requiredPresent,
    pinnedDependencies: deps.length, lockConsistent, initialMemory, demoSuccess: demo.ok, workers: roles.size,
    midReply, acceptedCharacters: total, idle, scope: '全新模板，复用已安装依赖，脚本模型与离线工具' }
}

function run() {
  if (!readFileSync(0, 'utf8').trim() || !['regression', 'rehearsal'].includes(kind)) throw Error()
  if (!node(scratch, [join(import.meta.dirname,'../..','walle.ts'), 'new', team, '--development','--no-setup']).ok) throw Error()
  const clean = ['.notion-page', '.walle', '.env', 'node_modules'].every(f => !existsSync(join(team, f))) &&
    !readdirSync(join(team, 'workspace')).length &&
    readdirSync(join(team, 'resources')).join() === 'README.md' &&
    readdirSync(join(team, 'memory', 'members')).sort().join() === 'M01,M02'
  symlinkSync(realpathSync(join(source, 'node_modules')), join(team, 'node_modules'), 'junction')
  return kind === 'regression' ? regression() : rehearsal(clean)
}

try {
  process.stdout.write(JSON.stringify({ ...run(), elapsedMs: Date.now() - started }))
} catch {
  // 异常意味着没有取得可核验的检查结果，向资源层返回执行失败。
  process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
