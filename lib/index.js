/**
 * dsh-workspace-assistant — 宿主半
 *
 * 三件事：
 *   1. 摘要：每个工作区里各会话「在干啥、停在哪」（GET /api/workspace-assistant/digest）
 *   2. 对话：工作区助理的对话流，带整个工作区的摘要记忆（POST /api/workspace-assistant/chat，NDJSON 流式）
 *   3. 复盘：把某个会话的工作流按轮次摊平成可读时间线（GET /api/workspace-assistant/timeline）
 *
 * 设计约束（为什么这么写）：
 *   - 只走官方读路径：workspaceRegistry / sessionQuery。**不碰** zstd 会话文件字节。
 *   - 摘要不是事件堆：每会话四个字段（在干啥 / 停在哪 / 状态 / 最后活动），密度优先。
 *   - 对话不是空聊天：system prompt 里带整个工作区的结构化摘要；用户点名某个会话时再附时间线。
 *   - 上下文有预算：摘要缓存 15s，时间线只取最近 6 轮、每段截断，历史只带最近 12 条。
 *   - 任何单个会话读失败只影响它自己，不让整块面板空白。
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')

export const name = 'dsh-workspace-assistant'

// llm 是核心服务；webServer 只有 Web/桌面宿主才有，所以走动态注入。
export const inject = ['workspaceRegistry', 'sessionQuery', 'llm']

const CACHE_TTL_MS = 15000
const MAX_SESSIONS_TOTAL = 80
const MAX_SESSIONS_PER_WORKSPACE = 20
const CONCURRENCY = 3
const MAX_SESSIONS_DETAIL = 6
const MAX_BODY_BYTES = 256 * 1024
const HISTORY_LIMIT = 12
const TIMELINE_TURNS = 6

const WAITING_TOOL_NAMES = new Set(['ask_user_question', 'exit_plan_mode', 'request_approval', 'dsh_request_approval'])

const TURN_END_TEXT = {
  completed: { key: 'idle', label: '本轮已完成，空闲' },
  aborted: { key: 'idle', label: '已中断' },
  blocked: { key: 'waiting', label: '被拦住了（需要你处理）' },
  error: { key: 'error', label: '出错停止' },
  'max-tokens': { key: 'error', label: '上下文超限，新开一个会话吧' },
  interrupted: { key: 'idle', label: '被打断' },
  forked: { key: 'idle', label: '已分叉' },
}

export function dshHome() {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  return join(homedir(), '.dsh')
}

export function normalizeConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const num = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, Math.round(n)))
  }
  const str = (value, fallback) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback)
  return {
    cacheTtlMs: num(source.cacheTtlMs, CACHE_TTL_MS, 2000, 300000),
    maxSessions: num(source.maxSessions, MAX_SESSIONS_TOTAL, 1, 400),
    perWorkspace: num(source.perWorkspace, MAX_SESSIONS_PER_WORKSPACE, 1, 200),
    detailLimit: num(source.detailLimit, MAX_SESSIONS_DETAIL, 1, 50),
    includeSubagents: source.includeSubagents === true,
    provider: str(source.provider, ''),
    model: str(source.model, ''),
    maxTokens: num(source.maxTokens, 1800, 200, 8000),
    timeoutMs: num(source.timeoutMs, 90000, 5000, 300000),
  }
}

/** 一条消息里能读给人看的文本：正文 + 工具调用名，丢掉思考过程与附件细节 */
export function textOfMessage(message) {
  if (message === null || typeof message !== 'object') return ''
  const blocks = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-call' && typeof block.name === 'string') parts.push('🔧 ' + block.name)
  }
  return parts.join('\n').trim()
}

/** 会话 id 形如 session-<uuid>，给用户看的短号只取 uuid 的前 8 位 */
export function shortSessionId(id) {
  const text = String(id === null || id === undefined ? '' : id).replace(/^session-/, '')
  return text.slice(0, 8)
}

/** 压成单行并截断 */
export function clip(value, max) {
  const text = String(value === null || value === undefined ? '' : value).replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  return text.slice(0, Math.max(1, max - 1)).trimEnd() + '…'
}

async function attempt(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  const runners = new Array(Math.max(1, Math.min(limit, items.length))).fill(0).map(async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/* ------------------------------------------------------------------ 摘要 */

/**
 * 摘要只读「投影」：DSH 已经把每个会话的标题、最后一轮的提问/回答、回合是否还开着、
 * 当天用过哪些工具、花了多少钱，都折成一行行投影存好了。
 *   - 优先走 sessionProjectionCache.cachedSnapshot(header)（官方零 I/O 列表读）
 *   - 它没命中就退到读 storages/session_projcache 下的 <uuid>.json（同样是一行行投影，按 mtime 缓存）
 * 只有「复盘单个会话」才去解压整条事件日志（buildTimeline）。
 */

const PROJECTION_DIR_PARTS = ['storages', 'session_projcache', 'sessions']
const PROJ_FILE_CACHE = new Map()
const PROJ_FILE_LIMIT = 400
const STALE_RUNNING_MS = 10 * 60 * 1000

/**
 * <DSH_HOME>/storages/session_projcache/sessions/<uuid>.json
 * 历史上有两种落盘名（裸 uuid 与 session-<uuid> 前缀），两个都找。
 */
function projectionFile(sessionId) {
  const raw = String(sessionId === null || sessionId === undefined ? '' : sessionId)
  const uuid = raw.replace(/^session-/, '')
  if (uuid === '') return ''
  const dir = join(dshHome(), ...PROJECTION_DIR_PARTS)
  for (const name of [uuid + '.json', 'session-' + uuid + '.json']) {
    const file = join(dir, name)
    try {
      if (statSync(file).isFile()) return file
    } catch {
      // 继续试下一个
    }
  }
  return join(dir, uuid + '.json')
}

/** 读投影文件的 rows（按 mtime 缓存，文件没变就不重复 parse） */
function cachedProjectionRows(sessionId) {
  const file = projectionFile(sessionId)
  if (file === '') return null
  let stat
  try {
    stat = statSync(file)
  } catch {
    return null
  }
  const hit = PROJ_FILE_CACHE.get(sessionId)
  if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.rows
  let rows = null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const record = parsed !== null && typeof parsed === 'object' ? parsed.record : undefined
    if (record !== null && typeof record === 'object' && record.rows !== null && typeof record.rows === 'object') rows = record.rows
  } catch {
    rows = null
  }
  if (rows !== null) {
    PROJ_FILE_CACHE.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, rows })
    if (PROJ_FILE_CACHE.size > PROJ_FILE_LIMIT) {
      const oldest = PROJ_FILE_CACHE.keys().next()
      if (oldest.done !== true) PROJ_FILE_CACHE.delete(oldest.value)
    }
  }
  return rows
}

/** 把「服务返回的 values」与「文件里的 rows」统一成 key → val 的普通对象 */
function projectionValues(ctx, header) {
  const sessionId = typeof header.id === 'string' ? header.id : ''
  const service = ctx !== null && typeof ctx.get === 'function' ? ctx.get('sessionProjectionCache') : undefined
  if (service !== undefined && service !== null && typeof service.cachedSnapshot === 'function') {
    try {
      const snapshot = service.cachedSnapshot(header)
      const values = snapshot !== null && typeof snapshot === 'object' ? snapshot.values : undefined
      if (values !== null && typeof values === 'object' && Object.keys(values).length > 0) return values
    } catch {
      // 服务不认这个 header（比如格式版本对不上）就落到文件
    }
  }
  const rows = cachedProjectionRows(sessionId)
  if (rows === null) return null
  const values = {}
  for (const key of Object.keys(rows)) {
    const row = rows[key]
    if (row !== null && typeof row === 'object' && 'val' in row) values[key] = row.val
  }
  return values
}

function asObject(value) {
  return value !== null && typeof value === 'object' ? value : {}
}

function asArray(value) {
  return Array.isArray(value) ? value : []
}

/** 最近一天用过的最新一个工具名 */
function lastToolName(values) {
  const activity = asObject(values.contextActivity)
  const days = asObject(activity.days)
  const names = Object.keys(days).sort()
  if (names.length === 0) return ''
  const day = asObject(days[names[names.length - 1]])
  const tools = asObject(day.tools)
  let bestName = ''
  let bestAt = -1
  for (const toolName of Object.keys(tools)) {
    const entry = asObject(tools[toolName])
    const at = typeof entry.last === 'number' ? entry.last : 0
    if (at > bestAt) {
      bestAt = at
      bestName = toolName
    }
  }
  return bestName
}

function lastActivityAt(values, fallback) {
  const time = asObject(values.timeContext)
  if (typeof time.lastMessageTime === 'number' && time.lastMessageTime > 0) return time.lastMessageTime
  const meta = asObject(values.sessionListMetadata)
  if (typeof meta.lastPromptAt === 'number' && meta.lastPromptAt > 0) return meta.lastPromptAt
  const stepStart = asObject(asObject(values.costUsage).stepStart)
  if (typeof stepStart.at === 'number' && stepStart.at > 0) return stepStart.at
  return fallback
}

/** 从投影里读出「在干啥、停在哪」 */
function digestFromValues(values, header, record) {
  const sessionId = typeof header.id === 'string' ? header.id : ''
  const titleRaw = typeof values.title === 'string' ? values.title : ''
  const titleInput = asObject(values.titleInput)
  const firstInput = asObject(titleInput.first)
  const turns = asArray(asObject(values.turnOutline).turns)
  const lastTurn = turns.length > 0 ? asObject(turns[turns.length - 1]) : {}
  const boundary = asObject(values.turnBoundary)
  const approval = asObject(values.approvalState)
  const questions = asObject(asObject(values.userQuestions).questions)
  const active = asArray(questions.active)
  const stats = asObject(values.sessionStats)
  const meta = asObject(values.sessionListMetadata)
  const goal = asObject(values.goal).current
  const cost = asObject(asObject(values.costUsage).totals)

  const createdAt = typeof header.createdAt === 'number' ? header.createdAt : 0
  const updatedAt = lastActivityAt(values, createdAt)
  const turnOpen = (boundary.openTurnStartSeq !== null && boundary.openTurnStartSeq !== undefined) || approval.turnOpen === true

  const asked = clip(typeof lastTurn.prompt === 'string' && lastTurn.prompt !== '' ? lastTurn.prompt : (typeof firstInput.text === 'string' ? firstInput.text : ''), 220)
  const said = clip(typeof lastTurn.response === 'string' ? lastTurn.response : '', 220)
  const toolName = lastToolName(values)

  let status = { key: 'idle', label: '本轮已完成，空闲' }
  let pending = ''

  if (active.length > 0) {
    status = { key: 'waiting', label: '在等你回答' }
    const question = asObject(active[0])
    const text = typeof question.question === 'string' ? question.question : typeof question.header === 'string' ? question.header : ''
    if (text !== '') pending = clip(text, 160)
  } else if (turnOpen) {
    status = { key: 'running', label: toolName !== '' ? '正在跑 ' + toolName : '正在跑' }
    const idleMs = Date.now() - updatedAt
    if (updatedAt > 0 && idleMs > STALE_RUNNING_MS) {
      status = { key: 'running', label: status.label + '（已 ' + Math.round(idleMs / 60000) + ' 分钟没动静）' }
    }
  } else if (meta.blank === true) {
    status = { key: 'blank', label: '空白会话，还没开始' }
  } else if (typeof stats.turns === 'number' && stats.turns === 0) {
    status = { key: 'blank', label: '还没开始' }
  } else if (stats.pendingCalls !== null && typeof stats.pendingCalls === 'object' && Object.keys(stats.pendingCalls).length > 0) {
    status = { key: 'running', label: '工具调用还没回来' }
  }

  let goalText = ''
  if (goal !== null && goal !== undefined && typeof goal === 'object') {
    const text = typeof goal.text === 'string' ? goal.text : typeof goal.objective === 'string' ? goal.objective : ''
    if (text !== '') goalText = clip(text, 160)
  }

  return {
    id: sessionId,
    shortId: shortSessionId(sessionId),
    title: clip(titleRaw !== '' ? titleRaw : asked, 120),
    asked,
    said,
    pending,
    goal: goalText,
    tool: toolName,
    status,
    live: record.live === true,
    persisted: record.persisted !== false,
    subagent: header.origin === 'subagent',
    depth: typeof header.delegationDepth === 'number' ? header.delegationDepth : 0,
    createdAt,
    updatedAt,
    eventCount: typeof stats.steps === 'number' ? stats.steps : 0,
    turns: typeof stats.turns === 'number' ? stats.turns : turns.length,
    cost: typeof cost.cost === 'number' ? Math.round(cost.cost * 10000) / 10000 : 0,
  }
}

/** 单条会话的摘要：投影优先，没有投影就标一句「还没有投影缓存」 */
function digestSession(ctx, record, options) {
  const header = record !== null && typeof record === 'object' && record.header !== null && typeof record.header === 'object'
    ? record.header
    : {}
  const sessionId = typeof header.id === 'string' ? header.id : ''
  if (sessionId === '') return null
  const isSubagent = header.origin === 'subagent'
  if (isSubagent && options.includeSubagents !== true) return null

  const values = projectionValues(ctx, header)
  if (values !== null) return digestFromValues(values, header, record)

  const createdAt = typeof header.createdAt === 'number' ? header.createdAt : 0
  return {
    id: sessionId,
    shortId: shortSessionId(sessionId),
    title: '',
    asked: '',
    said: '',
    pending: '',
    goal: '',
    tool: '',
    status: { key: 'blank', label: '还没有投影缓存' },
    live: record.live === true,
    persisted: record.persisted !== false,
    subagent: isSubagent,
    depth: typeof header.delegationDepth === 'number' ? header.delegationDepth : 0,
    createdAt,
    updatedAt: createdAt,
    eventCount: 0,
    turns: 0,
    cost: 0,
    noProjection: true,
  }
}

/**
 * 全量摘要。工作区顺序 = 注册表顺序（与侧边栏一致），会话按最后活动时间倒序。
 */
export async function collectDigest(ctx, config) {
  const cfg = normalizeConfig(config)
  const registry = ctx.workspaceRegistry
  const sessionQuery = ctx.sessionQuery
  const workspaces = Array.isArray(registry.list()) ? registry.list() : []
  const records = await sessionQuery.listSessions()
  const recordById = new Map()
  for (const record of Array.isArray(records) ? records : []) {
    const id = record !== null && typeof record === 'object' && record.header !== null && typeof record.header === 'object' ? record.header.id : undefined
    if (typeof id === 'string' && id !== '') recordById.set(id, record)
  }

  const budget = { left: cfg.maxSessions }
  const seen = new Set()
  const project = []
  for (const workspace of workspaces) {
    const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    const picked = []
    for (const id of ids) {
      if (budget.left <= 0) break
      if (picked.length >= cfg.perWorkspace) break
      const record = recordById.get(id)
      if (record === undefined) continue
      if (record.header.origin === 'subagent' && cfg.includeSubagents !== true) continue
      if (seen.has(id)) continue
      seen.add(id)
      picked.push(record)
      budget.left -= 1
    }
    picked.sort((a, b) => (b.header.createdAt || 0) - (a.header.createdAt || 0))
    project.push({ workspace, records: picked })
  }

  const byId = new Map()
  for (const entry of project) {
    for (const record of entry.records) {
      if (byId.has(record.header.id)) continue
      byId.set(record.header.id, digestSession(ctx, record, cfg))
    }
  }

  const result = project.map(({ workspace, records: members }) => {
    const sessions = []
    for (const record of members) {
      const digest = byId.get(record.header.id)
      if (digest !== null && digest !== undefined) sessions.push(digest)
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt)
    const counts = {
      sessions: sessions.length,
      running: sessions.filter((item) => item.status.key === 'running').length,
      waiting: sessions.filter((item) => item.status.key === 'waiting').length,
      error: sessions.filter((item) => item.status.key === 'error').length,
      live: sessions.filter((item) => item.live).length,
    }
    const lastActiveAt = sessions.reduce((max, item) => (item.updatedAt > max ? item.updatedAt : max), 0)
    return {
      id: workspace.id,
      title: typeof workspace.title === 'string' ? workspace.title : String(workspace.path || ''),
      path: typeof workspace.path === 'string' ? workspace.path : '',
      counts,
      lastActiveAt,
      sessions,
    }
  })

  result.sort((a, b) => b.lastActiveAt - a.lastActiveAt)

  const at = Date.now()
  const totals = {
    workspaces: result.length,
    sessions: result.reduce((sum, ws) => sum + ws.counts.sessions, 0),
    running: result.reduce((sum, ws) => sum + ws.counts.running, 0),
    waiting: result.reduce((sum, ws) => sum + ws.counts.waiting, 0),
    error: result.reduce((sum, ws) => sum + ws.counts.error, 0),
  }
  return { at, totals, workspaces: result }
}

/* ------------------------------------------------------------------ 复盘 */

/**
 * 把一个会话的原始事件日志摊成按轮次的可读时间线。
 * 这是「复盘某个对话中的工作流」的数据源：他要什么 → 做了什么 → 结论是什么 → 有没有没做完的。
 */
export async function buildTimeline(sessionQuery, sessionId, options) {
  const cfg = { turns: TIMELINE_TURNS, ...(options || {}) }
  const snapshot = await sessionQuery.readSession(sessionId)
  const header = snapshot !== null && typeof snapshot === 'object' && snapshot.session !== null && typeof snapshot.session === 'object' ? snapshot.session : {}
  const events = Array.isArray(snapshot.events) ? snapshot.events : []

  const turns = new Map()
  const at = (turn) => {
    if (!turns.has(turn)) turns.set(turn, { turn, asked: [], tools: [], said: [], end: '', startedAt: 0 })
    return turns.get(turn)
  }

  // user/message 的数据里没有 turn 字段（它就是 UserMessage），所以靠 turn/start 推进当前轮次
  let currentTurn = 0
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.data === null || typeof event.data !== 'object') continue
    const type = event.type
    const data = event.data
    if (type === 'turn/start' && typeof data.turn === 'number') currentTurn = data.turn
    const turnNumber = typeof data.turn === 'number' ? data.turn : currentTurn
    const slot = at(turnNumber)
    if (slot.startedAt === 0 && typeof event.time === 'number') slot.startedAt = event.time
    if (type === 'user/message') {
      const text = textOfMessage(data)
      if (text !== '') slot.asked.push(text)
    } else if (type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : ''
      if (name !== '' && !slot.tools.includes(name)) slot.tools.push(name)
    } else if (type === 'assistant/message') {
      const text = textOfMessage(data.message)
      if (text !== '') slot.said.push(text)
    } else if (type === 'turn/end') {
      const reason = data.reason !== null && typeof data.reason === 'object' && typeof data.reason.kind === 'string' ? data.reason.kind : ''
      const mapped = TURN_END_TEXT[reason]
      slot.end = mapped !== undefined ? mapped.label : reason
      if (reason === 'error' && data.reason.error !== null && typeof data.reason.error === 'object' && typeof data.reason.error.message === 'string') {
        slot.end = '出错停止：' + clip(data.reason.error.message, 160)
      }
    }
  }

  const ordered = Array.from(turns.values()).sort((a, b) => a.turn - b.turn)
  const kept = ordered.filter((item) => item.asked.length > 0 || item.tools.length > 0 || item.said.length > 0)
  const tail = kept.slice(Math.max(0, kept.length - cfg.turns))

  const lines = []
  for (const item of tail) {
    const when = item.startedAt > 0 ? new Date(item.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''
    lines.push('第 ' + item.turn + ' 轮' + (when !== '' ? '（' + when + '）' : ''))
    const asked = item.asked.join(' / ')
    if (asked !== '') lines.push('  用户说：' + clip(asked, 600))
    if (item.tools.length > 0) lines.push('  用到工具：' + item.tools.join('、'))
    if (item.said.length > 0) {
      const last = item.said[item.said.length - 1]
      lines.push('  收在：' + clip(last, 700))
    }
    if (item.end !== '') lines.push('  结束：' + item.end)
  }

  return {
    id: sessionId,
    shortId: shortSessionId(sessionId),
    title: '',
    cwd: typeof header.cwd === 'string' ? header.cwd : '',
    turnCount: ordered.length,
    shownTurns: tail.length,
    totalEvents: events.length,
    text: lines.join('\n'),
  }
}

/* ------------------------------------------------------------------ 对话 */

function chatDir() {
  return join(dshHome(), 'workspace-assistant', 'chats')
}

function chatFile(workspaceId) {
  const safe = String(workspaceId === '' || workspaceId === undefined ? 'all' : workspaceId).replace(/[^\w.-]/g, '_').slice(0, 120)
  return join(chatDir(), safe + '.json')
}

export function loadHistory(workspaceId) {
  try {
    const raw = readFileSync(chatFile(workspaceId), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.messages)) return parsed.messages.filter((item) => item !== null && typeof item === 'object')
  } catch {
    // 没有历史就是空历史
  }
  return []
}

/** 助理会话身份表：workspaceId -> sessionId，落盘保证刷新后接回同一个会话。 */
function assistantsFile() {
  return join(dshHome(), 'workspace-assistant', 'assistants.json')
}

export function readAssistants() {
  try {
    const parsed = JSON.parse(readFileSync(assistantsFile(), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.assistants !== null && typeof parsed.assistants === 'object') return parsed.assistants
  } catch {
    // 没有身份表就是第一次用
  }
  return {}
}

function writeAssistants(table) {
  try {
    mkdirSync(join(dshHome(), 'workspace-assistant'), { recursive: true })
    writeFileSync(assistantsFile(), JSON.stringify({ at: Date.now(), assistants: table }, null, 1), 'utf8')
  } catch {
    // 落盘失败不影响当次使用
  }
}

export function saveHistory(workspaceId, messages) {
  try {
    mkdirSync(chatDir(), { recursive: true })
    const kept = messages.slice(-200)
    writeFileSync(chatFile(workspaceId), JSON.stringify({ workspaceId, at: Date.now(), messages: kept }, null, 1), 'utf8')
  } catch {
    // 留档失败不影响对话
  }
}

/** 摘要压成给模型看的一段文字（不是给用户看的 JSON） */
export function digestAsPrompt(digest, scope) {
  const lines = []
  const workspaces = digest.workspaces.filter((ws) => scope === '' || scope === 'all' || ws.id === scope)
  lines.push('现在是 ' + new Date(digest.at).toLocaleString('zh-CN') + '。')
  lines.push('工作区共 ' + digest.totals.sessions + ' 个会话；正在跑 ' + digest.totals.running + ' 个，在等人回答 ' + digest.totals.waiting + ' 个，出错 ' + digest.totals.error + ' 个。')
  for (const workspace of workspaces) {
    lines.push('')
    lines.push('【工作区】' + workspace.title + '（' + workspace.path + '）')
    if (workspace.sessions.length === 0) {
      lines.push('- 没有会话')
      continue
    }
    for (const session of workspace.sessions) {
      const bits = ['- #' + session.shortId + '「' + (session.title !== '' ? session.title : session.asked !== '' ? clip(session.asked, 40) : '未命名') + '」']
      bits.push('状态：' + session.status.label)
      if (session.live) bits.push('live')
      if (session.subagent) bits.push('子代理')
      if (session.asked !== '') bits.push('在做：' + session.asked)
      if (session.said !== '') bits.push('最近说：' + session.said)
      if (session.pending !== '') bits.push('待处理：' + session.pending)
      bits.push('最后活动：' + new Date(session.updatedAt).toLocaleString('zh-CN'))
      lines.push(bits.join(' | '))
    }
  }
  return lines.join('\n')
}

export const ASSISTANT_SYSTEM = [
  '你是「工作区助理」，常驻在 DeepSeek Harness 侧边栏里的一个工作区助手。',
  '',
  '你手上有这个工作区里所有会话的摘要：每个会话在做什么、停在哪、多久之前动过。当用户点名某个会话时，你还会拿到那个会话的工作流时间线。',
  '你看不到会话之外的东西，也不能替用户执行工具；你的价值是「说清楚现状 + 给出下一步」，不是替他去干活。',
  '',
  '说话方式：',
  '- 中文，短句，先给结论再补细节。',
  '- 指代会话时写「#短id 标题」。',
  '- 用户问进展/卡在哪：按会话逐条说，先说需要他处理的和出错的。',
  '- 用户说「复盘 #xxxx」：按轮次讲清楚他要什么、做了什么、收在哪、还剩什么没做完。',
  '- 用户说「接着做 / 分派」：给出可以直接粘到那个会话里的下一步指令，并说明在哪个会话执行。',
  '- 摘要里没有的信息就说没有；不要编造会话内容、文件路径或结论。',
  '- 不要用一级标题，不要用表格，列表用「-」；代码用 ``` 围栏。',
].join('\n')

/** 选调用路由：配置优先，否则跟随 DSH 当前默认模型 */
export function pickRoute(ctx, config) {
  if (config.provider !== '' && config.model !== '') {
    return { provider: config.provider, model: config.model }
  }
  const svc = ctx !== null && typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined
  const selection = svc !== undefined && svc !== null && typeof svc.currentSelection === 'function' ? svc.currentSelection() : undefined
  if (selection !== undefined && selection !== null && typeof selection.provider === 'string' && selection.provider !== '') {
    const model = typeof selection.model === 'string' ? selection.model : typeof selection.name === 'string' ? selection.name : ''
    if (model !== '') return { provider: selection.provider, model }
  }
  throw new Error('没有可用的模型：先在 DSH 里选一个默认模型，或在插件配置里指定 provider + model')
}

function toLlmMessage(item) {
  return {
    id: randomUUID(),
    role: item.role === 'assistant' ? 'assistant' : 'user',
    content: [{ type: 'text', text: String(item.text || '') }],
    source: item.role === 'assistant'
      ? { kind: 'model', provider: 'dsh-workspace-assistant', model: 'dsh-workspace-assistant' }
      : { kind: 'user' },
  }
}

/**
 * 流式跑一次对话。onDelta 收到增量文本；返回完整回复。
 */
export async function streamChat(ctx, options) {
  const { system, history, message, route, maxTokens, timeoutMs, signal, onDelta } = options
  const llm = ctx.llm !== undefined ? ctx.llm : typeof ctx.get === 'function' ? ctx.get('llm') : undefined
  if (llm === undefined || llm === null || typeof llm.prepareCall !== 'function') throw new Error('llm 服务不可用')

  const timer = setTimeout(() => {
    if (signal !== undefined && typeof signal.abort === 'function') signal.abort()
  }, timeoutMs)
  try {
    const call = await llm.prepareCall({ provider: route.provider, model: route.model, maxTokens }, signal, (controls) => controls)
    const messages = [
      ...history.map(toLlmMessage),
      { id: randomUUID(), role: 'user', content: [{ type: 'text', text: message }], source: { kind: 'user' } },
    ]
    let out = ''
    let failure = null
    for await (const chunk of call.stream({ ...call.config, messages, system, signal })) {
      if (signal !== undefined && signal.aborted) break
      if (chunk === null || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        out += chunk.text
        if (typeof onDelta === 'function') onDelta(chunk.text)
      } else if (chunk.type === 'finish') {
        const kind = chunk.reason !== null && typeof chunk.reason === 'object' && typeof chunk.reason.kind === 'string' ? chunk.reason.kind : ''
        if (kind === 'error' || kind === 'aborted') {
          failure = chunk.reason.failure !== null && typeof chunk.reason.failure === 'object' && typeof chunk.reason.failure.message === 'string'
            ? chunk.reason.failure.message
            : kind
        }
      }
    }
    if (failure !== null) throw new Error(failure)
    return out.trim()
  } finally {
    clearTimeout(timer)
  }
}

/* ------------------------------------------------------------ HTTP 小工具 */

export function isSameOrigin(req) {
  const headers = req !== null && typeof req === 'object' && req.headers !== null && typeof req.headers === 'object' ? req.headers : {}
  const source = typeof headers.origin === 'string' ? headers.origin : typeof headers.referer === 'string' ? headers.referer : ''
  if (source === '') return true
  try {
    const parsed = new URL(source)
    const host = typeof headers.host === 'string' ? headers.host : ''
    if (host === '') return false
    return parsed.host === host
  } catch {
    return false
  }
}

function writeJson(res, status, body) {
  if (res === undefined || res === null || res.destroyed === true || res.writableEnded === true) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

function dumpDebug(payload) {
  try {
    const dir = join(dshHome(), 'logs', 'workspace-assistant')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'last-digest.json'), JSON.stringify(payload), 'utf8')
  } catch {
    // 留档失败不影响功能
  }
}

/* ------------------------------------------------------------------ apply */

/** 宿主半的构建标记：重启后看 boot.log 就能确认跑的是哪一版代码 */
const BUILD = 'v0.9.2-dafeiyu'

export function apply(ctx, config) {
  const cfg = normalizeConfig(config)
  try {
    const dir = join(dshHome(), 'logs', 'workspace-assistant')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'boot.log'), new Date().toISOString() + ' ' + BUILD + ' pid=' + process.pid + '\n', { flag: 'a' })
  } catch {
    // 留档失败不影响功能
  }
  let cache = null
  let inflight = null

  async function getDigest(force) {
    const now = Date.now()
    if (!force && cache !== null && now - cache.at < cfg.cacheTtlMs) return cache
    if (inflight !== null) return inflight
    inflight = (async () => {
      try {
        const payload = await collectDigest(ctx, cfg)
        cache = { at: payload.at, payload }
        dumpDebug(payload)
        return cache
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  ctx.inject(['webServer'], (serverCtx) => {
    const webServer = serverCtx.webServer !== undefined
      ? serverCtx.webServer
      : typeof serverCtx.get === 'function' ? serverCtx.get('webServer') : undefined
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return

    const register = (path, handler) => serverCtx.effect(
      () => webServer.register({ kind: 'exact', path, handler }),
      'workspace-assistant: ' + path,
    )

    const serveAsset = (filename, contentType) => async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const data = readFileSync(join(ASSETS_DIR, filename))
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'public, max-age=86400' })
        res.end(data)
      } catch (error) {
        writeJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    register('/api/workspace-assistant/asset/avatar.jpg', serveAsset('dafeiyu-avatar.jpg', 'image/jpeg'))

    /* 摘要 */
    register('/api/workspace-assistant/digest', async (req, res) => {
      const startedAt = Date.now()
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const url = new URL(String(req.url || '/'), 'http://localhost')
        const scope = url.searchParams.get('workspace') || 'all'
        const force = url.searchParams.get('force') === '1'
        const snapshot = await getDigest(force)
        const payload = snapshot.payload
        const workspaces = scope === 'all' ? payload.workspaces : payload.workspaces.filter((ws) => ws.id === scope)
        writeJson(res, 200, {
          ok: true,
          build: BUILD,
          at: payload.at,
          totals: payload.totals,
          scope,
          workspaces,
          ms: Date.now() - startedAt,
          cached: force !== true && Date.now() - snapshot.at < cfg.cacheTtlMs,
        })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error), ms: Date.now() - startedAt })
      }
    })

    /* 调试：客户端 bundle 到底有没有进浏览器组合图 */
    register('/api/workspace-assistant/boot', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const modules = ctx.get('clientModules')
        if (modules === undefined) return writeJson(res, 200, { ok: true, build: BUILD, available: false })
        const graph = typeof modules.graph === 'function' ? modules.graph() : null
        const raw = graph !== null && graph !== undefined && Array.isArray(graph.entries) ? graph.entries : []
        const entries = raw.map(entry => ({ id: entry.id, url: entry.url, rev: entry.rev, inject: entry.inject, immediately: entry.immediately, external: entry.external }))
        const mine = entries.filter(entry => String(entry.id).includes('workspace-assistant'))
        let clientPath = null
        try { clientPath = typeof modules.clientPath === 'function' ? modules.clientPath('dsh-workspace-assistant') : null } catch (probeError) { clientPath = 'ERR:' + String(probeError !== null && probeError !== undefined && probeError.message !== undefined ? probeError.message : probeError) }
        const batches = graph !== null && graph !== undefined && Array.isArray(graph.batches) ? graph.batches : []
        return writeJson(res, 200, { ok: true, build: BUILD, available: true, rev: graph !== null && graph !== undefined ? graph.rev : null, total: entries.length, mine, clientPath, batches })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
      }
    })

    /* 助理会话的身份表：一个工作区固定一个助理会话，刷新页面不会长出新会话 */
    register('/api/workspace-assistant/assistant', async (req, res) => {
      if (req.method === 'GET') {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const workspace = url.searchParams.get('workspace') ?? 'all'
        const table = readAssistants()
        return writeJson(res, 200, { ok: true, workspace, sessionId: table[workspace] ?? null })
      }
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '只支持 GET / POST' })
      let body
      try { body = await readJsonBody(req) } catch (error) {
        return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      const workspace = typeof body.workspace === 'string' && body.workspace !== '' ? body.workspace : 'all'
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
      const table = readAssistants()
      if (sessionId === '') delete table[workspace]
      else table[workspace] = sessionId
      writeAssistants(table)
      return writeJson(res, 200, { ok: true, workspace, sessionId: table[workspace] ?? null })
    })

    /* 健康检查：preset 是否挂上、/compact 是否可用、会话规模 */
    register('/api/workspace-assistant/health', async (req, res) => {
      const out = { ok: true, build: BUILD }
      try {
        const presets = await ctx.get('agentPresets').list()
        const roster = Array.isArray(presets) ? presets : (Array.isArray(presets && presets.presets) ? presets.presets : [])
        out.presets = roster.map(function (row) { return row !== null && row !== undefined ? row.id : null }).filter(Boolean)
        out.hasAssistantPreset = out.presets.indexOf('workspace-assistant') >= 0
        out.rootHasCompaction = Boolean(ctx.get('compaction'))
        const sessions = ctx.get('sessions').list()
        out.liveSessions = Array.isArray(sessions) ? sessions.length : -1
        const agents = ctx.get('agents').list()
        const sample = Array.isArray(agents) && agents.length > 0 ? agents[agents.length - 1] : null
        if (sample !== null && sample !== undefined) {
          try {
            const found = await ctx.get('commands').find(sample, 'compact')
            out.compactCommand = Boolean(found)
          } catch (findError) { out.compactCommand = 'ERR ' + String(findError && findError.message ? findError.message : findError) }
        }
      } catch (error) {
        out.error = error !== null && typeof error.message === 'string' ? error.message : String(error)
      }
      return writeJson(res, 200, out)
    })

    /* 浏览器半的自诊断落盘：DOM 结构、内联样式是否生效、路由真实可达性 */
    register('/api/workspace-assistant/report', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const body = await readJsonBody(req)
        const dir = join(dshHome(), 'logs', 'workspace-assistant')
        mkdirSync(dir, { recursive: true })
        const isBeacon = body !== null && body !== undefined && body.probe !== undefined
        if (isBeacon === false) writeFileSync(join(dir, 'last-client-diagnostics.json'), JSON.stringify({ at: Date.now(), body }, null, 2), 'utf8')
        try {
          /* error 字段优先存 detail：入口故障时得看得到完整报错，而不是只有 probe 名。 */
          const probe = body !== null && body !== undefined && body.probe !== undefined ? body.probe : 'diag'
          const detail = body !== null && body !== undefined
            ? (body.detail !== undefined && body.detail !== null ? body.detail : (body.error !== undefined ? body.error : null))
            : null
          appendFileSync(join(dir, 'client-probe.log'), JSON.stringify({ at: Date.now(), probe, error: detail === null ? null : String(detail).slice(0, 400) }) + String.fromCharCode(10), 'utf8')
        } catch (logError) { void logError }
        return writeJson(res, 200, { ok: true, build: BUILD })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
      }
    })

    /* 复盘时间线 */
    register('/api/workspace-assistant/timeline', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const url = new URL(String(req.url || '/'), 'http://localhost')
        const sessionId = url.searchParams.get('id') || ''
        if (sessionId === '') return writeJson(res, 400, { ok: false, error: '缺少 id' })
        const timeline = await buildTimeline(ctx.sessionQuery, sessionId, {})
        writeJson(res, 200, { ok: true, ...timeline })
      } catch (error) {
        writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
      }
    })

    /* 对话：GET 取历史，POST NDJSON 流式回复（同一路径只能注册一次） */
    register('/api/workspace-assistant/chat', async (req, res) => {
      const method = String(req.method || 'GET').toUpperCase()
      if (method === 'GET') {
        try {
          if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
          const url = new URL(String(req.url || '/'), 'http://localhost')
          const workspaceId = url.searchParams.get('workspace') || 'all'
          return writeJson(res, 200, { ok: true, workspaceId, messages: loadHistory(workspaceId) })
        } catch (error) {
          return writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
        }
      }
      if (method !== 'POST') return writeJson(res, 405, { ok: false, error: 'method not allowed' })
      const controller = new AbortController()
      let closed = false
      res.on('close', () => {
        closed = true
        controller.abort()
      })
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const body = await readJsonBody(req)
        const message = typeof body.message === 'string' ? body.message.trim() : ''
        if (message === '') return writeJson(res, 400, { ok: false, error: '消息为空' })
        const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : 'all'
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''

        const route = pickRoute(ctx, cfg)

        // 上下文：工作区摘要 +（点名时）该会话的工作流时间线
        const snapshot = await getDigest(false)
        let context = digestAsPrompt(snapshot.payload, workspaceId)
        if (sessionId !== '') {
          try {
            const timeline = await buildTimeline(ctx.sessionQuery, sessionId, { turns: 8 })
            context += '\n\n【用户正在看的会话 ' + timeline.shortId + ' 的工作流时间线】\n' + timeline.text
          } catch (error) {
            context += '\n\n（用户点名了会话 ' + sessionId + '，但读它的日志失败：' + (error !== null && typeof error.message === 'string' ? error.message : String(error)) + '）'
          }
        }

        const history = loadHistory(workspaceId).slice(-HISTORY_LIMIT)
        const system = ASSISTANT_SYSTEM + '\n\n=== 工作区现状 ===\n' + context

        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        })
        const send = (obj) => {
          if (closed) return
          try {
            res.write(JSON.stringify(obj) + '\n')
          } catch {
            closed = true
          }
        }

        const reply = await streamChat(ctx, {
          system,
          history,
          message,
          route,
          maxTokens: cfg.maxTokens,
          timeoutMs: cfg.timeoutMs,
          signal: controller.signal,
          onDelta: (text) => send({ type: 'delta', text }),
        })

        const messages = [...history, { role: 'user', text: message, at: Date.now() }, { role: 'assistant', text: reply, at: Date.now() }]
        saveHistory(workspaceId, messages)
        send({ type: 'done', reply, provider: route.provider, model: route.model })
        if (!res.writableEnded) res.end()
      } catch (error) {
        const message = error !== null && error.message !== undefined ? String(error.message) : String(error)
        if (res.headersSent !== true) {
          writeJson(res, 500, { ok: false, error: message })
        } else {
          if (!closed && !res.writableEnded) {
            try {
              res.write(JSON.stringify({ type: 'error', error: message }) + '\n')
            } catch {
              // 已经断了
            }
            res.end()
          }
        }
      }
    })
  })

  // 起手预热：缩短到 1.5s，避免冷启动首击等待
  ctx.effect(() => {
    const timer = setTimeout(() => {
      getDigest(false).catch(() => {})
    }, 1500)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearTimeout(timer)
  }, 'workspace-assistant: prewarm')
}