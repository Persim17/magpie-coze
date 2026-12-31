import { randomUUID } from 'node:crypto'
import { connection, Failure, problem, verify, decode } from './home.mjs'
import { normalizeTools } from './tool-protocol.mjs'

export async function readInferenceModels(context) {
  const result = await connection(context)('/api/v1/integration/llm/models/list', {}, { native: true, timeout: 8000 })
  if (Array.isArray(result.model_info_list)) return result.model_info_list
  throw new Failure(502, '无法读取原生模型清单')
}

export async function* events(response, signal, idleMs = 90000) {
  const reader = response.body?.getReader()
  if (!reader) throw new Failure(502, '未收到响应内容')
  const decoder = new TextDecoder()
  let tail = ''
  let data = ''
  let timeout
  const idle = new AbortController()
  const active = AbortSignal.any([signal, idle.signal])
  const stop = () => reader.cancel().catch(() => {})
  const reset = () => {
    clearTimeout(timeout)
    timeout = setTimeout(() => idle.abort(new Failure(504, '模型长时间没有响应')), idleMs)
  }
  active.addEventListener('abort', stop, { once: true })
  reset()
  try {
    while (true) {
      active.throwIfAborted()
      const { done, value } = await reader.read()
      active.throwIfAborted()
      const lines = (tail + decoder.decode(value, { stream: !done })).split(/\r?\n/)
      tail = done ? '' : lines.pop()
      if (done) lines.push('')
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const text = line.substring(5).trim()
          if (data && /^[{\[]/.test(data) && /[}\]]$/.test(data) && /^(?:\{|\[DONE\])/.test(text)) {
            let parsed
            try { parsed = decode(data) } catch {}
            if (parsed) {
              reset()
              yield verify(parsed)
              data = ''
            }
          }
          data += (data ? '\n' : '') + text
          if (data.length > 8388608) throw new Failure(502, '响应事件过大')
        } else if (!line && data) {
          if (data === '[DONE]') {
            yield { done: true }
            return
          }
          reset()
          yield verify(decode(data))
          data = ''
        }
      }
      if (tail.length + data.length > 8388608) throw new Failure(502, '响应事件过大')
      if (done) break
    }
  } finally {
    clearTimeout(timeout)
    active.removeEventListener('abort', stop)
    await stop()
    reader.releaseLock()
  }
}

async function* nativeStream(context, signal) {
  const { body } = context
  const policy = context.toolOptions
  const messages = []
  const system = []
  for (const message of body.messages) {
    if (['system', 'developer'].includes(message.role) && typeof message.content === 'string')
      system.push(message.content)
    else messages.push(message.role === 'developer' ? { ...message, role: 'system' } : message)
  }
  if (system.length) messages.unshift({ role: 'system', content: system.join('\n\n') })
  const payload = { stream: true, model: body.model, messages }
  for (const key of ['stop', 'response_format', 'top_p', 'temperature', 'max_tokens',
    'thinking_type', 'reasoning_effort', 'max_completion_tokens', 'presence_penalty', 'frequency_penalty']) {
    if (body[key] != null) payload[key] = body[key]
  }
  if (policy.active) {
    payload.tools = policy.tools
    payload.tool_choice = policy.toolChoice
    if (!policy.parallelToolCalls) payload.parallel_tool_calls = false
  }
  const upstream = await connection(context)('/api/v3/chat/completions', payload,
    { native: true, stream: true, abort: signal })
  let reason
  let usage
  for await (const frame of events(upstream, signal, context.idleMs)) {
    if (frame.done) {
      reason ??= 'stop'
      break
    }
    if (frame.usage) usage = frame.usage
    const choice = frame.choices?.[0]
    if (choice?.finish_reason) reason = choice.finish_reason
    if (choice?.delta) yield { delta: choice.delta }
    else if (choice?.message) yield { delta: choice.message }
  }
  if (!reason) throw new Failure(502, '原生模型回复中断')
  yield { reason, usage }
}

function accumulator(policy) {
  const calls = new Map()
  const message = { role: 'assistant', content: '' }
  function add(delta) {
    message.content += delta.content ?? ''
    if (delta.reasoning_content)
      message.reasoning_content = (message.reasoning_content || '') + delta.reasoning_content
    for (const fragment of delta.tool_calls ?? []) {
      const slot = fragment.index ?? 0
      if (!Number.isSafeInteger(slot) || slot < 0 || fragment.type && fragment.type !== 'function')
        throw new Failure(502, '无效的工具调用分片')
      if (!calls.has(slot)) calls.set(slot, { type: 'function', function: { arguments: '', name: '' } })
      const call = calls.get(slot)
      if (fragment.id) call.id = fragment.id
      for (const key of ['name', 'arguments']) call.function[key] += fragment.function?.[key] ?? ''
    }
  }
  function finish() {
    if (calls.size) {
      if (!policy?.active || (policy.parallelToolCalls === false && calls.size > 1))
        throw new Failure(502, '模型返回了不允许的工具调用')
      const forced = policy.toolChoice?.function?.name
      message.tool_calls = Array.from(calls.keys()).sort((left, right) => left - right).map(slot => {
        const call = calls.get(slot)
        call.id ||= 'call_' + randomUUID()
        call.function.arguments ||= '{}'
        const name = call.function.name
        if ((forced && name !== forced) || !policy.tools.some(tool => tool.function.name === name))
          throw new Failure(502, '模型请求了未授权的工具')
        const args = decode(call.function.arguments)
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new Failure(502, '模型返回的工具参数必须是 JSON 对象')
        return call
      })
      message.content ||= null
    } else if (policy?.toolChoice === 'required' || policy?.toolChoice?.function)
      throw new Failure(502, '模型没有按要求调用工具')
    else if (!message.content.trim()) throw new Failure(502, '未收到可显示的回复')
    return message
  }
  return { add, finish }
}

export async function completion(context, source) {
  const cancel = new AbortController()
  const signal = AbortSignal.any([cancel.signal, context.signal].filter(Boolean))
  const iterator = source(signal)
  const meta = {
    id: 'chatcmpl-' + randomUUID(), model: context.model,
    created: Math.trunc(Date.now() / 1000),
  }
  const buffer = accumulator(context.toolOptions)
  async function* frames() {
    for await (const item of iterator) {
      if (item.delta) {
        buffer.add(item.delta)
        if (item.delta.tool_calls) {
          const { tool_calls, ...visible } = item.delta
          if (Object.keys(visible).length) yield { delta: visible }
          continue
        }
      }
      if (item.reason) {
        const message = buffer.finish()
        if (item.reason === 'tool_calls' && !message.tool_calls?.length)
          throw new Failure(502, '模型未返回完整的工具调用')
        if (message.tool_calls?.length) {
          if (!['tool_calls', 'stop'].includes(item.reason))
            throw new Failure(502, '工具调用被截断')
          yield { delta: { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } }
        }
        const reason = message.tool_calls?.length ? 'tool_calls' : item.reason
        yield { message, reason, usage: item.usage }
        return
      }
      yield item
    }
    throw new Failure(502, '模型连接提前关闭')
  }
  const output = frames()
  if (!context.stream) {
    for await (const frame of output) {
      if (!frame.reason) continue
      return Response.json({
        ...meta, object: 'chat.completion', usage: frame.usage,
        choices: [{ message: frame.message, finish_reason: frame.reason, index: 0 }],
      })
    }
  }

  const first = output.next()
  let timer
  try {
    await Promise.race([first, new Promise(resolve => {
      timer = setTimeout(resolve, context.firstEventGraceMs ?? 1500)
    })])
  } finally {
    clearTimeout(timer)
  }
  const encoder = new TextEncoder()
  const body = new ReadableStream({
    async start(controller) {
      const write = value => {
        if (!cancel.signal.aborted) controller.enqueue(encoder.encode(value + '\n\n'))
      }
      const heartbeat = context.heartbeatMs ?? 5000
      const pulse = heartbeat && setInterval(() => write(': ping'), heartbeat)
      try {
        let step = await first
        if (step.value?.delta?.role !== 'assistant') {
          write('data: ' + JSON.stringify({
            ...meta, object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
          }))
        }
        while (!step.done) {
          const { delta, reason, usage } = step.value
          write('data: ' + JSON.stringify({
            ...meta, object: 'chat.completion.chunk', usage,
            choices: [{ finish_reason: reason ?? null, index: 0, delta: delta ?? {} }],
          }))
          step = await output.next()
        }
      } catch (cause) {
        write('data: ' + JSON.stringify(problem(cause)))
      } finally {
        clearInterval(pulse)
        if (!cancel.signal.aborted) {
          write('data: [DONE]')
          controller.close()
        }
      }
    },
    cancel() {
      cancel.abort()
      return output.return()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
}

export function inference(context) {
  const { model, responseModel, stream } = context.body
  const request = { ...context, model: responseModel ?? model, stream, toolOptions: normalizeTools(context.body) }
  return completion(request, signal => nativeStream(request, signal))
}
