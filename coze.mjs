import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { readFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { withCli } from './provider/cli.mjs'
import { resolveProject, MODEL } from './provider/models.mjs'
import { readInferenceModels } from './provider/inference.mjs'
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
export const models = {
  '2.0': 'doubao-seedance-2-0-260128',
  '1.5-pro': 'doubao-seedance-1-5-pro-251215',
}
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
export async function cli(args, input, access) {
  return withCli(access ?? (await token()), (run) =>
    run(args, { input, signal: AbortSignal.timeout(180000) }),
  )
}
export async function scope(access) {
  access ??= await token()
  const signal = AbortSignal.timeout(45000)
  const projectId = await resolveProject(access, signal)
  return { access, projectId, signal }
}
export async function check() {
  const context = await scope()
  const list = await readInferenceModels(context)
  return {
    connected: true,
    llmCount: list.length,
    videoRequests: models,
    note: '只验证扣子项目连接，不代表视频模型已开通。',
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
  const signal = AbortSignal.timeout(45000)
  const url = new URL(
    'https://integration.coze.cn/api/v3/contents/generations/tasks',
  )
  if (taskId) {
    if (!/^[A-Za-z0-9_-]{1,150}$/.test(taskId)) throw Error('无效任务 ID')
    url.pathname += '/' + taskId
  } else if (!Object.hasOwn(models, model) || !prompt)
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
        model: models[model],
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
      'X-Coze-Project-Id': projectId,
      'X-Coze-Runtime-Platform': 'local',
      'X-Coze-Project-Env': 'DEV',
    },
  })
  const raw = await r.json().catch(() => null)
  const data = raw?.data ?? raw
  if (
    !r.ok ||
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
    requestedModel: taskId ? undefined : models[model],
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
