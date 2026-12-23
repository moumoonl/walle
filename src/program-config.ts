import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { containsCredential } from './communication.ts'

export type Program = {
  name: string, command: string, args: string[], dailyLimit: number|null, timeoutMs: number, env: string[], files?: true
}
export type Registration = { id: string, config: Program, guide: string, fingerprint: string, binding: string }
export const validId = (id:string) => typeof id==='string' && /^[a-z][a-z0-9._-]{0,63}$/.test(id) && !Object.hasOwn(Object.prototype,id) && id!=='llm'
export const validKey = (key:string) => typeof key==='string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !Object.hasOwn(Object.prototype,key) &&
  !/^(?:WALLE_|HOME$|USERPROFILE$|TMPDIR$|TMP$|TEMP$|PWD$)/i.test(key)
const text = (s: unknown): s is string => typeof s === 'string' && !s.includes('\0')
const digest = (data:unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

// 配置由部署者维护。注册与绑定凭据采用相同的目录、文件和参数校验。
function readLocal(path:string) {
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
  const { name, command, args = [], dailyLimit = null, timeoutMs = 120_000, env = [], files = false } = obj
  if (Object.keys(obj).some(k => !['name', 'command', 'args', 'dailyLimit', 'timeoutMs', 'env', 'files'].includes(k)) || typeof files !== 'boolean' ||
    !text(name) || !name.trim() || !text(command) || !isAbsolute(command) ||
    !Array.isArray(args) || !args.every(text) || dailyLimit !== null && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647 ||
    !Array.isArray(env) || env.some(key => !text(key) || !validKey(key)) || new Set(env).size !== env.length) throw Error()
  return { name, command, args, dailyLimit, timeoutMs, env, ...(files ? {files:true as const} : {}) }
}

export function registration(root:string,id:string):Registration {
  if (!validId(id) || containsCredential(id)) throw Error('外部资源目录名无效。')
  const base=join(root,'resources'), dir=join(base,id)
  try {
    if (!lstatSync(base).isDirectory() || !lstatSync(dir).isDirectory()) throw Error()
    const config=parse(readLocal(join(dir,'resource.json')))
    const guide=readLocal(join(dir,'RESOURCE.md')).trim()
    if (!text(guide) || !guide || guide.length>8192 || [config.name,guide,...config.env].some(containsCredential)) throw Error()
    // 更换命令、参数、文件权限或环境声明时，须显式重新绑定。单纯改额度或说明无需重新输入凭据。
    const binding=digest([id,config.command,config.args,config.env,...(config.files?['files']:[])])
    return {id,config,guide,binding,fingerprint:digest([id,config,guide])}
  } catch {
    throw Error('请检查 resources/' + id + ' 中的 resource.json 和 RESOURCE.md。')
  }
}

export function registrations(root:string,onError?:(id:string)=>void) {
  const base=join(root,'resources')
  const info=lstatSync(base,{throwIfNoEntry:false})
  if (!info) return []
  if (!info.isDirectory()) throw Error('resources 必须是本地目录，不能使用链接。')
  const result:Registration[]=[]
  for (const entry of readdirSync(base,{withFileTypes:true})) {
    const id=entry.name
    try {
      if (entry.isSymbolicLink()) throw Error('资源目录不能使用链接。')
      if (!entry.isDirectory() || !lstatSync(join(base,id,'resource.json'),{throwIfNoEntry:false})) continue
      result.push(registration(root,id))
    } catch (error) {
      if (!onError) throw error
      onError(validId(id) && !containsCredential(id) ? id : 'invalid')
    }
  }
  return result
}
