import { lstatSync, readdirSync, readFileSync, statfsSync } from 'node:fs'
import { join } from 'node:path'

const day=86_400_000

// 只统计本组织的已知目录，不跟随链接，不把路径、文件名或文件内容发给模型。
export function diskView(root:string, now=Date.now()) {
  try {
    const stat=statfsSync(root)
    const availableBytes=stat.bavail*stat.bsize
    const live=join(root,'.walle')
    let partial=false, remaining=10000
    function bytes(path:string):number {
      if (--remaining<0) { partial=true; return 0 }
      try {
        const item=lstatSync(path,{throwIfNoEntry:false})
        if (!item || item.isSymbolicLink()) return 0
        let size=item.blocks*512
        if (item.isDirectory()) {
          for (const name of readdirSync(path)) {
            size+=bytes(join(path,name))
            if (remaining<0) break
          }
        }
        return size
      } catch { partial=true; return 0 }
    }
    const rescue=join(live,'rescue')
    let history:{at:number,available:number}[]=[]
    let recovery:{active?:string,stable?:string,lastEvent?:string,lastFault?:string}|undefined
    try {
      const info=JSON.parse(readFileSync(join(rescue,'state.json'),'utf8'))
      if (Array.isArray(info.space)) history=info.space
      if (Array.isArray(info.events)) {
        const id=(v:unknown)=>typeof v==='string' && /^[a-zA-Z0-9_-]{1,40}$/.test(v)?v:undefined
        recovery={active:id(info.active),stable:id(info.stable),lastEvent:id(info.events.at(-1)?.kind),
          lastFault:id(info.events.findLast((e:{kind:string})=>e.kind==='fault')?.kindOfFault)}
      }
    } catch { /* 未启动守护进程时只有实时读数 */ }
    const start=history.find(x=>x && Number.isFinite(x.at) && x.at>=now-7*day &&
      x.at<=now-3600_000 && Number.isFinite(x.available))
    const growth=start ? Math.round((start.available-availableBytes)*day/(now-start.at)) : null
    const usedBytes={
      board:['','-journal','-shm','-wal'].reduce((n,end)=>n+bytes(join(live,'board.sqlite'+end)),0),
      memory:bytes(join(root,'memory')),
      workspace:bytes(join(root,'workspace'))+bytes(join(live,'workspace-files'))+['','-journal','-shm','-wal'].reduce((n,end)=>n+bytes(join(live,'workspace.sqlite'+end)),0),
      recovery:bytes(rescue),
      logs:bytes(join(live,'logs')),
      temporary:bytes(join(live,'workspace-staging'))+bytes(join(live,'tmp'))+bytes(join(live,'trials'))
    }
    return {sampledAt:new Date(now).toISOString(),totalBytes:stat.blocks*stat.bsize,availableBytes,usedBytes,recovery,
      partial,volumeGrowthBytesPerDay:growth,estimatedDaysFree:growth && growth>0?Math.floor(availableBytes/growth*10)/10:null}
  } catch { return {unavailable:true as const} }
}

// 同一批并发岗位和工具轮次复用同一测量。采样失败不阻断生产。
export function diskReader(root:string) {
  let at=0, view:ReturnType<typeof diskView>
  return ()=>{
    if (!view || Date.now()-at>=60_000) {
      at=Date.now()
      view=diskView(root,at)
    }
    return view
  }
}
