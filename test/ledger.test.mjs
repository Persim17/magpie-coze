import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLedger } from '../ledger.mjs'
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'media-bills-test-'))
  let now = 1700000000000
  const state = { owner: 'a', credits: 100, task: 'succeeded', count: 0 }
  const cfg = {
    directory,
    auth: async () => ({ owner: state.owner, access: 'never-store-access' }),
    resolve: async () => ({ projectId: '1' }),
    query: async ({ taskId }, ctx) => {
      assert.equal(ctx.projectId, '1')
      return { taskId, status: state.task }
    },
    read: async () => {
      state.count++
      return {
        remaining: state.credits,
        buckets: [{ sourceCode: 1, remaining: state.credits }],
      }
    },
    clock: () => ++now,
    wait: async () => {},
    auto: false,
    ...options,
  }
  let ledger = createLedger(cfg)
  t.after(() => {
    ledger.close()
    rmSync(directory, { force: true, recursive: true })
  })
  return {
    get ledger() {
      return ledger
    },
    state,
    directory,
    restart() {
      ledger.close()
      ledger = createLedger(cfg)
    },
    delay(ms) {
      now += ms
    },
  }
}
const submit = async () => ({ status: 'submitted', taskId: 'vid' })
test('cancellation during upload prevents submission and leaves no billing row', async t => {
  const f = fixture(t)
  const controller = new AbortController()
  let calls = 0
  await assert.rejects(f.ledger.invoke('video', 'model', async () => {
    calls++
    return submit()
  }, { prepare: async () => controller.abort(), signal: controller.signal }), /abort/i)
  assert.equal(calls, 0)
  assert.equal((await f.ledger.history()).records.length, 0)
})
test('enabled video notifies once after restart despite concurrent checks and notifier failure', async t => {
  const notifications = []
  const f = fixture(t, { notify: async (...args) => {
    notifications.push(args)
    throw Error('unavailable')
  } })
  await f.ledger.invoke('video', 'model', submit, { notify: true })
  f.restart()
  f.state.task = 'running'
  await f.ledger.status('vid')
  assert.equal(notifications.length, 0)
  f.state.task = 'succeeded'
  f.state.credits = 90
  const [result] = await Promise.all([f.ledger.status('vid'), f.ledger.status('vid')])
  assert.equal(result.billing.estimatedSpent, 10)
  f.restart()
  await f.ledger.status('vid')
  assert.deepEqual(notifications, [['succeeded', 'vid']])
})
test('video failures notify only the owning account and respect opt-out', async t => {
  const messages = []
  const f = fixture(t, { notify: async state => messages.push(state) })
  await f.ledger.invoke('video', 'model', submit, { notify: true })
  f.state.owner = 'other'
  f.state.task = 'failed'
  await f.ledger.status('vid')
  await f.ledger.invoke('video', 'model', submit, { notify: false })
  await f.ledger.status('vid')
  assert.deepEqual(messages, [])
  f.state.owner = 'a'
  await f.ledger.status('vid')
  assert.deepEqual(messages, ['failed'])
})
test('preflight uses only recent, reliable debits with matching account, model and settings', async t => {
  const f = fixture(t)
  const profile = '2K:0'
  const estimate = () => f.ledger.estimate('image', 'art', profile)
  const add = async (cost, model = 'art', key = profile) =>
    f.ledger.invoke('image', model, async () => {
      f.state.credits -= cost
      return {}
    }, { profile: key })
  await add(9)
  f.delay(31 * 86400000)
  await add(8, 'other')
  await add(7, 'art', '1.5K:0')
  await add(6, 'art', null)
  assert.equal((await estimate()).estimatedCredits, null)
  await add(3)
  await add(2)
  await add(0)
  f.restart()
  const before = (await f.ledger.history()).records.length
  const result = await estimate()
  assert.equal(result.samples, 2)
  assert.equal(result.estimatedCredits, 2.5)
  assert.deepEqual(result.range, [2, 3])
  assert.equal((await f.ledger.history()).records.length, before)
  f.state.owner = 'b'
  assert.equal((await estimate()).samples, 0)
})
test('overlapping generations do not teach preflight unreliable prices', async t => {
  const f = fixture(t)
  await f.ledger.invoke('video', '2.0', submit)
  await f.ledger.invoke('image', 'art', async () => {
    f.state.credits -= 3
    return {}
  }, { profile: '2K:0' })
  assert.equal((await f.ledger.estimate('image', 'art', '2K:0')).samples, 0)
})
test('video survives restart and duplicate status queries without re-billing', async (t) => {
  const f = fixture(t)
  const created = await f.ledger.invoke('video', '2.0', submit)
  assert.equal(created.billing.before, 100)
  assert.equal(created.billing.state, 'running')
  f.restart()
  f.state.task = 'running'
  assert.equal((await f.ledger.status('vid')).billing.state, 'running')
  f.state.credits = 62.75
  f.state.task = 'succeeded'
  const results = await Promise.all([
    f.ledger.status('vid'),
    f.ledger.status('vid'),
  ])
  assert.equal(results[0].billing.estimatedSpent, 37.25)
  assert.equal(results[0].billing.after, 62.75)
  assert.deepEqual(results[0], results[1])
  f.state.credits = 20
  assert.deepEqual(await f.ledger.status('vid'), results[0])
  assert.equal(f.state.count, 2)
  assert.equal((await f.ledger.history({ taskId: 'vid' })).records.length, 1)
  const file = join(f.directory, 'credits.sqlite')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert(!readFileSync(file).includes('never-store-access'))
  f.state.owner = 'b'
  assert.equal((await f.ledger.history()).records.length, 0)
  assert.equal((await f.ledger.status('vid')).billing.state, 'untracked')
})
test('two types in parallel do not claim the same account decrease', async (t) => {
  const f = fixture(t)
  await f.ledger.invoke('video', '2.0', submit)
  const image = await f.ledger.invoke('image', null, async () => {
    f.state.credits = 95
    return { files: ['image'] }
  })
  assert.equal(image.billing.state, 'uncertain')
  assert.equal(image.billing.estimatedSpent, null)
  f.state.credits = 80
  assert.equal((await f.ledger.status('vid')).billing.state, 'uncertain')
  assert.equal((await f.ledger.history()).records.length, 2)
})
test('delayed reporting, missing debit, balance increase, failures', async (t) => {
  let n = 0
  const f = fixture(t, {
    read: async () => ({ remaining: ++n === 1 ? 90 : n === 2 ? 90 : 89.97 }),
  })
  const speech = await f.ledger.invoke('speech', null, async () => ({
    files: ['audio'],
  }))
  assert.equal(speech.billing.estimatedSpent, 0.03)
  assert.equal(n, 3)
  const g = fixture(t)
  const out = await g.ledger.invoke('image', null, async () => ({}))
  assert.equal(out.billing.state, 'unconfirmed')
  assert.equal(out.billing.estimatedSpent, null)
  const h = fixture(t)
  const top = await h.ledger.invoke('speech', null, async () => {
    h.state.credits = 130
    return {}
  })
  assert.equal(top.billing.state, 'uncertain')
  assert.equal(top.billing.estimatedSpent, null)
  const y = fixture(t)
  await assert.rejects(
    () =>
      y.ledger.invoke('image', null, async () => {
        throw Error('cli error')
      }),
    /cli error/,
  )
  assert.equal((await y.ledger.history()).records[0].status, 'unknown')
})
test('definitive rejection is not recorded as an uncertain submission', async (t) => {
  const f = fixture(t)
  await assert.rejects(
    () => f.ledger.invoke('image', 'model', async () => {
      const error = Error('permission denied')
      error.status = 403
      throw error
    }),
    /已拒绝，未提交/,
  )
  const rejected = (await f.ledger.history()).records[0]
  assert.equal(rejected.status, 'rejected')
  assert.equal(rejected.state, 'rejected')
  assert.equal(rejected.netDecrease, 0)
  assert.equal(f.state.count, 1)
  const next = await f.ledger.invoke('speech', null, async () => {
    f.state.credits = 99
    return { files: ['audio'] }
  })
  assert.equal(next.billing.state, 'estimated')
  assert.equal(next.billing.estimatedSpent, 1)
})
test('no stale late deduction or cross-account debit', async (t) => {
  const f = fixture(t)
  await f.ledger.invoke('video', '2.0', submit)
  f.delay(3600000)
  f.state.credits = 10
  assert.equal((await f.ledger.status('vid')).billing.state, 'uncertain')
  const g = fixture(t)
  const result = await g.ledger.invoke('speech', null, async () => {
    g.state.owner = 'other'
    return { files: ['sample'] }
  })
  assert.equal(result.billing.after, null)
  assert.deepEqual(result.files, ['sample'])
})
test('transient unavailable billing recovers and protects output', async (t) => {
  let i = 0
  const f = fixture(t, {
    read: async () => {
      if (++i !== 2) throw Error('network')
      return { remaining: 12 }
    },
  })
  const result = await f.ledger.invoke('image', null, async () => ({
    files: ['output'],
  }))
  assert.equal(result.billing.state, 'unavailable')
  assert.deepEqual(result.files, ['output'])
})
