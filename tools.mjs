import { z } from 'zod'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { createLedger } from './ledger.mjs'
import { check, cli, video, models } from './coze.mjs'
import { balance, usage } from './billing.mjs'
import { saveVideo } from './save.mjs'
import { localImage, references, secureUrl } from './provider/references.mjs'
import { canNotify } from './provider/notify.mjs'
import { generateImage } from './provider/media.mjs'
const root = join(homedir(), 'Downloads', 'Coze-Media')

export const definitions = Object.create(null)
let ledgerInstance
function getLedger() {
  return (ledgerInstance ??= createLedger())
}
const report =
  '任务结束时请在给用户的回复中直接说明 billing.message 中的本次积分消耗和剩余余额，保留估算或无法确认的说明。'
function tool(name, description, args, run, readOnlyHint = false) {
  const schema = z.object(args).strict()
  definitions[name] = {
    description,
    args,
    readOnlyHint,
    async execute(input, ctx = {}) {
      ctx.abort?.throwIfAborted()
      const parsed = schema.safeParse(input ?? {})
      if (!parsed.success)
        throw Error(
          '参数错误，请检查 ' +
            parsed.error.issues.map((e) => e.path.join('.')).join(', '),
        )
      try {
        return await run(parsed.data, ctx.abort)
      } catch (e) {
        const detail = String(e.message)
          .replaceAll(homedir(), '~')
          .replace(/Bearer\s+\S+/gi, '[redacted]')
          .replace(/https?:\/\/\S+\?\S+/g, '[url]')
          .slice(0, 550)
        throw Error(
          detail +
            (name === 'video_create' ? '。不要自动重试或切换模型。' : ''),
        )
      }
    },
  }
}
const prompt = z.string().trim().min(1).max(6000)
const ref = z.string().refine(value => secureUrl(value) || localImage(value))
  .describe('HTTPS 图片地址或本机 PNG/JPEG/WebP 绝对路径（每张最多 10 MiB）')
const allowUpload = z.boolean().default(false)
  .describe('仅在用户同意把指定本地图片上传到扣子后才设为 true')
function prepareReferences(args, signal, keys) {
  const items = keys ? keys.map(key => args[key]) : args.images ?? []
  if (!args.allowUpload && items.some(item => item && localImage(item)))
    throw Error('本地参考图需用户同意上传至扣子，再设 allowUpload=true。尚未提交。')
  return async ({ access }) => {
    const urls = await references(items, args.allowUpload,
      path => cli(['file', 'upload', path], undefined, access, signal))
    if (keys) keys.forEach((key, i) => { args[key] = urls[i] })
    else args.images = urls
  }
}
const modelId = z.string().regex(/^[\w.-]{1,128}$/)
const duration = z.number().int().min(4).max(12)
const resolution = z.enum(['480p', '720p', '1080p'])
const ratio = z.enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'])
const size = z.enum(['1.5K', '2K'])
const videoModel = id => Object.hasOwn(models, id) ? models[id] : id
function profile(kind, args, references) {
  if (kind === 'speech') return String(args.characters)
  if (kind === 'image') return [args.size ?? '2K', references].join(':')
  return [args.duration ?? 4, args.resolution ?? '480p', args.ratio ?? '16:9',
    args.audio ?? false, references].join(':')
}
tool(
  'credit_estimate',
  '生成前只读估费。用本机当前账号近 30 天同模型、同规格记录估算积分，不上传、不生成。无样本时请明确告知用户。视频和图片传参考图数量，语音传字符数。',
  {
    kind: z.enum(['image', 'video', 'speech']),
    model: modelId.optional(),
    duration: duration.optional(), resolution: resolution.optional(),
    ratio: ratio.optional(), audio: z.boolean().optional(), size: size.optional(),
    references: z.number().int().min(0).max(4).optional().describe('图片参考图数，或视频首尾帧数（0–2）'),
    characters: z.number().int().min(1).max(6000).optional().describe('语音必填，去掉首尾空白后的字符数'),
  },
  args => {
    const { kind, references = 0 } = args
    const allowed = {
      image: ['model', 'size', 'references'],
      video: ['model', 'duration', 'resolution', 'ratio', 'audio', 'references'],
      speech: ['characters'],
    }
    if (Object.keys(args).some(k => k !== 'kind' && !allowed[kind].includes(k)) ||
        (kind === 'video' && references > 2) || (kind === 'speech' && !args.characters))
      throw Error('估费参数与媒体类型不符，语音需要 characters。')
    const model = kind === 'video' ? videoModel(args.model ?? '2.0') : args.model
    return getLedger().estimate(kind, model, profile(kind, args, references))
  },
  true,
)
tool('check', '检查登录并列出聊天、图片、视频和语音模型。只读，不生成内容。', {
  refresh: z.boolean().default(false).describe('跳过缓存，重新读取模型目录'),
}, check, true)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
tool(
  'credit_balance',
  '只读查询当前扣子账号剩余积分和各来源余额，不调用生成模型。',
  {},
  balance,
  true,
)
tool(
  'credit_usage',
  '查询扣子积分消耗、每日和分类合计及当前视频项目用量。默认今天。按北京时间自然日，含首尾日，最多31天。项目合计不是逐笔账单。',
  {
    startDate: date
      .optional()
      .describe('起始日期 YYYY-MM-DD，单日查询只填此项'),
    endDate: date.optional().describe('结束日期 YYYY-MM-DD'),
    includeProject: z
      .boolean()
      .default(true)
      .describe('附带当前视频项目的每日消费和最后记账时间'),
  },
  usage,
  true,
)
tool(
  'credit_history',
  '查询本机当前扣子账号的多模态调用记录，含生成前后余额和估计消耗。可按视频 taskId 或 recordId 查询。余额未变化时可稍后重查，禁止再次生成来核费。',
  {
    limit: z.number().int().min(1).max(100).default(10),
    taskId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,150}$/)
      .optional(),
    recordId: z.string().uuid().optional(),
  },
  (args) => getLedger().history(args),
  true,
)
tool(
  'video_create',
  '请先用 credit_estimate 估费。经授权仅提交一次 Seedance 视频，默认 2.0，不回退。保留 taskId，后台自动查询；用户只需通知时无需轮询。下载用 video_status。' +
    report,
  {
    prompt,
    model: modelId.default('2.0').describe('2.0、1.5-pro 或 check 返回的 media.video 中的 id'),
    duration: duration.default(4),
    resolution: resolution.default('480p'),
    ratio: ratio.default('16:9'),
    audio: z.boolean().default(false),
    notify: z.boolean().default(true).describe('任务结束时尝试发送本机桌面通知'),
    allowUpload,
    firstFrame: ref.optional(),
    lastFrame: ref.optional(),
  },
  async (args, signal) => {
    if (args.lastFrame && !args.firstFrame)
      throw Error('使用尾帧时请同时提供首帧')
    const prepare = prepareReferences(args, signal, ['firstFrame', 'lastFrame'])
    const result = await getLedger().invoke(
      'video',
      videoModel(args.model),
      (ctx) => video(args, ctx),
      {
        profile: profile('video', args, [args.firstFrame, args.lastFrame].filter(Boolean).length),
        prepare, signal,
        notify: args.notify && canNotify,
      },
    )
    result.notification = !args.notify ? 'off' : !canNotify ? 'unsupported'
      : result.taskId ? 'requested' : 'unavailable'
    if (result.taskId) {
      try {
        await mkdir(root, { recursive: true, mode: 0o700 })
        await writeFile(
          join(root, 'last-task.json'),
          JSON.stringify({
            taskId: result.taskId,
            model: result.requestedModel,
          }),
          { mode: 0o600 },
        )
      } catch {}
    }
    return result
  },
)
tool(
  'video_status',
  '查询扣子视频任务并核对 reportedModel。完成后默认保存 MP4 到下载文件夹，未完成时隔 15 秒再查。' +
    report,
  {
    taskId: z.string().regex(/^[a-zA-Z0-9_-]{1,150}$/),
    download: z.boolean().default(true),
  },
  async ({ taskId, download }) => {
    const result = await getLedger().status(taskId)
    if (download && result.status === 'succeeded' && result.videoUrl) {
      try {
        result.file = await saveVideo(result, root)
        delete result.videoUrl
      } catch (e) {
        result.downloadError = e.cause?.code ?? e.code ?? e.message
        result.note =
          '已生成成功，下载失败。请使用临时视频链接，或稍后用原任务 ID 重新查询，切勿再次生成。'
      }
    }
    return result
  },
)
async function generate(kind, args, signal) {
  const image = kind === 'image'
  const prepare = image ? prepareReferences(args, signal) : undefined
  await mkdir(root, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(join(root, image ? 'image-' : 'audio-'))
  return getLedger().invoke(
    kind,
    args.model ?? null,
    async (context) => {
      if (image) return generateImage(context, args, folder)
      const { access } = context
      const result = await cli(
        ['generate', 'audio', '--stdin', '--output-path', folder,
          '--speech-rate', String(args.rate),
          ...(args.speaker ? ['--speaker', args.speaker] : [])],
        args.text,
        access,
      ).catch((error) => {
        if (Number.isInteger(error?.status) && error.status < 500) throw error
        throw Error('扣子 CLI 未返回成功结果，请在扣子中核对状态，勿重复提交。')
      })
      const files = (await readdir(folder)).map((f) => join(folder, f))
      return files.length
        ? { files }
        : {
            folder,
            message: '未找到本地文件，请勿重复计费。',
            url: result?.url ?? result?.data?.[0]?.url,
          }
    },
    image
      ? { profile: profile('image', args, args.images?.length ?? 0), prepare, signal }
      : { profile: profile('speech', { characters: [...args.text].length }), signal },
  )
}
tool(
  'image',
  '请先用 credit_estimate 估费。通过扣子生成图片或参考图生图，会消耗额度，需用户授权。返回本地文件。' +
    report,
  {
    prompt,
    model: modelId.optional().describe('可选，使用 check 返回的 media.image 中的 id；省略则使用账号可用目录中的首个图片模型'),
    size: size.default('2K'),
    allowUpload,
    images: z.array(ref).max(4).optional(),
  },
  (args, signal) => generate('image', args, signal),
)
tool(
  'speech',
  '请先用 credit_estimate 估费。通过扣子进行文字转语音，保存 MP3。会消耗额度，需用户授权。' + report,
  {
    text: prompt,
    speaker: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,100}$/)
      .optional(),
    rate: z.number().int().min(-50).max(100).default(0),
  },
  (args, signal) => generate('speech', args, signal),
)
