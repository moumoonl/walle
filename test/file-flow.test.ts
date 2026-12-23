import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createChatAdapter } from '../adapters/llm/chat-compatible.ts'
import { freshProject } from '../examples/deepseek-live/session.ts'
import { createRegistry } from '../src/resources/registry.ts'
import { transact } from '../src/store.ts'
import { workSweep } from '../src/work.ts'

test('Pi 两个动态岗位通过工作区接力交付大 CSV 和二进制压缩包，正文不进入看板或模型', async t => {
  const dir=mkdtempSync(join(tmpdir(),'walle-file-flow-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root=freshProject(dir), page='local:memory'
  const paths=['批次 A/记录.csv','批次 A/记录.csv.gz']
  const report='复核/统计.json'
  const marker='ONLY_IN_THE_FILE_CONTENT_'
  function tool(id:string,guide:string,source:string) {
    const folder=join(root,'resources',id)
    mkdirSync(folder)
    writeFileSync(join(folder,'RESOURCE.md'),guide)
    writeFileSync(join(folder,'resource.json'),JSON.stringify({
      name:guide,command:process.execPath,files:true,args:['-e',
        "const fs=require('node:fs'),z=require('node:zlib'),hash=buf=>require('node:crypto').createHash('sha256').update(buf).digest('hex');"+
        "const {inputs,outputs}=JSON.parse(process.env.WALLE_FILES),text=fs.readFileSync(0,'utf8');"+source],
    }))
  }
  tool('exporter','生成 CSV 和压缩包',`
    if(text!=='导出') process.exit(2)
    const csv=Buffer.from(Array.from({length:32768},(_,i)=>'${marker}'+i+','+hash(String(i))).join('\\n'))
    fs.writeFileSync(outputs[0].file,csv)
    fs.writeFileSync(outputs[1].file,z.gzipSync(csv))
    process.stdout.write('已生成两份文件')
  `)
  tool('checker','核对压缩包并统计行数',`
    if(text!=='核对') process.exit(2)
    const [csv,gz]=inputs.map(item=>fs.readFileSync(item.file))
    if(!z.gunzipSync(gz).equals(csv)) process.exit(3)
    const rows=csv.toString().split('\\n').length
    fs.writeFileSync(outputs[0].file,JSON.stringify({rows,digest:hash(csv)}))
    process.stdout.write('核对一致，共'+rows+'行')
  `)

  const sequence:Record<string,number>={commander:0,producer:0,reviewer:0,partner:0}
  const wires:string[]=[]
  let id=0
  function call(...rows:[string,object][]) {
    const calls=rows.map(([name,args])=>({id:'f'+ ++id,type:'function',function:{name,arguments:JSON.stringify(args)}}))
    return Response.json({choices:[{finish_reason:rows.length?'tool_calls':'stop',
      message:rows.length?{content:null,tool_calls:calls}:{content:'结束'}}],usage:{prompt_tokens:70,completion_tokens:15}})
  }
  const model=createChatAdapter({WALLE_CHAT_MODEL:'offline',WALLE_CHAT_URL:'https://example.invalid/chat'},async (_,opts)=>{
    wires.push(String(opts?.body))
    const {messages}=JSON.parse(wires.at(-1)!)
    const view=JSON.parse(messages[1].content)
    const n=++sequence[view.role]
    const results=messages.filter((m:{role:string})=>m.role==='tool').map((m:{content:string})=>JSON.parse(m.content).result)
    const card=view.cards.find((c:{role:string,stage:string})=>view.role==='commander'?c.stage==='review':c.role===view.role)?.id
    if (view.role==='commander') {
      if (n===1) return call(['create_role',{role:'producer',duty:'导出数据'}],
        ['grant_resource',{role:'producer',resource:'exporter',capability:'run',limit:1}],
        ['create_task',{role:'producer',title:'生成数据',criteria:'交付原始 CSV 和压缩包',end_turn:true}])
      if (n===2) return call(['approve',{card,reason:'已收到两份文件的交付记录'}],
        ['create_role',{role:'reviewer',duty:'复核数据'}],
        ['grant_resource',{role:'reviewer',resource:'checker',capability:'run',limit:1}],
        ['create_task',{role:'reviewer',title:'复核',criteria:'核对文件并统计行数',dependsOn:[card],end_turn:true}])
      if (n===3) return call(['approve',{card,reason:'已取得核对回执'}],
        ['message_agent',{role:'partner',text:'请汇报复核结果',end_turn:true}])
    }
    if (view.role==='producer') {
      if (n===1) return call(['use_resource',{card,resource:'exporter',capability:'run',text:'导出',outputs:paths}])
      if (n===2) return call(['submit',{card,text:results.at(-1).outputs.map((f:{path:string})=>f.path).join('、'),end_turn:true}])
    }
    if (view.role==='reviewer') {
      if (n===1) return call(['load_tools',{names:['工作区']}])
      if (n===2) {
        // 从依赖卡读取上个岗位实际交付的路径，版本号由本席重新查询。
        const source=view.cards.find((c:{role:string})=>c.role==='producer')
        const [csv,archive]=source.notes.find((m:{action:string})=>m.action==='submit').text.split('、')
        return call(['workspace',{op:'stat',path:csv}],['workspace',{op:'stat',path:archive}])
      }
      if (n===3) {
        const inputs=results.slice(-2).map(({path,revision}:{path:string,revision:string})=>({path,revision}))
        return call(['use_resource',{card,resource:'checker',capability:'run',text:'核对',inputs,outputs:[report]}])
      }
      if (n===4) return call(['submit',{card,text:results.at(-1).output+'，见'+results.at(-1).outputs[0].path,end_turn:true}])
    }
    if (view.role==='partner') return call(['publish_report',{text:'已完成文件交接与复核。',end_turn:true}])
    return call()
  })
  const resources=createRegistry({root,model,tools:[]})
  const run=(start=false)=>workSweep({root,page,start,resources})
  for (let round=0;round<4;round++) {
    const out=await run(round===0)
    assert.deepEqual(transact(root,page,b=>b.toolLog?.filter(row=>!row.ok)),[])
    assert.equal(out.failed,0,JSON.stringify(out))
    if (!out.pending) break
  }
  assert.deepEqual(sequence,{commander:3,producer:2,reviewer:4,partner:1})
  assert.equal((await run()).requests,0)
  const board=transact(root,page,b=>b)
  assert.deepEqual(board.cards.map(c=>[c.role,c.stage]),[['producer','done'],['reviewer','done']])
  assert.equal(board.activity?.find(row=>row.role==='partner')?.report,'已完成文件交接与复核。')
  const [producer,reviewer]=board.cards.map(c=>c.receipts![0])
  const read=(path:string)=>readFileSync(join(root,'workspace',path))
  const ref=(path:string)=>{
    const data=read(path)
    return {path,bytes:data.length,revision:createHash('sha256').update(data).digest('hex')}
  }
  const expected=paths.map(ref)
  assert.ok(expected.every(file=>file.bytes>1024*1024))
  assert.ok(gunzipSync(read(paths[1])).equals(read(paths[0])))
  assert.deepEqual(JSON.parse(read(report).toString()),{rows:32768,digest:expected[0].revision})
  assert.deepEqual(producer.outputs,expected)
  assert.deepEqual(reviewer.inputs,expected)
  assert.deepEqual(reviewer.outputs,[ref(report)])
  assert.equal(reviewer.output,'核对一致，共32768行')
  const database=readFileSync(join(root,'.walle','board.sqlite'))
  for (const probe of [marker,...paths.map(path=>read(path).subarray(0,96).toString('base64'))]) {
    assert.ok(!database.includes(probe))
    assert.ok(wires.every(body=>!body.includes(probe)))
  }
  assert.ok(wires.every(body=>body.length<1024*1024))
})
