import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { change } from '../src/board.ts'
import { stagePublication, type Channel } from '../src/communication.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { nativeInstructions } from '../src/role-tools.ts'
import { principles } from '../survival/foundation.mjs'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'
import { feishu, privateMessage } from '../communication/feishu.ts'
import { deliver, monitor, pair, receive, status, testMessage, unpair } from '../communication/gateway.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'

const page = 'local:memory'
const account = 'sample:app'
const at = Date.now()
const peer = 'private-owner'
function fixture(t: TestContext, bind = true) {
  const dir = mkdtempSync(join(tmpdir(), 'walle-channel-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = freshProject(dir)
  const sent: string[] = []
  const channel: Channel = {
    account, async connect() {}, close() {},
    async send(to, text) { assert.equal(to, peer); sent.push(text) },
  }
  const input = (id: string, text: string, from = peer, now = at) =>
    receive(root, page, account, { peer: from, id, text }, now)
  if (bind) input('setup', pair(root, account, at))
  async function drain() {
    for (let n = 0; n < 20; n++) {
      const result = await deliver(root, channel)
      if (result === 'idle') return sent.splice(0)
      assert.equal(result, 'sent')
    }
    throw Error('队列未清空')
  }
  return { root, input, channel, drain, read: () => transact(root, page, b => b) }
}

test('绑定仅限有效口令、同一应用及原用户。重放不唤醒，暂停和解绑不泄露旧消息', async t => {
  const { root, drain, input, read } = fixture(t, false)
  transact(root, page, b => stagePublication(b, { kind: 'report', text: '旧报告' }))
  const expired = pair(root, account, at-600_000)
  input('a', expired)
  const code = pair(root, account, at)
  receive(root, page, 'other', { peer, id: 'a', text: code }, at)
  input('a', '你好')
  assert.equal(status(root, account).bound, false)
  input('bind', code)
  assert.throws(() => pair(root, account))
  input('bind', code)
  input('x', '另一用户', 'wrong')
  assert.equal(read().cards.length, 0)
  assert.equal((await drain()).length, 1)
  input('m1', '今天如何')
  input('m1', '重投')
  assert.equal(read().cards.length, 1)
  assert.equal(read().inbox[0].role, 'partner')
  assert.ok(!JSON.stringify(read()).includes(peer))
  transact(root, page, b => change(b, ['pause'], at))
  input('m2', '不入板')
  assert.equal(read().cards.length, 1)
  assert.match((await drain())[1], /暂停/)
  testMessage(root, account)
  unpair(root)
  assert.equal(status(root,account).pending, 0)
  input('bind2', pair(root, account, at))
  transact(root, page, b => stagePublication(b, { kind: 'reply', card: 1, text: '旧答复' }))
  assert.equal((await drain()).length, 1)
})

test('Pi 原生私聊闭环，独立终端答复留在本地，主动汇报投递，基础原则只装载一次', async t => {
  const { root, input, drain, read } = fixture(t)
  const id = input('one', '有什么新进展')
  assert.equal(id, 1)
  const local = transact(root, page, b => change(b, ['feedback', '终端问题'], at)) as { id:number }
  for (const role of ['partner','commander','worker']) {
    const prompt = nativeInstructions(root, role)
    for (const motto of principles) assert.equal(prompt.split(motto).length, 2)
  }
  const calls = [['reply',{card:1,text:'已确认'}], ['reply',{card:local.id,text:'终端答复'}],
    ['publish_report',{text:'有新进展',end_turn:true}]] as const
  let request = ''
  const model = createChatAdapter({ WALLE_CHAT_MODEL: 'offline', WALLE_CHAT_URL: 'https://example.invalid/chat' },
    async (_, options) => {
      request = String(options?.body)
      return Response.json({ choices: [{ finish_reason:'tool_calls', message: { content:null,
        tool_calls: calls.map(([name,args], i) => ({ type:'function', id:'call'+i,
          function:{ name, arguments:JSON.stringify(args) } })) } }] })
    })
  const out = await workSweep({ root, page, start:false, resources:createRegistry({model}), now:()=>at })
  assert.equal(out.requests,1)
  for (const motto of principles) assert.equal(request.split(motto).length, 2)
  assert.ok(!request.includes(peer))
  assert.deepEqual(read().cards.map(c => c.stage), ['done','done'])
  assert.deepEqual((await drain()).slice(2), ['【伙伴答复 #1】\n已确认','【伙伴汇报】\n有新进展'])
  assert.ok(read().activity?.some(r => r.report === '终端答复'))
})

test('回滚不投递。失败退避与发送租约跨连接有效，重投沿用 UUID，长消息按码点拆分', async t => {
  const {root,channel,drain} = fixture(t)
  await drain()
  assert.throws(() => transact(root,page,b=>{
    stagePublication(b,{kind:'report',text:'失败'})
    throw Error('rollback')
  }))
  assert.equal(status(root,account).pending,0)
  testMessage(root,account)
  const keys: string[] = []
  const attempt = { ...channel, async send(_to:string,_body:string,uuid:string){
    keys.push(uuid)
    if (keys.length===1) throw Error('网络中断')
  } }
  assert.deepEqual(await Promise.all([deliver(root,attempt,at), deliver(root,attempt,at)]), ['retry','idle'])
  assert.equal(await deliver(root,channel,at+100),'idle')
  assert.equal(await deliver(root,attempt,at+5000),'sent')
  assert.equal(keys[0],keys[1])
  const text = '🌳'.repeat(4000)
  transact(root,page,b=>stagePublication(b,{kind:'report',text}))
  const parts = await drain()
  assert.equal(parts.length,2)
  assert.equal(parts.map(s=>s.slice(6)).join(''),'【伙伴汇报】\n'+text)
})

test('无需模型即可通知额度、岗位失败、回退或工作服务异常，持续故障不重复发送', async t => {
  const { root, drain, read } = fixture(t)
  await drain()
  const reg = createRegistry({env:{WALLE_CHAT_DAILY_LIMIT:'1'}})
  transact(root, page, b => {
    b.budget={day:new Date(at+8*3600_000).toISOString().slice(0,10), calls:1}
    change(b,['wake','partner'],at)
    b.inbox[0].workError={count:1,reason:'private-error',at}
    b.inbox[0].cause='repair:host'
  })
  for (let n=0;n<3;n++) monitor(root,account,reg,'1',at)
  const sent = await drain()
  assert.equal(sent.length,4)
  assert.doesNotMatch(sent.join(''),/private-error/)
  assert.equal(read().budget?.calls,1)
  monitor(root,account,reg,undefined,at)
  monitor(root,account,reg,'2',at)
  assert.equal((await drain()).length,1)
})

test('飞书仅收真人单聊，按绑定 open_id 主动发信，发送失败不会当作成功', async () => {
  const event = { app_id:'a', sender:{sender_id:{open_id:'ou_me'},sender_type:'user',tenant_key:'tenant'},
    message:{message_id:'m1',chat_type:'p2p',message_type:'text',content:'{"text":"hello"}'} }
  assert.equal(privateMessage('b',event),undefined)
  assert.equal(privateMessage('a',{...event,message:{...event.message,chat_type:'group'}}),undefined)
  assert.equal(privateMessage('a',{...event,sender:{...event.sender,sender_type:'app'}}),undefined)
  assert.equal(privateMessage('a',{...event,message:{...event.message,content:'{'}}),undefined)
  const input = privateMessage('a',event)!
  let sent: unknown
  let code=1
  const sdk = Promise.resolve({
    Client: class { im={message:{create:async(data:unknown)=>{sent=data;return {code,data:{message_id:'id'}}}}} },
    EventDispatcher: class { register(h:Record<string,Function>){return h} },
    WSClient: class { async start({eventDispatcher}:{eventDispatcher:Record<string,Function>}){
      await eventDispatcher['im.message.receive_v1'](event)
    } },
  })
  const channel = await feishu({appId:'a',appSecret:'test'},sdk)
  let message
  await channel.connect(e=>{message=e})
  assert.deepEqual(message,input)
  await assert.rejects(channel.send(input.peer,'报告','abc'))
  code=0
  await channel.send(input.peer,'报告','abc')
  assert.deepEqual(sent,{params:{receive_id_type:'open_id'},data:{receive_id:'ou_me',msg_type:'text',content:'{"text":"报告"}',uuid:'abc'}})
})
