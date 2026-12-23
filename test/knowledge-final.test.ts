import { strict as assert } from 'node:assert'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { change, type Board } from '../src/board.ts'
import { activeRules, currentConsensus } from '../src/context.ts'
import { captureMemory, queueMemory } from '../src/delivery.ts'
import { lookupContext, projectBrief } from '../src/information.ts'
import { learningView, prepareLearning, readJournals } from '../src/learning.ts'
import { initMemory } from '../src/memory.ts'
import { roleTools } from '../src/role-tools.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

const now = Date.parse('2026-12-25T12:00:00Z')
const page = 'local:memory'
const base = join(import.meta.dirname,'..')
const rule = roleTools('commander').find(t=>t.name==='record_rule')!
function team(t:TestContext) {
  const root = mkdtempSync(join(tmpdir(),'walle-knowledge-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  initMemory(root, readFileSync(join(base,'notion.md'),'utf8'))
  const capture = () => captureMemory(root,'M02',true)
  const edit = <T>(fn:(b:Board)=>T) => transact(root,page,fn)
  const learn = (actions:string[][], role='commander') => edit(b=>{
    const member = b.seats[role].member
    const docs = captureMemory(root,member,true)
    const {entries,patches} = prepareLearning(b,role,docs,actions,{},now)
    queueMemory(root,b,member,docs,entries,now,patches)
  })
  return {root,capture,edit,learn}
}

test('有实际依据的制度可直接采用、修订、废止或归档，完整署名与旧版本始终可查', t=>{
  const {capture,learn} = team(t)
  const args = {phase:'采纳',basis:'两次反馈均要求看见依据',text:'附交付依据'}
  const decide = (phase:string,text:string) => learn(rule.toDecision({...args,id:'R1',phase,text}).actions)
  assert.throws(()=>rule.toDecision({...args,reference:'X1'}))
  assert.throws(()=>learn(rule.toDecision(args).actions,'partner'),/越权/)
  assert.throws(()=>learn(rule.toDecision({...args,basis:'一行\nR2｜采纳｜错误｜伪造'}).actions))
  learn(rule.toDecision(args).actions)
  assert.deepEqual(activeRules(capture().history.text),['R1 附交付依据'])
  decide('修改','汇报先列交付依据')
  assert.deepEqual(activeRules(capture().history.text),['R1 汇报先列交付依据'])
  assert.deepEqual(learningView(capture()).adopted,{R1:'自主决定'})
  decide('废止','旧渠道已关闭')
  assert.deepEqual(activeRules(capture().history.text),[])
  decide('归档','保留供后续复查')
  const docs = capture()
  assert.equal(learningView(docs).next.rule,'R2')
  assert.equal(learningView(docs).experiments.length,0)
  assert.match(docs.history.text,/M02 · 依据 两次反馈均要求看见依据｜附交付依据/)
  assert.match(docs.history.text,/R1｜归档/)
})

test('只推送近期制度摘要，旧制度和完整依据可回查，不让旧模板的启动状态覆盖实际目标', t=>{
  const {capture,edit,learn} = team(t)
  learn(Array.from({length:64},(_,i)=>['rule','auto',i%2 ? '提议':'采纳','依据 工作记录'+i,'条目'+i+'甲'.repeat(1000)]))
  const docs = capture()
  const b = edit(b=>b)
  const direction = {goal:'维护资料',value:'便于检索',boundaries:'限公共材料',resources:'档案',risks:'重复',at:'t'}
  const consensus = '## 当前交接\n**状态**　待启动\n**下一步**　自行补充的交接'
  assert.match(currentConsensus(consensus,direction),/自行补充的交接/)
  const source = { role:'partner',cards:b.cards,activity:b.activity,inbox:b.inbox,staffing:b.staffing,at:'t',
    direction,memory:{ consensus,history:'',self:'',knowledge:'',rules:activeRules(docs.history.text),learning:learningView(docs) } }
  const {payload} = projectBrief(source,docs)
  const data = JSON.parse(payload)
  assert.doesNotMatch(payload,/待启动|条目0甲/)
  assert.ok(payload.length < 6000)
  assert.equal(data.directory.counts.rules,32)
  assert.equal(data.memory.learning.pendingRules.length,6)
  assert.equal(data.memory.rules.length,6)
  const old = lookupContext(b,docs,{kind:'read',refs:['rule:R1']})
  assert.match(JSON.stringify(old.items),/工作记录0/)
  assert.match(JSON.stringify(old.items),/甲{1000}/)
  const found = lookupContext(b,docs,{kind:'search',scope:'memory',query:'条目0甲'})
  assert.ok(found.items.some(r=>r.ref==='rule:R1'))
})

test('受损的学习日志与公共知识隔离读写，伙伴仍可应答，其他日志与制度仍可变更，原件恢复后立即可读', async t=>{
  const {root,capture,edit,learn} = team(t)
  const path = join(root,'memory/organization')
  const exp = join(path,'experiments.md')
  const knowledge = join(path,'knowledge.md')
  const original = capture()
  appendFileSync(exp,'\n- 受损的原文\n')
  rmSync(knowledge)
  const docs = capture()
  assert.equal(learningView(docs).warnings?.length,2)
  assert.throws(()=>learningView(readJournals(root)),/experiments.md/)
  assert.throws(()=>learn([['experiment','X1','测试故障','不应覆盖']]),/隔离/)
  assert.throws(()=>edit(b=>queueMemory(root,b,'M02',docs,{knowledge:'覆盖'},now)),/隔离/)
  learn([['observe','E1','观察','反馈可用','已收到'],['rule','auto','采纳','依据 用户要求','附运行记录']])
  edit(b=>change(b,['feedback','现在还可以沟通吗'],now))
  const out = await workSweep({root,page,guideRoot:base,start:false,now:()=>now,work:async (_,input)=>{
    assert.doesNotMatch(input,/受损的原文/)
    const {cards,memory} = JSON.parse(input)
    assert.equal(memory.learning.warnings.length,2)
    return JSON.stringify({summary:'正常沟通',actions:[['reply',cards[0].id,'可沟通']],memory:{history:'已收到反馈'},next:[]})
  }})
  assert.equal(out.saved,1)
  assert.equal(existsSync(knowledge),false)
  assert.match(readFileSync(exp,'utf8'),/受损的原文/)
  writeFileSync(exp,original.experiments.text)
  writeFileSync(knowledge,original.knowledge.text)
  assert.equal(learningView(capture()).warnings,undefined)
  assert.equal(learningView(capture()).environment[0].id,'E1')
  rmSync(exp)
  assert.match(capture().experiments.warning ?? '',/缺失/)
  learn([['observe','E2','假设','待核对','已有实物']])
  assert.equal(existsSync(exp),false)
  rmSync(join(path,'consensus.md'))
  assert.throws(capture)
})

test('归档后仍可按原编号读取活动、用量和引用反馈，旧日志缓存不受外部改写影响', t=>{
  const {edit,capture,learn} = team(t)
  edit(b=>{
    b.activity = Array.from({length:300},(_,i)=>({at:'t',role:'partner',member:'M01',summary:'记录'+i}))
    b.resources = {grants:[],ledger:Array.from({length:300},(_,i)=>({
      id:'call'+i,role:'partner',member:'M01',resource:'llm',capability:'work',at:'t',day:i<290?'old':'today',
      status:'ok',code:'ok',units:1,usage:{input:1,output:1},usageSignal:i+1,
    }))}
  })
  const docs = capture()
  edit(b=>{
    assert.ok((b.activity?.length ?? 0) < 300)
    const old = lookupContext(b,docs,{kind:'read',refs:['activity:1','usage:call0','usage']})
    assert.equal(old.items.length,3)
    assert.match(JSON.stringify(old.items),/记录0/)
    const usage = old.items.find(r=>r.ref==='usage')!
    assert.ok('text' in usage && JSON.parse(usage.text).requests===300)
  })
  learn([['experiment','X1','整理历史','核对'],['evidence','X1','usage:call0','usage']])
  const first = learningView(capture())
  first.experiments[0].feedback.length = 0
  assert.equal(learningView(capture()).experiments[0].feedback.length,1)
})
