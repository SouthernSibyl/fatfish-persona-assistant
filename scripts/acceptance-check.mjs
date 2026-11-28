#!/usr/bin/env node
/**
 * F1–F14 验收自检（静态）：只读两仓源码，逐条核对「这条约束还在不在」。
 * 真机部分（重启后 /health、session-meta 404、点芯片）不在这里，另外验。
 *
 *   node scripts/acceptance-check.mjs
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')
const ctxRepo = join(repo, '..', 'dsh-workspace-assistant-context')
const read = (p) => readFileSync(p, 'utf8')
const client = read(join(repo, 'lib/client.js'))
const host = read(join(repo, 'lib/index.js'))
const ctxLib = read(join(ctxRepo, 'lib/index.js'))
const ctxYml = read(join(ctxRepo, 'cordis.patch.yml'))
const pkg = JSON.parse(read(join(repo, 'package.json')))

const rows = []
const check = (id, title, ok, detail = '') => rows.push({ id, title, ok, detail })
const has = (text, needle) => text.includes(needle)

check('F1', 'loader id 用包名', has(client, "id: 'fatfish-persona-assistant'"))
check('F2', 'inject 含 layout / uiWorkspace', /const inject = \[[^\]]*'layout'[^\]]*'uiWorkspace'/.test(client))
check('F3', '身份表 .bak 回退 + 会话认领', has(host, '.bak') && has(host, 'claimAssistantSession'))
check('F4', 'preset 只留工具输出裁剪', has(ctxYml, 'wa-tool-result-pruner') && !has(ctxYml, 'wa-compaction-basic') && !has(ctxYml, 'wa-command-compact'))
check('F5', '快照排除子代理', /header\.origin === 'subagent'/.test(ctxLib) && has(ctxLib, 'SUBAGENT_IDS'))
check('F6', 'pendingCalls 兼容对象', has(ctxLib, 'pendingCalls') && /typeof value === 'object'/.test(ctxLib))
check('F7', '快照 order 126/127 + 时效提示', has(ctxLib, 'CORE_MEMORY_ORDER = 126') && has(ctxLib, 'CONTEXT_ORDER = 127'))
check('F8', 'digest 有 error 分支 + 按最近活跃挑', has(host, "'最后一步报错了" ) && /candidates\.sort\(\(left, right\) => right\.updatedAt - left\.updatedAt\)/.test(host))
check('F9', '/assistant 同源校验 + 原子写', /register\('\/api\/workspace-assistant\/assistant'[^\n]*\n\s*if \(!isSameOrigin\(req\)\)/.test(host) && has(host, 'writeFileAtomic'))
check('F10', '复盘芯片 + stripInjected', has(client, 'ReviewChips') && has(client, 'buildReviewText') && has(host, 'export function stripInjected'))
check('F11', '工具面含 shell + delegationCwd 开关', has(ctxYml, 'tool-pwsh') && has(ctxYml, 'tool-bash') && has(ctxYml, 'delegationCwd: true'))
check('F12', '面板无建议芯片', !has(client, 'SUGGESTS'))
check('F13', '版本五处一致', versionOk(), 'node scripts/version-check.mjs')
check('F14', '死路由已删', !has(host, "register('/api/workspace-assistant/session-meta'") && !has(host, "register('/api/workspace-assistant/session-preset'"))

const orphansFile = join(homedir(), '.dsh/workspace-assistant/orphans-1795788539771.json')
if (existsSync(orphansFile)) {
  const list = JSON.parse(read(orphansFile))
  const left = list.orphans.filter((o) => existsSync(join(homedir(), '.dsh/sessions')) && dirsContain(o.id))
  check('F14b', '28 个孤儿已清干净', left.length === 0, `清单 ${list.orphans.length}，残留 ${left.length}`)
}
check('BUILD', '宿主 BUILD 由版本派生', has(host, "const BUILD = 'v' + PKG.version + '-dafeiyu-standalone'"))

function dirsContain(id) {
  const root = join(homedir(), '.dsh/sessions')
  if (!existsSync(root)) return false
  return readdirDeep(root).includes(id)
}
function readdirDeep(root) {
  const out = []
  for (const g of readdirSync(root)) {
    const gp = join(root, g)
    if (!statSync(gp).isDirectory()) continue
    for (const s of readdirSync(gp)) out.push(s)
  }
  return out
}
function versionOk() {
  try {
    execFileSync(process.execPath, [join(repo, 'scripts/version-check.mjs')], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

let failed = 0
for (const r of rows) {
  if (!r.ok) failed++
  console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} ${r.title}${r.detail ? ' · ' + r.detail : ''}`)
}
console.log(`\n${failed === 0 ? '全部通过' : failed + ' 项未通过'}（${rows.length} 项）`)
process.exit(failed === 0 ? 0 : 1)
