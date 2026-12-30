import { createProvider } from './provider/provider.mjs'
import { MODEL } from './provider/models.mjs'
import { snapshot } from './billing.mjs'
import { withMagpieAuth } from './coze.mjs'
import { definitions } from './tools.mjs'

// Magpie treats each exported function as a separate plugin.
export async function MagpieCozePlugin({ client } = {}) {
  const provider = createProvider()
  const readAuth = async () => {
    if (typeof client?.auth?.lock !== 'function') throw Error('请更新 Magpie')
    // Ask Magpie for this provider alone. Never renew a token concurrently with the host.

    let auth
    await client.auth.lock({ path: { id: MODEL } }, (stored) => {
      if (stored?.access)
        auth = {
          access: stored.access,
          accountId: stored.accountId,
          cozeAccount: stored.cozeAccount,
        }
    })
    return auth
  }
  provider.auth.usage = async (getAuth) => {
    const auth = await getAuth()
    if (!auth?.access) return { error: '请先登录 magpie-coze' }
    try {
      const { remaining } = await snapshot(auth.access)
      return {
        windows: [
          {
            name: '扣子积分',
            unit: '积分',
            balance: remaining,
            balanceText: '剩余 ' + remaining.toFixed(2) + ' 积分',
          },
        ],
      }
    } catch {
      return { error: '暂时无法读取扣子余额，请检查网络和登录状态。' }
    }
  }
  return {
    ...provider,
    tool: Object.fromEntries(
      Object.entries(definitions).map(([name, def]) => [
        name,
        {
          description: def.description,
          args: def.args,
          execute: (input, ctx) =>
            withMagpieAuth(readAuth, () => def.execute(input, ctx)),
        },
      ]),
    ),
  }
}
