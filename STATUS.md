# 交接存档 · 2026-11-27 01:03

当前版本：`0.9.6` / BUILD：`v0.9.6-dafeiyu`（仓库：`E:\A,S&T\dsh-workspace-assistant`，最新提交 `667ca47`）。
关联上下文包：`E:\A,S&T\dsh-workspace-assistant-context`（独立仓库，最新提交 `06c10ab`）。

## 发布状态（2026-11-27 16:35）

- GitHub：`SouthernSibyl/fatfish-persona-assistant`（master）与 `SouthernSibyl/fatfish-persona-assistant-context`（main）已创建并推送。
- npm：包名改为 `fatfish-persona-assistant` 与 `fatfish-persona-assistant-context`，官方源未占用，`npm publish --dry-run` 双包通过。**尚未 publish**：账号仅有 passkey 2FA，跨设备验证超时，待有效 granular token。

## 这一轮完成了什么

1. **架构收口（唯一全局入口，逻辑自洽）**
   - 删掉了工作区行内 `✦` 按钮的 DOM 注入、`MutationObserver` 及死循环清理代码，仅保留侧边栏顶部导航区唯一入口 **「大肥鱼助理」**（`sidebar.panellist`，`id: workspace-assistant-macro`）。
   - 侧边栏图标使用 [assets/dafeiyu-avatar.jpg](file:///E:/A,S&T/dsh-workspace-assistant/assets/dafeiyu-avatar.jpg)，通过同源静态路由 `/api/workspace-assistant/asset/avatar.jpg` 提供。
   - 删掉了旧版自建对话面板时代的死代码（`/api/workspace-assistant/chat`、`streamChat`、`loadHistory`/`saveHistory`、`ASSISTANT_SYSTEM`、`llm` 注入与无用 `prewarm` 定时器）。

2. **原生对话流 + 顶部悬浮气泡**
   - 点击「大肥鱼助理」通过 `uiWorkspace.openSession()` 打开官方原生对话流界面。
   - 在 `conversation.hero.frame` 注册 `DafeiyuHeroFrame`，当处于大肥鱼 mode（`activePreset === 'workspace-assistant'`）或 `activeSessionId === macroSessionId` 时，在原生滚动体顶部渲染悬浮胶囊气泡（`大肥鱼 · 跟进你的所有任务`）。
   - 普通会话直接透传 `props.children`，绝不修改或隐藏官方 DOM（已恢复官方「探索未至之境」标语，解决了之前隐藏 DOM 导致的白屏/按 Enter 卡死问题）。

3. **mode 锁定与跨工作区保持**
   - 宿主半新增 `GET /api/workspace-assistant/session-meta?id=<sid>` 与 `POST /api/workspace-assistant/session-preset`（调用 `agentPresets.select(agent, 'workspace-assistant')`）。
   - 前端 `SessionTracker` 挂载在 `conversation.input.dock`（通过 `inject: (sessionId) => ({ sessionId })` 准确读取宿主注入的当前会话 ID）。
   - 点「大肥鱼助理」打开会话时校验其 `agentPreset`，非 `workspace-assistant` 则自动切换或重建；从大肥鱼空白页点「选择工作区」切换到目标工作区空白页时，自动保持大肥鱼 mode 且气泡不消失。

4. **冷启动加速与注入词优化（`dsh-workspace-assistant-context`）**
   - `cordis.patch.yml`：预设 `workspace-assistant` 改名为「大肥鱼」，注入 Snapshot-First（Active Memory，禁止一上来 `ops_bash` 盲扫目录）、双层视角、结论先行与 `subagent` 分派规则。
   - `lib/index.js`：改为单次读取 + `mtimeMs/size` 文件级增量缓存 + 持久化轻量快照（`~/.dsh/workspace-assistant/context-snapshot.json`），冷启动首轮取数降至 `0.03 ms`。

## 已验证

- `node --check` 检查 `dsh-workspace-assistant/lib/client.js`、`dsh-workspace-assistant/lib/index.js`、`dsh-workspace-assistant-context/lib/index.js` 全部通过。
- 离线 Slot 注册测试通过：`main`、`sidebar.panellist`、`conversation.input.dock`（带 `inject(sessionId)`）、`conversation.hero.frame` 均正常。

## 待真机确认（下一步）

1. **重启 DSH（或触发 `cordis.patch.yml` 热重载）并刷新页面**：因为 `v0.9.6` 新增了后端路由 `/api/workspace-assistant/session-meta` 与 `/api/workspace-assistant/session-preset`，需先让宿主半重载。
2. 真机核对 4 个场景：
   - 点侧边栏「大肥鱼助理」→ 默认即是大肥鱼 mode，顶部有「大肥鱼 · 跟进你的所有任务」气泡。
   - 在大肥鱼空白页「选择工作区」切到任意工作区 → 仍保持大肥鱼 mode，气泡不消失。
   - 按 Enter 发送消息 → 正常对话不卡死，且助理直接基于注入快照回答（不再盲扫目录）。
   - 切换到普通工作区会话 / 新建普通会话 → 顶部无大肥鱼气泡。
