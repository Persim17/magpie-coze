import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { session, scope, video } from './coze.mjs'
import { snapshot } from './billing.mjs'
import { notifyVideo } from './provider/notify.mjs'

const terminal = new Set([
  'succeeded',
  'failed',
  'expired',
  'cancelled',
  'canceled',
  'unknown',
  'rejected',
])
const fmt = (n) => n.toFixed(2)
const nowCN = (t) =>
  new Date(t + 28800000).toISOString().slice(0, 19) + '+08:00'
const net = (a, b) => Math.round((a - b) * 100) / 100
const minute = 60000
function describe(r) {
  const before = r.initial,
    after = r.final
  const delta = after == null ? null : net(before, after)
  const remaining =
    after == null ? '结束余额暂不可用。' : '结束余额 ' + fmt(after) + ' 积分。'
  let message,
    state,
    spent = null
  const unclear = r.overlap || r.increase || r.late || r.status === 'unknown'
  if (r.status === 'rejected') {
    state = 'rejected'
    message = '服务端已拒绝请求，未提交生成任务。'
  } else if (!r.finished) {
    state = 'running'
    message =
      '生成前余额 ' +
      fmt(before) +
      ' 积分。请继续查询此任务直到结束，不要再次提交。'
  } else if (after == null) {
    state = 'unavailable'
    message =
      '生成前余额 ' +
      fmt(before) +
      ' 积分，结束余额暂不可用，无法核算本次消耗。'
  } else if (unclear || delta < 0) {
    state = 'uncertain'
    const reasons = [
      r.overlap && '有其他调用重叠',
      r.increase && '积分账户有增加',
      r.late && '查询滞后',
      r.status === 'unknown' && '提交结果不明',
    ].filter(Boolean)
    message =
      reasons.join('、') +
      '，无法确认单笔消耗。期间余额' +
      (delta < 0 ? '增加' : delta > 0 ? '减少' : '变化') +
      fmt(Math.abs(delta)) +
      ' 积分，' +
      remaining
  } else if (delta === 0) {
    state = 'unconfirmed'
    message = '余额暂未变化，可能尚未入账，不能确认费用为零。' + remaining
  } else {
    state = 'estimated'
    spent = delta
    message =
      '按余额差估算，本次消耗 ' +
      fmt(spent) +
      ' 积分，剩余 ' +
      fmt(after) +
      ' 积分。'
  }
  return {
    recordId: r.id,
    kind: r.kind,
    taskId: r.task || undefined,
    model: r.model || undefined,
    status: r.status,
    before,
    after,
    netDecrease: delta,
    estimatedSpent: spent,
    state,
    startedAt: nowCN(r.started),
    checkedAt: r.checked ? nowCN(r.checked) : undefined,
    message,
  }
}

export function createLedger({
  directory = join(homedir(), '.local/share/magpie-coze-media/ledger'),
  auth = session,
  read = snapshot,
  resolve = scope,
  query = video,
  notify = notifyVideo,
  clock = Date.now,
  wait = sleep,
  auto = true,
} = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const file = join(directory, 'credits.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS calls(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, model TEXT,
      task TEXT, project TEXT, status TEXT NOT NULL, started INTEGER NOT NULL,
      initial REAL NOT NULL, buckets TEXT NOT NULL, finished INTEGER, checked INTEGER, final REAL,
      overlap INTEGER DEFAULT 0, increase INTEGER DEFAULT 0, late INTEGER DEFAULT 0,
      UNIQUE(owner,task));
    CREATE INDEX IF NOT EXISTS calls_owner ON calls(owner,started);
    CREATE TABLE IF NOT EXISTS call_options(
      id TEXT PRIMARY KEY REFERENCES calls(id), profile TEXT, notify INTEGER NOT NULL DEFAULT 0);`)
  const one = (id) => db.prepare('SELECT * FROM calls WHERE id=?').get(id)
  const byTask = (owner, task) =>
    db.prepare('SELECT * FROM calls WHERE owner=? AND task=?').get(owner, task)
  const timers = new Map(),
    settling = new Map()
  function schedule(id, ms) {
    if (!auto || timers.has(id)) return
    const timer = setTimeout(async () => {
      timers.delete(id)
      try {
        const r = one(id)
        if (!r || clock() - r.started > 2 * 3600000) return
        if (r.finished) {
          await settle(r.id, r.status)
          return
        }
        if (!r.task) return
        const a = await auth()
        if (r.owner !== a.owner) return
        await status(r.task, a)
      } catch {
        schedule(id, 45000)
      }
    }, ms)
    timers.set(id, timer.unref())
  }
  function clear(id) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }
  function reject(id) {
    clear(id)
    const t = clock()
    db.prepare(
      `UPDATE calls SET status='rejected',finished=?,final=initial
       WHERE id=? AND finished IS NULL`,
    ).run(t, id)
    return describe(one(id))
  }
  function begin(a, kind, model, project, start, b, options) {
    const id = randomUUID()
    db.exec('BEGIN IMMEDIATE')
    try {
      // Include overlapping balance reads and calls awaiting delayed billing.
      const overlap = db
        .prepare(
          `UPDATE calls SET overlap=1 WHERE owner=? AND status!='rejected' AND
        (checked>=? OR (started>=? AND finished IS NULL) OR
        (finished>=? AND (final IS NULL OR initial=final)))`,
        )
        .run(a.owner, start, start - 2 * 3600000, start - 2 * minute).changes
      db.prepare(
        `INSERT INTO calls(id,owner,kind,model,project,status,started,initial,buckets,overlap)
        VALUES(?,?,?,?,?,'submitted',?,?,?,?)`,
      ).run(
        id,
        a.owner,
        kind,
        model ?? null,
        project ?? null,
        start,
        b.remaining,
        JSON.stringify(b.buckets ?? []),
        +!!overlap,
      )
      db.prepare('INSERT INTO call_options(id,profile,notify) VALUES(?,?,?)')
        .run(id, options.profile ?? null, +(kind === 'video' && !!options.notify))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    return id
  }
  async function settle(id, status) {
    if (settling.has(id)) return settling.get(id)
    const p = finish(id, status)
    settling.set(id, p)
    try {
      return await p
    } finally {
      settling.delete(id)
    }
  }
  async function finish(id, status) {
    clear(id)
    const t = clock()
    const { changes } = db.prepare(
      'UPDATE calls SET status=?,finished=? WHERE id=? AND finished IS NULL',
    ).run(status, t, id)
    let r = one(id)
    // Only the process that transitioned this task to terminal may send a notification.
    if (changes && r.kind === 'video' && r.task && !['unknown', 'rejected'].includes(status) &&
        db.prepare('SELECT notify FROM call_options WHERE id=?').get(id)?.notify) {
      try { await notify(status, r.task) } catch {}
    }
    if (r.final != null && (r.final !== r.initial || r.overlap || r.increase))
      return describe(r)
    if (t - r.finished > 2 * minute) return describe(r)
    const delays = r.checked ? [0] : [0, 1800, 3500]
    for (const delay of delays) {
      if (delay) await wait(delay)
      try {
        const a = await auth()
        if (a.owner !== r.owner) break
        const b = await read(a.access)
        const old = JSON.parse(r.buckets)
        const increased =
          b.remaining > r.initial ||
          b.buckets?.some(
            (x) =>
              x.remaining >
              (old.find((y) => y.sourceCode === x.sourceCode)?.remaining ?? 0),
          )
        const time = clock()
        db.prepare(
          `UPDATE calls SET final=?,checked=?,increase=?,late=MAX(late,?)
          WHERE id=? AND (final IS NULL OR final=initial) AND (checked IS NULL OR checked<=?)`,
        ).run(
          b.remaining,
          time,
          +!!increased,
          +(time - r.finished > 2 * minute || time - r.started > 30 * minute),
          id,
          time,
        )
        r = one(id)
        if (r.final !== r.initial || r.overlap || r.increase) break
      } catch {
        break
      }
    }
    r = one(id)
    if (
      (r.final == null || r.final === r.initial) &&
      !r.overlap &&
      !r.increase &&
      clock() - r.finished < 2 * minute
    )
      schedule(id, 15000)
    return describe(r)
  }
  async function estimate(kind, model, profile) {
    const a = await auth()
    if (kind === 'image' && !model) model = (await resolve(a.access, kind)).model
    const rows = db.prepare(`
      SELECT initial,final FROM calls JOIN call_options USING(id)
      WHERE owner=? AND kind=? AND model IS ? AND profile=? AND started>=?
        AND status='succeeded' AND finished IS NOT NULL AND final<initial
        AND overlap=0 AND increase=0 AND late=0
      ORDER BY started DESC LIMIT 20`)
      .all(a.owner, kind, model ?? null, profile, clock() - 30 * 86400000)
    const costs = rows.map(r => net(r.initial, r.final)).filter(n => n > 0).sort((a, b) => a - b)
    const samples = costs.length
    const mid = Math.floor(samples / 2)
    const estimatedCredits = !samples ? null : samples % 2 ? costs[mid]
      : Math.round((Math.round(costs[mid - 1] * 100) + Math.round(costs[mid] * 100)) / 2) / 100
    return {
      kind, model: model ?? null, samples, estimatedCredits,
      range: samples ? [costs[0], costs.at(-1)] : null,
      message: samples
        ? `近 30 天本机同规格 ${samples} 笔，预计 ${fmt(estimatedCredits)} 积分（中位数），实际扣费以扣子账单为准。`
        : '近 30 天本机没有可信的同规格记录，无法估费，不代表免费。请先确认再生成。',
    }
  }
  async function invoke(kind, model, fn, options = {}) {
    const a = await auth()
    const ctx = kind === 'video' || kind === 'image'
      ? await resolve(a.access, kind, model)
      : { access: a.access }
    options.signal?.throwIfAborted()
    await options.prepare?.(ctx)
    options.signal?.throwIfAborted()
    const start = clock()
    let b
    try {
      b = await read(a.access)
    } catch {
      await wait(900)
      try {
        b = await read(a.access)
      } catch {
        throw Error(
          '无法读取生成前余额，尚未提交生成任务。请检查扣子登录或网络。',
        )
      }
    }
    options.signal?.throwIfAborted()
    const id = begin(a, kind, ctx.model ?? model, ctx.projectId, start, b, options)
    let result
    try {
      result = await fn(ctx)
    } catch (e) {
      const rejected = e?.notSubmitted === true ||
        [400, 401, 403, 404, 405, 406, 409, 410, 413, 415, 422, 429].includes(e?.status)
      const billing = rejected
        ? reject(id)
        : await settle(id, 'unknown').catch(() => null)
      throw Error(
        e.message +
          ' ' +
          (billing?.message ?? '无法核算积分。') +
          (rejected ? ' 已拒绝，未提交。记录号 ' : ' 请勿自动重复生成。记录号 ') +
          id,
      )
    }
    try {
      const state =
        result.status ?? (kind === 'video' ? 'submitted' : 'succeeded')
      if (kind === 'video') {
        if (!result.taskId) throw Error('未返回任务号')
        db.prepare('UPDATE calls SET task=?,status=? WHERE id=?').run(
          result.taskId,
          state,
          id,
        )
      }
      if (terminal.has(state)) result.billing = await settle(id, state)
      else {
        schedule(id, 15000)
        result.billing = describe(one(id))
      }
    } catch {
      result.billing = {
        recordId: id,
        before: b.remaining,
        message: '积分记录暂不可用，请保留生成结果，不要重复提交。',
      }
    }
    return result
  }
  async function status(taskId, a) {
    a ??= await auth()
    const r = byTask(a.owner, taskId)
    const ctx = r
      ? { access: a.access, projectId: r.project }
      : await resolve(a.access)
    const result = await query({ taskId }, ctx)
    if (!r) {
      result.billing = {
        state: 'untracked',
        message: '缺少本次调用的生成前余额，无法推算积分消耗。',
      }
    } else if (terminal.has(result.status)) {
      if (!r.finished && result.completedAt) {
        const when = Number(result.completedAt)
        if (clock() - (when < 1e12 ? when * 1000 : when) > 2 * minute)
          db.prepare('UPDATE calls SET late=1 WHERE id=?').run(r.id)
      }
      result.billing = await settle(r.id, result.status)
    } else {
      db.prepare(
        'UPDATE calls SET status=? WHERE id=? AND finished IS NULL',
      ).run(result.status, r.id)
      schedule(r.id, 15000)
      result.billing = describe(one(r.id))
    }
    return result
  }
  async function history({ limit = 10, taskId, recordId } = {}) {
    const { owner } = await auth()
    const rows = db
      .prepare(
        `SELECT * FROM calls WHERE owner=? AND (? IS NULL OR task=?)
      AND (? IS NULL OR id=?) ORDER BY started DESC,rowid DESC LIMIT ?`,
      )
      .all(
        owner,
        taskId ?? null,
        taskId ?? null,
        recordId ?? null,
        recordId ?? null,
        limit,
      )
    return {
      records: rows.map(describe),
      note: '仅本机当前扣子账号。费用由余额差估算，可能包含账号在其他地方的消费。',
    }
  }
  if (auto) {
    const recent = db
      .prepare(
        `SELECT id FROM calls WHERE
      (started>? AND task IS NOT NULL AND finished IS NULL) OR
      (finished>? AND (final IS NULL OR final=initial) AND overlap=0 AND increase=0)`,
      )
      .all(clock() - 7200000, clock() - 2 * minute)
    for (const { id } of recent) schedule(id, 3000)
  }
  return {
    invoke,
    estimate,
    status,
    history,
    close() {
      for (const id of timers.keys()) clear(id)
      db.close()
    },
  }
}
