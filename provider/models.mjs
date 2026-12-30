import { withCli } from './cli.mjs'
import { connection, Failure, fingerprint, requireInput } from './home.mjs'
import { readInferenceModels } from './inference.mjs'

export const MODEL = 'magpie-coze'
export const DEFAULT_MODEL = 'doubao-seed-2-1-turbo-260628'
const accounts = new Map()

function enabled(name) {
  return ['yes', 'true', '1'].includes(process.env[name]?.toLowerCase())
}

function account(access) {
  const scope = ['COZE_PROJECT_ID', 'COZE_ORG_ID', 'COZE_SPACE_ID'].map(name => {
    const id = process.env[name]?.trim() || ''
    requireInput(!id || /^[1-9]\d*$/.test(id), name + ' 必须为正整数')
    return id
  })
  const key = fingerprint(access, scope, enabled('COZE_NATIVE_ONLY'))
  const previous = accounts.get(key)
  if (previous?.until > Date.now()) return previous
  const [fixed, organization, space] = scope
  const state = { project: fixed, fixed, organization, space, until: Date.now() + 300000 }
  accounts.set(key, state)
  if (accounts.size > 24) accounts.delete(accounts.keys().next().value)
  return state
}

function list(result, ...fields) {
  const source = result?.data ?? result
  if (Array.isArray(source)) return source
  for (const field of [...fields, 'items', 'list'])
    if (Array.isArray(source?.[field])) return source[field]
  throw new Failure(502, '项目列表数据格式异常')
}

const validId = value => /^[1-9]\d*$/.test(String(value))
function projects(data) {
  const known = []
  const unknown = []
  for (const row of list(data, 'project_list', 'projects')) {
    const id = row.project_id ?? row.id
    if (!validId(id)) continue
    const kinds = [row.type, row.project_type].filter(value => value != null && value !== '')
    if (!kinds.length) unknown.push(String(id))
    else if (kinds.some(kind => /^(?:[1-9]\d?|100|web|webapp|app|agent|assistant|general|workflow|skill|miniprogram)$/i.test(kind)))
      known.push(String(id))
  }
  return known.length ? known : unknown
}

async function discover(access, state, signal, { cli = withCli, listProjects }) {
  if (listProjects) return projects(await listProjects(access, signal))
  return cli(access, async invoke => {
    const call = (...args) => invoke(args, { signal })
    const flags = (org, space) => [
      ...(org ? ['--org-id', String(org)] : []),
      ...(space ? ['--space-id', String(space)] : []),
    ]
    const find = async (org, space) => projects(await call('code', 'project', 'list',
      '--size', '20', '--order-type', '0', '--order-by', '0', ...flags(org, space)))
    const { organization, space } = state
    let failed
    const optional = async task => {
      try {
        return await task()
      } catch (error) {
        signal?.throwIfAborted()
        if (![403, 404].includes(error.status)) throw error
        failed ??= error
        return []
      }
    }
    const first = space ? await find(organization, space) : await optional(() => find(organization))
    if (first.length) return first
    if (!space) {
      const visited = new Set()
      const orgs = [organization]
      for (const org of orgs) {
        const spaces = await optional(async () => list(await call('space', 'list', ...flags(org)), 'spaces', 'space_list'))
        for (const row of spaces) {
          const target = String(row.space_id ?? row.id)
          if (visited.size >= 10 || visited.has(target) || !validId(target)) continue
          visited.add(target)
          const candidates = await optional(() => find(org, target))
          if (candidates.length) return candidates
        }
        if (!org) {
          const rows = await optional(async () => list(await call('organization', 'list'),
            'orgs', 'organizations', 'organization_list'))
          orgs.push(...rows.map(row => row.org_id ?? row.id).filter(validId).slice(0, 5))
        }
      }
    }
    if (failed) throw failed
    if (!enabled('COZE_AUTO_CREATE_PROJECT')) return []
    const result = await call('code', 'project', 'create', '--type', 'general',
      '--chat-mode', 'ask', '--message', 'magpie-coze', ...flags(organization, space))
    const id = result.project_id ?? result.id ?? result.project?.id
    if (!validId(id)) throw new Failure(502, '新建项目未返回编号')
    return [String(id)]
  })
}

export async function resolveProject(access, signal, options = {}) {
  const state = account(access)
  if (!state.project) {
    state.search ??= discover(access, state, signal, options)
    try {
      const choices = await state.search
      if (!choices.length) throw new Failure(409, '请创建扣子编程项目或设置 COZE_PROJECT_ID')
      state.candidates = choices
      state.project ||= choices[0]
    } finally {
      delete state.search
    }
  }
  return state.project
}

async function projectCatalog(context) {
  const request = connection(context)
  const info = await request('/api/ideserver_api/project/get_vibe_project',
    '{"project_id":' + context.projectId + '}')
  const { space_id, project_type } = info.project_info ?? info
  if (!validId(space_id) || !Number.isInteger(Number(project_type)))
    throw new Failure(502, '项目缺少空间或类型')
  const data = await request('/v1/api/project/model_list', {
    space_id: String(space_id), project_id: context.projectId,
    include_inaccessible_models: true, project_type: Number(project_type),
  })
  return list(data, 'model_list')
}

function available(row) {
  return row && !row.is_offline && !row.is_pending_offline &&
    row.has_model_access !== false && row.is_available !== false
}

const title = row => row.display_name || row.show_name || row.model_name || row.name || row.model_id
const keyOf = row => title(row).toLowerCase().replace(/[\s_.-]/g, '')

export function describe(id, row, native) {
  const inputs = new Set(['text'])
  if (native) {
    for (const kind of row.input_types ?? []) {
      const type = ['text', 'image', 'file', 'audio', 'video'][kind - 1]
      if (type) inputs.add(type)
    }
  }
  const flags = (types) => ({
    image: types.has('image'), video: types.has('video'), text: true,
    pdf: types.has('file'), audio: types.has('audio'),
  })
  const params = (row.config_param || []).map(param => param.name)
  const reasoning = Boolean(row.capability?.includes('推理能力') ||
    (native && params.some(name => ['thinking_type', 'reasoning_effort'].includes(name))))
  const traits = { reasoning, attachment: inputs.size > 1,
    temperature: native && (!params.length || params.includes('temperature')) }
  const model = {
    ...traits, providerID: MODEL, id, name: title(row), tool_call: true,
    description: [row.model_desc, native ? '扣子原生接口' : '扣子编程项目（仅文本）'].filter(Boolean).join(' · '),
    modalities: { input: Array.from(inputs), output: ['text'] },
    capabilities: { ...traits, input: flags(inputs), output: flags(new Set()), interleaved: false, toolcall: true },
  }
  if (row.remaining_quota_percent != null) model.quota_percent = Number(row.remaining_quota_percent)
  return model
}

function combine(projectRows, directRows, nativeOnly) {
  const catalog = new Map()
  const native = new Map()
  const labels = new Map()
  for (const row of projectRows.filter(available)) {
    if (!row.name) continue
    labels.set(keyOf(row), row.name)
    if (!nativeOnly) catalog.set(row.name, describe(row.name, row, false))
  }
  const ids = new Set(labels.values())
  for (const row of directRows.filter(available)) {
    const remote = row.name || row.model_id
    if (!remote) continue
    const id = ids.has(remote) ? remote : labels.get(keyOf(row)) || remote
    native.set(id, remote)
    native.set(remote, remote)
    catalog.set(id, describe(id, row, true))
  }
  return { catalog, native }
}

export async function directModels(access, signal, options = {}) {
  const state = account(access)
  const chosen = options.projectId ?? await resolveProject(access, signal, options)
  requireInput(validId(chosen), '项目编号无效')
  const ids = options.projectId || state.fixed ? [chosen] : [chosen, ...(state.candidates || [])]
  const nativeOnly = enabled('COZE_NATIVE_ONLY')
  let missing
  for (const projectId of new Set(ids)) {
    const context = { ...options, access, signal, projectId }
    let rows
    try {
      rows = await projectCatalog(context)
    } catch (error) {
      signal?.throwIfAborted()
      if (error.status === 404) {
        missing = error
        continue
      }
      if (!nativeOnly || error.status === 401) throw error
      rows = []
    }
    const direct = await readInferenceModels(context).catch(error => {
      signal?.throwIfAborted()
      if (nativeOnly || error.status === 401 || !rows.length) throw error
      return []
    })
    const result = combine(rows, direct, nativeOnly)
    if (!options.projectId || options.projectId === state.project) Object.assign(state, result, { project: projectId })
    return result.catalog
  }
  if (!state.fixed) state.until = 0
  throw missing
}

export async function route(access, model, signal) {
  const state = account(access)
  if (!state.catalog || (!state.catalog.has(model) && !state.native.has(model))) await directModels(access, signal)
  const remote = state.native.get(model)
  if (!remote && (enabled('COZE_NATIVE_ONLY') || !state.catalog.has(model)))
    throw new Failure(400, '此模型不在当前账号的可用目录中，请刷新模型列表')
  return { projectId: state.project, remote }
}
