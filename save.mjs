import { mkdir, stat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
export async function saveVideo({ taskId, videoUrl }, root) {
  if (!/^[\w-]{1,150}$/.test(taskId)) throw Error('无效任务号')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const file = join(root, taskId + '.mp4')
  if (
    await stat(file).then(
      (s) => s.size > 16,
      () => false,
    )
  )
    return file
  const url = new URL(videoUrl)
  if (
    url.protocol !== 'https:' ||
    !/(^|\.)(volces\.com|bytepluses\.com|coze\.cn|volccdn\.com|byteimg\.com|coze\.site)$/.test(
      url.hostname,
    )
  )
    throw Error(
      '请核实下载域名 ' + url.hostname + '，用 download=false 获取原始链接',
    )
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(120000),
  })
  if (!res.ok) throw Error('下载失败 HTTP ' + res.status)
  const tmp = file + '.' + randomUUID()
  const fd = await open(tmp, 'wx', 0o600)
  try {
    let size = 0
    for await (const part of res.body) {
      size += part.length
      if (size > 512 * 1024 * 1024) throw Error('超过 512 MiB，请手动下载')
      await fd.writeFile(part)
    }
    const buf = Buffer.alloc(12)
    const reader = await open(tmp, 'r')
    try {
      await reader.read(buf, 0, 12, 0)
    } finally {
      await reader.close()
    }
    if (buf.toString('ascii', 4, 8) !== 'ftyp') throw Error('文件不是 MP4')
    await rename(tmp, file)
    return file
  } finally {
    await fd.close()
    await unlink(tmp).catch(() => {})
  }
}
