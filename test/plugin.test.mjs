import assert from 'node:assert/strict'
import test from 'node:test'
import { MagpieCozePlugin } from '../index.mjs'
import { createProvider } from '../provider/provider.mjs'
import { authorize } from '../provider/auth.mjs'
import { definitions } from '../tools.mjs'

function host(account) {
  return MagpieCozePlugin({
    client: {
      auth: {
        lock: async (opts, fn) => {
          assert.equal(opts.path.id, 'magpie-coze')
          return fn(account)
        },
      },
    },
  })
}

test('one plugin exposes chat, sign-in and the same nine tools as stdio', async () => {
  const hooks = await host()
  const config = {}
  await hooks.config(config)
  assert.equal(config.provider['magpie-coze'].name, 'magpie-coze')
  assert.equal(hooks.provider.id, 'magpie-coze')
  assert.equal(hooks.auth.provider, hooks.provider.id)
  assert.equal(hooks.auth.methods[0].authorize, authorize)
  assert.equal(Object.keys(hooks.tool).length, 9)
  assert.equal(definitions.credit_estimate.readOnlyHint, true)
  assert.deepEqual(Object.keys(hooks.tool), Object.keys(definitions))
  await assert.rejects(hooks.tool.check.execute({}), /登录 magpie-coze/)
  await assert.rejects(
    hooks.tool.video_create.execute({ prompt: 'sample', model: 'bad/model' }),
    /参数错误/,
  )
  await assert.rejects(
    hooks.tool.video_create.execute({
      prompt: 'sample',
      lastFrame: 'https://example.com/frame',
    }),
    /首帧/,
  )
  const loader = await hooks.auth.loader(async () => undefined)
  const r = await loader.fetch(loader.baseURL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'test',
      messages: [{ role: 'user', content: 'test' }],
    }),
  })
  assert.equal(r.status, 401)
  assert.match(await r.text(), /magpie-coze/)
})

test('mock device login, dialogue and balance share the same account', async () => {
  const login = await authorize(
    {},
    {},
    {
      client: async () => 'mock',
      pause: async () => {},
      profile: async () => ({ id: 'test' }),
      request: async (path) =>
        path === '/device/code'
          ? {
              verification_uri: 'https://www.coze.cn/authorize',
              device_code: 'demo',
              user_code: 'sample',
            }
          : {
              access_token: 'mock-only',
              refresh_token: 'mock-renew',
              expires_in: 1200,
            },
    },
  )
  const auth = { ...(await login.callback()), type: 'oauth' }
  const hooks = await host(auth)
  const empty = await host()
  const previous = globalThis.fetch
  let reads = 0
  globalThis.fetch = async (url, init) => {
    assert.equal(url.pathname, '/api/marketplace/trade/credit/balance')
    assert.equal(init.headers.Authorization, 'Bearer mock-only')
    reads++
    return Response.json({ code: 0, data: { total_remain_normalized: 42.75 } })
  }
  try {
    const card = await hooks.auth.usage(async () => auth)
    const result = await hooks.tool.credit_balance.execute({})
    assert.equal(result.remaining, 42.75)
    assert.equal(card.windows[0].balance, result.remaining)
    assert(!JSON.stringify(result).includes('mock-only'))
    await assert.rejects(empty.tool.credit_balance.execute({}), /登录/)
    assert.equal(reads, 2)
  } finally {
    globalThis.fetch = previous
  }
  const provider = createProvider({
    reply: async ({ access, body }) => {
      assert.equal(access, auth.access)
      return Response.json({ model: body.model })
    },
  })
  const loader = await provider.auth.loader(async () => auth)
  const result = await loader.fetch(loader.baseURL + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'demo',
      messages: [{ role: 'user', content: 'example' }],
    }),
  })
  assert.deepEqual(await result.json(), { model: 'demo' })
})
