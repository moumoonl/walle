import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { change, emptyBoard, type Board } from '../src/board.ts'
import { captureMemory } from '../src/delivery.ts'
import { lookupContext } from '../src/information.ts'
import { prepareLearning } from '../src/learning.ts'
import { initMemory } from '../src/memory.ts'
import { panel, panelCards } from '../src/panels.ts'
import { transact } from '../src/store.ts'
import { archiveCount, archivedReceiptCard, archivedTask, taskArchive, type ArchiveRequest } from '../src/task-archive.ts'

const at=Date.parse('2026-12-16T00:20:00Z')
const page='local:memory'
function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'walle-task-archive-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const edit=<T>(fn:(b:Board)=>T)=>transact(root,page,fn)
  const step=(...args:(string|number)[])=>edit(b=>change(b,args.map(String),at))
  const cmd=(...args:(string|number)[])=>step('as',sid,...args)
  step('join','commander','manual','local')
  const sid=edit(b=>b.seats.commander.session!.id)
  const archive=(req:ArchiveRequest,role='commander')=>edit(b=>taskArchive(b,role,req,at))
  return {root,edit,step,cmd,archive,sid}
}

test('归档和恢复参与同一看板事务，重复切换仍能按版本查原件、署名和恢复理由', t=>{
  const {root,edit,cmd,archive,sid}=fixture(t)
  cmd('task','交接原件','检查')
  cmd('claim',1,1)
  cmd('submit',1,2,'唯一结论'+'甲'.repeat(5500))
  cmd('approve',1,3,'核实')
  const first=edit(b=>b.cards[0])
  const req={op:'archive',card:1,rev:4,reason:'完成'} as const
  assert.throws(()=>edit(b=>{taskArchive(b,'commander',req,at);throw Error('回滚')}),/回滚/)
  assert.equal(edit(archiveCount),0)
  assert.deepEqual(edit(b=>b.cards),[first])
  assert.equal(archive(req).archived,true)
  assert.equal(edit(archiveCount),1)
  assert.deepEqual(edit(b=>b.cards),[])
  assert.doesNotMatch(transact(root,page,(_,db)=>String(db.prepare('SELECT body FROM board').get()!.body)),/唯一结论/)
  assert.throws(()=>archive(req),/已变更|已归档/)
  assert.throws(()=>archive({op:'restore',card:1,rev:3,reason:'错误版本'}),/版本/)
  const restore={op:'restore',card:1,rev:4,reason:'追加核查'} as const
  assert.throws(()=>edit(b=>{taskArchive(b,'commander',restore,at);throw Error('回滚')}),/回滚/)
  assert.equal(edit(archiveCount),1)
  assert.deepEqual(edit(b=>archivedTask(b,1)),first)
  assert.equal(archive(restore).rev,5)
  assert.equal(edit(archiveCount),0)
  assert.deepEqual(edit(b=>b.cards),[{...first,rev:5}])
  assert.throws(()=>archive(restore),/已恢复/)
  cmd('note',1,5,'第二轮备注')
  cmd('file',1,6,'再次结束')
  const {entries}=archive({op:'list',card:1},'human')
  assert.deepEqual(entries.map((r:{version:number})=>r.version),[2,1])
  assert.equal(entries[1].restored.reason,'追加核查')
  assert.equal(entries[0].reason,'再次结束')
  assert.equal(entries[0].member,'M02')
  let text='', offset=0
  do {
    const p=archive({op:'read',card:1,version:1,offset},'partner')
    text+=p.text
    offset=p.next
  } while(offset)
  assert.ok(!text.includes(sid))
  assert.deepEqual(JSON.parse(text),first)
  assert.equal(edit(b=>archivedTask(b,1)?.notes.at(-1)?.text),'第二轮备注')
  assert.throws(()=>archive({op:'restore',card:1,version:1,rev:4,reason:'旧版'}),/已恢复/)
})

test('归档后仍能按回执和卡号查原件、核实学习来源，恢复不重放工具且位置保持一致',t=>{
  const {root,edit,cmd,archive}=fixture(t)
  initMemory(root,readFileSync(join(import.meta.dirname,'../notion.md'),'utf8'))
  const docs=captureMemory(root,'M02')
  cmd('task','测量','需回执')
  cmd('grant','commander','simulator','measure',1)
  cmd('use',1,1,'simulator','measure','abc')
  cmd('claim',1,2)
  cmd('submit',1,3,'已测量')
  cmd('approve',1,4,'核对')
  cmd('task','汇总','读上次回执')
  const receipt=edit(b=>{
    const id=b.cards[0].receipts![0].id
    b.cards[1].dependsOn=[1]
    panel(b,'commander',{op:'create',id:'汇总',title:'材料'},at)
    panel(b,'commander',{op:'show',id:'汇总',cards:[1],version:1,pin:true},at)
    return id
  })
  const rev=edit(b=>b.cards[0].rev)
  const ledger=edit(b=>b.resources!.ledger)
  archive({op:'archive',card:1,rev,reason:'保留原件'})
  edit(b=>{
    assert.equal(panelCards(b,'汇总').length,0)
    assert.deepEqual(b.cards[0].dependsOn,[1])
    assert.equal(archivedReceiptCard(b,receipt)?.id,1)
    const view=lookupContext(b,docs,{kind:'read',refs:['card:1','receipt:'+receipt]})
    assert.equal(view.items.length,2)
    assert.ok(view.items.every(r=>String(r.version).startsWith('archived@')))
    const result=prepareLearning(b,'commander',docs,[['experiment','X1','有实测依据','核对来路'],
      ['evidence','X1','1','receipt',receipt],['evidence','X1','1','board']],{},at)
    assert.match(result.patches.experiments!.join(''),/approve/)
    assert.ok(result.patches.experiments!.join('').includes(receipt))
  })
  archive({op:'restore',card:1,rev,reason:'复核'})
  edit(b=>{
    assert.equal(panelCards(b,'汇总')[0].id,1)
    assert.deepEqual(b.resources!.ledger,ledger)
    assert.equal(archivedReceiptCard(b,receipt),undefined)
  })
})

test('撤岗后恢复不自动继承同名岗位，委托可撤回且未完成、在途和有效状态提醒都阻止归档',t=>{
  const {edit,step,cmd,archive}=fixture(t)
  cmd('create','maker','交付')
  cmd('create','keeper','管理')
  cmd('task','待归档','可查','maker')
  const req={op:'archive',card:1,rev:1,reason:'工作结束'} as const
  assert.throws(()=>archive(req),/状态/)
  step('join','maker','manual','local')
  const id=edit(b=>b.seats.maker.session!.id)
  step('as',id,'claim',1,1)
  step('as',id,'submit',1,2,'交付')
  step('leave',id)
  cmd('approve',1,3,'通过')
  const done={...req,rev:4}
  assert.throws(()=>archive(done,'keeper'),/dispatch/)
  assert.throws(()=>archive(done,'partner'),/dispatch/)
  assert.throws(()=>edit(b=>{
    b.cards[0].pendingResource='r1'
    taskArchive(b,'commander',done,at)
  }),/在途/)
  cmd('alarm','when',1,'waiting','等待补充')
  assert.throws(()=>archive(done),/撤销/)
  cmd('cancel',edit(b=>b.alarms[0].id))
  cmd('contract','keeper',0,'dispatch','commander','按需归档')
  archive(done,'keeper')
  cmd('contract','keeper',1,'-','commander','已撤回')
  cmd('retire','maker','交付完成')
  cmd('create','maker','新岗位')
  const restore={...done,op:'restore',reason:'重看成果'} as const
  assert.throws(()=>archive(restore,'keeper'),/dispatch/)
  archive(restore)
  cmd('reopen',1,5,'追加核实')
  assert.equal(edit(b=>b.cards[0].role),'commander')
})

test('旧 file 内存回放不丢失原文，目录可检索和分批翻阅',()=>{
  let b=emptyBoard()
  for (let i=1;i<=15;i++) {
    b.cards.push({id:i,rev:1,role:'commander',kind:'suggestion',title:'目录'+i,criteria:'核实',stage:'declined',
      notes:[{by:'M01',at:new Date(at).toISOString(),action:'suggest',text:i===1?'唯一线索':'内容'}]})
    taskArchive(b,'commander',{op:'archive',card:i,rev:1,reason:'归档'},at)
  }
  b=structuredClone(b)
  const {entries,next}=taskArchive(b,'partner',{op:'list'},at)
  assert.equal(entries.length,12)
  assert.equal(taskArchive(b,'partner',{op:'list',offset:next},at).entries.length,3)
  assert.equal(taskArchive(b,'partner',{op:'list',query:'唯一线索'},at).entries[0].card,1)
  assert.equal(archivedTask(b,1)?.notes[0].text,'唯一线索')
})

test('原件正文受损时拒绝回查和恢复，保留档案状态供进一步核对',t=>{
  const {root,edit,cmd,archive}=fixture(t)
  cmd('task','初始文稿','完成')
  cmd('claim',1,1)
  cmd('submit',1,2,'完整原件')
  cmd('approve',1,3,'核对')
  archive({op:'archive',card:1,rev:4,reason:'完成'})
  transact(root,page,(_,db)=>db.prepare("UPDATE task_archive SET body=replace(body,'完整原件','意外损坏') WHERE card=1").run())
  assert.throws(()=>archive({op:'read',card:1}),/校验失败/)
  assert.throws(()=>archive({op:'restore',card:1,rev:4,reason:'接力'}),/校验失败/)
  assert.equal(edit(archiveCount),1)
  assert.equal(edit(b=>b.cards.length),0)
})
