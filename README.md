# fatfish-persona-assistant（大肥鱼助理）

DSH 全局宏观助理插件。侧边栏顶部导航区唯一入口 **「大肥鱼助理」**，点击后使用宿主**原生对话流界面**打开全局助理会话，并在对话流顶部叠加「大肥鱼 · 跟进你的所有任务」悬浮胶囊气泡。

当前版本：`0.10.0`（`BUILD = v0.10.0-dafeiyu-standalone`，由 `package.json` 版本派生，`node scripts/version-check.mjs` 校验一致性）。

## 两个包

| 包 | 职责 |
|---|---|
| `fatfish-persona-assistant` | 宿主半（静态头像 / 会话 mode 识别与切换 / 身份表 / 摘要与时间线 / 自检）+ 浏览器半（侧边栏「大肥鱼助理」入口 + 原生对话流悬浮气泡） |
| `fatfish-persona-assistant-context` | 独立 bundle：注册 `workspace-assistant`（大肥鱼）preset，并通过 `systemPrompt.context` 注入全机工作区实时快照（单次读取 + `mtime` 增量缓存 + 持久化快照） |

## 离线安装（使用分发包）

解压分发包后，在 PowerShell 中执行随附的 `install.ps1`（默认安装到 `~\.dsh\profiles\desktop`，也可传 `-ProfileDir` 指定其他 profile），然后重启 DSH 即可。

或手动安装：

1. 在 `<DSH_HOME>/profiles/desktop/package.json` 的 `dependencies` 中加入两个 `.tgz`（或 `file:` / `link:` 路径）：
   - `"fatfish-persona-assistant": "file:./packages/fatfish-persona-assistant-0.10.0.tgz"`
   - `"fatfish-persona-assistant-context": "file:./packages/fatfish-persona-assistant-context-0.10.0.tgz"`
2. 在 `dsh.profile.bundles` 数组中加入：
   - `"fatfish-persona-assistant"`
   - `"fatfish-persona-assistant-context"`
3. 在 `<DSH_HOME>/profiles/desktop/` 下执行 `npm install`（或确保 `node_modules/` 下两个包已就位），重启 DSH。

## 面板功能

- 侧边栏「大肥鱼助理」→ 原生对话流 + 顶部悬浮气泡（空白页只剩这一句引导文案，无建议芯片）。
- 顶部右侧「复盘会话」→ 展开最近 8 个**有内容**的会话芯片（跳过 `blank` / 0 轮 / 子代理）→ 点一个就把该会话最近几轮时间线作为材料发给助理（`buildReviewText`），助理再按需自己调 `session-query` 追问。
- 时间线里的 `用户说` / `收在` 会先过 `stripInjected()`，去掉 `<system-reminder>` 之类的注入块。

## 自检

```bash
node scripts/version-check.mjs      # 版本五处一致（package / BUILD / CLIENT_BUILD / README / STATUS）
node scripts/acceptance-check.mjs  # F1–F14 约束逐条静态核对（16 项）
```

## 后端接口

- `GET /api/workspace-assistant/asset/avatar.jpg`：大肥鱼头像
- `GET/POST /api/workspace-assistant/assistant`：读写身份表 `<DSH_HOME>/workspace-assistant/assistants.json`
- `GET /api/workspace-assistant/digest?workspace=all`：工作区摘要
- `GET /api/workspace-assistant/timeline?id=<sid>`：单会话时间线
- `GET /api/workspace-assistant/health`：健康检查
- `GET /api/workspace-assistant/boot`：客户端 bundle 检查
- `POST /api/workspace-assistant/report`：浏览器自检落盘
