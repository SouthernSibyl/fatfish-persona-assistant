# 交接存档 · 2026-11-28 11:30

当前版本：`0.10.1` / BUILD：`v0.10.1-dafeiyu-standalone`（仓库：`E:\A,S&T\dsh-workspace-assistant`，最新提交 `4815ed8`，已推送 `origin/main`）。
关联上下文包：`E:\A,S&T\dsh-workspace-assistant-context`（独立仓库，最新提交 `c67f461`）。
两个仓都在 `main`，工作区干净。

## F15 身份与界面修复（2026-11-28 13:45，v0.10.1）

用户报的三件事：初始界面「大肥鱼 · 跟进你的所有任务」叠字、助理自称 lead、输入框在初始界面与对话流之间反复漂移。

根因（都有证据，不是猜的）：

1. **自称 lead**——不是人格写错了，而是宏会话根本跑在 ptc preset 上。`client-probe.log` 里 `macro-create-fallback` 的 error 写得很清楚：`agent-preset/invalid: tool-subagent-fork ... provider "fork" does not support independent agent preset selection` → `create({agentPreset:'workspace-assistant'})` 整份 preset 判无效 → 旧代码 fallback 到 `create({cwd})`，落成默认 ptc。所以回复是「我是 lead」。
   - 修：context 包 `cordis.patch.yml` 去掉 `tool-subagent-fork` 的 `agentPreset: standard`（fork provider 不支持独立选 preset）；客户端 `createStandaloneSession` **删掉 fallback**，创建失败就报错显示，不再静默降级成 ptc。
   - 修：`validateMacroSession` 增加 `header.agentPreset === 'workspace-assistant'` 校验，不一致返回 `wrong-preset`；GET 判定 `needCreate` 并清空身份表，客户端自动重建 persona 正确的会话。`validateAssistantTarget` 同步收紧。
2. **叠字**——我们自己的 44px header（头像 + 大肥鱼 · 跟进你的所有任务）与空态 welcome 覆盖层各画了一份同文案，官方空态 hero 读的也是同一份 preset 文案，三份叠在一起。
   - 修：删掉 welcome 覆盖层；header 缩成 32px 工具条，只留折叠时的 ☰ 和右侧「复盘会话」按钮，标题/头像交还官方会话头。
3. **输入框漂移**——`MacroConversation` 硬写 `phase:'active', hero:false`，空态却按「已有对话」排版，blank ↔ active 切换时输入框来回跳。
   - 修：`phase` 跟 `session.blank` 走（`blank ? 'hero' : 'active'`、`hero: blank`），并用 `useMemo` 稳定 factory 元素，避免每次快照重建内容树。

真机验收（等重启桌面端）：会话 `header.agentPreset` 应为 `workspace-assistant`；首条回复自称「大肥鱼」；初始界面只有一份标题；输入框贴底不掉进正文。

## 这一轮完成了什么（F1–F13）

按 F1–F14 约束清单推进，除 F14 收尾外全部落地，每步单独 commit：

1. **F1 加载入口**：浏览器半 loader id 改成包名 `fatfish-persona-assistant`，`/boot` 的 `mine` 过滤同步改 → 不再出现 `duplicate factory registration`。
2. **F2 客户端 inject**：补 `layout`、`workspaces`、`uiWorkspace` → 折叠态 `☰`、未分组空壳头隐藏、`guardMainViewRedirect` 都生效。
3. **F3 身份自愈**：身份表写时同步 `.bak`；读空/损坏时从备份 →「最近一个 preset 会话」依次认领，面板不会莫名新建会话。
4. **F4 压缩去重**：preset 只留 `wa-tool-result-pruner`，删掉 `wa-compaction-basic` / `wa-command-compact`（`/health` 的 `rootHasCompaction` 仍为 true）。
5. **F5 快照去子代理**：注入 `sessionQuery`，按 `header.origin/parentSession` 建排除表并缓存，`text()` 只读缓存 → 快照里不再混入子代理会话。
6. **F6 pendingCalls**：改按 object 判断，与宿主半一致 → 「工具还没回来」标签能正确出现。
7. **F7 快照时效**：快照带生成时间与「可能已过期，用 session-query 核实」提示；order 从 120/125 改到 **126/127**，避开 `SUBAGENT_DELEGATION=120`。
8. **F8 digest**：状态机补 `error` 分支；每个工作区按**最近活跃**挑会话，不再按 `createdAt` 饿死后排工作区。
9. **F9 安全与原子写**：`/assistant` 补 `isSameOrigin`；`POST /macro-session` 校验 sessionId；`assistants.json` 原子写。
10. **F10 复盘接回**（`5a097f2`）：顶部「复盘会话」→ 最近 8 个有内容会话的芯片（过滤 `subagent`、`blank`、0 轮、空 id、当前助理会话）→ 点芯片拉 `/timeline` 并自动把「第 N 轮…」材料发进助理会话；`session-query` 保留自由追问。宿主半新增 `stripInjected()`，时间线不再带 `<system-reminder>` 注入块。
11. **F11 工具面 / delegationCwd 开关**：工具面按清单重排（加 bash/pwsh，去掉 workflow、plan-mode、插件市场、office、schedule）；派活 cwd 规则挪进 context 包 config（`delegationCwd`），出问题改一行配置即可关。
12. **F12 空态**：确认全仓已无建议芯片（`SUGGESTS` 只存在于历史文件 `a586e50:lib/client.js.bak-v0.6.0`）；DSH 原生空态本来就只有 fish + headline + workspace chip；我方面板空态只剩「正在呼唤大肥鱼…」一句 → 验收达成，无代码改动，仅记档。
13. **F13 版本统一**：`package.json` 0.9.6 → **0.10.0**；宿主半 `BUILD` 改为从 `package.json` 派生（`'v' + PKG.version + '-dafeiyu-standalone'`），`/health`、`/boot`、boot.log 自动与 package.json 同号；`compatibility.dshReleases` 补 `0.2.2-rc.5`；新增 `scripts/version-check.mjs`（`npm run verify:version`）机械校验 package.json / BUILD / CLIENT_BUILD / README / STATUS 五处一致。

## F14 收尾进度（2026-11-28 00:40）

1. ✅ 删死路由：删掉 `session-meta`、`session-preset` 两个 HTTP 面（客户端已不再调用；preset 锁定逻辑保留在 `macro-session` 内部）。`digest` / `timeline` 保留（F10 在用）。
2. ✅ 28 个孤儿测试会话已按用户确认删除（2026-11-28 11:30）：`~/.dsh/sessions` 下 28 个会话目录 + `storages/session_projcache/sessions` 下 28 个投影缓存文件，共 0.2 MB，删后磁盘上残留 0；清单留档在 `<DSH_HOME>/workspace-assistant/orphans-1795788539771.json`（当前助理会话 `663fe4d1` 不在清单内，未受影响）。
3. ✅ 推 GitHub `main`：两个仓都已在 `main`（GitHub 默认分支已切到 `main`，旧的 `master` 已删）。本机 `gh auth setup-git` 已配好 https 凭据，后续 `git push` 直接可用。
4. ⏳ 真机验收（等用户重启桌面端）

> 静态验收脚本已加：`node scripts/acceptance-check.mjs`（F1–F14 共 16 项，当前全 PASS）。：刷新页面拿新前端；宿主半改动要重启桌面端才生效（热重载已失效）。

## 怎么验（自己复核用）

```bash
# 版本五处一致（0 通过 / 1 不一致）
cd "E:/A,S&T/dsh-workspace-assistant" && node scripts/version-check.mjs

# 宿主半跑的是哪一版（重启桌面端后看这条）
curl -s "http://127.0.0.1:62798/api/workspace-assistant/health"

# 时间线（不该再出现 <system-reminder>）
curl -s "http://127.0.0.1:62798/api/workspace-assistant/timeline?id=session-da5af3d5-9ff4-45fe-b176-106ec3b0b82f"
```

## 生效方式

- 浏览器半（`lib/client.js`）：`/boot` 的 `rev` 随文件内容变，**刷新页面**即可拿新 bundle；旧 rev 的 URL 会 404。
- 宿主半（`lib/index.js`）：热重载不可靠，**重启桌面端**。
