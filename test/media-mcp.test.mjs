import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import {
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

test('MCP stdio, three simulated generations, async video recorded before manual status', async (t) => {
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
  writeFileSync(
    join(plugin, 'inference.mjs'),
    'export async function readInferenceModels(){return []}',
  )
  writeFileSync(
    join(home, '.config/magpie/plugin-auth.json'),
    JSON.stringify({ 'magpie-coze': { access: 'fake-only', accountId: 'test' } }),
  )
  writeFileSync(
    join(plugin, 'models.mjs'),
    "export const MODEL='magpie-coze'; export async function resolveProject(){return '123'}",
  )
  writeFileSync(
    join(plugin, 'cli.mjs'),
    `
 import {writeFileSync} from 'node:fs'
 export async function withCli(token,run){
   return run(async args=>{
    if(token!=='fake-only')throw Error('invalid test credential')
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
   if(init.headers.Authorization!=='Bearer fake-only')throw Error('not mocked')
   if(url.pathname.endsWith('/credit/balance'))return Response.json({code:0,data:{total_remain_normalized:globalThis.credits.toFixed(2)}})
   if(url.pathname.endsWith('/tasks')&&init.method==='POST'){
     appendFileSync(process.env.HOME+'/submits','1')
     return Response.json({id:'mock123'})
   }
   if(url.pathname.endsWith('/tasks/mock123')&&init.method==='GET'){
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
  const image = await call('image', { prompt: 'private-sample' })
  assert.equal(image.billing.estimatedSpent, 5)
  const speech = await call('speech', { text: 'private-voice' })
  assert.equal(speech.billing.estimatedSpent, 0.23)
  const task = await call('video_create', { prompt: 'private-clip' })
  assert.equal(task.billing.before, 94.77)
  await wait(15800)
  const rec = await call('credit_history', { taskId: task.taskId })
  assert.equal(rec.records[0].estimatedSpent, 20)
  const status = await call('video_status', { taskId: task.taskId })
  assert.equal(status.billing.after, 74.77)
  assert.equal(status.usageTokens, 500)
  assert.equal((await call('credit_history')).records.length, 3)
  assert.equal(readFileSync(join(home, 'submits'), 'utf8'), '1')
  assert(
    !readFileSync(
      join(home, '.local/share/magpie-coze-media/ledger/credits.sqlite'),
    ).includes('private-'),
  )
})
