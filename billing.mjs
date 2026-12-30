import { token, scope } from './coze.mjs'

const day = 86400,
  offset = 28800
const labels = {
  1: 'Agent',
  2: '编程项目',
  3: '视频',
  4: '云设备',
  5: '技能',
  6: '会议',
  99: '其他',
}
const accessError = '请在 Magpie 的 magpie-coze 中检查登录状态和账单权限。'
const beijing = (ms) =>
  new Date(ms + offset * 1000).toISOString().slice(0, 19) + '+08:00'
function midnight(date) {
  const ms = Date.parse(date + 'T00:00:00+08:00')
  if (!Number.isFinite(ms) || beijing(ms).slice(0, 10) !== date)
    throw Error('无效日期，请用 YYYY-MM-DD。')
  return ms / 1000
}
export function dates({ startDate, endDate }, now = Date.now()) {
  const today = beijing(now).slice(0, 10)
  const first = startDate ?? endDate ?? today
  const last = endDate ?? first
  const a = midnight(first),
    b = midnight(last)
  if (b < a || b - a >= 31 * day || last > today)
    throw Error('按北京时间查询，结束日不能早于开始日或晚于今天，最多 31 天。')
  return {
    startDate: first,
    endDate: last,
    params: { start_timestamp: a, end_timestamp: b + day - 1 },
  }
}
function number(value) {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    String(value).trim() === '' ||
    !Number.isFinite(Number(value))
  )
    throw Error('扣子未返回有效的积分数值。')
  return Number(value)
}
function rows(x) {
  if (!Array.isArray(x))
    throw Error('扣子用量明细格式变化，请核对积分管理页面。')
  return x
}
async function get(access, path, params = {}) {
  const url = new URL(
    'https://www.coze.cn/api/marketplace/trade/credit/' + path,
  )
  url.search = new URLSearchParams(params)
  const r = await fetch(url, {
    headers: { Authorization: 'Bearer ' + access, Accept: 'application/json' },
    redirect: 'manual',
    signal: AbortSignal.timeout(16000),
  })
  const j = await r.json().catch(() => null)
  if (!r.ok || !j?.data || Number(j.code) !== 0) {
    const code = Number.isInteger(j?.code) ? j.code : '无有效响应'
    throw Error(
      '扣子账单查询失败，HTTP ' +
        r.status +
        '，业务码 ' +
        code +
        '。' +
        accessError,
    )
  }
  return j.data
}
export async function balance() {
  return snapshot(await token())
}
export async function snapshot(access) {
  const x = await get(access, 'balance')
  return {
    source: '扣子当前账号',
    asOf: beijing(Date.now()),
    unit: '积分',
    remaining: number(x.total_remain_normalized ?? x.total_remain),
    buckets: rows(x.items ?? []).map((i) => ({
      sourceCode: i.source,
      remaining: number(i.remaining_normalized ?? i.remaining),
    })),
  }
}
export async function usage(args) {
  const { startDate, endDate, params } = dates(args)
  const access = await token()
  const [summary, daily] = await Promise.all([
    get(access, 'usage/summary', params),
    get(access, 'usage/by_date', params),
  ])
  const result = {
    asOf: beijing(Date.now()),
    startDate,
    endDate,
    timezone: 'Asia/Shanghai',
    unit: '积分',
    accountTotal: number(summary.total ?? summary.total_normalized),
    categories: rows(summary.category_total)
      .filter((i) => ![7, 999].includes(+i.category))
      .map((i) => ({
        category: labels[i.category] ?? String(i.category),
        credits: number(i.total ?? i.total_normalized),
      }))
      .filter((i) => i.credits !== 0),
    daily: rows(daily.items ?? []).map((i) => ({
      date: i.date,
      credits: number(i.total ?? i.total_normalized),
    })),
    note: '账单按北京时间自然日汇总。编程项目消耗已含在账号总计内，可能包含其他调用，不能直接认作单次任务费用。当天数据可能有延迟。',
  }
  if (args.includeProject !== false) {
    try {
      const { projectId } = await scope(access)
      const [byDate, entities] = await Promise.all([
        get(access, 'usage/by_date', {
          ...params,
          entity_id: projectId,
          entity_type: 31,
          biz_type: 2,
        }),
        get(access, 'usage/summary/entity', { ...params, page_size: 50 }),
      ])
      const entity = entities.items?.find(
        (x) =>
          x.entity_info?.entity_type === 31 &&
          String(x.entity_info?.entity_id) === String(projectId),
      )
      const items = rows(byDate.items ?? []).map((i) => ({
        date: i.date,
        credits: number(i.total ?? i.total_normalized),
      }))
      if (items.length === 0 && entity) throw Error('项目日账单缺少明细')
      const total = Number(items.reduce((n, i) => n + i.credits, 0).toFixed(8))
      result.currentVideoProject = {
        name: entity?.entity_info?.name,
        credits: items.length ? total : null,
        daily: items,
        lastUpdated: entity?.last_updated_at
          ? beijing(number(entity.last_updated_at) * 1000)
          : undefined,
      }
    } catch {
      result.projectWarning = '当前视频项目明细不可用，以上账号总计仍有效。'
    }
  }
  return result
}
