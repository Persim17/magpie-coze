import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

test('CLI runs under the host runtime without probing a PATH node binary', t => {
  const dir = mkdtempSync(join(tmpdir(), 'coze-path-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const marker = join(dir, 'probe')
  writeFileSync(join(dir, 'node'), '#!/bin/sh\necho probe > "$PATH/probe"\nexit 1\n', { mode: 0o700 })
  const cli = new URL('../provider/cli.mjs', import.meta.url)
  const program = `
    import { withCli } from '${cli.href}'
    const result = await withCli(null, run => run(['config','get','clientId']))
    console.log(result?.value?.endsWith('.app.coze'))
  `
  const output = execFileSync(process.execPath,
    [...(process.versions.bun ? [] : ['--input-type=module']), '--eval', program],
    { env: { HOME: dir, PATH: dir }, encoding: 'utf8', timeout: 15000 })
  assert.equal(output.trim(), 'true')
  assert.equal(existsSync(marker), false)
})
