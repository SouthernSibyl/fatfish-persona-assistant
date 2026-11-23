# 进度存档 · 2026-11-23 19:15

当前版本 `0.7.3` / BUILD `v0.7.3-native`；宿主已热重载（pid 64236，端口 **57051**），`health` 已回 `v0.7.3-native`。

## 这一轮改了什么

**删掉了自建的对话面板**（v0.7.2 的 `main` 槽面板、chips、自建输入框、消息流、模型下拉全部删除，`client.js` 1686 → 551 行）。入口改为框架适配：

- 点侧边栏 `✦` → 读身份表 → `uiWorkspace.openSession(sessionId)` 用宿主原生对话界面打开。
- 没有/打不开 → `sessions.create({ workspaceId|'', sessionId?, agentPreset: 'workspace-assistant' })` → 记身份 → 打开。
- 行为模式由 preset（人格 + `systemPrompt.context` 快照）承担，不再由面板代码模拟。
- 保留：入口 DOM 注入、身份表、摘要计数、beacon 自检、7 条宿主路由。

依据（源码）：`dsh-client-ui-layout` 的 `MainPanel` 在 `activePanelId === null` 时渲染 `conversation`；`dsh-client-ui-workspace` 的 `openSession → replaceMain(...'reveal')` 会 `retain(source:'mainView')` 并 `layout.selectPanel(null)`；`dsh-client-ui-conversation/src/client/apply.ts` 公开用法就是 `ctx.get('uiWorkspace').openSession(id)`。

## 已验证

- `node --check lib/client.js` 通过。
- 入口离线三场景全过（`.work/entry.mjs`，迷你 DOM + 假服务）：
  - `--resume`：`openSession(session-known)`，`create=[]`；
  - `--stale`：`assistant-open-failed` → `assistant-created`（同 id）→ `assistant-opened`；
  - `--fresh`：`create({workspaceId:'ws1',agentPreset:'workspace-assistant'})` → 记身份 → `openSession(session-new)`。
- 热重载：`boot.log` 末行 `v0.7.3-native pid=64236`；`health` 端口 57051 回 `compactCommand:true`。
- 真机已加载新 bundle：`/boot` 的 `mine[0].rev=df6ebcd55878`（23,733 字节）；`last-client-diagnostics.json` 已是新格式，`buttons=9 / rows=10 / btnMap` 全部 `inActions:true`、无 ORPHAN。`apply` 已触发，说明 `uiWorkspace` 服务在插件 ctx 里注入成功。

## 还没验证 / 要盯

- [ ] **真机点一次 `✦`**：确认主区切到原生对话、页签/输入框/模型选择都在，且 `client-probe.log` 出现 `entry-click → assistant-opened`。
- [ ] `openSession` 的真实调用结果（服务注入已被 `apply` 证明，但还没点过）。若点了没反应，先看 `client-probe.log` 有没有 `entry-click`，再看 `assistant-failed` / `assistant-open-failed`。
- [ ] 新建后立刻 `openSession` 的 350ms 重试是否够（真实列表同步延迟未知）。
- [ ] 助理会话出现在侧边栏会话列表里是预期行为；若觉得碍眼，再讨论归档/隐藏策略。

## 等拍板

- 旧的自建聊天路由（宿主 `chat` 与 `loadHistory/saveHistory/digestAsPrompt/streamChat`）已无调用方，删不删。
- `.work/render.mjs`（面板渲染）已废弃，保留仅为历史；`docs/panel-native.png` 是已删面板的截图，不再作为验收证据。

## 下一步

1. 用户刷新页面 → 点任意工作区 `✦` → 看主区是否变成原生对话。
2. 读 `client-probe.log` 末几行确认 `assistant-opened`，并确认没有 `err:` / `rej:`。
3. 若原生界面正常，再考虑「给助理会话一个更明显的模式标记」或「从会话行直接派给助理」。
