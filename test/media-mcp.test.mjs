import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  copyFileSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
  rmSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

test('MCP stdio: default and discovered models, single submissions and async video billing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'media-mcp-test-'))
  const app = join(home, 'app')
  const plugin = join(app, 'provider')
  mkdirSync(join(home, '.config/magpie'), { recursive: true })
  mkdirSync(plugin, { recursive: true })
  for (const name of ['server', 'tools', 'billing', 'coze', 'save', 'ledger']) {
    copyFileSync(
      new URL('../' + name + '.mjs', import.meta.url),
      join(app, name + '.mjs'),
    )
  }
  symlinkSync(
    fileURLToPath(new URL('../node_modules', import.meta.url)),
    join(app, 'node_modules'),
    'junction',
  )
  for (const name of ['media', 'home', 'references', 'notify']) {
    copyFileSync(new URL('../provider/' + name + '.mjs', import.meta.url), join(plugin, name + '.mjs'))
  }
  writeFileSync(
    join(home, '.config/magpie/plugin-auth.json'),
    JSON.stringify({ 'magpie-coze': { access: 'fake-only', accountId: 'test' } }),
  )
  writeFileSync(
    join(plugin, 'models.mjs'),
    `export const MODEL='magpie-coze'
     export async function resolveProject(){return '123'}
     export async function resolveBillingProject(){return '456'}
     export async function modelInventory(){return {projectId:'123',media:{image:[{id:'image-v2'}],video:[{id:'video-v2'}]}}}`,
  )
  writeFileSync(
    join(plugin, 'cli.mjs'),
    `
 import {writeFileSync,readFileSync,appendFileSync} from 'node:fs'
 export async function withCli(token,run){
   return run(async args=>{
    if(token!=='fake-only')throw Error('invalid test credential')
    if(args[0]==='file'&&args[1]==='upload'){
      if(args[2].includes('private-')||readFileSync(args[2])[0]!==137)throw Error('unsafe file')
      appendFileSync(process.env.HOME+'/uploads','1')
      return {file_url:'https://example.com/frame.png?private-signature'}
    }
    const file=args[1]==='audio'?'sample.mp3':'image.png'
    globalThis.credits-=args[1]==='audio'?0.23:5
    writeFileSync(args[args.indexOf('--output-path')+1]+'/'+file,'fake')
    return {}
   })
 }`,
  )
  const intercept = join(home, 'mock.mjs')
  writeFileSync(
    intercept,
    `
 import {appendFileSync} from 'node:fs'
 globalThis.credits=100
 globalThis.fetch=async (url,init)=>{
   url=new URL(url)
   if(url.hostname==='media.coze.invalid'){
     globalThis.credits-=2
     return new Response(new Uint8Array([137,80,78,71,13,10,26,10]),{headers:{'content-type':'image/png'}})
   }
   if(init.headers.Authorization!=='Bearer fake-only')throw Error('not mocked')
   if(url.pathname.endsWith('/agent/list'))return Response.json({data:{agents:[
     {agent_id:'other',is_main:false,main_session_id:'111'},
     {agent_id:'main',is_main:true,main_session_id:'456'},
   ]}})
   if(url.pathname.endsWith('/credit/balance'))return Response.json({code:0,data:{total_remain_normalized:globalThis.credits.toFixed(2)}})
   if(url.pathname.endsWith('/video/gen_resource_async')){
     const body=JSON.parse(init.body)
     const request=body.image_operation_req_payload?.operation_request
     const payload=request?.generate_payload
     if(body.project_id!=='456'||body.gen_resource_type!==10||request?.operation_type!==1)throw Error('wrong image task')
     if(payload?.model!=='image-v2'||!['private-sample','private-photo'].includes(payload?.prompt)||
       payload?.size!=='2K'||payload?.ratio!=='1:1'||payload?.count!==1)throw Error('wrong image request')
     if(payload.prompt==='private-photo'&&payload.reference_urls?.[0]!=='https://example.com/frame.png?private-signature')
       throw Error('wrong image references')
     appendFileSync(process.env.HOME+'/images','1')
     return Response.json({code:0,data:{gen_resource_task_id:'image-task'}})
   }
   if(url.pathname.endsWith('/video/query_gen_resource_status')){
     if(JSON.parse(init.body).gen_resource_task_id!=='image-task')throw Error('wrong image task id')
     return Response.json({code:0,data:{status:3,image_operation_resp_payload:{operation_result:{
       status:0,artifacts:[{file_url:'https://media.coze.invalid/image.png'}],
     }}}})
   }
   if(url.pathname.endsWith('/tasks')&&init.method==='POST'){
     if(url.searchParams.get('project_id')!=='456'||init.headers['X-Coze-Project-Id'])throw Error('wrong video project')
     if(init.headers['x-request-from-coze-cli']!=='1')throw Error('missing video client header')
     appendFileSync(process.env.HOME+'/submits','1')
     const model=JSON.parse(init.body).model
     if(model==='video-v2'){
       const [,first,last]=JSON.parse(init.body).content
       if(first?.role!=='first_frame'||last?.role!=='last_frame'||
          first.image_url.url!=='https://example.com/frame.png?private-signature'||
          last.image_url.url!==first.image_url.url)throw Error('wrong video references')
     }
     return Response.json({id:model==='video-v2'?'new-video':'mock123',model})
   }
   if(url.pathname.endsWith('/tasks/mock123')&&init.method==='GET'){
     if(url.searchParams.get('project_id')!=='456'||init.headers['X-Coze-Project-Id'])throw Error('wrong status project')
     globalThis.credits=74.77
     return Response.json({id:'mock123',status:'succeeded',model:'mock',usage:{total_tokens:500}})
   }
   throw Error('No network allowed')
 }`,
  )
  const client = new Client({ name: 'media-test', version: '1' })
  t.after(async () => {
    await client.close()
    rmSync(home, { recursive: true, force: true })
  })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['--import', intercept, join(app, 'server.mjs')],
      env: { HOME: home, MAGPIE_CONFIG_DIR: join(home, '.config/magpie') },
    }),
  )
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    assert(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  const cold = await call('credit_estimate', { kind: 'image' })
  assert.equal(cold.estimatedCredits, null)
  assert.equal(cold.model, 'image-v2')
  assert.equal((await call('credit_history')).records.length, 0)
  const image = await call('image', { prompt: 'private-sample' })
  assert.equal((await call('credit_estimate', { kind: 'image', model: 'image-v2' })).estimatedCredits, 2)
  assert.equal((await call('credit_estimate', { kind: 'image', size: '1.5K' })).samples, 0)
  assert.equal(image.reportedModel, 'image-v2')
  assert.equal(image.billing.estimatedSpent, 2)
  const speech = await call('speech', { text: 'private-voice' })
  assert.equal(speech.billing.estimatedSpent, 0.23)
  assert.equal((await call('credit_estimate', { kind: 'speech', characters: 13 })).estimatedCredits, 0.23)
  const task = await call('video_create', { prompt: 'private-clip', notify: false })
  assert.equal(task.notification, 'off')
  assert.equal(task.billing.before, 97.77)
  await wait(15800)
  const rec = await call('credit_history', { taskId: task.taskId })
  assert.equal(rec.records[0].estimatedSpent, 23)
  assert.equal((await call('credit_estimate', { kind: 'video' })).estimatedCredits, 23)
  assert.equal((await call('credit_estimate', { kind: 'video', audio: true })).samples, 0)
  const status = await call('video_status', { taskId: task.taskId })
  assert.equal(status.billing.after, 74.77)
  assert.equal(status.usageTokens, 500)
  assert.equal((await call('credit_history')).records.length, 3)
  assert.equal(readFileSync(join(home, 'submits'), 'utf8'), '1')
  const rejected = await client.callTool({ name: 'video_create', arguments: { model: 'image-v2', prompt: 'test' } })
  assert.equal(rejected.isError, true)
  assert.match(rejected.content[0].text, /尚未提交/)
  assert.equal((await call('credit_history')).records.length, 3)
  const local = join(home,'private-photo.png')
  writeFileSync(local, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63606060000000040001f61738550000000049454e44ae426082','hex'))
  const args = { prompt: 'private-photo', model: 'image-v2', images: [local] }
  const denied = await client.callTool({ name: 'image', arguments: args })
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /allowUpload/)
  assert.equal(existsSync(join(home, 'uploads')), false)
  const picture = await call('image', { ...args, allowUpload: true })
  assert.equal(picture.reportedModel, 'image-v2')
  assert.equal(picture.billing.model, 'image-v2')
  assert.equal(picture.billing.estimatedSpent, 2)
  assert.equal(readFileSync(picture.files[0]).length, 8)
  assert.equal(readFileSync(join(home, 'images'), 'utf8'), '11')
  const extra = await call('video_create', { prompt: 'private-video', model: 'video-v2',
    firstFrame: local, lastFrame: local, allowUpload: true })
  assert.equal(readFileSync(join(home, 'uploads'), 'utf8'), '11')
  assert.equal(extra.taskId, 'new-video')
  assert.equal(extra.reportedModel, 'video-v2')
  assert.equal(extra.billing.model, 'video-v2')
  assert.equal(readFileSync(join(home, 'submits'), 'utf8'), '11')
  assert(
    !readFileSync(
      join(home, '.local/share/magpie-coze-media/ledger/credits.sqlite'),
    ).includes('private-'),
  )
})
