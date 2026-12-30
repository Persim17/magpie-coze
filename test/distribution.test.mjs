import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const manifest = JSON.parse(read('package.json'))

test('Node, Python, MCP and release tags agree on the version', () => {
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.version, manifest.version)
  assert.equal(lock.packages[''].version, manifest.version)
  assert.equal(read('pyproject.toml').match(/^version = "([^"]+)"/m)?.[1], manifest.version)
  assert.equal(read('server.mjs').match(/version: '([^']+)'/)?.[1], manifest.version)
  if (process.env.GITHUB_REF_TYPE === 'tag')
    assert.equal(process.env.GITHUB_REF_NAME, 'v' + manifest.version)
})

test('Magpie card and README link to available, portable artwork', () => {
  const { name, summary, icon } = manifest.magpie
  for (const [value, max] of [[name, 80], [summary.zh, 300], [summary.en, 300]]) {
    assert.ok(value.trim())
    assert.doesNotMatch(value, /[\p{Cc}\p{Cf}\p{Cs}]/u)
    assert.ok(Buffer.byteLength(value) <= max)
  }
  assert.ok(icon.endsWith('/assets/icon.svg'))
  assert.equal(new URL(icon).protocol, 'https:')
  assert.ok(read('README.md').includes('(assets/banner.svg)'))
  assert.ok(manifest.files.includes('assets'))
  for (const asset of ['assets/icon.svg', 'assets/banner.svg']) {
    const svg = read(asset)
    assert.match(svg, /^<svg /)
    assert.doesNotMatch(svg, /<script|<foreignObject|\bhref=|\bonload=/i)
    assert.ok(Buffer.byteLength(svg) < 1000000)
  }
})
