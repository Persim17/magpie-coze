import { z } from 'zod'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { createLedger } from './ledger.mjs'
import { check, cli, video, models } from './coze.mjs'
import { balance, usage } from './billing.mjs'
import { saveVideo } from './save.mjs'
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
        return await run(parsed.data)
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
const ref = z
  .string()
  .url()
  .regex(/^https:\/\//)
  .refine((s) => {
    try {
      const u = new URL(s)
      return !u.username && !u.password
    } catch {
      return false
    }
  })
  .describe('公开 HTTPS 图片地址')
const modelId = z.string().regex(/^[\w.-]{1,128}$/)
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
  '用扣子额度提交一次 Seedance 视频任务，需用户授权。默认 2.0，不回退。返回 taskId，必须每隔 15 秒用 video_status 查到结束，勿重复提交。' +
    report,
  {
    prompt,
    model: modelId.default('2.0').describe('2.0、1.5-pro 或 check 返回的 media.video 中的 id'),
    duration: z.number().int().min(4).max(12).default(4),
    resolution: z.enum(['480p', '720p', '1080p']).default('480p'),
    ratio: z
      .enum(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'])
      .default('16:9'),
    audio: z.boolean().default(false),
    firstFrame: ref.optional(),
    lastFrame: ref.optional(),
  },
  async (args) => {
    if (args.lastFrame && !args.firstFrame)
      throw Error('使用尾帧时请同时提供首帧')
    const result = await getLedger().invoke(
      'video',
      Object.hasOwn(models, args.model) ? models[args.model] : args.model,
      (ctx) => video(args, ctx),
    )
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
async function generate(type, input, options, image) {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const folder = await mkdtemp(join(root, type + '-'))
  return getLedger().invoke(
    type === 'audio' ? 'speech' : 'image',
    image?.model ?? null,
    async (context) => {
      if (type === 'image') return generateImage(context, image, folder)
      const { access } = context
      const result = await cli(
        ['generate', type, '--stdin', '--output-path', folder, ...options],
        input,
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
  )
}
tool(
  'image',
  '通过扣子生成图片或参考图生图，会消耗额度，需用户授权。返回本地文件。' +
    report,
  {
    prompt,
    model: modelId.optional().describe('可选，使用 check 返回的 media.image 中的 id；省略则使用账号可用目录中的首个图片模型'),
    size: z.enum(['1.5K', '2K']).default('2K'),
    images: z.array(ref).max(4).optional(),
  },
  (args) =>
    generate('image', args.prompt, [
      '--size', args.size,
      ...(args.images ?? []).flatMap(url => ['--image', url]),
    ], args),
)
tool(
  'speech',
  '通过扣子进行文字转语音，保存 MP3。会消耗额度，需用户授权。' + report,
  {
    text: prompt,
    speaker: z
      .string()
      .regex(/^[A-Za-z0-9_]{1,100}$/)
      .optional(),
    rate: z.number().int().min(-50).max(100).default(0),
  },
  ({ text, speaker, rate }) =>
    generate('audio', text, [
      '--speech-rate',
      String(rate),
      ...(speaker ? ['--speaker', speaker] : []),
    ]),
)
