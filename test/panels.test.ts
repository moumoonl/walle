import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { change, emptyBoard } from '../src/board.ts'
import { cardPanels, panel, panelCards, PanelError, panelIndex, panelInbox, panelMeta, roleCards, type PanelRequest } from '../src/panels.ts'
import { transact } from '../src/store.ts'
import { archivedTask, taskArchive } from '../src/task-archive.ts'

const now=Date.parse('2026-12-20T02:10:00Z')
function team() {
  const b=emptyBoard()
  const step=(...args:(string|number)[])=>change(b,args.map(String),now)
  function join(role:string) {
    step('join',role,'local','offline')
    return b.seats[role].session!.id
  }
  const sid=join('commander')
  const cmd=(...args:(string|number)[])=>step('as',sid,...args)
  cmd('create','agent','分工')
  const worker=join('agent')
  function task(title:string,role='agent') {
    cmd('task',title,'提交可复核的成果',role)
    return b.cards.at(-1)!
  }
  const manage=(req:PanelRequest,role='commander')=>panel(b,role,req,now)
  return {b,cmd,worker,step,task,manage}
}

test('旧实例全局看板默认收录，多个看板共享卡片、版本与领取锁，隐藏局部视图不撤销分工',()=>{
  const {b,task,manage,step,worker}=team()
  const a=task('整理资料'), other=task('补充资料')
  const pending=structuredClone(b.inbox)
  assert.equal(b.panels,undefined)
  assert.deepEqual(panelCards(b),[a,other])
  assert.equal(panelMeta(b).version,0)
  manage({op:'create',id:'交接',title:'本周交接',summary:'参看 workspace/研究/索引.md',cards:[a.id],group:'资料'})
  manage({op:'create',id:'outcomes',title:'成果核对',cards:[a.id,other.id]})
  manage({op:'hide',id:'global',version:0,cards:[a.id]})
  assert.deepEqual(panelCards(b),[other])
  assert.equal(panelCards(b,'交接')[0],a)
  assert.equal(panelCards(b,'outcomes')[0],a)
  assert.deepEqual(cardPanels(b,a.id),['交接','outcomes'])
  assert.deepEqual(b.inbox,pending)
  assert.equal(a.rev,1)
  step('as',worker,'claim',a.id,1)
  assert.equal(panelCards(b,'交接')[0].stage,'active')
  assert.throws(()=>step('as',worker,'claim',a.id,1),/事项已变更/)
  const view=manage({op:'read',id:'outcomes'},'partner')
  assert.ok('cards' in view)
  assert.equal(view.cards[0].rev,2)
  assert.ok(!JSON.stringify(view).includes(worker))
  step('as',worker,'submit',a.id,2,'可复核的资料')
  assert.equal(panelCards(b,'outcomes')[0].stage,'review')
  assert.ok(b.inbox.some(n=>n.reviewCard===a.id))
})

test('看板收录、分组、置顶、改名和封存均独立控制，不修改任务顺序或原始记录',()=>{
  const {b,task,manage}=team()
  const a=task('甲'),c=task('乙'),d=task('丙'),e=task('丁')
  manage({op:'update',version:0,mode:'manual',summary:'只看重点'})
  manage({op:'show',version:1,cards:[a.id,d.id],group:'本月'})
  manage({op:'show',version:2,cards:[c.id],group:'请复核',pin:true})
  task('新增任务')
  assert.deepEqual(panelCards(b),[c,a,d])
  manage({op:'hide',version:3,cards:[e.id]})
  manage({op:'update',version:4,mode:'all'})
  assert.deepEqual(panelCards(b),[c,a,d,b.cards[4]])
  manage({op:'create',id:'review',title:'复核',cards:[d.id],group:'准备',pin:true})
  manage({op:'update',id:'review',version:1,title:'抽查',summary:'下一步由接手人决定'})
  manage({op:'archive',id:'review',version:2})
  assert.deepEqual(cardPanels(b,d.id),[])
  assert.equal(panelIndex(b,'partner').archived,1)
  assert.throws(()=>manage({op:'create',id:'review',title:'重复'}),PanelError)
  assert.throws(()=>manage({op:'hide',id:'review',version:3,cards:[d.id]}),/封存/)
  assert.throws(()=>manage({op:'archive',version:5}),/全局/)
  manage({op:'restore',id:'review',version:3})
  const page=manage({op:'read',id:'review'},'agent')
  assert.ok('cards' in page)
  assert.equal(page.title,'抽查')
  assert.equal(page.cards[0].group,'准备')
  assert.equal(page.cards[0].pin,true)
  assert.equal(d.panels?.global?.group,'本月')
  assert.deepEqual(b.cards.slice(0,4),[a,c,d,e])
  manage({op:'update',id:'review',version:4,summary:''})
  manage({op:'show',id:'review',version:5,cards:[d.id],pin:false,group:''})
  assert.equal(d.panels?.review?.group,undefined)
  assert.equal(panelMeta(b,'review').summary,'')
  assert.equal(b.activity?.at(-1)?.member,b.seats.commander.member)
  assert.ok(b.activity?.some(row=>row.summary.includes('下一步由接手人决定')))
  assert.ok(!b.activity?.some(row=>row.messages))
})

test('任务归档后移出各看板，重启恢复原卡号及各自展示关系，改名不割断旧关联',t=>{
  const root=mkdtempSync(join(tmpdir(),'walle-panels-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const {b,task,manage,step,worker,cmd}=team()
  const c=task('留档')
  manage({op:'hide',version:0,cards:[c.id]})
  manage({op:'create',id:'A',title:'本周',cards:[c.id],group:'参考',pin:true})
  manage({op:'create',id:'B',title:'本月',cards:[c.id],group:'已处理'})
  step('as',worker,'claim',c.id,c.rev)
  step('as',worker,'submit',c.id,c.rev,'已核对')
  cmd('approve',c.id,c.rev,'通过')
  const snapshot=structuredClone(c)
  transact(root,'local:memory',board=>{
    Object.assign(board,b)
    taskArchive(board,'commander',{op:'archive',card:c.id,rev:c.rev,reason:'暂结'},now)
  })
  transact(root,'local:memory',board=>{
    assert.deepEqual(panelCards(board,'A'),[])
    assert.deepEqual(cardPanels(board,c.id),[])
    assert.deepEqual(archivedTask(board,c.id),snapshot)
    panel(board,'commander',{op:'update',id:'A',version:1,title:'上周'},now+1)
    taskArchive(board,'commander',{op:'restore',card:c.id,rev:c.rev,reason:'复核'},now+2)
  })
  transact(root,'local:memory',board=>{
    assert.equal(board.cards.length,1)
    assert.equal(panelCards(board).length,0)
    assert.deepEqual(cardPanels(board,c.id),['A','B'])
    assert.equal(panelMeta(board,'A').title,'上周')
    assert.deepEqual(panelCards(board,'B')[0].panels,snapshot.panels)
    assert.ok(board.cards[0].rev>snapshot.rev)
  })
})

test('同板并发修改必须重读版本，整批失败无副作用，撤权和暂停即时生效',()=>{
  const {b,task,manage,cmd}=team()
  const id='p1',a=task('处理')
  const create={op:'create',id,title:'收录'} as const
  assert.throws(()=>manage(create,'agent'),/dispatch/)
  assert.throws(()=>manage(create,'partner'),/dispatch/)
  cmd('contract','agent',0,'dispatch','commander','管理看板')
  manage(create,'agent')
  assert.equal(panelMeta(b,id).by,b.seats.agent.member)
  manage({op:'show',id,version:1,cards:[a.id]},'agent')
  assert.throws(()=>manage({op:'hide',id,version:1,cards:[a.id]}),/版本/)
  const before=structuredClone(b)
  assert.throws(()=>manage({op:'hide',id,version:2,cards:[a.id,100]}),/归档/)
  assert.deepEqual(b,before)
  cmd('contract','agent',1,'-','commander','交回职权')
  assert.throws(()=>manage({op:'hide',id,version:2,cards:[a.id]},'agent'),/dispatch/)
  for (const key of ['global','constructor','__proto__','owner','x/../b']) {
    assert.throws(()=>manage({...create,id:key}),PanelError)
  }
  b.paused=true
  assert.throws(()=>manage({op:'hide',id,version:2,cards:[a.id]}),PanelError)
  assert.ok(manage({op:'read',id},'partner'))
})

test('看板目录和详情分页，自动简报优先通知相关任务，长摘要和大量置顶不挤入简报',()=>{
  const {b,task,manage}=team()
  const urgent=task('待复核','commander')
  const more=Array.from({length:31},(_,i)=>task('资料'+i))
  for (let i=0;i<20;i++) manage({op:'create',id:'p'+i,title:'分类'+i,summary:'长'.repeat(3800)})
  const first=manage({op:'list'},'partner')
  assert.ok('entries' in first)
  assert.equal(first.total,21)
  const last=manage({op:'list',offset:first.next},'partner')
  assert.ok('entries' in last)
  assert.equal(first.entries.length+last.entries.length,21)
  manage({op:'show',id:'p1',cards:more.map(c=>c.id),version:1,pin:true})
  manage({op:'show',id:'p19',cards:[urgent.id],version:1})
  const index=panelIndex(b,'agent',[{id:1,role:'agent',alarm:-2,cause:'review',created:'',count:1,reason:'交付',reviewCard:urgent.id}])
  assert.equal(index.entries[0].id,'p19')
  assert.equal(index.entries[1].id,'p1')
  assert.equal(index.entries[1].pins?.length,4)
  assert.equal(index.omitted,15)
  assert.ok(JSON.stringify(index).length<2000)
  const page=manage({op:'read',id:'p1'})
  assert.ok('cards' in page)
  assert.equal(page.summary.length,3800)
  const next=manage({op:'read',id:'p1',offset:page.next})
  assert.ok('cards' in next)
  assert.deepEqual([...page.cards,...next.cards].map(c=>c.id),more.map(c=>c.id))
})

test('跨看板派工合并后按相关卡号展示，手工接手仍能看到未收录的本人事项',()=>{
  const {b,task,manage}=team()
  const one=task('甲'),two=task('乙')
  manage({op:'update',version:0,mode:'manual'})
  const inbox=b.inbox.filter(n=>n.role==='agent')
  assert.equal(inbox.length,1)
  assert.deepEqual(roleCards(b,'agent',inbox),[one,two])
  assert.deepEqual(roleCards(b,'partner',[]),[])
  for (const item of [one,two]) {
    const messages=panelInbox(b,new Set([item.id]))
    assert.equal(messages.length,1)
    assert.deepEqual(messages[0].cardIds,[item.id])
    assert.equal(messages[0].reason,'关联提醒 #'+item.id)
  }
  assert.deepEqual(inbox[0].cardIds,[one.id,two.id])
})
