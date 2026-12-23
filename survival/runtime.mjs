import { execFileSync, fork } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'

const childFile=join(import.meta.dirname,'child.mjs')
const bridgeFile=join(import.meta.dirname,'bridge.mjs')

// 恢复路径不导入应用模块。即使应用加载失败、卡死或 SQLite 损坏，也能选择下一个版本。
export function bridge(root,baseline,op,request) {
  const raw=execFileSync(process.execPath,[bridgeFile,op,baseline],{
    cwd:root,input:JSON.stringify(request),encoding:'utf8',stdio:['pipe','pipe','pipe'],
    env:op==='repair' || op==='repair-ready' ? process.env : {},maxBuffer:8*1024*1024,
    timeout:op==='repair'?75_000:12_000,killSignal:'SIGKILL'
  })
  return JSON.parse(raw)
}

export function probe(root,dir) {
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'walle-probe-')))
  try {
    const deps=join(root,'node_modules')
    const read=[dir,temp,childFile,deps,realpathSync(deps)]
    const flags=['--permission',...read.map(p=>'--allow-fs-read='+p),'--allow-fs-write='+temp]
    const result=execFileSync(process.execPath,[...flags,childFile,dir,temp,'probe','--once','--work'],{
      cwd:temp,env:{WALLE_CHAT_URL:'http://127.0.0.1:1/offline',WALLE_CHAT_MODEL:'offline'},
      stdio:['ignore','pipe','pipe'],timeout:15_000,killSignal:'SIGKILL'
    })
    if (!result.toString().endsWith('\nWALLE_PROBE_OK\n')) throw Error('未完成离线巡检。')
  } finally { rmSync(temp,{recursive:true,force:true}) }
}

// 生产子进程日常只写看板、记忆、共享工作区和临时文件，不能通过普通 fs 写入守护程序或快照。
// 已登记的外部程序仍有当前系统用户的权限。Node 权限模型不能替代操作系统隔离。
function permissions(root,workdir) {
  const flags=['--permission','--allow-fs-read=*',
    '--allow-fs-write='+join(root,'.walle','board.sqlite')+'*',
    '--allow-fs-write='+join(root,'memory'),
    '--allow-fs-write='+join(root,'.walle','workspace.sqlite')+'*',
    ...['workspace-files','workspace-staging'].flatMap(dir=>[
      '--allow-fs-write='+join(root,'.walle',dir),'--allow-fs-write='+join(root,'.walle',dir,'*')]),
    '--allow-fs-write='+join(root,'workspace'),
    '--allow-fs-write='+join(root,'workspace','*')]
  if (!existsSync(join(root,'.walle-id'))) flags.push('--allow-fs-write='+join(root,'.walle-id'))
  if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--allow-net')
  const resources=join(root,'resources')
  if (existsSync(resources) && readdirSync(resources,{withFileTypes:true}).some(d=>d.isDirectory())) {
    flags.push('--allow-child-process','--allow-fs-write='+workdir)
  }
  return flags
}

export async function launch(root,base,args,edit,onCycle,signal) {
  const timeout=Number(process.env.WALLE_HEALTH_TIMEOUT_MS??180_000)
  if (!Number.isSafeInteger(timeout) || timeout<1000 || timeout>2_147_483_647) throw Error('心跳超时必须为至少 1000 毫秒的有效整数。')
  const workdir=edit?realpathSync(mkdtempSync(join(tmpdir(),'walle-run-'))):undefined
  try {
    const child=fork(childFile,[base,root,edit?'edit':'main',...args],{
      cwd:root,execArgv:edit ? permissions(root,workdir) : [],stdio:['inherit','inherit','inherit','ipc'],
      env:{...process.env,WALLE_GUARDED:'1',...(edit?{TMPDIR:workdir,TMP:workdir,TEMP:workdir}:{})}
    })
    return await monitor(child,timeout,args,edit,onCycle,signal)
  } finally { if (workdir) rmSync(workdir,{recursive:true,force:true}) }
}

async function monitor(child,timeout,args,edit,onCycle,signal) {
  let fault,returned=false,cycles=0,expired=false,writeError
  const timer=setTimeout(()=>{
    expired=true
    child.kill('SIGKILL')
  },timeout)
  const stop=()=>child.kill('SIGTERM')
  signal.addEventListener('abort',stop,{once:true})
  child.on('message',msg=>{
    if (msg?.event==='fault') fault=msg
    if (msg?.event==='returned') returned=true
    if (msg?.event==='pulse' || msg?.event==='cycle') timer.refresh()
    if (msg?.event==='cycle') {
      cycles++
      try { onCycle(cycles,msg.retain) }
      catch (error) { writeError=error; child.kill('SIGTERM') }
    }
  })
  try {
    const [code,killed]=await once(child,'exit')
    if (writeError) throw writeError
    if (signal.aborted) return {stopped:true}
    if (expired) return {fault:{kind:'heartbeat_timeout'}}
    if (!fault && returned && cycles) {
      if (code===75 && edit) return {deploy:true}
      if (args.includes('--once') && (code===0 || code===2)) return {done:true,status:code===2?1:0}
    }
    return {fault:fault??{kind:'unexpected_exit'}}
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort',stop)
  }
}
