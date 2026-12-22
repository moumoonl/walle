import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyBoard, type Board } from '../src/board.ts'
import { captureMemory } from '../src/delivery.ts'
import { learningView } from '../src/learning.ts'
import { projectBrief, lookupContext } from '../src/information.ts'
import { contextUsage } from '../src/context-usage.ts'
import { nativeContext } from '../src/pi.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { roleTools } from '../src/role-tools.ts'

function team(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-info-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const root = freshProject(dir)
  const b = emptyBoard()
  const docs = captureMemory(root,'M02')
  const source = { role:'commander', cards:b.cards, activity:b.activity, staffing:b.staffing,
    at:new Date().toISOString(), inbox:b.inbox, memory:{
      consensus:docs.consensus.text, knowledge:docs.knowledge.text, self:docs.self.text, history:docs.history.text,
      rules:['R1 始终保留的约定'], learning:learningView(docs),
    } }
  return { b, root, docs, source }
}

function card(id: number, stage: Board['cards'][number]['stage']): Board['cards'][number] {
  return { id, stage, role:'other', kind:'task', rev:1, title:'任务'+id, criteria:'核对回执',
    notes:[{by:'M03',at:'2026-09-09',action:'note',text:'正文'+id+'甲'.repeat(1024)}] }
}

test('大量待办与完结卡不能挤掉总目标、反馈、验收依据和关联依赖。目录可分页', t => {
  const { b, docs, source } = team(t)
  const c = card(4,'done')
  c.kind = 'suggestion'
  c.owner = 'internal-session'
  const review = card(8,'review')
  review.goal = 4
  review.dependsOn = [19]
  review.receipts = [{id:'r8', resource:'test', capability:'verify', at:'t', role:'other', member:'M03',
    status:'ok', code:'ok', output:'实测回执'}]
  const human = card(9, 'ready')
  human.notes[0].by = 'human'
  b.cards.push(c,review,human,...Array.from({length:100},(_,i)=>card(10+i,'done')))
  for (const stage of ['done','ready'] as const) {
    for (const item of b.cards.slice(3)) item.stage = stage
    const view = projectBrief(source,docs)
    const data = JSON.parse(view.payload)
    for (const id of [4,8,9,19]) assert.ok(view.revisions.has(String(id)))
    assert.match(view.payload,/实测回执/)
    assert.match(view.payload,/始终保留的约定/)
    assert.doesNotMatch(view.payload,/internal-session|正文20甲/)
    assert.ok(data.directory.omitted > 0)
    assert.ok(view.payload.length < 36_000)
    assert.equal(view.revisions.has('20'),false)
  }
  const first = lookupContext(b,docs,{kind:'search',scope:'cards'})
  assert.ok('next' in first)
  const second = lookupContext(b,docs,{kind:'search',scope:'cards',offset:first.next})
  assert.equal(second.items[0].ref,'card:19')
  const exact = lookupContext(b,docs,{kind:'search',scope:'cards',query:'正文20甲'})
  assert.deepEqual(exact.items.map(x=>x.ref),['card:20'])
  const batch = lookupContext(b,docs,{kind:'read',refs:['card:4','receipt:r8','card:20']})
  assert.equal(batch.items.length,3)
  assert.doesNotMatch(JSON.stringify(batch),/internal-session/)
  assert.match(JSON.stringify(batch),/正文20甲/)
})

test('只读工具能按成员访问本人的长笔记，跨页能恢复原文，其余成员连标题都不可见', t => {
  const {b,root} = team(t)
  const own = join(root,'memory/members/M02/memory.md')
  appendFileSync(own,'自己的笔记'+'🌱'.repeat(8500)+'末行')
  appendFileSync(join(root,'memory/members/M01/memory.md'),'伙伴专属笔记')
  const docs = captureMemory(root,'M02')
  const first = lookupContext(b,docs,{kind:'read',refs:['self']}).items[0]
  assert.ok('text' in first && first.next)
  const last = lookupContext(b,docs,{kind:'read',refs:['self'],offset:first.next}).items[0]
  assert.ok('text' in last)
  assert.equal(first.text+last.text,docs.self.text)
  assert.equal(lookupContext(b,docs,{kind:'search',query:'伙伴专属笔记'}).items.length,0)
  assert.equal(lookupContext(b,docs,{kind:'read',refs:['M01/self','../M01/memory.md','constructor']}).items.length,0)
  for (const role of ['commander','partner','editor']) {
    const read = roleTools(role).find(t=>t.name==='read_context')!
    assert.throws(()=>read.toDecision({refs:['self'], member:'M01'}))
    assert.throws(()=>read.toDecision({refs:Array(9).fill('self')}))
  }
})

test('送达版本与当前状态分离，回查后并发变更、记忆修订和结果未知均有提示', t => {
  const {b,docs,source} = team(t)
  b.cards.push(card(7,'ready'))
  const before = projectBrief(source,docs)
  assert.equal(before.revisions.has('7'),false)
  const read = new Map([['7',1]])
  assert.equal(projectBrief(source,docs,read).revisions.get('7'),1)
  docs.knowledge.revision = 'changed'
  b.cards[0].rev++
  b.cards[0].receipts = [{id:'r7', resource:'test', capability:'verify', at:'t', role:'other', member:'M03',
    status:'failed', code:'outcome_unknown'}]
  const next = projectBrief(source,docs,read,before.marks)
  const data = JSON.parse(next.payload)
  assert.deepEqual(data.readChanged,['card:7'])
  assert.deepEqual(data.memoryChanged,['knowledge'])
  assert.ok(data.alerts.some((r:{code:string})=>r.code==='outcome_unknown'))
  assert.equal(next.revisions.has('7'),false)
})

test('真实回执只在当前工具历史中保留一次，历史滚出后由当前卡片恢复', () => {
  const receipt = {id:'r7',output:'只读一次'}
  const payload = JSON.stringify({cards:[{receipts:[receipt]}]})
  const history = [{calls:[{name:'use_resource',id:'a',arguments:'{}'}],
    results:[{id:'a',content:JSON.stringify({ok:true,result:receipt})}]}]
  const next = nativeContext(payload,history)
  assert.doesNotMatch(next.payload,/只读一次/)
  assert.match(JSON.stringify(next.history),/只读一次/)
  assert.equal(nativeContext(payload,[]).payload,payload)
})

test('未返回缓存数据与明确零命中分开处理', () => {
  const b = emptyBoard()
  b.resources = { grants:[],ledger:[{id:'1',role:'partner',member:'M01',resource:'llm',at:'t',day:'d',
    capability:'work',status:'ok',code:'ok',units:1,usage:{input:10,output:2}}] }
  assert.equal(contextUsage(b).uncached,null)
  b.resources.ledger[0].usage!.cached = 0
  assert.equal(contextUsage(b).uncached,10)
  assert.equal(contextUsage(b).total,12)
})

test('已验收的关联任务保留真实执行结果，伙伴核对时可直接看到回执，合并交付不单独消除', async t => {
  const {handIn} = await import('../src/wake.ts')
  const {b,docs,source} = team(t)
  const goal = card(4,'done')
  goal.kind = 'suggestion'
  const child = card(6,'done')
  child.goal = 4
  child.receipts = [{id:'r6',resource:'sample',capability:'check',at:'t',role:'other',member:'M03',
    status:'ok',code:'ok',output:'最终回执原文'}]
  b.cards.push(goal,child)
  const data = JSON.parse(projectBrief({...source,role:'partner'},docs).payload)
  assert.equal(data.cards.find((c:{id:number})=>c.id===6).receipts[0].output,'最终回执原文')
  handIn(b,'other',6,123)
  assert.equal(b.inbox[0].reviewCard,6)
  handIn(b,'other',7,124)
  assert.equal(b.inbox[0].count,2)
  assert.equal(b.inbox[0].reviewCard,undefined)
})

test('共享查询按目标岗位生效，查询私有笔记或过往调用只返回许可的公开资料', t=>{
  const { b, docs, source } = team(t)
  docs.self.text += '\n个人想法入库'
  docs.knowledge.text += '\n组织意见入库'
  source.memory.learning.sharing.push({rule:'R3',phase:'试行',to:'editor',scope:'memory',query:'入库'})
  const render = (role:string) => JSON.parse(projectBrief({...source,role},docs,undefined,undefined,b).payload)
  assert.equal(render('commander').directory.shared,undefined)
  const shared = render('editor').directory.shared
  assert.ok(shared.items[0].matches.some((m:{ref:string})=>m.ref==='knowledge'))
  assert.doesNotMatch(JSON.stringify(shared),/个人想法|self/)
  const aggregate = lookupContext(b,docs,{kind:'read',refs:['usage']})
  assert.equal(aggregate.items[0].ref,'usage')
})

test('追问只给伙伴补入最近两次成对的问答，普通岗位不会收到过往答复', t => {
  const {b,source,docs} = team(t)
  for (let id=1; id<=5; id++) {
    const c = card(id, id===5 ? 'ready' : 'done')
    c.role = 'partner'
    c.notes[0].by = 'human'
    c.notes[0].text = '问题'+id
    if (id<5) c.notes.push({by:'M01',at:c.notes[0].at,action:'reply',text:'对应答复'+id})
    b.cards.push(c)
  }
  const view = projectBrief({...source, role:'partner'},docs)
  assert.match(view.payload, /对应答复3/)
  assert.match(view.payload, /对应答复4/)
  assert.doesNotMatch(view.payload, /对应答复[12]/)
  assert.doesNotMatch(projectBrief(source,docs).payload, /对应答复/)
})
