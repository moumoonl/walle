import { programAction, type Board } from './board.ts'
import { programAllowed } from './capabilities.ts'
import { has, requirePower } from './contracts.ts'
import { pulse, type Automation, type EventJob } from './events.ts'
import { catalog } from './resources/gateway.ts'
import type { Registry } from './resources/registry.ts'
import { transact } from './store.ts'
import { notify } from './wake.ts'

export type ProgramRequest = { name: string, op: 'read' | 'run' | 'test' | 'install' | 'remove',
  version?: number, source?: string, event?: string, description?: string, text?: string }
export class ProgramError extends Error {}
type Engine = Awaited<ReturnType<typeof import('quickjs-emscripten').getQuickJS>>
export async function engine() {
  return (await import('quickjs-emscripten')).getQuickJS()
}

// 每次执行新建 JS 上下文。只传 JSON，不注入文件、网络、密钥、宿主函数或会话。
function evaluate(vm: Engine, source: string, event: object, context: object) {
  const js = vm.newContext()
  const deadline = performance.now() + 80
  try {
    js.runtime.setMemoryLimit(8 * 1024 * 1024)
    js.runtime.setMaxStackSize(256 * 1024)
    js.runtime.setInterruptHandler(() => performance.now() > deadline)
    const code = 'const handler = (' + source + '\n); JSON.stringify(handler(' +
      JSON.stringify(event) + ',' + JSON.stringify(context) + '))'
    const result = js.evalCode(code)
    if (result.error) {
      const message = result.error.consume(error => js.dump(error))
      throw new ProgramError(String(message?.message ?? '执行失败').slice(0, 180))
    }
    const json = result.value.consume(h => js.typeof(h) === 'string' ? js.getString(h) : '')
    if (!json || json.length > 16384) throw new ProgramError('应返回可序列化对象，最多 16384 字符。')
    const out = JSON.parse(json)
    if (!out || typeof out !== 'object' || Array.isArray(out) ||
        Object.keys(out).some(k => !['actions','output'].includes(k))) throw new ProgramError('返回 {actions?,output?}。')
    const rows = out.actions ?? []
    if (!Array.isArray(rows) || rows.length > 16 || rows.some(r => !Array.isArray(r) || !r.length ||
        r.length > 8 || r.some(x => !Number.isSafeInteger(x) &&
          (typeof x !== 'string' || !x.trim() || x.includes('\0') || x.length > 8192)))) {
      throw new ProgramError('actions 需要最多 16 行动作数组。')
    }
    return { actions: rows.map((r: unknown[]) => r.map(String)) as string[][], output: out.output }
  } catch (error) {
    throw error instanceof ProgramError ? error : new ProgramError('代码执行失败或超过运行限制。')
  } finally { js.dispose() }
}

function inputs(b: Board, role: string, reg: Registry, now: number, limit?: number) {
  const r = catalog(reg,b,now,role,limit)
  return { now, role, direction:b.direction, roles:Object.keys(b.seats),
    model:r.model, disk:r.disk, grants:r.grants, tools:r.tools.map(({id, remaining}) => ({id, remaining})),
    cards:b.cards.slice(-40).map(({id,role,stage,rev,title}) => ({id,role,stage,rev,title:title.slice(0,100)})) }
}

function record(b: Board, p: Automation, at: string, event: string, status: string, detail?: string) {
  ;(b.programLog ??= []).push({name:p.name,version:p.version,at,event,status,detail})
}

// 运行失败不撤销此前已经完成的外部工作。恢复最近真正运行过的版本，不自动重放失败事件。
function recover(b: Board, p: Automation, now: number, event: string, detail: string) {
  record(b,p,new Date(now).toISOString(),event,'fault',detail)
  p.failed = p.current
  p.current = p.previous
  delete p.previous
  p.verified = !!p.current
  p.version++
  p.fault = detail
  const status = p.current ? '已回退' : '已停用'
  notify(b,'commander','repair:' + p.name, p.name + ' ' + status + '，请用 program read 核对失败版本和事件后决定修复。',now,'commander')
  return { fault:detail, version:p.version, status }
}

export function program(b: Board, role: string, req: ProgramRequest, now: number, reg: Registry, vm: Engine, limit?: number) {
  const { name, op, source, description, event } = req
  const p = b.programs?.find(x => x.name === name) ?? { name, version:0 } as Automation
  if (op === 'read') return p
  const sample = { topic:event ?? 'tool', from:role, at:new Date(now).toISOString(), data:{ text:req.text ?? '' } }
  if (op === 'run') {
    if (!programAllowed(b,name,p.version)) throw new ProgramError('该能力已停用或版本已变，请核对能力目录。')
    if (p.current?.event !== 'tool') throw new ProgramError('该程序未提供 tool 入口。')
    try {
      const result = evaluate(vm,p.current.source,sample,inputs(b,role,reg,now,limit))
      if (result.actions.length) throw new ProgramError('纯工具只返回 output。')
      p.verified = true
      record(b,p,sample.at,'tool','ok',role)
      return result
    } catch (e) { return recover(b,p,now,'tool',(e as Error).message) }
  }
  if (!has(b,role,'evolve')) throw new ProgramError('缺少 evolve 职权。')
  if (op === 'test') {
    if (!source) throw new ProgramError('缺少源码。')
    const data = req.text ? (() => { try { return JSON.parse(req.text) } catch { return {text:req.text} } })() : {}
    return evaluate(vm,source,{...sample,data},inputs(b,role,reg,now,limit))
  }
  if (req.version !== p.version) throw new ProgramError('版本已变，请先读 program。')
  if (op === 'install') {
    if (!source || !description || !event || !/^(tool|tick|receipt|submit|approve|hold|release|reopen|note|user\.[a-z][a-z0-9_.-]{0,58})$/.test(event)) {
      throw new ProgramError('需要 description、source 和有效 event。')
    }
    evaluate(vm,'() => { const f = (' + source + '\n); if(typeof f!=="function")throw Error("需要函数");return {} }',{}, {})
    if (p.verified) p.previous = p.current
    p.current = { source, description, event, role, member:b.seats[role].member }
    if (!p.version) (b.programs ??= []).push(p)
  } else {
    if (!p.version) throw new ProgramError('程序不存在。')
    delete p.current
    delete p.previous
  }
  delete p.fault
  delete p.failed
  p.verified = false
  p.version++
  record(b,p,sample.at,event ?? '-',op,role)
  return { name, version:p.version, event:p.current?.event }
}

function applyEvent(b: Board, job: EventJob, now: number, reg: Registry, vm: Engine, limit: number) {
  const p = b.programs!.find(x => x.name === job.name)!
  if (!p.current || p.version !== job.version) {
    record(b,p,job.at,job.topic,'obsolete',String(job.id))
    return
  }
  const { role, member, source } = p.current
  requirePower(b,role,'evolve')
  if (b.seats[role].member !== member || b.seats[role].suspended) throw Error('部署者已变更或暂停。')
  const { actions } = evaluate(vm,source,job,inputs(b,role,reg,now,limit))
  for (const row of actions) programAction(b,role,row,now,reg)
  p.verified = true
  if (actions.length || job.topic !== 'tick') {
    record(b,p,job.at,job.topic,'ok','#' + job.id + ' ' + actions.map(r=>r[0]).join(','))
  }
}

// 外层看门狗拥有事件队列。每条事件独立事务，失败时整批内部动作回滚，备用路径不运行用户代码。
export async function runPrograms(root:string, page:string, reg:Registry, now:()=>number, limit:number) {
  const edit = <T>(fn:(b:Board)=>T) => transact(root,page,fn)
  const jobs = edit(b => {
    if (b.paused || !b.programs?.length) return []
    pulse(b,now())
    return b.events?.slice(0,16) ?? []
  })
  if (!jobs.length) return
  const vm = await engine().catch(()=>undefined)
  for (const job of jobs) {
    try {
      edit(b => {
        if (b.paused || job.id !== b.events?.[0]?.id) return
        if (!vm) throw Error('代码运行环境不可用。')
        b.events.shift()
        applyEvent(b,job,now(),reg,vm,limit)
      })
    } catch (err) {
      edit(b => {
        if (b.paused || job.id !== b.events?.[0]?.id) return
        b.events.shift()
        const p = b.programs?.find(x=>x.name === job.name)
        if (p?.current && p.version === job.version) recover(b,p,now(),job.topic,'事件 #' + job.id + ' ' + String((err as Error).message).slice(0,200))
      })
    }
  }
}
