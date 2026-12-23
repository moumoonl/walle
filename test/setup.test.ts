import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { type Board } from '../src/board.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { schedule } from '../src/wake.ts'
import { workSweep } from '../src/work.ts'

const page = 'local:memory'
const answers = ['帮助新人独立配置', '实际完成率', '旧文档', '每周试用反馈', '隔离目录', '禁止发布', '错误指引', '汇报实测变化']
const modelEnv = { WALLE_CHAT_MODEL: 'offline', WALLE_CHAT_URL: 'https://example.invalid/chat', WALLE_CHAT_KEY: 'fake-secret-for-test' }

function team(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'walle-setup-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'team')
  function run(args: string[], lines: string[] = [], env = {}, flags: string[] = []) {
    const file = args[0] === 'new' ? join(import.meta.dirname, '../walle.ts') : join(root, 'walle.ts')
    const result = spawnSync(process.execPath, [...flags, file, ...args], {
      cwd: parent, env, encoding: 'utf8', input: lines.length ? lines.join('\n') + '\n' : '',
    })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  assert.match(run(['new', root]), /setup/)
  const edit = <T>(fn: (b: Board) => T) => transact(root, page, fn)
  return { root, run, edit, read: () => edit(b => b) }
}

test('空白模板可离线核对资源、暂缓或取消，不创建任务或计划', t => {
  const { root, run } = team(t)
  const status = run(['setup', '--check'], [], { ...modelEnv, WALLE_CHAT_DAILY_LIMIT: '5' })
  assert.match(status, /未验证鉴权/)
  assert.match(status, /5\/5/)
  assert.doesNotMatch(status, /fake-secret|example\.invalid/)
  assert.match(run(['setup'], ['目标', '', '?', '/quit']), /尚未配置可用的模型/)
  assert.match(run(['setup'], ['中途结束']), /未更改/)
  assert.match(run(['setup'], [...answers, '25:30', '09:00', 'n']), /00:00 到 23:59[\s\S]*未更改/)
  assert.equal(existsSync(join(root, '.walle')), false)
})

test('VPS 引导和检查共用外置配置，确认后提示继续加载且不泄露密钥', t => {
  const { root, run, read } = team(t)
  const file = join(root, '..', 'walle.env')
  writeFileSync(file, Object.entries({ ...modelEnv, WALLE_CHAT_DAILY_LIMIT: '6', WALLE_MAX_WORKERS: '2' })
    .map(([key, value]) => key + '=' + value).join('\n'), { mode: 0o600 })
  const flags = ['--env-file=' + file]
  const out = run(['setup'], [...answers, '18:30', 'y'], {}, flags)
  const check = run(['setup', '--check'], [], {}, flags)
  assert.match(out, /相同的 --env-file/)
  assert.match(check, /每天 18:30/)
  assert.match(check, /6\/6，动态岗位并发上限 2/)
  assert.doesNotMatch(out + check + JSON.stringify(read()), /fake-secret/)
  assert.equal(read().budget, undefined)
})

test('确认后原子更新方向与日程，重复确认不重发，修改不覆盖其他提醒或扩展字段', t => {
  const { run, edit, read } = team(t)
  const preview = run(['setup'], [modelEnv.WALLE_CHAT_KEY, ...answers, '09:00', '确认'], modelEnv)
  assert.doesNotMatch(preview, /fake-secret/)
  assert.match(preview, /移除密钥/)
  const b = read()
  assert.equal(b.direction?.environment, answers[4])
  assert.equal(b.inbox[0].role, 'partner')
  assert.equal(b.budget, undefined)
  assert.equal(b.alarms.length, 1)
  const reuse = answers.map(() => '')
  run(['setup'], [...reuse, '', 'y'])
  assert.deepEqual(read(), b)
  const other = edit(board => schedule(board, 'partner', ['daily', '10:00', '其他工作'], Date.now(), []))
  run(['setup'], [...reuse, '11:30', 'y'])
  assert.match(run(['setup', '--check']), /每天 11:30/)
  assert.equal(read().alarms.length, 2)
  run(['direction', '新目标', '新取舍', '新材料', '新边界', '新风险'])
  assert.equal(read().direction?.feedback, answers[3])
  run(['setup'], [...reuse, 'off', 'y'])
  assert.deepEqual(read().alarms, [other])
  assert.equal(read().direction?.goal, '新目标')
  assert.match(run(['brief', 'commander']), /每周试用反馈/)
})

test('按需咨询使用共享额度，不发送其他材料，不代替人确认方案', t => {
  const { root, run, read } = team(t)
  const mock = join(root, 'mock.mjs')
  writeFileSync(mock, `globalThis.fetch = async (_, options) => {
    const body = JSON.parse(options.body)
    const data = JSON.parse(body.messages[1].content)
    if (body.tools || data.topic !== '反馈来源' || data.question !== '怎样验证' || data.goal !== '帮助新人独立配置' ||
        /fake-secret|不可发送/.test(options.body)) throw Error()
    return Response.json({choices:[{message:{content:'邀请一名新人独立试用'}}],usage:{prompt_tokens:20,completion_tokens:10}})
  }`)
  const out = run(['setup'], [answers[0], answers[1], '不可发送', '? 怎样验证', '?', '/quit'],
    { ...modelEnv, WALLE_CHAT_DAILY_LIMIT: '1' }, ['--import', mock])
  assert.match(out, /邀请一名新人独立试用/)
  assert.match(out, /不允许咨询/)
  const b = read()
  assert.equal(b.budget?.calls, 1)
  assert.equal(b.resources?.ledger[0].role, 'partner')
  assert.equal(b.resources?.ledger[0].status, 'ok')
  assert.equal(b.direction, undefined)
  assert.deepEqual(b.inbox, [])
  assert.doesNotMatch(JSON.stringify(b), /不可发送|邀请一名新人|fake-secret/)
})

test('伙伴从引导接手并向指挥官提议，跨日恢复后通过 Pi 工具汇报一次', async t => {
  const { root, run, read } = team(t)
  run(['setup'], [...answers, '09:00', 'y'])
  const seen: { role: string, direction: Board['direction'] }[] = []
  const model = createChatAdapter(modelEnv, async (_, options) => {
    const { messages } = JSON.parse(String(options?.body))
    const data = JSON.parse(messages[1].content)
    seen.push(data)
    if (data.role === 'commander') return Response.json({ choices: [{ message: { content: '已接收' } }] })
    const report = data.inbox.some((n: { cause: string }) => n.cause.includes('每日'))
    const name = report ? 'publish_report' : 'propose_goal'
    const params = report ? { text: '暂未收到新反馈' } : { title: '核实完成率', criteria: '试用记录', reason: '需要基准' }
    const call = { type: 'function', id: 'one', function: { name, arguments: JSON.stringify({ ...params, end_turn: true }) } }
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }] })
  })
  const resources = createRegistry({ model })
  const sweep = (time: number) => workSweep({ root, page, resources, start: false, now: () => time })
  const b = read()
  const trigger = b.alarms[0].trigger
  assert.ok(trigger.kind === 'daily')
  const first = Date.parse(b.direction!.at)
  await sweep(first)
  assert.deepEqual(seen.map(s => s.role), ['partner', 'commander'])
  assert.ok(seen.every(s => s.direction?.feedback === answers[3]))
  const later = trigger.due + 3 * 86_400_000
  await sweep(later)
  assert.equal((await sweep(later)).requests, 0)
  assert.deepEqual(JSON.parse(run(['reports'])).map((r: { report: string }) => r.report), ['暂未收到新反馈'])
  assert.equal(read().alarms.length, 1)
})

test('新实例允许暂不补充任务限制，后来明确的要求在重设时继续保留', t => {
  const { run, read } = team(t)
  const out = run(['setup', '--first'], ['持续改善服务', '', '', '', '', '', 'y'])
  assert.match(out, /明确边界[\s\S]*不会自动设置工具权限或拦截操作/)
  assert.match(read().direction!.boundaries, /仍须遵守已有授权和禁令/)
  assert.deepEqual(read().resources?.grants ?? [], [])
  run(['setup', '--quick'], ['', '', '只用授权资料', '', 'y'])
  run(['setup'], [...answers.map(() => ''), '', 'y'])
  assert.equal(read().direction?.boundaries, '只用授权资料')
  assert.deepEqual(read().resources?.grants ?? [], [])
})

test('快速引导聚焦目标、资源、明确边界和报备，完整引导可深化，之后快捷调整保留细节', t => {
  const { run, read } = team(t)
  const draft = ['帮助新人', '试用记录', '不对外发布', '17:30']
  assert.match(run(['setup', '--quick'], [...draft, 'n']), /未更改/)
  assert.equal(read().direction, undefined)
  const out = run(['setup', '--quick'], [...draft, 'y'])
  assert.doesNotMatch(out, /有现在的基准/)
  assert.equal(read().direction?.goal, draft[0])
  assert.equal(read().direction?.resources, draft[1])
  assert.equal(read().direction?.boundaries, draft[2])
  assert.equal(read().alarms.length, 1)
  run(['setup'], ['', '看实测时间', '', '下周复核', '', '', '', '报告证据', '', 'y'])
  run(['setup', '--quick'], ['', '增加文档', '', '', 'y'])
  const b = read()
  assert.equal(b.direction?.value, '看实测时间')
  assert.equal(b.direction?.resources, '增加文档')
  assert.equal(b.direction?.feedback, '下周复核')
  assert.equal(b.direction?.reportFocus, '报告证据')
  assert.equal(b.alarms.length, 1)
  assert.equal(b.budget, undefined)
})

test('伙伴对话可查询当前约定并拦截误粘贴的 Key，不创建多余的反馈卡', t => {
  const { run, read } = team(t)
  run(['setup', '--quick'], ['新的长期目标', '', '不发布', '', 'y'])
  const output = run(['chat'], ['/direction', modelEnv.WALLE_CHAT_KEY, '/help', '/quit'], modelEnv)
  assert.match(output, /新的长期目标/)
  assert.match(output, /本条未发送/)
  assert.doesNotMatch(output, /fake-secret/)
  assert.equal(read().cards.length, 0)
  assert.equal(read().budget, undefined)
})

test('伙伴对话逐条关联回复，关闭输入后仍能收齐已经排队的答复', async t => {
  const { root, run, read } = team(t)
  const sid = JSON.parse(run(['join','partner','local','offline'])).session.id
  const child = spawn(process.execPath, [join(root, 'walle.ts'), 'chat'], { env: {}, timeout: 12_000 })
  const closed = once(child, 'close')
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stderr.on('data', data => { output += data })
  child.stdin.end('先谈目标\n再谈资源\n/quit\n')
  try {
    for (const topic of ['目标','资源']) {
      const deadline = Date.now()+5000
      const next = () => read().cards.find(c => c.stage==='ready' && c.role==='partner')
      while (!next() && Date.now()<deadline && child.exitCode===null) await sleep(30)
      const card = next()
      assert.ok(card && card.notes[0].text.includes(topic), output)
      run(['as',sid,'reply',String(card.id),String(card.rev),'回复'+topic])
    }
    assert.equal((await closed)[0], 0, output)
    assert.match(output, /伙伴 > 回复目标[\s\S]*伙伴 > 回复资源/)
  } finally {
    if (child.exitCode===null) child.kill()
    await closed
  }
})

test('首次对话可取消，确认后能直接调整预算和并发，不重复问目标', t => {
  const { run, read } = team(t)
  const first = ['改善指南', '手册', '试用记录', '禁止发布', '', '18:30']
  assert.match(run(['chat'], [...first, 'n']), /未更改/)
  assert.equal(read().operating, undefined)
  assert.equal(read().direction, undefined)
  const onboarding = run(['chat'], [...first, 'y', '/quit'])
  assert.doesNotMatch(onboarding, /每天愿意投入|填正整数或 off|每日最多请求次数/)
  assert.deepEqual(read().operating, { maxWorkers: 8 })
  assert.equal(JSON.parse(run(['resources'])).model.dailyLimit, null)
  const out = run(['chat'], ['/limits', '200000', '12', 'y', '/quit'])
  assert.match(out, /动态岗位并发上限 8/)
  assert.deepEqual(read().operating, { dailyTokens: 200000, maxWorkers: 12 })
  assert.equal(read().alarms.length, 1)
  assert.doesNotMatch(run(['chat'], ['/limits', 'off', '0', 'y', '/quit']), /第一次和伙伴/)
  assert.deepEqual(read().operating, { maxWorkers: 0 })
  assert.equal(read().direction?.goal, '改善指南')
  assert.equal(read().budget, undefined)
  assert.equal(read().cards.length, 0)
})

test('第九次咨询仍可执行，实测 Token 达标后暂停，离线调高后可继续', t => {
  const { run, read, root } = team(t)
  const mock = join(root, 'mock.mjs')
  writeFileSync(mock, `globalThis.fetch = async () => Response.json({
    choices:[{message:{content:'小步试验'}}],usage:{prompt_tokens:20,completion_tokens:10}
  })`)
  const consult = (count: number) => run(['limits'], [...Array(count).fill('?'), '/quit'], modelEnv, ['--import', mock])
  run(['chat'], ['改善指南', '手册', '试用', '禁止发布', '8', 'off', 'y', '/limits', '270', '8', 'y', '/quit'])
  assert.match(consult(10), /不允许咨询/)
  assert.equal(read().budget?.calls, 9)
  assert.equal(JSON.parse(run(['usage'])).today.tokens, 270)
  assert.match(run(['chat'], ['收到反馈了吗', '/limits', '500', '3', 'y', '/quit']), /反馈已排队/)
  assert.match(consult(1), /小步试验/)
  assert.equal(read().budget?.calls, 10)
  assert.equal(read().cards.length, 1)
})

test('首次约定按步展示，按需看用量，返回修改和报备快捷选择不调用模型', t => {
  const { run, read } = team(t)
  const cancel = run(['chat'], ['/quit'])
  assert.match(cancel, /首次约定\s+1 \/ 6[\s\S]*长期目标\s+必填/)
  assert.doesNotMatch(cancel, /今日已记录|动态岗位并发上限|费用硬限|余额缺失|\x1b/)
  assert.equal(cancel.match(/未更改/g)?.length, 1)
  const output = run(['chat'], [
    '旧目标', '/back', '新目标', '手册', '/status', '', '不发布', '3', '2',
    '5', '4', '6', '1', '1', '/back', 'Y', '/help', '/quit',
  ])
  assert.match(output, /当前用量 · 本地记录/)
  assert.match(output, /核对工作约定[\s\S]*每天 18:30[\s\S]*每天 09:00/)
  assert.match(output, /对话命令[\s\S]*\/setup/)
  assert.doesNotMatch(output, /\x1b/)
  const b = read()
  assert.equal(b.direction?.goal, '新目标')
  assert.equal(b.direction?.resources, '手册')
  assert.equal(b.direction?.feedback, '待确定')
  assert.equal(b.operating?.maxWorkers, 4)
  assert.equal(b.alarms.length, 1)
  const alarm = b.alarms[0].trigger
  assert.equal(alarm.kind, 'daily')
  assert.equal(alarm.clock, '09:00')
  assert.ok(alarm.due > 0)
  assert.equal(b.budget, undefined)
  assert.equal(b.cards.length, 0)
})

test('核对时可纠错，回车和 EOF 都不保存，启动摘要保留宿主硬限', t => {
  const { run, read } = team(t)
  const env = { ...modelEnv, WALLE_MAX_WORKERS: '3', WALLE_CHAT_DAILY_LIMIT: '7' }
  const draft = ['减少返工', '', '', '禁止发布', '9', '2', '0']
  const output = run(['setup', '--first'], [...draft, 'x', ''], env)
  assert.match(output, /并发硬上限 3[\s\S]*7 次请求[\s\S]*请输入 1 到 6[\s\S]*未更改/)
  assert.match(run(['chat'], [...draft, '5', '1'], env), /未更改/)
  assert.equal(read().direction, undefined)
  assert.equal(read().operating, undefined)
  run(['setup', '--first'], [...draft, 'y'], env)
  const launch = run(['setup', '--launch'], [], env)
  assert.match(launch, /启动后台[\s\S]*不设每日提醒[\s\S]*最多 2 个[\s\S]*7 次请求/)
  assert.doesNotMatch(launch, /fake-secret|今日已记录|工作目录/)
  assert.equal(read().alarms.length, 0)
})
