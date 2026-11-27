/**
 * fatfish-persona-assistant — 宿主半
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
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')

export const name = 'fatfish-persona-assistant'

export const inject = ['workspaceRegistry', 'sessionQuery']

const CACHE_TTL_MS = 15000
const MAX_SESSIONS_TOTAL = 80
const MAX_SESSIONS_PER_WORKSPACE = 20
const CONCURRENCY = 3
const MAX_SESSIONS_DETAIL = 6
const MAX_BODY_BYTES = 256 * 1024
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
/** 会话事件里会混进注入的 system-reminder / 环境块，复盘材料不该把这些搬给模型看 */
export function stripInjected(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .replace(/<[a-z-]+-reminder>[\s\S]*?<\/[a-z-]+-reminder>/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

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

  /* 投影里能看到的「出错」信号：模型重试记录、最后一步边界是 error、上下文将满 */
  const retry = asObject(values.llmRetry)
  const retryActive = retry !== null && Object.keys(retry).length > 0
  const pressure = asObject(values.contextPressure)
  const windowTokens = typeof pressure.contextWindow === 'number' ? pressure.contextWindow : 0
  const usedTokens = typeof pressure.pressureTokens === 'number' ? pressure.pressureTokens : 0
  const pressureRatio = windowTokens > 0 ? usedTokens / windowTokens : 0
  const lastStepBoundary = asObject(boundary.lastStepBoundary)
  const stepFailed = lastStepBoundary !== null && lastStepBoundary.kind === 'error'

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
  } else if (stepFailed) {
    status = { key: 'error', label: '最后一步报错了，需要看复盘' }
  } else if (retryActive) {
    status = { key: 'error', label: '模型调用在重试' }
  } else if (pressureRatio >= 0.95) {
    status = { key: 'error', label: '上下文快满了（' + Math.round(pressureRatio * 100) + '%），建议 /compact' }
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

  /* 先把每个工作区的候选会话都折成摘要（投影读很便宜），再按「最近活跃」挑选：
     避免注册表顺序靠后的工作区被预算饿死，也避免按创建时间挑到最老的那批。 */
  const prepared = []
  for (const workspace of workspaces) {
    const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
    const candidates = []
    for (const id of ids) {
      const record = recordById.get(id)
      if (record === undefined) continue
      if (record.header.origin === 'subagent' && cfg.includeSubagents !== true) continue
      const digest = digestSession(ctx, record, cfg)
      if (digest === null) continue
      candidates.push(digest)
    }
    candidates.sort((left, right) => right.updatedAt - left.updatedAt)
    prepared.push({ workspace, candidates, topAt: candidates.length > 0 ? candidates[0].updatedAt : 0 })
  }
  prepared.sort((left, right) => right.topAt - left.topAt)

  const budget = { left: cfg.maxSessions }
  const seen = new Set()
  const project = prepared.map(({ workspace, candidates }) => {
    const picked = []
    for (const digest of candidates) {
      if (budget.left <= 0) break
      if (picked.length >= cfg.perWorkspace) break
      if (seen.has(digest.id)) continue
      seen.add(digest.id)
      picked.push(digest)
      budget.left -= 1
    }
    return { workspace, sessions: picked }
  })

  const result = project.map(({ workspace, sessions }) => {
    sessions.sort((left, right) => right.updatedAt - left.updatedAt)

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
      const text = stripInjected(textOfMessage(data))
      if (text !== '') slot.asked.push(text)
    } else if (type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : ''
      if (name !== '' && !slot.tools.includes(name)) slot.tools.push(name)
    } else if (type === 'assistant/message') {
      const text = stripInjected(textOfMessage(data.message))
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

/* ------------------------------------------------------------------ 身份表 */

/** 助理会话身份表：仅保留全局唯一顶栏入口 all -> sessionId，落盘保证刷新后焊死同一个会话。 */
function assistantsFile() {
  return join(dshHome(), 'workspace-assistant', 'assistants.json')
}

export function assistantsBackupFile() {
  return assistantsFile() + '.bak'
}

export function assistantHomeDir() {
  const dir = join(dshHome(), 'workspace-assistant', 'home')
  try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
  return dir
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function parseAssistants(text) {
  const parsed = JSON.parse(text)
  if (parsed === null || typeof parsed !== 'object') return null
  const table = parsed.assistants
  if (table === null || typeof table !== 'object') return null
  return table
}

/** 读身份表：主文件缺失或损坏时退回 .bak，仍读不到就返回空表 */
export function readAssistants() {
  for (const file of [assistantsFile(), assistantsBackupFile()]) {
    try {
      const table = parseAssistants(readFileSync(file, 'utf8'))
      if (table !== null) return table
    } catch { /* 试下一个候选 */ }
  }
  return {}
}

/** 原子写：先落 .tmp 再 rename，并把上一版留成 .bak */
function writeAssistants(table) {
  const file = assistantsFile()
  try {
    mkdirSync(join(dshHome(), 'workspace-assistant'), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ at: Date.now(), assistants: table }, null, 1), 'utf8')
    try {
      const previous = readFileSync(file, 'utf8')
      if (previous.trim() !== '') writeFileSync(assistantsBackupFile(), previous, 'utf8')
    } catch { /* 首次写没有旧版本可备份 */ }
    renameSync(tmp, file)
  } catch {
    // 落盘失败不影响当次使用
  }
}

/** 启动自愈：身份表丢了就从独立目录里最近的 workspace-assistant 会话认领回来 */
export async function claimAssistantSession(ctx) {
  const known = readAssistants()
  if (typeof known.all === 'string' && known.all.trim() !== '') return known.all.trim()
  try {
    const homeNorm = normalizePath(assistantHomeDir())
    const records = await ctx.sessionQuery.listSessions()
    const newest = (Array.isArray(records) ? records : [])
      .filter((record) => record && record.header && normalizePath(record.header.cwd) === homeNorm)
      .filter((record) => record.header.agentPreset === 'workspace-assistant')
      .sort((a, b) => (b.header.createdAt || 0) - (a.header.createdAt || 0))[0]
    if (newest && typeof newest.header.id === 'string' && newest.header.id !== '') {
      writeAssistants({ all: newest.header.id })
      return newest.header.id
    }
  } catch { /* 认领失败就让客户端新建 */ }
  return ''
}

/** 校验某个 sessionId 是否合法的大肥鱼独立会话（存在、独立目录、不属于任何用户工作区） */
async function validateMacroSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return { valid: false, reason: 'empty' }
  const homeNorm = normalizePath(assistantHomeDir())
  try {
    const workspaces = Array.isArray(ctx.workspaceRegistry.list()) ? ctx.workspaceRegistry.list() : []
    for (const ws of workspaces) {
      if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) {
        return { valid: false, reason: 'owned-by-workspace' }
      }
    }
    const records = await ctx.sessionQuery.listSessions()
    const match = Array.isArray(records)
      ? records.find((r) => r && r.header && r.header.id === sessionId)
      : undefined
    if (!match || !match.header) return { valid: false, reason: 'not-found' }
    if (normalizePath(match.header.cwd) !== homeNorm) return { valid: false, reason: 'wrong-cwd' }
    return { valid: true }
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 身份表的写入目标必须是「助理自己的会话」：
 * 存在的 session，且 cwd 是独立目录，或 preset 已经是 workspace-assistant。
 * 否则任何人都能把顶栏入口指到别人的工作区会话上。
 */
async function validateAssistantTarget(ctx, sessionId) {
  try {
    const homeNorm = normalizePath(assistantHomeDir())
    const records = await ctx.sessionQuery.listSessions()
    const match = Array.isArray(records) ? records.find((r) => r && r.header && r.header.id === sessionId) : undefined
    /* 会话还没进 sessionQuery（刚创建）时不拦：此时没有可被劫持的真实会话，
       写进去的悬空指针由 GET 侧 validateMacroSession 兜底。 */
    if (match === undefined || match === null || !match.header) return { valid: true, reason: 'not-registered-yet' }
    if (normalizePath(match.header.cwd) === homeNorm) return { valid: true }
    if (match.header.agentPreset === 'workspace-assistant') return { valid: true }
    return { valid: false, reason: 'not-an-assistant-session' }
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : String(error) }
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

/** 先写 .tmp 再 rename，避免进程被杀时留下半截 JSON */
export function writeFileAtomic(file, text) {
  try {
    const tmp = file + '.tmp'
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
    return true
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
    writeFileAtomic(join(dir, 'last-digest.json'), JSON.stringify(payload))
  } catch {
    // 留档失败不影响功能
  }
}

/* ------------------------------------------------------------------ apply */

/** 宿主半的构建标记：从 package.json 读版本拼出来，重启后看 boot.log 就能确认跑的是哪一版代码，且不会和 package.json 脱节 */
const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const BUILD = 'v' + PKG.version + '-dafeiyu-standalone'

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

    /* 查询单个会话的 agentPreset 与是否空白（毫秒级，不解压事件日志） */
    register('/api/workspace-assistant/session-meta', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const url = new URL(String(req.url || '/'), 'http://localhost')
        const sessionId = (url.searchParams.get('id') || '').trim()
        if (sessionId === '') return writeJson(res, 400, { ok: false, error: '缺少 id' })

        let agentPreset = ''
        let blank = false
        try {
          const agentsSvc = ctx.get('agents')
          const presetsSvc = ctx.get('agentPresets')
          const agents = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : []
          const match = Array.isArray(agents)
            ? agents.find((a) => a && a.session && a.session.id === sessionId)
            : undefined
          if (match && match.session) {
            if (presetsSvc && typeof presetsSvc.presetForSession === 'function') {
              const found = presetsSvc.presetForSession(match.session)
              if (typeof found === 'string') agentPreset = found
            }
            const boundary = agentsSvc && typeof agentsSvc.turnBoundaryOf === 'function' ? agentsSvc.turnBoundaryOf(match.session) : null
            if (boundary && boundary.openTurnStartSeq === null && (!boundary.lastTurn || boundary.lastTurn === 0)) {
              blank = true
            }
          }
        } catch {
          // 回退到投影缓存
        }

        if (agentPreset === '') {
          const rows = cachedProjectionRows(sessionId)
          if (rows !== null) {
            const p = rows.agentPreset
            if (p && typeof p === 'object' && typeof p.val === 'string') agentPreset = p.val
            const meta = rows.sessionListMetadata
            if (meta && typeof meta === 'object' && meta.val && meta.val.blank === true) blank = true
          }
        }
        return writeJson(res, 200, { ok: true, sessionId, agentPreset, blank })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

    /* 强制将某个空白会话切换为指定 agentPreset（确保大肥鱼界面默认在大肥鱼 mode） */
    register('/api/workspace-assistant/session-preset', async (req, res) => {
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '只支持 POST' })
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        const agentPreset = typeof body.agentPreset === 'string' ? body.agentPreset.trim() : ''
        if (sessionId === '' || agentPreset === '') return writeJson(res, 400, { ok: false, error: '缺少 sessionId 或 agentPreset' })
        /* 这条路由只服务于「把大肥鱼的会话焊在 workspace-assistant preset 上」，不许当通用切 preset 用 */
        if (agentPreset !== 'workspace-assistant') return writeJson(res, 400, { ok: false, error: '只允许 agentPreset=workspace-assistant' })

        const agentsSvc = ctx.get('agents')
        const presetsSvc = ctx.get('agentPresets')
        const agents = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : []
        const match = Array.isArray(agents)
          ? agents.find((a) => a && a.session && a.session.id === sessionId)
          : undefined
        if (!match) return writeJson(res, 200, { ok: false, reason: 'agent-not-live' })
        if (!presetsSvc || typeof presetsSvc.select !== 'function') return writeJson(res, 200, { ok: false, reason: 'preset-select-unavailable' })

        const selected = await presetsSvc.select(match, agentPreset)
        return writeJson(res, 200, { ok: true, sessionId, agentPreset: selected })
      } catch (error) {
        return writeJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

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
        const mine = entries.filter(entry => /fatfish|workspace-assistant/.test(String(entry.id)))
        let clientPath = null
        try { clientPath = typeof modules.clientPath === 'function' ? modules.clientPath('fatfish-persona-assistant') : null } catch (probeError) { clientPath = 'ERR:' + String(probeError !== null && probeError !== undefined && probeError.message !== undefined ? probeError.message : probeError) }
        const batches = graph !== null && graph !== undefined && Array.isArray(graph.batches) ? graph.batches : []
        return writeJson(res, 200, { ok: true, build: BUILD, available: true, rev: graph !== null && graph !== undefined ? graph.rev : null, total: entries.length, mine, clientPath, batches })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
      }
    })

    /* 独立大肥鱼唯一会话真源：校验独立目录与工作区隔离，自动清理旧工作区映射 */
    register('/api/workspace-assistant/macro-session', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const cwd = assistantHomeDir()
        if (req.method === 'GET') {
          const table = readAssistants()
          let candidate = typeof table.all === 'string' ? table.all.trim() : ''
          if (candidate === '') candidate = await claimAssistantSession(ctx)
          const check = await validateMacroSession(ctx, candidate)
          if (check.valid) {
            /* 清理除 all 以外的任何旧工作区映射 */
            if (Object.keys(table).some((k) => k !== 'all')) writeAssistants({ all: candidate })
            /* 若 live agent 的 preset 漂移，顺手切回 workspace-assistant */
            try {
              const agentsSvc = ctx.get('agents')
              const presetsSvc = ctx.get('agentPresets')
              const agents = agentsSvc && typeof agentsSvc.list === 'function' ? agentsSvc.list() : []
              const live = Array.isArray(agents) ? agents.find((a) => a && a.session && a.session.id === candidate) : undefined
              if (live && live.session && presetsSvc && typeof presetsSvc.presetForSession === 'function' && typeof presetsSvc.select === 'function') {
                const cur = presetsSvc.presetForSession(live.session)
                if (typeof cur === 'string' && cur !== 'workspace-assistant') {
                  await presetsSvc.select(live, 'workspace-assistant')
                }
              }
            } catch { /* ignore */ }
            return writeJson(res, 200, { ok: true, sessionId: candidate, cwd, needCreate: false })
          }
          return writeJson(res, 200, { ok: true, sessionId: null, cwd, needCreate: true, reason: check.reason })
        }
        if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '只支持 GET / POST' })
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') return writeJson(res, 400, { ok: false, error: '缺少 sessionId' })
        const verdict = await validateAssistantTarget(ctx, sessionId)
        if (verdict.valid !== true) return writeJson(res, 409, { ok: false, error: 'invalid-session', reason: verdict.reason })
        /* 只保留顶部单入口唯一映射，彻底清空旧条目 */
        writeAssistants({ all: sessionId })
        return writeJson(res, 200, { ok: true, sessionId, cwd })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })

    /* 助理会话的身份表：保留兼容，只维护顶部单入口 all */
    register('/api/workspace-assistant/assistant', async (req, res) => {
      if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
      if (req.method === 'GET') {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const workspace = url.searchParams.get('workspace') ?? 'all'
        const table = readAssistants()
        return writeJson(res, 200, { ok: true, workspace, sessionId: workspace === 'all' ? (table.all ?? null) : null, cwd: assistantHomeDir() })
      }
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '只支持 GET / POST' })
      let body
      try { body = await readJsonBody(req) } catch (error) {
        return writeJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
      if (sessionId === '') writeAssistants({})
      else {
        const verdict = await validateAssistantTarget(ctx, sessionId)
        if (verdict.valid !== true) return writeJson(res, 409, { ok: false, error: 'invalid-session', reason: verdict.reason })
        writeAssistants({ all: sessionId })
      }
      return writeJson(res, 200, { ok: true, workspace: 'all', sessionId: sessionId || null, cwd: assistantHomeDir() })
    })

    /* 工作区归属表：给浏览器半做侧边栏隔离（客户端 workspaces 服务没有快照接口） */
    register('/api/workspace-assistant/workspace-map', async (req, res) => {
      try {
        if (!isSameOrigin(req)) return writeJson(res, 403, { ok: false, error: 'forbidden: cross-origin request' })
        const list = ctx.workspaceRegistry.list()
        const workspaces = (Array.isArray(list) ? list : []).map((ws) => ({
          id: String(ws && ws.id !== undefined ? ws.id : ''),
          title: typeof (ws && ws.title) === 'string' ? ws.title : String((ws && ws.path) || ''),
          path: typeof (ws && ws.path) === 'string' ? ws.path : '',
          sessionIds: Array.isArray(ws && ws.sessionIds) ? ws.sessionIds.map(String) : [],
        }))
        const archived = ctx.workspaceRegistry.archivedSessionIds
        return writeJson(res, 200, {
          ok: true,
          build: BUILD,
          at: Date.now(),
          workspaces,
          archivedSessionIds: Array.isArray(archived) ? archived.map(String) : [],
        })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: error !== null && typeof error.message === 'string' ? error.message : String(error) })
      }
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
        if (isBeacon === false) writeFileAtomic(join(dir, 'last-client-diagnostics.json'), JSON.stringify({ at: Date.now(), body }, null, 2))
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
  })
}