import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pair, receive } from '../communication/gateway.ts'
import { change, emptyBoard } from '../src/board.ts'
import { containsCredential } from '../src/communication.ts'
import { transact } from '../src/store.ts'

test('公开的变量名、配额、SOP 样例和占位符能交给伙伴，常见凭据误贴被拦截',()=>{
  const samples = [
    'SEARCH_API_KEY=fake-secret',
    '配置如下\n  "api_key": "mock-secret"\n请收好',
    'curl -H "Authorization: Bearer mock1234"',
    'authorization Bearer demo-only-value',
    'https://example.invalid/page?access_token=testing000',
    'https://example.invalid/page?token=1234',
    '密码：mock123!',
    '误贴 sk-' + 'a'.repeat(18),
    '-----BEGIN PRIVATE KEY-----',
  ]
  for (const text of samples) assert.ok(containsCredential(text),text)
  const guide = [
    '请试用搜索工具，密钥：SEARCH_API_KEY，Token: 4000。',
    '环境变量 {"env":["SEARCH_API_KEY"]}，密钥由部署人保管。',
    '可先按 SOP 验证，Authorization: Bearer <token>',
    'SEARCH_API_KEY=$SEARCH_API_KEY',
    'apiKey: process.env.SEARCH_API_KEY',
    'password: PASSWORD',
    '参考 https://example.invalid/docs?token=<token>',
  ].join('\n')
  assert.equal(containsCredential(guide),false)
  const b=emptyBoard()
  change(b,['feedback',guide],Date.now())
  assert.equal(b.cards[0].notes[0].text,guide)
})

test('直接命令提交反馈、启动说明和方向都在写入前拒绝，错误不回显原文',()=>{
  const b=emptyBoard()
  const text='another_API_KEY=mock-secret'
  for (const args of [['feedback',text], ['wake','partner',text], ['direction','方向','取舍',text,'边界','风险']]) {
    assert.throws(()=>change(b,args,Date.now()),(error:Error)=>{
      assert.match(error.message,/credential set/)
      assert.doesNotMatch(error.message,/mock-secret/)
      return true
    })
    assert.deepEqual(b,emptyBoard())
  }
})

test('飞书重复投递疑似凭据时，只保留一次无原文提示，不建卡、不唤醒',t=>{
  const root=mkdtempSync(join(tmpdir(),'walle-input-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const page='local:memory', account='demo', peer='sample'
  const input=(id:string,text:string)=>receive(root,page,account,{peer,id,text})
  input('bind',pair(root,account))
  input('message','Authorization: Bearer mock-secret')
  input('message','重投')
  transact(root,page,(b,db)=>{
    assert.deepEqual(b,emptyBoard())
    const messages=db.prepare('SELECT body FROM channel_outbox ORDER BY id').all()
    assert.equal(messages.length,2)
    assert.match(String(messages[1].body),/credential set/)
    assert.doesNotMatch(JSON.stringify(messages),/mock-secret/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM channel_inbox WHERE card IS NULL').get()!.n,1)
  })
  assert.equal(input('new','请使用名称为 SEARCH_API_KEY 的凭据'),1)
})
