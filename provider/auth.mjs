import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { withCli } from './cli.mjs'
import { Failure } from './home.mjs'

const nonempty = z.string().min(1)
const tokenFields = z.object({
  access_token: nonempty,
  refresh_token: nonempty.optional(),
  expires_in: z.coerce.number().positive().finite(),
})
const deviceFields = z.object({
  device_code: nonempty,
  verification_uri: nonempty.url(),
  user_code: nonempty,
  interval: z.coerce.number().positive().default(5),
  expires_in: z.coerce.number().positive().default(300),
})

async function exchange(endpoint, form, signal) {
  const response = await fetch('https://api.coze.cn/api/permission/oauth2' + endpoint, {
    signal: AbortSignal.any([AbortSignal.timeout(20000), signal].filter(Boolean)),
    body: JSON.stringify(form),
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    method: 'POST',
  })
  const data = await response.json()
  if (response.ok || data?.error) return data
  throw new Failure(502, '授权服务暂时无法响应')
}

function parse(schema, response) {
  switch (response?.error) {
    case 'access_denied': throw new Failure(403, '扣子授权已取消')
    case 'expired_token':
    case 'invalid_grant': throw new Failure(401, '授权过期，请重新连接扣子')
  }
  const parsed = schema.safeParse(response)
  if (response?.error || !parsed.success) throw new Failure(502, '扣子没有返回有效的授权信息')
  return parsed.data
}

function session(data, fallback) {
  const fields = parse(tokenFields, data)
  const refresh = fields.refresh_token ?? fallback
  const duration = fields.expires_in * 1000
  const expires = duration < 1e12 ? Date.now() + duration : duration
  if (!refresh || expires <= Date.now()) throw new Failure(401, '请重新获取扣子授权')
  return { refresh, expires, access: fields.access_token }
}

export async function refresh(stored, provider, request = exchange) {
  if (!stored?.clientId || !stored.refresh) throw new Failure(401, '缺少续期信息，请先登录')
  const data = await request('/token', {
    client_id: stored.clientId, refresh_token: stored.refresh, grant_type: 'refresh_token',
  })
  return session(data, stored.refresh)
}

async function application(signal) {
  const result = await withCli(null, invoke => invoke(['config', 'get', 'clientId'], { signal }))
  if (!/^[\w.-]+\.app\.coze$/.test(result?.value)) throw new Failure(500, '无法确定扣子客户端 ID')
  return result.value
}

async function identity(access, signal) {
  const status = await withCli(access, invoke => invoke(['auth', 'status'], {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  })).catch(() => null)
  signal.throwIfAborted()
  return status?.user
}

export async function authorize(inputs, context = {}, services = {}) {
  const { client = application, profile = identity, request = exchange, pause } = services
  const clientId = await client(context.signal)
  const link = parse(deviceFields, await request('/device/code', { client_id: clientId }, context.signal))
  const page = new URL(link.verification_uri)
  if (!/(^|\.)coze\.cn$/.test(page.hostname) || page.origin !== 'https://' + page.hostname ||
      page.username || page.password || page.protocol !== 'https:')
    throw new Failure(502, '授权地址须指向扣子官网')
  page.searchParams.set('user_code', link.user_code)
  const ends = Date.now() + link.expires_in * 1000

  async function poll(code, options = {}) {
    const signal = AbortSignal.any([options.signal, context.signal].filter(Boolean))
    const grant = {
      client_id: clientId, device_code: link.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }
    let seconds = link.interval
    while (Date.now() < ends) {
      signal.throwIfAborted()
      const interval = Math.min(ends - Date.now(), 1000 * Math.max(1, seconds))
      if (pause) await pause(interval, signal)
      else await wait(interval, null, { signal })
      signal.throwIfAborted()
      if (Date.now() >= ends) break
      const response = await request('/token', grant, signal)
      if (response?.error === 'authorization_pending') continue
      if (response?.error === 'slow_down') {
        seconds += 5
        continue
      }
      const tokens = session(response)
      const user = await profile(tokens.access, signal)
      const account = user?.user_id ?? user?.id
      const result = { ...tokens, clientId, type: 'success', cozeAccount: String(account || randomUUID()) }
      if (account) result.accountId = String(account)
      if (user?.name || user?.user_name) result.name = user.name || user.user_name
      return result
    }
    throw new Failure(401, '设备码已过期，请重新发起登录')
  }

  return { method: 'auto', url: page.href, callback: poll, instructions: '请在扣子授权页面确认登录，完成后返回 Magpie。' }
}
