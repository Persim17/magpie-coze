import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { connection, Failure, readCatalog, verify } from './home.mjs'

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

  const groups = await capabilities(context).catch(() => {
    context.signal?.throwIfAborted()
    notices.push('扣子媒体目录暂不可用，仅展示项目返回和内置的选项。')
    return []
  })
  if (!groups.length && !notices.length) notices.push('当前账号未返回媒体模型清单，内置选项不代表已开通。')
  for (const group of groups) {
    if (!available(group) || !Array.isArray(group.available_models)) continue
    for (const row of group.available_models.filter(available)) {
      include(mediaKind(group), row.model_name || row.model_id,
        row.display_name || row.show_name, 'account')
    }
  }
  for (const [alias, id] of Object.entries(videoModels))
    include('video', id, 'Seedance ' + alias, 'builtin')
  include('image', 'doubao-seedream-4-5-251128', 'Seedream 4.5', 'builtin')
  return { media, notices }
}

export async function generateImage(context, { prompt, size, images }, folder) {
  const { model, projectId } = context
  const request = connection({ ...context, signal: undefined })
  const endpoint = new URL('https://integration.coze.cn/api/v3/images/generations')
  endpoint.searchParams.set('project_id', projectId)
  const raw = await request(endpoint.href, {
    model, prompt, size, watermark: true, response_format: 'b64_json',
    image: images?.length ? images : undefined,
    optimize_prompt_options: { mode: 'standard' },
    sequential_image_generation: 'disabled',
    sequential_image_generation_options: { max_images: 1 },
  }, { timeout: 180000, envelope: true })
  const result = Array.isArray(raw.data) ? raw : verify(raw.data)
  const output = result.data?.[0]
  const meta = { requestedModel: model, reportedModel: result.model }
  if (!output?.error && typeof output?.b64_json === 'string' && output.b64_json.length) {
    const bytes = Buffer.from(output.b64_json, 'base64')
    const extension = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpg'
      : bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 ? 'png'
      : bytes.toString('ascii', 8, 12) === 'WEBP' ? 'webp' : null
    if (extension) {
      const path = join(folder, 'image.' + extension)
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      return { ...meta, files: [path] }
    }
  }
  if (!output?.error && typeof output?.url === 'string' && output.url.startsWith('https://'))
    return { ...meta, url: output.url, message: '接口仅返回临时图片链接，请及时保存。' }
  throw new Failure(502, '未收到可保存的图片，请核对扣子任务状态')
}
