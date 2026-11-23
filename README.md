# dsh-workspace-assistant

每个工作区一个「助理」。它**不是一个自建聊天面板**：点侧边栏工作区标题行里的「✦」，插件找到（或新建）这个工作区的助理会话，交给宿主**原生的对话界面**打开——对话/轨迹/上下文/编队、模型下拉、思维链、子智能体卡片、`/compact` 全部由 `ui-conversation` 提供。所谓「不同的行为模式」由 preset 承担：会话固定带 `agentPreset: workspace-assistant`，人格与工作区快照通过 `systemPrompt.context` 注入。

当前版本：`0.7.3`（宿主半 BUILD = `v0.7.3-native`）。

## 为什么不再自己搭界面

v0.7.2 及以前在 `main` 槽里自建了一套对话面板。结果是「照抄」：原生对话有页签（对话/轨迹/上下文/编队）、工具条、token/费用状态栏，自建面板只有一条简化消息流，越补越不像。现在走框架适配：

| 能力 | 谁提供 |
|---|---|
| 会话渲染、页签、输入框、模型选择、思维链、子智能体卡片、`/compact` | 宿主 `ui-conversation` / `ui-session` |
| 打开会话到主区（含侧边栏高亮、保留计数、顶掉自定义面板） | 宿主 `uiWorkspace.openSession(sessionId)` |
| 入口按钮、身份表、摘要、自检 | 本插件 |
| 人格 + 工作区快照 | `dsh-workspace-assistant-context` 的 preset |

## 一条点击的完整链路

1. 侧边栏工作区行（`[data-row-key^="workspace:"]`）里、⋯ 与 ⊕ 之间有一个 `✦`。
2. 点击 → `GET /api/workspace-assistant/assistant?workspace=<id>` 读身份表 `<DSH_HOME>/workspace-assistant/assistants.json`。
3. 有会话 → `uiWorkspace.openSession(sessionId)`，直接打开。
4. 没有 / 打开失败 → 用同一个 id 让宿主复用空白会话，`sessions.create({ workspaceId|'', sessionId?, agentPreset: 'workspace-assistant' })` 新建一个，`POST /api/workspace-assistant/assistant` 记身份，再打开。
5. 打开失败会重试一次（等 350ms，覆盖「刚建完列表还没同步」）；仍失败就上报 beacon，不弹自建界面。

降级顺序：preset 不存在 → 去掉 `agentPreset` 再建；旧 sessionId 跨 cwd 冲突 → 去掉 `sessionId` 再建。任何一个都不至于把入口卡死。

## 两个包

| 包 | 位置 | 职责 |
|---|---|---|
| `dsh-workspace-assistant` | `E:\A,S&T\dsh-workspace-assistant` | 宿主半（摘要 / 时间线 / 7 条路由）+ 浏览器半（入口按钮 / 身份表 / 自检） |
| `dsh-workspace-assistant-context` | `E:\A,S&T\dsh-workspace-assistant-context` | 独立 bundle：注册 `workspace-assistant` preset（人格 + `systemPrompt.context` 注入工作区快照） |

## 数据从哪来

| 数据 | 来源 | 说明 |
|---|---|---|
| 工作区摘要 | `storages/session_projcache/sessions/*.json` 投影缓存 | 入口按钮的计数与状态；9 工作区 / 67 会话约 4–238 ms |
| 单会话复盘 | `sessionQuery` 事件日志 | 只有 `timeline` 路由才碰日志 |
| 助理会话身份 | `assistants.json` | workspaceId → sessionId；刷新、换窗口都接回同一个对话 |
| 人格与快照 | `systemPrompt.context`（`order: 125`） | 约 4158 字符，压缩后仍由宿主重新装配，不混进聊天历史 |
| 前端自检 | `POST /api/workspace-assistant/report` | 落 `last-client-diagnostics.json` 与 `client-probe.log` |

**不要**为了列表摘要去调 `sessionQuery.listEvents` / `readSurface`：67 个会话实测 40–80 秒。

## 接口

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/workspace-assistant/digest?workspace=all&force=1` | 全工作区摘要（入口按钮计数） |
| GET | `/api/workspace-assistant/timeline?id=<sessionId>` | 某个会话的工作流时间线 |
| GET | `/api/workspace-assistant/assistant?workspace=<id>` | 读身份表 |
| POST | `/api/workspace-assistant/assistant` | 记身份 |
| GET | `/api/workspace-assistant/health` | 自检：BUILD、preset 列表、`compactCommand` |
| GET | `/api/workspace-assistant/boot` | 浏览器组合图入口（bundle URL 与 rev） |
| POST | `/api/workspace-assistant/report` | 浏览器 beacon / 诊断落盘 |

全部同源校验（`origin` / `referer` 对比 `host`），跨源 403。

## 安装

`<profile>/package.json` 两处都要：

```json
{
  "dependencies": {
    "dsh-workspace-assistant": "link:E:/A,S&T/dsh-workspace-assistant",
    "dsh-workspace-assistant-context": "link:E:/A,S&T/dsh-workspace-assistant-context"
  },
  "dsh": { "profile": { "bundles": ["dsh-workspace-assistant", "dsh-workspace-assistant-context"] } }
}
```

`link:` 只写 package.json，还要在 `<profile>/node_modules/` 下把两个包名做成指向源目录的 junction。

`/compact` 默认不可用：dsh-web-app bundle 在全局根层把 `compaction-basic` / `command-compact` / `tool-result-pruner` 写成 `disabled: true`，需在 `<profile>/cordis.patch.yml` 里按 id 覆盖回 `false` 并重启。

## 生效方式

- **宿主半**：往 `<profile>/cordis.patch.yml` 末尾追加一个换行，8–16 秒后 `boot.log` 出现新 BUILD 行。改代码记得 bump `lib/index.js` 的 `BUILD` 与 `package.json` 版本。
- **浏览器半**：刷新页面；`GET /api/workspace-assistant/boot` 可查当前 bundle rev。
- 端口每次重启会变（本次 57051，上次 54496），代码里一律走 `location.origin`。

## 自检

```powershell
curl http://127.0.0.1:<端口>/api/workspace-assistant/health
# {"ok":true,"build":"v0.7.3-native","presets":[...],"hasAssistantPreset":true,"compactCommand":true}
```

入口行为的离线验证（不需要 GUI，也不需要 DSH 在跑）：

```powershell
cd "E:/A,S&T/dsh-workspace-assistant/.work"
node entry.mjs            # 身份表命中：只 openSession(known)，不 create
node entry.mjs --stale    # 打开失败：assistant-open-failed → 用同一 id 重建 → 打开
node entry.mjs --fresh    # 没有身份：create(preset) → 记身份 → 打开
```

`entry.mjs` 用迷你 DOM + 假 `sessions` / `uiWorkspace` / `fetch`，断言 `openSession` 的入参和落盘的身份表；Probe 会回显到 stdout。

真机证据：

- `client-probe.log`：`load / apply / entry-click / assistant-created / assistant-opened / assistant-open-failed`
- `last-client-diagnostics.json`：`buttons` 应等于工作区数、`btnMap` 里 `ORPHAN` 为 0、`inlineStyleWorks: true`

## 回滚

删掉 profile `package.json` 的两个 `link:` 依赖与两个 `bundles` 条目、移除两个 junction、撤掉 `compaction` 覆盖，删除 `<DSH_HOME>/workspace-assistant/` 与 `<DSH_HOME>/logs/workspace-assistant/`，重启。

## 已知边界

- 入口依赖宿主的公共导航 API `uiWorkspace.openSession()`（源码：`dsh-client-ui-workspace`），不是私有 DOM 技巧；但真机还没点过一次，离线三场景已过。
- 助理会话会像普通对话一样出现在侧边栏会话列表里，名字是「工作区助理」。这是「定义成一个对话」的直接结果。
- 工作区标题行没有官方槽位，入口仍是 DOM 注入；认不出行时退化为左下角 `✦` 兜底。
- 旧的自建聊天路由（宿主 `chat`、`streamChat`）已无调用方，暂留作回退路径，未删。

## 踩过的坑（别再踩）

1. 侧边栏**没有 `<aside>`**；唯一稳定锚点是 `[data-row-key^="workspace:"]`，不要加 `[role="treeitem"]`（实测命中 0）。
2. 行内按钮容器按「直接子节点 button 最多」找，不能按 class（hash 化）；孤儿按钮每次 reconcile 要清理。
3. 想在客户端拿宿主服务，必须把服务名写进 `inject`（`ctx.get('uiWorkspace')` 同理），否则报 without inject。
4. `document.head` 注入 `<style>` 在真机不生效（Shadow DOM），入口按钮一律内联样式。
5. 页面 origin 是 `dsh-app://app`，相对路径 `fetch('/api/...')` 会命中 SPA fallback → 404。
6. 投影文件名有裸 `<uuid>.json` 与 `session-<uuid>.json` 两种约定，只查一种会丢一半会话。
7. 宿主 `ctx.get('sessionController').prompt()` 不可用：typert 代理剥掉 `AbortSignal`；对话入口只能是原生会话界面。
8. preset 的 `plugins` 只能引用内置包名：profile 的 `node_modules/@deepseek-ai` 里没有运行时包。
9. `commands.find(agent, '/compact')` 要传 `'compact'`；`commands.execute` 才传 `/compact` 且 `signal` 必填。
10. 大文件不要用 heredoc 写（`spawn ENAMETOOLONG`）；`ops_*` 读不了 `app.asar`，用 `.work/asar-*.mjs`。
