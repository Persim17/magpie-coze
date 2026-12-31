import assert from 'node:assert/strict'
import test from 'node:test'
import { directModels, modelInventory, resolveBillingProject, route } from '../provider/models.mjs'
import { inference } from '../provider/inference.mjs'
import { withMagpieAuth, check, video } from '../coze.mjs'
import { videoModels } from '../provider/media.mjs'

function fixture() {
  const requests = []
  const project = [{ name: 'cloud', display_name: 'Cloud' }]
  const native = [{ model_id: 'vision', input_types: [1, 2, 5], output_types: [1] }]
  const capabilities = [
    { capability_type: 'video_gen', available_models: [
      { model_name: 'new-video' }, { model_name: 'blocked', has_model_access: false },
    ] },
  ]
  const errors = {}
  const fetcher = async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1)
    requests.push(endpoint)
    if (errors[endpoint]) return Response.json({ msg: 'private' }, { status: errors[endpoint] })
    switch (endpoint) {
      case 'get_vibe_project': return Response.json({ data: { project_type: 1, space_id: '10' } })
      case 'model_list': return Response.json({ model_list: project })
      case 'list':
        if (url.includes('/agent/')) return Response.json({ agents: [
          { agent_id: 'other' }, { agent_id: 'primary', is_main: true },
        ] })
        return Response.json({ data: { model_info_list: native } })
      case 'get_multimodal_models':
        if (JSON.parse(init.body).claw_id !== 'primary') throw Error('wrong agent')
        return Response.json({ data: { capabilities } })
      case 'get_multimodal_model_catalog':
        if (JSON.parse(init.body).project_id !== '12') throw Error('wrong project')
        return Response.json({ data: { capabilities: [{
          capability_type: 'image_gen',
          models: [
            {
              model_name: 'new-image',
              display_name: 'Image',
              description: 'private',
              constraints: { image_generation: { supported_operations: ['GENERATE'] } },
            },
            { model_name: 'old-image', is_pending_offline: true },
          ],
        }] } })
      default: throw Error('unexpected request')
    }
  }
  return { project, native, errors, requests, capabilities, options: { projectId: '12', fetcher } }
}

test('discovery isolates accounts, deduplicates reads, refreshes models and excludes private metadata', async () => {
  const { project, native, options, requests } = fixture()
  const read = () => modelInventory('first', undefined, options)
  const [first, second] = await Promise.all([read(), read()])
  assert.deepEqual(first, second)
  assert.equal(requests.length, 6)
  assert.ok(!JSON.stringify(first).includes('private'))
  assert.deepEqual(first.chat.map(row => row.id), ['cloud', 'vision'])
  assert.deepEqual(first.media.image.map(row => row.id), ['new-image'])
  assert.equal(first.media.video.filter(row => row.source === 'account').length, 1)
  assert.equal(first.media.video[0].id, 'new-video')
  project.push({ name: 'new-chat' }, { name: 'new-renderer', model_type: 'video' })
  native.push({ model_id: 'new-art', output_types: [2] })
  assert.equal((await read()).chat.length, 2)
  assert.equal(requests.length, 6)
  assert.equal((await route('first', 'new-chat', undefined, options)).projectId, '12')
  const updated = await read()
  assert.equal(updated.chat.length, 3)
  assert.equal(updated.media.video[0].id, 'new-renderer')
  assert.equal(updated.media.image[0].id, 'new-art')
  assert.equal(updated.llmCount, 1)
  const other = await modelInventory('second', undefined, fixture().options)
  assert.equal(other.chat.length, 2)
  project.pop()
  project.pop()
  const fresh = await modelInventory('first', undefined, { ...options, refresh: true })
  assert.equal(fresh.chat.length, 2)
  assert.equal(fresh.media.video[0].id, 'new-video')
})

test('explicit projects stay isolated during concurrent catalogue refreshes', async () => {
  const projects = []
  const fetcher = async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1)
    if (endpoint === 'get_vibe_project')
      return Response.json({ project_info: { project_type: 1, space_id: '10' } })
    if (endpoint === 'model_list') {
      const { project_id: projectId } = JSON.parse(init.body)
      projects.push(projectId)
      await new Promise(resolve => setTimeout(resolve, projectId === '12' ? 15 : 5))
      return Response.json({
        model_list: [{ name: projectId === '12' ? 'project-twelve' : 'project-thirteen' }],
      })
    }
    if (endpoint === 'get_multimodal_model_catalog')
      return Response.json({ data: { capabilities: [] } })
    if (url.includes('/agent/')) return Response.json({ agents: [] })
    if (url.includes('/llm/models/list')) return Response.json({ data: { model_info_list: [] } })
    throw Error('unexpected request')
  }
  const options = projectId => ({ projectId, fetcher, refresh: true })
  const [twelve, thirteen] = await Promise.all([
    modelInventory('project-scope', undefined, options('12')),
    modelInventory('project-scope', undefined, options('13')),
  ])
  assert.deepEqual(twelve.chat.map(row => row.id), ['project-twelve'])
  assert.deepEqual(thirteen.chat.map(row => row.id), ['project-thirteen'])
  assert.deepEqual(projects.sort(), ['12', '13'])
  const cached = await modelInventory('project-scope', undefined, {
    projectId: '12', fetcher, refresh: false,
  })
  assert.deepEqual(cached.chat.map(row => row.id), ['project-twelve'])
  assert.equal(projects.length, 2)
})

test('a transient outage retries once, keeps a scoped snapshot and honors a fresh denial', async () => {
  const { errors, requests, options } = fixture()
  await directModels('resilient', undefined, options)
  errors.model_list = 503
  const state = await modelInventory('resilient', undefined, { ...options, refresh: true })
  assert.equal(requests.filter(name => name === 'model_list').length, 3)
  assert.equal(state.chat.length, 2)
  assert.match(state.warnings[0], /缓存/)
  const other = await directModels('resilient', undefined, { ...options, projectId: '13' })
  assert.deepEqual([...other.keys()], ['vision'])
  errors.model_list = 403
  assert.deepEqual([...(await directModels('resilient', undefined, options)).keys()], ['vision'])
  errors.model_list = 401
  await assert.rejects(directModels('resilient', undefined, options), { status: 401 })
  assert.equal(requests.filter(name => name === 'model_list').length, 7)
})

test('optional capability lookup failure never invents media permission', async () => {
  const { options, errors, requests } = fixture()
  errors.get_multimodal_models = 429
  const state = await modelInventory('limited', undefined, options)
  assert.equal(requests.filter(name => name === 'get_multimodal_models').length, 1)
  assert.ok(state.media.video.every(item => item.source === 'builtin'))
  assert.equal(state.media.speech.length, 0)
  assert.match(state.warnings[0], /视频和语音目录/)
})

test('media billing project preserves wide integer IDs and is cached per project', async () => {
  const bodies = []
  let lookups = 0
  let billing = 0
  const spaceId = '764148611' + '2560824330'
  const billingId = '764148611' + '2560824331'
  const fetcher = async (url, init) => {
    const endpoint = new URL(url).pathname.split('/').at(-1)
    if (endpoint === 'get_vibe_project') {
      lookups++
      return new Response(
        '{"code":0,"data":{"project_info":{"project_type":1,"space_id":' + spaceId + '}}}',
        { headers: { 'content-type': 'application/json' } },
      )
    }
    if (endpoint === 'get_or_create_billing_project') {
      billing++
      bodies.push(init.body)
      return new Response(
        '{"code":0,"data":{"project_id":' + billingId + '}}',
        { headers: { 'content-type': 'application/json' } },
      )
    }
    throw Error('unexpected request')
  }
  const options = { projectId: '12', fetcher }
  assert.equal(await resolveBillingProject('wide-id', '12', undefined, options),
    billingId)
  assert.equal(await resolveBillingProject('wide-id', '12', undefined, options),
    billingId)
  assert.deepEqual(bodies, ['{"space_id":' + spaceId + '}'])
  assert.equal(lookups, 1)
  assert.equal(billing, 1)
})

test('check returns only public model metadata without generating content', async () => {
  const original = globalThis.fetch
  const fixed = process.env.COZE_PROJECT_ID
  const { options, requests } = fixture()
  try {
    process.env.COZE_PROJECT_ID = '12'
    globalThis.fetch = options.fetcher
    const response = await withMagpieAuth(async () => ({ access: 'mock-credential', accountId: 'demo' }), () => check({ refresh: true }))
    assert.equal(response.chat.length, 2)
    assert.equal(response.connected, true)
    assert.ok(!/mock-credential|projectId|primary|private/.test(JSON.stringify(response)))
    assert.equal(requests.length, 6)
  } finally {
    globalThis.fetch = original
    if (fixed == null) delete process.env.COZE_PROJECT_ID
    else process.env.COZE_PROJECT_ID = fixed
  }
})

test('silent upstream times out and no generation request is replayed', async () => {
  let cancelled = false
  let count = 0
  const fetcher = async () => {
    count++
    return new Response(new ReadableStream({ cancel() { cancelled = true } }), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  }
  await assert.rejects(inference({
    access: 'demo', body: { model: 'demo', messages: [] }, fetcher, idleMs: 25,
  }), { status: 504 })
  assert.equal(cancelled, true)
  assert.equal(count, 1)
})

test('native streaming withholds partial and unauthorized tool calls', async () => {
  for (const [name, args] of [['allowed', '{"incomplete":'], ['other', '{}']]) {
    const frame = { choices: [{
      delta: { tool_calls: [{ index: 0, function: { name, arguments: args } }] },
      finish_reason: 'tool_calls',
    }] }
    const raw = 'data: {"choices":[{"delta":{"content":\r\ndata: "hello"}}]}\r\n\r\n' +
      'data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n'
    const stream = await inference({
      access: 'demo',
      body: { model: 'demo', messages: [], stream: true, tools: [{ function: { name: 'allowed' } }] },
      fetcher: async () => new Response(raw, { headers: { 'content-type': 'text/event-stream' } }),
    })
    const content = await stream.text()
    assert.match(content, /hello/)
    assert.match(content, /"code":502/)
    assert.doesNotMatch(content, /"tool_calls":/)
  }
  const empty = await inference({
    access: 'demo',
    body: { model: 'demo', messages: [], stream: true },
    fetcher: async () => new Response(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  })
  const emptyReply = await empty.text()
  assert.match(emptyReply, /"code":502/)
  assert.doesNotMatch(emptyReply, /"finish_reason":"stop"/)
})

test('video marks a definitive HTTP rejection as not submitted', async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(init.headers['x-request-from-coze-cli'], '1')
      return Response.json({ msg: 'forbidden' }, { status: 403 })
    }
    await assert.rejects(
      video(
        { prompt: 'test', model: '2.0' },
        { access: 'demo', projectId: '456', model: videoModels['2.0'] },
      ),
      error => error.status === 403 && error.notSubmitted === true,
    )
  } finally {
    globalThis.fetch = original
  }
})
