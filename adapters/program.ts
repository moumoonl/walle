import { spawn } from 'node:child_process'
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync,
  readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join } from 'node:path'
import type { ProgramAdapter } from '../src/resources/types.ts'

type Failure = 'timeout' | 'cancelled' | 'failed' | 'output_too_large'
export class ProgramError extends Error {
  readonly code: Failure
  constructor(code: Failure) {
    super(code)
    this.code = code
  }
}

type Program = {
  name: string, command: string, args: string[], dailyLimit: number, timeoutMs: number, env: string[]
}
const text = (s: unknown): s is string => typeof s === 'string' && !s.includes('\0')
const limit = 8192

// 配置只由部署者维护。资源说明是模型可读材料，不能改变启动参数。
function readLocal(path: string) {
  const info = lstatSync(path)
  if (!info.isFile() || info.nlink !== 1) throw Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const current = fstatSync(fd)
    if (current.dev !== info.dev || current.ino !== info.ino || current.size > 65_536) throw Error()
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function parse(raw: string): Program {
  const obj = JSON.parse(raw)
  const { name, command, args = [], dailyLimit, timeoutMs = 120_000, env = [] } = obj
  if (Object.keys(obj).some(k => !['name', 'command', 'args', 'dailyLimit', 'timeoutMs', 'env'].includes(k)) ||
    !text(name) || !name.trim() || !text(command) || !isAbsolute(command) ||
    !Array.isArray(args) || !args.every(text) || !Number.isSafeInteger(dailyLimit) || dailyLimit < 0 ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
    !Array.isArray(env) || env.some(key => !text(key) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
      /^(?:WALLE_|HOME$|USERPROFILE$|TMPDIR$|TMP$|TEMP$|PWD$)/i.test(key))) throw Error()
  return { name, command, args, dailyLimit, timeoutMs, env }
}

function run(config: Program, env: NodeJS.ProcessEnv, cwd: string, input: string, signal?: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32'
    const child = spawn(config.command, config.args, {
      cwd, env, shell: false, stdio: ['pipe', 'pipe', 'ignore'], detached: grouped, windowsHide: true,
    })
    let failure: Failure | undefined
    const chunks: Buffer[] = []
    let bytes = 0
    function stop(code: Failure) {
      if (failure) return
      failure = code
      // POSIX 使用独立进程组，取消时同时终止仍持有管道的子进程。
      if (grouped && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      } else child.kill('SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
    }
    const cancel = () => stop('cancelled')
    const fail = () => stop('failed')
    const timer = setTimeout(() => stop('timeout'), config.timeoutMs)
    signal?.addEventListener('abort', cancel, { once: true })
    child.once('error', fail)
    child.stdin.once('error', fail)
    child.stdout.once('error', fail)
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > limit * 4) stop('output_too_large')
      else chunks.push(chunk)
    })
    child.once('close', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (failure || code !== 0) return reject(new ProgramError(failure ?? 'failed'))
      try {
        const result = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
        if (!text(result) || !result.trim()) throw Error()
        if (result.length > limit) return reject(new ProgramError('output_too_large'))
        resolve(result)
      } catch {
        reject(new ProgramError('failed'))
      }
    })
    child.stdin.end(input, 'utf8')
  })
}

function adapterFor(id: string, config: Program, guide: string, env: NodeJS.ProcessEnv): ProgramAdapter {
  const inherited: NodeJS.ProcessEnv = { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) }
  for (const key of config.env) inherited[key] = env[key]
  function ready() {
    if (config.env.some(key => !inherited[key])) return false
    try {
      accessSync(config.command, constants.X_OK)
      return statSync(config.command).isFile()
    } catch { return false }
  }
  return {
    external: true, guide,
    descriptor: { id, name: config.name, kind: 'tool', capabilities: ['run'] },
    estimate: () => 1,
    status: () => ready() ? 'ready' : 'unconfigured',
    async execute(input, signal) {
      if (signal?.aborted) throw new ProgramError('cancelled')
      if (!ready() || input.capability !== 'run' || !text(input.text) ||
        !input.text.trim() || input.text.length > limit) throw new ProgramError('failed')
      let dir: string | undefined
      try {
        dir = mkdtempSync(join(tmpdir(), 'walle-program-'))
        const childEnv = { ...inherited, HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir }
        const value = await run(config, childEnv, dir, input.text, signal)
        return { value }
      } catch (error) {
        throw error instanceof ProgramError ? error : new ProgramError('failed')
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

export function loadPrograms(root: string, env: NodeJS.ProcessEnv = {}): { adapter: ProgramAdapter, dailyLimit: number }[] {
  const base = join(root, 'resources')
  const info = lstatSync(base, { throwIfNoEntry: false })
  if (!info) return []
  if (!info.isDirectory()) throw Error('resources 必须是本地目录，不能使用链接。')
  const programs = []
  for (const item of readdirSync(base, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw Error('资源目录不能使用链接。')
    if (!item.isDirectory()) continue
    const id = item.name
    const path = join(base, id, 'resource.json')
    if (!lstatSync(path, { throwIfNoEntry: false })) continue
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(id) || Object.hasOwn(Object.prototype, id) || id === 'llm') {
      throw Error('外部资源目录名无效。')
    }
    try {
      const config = parse(readLocal(path))
      const guide = readLocal(join(base, id, 'RESOURCE.md')).trim()
      if (!text(guide) || !guide || guide.length > limit) throw Error()
      programs.push({ adapter: adapterFor(id, config, guide, env), dailyLimit: config.dailyLimit })
    } catch {
      throw Error('请检查 resources/' + id + ' 中的 resource.json 和 RESOURCE.md。')
    }
  }
  return programs
}
