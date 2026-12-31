import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { readFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { withCli } from './provider/cli.mjs'
import { modelInventory, resolveBillingProject, resolveProject, MODEL } from './provider/models.mjs'
import { videoModels } from './provider/media.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
const hostAuth = new AsyncLocalStorage()
export function withMagpieAuth(reader, run) {
  return hostAuth.run(reader, run)
}
async function readLocalAuth() {
  const base =
    process.env.MAGPIE_CONFIG_DIR ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie')
  if (!isAbsolute(base)) throw Error('Invalid config path')
  return JSON.parse(await readFile(join(base, 'plugin-auth.json'), 'utf8'))[
    MODEL
  ]
}
export const models = videoModels
export async function session() {
  let auth
  try {
    auth = await (hostAuth.getStore() ?? readLocalAuth)()
  } catch {
    throw Error('无法读取 Magpie 登录状态，请在 magpie-coze 中登录。')
  }
  if (!auth?.access) throw Error('请在 Magpie 中登录 magpie-coze')
  const id = auth.accountId || auth.cozeAccount
  if (!id) throw Error('扣子账号标识缺失，请在 Magpie 重新登录 magpie-coze。')
  return {
    access: auth.access,
    owner: createHash('sha256').update(String(id)).digest('hex'),
  }
}
export async function token() {
  return (await session()).access
}
export async function cli(args, input, access, abort) {
  const signal = AbortSignal.any([AbortSignal.timeout(180000), abort].filter(Boolean))
  return withCli(access ?? (await token()), (run) =>
    run(args, { input, signal }),
  )
}
export async function scope(access, kind, model) {
  access ??= await token()
  const signal = AbortSignal.timeout(45000)
  let projectId
  let selected = model
  if (kind === 'image') {
    const inventory = await modelInventory(access, signal)
    selected ??= inventory.media.image?.[0]?.id
    if (!selected || !inventory.media.image?.some(entry => entry.id === selected))
      throw Error('参数错误，当前账号没有可用图片模型，请用 check 刷新目录。尚未提交任务。')
    projectId = inventory.projectId
  } else if (model && !(kind === 'video' && Object.values(models).includes(model))) {
    const inventory = await modelInventory(access, signal)
    if (!inventory.media[kind]?.some(entry => entry.id === model))
      throw Error('参数错误，未找到该类型的模型，请用 check 刷新目录。尚未提交任务。')
    projectId = inventory.projectId
  }
  projectId ??= await resolveProject(access, signal)
  return {
    access,
    projectId: kind === 'video'
      ? await resolveBillingProject(access, projectId, signal)
      : projectId,
    signal,
    model: selected,
  }
}
export async function check({ refresh = false } = {}) {
  const { llmCount, chat, media, warnings } = await modelInventory(
    await token(), AbortSignal.timeout(45000), { refresh },
  )
  return {
    connected: true,
    llmCount,
    chat,
    media,
    warnings,
    videoRequests: models,
    note: 'account 为账号目录，project 为项目目录，builtin 为内置候选。目录不保证生成权限。图片和视频可按 id 指定，语音使用默认模型。',
  }
}
export async function video(
  {
    taskId,
    model,
    prompt,
    duration = 4,
    resolution = '480p',
    ratio = '16:9',
    audio = false,
    firstFrame,
    lastFrame,
  },
  context,
) {
  const { access, projectId } = context ?? (await scope())
  const selected = Object.hasOwn(models, model) ? models[model] : context?.model
  const signal = AbortSignal.timeout(45000)
  const url = new URL(
    'https://integration.coze.cn/api/v3/contents/generations/tasks',
  )
  if (taskId) {
    if (!/^[A-Za-z0-9_-]{1,150}$/.test(taskId)) throw Error('无效任务 ID')
    url.pathname += '/' + taskId
  } else if (!selected || !prompt)
    throw Error('必须指定模型和提示词')
  url.searchParams.set('project_id', projectId)
  const content = [{ type: 'text', text: prompt }]
  for (const [role, ref] of [
    ['first_frame', firstFrame],
    ['last_frame', lastFrame],
  ])
    if (ref) content.push({ type: 'image_url', image_url: { url: ref }, role })
  const body = taskId
    ? undefined
    : JSON.stringify({
        model: selected,
        content,
        duration,
        resolution,
        ratio,
        generate_audio: audio,
        watermark: true,
      })
  const r = await fetch(url, {
    method: taskId ? 'GET' : 'POST',
    redirect: 'error',
    signal,
    body,
    headers: {
      Authorization: 'Bearer ' + access,
      'Content-Type': 'application/json',
      'x-request-from-coze-cli': '1',
    },
  })
  const raw = await r.json().catch(() => null)
  const data = raw?.data ?? raw
  if (!r.ok) {
    const error = Error(
      '扣子视频接口 HTTP ' +
        r.status +
        '，未收到有效任务信息，请检查授权和配额。勿自动重试。',
    )
    error.status = r.status
    error.notSubmitted = r.status >= 400 && r.status < 500 && r.status !== 408
    throw error
  }
  if (
    !data ||
    raw.error ||
    (raw.code != null && Number(raw.code) !== 0) ||
    (!data.id && !data.status)
  ) {
    throw Error(
      '扣子视频接口 HTTP ' +
        r.status +
        '，未收到有效任务信息，请检查授权和配额。勿自动重试。',
    )
  }
  return {
    taskId: data.id ?? taskId,
    requestedModel: taskId ? undefined : selected,
    reportedModel: data.model,
    status: data.status ?? 'submitted',
    error:
      data.error?.message || data.error_message
        ? '扣子视频任务异常，请在扣子中核实。'
        : undefined,
    videoUrl: data.content?.video_url ?? data.video_url,
    duration: data.duration,
    resolution: data.resolution,
    audio: data.generate_audio,
    frames: data.frames,
    fps: data.framespersecond,
    usageTokens: data.usage?.total_tokens,
    completedAt: data.status === 'succeeded' ? data.updated_at : undefined,
  }
}
