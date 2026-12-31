import { constants } from 'node:fs'
import { lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'

const limit = 10 * 1024 * 1024

export function secureUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  try {
    const u = new URL(value)
    return !u.username && !u.password
  } catch {
    return false
  }
}

export function localImage(path) {
  return isAbsolute(path) && !path.startsWith('//') && !path.startsWith('\\\\') &&
    !path.includes('\0') && /^\.(png|jpe?g|webp)$/i.test(extname(path))
}

async function readImage(path) {
  let handle
  try {
    if (!localImage(path) || !(await lstat(path)).isFile()) throw Error()
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 12 || stat.size > limit) throw Error()
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw Error()
      offset += bytesRead
    }
    const ext = extname(path).toLowerCase()
    if (ext === '.png' && bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' &&
        bytes.toString('latin1', 12, 16) === 'IHDR') return { bytes, ext }
    if (['.jpg', '.jpeg'].includes(ext) && bytes.toString('hex', 0, 3) === 'ffd8ff')
      return { bytes, ext }
    if (ext === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' &&
        bytes.toString('latin1', 8, 12) === 'WEBP') return { bytes, ext }
    throw Error()
  } catch {
    throw Error('参考图须是可读取的 PNG、JPEG 或 WebP 普通文件，单张不超过 10 MiB，不支持符号链接。')
  } finally {
    await handle?.close()
  }
}

export async function references(items, allowUpload, upload) {
  const paths = [...new Set(items.filter(value => value && !secureUrl(value)))]
  if (!paths.length) return items
  if (!allowUpload) throw Error('本地参考图需用户同意上传至扣子，再设 allowUpload=true。尚未提交。')
  // Validate the entire batch before sending anything. Upload exactly the bytes checked.
  const images = []
  for (const path of paths) images.push(await readImage(path))
  const urls = new Map()
  const dir = await mkdtemp(join(tmpdir(), 'coze-ref-'))
  try {
    for (const [i, { bytes, ext }] of images.entries()) {
      const file = join(dir, 'reference-' + i + ext)
      await writeFile(file, bytes, { mode: 0o600, flag: 'wx' })
      const result = await upload(file)
      if (!secureUrl(result?.file_url)) throw Error()
      urls.set(paths[i], result.file_url)
    }
  } catch {
    throw Error('参考图上传失败，尚未提交生成任务。请核对扣子授权、文件和网络。')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  return items.map(item => urls.get(item) ?? item)
}
