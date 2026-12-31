import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { definitions } from '../tools.mjs'

test('invalid local references fail before any upload, including symlinks and oversized images', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'coze-reference-'))
  t.after(() => rmSync(folder, { recursive:true, force:true }))
  const image = join(folder, 'private-source.png')
  const invalid = join(folder, 'bad.png')
  const link = join(folder, 'link.png')
  writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63606060000000040001f61738550000000049454e44ae426082','hex'))
  symlinkSync(image, link)
  writeFileSync(invalid, 'not an image')
  assert.ok(definitions.image.args.images.safeParse([image]).success)
  const { references } = await import('../provider/references.mjs')
  let uploads = 0
  const upload = async () => { uploads++ }
  for (const path of [link, invalid, folder, join(folder, 'missing.png')]) {
    await assert.rejects(references([image, path], true, upload), /参考图/)
  }
  writeFileSync(invalid, readFileSync(image))
  truncateSync(invalid, 10 * 1024 * 1024 + 1)
  await assert.rejects(references([invalid], true, upload), /参考图/)
  assert.equal(uploads, 0)
  let tmp
  await assert.rejects(references([image], true, async path => {
    tmp = path
    assert.deepEqual(readFileSync(path), readFileSync(image))
    return { file_url: 'http://untrusted.invalid/' }
  }), /上传/)
  assert.ok(tmp)
  assert.equal(existsSync(tmp), false)
})

test('a local path without upload consent stops before account access or billing project discovery', async () => {
  const { withMagpieAuth } = await import('../coze.mjs')
  let reads = 0
  const path = join(tmpdir(), 'unauthorized.png')
  for (const [name, input] of [['video_create', { firstFrame: path }], ['image', { images: [path] }]]) {
    await assert.rejects(withMagpieAuth(async () => { reads++ }, () =>
      definitions[name].execute({ prompt: 'demo', ...input })), /allowUpload/)
  }
  assert.equal(reads, 0)
})
