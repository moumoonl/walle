// 恢复入口只使用 Node 内置模块。切换代码从不复制、覆盖或还原生产看板和记忆。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { editable, openVault } from './survival/vault.mjs'
import { bridge, launch, probe } from './survival/runtime.mjs'

const root=import.meta.dirname
const args=process.argv.slice(2).filter(x=>x!=='--json')
const json=process.argv.includes('--json')
if (json) process.env.WALLE_GUARD_JSON='1'
const edit=process.env.WALLE_SELF_EDIT==='1' && args.includes('--work')
const once=args.includes('--once')
const stop=new AbortController()
for (const sig of ['SIGINT','SIGTERM']) process.on(sig,()=>stop.abort())

function checkpoint(v) {
  const snap=v.snapshot(root)
  try {
    probe(root,snap.dir)
    const s=v.state
    if (s.current && s.checkpointHash===snap.hash) {
      try { probe(root,v.path(s.current)); return } catch {}
    }
    s.factory??=snap.id
    s.current=snap.id
    s.checkpointHash=snap.hash
    if (!s.active) {
      s.stable=snap.id
      delete s.previous
    }
    v.event('checkpoint',snap.id)
    v.save()
  } finally { v.collect() }
}

function patch(dir,name,value) {
  if (!editable(name) || typeof value!=='string' || !value.trim() || value.length>128_000) throw Error('无效源码。')
  writeFileSync(join(dir,name),value)
  if (name.endsWith('.ts')) execFileSync(process.execPath,['--check','--input-type=module'],{
    input:stripTypeScriptTypes(value),env:{},stdio:'pipe',timeout:10_000,killSignal:'SIGKILL'
  })
}

// 先记录候选，再提交看板。断电后只接纳已有提交回执的版本。
function finish(v,committed) {
  const s=v.state
  const id=s.pending.build
  if (committed) s.active=id
  delete s.pending
  v.event(committed?'candidate':'cancelled',id)
  v.save()
  v.collect()
}

function deploy(v,call,base) {
  const draft=call('draft',{base})
  if (!draft) return
  const {id,dir}=v.snapshot(base)
  let failedAt
  try {
    for (const [name,value] of Object.entries(draft.files)) {
      failedAt='检查 '+name
      patch(dir,name,value)
    }
    failedAt='候选调度验证'
    probe(root,dir)
    failedAt=undefined
  } catch {
    console.error('候选代码检查失败，保留草稿和当前版本。')
  }
  if (!failedAt) {
    v.state.pending={build:id}
    v.save()
  }
  const committed=call('commit',{base,build:id,hash:draft.hash,version:draft.version,failedAt})
  if (!failedAt) finish(v,committed)
  else {
    v.event('rejected',id)
    v.save()
    v.collect()
  }
}

// 只有所有可用版本都无法运行时才请求一次修复。仅提供故障行附近的源码。
function tryRepair(v,call,incident) {
  if (!edit || process.env.WALLE_REPAIR!=='1' || stop.signal.aborted) return
  const {base,fault}=incident
  const name=editable(fault.path) && fault.path.endsWith('.ts') ? fault.path : 'watchdog.ts'
  if (!existsSync(join(root,'.walle','board.sqlite'))) return
  const src=readFileSync(join(base,name),'utf8')
  const line=Number.isSafeInteger(fault.line)?fault.line:1
  const fingerprint=createHash('sha256').update(name).update(src).update(String(line)).digest('hex')
  const s=v.state
  if (s.repairs?.includes(fingerprint)) return
  const readiness=call('repair-ready',{})
  if (readiness!=='ready') return readiness==='blocked' ? 'blocked' : undefined
  const {id,dir}=v.snapshot(base)
  const excerpt=src.split('\n').slice(Math.max(0,line-25),line+24).join('\n').slice(0,6000)
    .replace(/(sk-[\w-]{8,}|Bearer\s+\S+|^.*(?:password|api[_-]?key|secret|private[_-]?key)\s*[:=].*$)/gim,'[已隐藏]')
  const key=process.env.WALLE_CHAT_KEY
  s.repairs=[...(s.repairs??[]).slice(-15),fingerprint]
  v.event('repair_attempt',id)
  v.save()
  try {
    const answer=call('repair',{kind:fault.kind,path:name,line,excerpt:key?excerpt.replaceAll(key,'[已隐藏]'):excerpt})
    if (answer.status==='blocked') {
      s.repairs.pop()
      return 'blocked'
    }
    const {before,after}=answer
    if (answer.status!=='patch' || !before || !src.includes(before) || src.indexOf(before)!==src.lastIndexOf(before)) throw Error()
    patch(dir,name,src.replace(before,()=>after))
    probe(root,dir)
    if (!call('permission',{}) || stop.signal.aborted) throw Error()
    s.active=id
    v.event('repair_candidate',id,{file:name})
    return id
  } catch {
    v.event('repair_rejected',id)
  } finally { v.save(); v.collect() }
}

// 不依赖工作版本的定时器或服务管理器重启。待机期间只检查资源与授权，不重复运行坏版本。
async function awaitRepair(v,call,incident) {
  let waiting=false
  while (!stop.signal.aborted) {
    const result=tryRepair(v,call,incident)
    if (result!=='blocked') return result
    if (!waiting) {
      v.event('repair_blocked',v.state.failed??'root')
      v.save()
      console.error('维修资源不足，已保留恢复机会。'+(once?'':'每分钟复查一次。'))
      waiting=true
    }
    if (once) return
    try { await sleep(60_000,undefined,{signal:stop.signal}) }
    catch (error) { if (!stop.signal.aborted) throw error }
  }
}

async function supervise(v) {
  const s=v.state
  if (!s.current) checkpoint(v)
  const call=(op,data)=>bridge(root,v.path(s.current),op,data)
  if (s.pending) {
    try { finish(v,call('committed',s.pending)) }
    catch { console.error('暂时无法核实上次发布，保留候选，继续原版本。') }
  }
  v.save()
  v.collect()
  if (edit) console.error('已启用自主修改宿主代码，请在部署环境限制凭据、费用和数据访问。')
  let id=edit ? s.active : undefined
  const tried=new Set()
  let incident,repairId
  while (!stop.signal.aborted) {
    const base=id?v.path(id):root
    const result=await launch(root,base,args,edit,(cycles,retain)=>{
      v.sampleSpace()
      if (edit && Number.isSafeInteger(retain) && retain>=0 && retain!==s.retain) {
        s.retain=retain
        s.extra=s.extra.slice(0,retain)
        v.save()
        v.collect()
      }
      if (!once && cycles===2) {
        if (edit) v.promote(id)
        tried.clear()
        incident=repairId=undefined
      }
    },stop.signal)
    if (result.stopped) return 0
    if (result.done || result.deploy) {
      if (edit && once && !result.status) v.promote(id)
      if (result.done) return result.status
      if (s.pending) throw Error('上次发布未核实，请检查工作看板。')
      deploy(v,call,base)
      if (once) return 0
      id=s.active
      tried.clear()
      incident=repairId=undefined
      continue
    }
    const {fault}=result
    tried.add(id)
    if (!incident) {
      incident={base,fault}
      if (id) s.failed=id
    }
    v.event('fault',id??'root',{kindOfFault:fault.kind,file:fault.path,line:fault.line,
      comparedWith: [s.stable,s.previous,s.current].find(other=>other && other!==id && v.valid(other))})
    // 先原子切换，后尝试更新看板。绝不以能否写入告警作为切换的前提。
    const next=(edit?[s.stable,s.previous,s.current,s.factory]:[s.current,s.factory])
      .find(x=>x && !tried.has(x) && v.valid(x))
    if (edit) {
      if (id && s.stable===id) {
        s.stable=s.previous
        delete s.previous
      }
      if (next) s.active=next
    }
    if (next) v.event('rollback',next)
    v.save()
    try { call('report',{id,base}) }
    catch { console.error('无法写入看板，故障已记录到独立恢复目录。') }
    if (next) {
      console.error('主程序异常，切换至恢复版本 '+next+'。')
      id=next
      continue
    }
    if (!repairId) {
      try { repairId=await awaitRepair(v,call,incident) }
      catch { console.error('无法安全启动维修工，保留故障记录。') }
      if (stop.signal.aborted) return 0
      if (repairId) {
        id=repairId
        console.error('维修工候选通过离线检查，开始试运行。')
        continue
      }
    }
    v.event('unavailable',id??'root')
    v.save()
    console.error('未能恢复调度，请检查服务日志、磁盘、依赖和看板。不会回写旧数据。')
    return 1
  }
  return 0
}

async function main() {
  const manual=args.length===1 && args[0]==='checkpoint'
  if (!manual && (args.some(x=>!['--once','--work','--model'].includes(x)) ||
    (args.includes('--work') && args.includes('--model')))) throw Error('用法为 node guard.mjs checkpoint 或 [--once] [--work | --model]')
  if ((args.includes('--work') || args.includes('--model')) && (!process.env.WALLE_CHAT_MODEL || !process.env.WALLE_CHAT_URL)) throw Error('请先配置模型。')
  const v=openVault(root)
  try {
    if (!manual) return await supervise(v)
    checkpoint(v)
    console.log(json?JSON.stringify({checkpoint:true}):(process.stdout.isTTY?'\n  WALLE  /  故障恢复\n\n  ✓  ':'')+'已保存已验证的恢复版本。')
    return 0
  } finally { v.close() }
}

main().then(code=>{process.exitCode=code}).catch(error=>{
  // 子进程异常可能带有源码、请求或上游原文，只向终端输出固定诊断。
  console.error(error?.cmd?'守护子进程执行失败，请核对安装文件、看板和依赖。':error.message)
  process.exitCode=1
})
