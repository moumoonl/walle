import { spawn } from 'node:child_process'
import { accessSync, constants, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { ExchangeError } from '../src/file-exchange.ts'
import { resolveCredential } from '../src/credentials.ts'
import { registrations, type Registration, type Program } from '../src/program-config.ts'
import type { ProgramAdapter } from '../src/resources/types.ts'

type Failure = 'timeout' | 'cancelled' | 'failed' | 'output_too_large'
export class ProgramError extends Error {
  readonly code: Failure
  constructor(code: Failure) {
    super(code)
    this.code = code
  }
}

const text = (s: unknown): s is string => typeof s === 'string' && !s.includes('\0')
const limit = 8192

function run(config: Program, env: NodeJS.ProcessEnv, cwd: string, input: string, signal?: AbortSignal, fileOutput=false) {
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
        if (!text(result) || (!result.trim() && !fileOutput)) throw Error()
        if (result.length > limit) return reject(new ProgramError('output_too_large'))
        resolve(result.trim() ? result : '文件交付')
      } catch {
        reject(new ProgramError('failed'))
      }
    })
    child.stdin.end(input, 'utf8')
  })
}

function adapterFor(root:string,reg:Registration,env:NodeJS.ProcessEnv):ProgramAdapter {
  const {id,config,guide,fingerprint}=reg
  // 只在提交程序前读取声明过的变量。轮换和撤销从下一次调用生效。
  const credentials=()=>config.env.map(key=>({key,...resolveCredential(root,reg,key,env)}))
  function ready(keys:ReturnType<typeof credentials>) {
    if (process.permission && !process.permission.has('child')) return false
    if (keys.some(entry=>!entry.value)) return false
    try {
      accessSync(config.command,constants.X_OK)
      return statSync(config.command).isFile()
    } catch { return false }
  }
  return {
    external:true, guide, fingerprint, files:config.files,
    credentialStatus:()=>credentials().map(({key,status})=>({key,status})),
    descriptor:{id,name:config.name,kind:'tool',capabilities:['run']},
    estimate:()=>1,
    status:()=>ready(credentials())?'ready':'unconfigured',
    async execute(input,signal,exchange) {
      if (input.files && (!config.files || input.files!==exchange?.plan)) throw new ProgramError('failed')
      if (signal?.aborted) throw new ProgramError('cancelled')
      const keys=credentials()
      if (!ready(keys) || input.capability!=='run' || !text(input.text) ||
        !input.text.trim() || input.text.length>limit) throw new ProgramError('failed')
      let dir:string|undefined
      try {
        dir=exchange?.dir ?? mkdtempSync(join(tmpdir(),'walle-program-'))
        const childEnv:NodeJS.ProcessEnv={PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(delimiter),
          HOME:dir, USERPROFILE:dir, TMPDIR:dir, TEMP:dir, TMP:dir}
        for (const {key,value} of keys) childEnv[key]=value
        if (exchange) childEnv.WALLE_FILES=JSON.stringify(exchange.manifest)
        const result=await run(config,childEnv,dir,input.text,signal,!!input.files?.outputs.length)
        const forbidden:string[]=[]
        // 阻断意外原文回显。非敏感的旧版语言与时区设置允许随结果出现。
        for (const {key,value,status} of keys) {
          if (status==='environment' && /^(?:LOCALE|LANG|LANGUAGE|LC_\w+|TZ)$/i.test(key)) continue
          if (value) forbidden.push(value,JSON.stringify(value).slice(1,-1))
        }
        if (forbidden.some(secret=>result.includes(secret))) throw new ProgramError('failed')
        if (exchange) await exchange.collect([...new Set(forbidden)],signal)
        return {value:result}
      } catch (error) {
        if (signal?.aborted) throw new ProgramError('cancelled')
        throw error instanceof ProgramError || error instanceof ExchangeError ? error : new ProgramError('failed')
      } finally {
        if (dir && !exchange) rmSync(dir,{recursive:true,force:true})
      }
    },
  }
}

export function loadPrograms(root:string,env:NodeJS.ProcessEnv={},onError?:(id:string)=>void) {
  return registrations(root,onError).map(reg=>({adapter:adapterFor(root,reg,env),dailyLimit:reg.config.dailyLimit}))
}
