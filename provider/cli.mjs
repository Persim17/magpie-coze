import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { decode, diagnose, Failure } from './home.mjs'

const execute = promisify(execFile)
const settings = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMPDIR', 'TMP', 'TEMP',
  'LC_ALL', 'LANG', 'NODE_USE_ENV_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_USE_SYSTEM_CA',
])

function runtime() {
  const override = process.env.MAGPIE_NODE
  if (!process.versions.bun || !override) return process.execPath
  if (!isAbsolute(override)) throw new Failure(500, 'MAGPIE_NODE 必须为绝对路径')
  return override
}

export async function withCli(access, action) {
  let entry
  try {
    entry = createRequire(import.meta.url).resolve('@coze/cli/bin/main')
  } catch {
    throw new Failure(500, '未安装 @coze/cli，请重新安装插件依赖')
  }
  const folder = await mkdtemp(join(tmpdir(), 'coze-run-'))
  try {
    const cwd = join(folder, 'work')
    await mkdir(cwd, { mode: 0o700 })
    const env = {
      USERPROFILE: folder, HOME: folder, CI: '1', NO_COLOR: '1',
      COZE_CONFIG_FILE: join(folder, 'settings.json'),
      COZE_DISABLE_TELEMETRY: 'true',
      COZE_CLI_NO_SKILL_NOTIFIER: '1',
      COZE_CLI_NO_UPDATE_NOTIFIER: '1',
    }
    for (const key of Object.keys(process.env)) {
      if (settings.has(key.toUpperCase())) env[key] = process.env[key]
    }
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
    if (access) env.COZE_API_TOKEN = access
    return await action(async (args, { input, signal } = {}) => {
      const binary = runtime()
      signal?.throwIfAborted()
      const task = execute(binary, [entry, ...args, '--format', 'json', '--no-color'], {
        signal, env, cwd, windowsHide: true, maxBuffer: 8388608, timeout: 180000,
      })
      task.child.stdin?.on('error', () => {}).end(input ?? '')
      const { stdout } = await task.catch(cause => {
        signal?.throwIfAborted()
        const code = /"code"\s*:\s*"(E\d+)"/.exec(cause.stderr ?? '')?.[1]
        throw diagnose(({ 2: 401, 4: 400 })[cause.code] ?? 502, { code })
      })
      const records = stdout.split(/\r?\n(?=[{[])/)
      const last = records.at(-1).trim()
      if (last.startsWith('{') || last.startsWith('[')) return decode(last)
      if (args.includes('--version')) return
      throw new Failure(502, '扣子 CLI 未返回 JSON')
    })
  } finally {
    await rm(folder, { force: true, recursive: true, maxRetries: 3 })
  }
}
