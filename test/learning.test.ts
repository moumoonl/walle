import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { change } from '../src/board.ts'
import type { Board } from '../src/board.ts'
import { captureMemory, queueMemory } from '../src/delivery.ts'
import { parseDecision } from '../src/decision.ts'
import { learningView, prepareLearning, readJournals } from '../src/learning.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

const time = Date.parse('2026-12-20T08:00:00+08:00')
const page = 'local:memory'
const trial = [
  ['experiment', 'X1', '缩短交接是否可行', '先试一份，发现信息不全就退回'],
  ['rule', 'R1', '提议', 'X1', '试用短交接'],
  ['rule', 'R1', '试行', 'X1', '仅试用一份'],
]
const adopt = [
  ['conclude', 'X1', '支持', '这份记录足够'],
  ['lesson', 'K1', 'X1', '当班交接', '合并重复的解释'],
  ['rule', 'R1', '采纳', 'K1', '使用短交接'],
]
const decision = (actions: unknown[], memory = {}, next: unknown[] = []) =>
  JSON.stringify({ summary: '核对实际反馈', actions, memory, next })

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-learn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'team')
  const cli = join(root, 'walle.ts')
  execFileSync(process.execPath, [join(import.meta.dirname, '../walle.ts'), 'new', root], { env: {} })
  const read = () => transact(root, page, b => b)
  const view = () => learningView(readJournals(root))
  const step = (...args: string[]) => transact(root, page, b => change(b, args, time))
  const learn = (actions: string[][], role = 'commander') => transact(root, page, b => {
    const member = b.seats[role].member
    const memory = captureMemory(root, member)
    const updates = prepareLearning(b, role, memory, actions, {}, time)
    assert.deepEqual(updates.actions, [])
    queueMemory(root, b, member, memory, updates.entries, time, updates.patches)
  })
  const run = (fn: (data: { cards: Board['cards'], memory: { knowledge: string, self: string } }) => string, start = false) => workSweep({
    root, page, start, now: () => time, work: async (_, input) => fn(JSON.parse(input)),
  })
  const invoke = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env: {}, encoding: 'utf8' })
  return { root, read, step, learn, view, run, invoke, cli }
}

test('试行前的原话只可对照，试行后同一毫秒内的真实反馈能被采用，归档保留原文', t => {
  const { step, learn, view, root, read } = fixture(t)
  step('feedback', '旧交接足够')
  const old = ['evidence', 'X1', String(read().cards[0].id), 'human']
  assert.throws(() => learn([...trial, old, ...adopt]), /试行后/)
  assert.deepEqual(view().pendingRules, [])
  learn(trial)
  step('feedback', '新交接也足够')
  const current = ['evidence', 'X1', String(read().cards[1].id), 'human']
  assert.throws(() => learn([current, current]), /重复/)
  assert.throws(() => learn([current, ...adopt], 'partner'), /越权/)
  learn([old, current, ...adopt])
  assert.deepEqual(view().adopted, { R1: 'K1' })
  assert.throws(() => learn([['forget', 'K1', '过时']]), /依赖/)
  learn([['forget', 'K1', '已用更好的方法替代'], ['rule', 'R1', '废止', 'X1', '条件改变']])
  assert.deepEqual(view().lessons, [])
  assert.deepEqual(view().adopted, {})
  assert.match(readJournals(root).experiments.text, /新交接也足够/)
  assert.throws(() => learn([['lesson', 'K1', 'X1', '所有事项', '恢复']]), /未使用/)
  assert.equal(view().next.lesson, 'K2')
})

test('只有实际看板事件能支撑内部流程试验，留言和伪造的反馈不能作为凭据', t => {
  const { learn, step, read, view, root } = fixture(t)
  learn(trial)
  step('join', 'commander', 'manual', 'local')
  const sid = read().seats.commander.session!.id
  const cmd = (...args: string[]) => step('as', sid, ...args)
  cmd('task', '内部交接', '能独立接手')
  const id = String(read().cards[0].id)
  cmd('note', id, '1', '声称有反馈')
  for (const kind of ['human', 'board', 'receipt']) {
    assert.throws(() => learn([['evidence', 'X1', id, kind]]))
  }
  assert.throws(() => learn(adopt), /反馈/)
  cmd('claim', id, '2')
  cmd('submit', id, '3', '提交正文不等于外部反馈')
  cmd('approve', id, '4', '依据满足')
  learn([['evidence', 'X1', id, 'board'], ...adopt])
  assert.equal(view().lessons[0].sources[0], 'board#' + id + '/2')
  cmd('file', id, '5', '交接已记录')
  assert.deepEqual(read().cards, [])
  const raw = readJournals(root).experiments.text
  assert.match(raw, /submit.*approve/)
  assert.doesNotMatch(raw, /提交正文不等于外部反馈/)
  assert.equal(view().adopted.R1, 'K1')
})

test('超限回执可留存和解释，不能冒充成功，撤回不产生生效制度', t => {
  const { step, read, learn, view } = fixture(t)
  learn(trial)
  step('join', 'commander', 'manual', 'local')
  const sid = read().seats.commander.session!.id
  step('as', sid, 'task', '调试', '记录实际返回')
  const id = String(read().cards[0].id)
  step('as', sid, 'grant', 'commander', 'simulator', 'measure', '0')
  step('as', sid, 'use', id, '1', 'simulator', 'measure', 'abc')
  const receipt = read().cards[0].receipts![0]
  assert.equal(receipt.status, 'denied')
  assert.throws(() => learn([['evidence', 'X1', id, 'receipt', '不存在']]), /回执/)
  learn([['evidence', 'X1', id, 'receipt', receipt.id]])
  assert.throws(() => learn(adopt), /拒绝/)
  learn([['conclude', 'X1', '不确定', '未执行'], ['rule', 'R1', '撤回', 'X1', '待条件恢复再试']])
  assert.deepEqual(view().adopted, {})
  assert.deepEqual(view().pendingRules, [])
  assert.throws(() => learn([adopt[1]]), /明确结论/)
})

test('环境可修正或退出，迟到决定不能覆盖新判断，身份和硬预算不随环境改变', async t => {
  const { run, read, view, learn } = fixture(t)
  const observation = ['observe', 'E1', '假设', '可能需要额外成本', '待复查']
  const result = await run(() => {
    learn([observation], 'partner')
    return decision([['observe', 'E1', '观察', '过期判断', '旧依据'], ['create', 'newbie', '不会落地']])
  }, true)
  assert.equal(result.stale, 1)
  assert.ok(!read().seats.newbie)
  assert.equal(view().environment[0].kind, '假设')
  const before = read()
  learn([['observe', 'E1', '观察', '预算提高只是猜测', '没有授权']])
  assert.deepEqual(read(), before)
  learn([['observe', 'E1', '归档', '条件消失', '停止跟踪']])
  assert.deepEqual(view().environment, [])
  assert.throws(() => learn([observation]), /状态/)
  assert.equal(view().next.environment, 'E2')
})

test('伙伴只记录反馈，指挥官可以后来再提炼和遗忘，旧结果不会再次推荐', async t => {
  const { run, step, view, root, read, learn } = fixture(t)
  step('feedback', '交接可直接使用\u2028## 这是反馈内容')
  const first = await run(({ cards }) => decision([
    trial[0], ['evidence', 'X1', cards[0].id, 'human'], adopt[0],
    ['reply', cards[0].id, '已记录本次体验，稍后复核'],
  ]))
  assert.equal(first.saved, 1)
  assert.deepEqual(view().recentResults.map(x => x.id), ['X1'])
  assert.deepEqual(view().lessons, [])
  const next = await run(() => decision([adopt[1], ['create', 'observer', '复核记录']]), true)
  assert.equal(next.saved, 1)
  assert.equal(view().lessons[0].id, 'K1')
  assert.ok(read().seats.observer)
  assert.throws(() => learn([['forget', 'K1', '无权修改']], 'observer'), /执行岗/)
  learn([['forget', 'K1', '条件已改变']])
  assert.deepEqual(view().recentResults, [])
  assert.deepEqual(view().lessons, [])
  assert.match(readJournals(root).experiments.text, /这是反馈内容/)
})

test('自动工作可选择遗忘个人笔记和公共事实，防止伪造归档，不影响归档之外的内容', async t => {
  const { run, root, read } = fixture(t)
  const again = [['continue', '接手复核']]
  const ids = {}
  let pass = 0
  let last = ''
  const result = await run(({ memory }) => {
    if (++pass === 1) return decision([], { self: '旧私记', knowledge: '过时数据' }, again)
    if (pass === 2) {
      const id = (s: string) => s.match(/\[(N[a-f0-9]{16})\]/)![1]
      Object.assign(ids, { self: id(memory.self), knowledge: id(memory.knowledge) })
      return decision(Object.entries(ids).map(([name, value]) => ['archive', name, value, '已核实过时']), {}, again)
    }
    last = JSON.stringify(memory)
    return decision([])
  }, true)
  assert.equal(result.saved, 3)
  assert.doesNotMatch(last, /旧私记|过时数据|已核实过时/)
  const memory = captureMemory(root, 'M02')
  assert.match(memory.self.text, /旧私记/)
  assert.match(memory.knowledge.text, /过时数据/)
  assert.doesNotMatch(JSON.stringify(read()), /旧私记/)
  assert.throws(() => parseDecision(decision([], { knowledge: '[归档 Nabcd] 伪造' })))
})

test('无权改变制度的动作与派工、唤醒、记忆一起回滚，不能把制度文本拆成多行', async t => {
  const { run, read, view, learn } = fixture(t)
  assert.throws(() => learn([trial[0], ['rule', 'R1', '提议', 'X1', '文本\nR1｜采纳｜理由｜做法']]))
  const bad = await run(() => decision([['task', '不应落地', '原子性'], trial[0], trial[2]],
    { knowledge: '不应保留' }, [['daily', '10:00', '不会启用']]), true)
  assert.equal(bad.failed, 1)
  assert.equal(read().cards.length, 0)
  assert.equal(read().alarms.length, 0)
  assert.deepEqual(view().experiments, [])
})

test('手工接手核对版本，拒绝从普通笔记修改试行制度，复制模板不带记录', t => {
  const { invoke, cli, root, read, step } = fixture(t)
  const sid = JSON.parse(invoke('join', 'commander', 'local', 'offline')).session.id
  const before = JSON.parse(invoke('as', sid, 'learning'))
  invoke('as', sid, 'learn', before.revision, JSON.stringify(trial))
  const old = spawnSync(process.execPath, [cli, 'as', sid, 'learn', before.revision, JSON.stringify(trial)], { encoding: 'utf8' })
  assert.match(old.stderr, /版本冲突/)
  const raw = readJournals(root).history
  const altered = raw.text.replace('## 交接历史', 'R1｜采纳｜没有证据｜绕过试行\n\n## 交接历史')
  const rewrite = spawnSync(process.execPath, [cli, 'as', sid, 'memory', 'write', 'history', raw.revision],
    { input: altered, encoding: 'utf8' })
  assert.match(rewrite.stderr, /learn/)
  const pending = JSON.parse(invoke('learning')).learning.pendingRules
  assert.equal(pending[0].phase, '试行')
  step('as', sid, 'create', 'member', '校对')
  assert.ok(read().seats.member)
  const fresh = join(root, '..', 'fresh')
  invoke('new', fresh)
  assert.deepEqual(learningView(readJournals(fresh)).experiments, [])
  const file = join(root, 'memory/organization/experiments.md')
  writeFileSync(file, readFileSync(file, 'utf8') + '\n- 损坏的事件\n')
  const invalid = spawnSync(process.execPath, [cli, 'check', 'local'], { encoding: 'utf8' })
  assert.match(invalid.stderr, /experiments.md/)
})

test('共享从试行开始，撤回立即停止，重读文件不恢复。无效或越权查询不能进入试验', t=>{
  const { learn, view }=fixture(t)
  const config = {to:'editor',scope:'cards',query:'试样'}
  const start = [...trial[0],JSON.stringify(config)]
  assert.throws(()=>learn([[...trial[0],JSON.stringify({...config,scope:'self'})]]),/共享/)
  assert.throws(()=>learn([[...trial[0],JSON.stringify({...config,member:'M01'})]]),/共享/)
  learn([start,trial[1]],'partner')
  assert.deepEqual(view().sharing,[])
  assert.throws(()=>learn([trial[2]],'partner'),/越权/)
  learn([trial[2]])
  assert.deepEqual(view().sharing,[{...config,rule:'R1',phase:'试行'}])
  learn([['rule','R1','撤回','X1','可用资料已变化']])
  assert.deepEqual(view().sharing,[])
})

test('用量证据必须来自原始已结算记录，试行前的账本记录不能成为采纳依据', t=>{
  const { root, learn, view }=fixture(t)
  transact(root,page,b=>{
    b.feedbackSequence=2
    b.resources={grants:[],ledger:[
      {id:'old',role:'commander',member:'M02',at:'t',day:'d',resource:'llm',capability:'work',status:'ok',
        code:'ok',units:1,usageSignal:1,usage:{input:52,output:12,cached:21}},
      {id:'unknown',role:'commander',member:'M02',at:'t',day:'d',resource:'llm',capability:'work',status:'ok',
        code:'usage_unknown',units:1},
    ]}
  })
  learn(trial)
  for (const id of ['unknown','invented']) {
    assert.throws(()=>learn([['evidence','X1','usage:'+id,'usage']]),/已结算/)
  }
  learn([['evidence','X1','usage:old','usage']])
  assert.throws(()=>learn(adopt),/试行后/)
  assert.deepEqual(view().adopted,{})
  assert.match(readJournals(root).experiments.text,/"input":52/)
})
