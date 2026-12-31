import { createHash } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'

export class Failure extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
    if (status === 401) this.signIn = 'expired'
  }
}

export function requireInput(valid, message) {
  if (!valid) throw new Failure(400, message)
}

export function fingerprint(...parts) {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(JSON.stringify(part)).update('\0')
  return hash.digest('hex')
}

export function diagnose(status, payload) {
  const info = payload?.content?.error ?? payload?.error ?? payload
  const code = String(info?.code ?? '')
  const hint = String(info?.error_msg ?? info?.message ?? info?.msg ?? info?.desc ?? '')
  if (status === 403 || /forbidden|无权限|权限不足/i.test(hint))
    return new Failure(403, '扣子账号没有此操作的权限')
  if (status === 401 || ['700012006', '190000007', '1142900206', 'E2001', 'E2007'].includes(code))
    return new Failure(401, '请重新登录 magpie-coze')
  if (status === 429 || /^E4\d{3}$/.test(code) || /积分|余额|额度|quota|insufficient/i.test(hint))
    return new Failure(429, '请检查扣子额度和调用频率')
  if (/登录|认证失败|unauthorized|invalid token/i.test(hint))
    return new Failure(401, '请在 magpie-coze 中重新授权')
  if (['230000006', 'E3001', 'ErrNotFound'].includes(code) || /项目不存在|project not found/i.test(hint))
    return new Failure(404, '扣子找不到指定的项目或模型')
  return new Failure(status >= 400 && status < 600 ? status : 502, '扣子请求失败，请核对模型、项目和参数')
}

export function problem(cause) {
  const failure = cause instanceof Failure ? cause
    : cause?.name === 'AbortError' ? new Failure(499, '操作已取消')
    : cause?.name === 'TimeoutError' ? new Failure(504, '扣子请求超时')
    : new Failure(502, '无法连接扣子服务')
  const { status: code, message } = failure
  const type = { 401: 'authentication_error', 429: 'rate_limit_error' }[code]
    ?? (code >= 500 ? 'upstream_error' : 'invalid_request_error')
  return { error: { code, type, message } }
}

export function decode(raw) {
  try {
    return JSON.parse(raw, (key, value, context) => {
      if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
        if (!context?.source) throw new Failure(502, '运行时无法无损解析扣子长整数')
        return context.source
      }
      return value
    })
  } catch (cause) {
    if (cause instanceof Failure) throw cause
    throw new Failure(502, '无法解析扣子返回的 JSON')
  }
}

export function verify(data, status = 200) {
  if (!data || typeof data !== 'object' || status >= 400 || data.error ||
      data.content?.error || data.type === 'error' || (data.code != null && +data.code !== 0))
    throw diagnose(status, data)
  return data
}

export function transient(error) {
  return error?.retryable === true || error?.name === 'TimeoutError' ||
    ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'ECONNREFUSED'].includes(error?.cause?.code ?? error?.code)
}

export async function readCatalog(signal, read) {
  signal?.throwIfAborted()
  try {
    return await read()
  } catch (error) {
    signal?.throwIfAborted()
    if (!transient(error)) throw error
    await pause(250, null, { signal })
    return read()
  }
}

export function connection({ access, projectId, signal, fetcher = fetch }) {
  return async (endpoint, payload, { native = false, stream = false, timeout = 30000, abort = signal, envelope = false, headers: extra = {} } = {}) => {
    const url = new URL(endpoint, native ? 'https://integration.coze.cn' : 'https://code.coze.cn')
    const headers = {
      Authorization: 'Bearer ' + access,
      Accept: stream ? 'text/event-stream' : 'application/json',
      'Content-Type': 'application/json',
      ...extra,
    }
    if (native) {
      headers['X-Coze-Project-Env'] = 'DEV'
      headers['X-Coze-Project-Id'] = projectId
      headers['X-Coze-Runtime-Platform'] = 'local'
    } else {
      headers.Origin = 'https://www.coze.cn'
      headers.Referer = headers.Origin + '/'
    }
    const pending = new AbortController()
    const signals = [abort, pending.signal, AbortSignal.timeout(stream ? 600000 : timeout)].filter(Boolean)
    const timer = stream && setTimeout(() => pending.abort(new Failure(504, '等待扣子响应超时')), 60000)
    let response
    try {
      response = await fetcher(url.href, {
        signal: AbortSignal.any(signals),
        method: payload === undefined ? 'GET' : 'POST',
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
        headers,
        redirect: 'error',
      })
    } finally {
      clearTimeout(timer)
    }
    if (response.ok && stream && response.headers.get('content-type')?.includes('text/event-stream'))
      return response
    const raw = await response.text()
    if (!response.ok) {
      let details
      try { details = decode(raw) } catch {}
      const error = diagnose(response.status, details)
      error.retryable = [408, 500, 502, 503, 504].includes(response.status) && error.status === response.status
      throw error
    }
    const parsed = verify(decode(raw))
    if (stream) throw new Failure(502, '扣子未提供事件流')
    return envelope ? parsed : parsed.data ?? parsed.Data ?? parsed
  }
}
