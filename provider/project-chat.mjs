import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { bridgeInput } from './tool-protocol.mjs'
import { completion, events } from './inference.mjs'
import { connection, Failure, fingerprint, readCatalog, requireInput } from './home.mjs'

const modes = new Map([['ask', 1], ['plan', 4], ['agent', 0], ['dangerous_confirm', 2]])
export function resolveChatMode(value, { toolsActive } = {}) {
  const selected = String(value ?? process.env.COZE_CHAT_MODE ?? 'auto').trim().toLowerCase()
  if (selected === 'auto' || !selected)
    return resolveChatMode(toolsActive ? 'dangerous_confirm' : 'ask')
  for (const [name, number] of modes) {
    if (name === selected || String(number) === selected) return { name, value: number }
  }
  throw new Failure(400, '请检查 COZE_CHAT_MODE 的设置')
}

const idle = new Map()
const closing = new Set()
function dispose(session, cancel = false) {
  const task = session.close(cancel)
  closing.add(task)
  task.finally(() => closing.delete(task))
}

export async function clearProjectSessions() {
  for (const session of idle.values()) {
    clearTimeout(session.expiry)
    dispose(session)
  }
  idle.clear()
  await Promise.allSettled(closing)
}

function park(key, session, ttl) {
  if (!idle.size && !process.listeners('beforeExit').includes(clearProjectSessions))
    process.once('beforeExit', clearProjectSessions)
  const drop = target => {
    const cached = idle.get(target)
    if (!cached) return
    clearTimeout(cached.expiry)
    idle.delete(target)
    dispose(cached)
  }
  drop(key)
  if (idle.size >= 4) drop(idle.keys().next().value)
  session.expiry = setTimeout(drop, ttl, key)
  session.expiry.unref?.()
  idle.set(key, session)
}

function historyKey(scope, messages) {
  return fingerprint(scope, messages.map(({ role, name, content, tool_calls, tool_call_id }) =>
    [role, name, content ?? '', tool_calls?.map(call =>
      [call.id, call.function.name, call.function.arguments]), tool_call_id]))
}

function take(scope, messages) {
  if (!idle.size) return
  const index = messages.findLastIndex(message => message.role === 'assistant')
  if (index < 1 || index >= messages.length - 1) return
  const key = historyKey(scope, messages.slice(0, index + 1))
  const session = idle.get(key)
  if (session) {
    idle.delete(key)
    clearTimeout(session.expiry)
    if (!idle.size) process.removeListener('beforeExit', clearProjectSessions)
    return { session, offset: index + 1 }
  }
}

const root = '/v1/api/project/'
async function openSession(context, mode, signal) {
  const { projectId, access, model, fetcher } = context
  const request = connection({ access, fetcher, signal })
  const path = root + projectId + '/'
  const [device, available] = await Promise.all([
    readCatalog(signal, () => request('https://www.coze.cn/api/coze_claw/resource/get_frontier_key?aid=1008033', undefined, { timeout: 8000 })),
    request(root + 'tools', undefined, { timeout: 5000 }).catch(() => ({})),
  ])
  signal.throwIfAborted()
  const number = String(device.device_id)
  if (!/^[1-9]\d*$/.test(number)) throw new Failure(502, '扣子设备信息缺失')
  const disabled = new Set(['enable_web_search', 'enable_image_gen'])
  for (const group of available.project_types ?? []) {
    for (const entry of group.tools ?? []) if (entry.name) disabled.add(entry.name)
  }

  const created = await request(path + 'conversation/create', { new_worktree: false, title: 'magpie-coze 对话' })
  const id = created.id
  if (typeof id !== 'string' || !/^[\w-]+$/.test(id)) throw new Failure(502, '扣子未返回有效的会话编号')
  const conversation = path + 'conversation/' + id + '/'
  const close = async cancelled => {
    const cleanup = connection({ access, fetcher })
    if (cancelled) {
      await cleanup(path + 'chat/message/cancel', { conversation_id: id }, { timeout: 4000 }).catch(() => {})
    }
    for (const wait of [0, 300, 1200]) {
      if (wait) await sleep(wait)
      try {
        await cleanup(conversation + 'delete', {}, { timeout: 5000 })
        break
      } catch (error) {
        if ([401, 403, 404].includes(error.status)) break
      }
    }
  }

  try {
    const settings = {
      agent_tools: Object.fromEntries(Array.from(disabled, name => [name, false])),
      model_setting: { model_name: model }, mode,
    }
    try {
      await request(conversation + 'update_setting', { ...settings, skill_setting: { skills: [] } })
    } catch (error) {
      if (error.status !== 400) throw error
      await request(conversation + 'update_setting', settings)
    }
    for (const wait of [0, 200, 400]) {
      if (wait) await sleep(wait, null, { signal })
      const history = await request(path + 'chat/history?limit=10&conversation_id=' + encodeURIComponent(id))
      if (history.session_id) return { id, sessionId: history.session_id, number, close }
    }
    throw new Failure(502, '扣子项目会话尚未就绪')
  } catch (error) {
    dispose({ close })
    throw error
  }
}

function send(context, session, mode, prompt, signal) {
  const project = context.projectId
  const query = { prompt: [{ content: { text: prompt }, type: 'text' }] }
  const message = {
    type: 'query', content: { query }, context: { agent: { chat_mode: mode } },
    local_msg_id: randomBytes(16).toString('base64url').substring(0, 21),
    project_id: project, session_id: session.sessionId, conversation_id: session.id,
  }
  const body = '{"device_id":' + session.number + ',"project_id":' + JSON.stringify(project)
    + ',"message":' + JSON.stringify(message) + '}'
  return connection(context)(root + project + '/chat/message/send', body, { stream: true, abort: signal })
}

function cost(event) {
  const counts = event.content?.message_end?.token_cost
  if (!counts) return
  const input = Number(counts.input_tokens) || 0
  const output = Number(counts.output_tokens) || 0
  return { completion_tokens: output, prompt_tokens: input, total_tokens: Number(counts.total_tokens) || input + output }
}

async function* turn(context, client) {
  const { access, projectId, model, toolOptions, messages, sessionTtlMs = 180000 } = context
  requireInput(/^[1-9]\d*$/.test(projectId), '缺少有效的编程项目编号')
  const mode = resolveChatMode(context.chatMode, { toolsActive: toolOptions?.active }).value
  const scope = fingerprint(access, projectId, model, mode, toolOptions ?? null)
  const reuse = context.reuseSession !== false && sessionTtlMs > 0
  const grace = Number(context.cloudToolGraceMs ?? process.env.COZE_CLOUD_TOOL_GRACE_MS ?? 12000)
  requireInput(Number.isSafeInteger(grace) && grace >= 0, '云端工具等待时间无效')
  const guard = new AbortController()
  const signal = AbortSignal.any([client, guard.signal])
  signal.throwIfAborted()
  for (const record of messages) {
    if (Array.isArray(record.content)) requireInput(record.content.every(part => part?.type === 'text'), '项目模型只支持文本')
  }
  const match = reuse && take(scope, messages)
  let session = match?.session
  let running = false
  let platformTools = 0
  let timer
  try {
    let input = bridgeInput(messages.slice(match?.offset ?? 0), toolOptions, Boolean(session))
    session ??= await openSession(context, mode, signal)
    running = true
    let response
    try {
      response = await send(context, session, mode, input.prompt, signal)
    } catch (error) {
      if (!match || error.status !== 404 || signal.aborted) throw error
      dispose(session)
      session = null
      input = bridgeInput(messages, toolOptions, false)
      session = await openSession(context, mode, signal)
      response = await send(context, session, mode, input.prompt, signal)
    }
    const answer = { role: 'assistant', content: '' }
    const calls = []
    for await (const frame of events(response, signal, context.idleMs)) {
      signal.throwIfAborted()
      if (/approv|confirm|permission|interrupt|wait_?input/i.test(frame.type))
        throw new Failure(502, '扣子要求网页确认，项目对话已停止')
      if (frame.type === 'tool_request') {
        platformTools++
        if (grace && platformTools > 1 && toolOptions?.active)
          throw new Failure(502, '扣子多次请求平台工具，已停止本轮')
        if (grace && !timer)
          timer = setTimeout(() => guard.abort(new Failure(502, '扣子平台工具等待超时')), grace)
      }
      if (frame.type === 'thinking' && frame.content?.thinking)
        yield { delta: { reasoning_content: frame.content.thinking } }
      const end = frame.type === 'message_end'
      if (!end && frame.type !== 'answer') continue
      const text = frame.content?.answer || ''
      if (text.trim() || end) {
        clearTimeout(timer)
        timer = null
      }
      const items = end ? input.parser?.flush() ?? []
        : input.parser?.push(text) ?? [{ text }]
      for (const item of items) {
        if (item.call) {
          const { index, ...call } = item.call
          calls.push(call)
          yield { delta: { tool_calls: [item.call] } }
        } else if (item.text) {
          answer.content += item.text
          yield { delta: { content: item.text } }
        }
      }
      if (end) {
        running = false
        if (calls.length) answer.tool_calls = calls
        if (!calls.length && !answer.content.trim()) throw new Failure(502, '项目没有返回文本或函数调用')
        if (reuse && !platformTools && !signal.aborted) {
          park(historyKey(scope, [...messages, answer]), session, sessionTtlMs)
          session = null
        }
        yield { reason: calls.length ? 'tool_calls' : 'stop', usage: cost(frame) }
        return
      }
    }
    throw new Failure(502, '未收到项目对话结束事件')
  } finally {
    clearTimeout(timer)
    if (session) dispose(session, running)
  }
}

export function projectReply(context) {
  return completion(context, signal => turn(context, signal))
}
