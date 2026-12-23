// 仅在短命子进程中加载安装时的模块。发布或记账故障不能阻断外部选版。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { repair, repairReady } from './repair.mjs'

const root = process.cwd()
const [op, baseline] = process.argv.slice(2)
const request = JSON.parse(readFileSync(0,'utf8'))
const load = name => import(pathToFileURL(join(baseline,name)).href)
const {transact} = await load('src/store.ts')
const {pageUrl} = await load('src/context.ts')
const {notify} = await load('src/wake.ts')
const {has} = await load('src/contracts.ts')
function page() {
  try { return pageUrl(readFileSync(join(root,'.notion-page'),'utf8').trim()) }
  catch (error) { if (error.code==='ENOENT') return 'local:memory'; throw error }
}
const edit = fn => transact(root,page(),fn)
const signature = draft => createHash('sha256').update(JSON.stringify(draft)).digest('hex')
const allowed = (b,d) => d?.ready && !b.paused && !b.stopped && d.base===request.base &&
  !b.seats[d.publisher]?.suspended && b.seats[d.publisher]?.member===d.member && has(b,d.publisher,'evolve')

function handle(b) {
  const d=b.draft
  if (op==='report') {
    const release=b.releases?.findLast(r=>r.build===request.id)
    if (release) release.status='rolled_back'
    if (d?.base===request.base) d.ready=false
    if (!b.paused && !b.stopped && !b.inbox.some(n=>n.cause==='repair:host')) {
      notify(b,'commander','repair:host','运行版本异常，已启动恢复流程。请核对最近的变更和在途操作，依据回执决定后续。',Date.now(),'commander')
    }
    return true
  }
  if (op==='committed') return b.releases?.some(r=>r.build===request.build && r.status==='loaded') ?? false
  if (op==='permission') return !b.paused && !b.stopped && !b.seats.commander.suspended
  if (op!=='draft' && op!=='commit') throw Error('未知发布操作。')
  if (!allowed(b,d) || (op==='commit' && signature(d)!==request.hash)) {
    if (d?.ready && (op==='draft' || d.version===request.version)) {
      d.ready=false
      if (!b.paused) notify(b,'commander','repair:source','部署权限或版本已经变化，请核对草稿。',Date.now(),'commander')
    }
    return false
  }
  if (op==='draft') return {hash:signature(d),version:d.version,files:d.files}
  const {build,failedAt} = request
  ;(b.releases??=[]).push({version:d.version,at:new Date().toISOString(),files:Object.keys(d.files),
    reason:d.reason,build,status:failedAt?'failed':'loaded',by:d.member,authors:d.authors,failedAt})
  if (failedAt) d.ready=false
  else b.draft={version:d.version+1,files:{}}
  notify(b,'commander',failedAt?'repair:source':'release',
    failedAt ? failedAt+' 失败，已保留草稿。可用 source list、read 核实并修复。':'新版本进入试运行，请核对效果。',Date.now(),'commander')
  return true
}

let result
if (op==='repair-ready' || op==='repair') {
  if (process.env.WALLE_SELF_EDIT!=='1' || process.env.WALLE_REPAIR!=='1') throw Error('未授权维修。')
  result=op==='repair-ready' ? await repairReady(root,page(),edit,load) : await repair(request,edit,load)
} else result=edit(handle)
process.stdout.write(JSON.stringify(result))
