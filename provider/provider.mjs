import { z } from 'zod'
import { refresh, authorize } from './auth.mjs'
import { Failure, problem, requireInput } from './home.mjs'
import { inference } from './inference.mjs'
import { describe, directModels, route, DEFAULT_MODEL, MODEL } from './models.mjs'
import { projectReply } from './project-chat.mjs'
import { normalizeTools } from './tool-protocol.mjs'

const baseURL = 'https://magpie-coze.invalid/v1'
const npm = '@ai-sdk/openai-compatible'
const starter = describe(DEFAULT_MODEL, {
  display_name: 'Doubao-Seed-2.1-turbo', input_types: [1, 2, 3],
  config_param: [{ name: 'temperature' }, { name: 'thinking_type' }],
}, true)

const chat = z.object({
  model: z.string().trim().min(1),
  n: z.literal(1).optional(),
  stream: z.boolean().optional(),
  parallel_tool_calls: z.boolean().optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant', 'developer', 'system', 'tool', 'function']),
    content: z.union([z.string(), z.array(z.object({ type: z.string() }).passthrough())]).nullish(),
    name: z.string().optional(),
    tool_call_id: z.string().optional(),
    tool_calls: z.array(z.object({ id: z.string().optional(), function: z.object({
      name: z.string().min(1), arguments: z.unknown(),
    }) })).optional(),
    function_call: z.object({ name: z.string().min(1), arguments: z.unknown() }).optional(),
  })).nonempty(),
}).passthrough()

function parseChat(json) {
  const result = chat.safeParse(json)
  requireInput(result.success, '请检查模型名称、消息格式及工具参数')
  const request = result.data
  let counter = 0
  const legacy = new Map()
  for (const message of request.messages) {
    if (Array.isArray(message.content) && message.content.every(part => part.type === 'text' && typeof part.text === 'string'))
      message.content = message.content.map(part => part.text).join('')
    if (message.role === 'assistant') {
      if (message.function_call) {
        message.tool_calls ??= [{ function: message.function_call }]
        delete message.function_call
      }
      for (const call of message.tool_calls ?? []) {
        call.id ||= 'call_' + ++counter
        call.type = 'function'
        const fn = call.function
        legacy.set(fn.name, call.id)
        if (typeof fn.arguments !== 'string') fn.arguments = JSON.stringify(fn.arguments ?? {})
      }
    } else {
      requireInput(!message.tool_calls && !message.function_call, '工具请求须来自助手消息')
      if (message.role === 'function') {
        message.role = 'tool'
        message.tool_call_id ??= legacy.get(message.name)
      }
    }
  }
  requireInput(['tool', 'user'].includes(request.messages.at(-1).role), '最后一条消息需要用户输入或工具结果')
  if (JSON.stringify(request.messages).length > 1048576) throw new Failure(413, '对话内容过长')
  const options = normalizeTools(request)
  return { ...request, tools: options.tools, tool_choice: options.toolChoice, parallel_tool_calls: options.parallelToolCalls }
}

async function dispatch({ access, body, signal }) {
  const { projectId, remote } = await route(access, body.model, signal)
  const context = { access, projectId, signal }
  if (remote) return inference({ ...context, body: { ...body, model: remote, responseModel: body.model } })
  const { messages, model, stream } = body
  return projectReply({ ...context, messages, model, stream, toolOptions: normalizeTools(body) })
}

function configure(settings) {
  const table = settings.provider ??= {}
  const current = table[MODEL] ?? {}
  table[MODEL] = {
    api: baseURL, npm, name: 'magpie-coze', ...current,
    models: { [DEFAULT_MODEL]: starter, ...current.models },
    options: { baseURL, ...current.options },
  }
}

function tokenOf(auth) {
  return auth?.type === 'oauth' && auth.access
}

export function createProvider({ catalog = directModels, reply = dispatch } = {}) {
  async function models(current, options = {}) {
    const token = tokenOf(options.auth)
    if (!token) return current.models
    const entries = await catalog(token, options.signal)
    const table = Object.create(null)
    for (const spec of entries.values()) {
      const previous = current.models?.[spec.id] ?? current.models?.[DEFAULT_MODEL]
      table[spec.id] = {
        ...previous, ...spec,
        api: { npm, url: baseURL, ...previous?.api, id: spec.id },
      }
    }
    return table
  }

  async function loader(read) {
    async function handle(input, init) {
      try {
        const request = new Request(input, init)
        const { method, signal } = request
        signal.throwIfAborted()
        const path = new URL(request.url).pathname.replace(/\/$/, '')
        if (path === '/v1/models' && method === 'GET') {
          const token = tokenOf(await read())
          const choices = token ? await catalog(token, signal) : [starter]
          const data = Array.from(choices.values(), spec => ({
            object: 'model', owned_by: 'coze', id: spec.id, name: spec.name,
          }))
          return Response.json({ data, object: 'list' })
        }
        if (path !== '/v1/chat/completions') throw new Failure(404, '接口不存在')
        if (method !== 'POST') throw new Failure(405, '请使用 POST 发送消息')
        const body = parseChat(await request.json().catch(() => null))
        const access = tokenOf(await read())
        if (!access) throw new Failure(401, '使用模型前请登录 magpie-coze')
        return await reply({ signal, body, access })
      } catch (cause) {
        const result = problem(cause)
        return Response.json(result, { status: result.error.code })
      }
    }
    return { apiKey: 'magpie-coze-local', fetch: handle, baseURL }
  }

  const methods = [{ label: '在扣子官网授权', authorize, type: 'oauth' }]
  return {
    auth: { methods, provider: MODEL, loader, refresh },
    config: configure,
    provider: { models, id: MODEL },
  }
}
