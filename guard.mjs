// 独立入口只依赖 Node。生产数据始终只有一份，故障切换不能回退账本或重复发送外部请求。
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { pathToFileURL } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'

const root = import.meta.dirname
const vault = join(root, '.walle', 'rescue')
const pointer = join(vault, 'current')
const args = process.argv.slice(2).filter(arg => arg !== '--json')
const json = process.argv.includes('--json')
if (json) process.env.WALLE_GUARD_JSON = '1'
const file = (base, name) => pathToFileURL(join(base,name)).href

const active = join(vault,'active')
const edit = process.env.WALLE_SELF_EDIT === '1' && args.includes('--work')
function snapshot(base) {
  mkdirSync(vault,{recursive:true,mode:0o700})
  const dir = mkdtempSync(join(vault,'build-'))
  const files = ['watchdog.ts','walle.ts','AGENTS.md','package.json']
  for (const folder of ['src','adapters','roles']) {
    for (const entry of readdirSync(join(base,folder),{recursive:true,withFileTypes:true})) {
      if (!entry.isFile() || !/\.(ts|md)$/.test(entry.name)) continue
      files.push(join(entry.parentPath,entry.name).slice(base.length+1))
    }
  }
  for (const name of files) {
    mkdirSync(dirname(join(dir,name)),{recursive:true})
    copyFileSync(join(base,name),join(dir,name))
  }
  return dir
}

function check(dir) {
  // 独立进程确认该副本能够装载。检查不运行模型，也不触碰真实看板。
  execFileSync(process.execPath,['--input-type=module','-e',
    "await import('./watchdog.ts'); await import('./src/native-work.ts'); await (await import('./src/programs.ts')).engine()"],
    {cwd:dir,env:{},timeout:15000})
}

function select(path,dir) {
  const tmp = dir + '.ready'
  writeFileSync(tmp,dir.slice(vault.length+1))
  renameSync(tmp,path)
}

function checkpoint() {
  const dir = snapshot(root)
  check(dir)
  select(pointer,dir)
}

function resolveBuild(path) {
  const name = readFileSync(path,'utf8')
  if (!/^build-[a-zA-Z0-9]+$/.test(name)) throw Error('恢复版本指针无效。')
  return join(vault,name)
}

// 源码包与共享看板分开。检查失败保留草稿，绝不拿故障代码作为恢复入口。
async function deploy(base,rescue) {
  const {transact} = await import(file(rescue,'src/store.ts'))
  const {boundPage} = await import(file(rescue,'walle.ts'))
  const {notify} = await import(file(rescue,'src/wake.ts'))
  const page = boundPage(root)
  const draft = transact(root,page,b=>b.paused ? undefined : b.draft)
  const {has} = await import(file(rescue,'src/contracts.ts'))
  const authorized = b => b.draft?.version===draft.version && b.draft?.ready && !b.paused &&
    !b.seats[draft.publisher]?.suspended && b.seats[draft.publisher]?.member===draft.member &&
    has(b,draft.publisher,'evolve') && draft.base===base
  if (!draft?.ready) return base
  if (!transact(root,page,authorized)) {
    transact(root,page,b=>{
      if (b.draft?.version!==draft.version) return
      b.draft.ready=false
      notify(b,'commander','repair:source','部署者或版本已经变化，请核对草稿。',Date.now(),'commander')
    })
    return base
  }
  const dir = snapshot(base)
  const files = Object.keys(draft.files)
  let ok=false
  let checkStep='检查文件'
  try {
    for (const path of files) {
      checkStep='检查 ' + path
      if (!/^(?:src\/(?:resources\/)?|adapters\/(?:llm\/)?)[a-zA-Z0-9_-]+\.ts$/.test(path) &&
          !/^(watchdog\.ts|walle\.ts|AGENTS\.md|roles\/[a-z]+\.md)$/.test(path)) throw Error('无效路径')
      writeFileSync(join(dir,path),draft.files[path])
      if (path.endsWith('.ts')) {
        const input = stripTypeScriptTypes(draft.files[path])
        execFileSync(process.execPath,['--check','--input-type=module'],{input,env:{},timeout:10000})
      }
    }
    checkStep='装载候选模块'
    check(dir)
    ok=true
  } catch {
    console.error('候选代码加载失败，保留草稿和当前版本。')
  }
  transact(root,page,b=>{
    if (!authorized(b)) {
      ok=false
      if (b.draft?.version===draft.version) b.draft.ready=false
      notify(b,'commander','repair:source','部署条件已改变，已保留原运行版本。',Date.now(),'commander')
      return
    }
    ;(b.releases??=[]).push({version:draft.version,at:new Date().toISOString(),files,reason:draft.reason,
      build:dir.slice(vault.length+1),status:ok?'loaded':'failed',by:draft.member,failedAt:ok?undefined:checkStep})
    if (ok) {
      select(active,dir)
      b.draft={version:draft.version+1,files:{}}
    } else b.draft.ready=false
    notify(b,'commander',ok?'release':'repair:source',ok?'新版本已加载，请核对实际效果。':checkStep+' 失败，已保留草稿。可用 source list、read 核实并修复。',Date.now(),'commander')
  })
  return ok ? dir : base
}

async function launch(base, fallback) {
  const boot = `
    import {pathToFileURL} from 'node:url'
    const [base,root,mode,...args] = process.argv.slice(1)
    const load = name => import(pathToFileURL(base+'/'+name))
    const {main} = await load('watchdog.ts')
    if (mode==='fallback') {
      const {transact} = await load('src/store.ts')
      const {boundPage} = await load('walle.ts')
      const {notify} = await load('src/wake.ts')
      transact(root,boundPage(root),b=>{
        if (b.paused || b.inbox.some(n=>n.cause==='repair:host')) return
        notify(b,'commander','repair:host','主程序异常退出，备用版本正在运行。请检查最近的代码变更和在途工作，按已有授权修复。',Date.now(),'commander')
      })
    }
    await main(args,root,${edit})
    if (process.exitCode===1) process.exitCode=2
  `
  const child = spawn(process.execPath,['--input-type=module','-e',boot,base,root,fallback?'fallback':'main',...args],{stdio:'inherit'})
  const stop = () => child.kill('SIGTERM')
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try {
    const [code,signal] = await once(child,'exit')
    if (signal === 'SIGINT' || signal === 'SIGTERM') return 0
    return code ?? 1
  } finally {
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}

if (args.length===1 && args[0]==='checkpoint') {
  checkpoint()
  console.log(json ? JSON.stringify({ checkpoint: true }) :
    (process.stdout.isTTY ? '\n  WALLE  /  故障恢复\n\n  ✓  ' : '') + '已保存能加载的恢复版本。')
} else {
  if (args.some(x=>!['--once','--work','--model'].includes(x)) ||
      (args.includes('--work') && args.includes('--model'))) throw Error('用法为 node guard.mjs checkpoint 或 [--once] [--work | --model]')
  if ((args.includes('--work') || args.includes('--model')) && (!process.env.WALLE_CHAT_MODEL || !process.env.WALLE_CHAT_URL)) {
    throw Error('请先配置模型。')
  }
  if (!existsSync(pointer)) checkpoint()
  const rescue = resolveBuild(pointer)
  if (edit) console.error('已启用自主修改宿主代码，运行版本具有当前进程权限。请在部署环境限制凭据、费用和数据访问。')
  let base = edit && existsSync(active) ? resolveBuild(active) : root
  let fallback=false
  let code
  for (;;) {
    code=await launch(base,fallback)
    if (edit && code===75) {
      base=await deploy(base,rescue)
      if (args.includes('--once')) { code=0; break }
      fallback=false
      continue
    }
    // 普通任务失败和余额不足均不触发第二次模型调用。
    if (code===0 || code===2 || fallback) break
    if (edit) {
      const {transact}=await import(file(rescue,'src/store.ts'))
      const {boundPage}=await import(file(rescue,'walle.ts'))
      transact(root,boundPage(root),b=>{
        const latest=b.releases?.at(-1)
        if (latest && join(vault,latest.build)===base) latest.status='rolled_back'
        if (b.draft?.base===base) b.draft.ready=false
      })
      select(active,rescue)
    }
    console.error('主程序异常，切换至恢复版本一次。')
    base=rescue
    fallback=true
  }
  process.exitCode = code === 2 ? 1 : code
}
