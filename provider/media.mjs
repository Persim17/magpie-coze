import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'
import { connection, Failure, readCatalog } from './home.mjs'

export const videoModels = {
  '2.0': 'doubao-seedance-2-0-260128',
  '1.5-pro': 'doubao-seedance-1-5-pro-251215',
}

export function mediaKind(row) {
  const type = String(row.capability_type || row.model_type || '').toLowerCase()
  if (['image_gen', 'image_generation', 'image', 'text_to_image'].includes(type)) return 'image'
  if (['video_gen', 'video_generation', 'video', 'text_to_video'].includes(type)) return 'video'
  if (['audio_gen', 'audio', 'tts', 'speech', 'text_to_speech'].includes(type)) return 'speech'
  const outputs = row.output_types
  if (Array.isArray(outputs) && !outputs.some(value => ['1', 'text'].includes(String(value)))) {
    if (outputs.some(value => ['2', 'image'].includes(String(value)))) return 'image'
    if (outputs.some(value => ['5', 'video'].includes(String(value)))) return 'video'
    if (outputs.some(value => ['4', 'audio'].includes(String(value)))) return 'speech'
  }
}

export function available(row) {
  return row && !row.is_offline && !row.is_pending_offline && !row.is_ready_to_offline &&
    row.has_model_access !== false && row.is_available !== false
}

async function capabilities(context) {
  const request = connection(context)
  const lookup = (path, body) => readCatalog(context.signal, () =>
    request('https://www.coze.cn/api/coze_claw/' + path, body, { timeout: 5000 }))
  const result = await lookup('agent/list', { page_size: 20 })
  const main = result.agents?.find(agent => agent.is_main)
  if (!main?.agent_id) return []
  const data = await lookup('resource/get_multimodal_models', { claw_id: main.agent_id })
  if (!Array.isArray(data.capabilities)) throw new Failure(502, '无法识别媒体能力目录')
  return data.capabilities
}

async function imageCatalog(context) {
  const data = await readCatalog(context.signal, () => connection(context)(
    'https://www.coze.cn/api/coze_claw/resource/get_multimodal_model_catalog',
    { project_id: context.projectId, capability_types: ['image_gen'], scene: 'canvas' },
    { timeout: 5000 },
  ))
  if (!Array.isArray(data.capabilities)) throw new Failure(502, '无法识别图片模型目录')
  return data.capabilities
}

async function mainSession(access, signal) {
  const data = await connection({ access, signal })(
    'https://www.coze.cn/api/coze_claw/agent/list',
    { page_size: 20 },
    { timeout: 8000 },
  )
  const session = String(data.agents?.find(agent => agent.is_main)?.main_session_id ?? '')
  if (!/^[1-9]\d*$/.test(session))
    throw new Failure(409, '当前账号没有可用的扣子主会话，无法提交图片任务')
  return session
}

export async function discoverMedia(context, rows) {
  const media = { image: [], video: [], speech: [] }
  const notices = []
  function include(kind, id, label, source) {
    if (!kind || typeof id !== 'string' || !/^[\w.-]{1,128}$/.test(id)) return
    if (media[kind].some(model => model.id === id)) return
    media[kind].push({ id, name: typeof label === 'string' ? label : id, source })
  }

  for (const row of rows.filter(available))
    include(mediaKind(row), row.model_id || row.name, row.display_name || row.show_name, 'project')

  const [imageGroups, groups] = await Promise.all([
    imageCatalog(context).catch(() => {
      context.signal?.throwIfAborted()
      notices.push('扣子图片模型目录暂不可用，仅展示项目返回的选项。')
      return []
    }),
    capabilities(context).catch(() => {
      context.signal?.throwIfAborted()
      notices.push('扣子视频和语音目录暂不可用，仅展示项目返回和内置的选项。')
      return []
    }),
  ])
  for (const group of imageGroups) {
    if (!available(group) || !Array.isArray(group.models)) continue
    for (const row of group.models) {
      const constraints = row.constraints?.image_generation
      if (!available(row) ||
          constraints?.supported_operations?.length &&
            !constraints.supported_operations.includes('GENERATE'))
        continue
      include('image', row.model_name, row.display_name, 'account')
    }
  }
  for (const group of groups) {
    const kind = mediaKind(group)
    if (kind === 'image') continue
    if (!available(group) || !Array.isArray(group.available_models)) continue
    for (const row of group.available_models.filter(available)) {
      include(kind, row.model_name || row.model_id,
        row.display_name || row.show_name, 'account')
    }
  }
  for (const [alias, id] of Object.entries(videoModels))
    include('video', id, 'Seedance ' + alias, 'builtin')
  if (!Object.values(media).some(list => list.length))
    notices.push('当前账号未返回媒体模型清单。')
  return { media, notices }
}

export async function generateImage(context, { prompt, size, images }, folder) {
  const { access, model } = context
  const signal = AbortSignal.timeout(180000)
  const request = connection({ access, signal })
  const scope = await mainSession(access, signal)
  const image = {
    project_id: scope,
    gen_resource_type: 10,
    image_operation_req_payload: {
      operation_request: {
        operation_type: 1,
        generate_payload: {
          count: 1,
          model,
          prompt,
          size,
          ratio: '1:1',
          ...(images?.length ? { reference_urls: images } : {}),
        },
      },
    },
  }
  const submitted = await request(
    'https://www.coze.cn/api/coze_claw/video/gen_resource_async',
    image,
    { timeout: 30000 },
  )
  const taskId = submitted?.gen_resource_task_id
  if (typeof taskId !== 'string' || !taskId.trim())
    throw new Failure(502, '扣子未返回图片任务编号')

  let artifact
  try {
    while (true) {
      const status = await request(
        'https://www.coze.cn/api/coze_claw/video/query_gen_resource_status',
        { gen_resource_task_id: taskId },
        { timeout: 15000 },
      )
      if (status.status === 1 || status.status === 2) {
        await pause(1500, null, { signal })
        continue
      }
      if (status.status === 4 || status.status === 5)
        throw new Failure(502, status.error_msg || '扣子图片任务失败或已取消')
      if (status.status !== 3) throw new Failure(502, '无法识别图片任务状态')
      const result = status.image_operation_resp_payload?.operation_result
      artifact = result?.artifacts?.[0]
      if (!artifact || result.status === 3)
        throw new Failure(502, result?.failures?.[0]?.message || '图片任务未返回产物')
      break
    }
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.status === 504)
      throw new Failure(504, '图片任务尚未完成，请勿重复提交。任务号 ' + taskId)
    throw error
  }

  let url = artifact.file_url
  if (!url && artifact.file_uri) {
    const resolved = await request(
      'https://www.coze.cn/api/coze_claw/resource/get_url',
      { uris: [artifact.file_uri] },
      { timeout: 15000 },
    )
    url = resolved?.urls?.[0] ?? resolved?.data?.urls?.[0]
  }
  if (typeof url !== 'string' || !url.startsWith('https://'))
    throw new Failure(502, '图片任务缺少可下载的 HTTPS 地址')
  const response = await fetch(url, { signal, redirect: 'error' })
  if (!response.ok) throw new Failure(502, '下载生成图片失败')
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > 64 * 1024 * 1024)
    throw new Failure(502, '生成图片超过大小限制')
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!bytes.length || bytes.length > 64 * 1024 * 1024)
    throw new Failure(502, '生成图片为空或超过大小限制')
  const extension = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg'
    : bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 ? 'png'
    : bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null
  if (!extension) throw new Failure(502, '扣子返回了无法识别的图片格式')
  const path = join(folder, 'image.' + extension)
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
  return {
    requestedModel: model,
    reportedModel: model,
    taskId,
    files: [path],
  }
}
