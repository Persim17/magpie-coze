import assert from 'node:assert/strict'
import test from 'node:test'
import { authorize, refresh } from '../provider/auth.mjs'
import {
  createToolCallParser,
  normalizeTools,
  repairJson,
} from '../provider/tool-protocol.mjs'
import {
  directModels,
  route,
} from '../provider/models.mjs'
import { inference, readInferenceModels } from '../provider/inference.mjs'
import {
  clearProjectSessions,
  projectReply,
  resolveChatMode,
} from '../provider/project-chat.mjs'

function sse(events) {
  return events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join('') + 'data: [DONE]\n\n'
}

test('tool protocol parses tagged calls across chunks and repairs JSON', () => {
  assert.equal(
    repairJson('{"path":"C:\\zz\\qq","text":"line\nnext",}'),
    '{"path":"C:\\\\zz\\\\qq","text":"line\\nnext"}',
  )
  const options = normalizeTools({
    tools: [{
      type: 'function',
      function: {
        name: 'write_file',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            content: { type: 'string' },
          },
          required: ['path'],
        },
      },
    }],
    parallel_tool_calls: false,
  })
  assert.equal(options.active, true)
  assert.equal(options.parallelToolCalls, false)
  const parser = createToolCallParser({
    tag: 'coze_tool_call_abcd',
    allowedNames: ['write_file'],
    parallelToolCalls: false,
    toolChoice: 'required',
  })
  const first = parser.push('先写文件 <coze_tool_call_ab')
  assert.deepEqual(first, [{ type: 'text', text: '先写文件 ' }])
  const second = parser.push(
    'cd>{"name":"write_file","arguments":{"path":"a.txt","content":"x\\ny"}}</coze_tool_call_abcd>',
  )
  assert.equal(second[0].type, 'tool_call')
  assert.equal(second[0].call.function.name, 'write_file')
  assert.deepEqual(JSON.parse(second[0].call.function.arguments), {
    path: 'a.txt',
    content: 'x\ny',
  })
  assert.equal(parser.toolCalls, 1)
})

test('inference reads catalogue and aggregates direct-channel SSE', async () => {
  const fetcher = async (url, init) => {
    const target = new URL(url)
    if (target.pathname.endsWith('/models/list')) {
      return Response.json({ code: 0, data: { model_info_list: [{ model_id: 'm1', name: 'm1' }] } })
    }
    assert.equal(target.pathname, '/api/v3/chat/completions')
    assert.equal(init.headers['X-Coze-Project-Id'], '123')
    const body = JSON.parse(init.body)
    assert.equal(body.stream, true)
    return new Response(sse([
      { choices: [{ delta: { reasoning_content: 'think ' } }] },
      { choices: [{ delta: { content: 'hello' } }] },
      {
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":' },
            }],
          },
        }],
      },
      {
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              function: { arguments: '"x"}' },
            }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
      },
    ]), { headers: { 'content-type': 'text/event-stream' } })
  }
  const rows = await readInferenceModels({
    access: 'token', projectId: '123', signal: new AbortController().signal, fetcher,
  })
  assert.equal(rows.length, 1)
  const response = await inference({
    access: 'token',
    projectId: '123',
    signal: new AbortController().signal,
    fetcher,
    body: {
      model: 'm1',
      responseModel: 'm1',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }],
      stream: false,
    },
  })
  const result = await response.json()
  assert.equal(result.model, 'm1')
  assert.equal(result.choices[0].message.content, 'hello')
  assert.equal(result.choices[0].message.reasoning_content, 'think ')
  assert.equal(result.choices[0].message.tool_calls[0].function.arguments, '{"q":"x"}')
  assert.equal(result.usage.total_tokens, 5)
})

test('project bridge handles tagged tool calls and reuses a conversation', async () => {
  const created = []
  let sends = 0
  let deletes = 0
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/conversation/create')) {
      created.push(path)
      return Response.json({ code: 0, data: { id: 'conv-1' } })
    }
    if (path.endsWith('/resource/get_frontier_key')) {
      return Response.json({ code: 0, data: { device_id: '123456' } })
    }
    if (path.endsWith('/project/tools')) {
      return Response.json({ code: 0, data: { project_types: [] } })
    }
    if (path.endsWith('/update_setting')) {
      return Response.json({ code: 0, data: {} })
    }
    if (path.endsWith('/chat/history')) {
      return Response.json({ code: 0, data: { session_id: 'session-1' } })
    }
    if (path.endsWith('/chat/message/send')) {
      sends += 1
      const payload = JSON.parse(init.body)
      assert.equal(typeof payload.device_id, 'number')
      assert.equal(payload.project_id, '123')
      const prompt = payload.message.content.query.prompt[0].content.text
      if (sends === 1) {
        const tag = /<(coze_tool_call_[a-z0-9]+)>/.exec(prompt)?.[1]
        assert.ok(tag)
        return new Response(sse([
          { type: 'message_start' },
          { type: 'answer', content: { answer: `好的 <${tag}>{` } },
          { type: 'answer', content: { answer: `"name":"check","arguments":{"value":1}}</${tag}>` } },
          {
            type: 'message_end',
            content: { message_end: { token_cost: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } },
          },
        ]), { headers: { 'content-type': 'text/event-stream' } })
      }
      assert.match(prompt, /新增的外部对话/)
      return new Response(sse([
        { type: 'message_start' },
        { type: 'answer', content: { answer: '第二轮回复' } },
        { type: 'message_end', content: { message_end: { token_cost: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } } },
      ]), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/delete')) {
      deletes += 1
      return Response.json({ code: 0, data: {} })
    }
    throw new Error(`unexpected ${path}`)
  }
  const toolOptions = normalizeTools({
    tools: [{ type: 'function', function: { name: 'check', parameters: { type: 'object' } } }],
  })
  const firstMessages = [{ role: 'user', content: '检查一下' }]
  const first = await projectReply({
    access: 'token',
    projectId: '123',
    model: 'project-model',
    messages: firstMessages,
    toolOptions,
    stream: false,
    fetcher,
    cloudToolGraceMs: 0,
    reuseSession: true,
  })
  const firstBody = await first.json()
  assert.equal(firstBody.choices[0].message.tool_calls[0].function.name, 'check')
  assert.deepEqual(JSON.parse(firstBody.choices[0].message.tool_calls[0].function.arguments), { value: 1 })
  assert.equal(firstBody.usage.total_tokens, 6)

  const secondMessages = [
    ...firstMessages,
    firstBody.choices[0].message,
    { role: 'tool', content: '{"ok":true}', tool_call_id: firstBody.choices[0].message.tool_calls[0].id, name: 'check' },
  ]
  const second = await projectReply({
    access: 'token',
    projectId: '123',
    model: 'project-model',
    messages: secondMessages,
    toolOptions,
    stream: true,
    fetcher,
    cloudToolGraceMs: 0,
    reuseSession: true,
  })
  const streamText = await second.text()
  assert.match(streamText, /第二轮回复/)
  assert.match(streamText, /data: \[DONE\]/)
  assert.equal(created.length, 1)
  assert.equal(sends, 2)
  await clearProjectSessions()
  assert.equal(deletes, 1)
  assert.equal(resolveChatMode('auto', { toolsActive: true }).name, 'dangerous_confirm')
})

test('project bridge streams parsed tool calls', async () => {
  let deleted = 0
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/conversation/create')) return Response.json({ code: 0, data: { id: 'conv-stream' } })
    if (path.endsWith('/resource/get_frontier_key')) return Response.json({ code: 0, data: { device_id: '123456' } })
    if (path.endsWith('/project/tools')) return Response.json({ code: 0, data: { project_types: [] } })
    if (path.endsWith('/update_setting')) return Response.json({ code: 0, data: {} })
    if (path.endsWith('/chat/history')) return Response.json({ code: 0, data: { session_id: 'session-stream' } })
    if (path.endsWith('/chat/message/send')) {
      const payload = JSON.parse(init.body)
      const prompt = payload.message.content.query.prompt[0].content.text
      const tag = /<(coze_tool_call_[a-z0-9]+)>/.exec(prompt)?.[1]
      assert.ok(tag)
      return new Response(sse([
        { type: 'answer', content: { answer: `<${tag}>{"name":"ping","arguments":{"ok":true}}</${tag}>` } },
        { type: 'message_end', content: { message_end: { token_cost: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } } },
      ]), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/delete')) {
      deleted += 1
      return Response.json({ code: 0, data: {} })
    }
    throw new Error(`unexpected ${path}`)
  }
  const response = await projectReply({
    access: 'token',
    projectId: '123',
    model: 'project-model',
    messages: [{ role: 'user', content: 'ping' }],
    toolOptions: normalizeTools({
      tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
    }),
    stream: true,
    reuseSession: false,
    cloudToolGraceMs: 0,
    fetcher,
  })
  const text = await response.text()
  const chunks = text.split('\n\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)))
  const delta = chunks.find((chunk) => chunk.choices[0].delta.tool_calls)
  assert.equal(delta.choices[0].delta.tool_calls[0].function.name, 'ping')
  const final = chunks.find((chunk) => chunk.choices[0].finish_reason)
  assert.equal(final.choices[0].finish_reason, 'tool_calls')
  assert.equal(final.usage.total_tokens, 5)
  await clearProjectSessions()
  assert.equal(deleted, 1)
})

test('model catalogue merges project and native models with aliases', async () => {
  const fetcher = async (url) => {
    const target = new URL(url)
    if (target.pathname.endsWith('/get_vibe_project')) {
      return Response.json({ code: 0, data: { project_info: { project_type: 1, space_id: '456' } } })
    }
    if (target.pathname.endsWith('/project/model_list')) {
      return Response.json({
        code: 0,
        model_list: [
          { name: 'project-id', display_name: 'Model A', is_available: true, has_model_access: true },
          { name: 'offline-id', display_name: 'Offline', is_offline: true },
        ],
      })
    }
    if (target.pathname.endsWith('/llm/models/list')) {
      return Response.json({
        code: 0,
        data: {
          model_info_list: [
            { model_id: 'native-id', display_name: 'Model A', input_types: [1, 2] },
          ],
        },
      })
    }
    throw new Error(`unexpected ${target.pathname}`)
  }
  const catalog = await directModels('token', new AbortController().signal, {
    listProjects: async () => [{ id: '123' }],
    fetcher,
  })
  assert.equal(catalog.has('project-id'), true)
  assert.equal(catalog.has('offline-id'), false)
  assert.deepEqual(await route('token', 'project-id'), { projectId: '123', remote: 'native-id' })
  assert.equal(catalog.get('project-id').capabilities.input.image, true)
  const longId = '9876543210' + '123456789'
  await directModels('other-account', undefined, {
    listProjects: async () => [{ id: longId }],
    fetcher: async (url, init) => {
      if (url.endsWith('/get_vibe_project')) assert.equal(init.body, '{"project_id":' + longId + '}')
      if (url.endsWith('/llm/models/list')) return Response.json({ data: { model_info_list: [] } })
      return fetcher(url)
    },
  })
  assert.deepEqual(await route('other-account', 'project-id'), { projectId: longId, remote: undefined })
  assert.deepEqual(await route('token', 'project-id'), { projectId: '123', remote: 'native-id' })
})

test('tool requests must carry the current complete marker and an allowed name', () => {
  const tag = 'coze_tool_call_current'
  const parser = () => createToolCallParser({ tag, allowedNames: ['ping'], toolChoice: 'required' })
  const call = '{"name":"ping","arguments":{}}'
  const stale = '<coze_tool_call_old>' + call + '</coze_tool_call_old>'
  for (const text of [stale, call, '<' + tag + '>' + call]) {
    const stream = parser()
    assert.ok(stream.push(text).every(item => item.type === 'text'))
    assert.throws(() => stream.flush(), { status: 502 })
  }
  const valid = '<' + tag + '>' + call + '</' + tag + '>'
  assert.throws(() => parser().push(valid.replace('ping', 'unknown')), { status: 502 })
  const stream = parser()
  assert.equal(Array.from(valid).flatMap(char => stream.push(char))[0].call.function.name, 'ping')
})

test('device flow checks the site, slows down polling and preserves the refresh token', async () => {
  const device = { user_code: 'test', device_code: 'device', verification_uri: 'https://coze.cn.example.com/' }
  const services = { client: async () => 'demo', request: async () => device }
  await assert.rejects(authorize({}, {}, services), { status: 502 })
  const intervals = []
  const replies = [
    { ...device, verification_uri: 'https://www.coze.cn/login' },
    { error: 'slow_down' }, { error: 'authorization_pending' },
    { access_token: 'first', refresh_token: 'renew', expires_in: 600 },
  ]
  const login = await authorize({}, {}, {
    ...services, pause: async ms => intervals.push(ms),
    request: async () => replies.shift(), profile: async () => ({ user_id: 'demo' }),
  })
  const auth = await login.callback()
  assert.deepEqual(intervals, [5000, 10000, 10000])
  const next = await refresh(auth, {}, async () => ({ access_token: 'second', expires_in: 600 }))
  assert.equal(next.refresh, 'renew')
  assert.equal(next.access, 'second')
})

test('native stream rejects early errors, preserves split UTF-8 and detects truncation', async () => {
  const send = raw => inference({
    projectId: '123', access: 'mock', body: { messages: [], model: 'remote', responseModel: 'local', stream: true },
    fetcher: async () => new Response(new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(raw)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } }),
  })
  await assert.rejects(send(': ping\n\n' + sse([{ error: { message: 'quota' } }])), { status: 429 })
  const chunk = 'data: {"choices":[{"delta":{"content":"测试"}}]}\r\n\r\n'
  const text = await (await send(chunk + 'data: [DONE]\r\n\r\n')).text()
  assert.match(text, /测试/)
  assert.match(text, /"model":"local"/)
  assert.equal(text.match(/\[DONE\]/g).length, 1)
  const interrupted = await (await send(chunk)).text()
  assert.match(interrupted, /"code":502/)
  assert.doesNotMatch(interrupted, /"finish_reason":"stop"/)
})

test('cancelling a pending project stream cancels and removes the temporary conversation', async () => {
  const cleanup = []
  const fetcher = async url => {
    const path = new URL(url).pathname
    if (path.endsWith('/send')) return new Response(new ReadableStream({}), {
      headers: { 'content-type': 'text/event-stream' },
    })
    if (/\/(delete|cancel)$/.test(path)) cleanup.push(path.split('/').pop())
    return Response.json({ data: { id: 'temporary', device_id: '123', session_id: 'abc' } })
  }
  const response = await projectReply({
    access: 'demo', projectId: '123', model: 'demo', stream: true, firstEventGraceMs: 1,
    messages: [{ role: 'user', content: 'hello' }], fetcher,
  })
  await response.body.cancel()
  await clearProjectSessions()
  assert.deepEqual(cleanup, ['cancel', 'delete'])
})
