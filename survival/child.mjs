// 子进程只回传调度进度和故障位置。原始堆栈、输入、环境和凭据均不交给维修模型。
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [base,root,mode,...args]=process.argv.slice(2)
const load = name => import(pathToFileURL(join(base,name)).href)
const probe = mode==='probe'
// 守护父进程意外退出后，不让孤儿进程继续调度。
if (process.channel) {
  process.once('disconnect',()=>process.exit(1))
  process.channel.unref()
}
let pulses=0,lastPulse=0
const health=(event,retain)=>{
  if (event==='pulse' && Date.now()-lastPulse<500) return
  lastPulse=Date.now()
  if (event==='cycle') pulses++
  process.send?.({event,retain})
}
try {
  if (probe) {
    globalThis.fetch=async()=>{ throw Error('离线验证禁止请求模型。') }
    await load('src/native-work.ts')
    await (await load('src/programs.ts')).engine()
    const {transact}=await load('src/store.ts')
    transact(root,'local:memory',b=>{ b.seats.commander.boot=false })
  }
  const {main}=await load('watchdog.ts')
  await main(args,root,mode==='edit',health)
  if (probe) {
    if (!pulses) throw Error('候选未完成调度。')
    process.stdout.write('\nWALLE_PROBE_OK\n')
  }
  if (process.exitCode===1) process.exitCode=2
  process.send?.({event:'returned'})
} catch (error) {
  const stack=String(error?.stack??'').split('\n')
  const frame=stack.find(line=>line.includes(pathToFileURL(base).href+'/'))
  const location=frame?.split(pathToFileURL(base).href+'/').at(-1)?.match(/^([a-zA-Z0-9_/-]+\.ts):(\d+)/)
  const kind=['Error','RangeError','ReferenceError','TypeError','SyntaxError'].includes(error?.name) ? error.name : 'Error'
  const fault={event:'fault',kind,path:location?.[1],line:Number(location?.[2])||1}
  process.send?.(fault)
  console.error('Walle 启动或运行异常',kind,fault.path??'',fault.line)
  process.exitCode=1
}
