import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Failure, requireInput } from './home.mjs'

const definition = z.object({
  name: z.string().trim().regex(/^[\w.:-]{1,128}$/),
  description: z.string().optional(),
  parameters: z.record(z.unknown()).optional(),
  strict: z.boolean().optional(),
})

export function normalizeTools(body) {
  const functions = new Map()
  const supplied = body.tools ?? body.functions ?? []
  requireInput(Array.isArray(supplied), '请提供函数定义数组')
  for (const spec of supplied) {
    if (spec?.type && spec.type !== 'function') continue
    const checked = definition.safeParse(spec?.function ?? spec)
    requireInput(checked.success, '函数名称或参数定义无效')
    const { name } = checked.data
    requireInput(!functions.has(name), '同一请求中的函数名称必须唯一')
    functions.set(name, { type: 'function', function: checked.data })
  }
  let choice = body.tool_choice ?? body.function_call ?? 'auto'
  if (typeof choice === 'object') {
    const name = choice.function?.name ?? choice.name
    requireInput(functions.has(name), '请求指定的工具不在列表中')
    choice = { type: 'function', function: { name } }
  } else {
    requireInput(['auto', 'none', 'required'].includes(choice), '工具选择方式无效')
    requireInput(choice !== 'required' || functions.size, '没有可供调用的工具')
  }
  return {
    active: choice !== 'none' && functions.size > 0,
    parallelToolCalls: body.parallel_tool_calls ?? true,
    tools: Array.from(functions.values()),
    toolChoice: choice,
  }
}

export function repairJson(raw) {
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g
  return raw.replace(tokens, token => token === ',' ? '' :
    token.replace(/\\(?:u[\da-fA-F]{4}|["\\/bfnrt])|\\|[\u0000-\u001f]/g, part =>
      part.length > 1 ? part : JSON.stringify(part).slice(1, -1)))
}

const callSchema = z.object({ name: z.string(), arguments: z.record(z.unknown()) })

export function createToolCallParser({ tag, allowedNames, parallelToolCalls, toolChoice }) {
  const open = '<' + tag + '>'
  const close = '</' + tag + '>'
  const allowed = new Set(allowedNames)
  const specified = toolChoice?.function?.name
  let count = 0
  let remainder = ''
  let capturing = false

  function unpack(text) {
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      payload = JSON.parse(repairJson(text))
    }
    const items = Array.isArray(payload) ? payload : [payload]
    return items.map(item => {
      const parsed = callSchema.parse(item)
      if (!allowed.has(parsed.name) || (specified && specified !== parsed.name) ||
          (count && parallelToolCalls === false)) throw new Error()
      return {
        type: 'tool_call',
        call: {
          type: 'function', id: 'call_' + randomUUID(), index: count++,
          function: { name: parsed.name, arguments: JSON.stringify(parsed.arguments) },
        },
      }
    })
  }

  function push(chunk) {
    remainder += chunk
    const output = []
    while (remainder) {
      if (capturing) {
        const end = remainder.indexOf(close)
        if (end < 0) {
          if (remainder.length > 1048576) throw new Failure(502, '工具参数过长')
          break
        }
        try {
          output.push(...unpack(remainder.slice(0, end)))
        } catch {
          throw new Failure(502, '模型返回了无效的工具请求')
        }
        remainder = remainder.slice(end + close.length)
        capturing = false
      } else {
        const cursor = remainder.indexOf(open)
        let boundary = cursor
        if (cursor === -1) {
          boundary = remainder.lastIndexOf('<')
          if (boundary < 0 || !open.startsWith(remainder.slice(boundary))) boundary = remainder.length
        }
        if (boundary) output.push({ type: 'text', text: remainder.slice(0, boundary) })
        capturing = cursor !== -1
        remainder = remainder.slice(boundary + (capturing ? open.length : 0))
        if (!capturing) break
      }
    }
    return output
  }

  function flush() {
    if (capturing || (!count && (specified || toolChoice === 'required')))
      throw new Failure(502, '模型未完成要求的工具调用')
    const text = remainder
    remainder = ''
    return text ? [{ type: 'text', text }] : []
  }
  return { push, flush, get toolCalls() { return count } }
}

export function bridgeInput(messages, options, continuation) {
  const records = messages.map(message => {
    if (!Array.isArray(message.content)) return message
    requireInput(message.content.every(part => part?.type === 'text'), '项目对话仅支持文本')
    return { ...message, content: message.content.map(part => part.text).join('') }
  })
  const lines = [
    '请作为外部对话的助手生成下一条回复。不要操作扣子项目或使用云端工具。',
    continuation ? '新增的外部对话' : '对话历史（JSON）',
    JSON.stringify(records),
  ]
  let parser
  if (options?.active) {
    const tag = 'coze_tool_call_' + randomUUID().replaceAll('-', '').slice(0, 24)
    parser = createToolCallParser({ ...options, tag, allowedNames: options.tools.map(spec => spec.function.name) })
    lines.push(
      '只可向客户端请求下列函数，等待客户端返回结果。函数定义如下',
      JSON.stringify(options.tools.map(spec => spec.function)),
      '选择策略 ' + JSON.stringify(options.toolChoice),
      options.parallelToolCalls ? '可分别请求多个函数。' : '最多请求一次。',
      '本轮每次请求必须严格使用此格式，arguments 是 JSON 对象',
      '<' + tag + '>{"name":"函数名","arguments":{}}</' + tag + '>',
    )
  } else lines.push('请直接给出文字回复。')
  return { prompt: lines.join('\n'), parser }
}
