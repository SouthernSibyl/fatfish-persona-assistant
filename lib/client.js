/**
 * dsh-workspace-assistant — 浏览器半（大肥鱼 · 独立焊死面板版 v0.10.0）
 *
 * 架构：
 *   1. 侧边栏顶部导航区唯一入口「大肥鱼助理」（sidebar.panellist，id: workspace-assistant-macro）。
 *   2. 点击后停留在专属 main 面板（不再跳去 main:conversation），侧边栏高亮永远焊死在「大肥鱼助理」。
 *   3. 采用 DSH 官方两层 Slot + SessionProvider：
 *      - 外层 MacroPanel（main slot, root scope）向后端校验/创建唯一独立目录会话（~/.dsh/workspace-assistant/home），
 *        同步 sessions.retain(macroId, { source: 'macroAssistant' })，渲染专属顶栏 + <SessionProvider session={ref}>。
 *      - 内层 MacroConversation（workspace-assistant.conversation, session scope）调用
 *        renderFactorySlot('conversation.content', { variant: 'main', phase: 'active', hero: false })，
 *        彻底避免无工作区 hero 锁死输入框，也彻底杜绝通过「选择工作区」偷换会话。
 *   4. 零侵入普通会话：移除 conversation.hero.frame 与 SessionTracker。
 *   5. 侧边栏视觉隔离 + 防双开守卫：隐藏侧边栏中大肥鱼行（及空壳「未分组」分组头），
 *      若通过搜索误打开大肥鱼到普通对话流，自动切回顶部「大肥鱼助理」专属面板。
 */
window.__ModuleLoader__.load({
  id: 'fatfish-persona-assistant',
  factory: (require) => {
    var module = { exports: {} }

    const BEACON_ONCE = Object.create(null)
    function beaconOnce(stage, detail) {
      if (BEACON_ONCE[stage] === true) return
      BEACON_ONCE[stage] = true
      beacon(stage, detail)
    }

    function beacon(stage, detail) {
      try {
        fetch(location.origin + '/api/workspace-assistant/report', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          keepalive: true,
          body: JSON.stringify({
            probe: stage,
            detail: detail === undefined ? null : String(detail).slice(0, 400),
            href: location.href,
            at: Date.now(),
          }),
        }).catch(function () {})
      } catch (ignored) { void ignored }
    }
    beacon('load')
    try {
      window.addEventListener('error', function (event) {
        const where = event && event.filename ? String(event.filename).split('/').pop() + ':' + event.lineno + ':' + event.colno : ''
        const why = event && event.error && event.error.stack ? String(event.error.stack).slice(0, 300) : (event && event.message ? event.message : 'unknown')
        beaconOnce('err:' + String(why).slice(0, 60), where + ' | ' + why)
      })
      window.addEventListener('unhandledrejection', function (event) {
        const why = event && event.reason ? (event.reason.stack || event.reason.message || String(event.reason)) : 'unknown'
        beaconOnce('rej:' + String(why).slice(0, 60), String(why).slice(0, 300))
      })
    } catch (ignored) { void ignored }

    let React = null
    try {
      const reactModule = require('react')
      React = reactModule !== null && reactModule !== undefined && typeof reactModule.useState === 'function'
        ? reactModule
        : (reactModule !== null && reactModule !== undefined && reactModule.default !== undefined ? reactModule.default : reactModule)
    } catch (ignored) { void ignored }

    const inject = ['sessions', 'slots', 'layout', 'uiWorkspace']
    const NAME = 'dsh-workspace-assistant'
    const CLIENT_BUILD = 'v0.10.0-dafeiyu-standalone'
    const MACRO_PANEL_ID = 'workspace-assistant-macro'
    const MACRO_CONV_SLOT = 'workspace-assistant.conversation'
    const ASSIST_PRESET = 'workspace-assistant'
    const MACRO_TITLE = '大肥鱼助理'
    const BUBBLE_TITLE = '大肥鱼'
    const BUBBLE_SUBTITLE = '跟进你的所有任务'
    const HIDE_STYLE_ID = 'dafeiyu-sidebar-isolation-style'
    const REVIEW_CHIP_LIMIT = 8
    const REVIEW_STATUS_COLOR = {
      running: '#f0a020',
      error: '#e5534b',
      waiting: '#7b8cff',
      blank: '#9aa0a6',
      idle: '#67b168',
    }
    const GEN = 'g' + Math.random().toString(36).slice(2, 8)

    const scope = {
      build: CLIENT_BUILD,
      macroSessionId: '',
      wsMap: null,
      wsMapAt: 0,
      listeners: new Set(),
    }
    let ctxRef = null
    let ensurePromise = null

    function notifyScope() {
      scope.listeners.forEach((listener) => {
        try { listener() } catch (ignored) { void ignored }
      })
    }

    function setMacroSessionId(id) {
      const next = typeof id === 'string' ? id.trim() : ''
      if (scope.macroSessionId === next) return
      scope.macroSessionId = next
      syncSidebarIsolation()
      notifyScope()
    }

    /* ------------------------------------------------------------ 网络请求 */

    function apiUrl(path) {
      const origin = typeof location !== 'undefined' && location.origin ? location.origin : ''
      return origin + path
    }

    async function readBody(response) {
      try {
        return await response.text()
      } catch (error) {
        return '读取响应失败：' + String(error && error.message ? error.message : error)
      }
    }

    function explain(text, status, url) {
      let detail = ''
      try {
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.error === 'string') detail = parsed.error
      } catch (error) {
        void error
        const trimmed = String(text || '').trim()
        if (trimmed !== '' && trimmed.charAt(0) !== '<') detail = trimmed.slice(0, 200)
      }
      return (detail !== '' ? detail : 'HTTP ' + status) + ' [HTTP ' + status + ' ← ' + url + ']'
    }

    async function getJson(path) {
      const url = apiUrl(path)
      const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const text = await readBody(response)
      if (!response.ok) throw new Error(explain(text, response.status, url))
      const parsed = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object') throw new Error('返回内容为空（' + url + '）')
      return parsed
    }

    async function postJson(path, body) {
      const url = apiUrl(path)
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
      })
      const text = await readBody(response)
      if (!response.ok) throw new Error(explain(text, response.status, url))
      try { return JSON.parse(text) } catch { return { ok: true } }
    }

    /* -------------------------------------------------------------- 宿主服务 */

    function service(name) {
      if (ctxRef === null || ctxRef === undefined) return null
      try {
        if (typeof ctxRef.get === 'function') {
          const found = ctxRef.get(name)
          if (found !== undefined && found !== null) return found
        }
        if (ctxRef[name] !== undefined && ctxRef[name] !== null) return ctxRef[name]
      } catch (error) { void error }
      return null
    }

    const sessionsService = () => service('sessions')
    const layoutService = () => service('layout')
    const uiWorkspaceService = () => service('uiWorkspace')

    function messageOf(error) {
      return error && error.message ? error.message : String(error)
    }

    /* ---------------------------------------------------- 唯一独立会话保障 */

    async function createStandaloneSession(cwd) {
      const svc = sessionsService()
      if (svc === null) throw new Error('客户端会话服务不可用')
      const base = { cwd, agentPreset: ASSIST_PRESET }
      try {
        return String(await svc.create(base))
      } catch (firstError) {
        beacon('macro-create-fallback', messageOf(firstError))
        const plain = { cwd }
        return String(await svc.create(plain))
      }
    }

    async function renameSession(sessionId, title) {
      const svc = sessionsService()
      if (svc === null) return
      try {
        await svc.using(sessionId, { source: 'macroAssistantRename' }, function (reference) {
          return reference.binding.session.rename(title || BUBBLE_TITLE)
        })
      } catch (error) {
        beacon('macro-rename-failed', messageOf(error))
      }
    }

    /** 确保全局唯一大肥鱼独立目录会话存在（前端并发去重） */
    function ensureMacroSession() {
      if (scope.macroSessionId !== '') return Promise.resolve(scope.macroSessionId)
      if (ensurePromise !== null) return ensurePromise
      ensurePromise = (async function () {
        try {
          const info = await getJson('/api/workspace-assistant/macro-session')
          if (info && info.needCreate === false && typeof info.sessionId === 'string' && info.sessionId !== '') {
            setMacroSessionId(info.sessionId)
            beaconOnce('macro-session-ready', info.sessionId)
            return info.sessionId
          }
          const cwd = info && typeof info.cwd === 'string' ? info.cwd : ''
          if (cwd === '') throw new Error('后端未返回独立目录 cwd')
          const createdId = await createStandaloneSession(cwd)
          await postJson('/api/workspace-assistant/macro-session', { sessionId: createdId })
          setMacroSessionId(createdId)
          renameSession(createdId, BUBBLE_TITLE)
          beaconOnce('macro-session-created', createdId + ' cwd=' + cwd)
          return createdId
        } finally {
          ensurePromise = null
        }
      })()
      return ensurePromise
    }

    /* ----------------------------------------- 侧边栏视觉隔离 + 防双开守卫 */

    function cssEscapeAttr(value) {
      return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    }

    /** 工作区归属表（客户端 workspaces 服务没有快照接口，只能问宿主） */
    function refreshWorkspaceMap() {
      return getJson('/api/workspace-assistant/workspace-map').then(function (payload) {
        if (!payload || payload.ok !== true || !Array.isArray(payload.workspaces)) return null
        scope.wsMap = {
          workspaces: payload.workspaces,
          archivedSessionIds: Array.isArray(payload.archivedSessionIds) ? payload.archivedSessionIds : [],
        }
        scope.wsMapAt = Date.now()
        syncSidebarIsolation()
        return scope.wsMap
      }).catch(function (error) {
        beaconOnce('wsmap-failed', messageOf(error))
        return null
      })
    }

    function scheduleWorkspaceMapRefresh() {
      const now = Date.now()
      if (scope.wsMap !== null && now - scope.wsMapAt < 15000) return
      if (now - scope.wsMapAt < 3000) return
      refreshWorkspaceMap()
    }

    function hasOtherVisibleUngrouped(macroId) {
      try {
        const sSvc = sessionsService()
        const sSnap = sSvc && sSvc.list && typeof sSvc.list.getSnapshot === 'function' ? sSvc.list.getSnapshot() : null
        if (!sSnap || !Array.isArray(sSnap.ids) || !sSnap.byId) return false
        const map = scope.wsMap
        /* 归属表还没拿到时不隐藏分组标题，宁可多显示也不误伤用户的工作区 */
        if (map === null) return true
        const accounted = new Set()
        for (const ws of map.workspaces) {
          if (ws && Array.isArray(ws.sessionIds)) {
            for (const id of ws.sessionIds) accounted.add(id)
          }
        }
        const archived = new Set(map.archivedSessionIds)
        for (const id of sSnap.ids) {
          if (id === macroId || accounted.has(id) || archived.has(id)) continue
          const item = sSnap.byId[id]
          if (!item || item.origin === 'subagent') continue
          if (item.blank && !(item.retainedBy && item.retainedBy.mainView > 0)) continue
          return true
        }
      } catch (ignored) { void ignored }
      return false
    }

    function syncSidebarIsolation() {
      if (typeof document === 'undefined' || !document.head) return
      scheduleWorkspaceMapRefresh()
      const macroId = scope.macroSessionId
      let tag = document.getElementById(HIDE_STYLE_ID)
      if (macroId === '') {
        if (tag && tag.parentNode) tag.parentNode.removeChild(tag)
        return
      }
      if (!tag) {
        tag = document.createElement('style')
        tag.id = HIDE_STYLE_ID
        document.head.appendChild(tag)
      }
      const escaped = cssEscapeAttr('session:' + macroId)
      const rules = ['[data-row-key="' + escaped + '"] { display: none !important; }']
      if (!hasOtherVisibleUngrouped(macroId)) {
        rules.push('[data-row-key="workspace:"] { display: none !important; }')
      }
      const nextCss = rules.join('\n')
      if (tag.textContent !== nextCss) tag.textContent = nextCss
    }

    /** 防止通过全局搜索等路径在 main:conversation 中打开大肥鱼，自动拉回顶部专属面板 */
    function guardMainViewRedirect() {
      const macroId = scope.macroSessionId
      if (macroId === '') return
      try {
        const sSvc = sessionsService()
        const snap = sSvc && sSvc.list && typeof sSvc.list.getSnapshot === 'function' ? sSvc.list.getSnapshot() : null
        const entry = snap && snap.byId ? snap.byId[macroId] : null
        if (entry && entry.retainedBy && entry.retainedBy.mainView > 0) {
          const uiWs = uiWorkspaceService()
          if (uiWs && typeof uiWs.clearMain === 'function') {
            try { uiWs.clearMain() } catch (ignored) { void ignored }
          }
          const layout = layoutService()
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel(MACRO_PANEL_ID)
            beacon('macro-redirect-from-mainview', macroId)
          }
        }
      } catch (ignored) { void ignored }
    }

    /* ------------------------------------------------------- 侧边栏与主面板 */

    function avatarUrl() {
      return apiUrl('/api/workspace-assistant/asset/avatar.jpg')
    }

    /** 侧边栏图标：Q 版大肥鱼圆形头像 */
    function MacroIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 18
      return React.createElement('img', {
        src: avatarUrl(),
        alt: MACRO_TITLE,
        width: size,
        height: size,
        style: {
          width: size + 'px',
          height: size + 'px',
          borderRadius: '50%',
          objectFit: 'cover',
          display: 'block',
          flex: 'none',
        },
      })
    }

    /**
     * 内层组件（已处于 SessionProvider 提供的独立 session scope 中）：
     * 强制 variant: 'main', phase: 'active', hero: false，确保无工作区时输入框永不锁死，
     * 也不渲染官方「选择工作区」行，杜绝偷换会话。
     */
    function MacroConversation(props) {
      const renderFactorySlot = props && props.renderFactorySlot
      const useSession = props && props.useSession
      const session = typeof useSession === 'function' ? useSession((s) => s) : undefined
      const isBlank = Boolean(session && session.blank === true)

      const welcome = isBlank
        ? React.createElement(
          'div',
          {
            style: {
              position: 'absolute',
              inset: '0 0 180px 0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '10px',
              pointerEvents: 'none',
              userSelect: 'none',
              zIndex: 5,
              padding: '0 24px',
              textAlign: 'center',
            },
          },
          React.createElement('img', {
            src: avatarUrl(),
            alt: BUBBLE_TITLE,
            style: {
              width: '56px',
              height: '56px',
              borderRadius: '50%',
              objectFit: 'cover',
              boxShadow: '0 6px 20px rgba(0, 0, 0, 0.08)',
            },
          }),
          React.createElement('div', {
            style: {
              fontSize: '20px',
              fontWeight: 600,
              color: 'var(--dsw-alias-label-primary, inherit)',
            },
          }, BUBBLE_TITLE),
          React.createElement('div', {
            style: {
              fontSize: '13px',
              color: 'var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.85))',
              maxWidth: '420px',
              lineHeight: 1.6,
            },
          }, BUBBLE_SUBTITLE + ' · 全局跨工作区记忆已就绪，直接在这里发消息即可'),
        )
        : null

      return React.createElement(
        'div',
        {
          style: {
            position: 'relative',
            flex: '1 1 0',
            minHeight: 0,
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
          },
        },
        typeof renderFactorySlot === 'function'
          ? renderFactorySlot('conversation.content', {
            variant: 'main',
            phase: 'active',
            hero: false,
          })
          : null,
        welcome,
      )
    }

    /**
     * F10 复盘通道：把某个会话的时间线直接拼成一条消息发进助理会话。
     * 与 tool-session-query 并存——芯片负责「一键带材料」，自由追问仍走工具。
     */
    function buildReviewText(item, timeline) {
      const shortId = typeof item.shortId === 'string' && item.shortId !== '' ? item.shortId : shortSessionIdOf(item.id)
      const title = typeof item.title === 'string' && item.title !== '' ? item.title : '未命名会话'
      const body = typeof timeline.text === 'string' ? timeline.text.trim() : ''
      const lines = []
      lines.push('复盘一下会话 #' + shortId + '「' + title + '」。')
      if (body === '') {
        lines.push('（这个会话还没有可读的轮次记录。）')
      } else {
        lines.push('下面是它最近 ' + String(timeline.shownTurns || 0) + ' 轮的流水账：')
        lines.push('')
        lines.push(body)
      }
      lines.push('')
      lines.push('请说明：这活在干什么、卡在哪、下一步该做什么。需要更多细节就自己用 session-query 工具查这个会话，不要只按这段材料下结论。')
      return lines.join(String.fromCharCode(10))
    }

    function shortSessionIdOf(id) {
      const text = typeof id === 'string' ? id : String(id === undefined ? '' : id)
      const bare = text.indexOf('session-') === 0 ? text.slice(8) : text
      return bare.slice(0, 8)
    }

    /**
     * 会话芯片条：默认收起，点开时拉 digest 里最近活跃的会话，点芯片 = 把这个会话的
     * 时间线作为一条排队消息发进当前助理会话。
     */
    function ReviewChips(props) {
      const reference = props && props.reference
      const [items, setItems] = React.useState([])
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState('')
      const [sending, setSending] = React.useState('')
      const [note, setNote] = React.useState('')

      const load = function () {
        setLoading(true)
        setError('')
        getJson('/api/workspace-assistant/digest?workspace=all')
          .then(function (payload) {
            const flat = []
            const list = Array.isArray(payload && payload.workspaces) ? payload.workspaces : []
            for (const group of list) {
              const sessions = Array.isArray(group && group.sessions) ? group.sessions : []
              for (const item of sessions) {
                if (item === null || typeof item !== 'object') continue
                if (item.subagent === true) continue
                if (typeof item.id !== 'string' || item.id === '') continue
                if (item.id === scope.macroSessionId) continue
                // 空会话点开没有材料，别占芯片位
                if (item.status !== null && typeof item.status === 'object' && item.status.key === 'blank') continue
                if ((item.turns || 0) === 0) continue
                flat.push(item)
              }
            }
            flat.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0) })
            setItems(flat.slice(0, REVIEW_CHIP_LIMIT))
          })
          .catch(function (err) { setError(messageOf(err)) })
          .then(function () { setLoading(false) })
      }

      React.useEffect(load, [])

      const pick = function (item) {
        if (sending !== '') return
        if (reference === null || reference === undefined) {
          setNote('会话还没连上，稍等一下再点')
          return
        }
        setSending(item.id)
        setNote('')
        getJson('/api/workspace-assistant/timeline?id=' + encodeURIComponent(item.id))
          .then(function (timeline) {
            return Promise.resolve(reference.ready).then(function (binding) {
              return binding.session.prompt([{ type: 'text', text: buildReviewText(item, timeline) }], 'queue')
            })
          })
          .then(function (result) {
            if (result !== null && result !== undefined && result.ok === false) {
              const failure = result.error !== null && typeof result.error === 'object' ? result.error.message : String(result.error)
              throw new Error('发送失败：' + failure)
            }
            setNote('已把 #' + (item.shortId || shortSessionIdOf(item.id)) + ' 的时间线发进对话')
            beacon('review-chip-sent', item.id)
          })
          .catch(function (err) {
            setNote('带上时间线失败：' + messageOf(err))
            beacon('review-chip-failed', messageOf(err))
          })
          .then(function () { setSending('') })
      }

      const chipFor = function (item) {
        const status = item.status !== null && typeof item.status === 'object' ? item.status : {}
        const key = typeof status.key === 'string' ? status.key : 'idle'
        const dot = REVIEW_STATUS_COLOR[key] !== undefined ? REVIEW_STATUS_COLOR[key] : REVIEW_STATUS_COLOR.idle
        const label = (item.shortId || shortSessionIdOf(item.id)) + ' · ' + (item.title || '未命名')
        const busy = sending === item.id
        return React.createElement(
          'button',
          {
            key: item.id,
            type: 'button',
            title: (status.label || key) + '（点一下把它的时间线发进对话）',
            disabled: sending !== '',
            onClick: function () { pick(item) },
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              flex: 'none',
              maxWidth: '260px',
              padding: '4px 10px',
              borderRadius: '999px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
              background: busy ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))' : 'var(--dsw-alias-bg-layer-1, transparent)',
              color: 'var(--dsw-alias-label-primary, inherit)',
              fontSize: '12px',
              cursor: sending === '' ? 'pointer' : 'default',
              opacity: sending !== '' && !busy ? 0.55 : 1,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          },
          React.createElement('span', {
            style: { width: '6px', height: '6px', borderRadius: '50%', background: dot, flex: 'none' },
          }),
          React.createElement('span', {
            style: { overflow: 'hidden', textOverflow: 'ellipsis' },
          }, busy ? '正在带材料…' : label),
        )
      }

      let content = null
      if (loading) {
        content = React.createElement('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))' } }, '正在读最近会话…')
      } else if (error !== '') {
        content = React.createElement(
          'span',
          { style: { fontSize: '12px', color: '#e5534b' } },
          '读会话列表失败：' + error + ' ',
          React.createElement('button', {
            type: 'button',
            onClick: load,
            style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', textDecoration: 'underline', fontSize: '12px' },
          }, '重试'),
        )
      } else if (items.length === 0) {
        content = React.createElement('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))' } }, '还没有别的会话可以复盘')
      } else {
        content = items.map(chipFor)
      }

      return React.createElement(
        'div',
        {
          style: {
            flexShrink: 0,
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.06))',
            padding: '8px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
            background: 'var(--dsw-alias-bg-base, transparent)',
          },
        },
        React.createElement(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          React.createElement('span', {
            style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))', flex: 'none' },
          }, '复盘最近会话：'),
          content,
        ),
        note === '' ? null : React.createElement('div', {
          style: {
            fontSize: '11px',
            color: note.indexOf('失败') >= 0 ? '#e5534b' : 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))',
          },
        }, note),
      )
    }

    /**
     * 外层专属主面板（main slot, key: workspace-assistant-macro）：
     * 焊死在顶部入口，不再跳去 main:conversation。
     */
    function MacroPanel(props) {
      const SessionProvider = props && props.SessionProvider
      const renderSlot = props && props.renderSlot
      const usePanelInfo = props && props.usePanelInfo
      const sidebarCollapsed = typeof usePanelInfo === 'function'
        ? Boolean(usePanelInfo((info) => info && info.sidebarCollapsed))
        : false

      const [sessionId, setSessionId] = React.useState(scope.macroSessionId)
      const [error, setError] = React.useState('')
      const [reference, setReference] = React.useState(null)
      const [reviewOpen, setReviewOpen] = React.useState(false)

      React.useEffect(() => {
        let cancelled = false
        ensureMacroSession()
          .then((id) => {
            if (!cancelled) setSessionId(id)
          })
          .catch((err) => {
            if (!cancelled) {
              const msg = messageOf(err)
              setError(msg)
              beacon('macro-ensure-failed', msg)
            }
          })
        return () => { cancelled = true }
      }, [])

      React.useEffect(() => {
        if (!sessionId) {
          setReference(null)
          return undefined
        }
        const sSvc = sessionsService()
        if (sSvc === null || typeof sSvc.retain !== 'function') {
          setError('客户端 sessions.retain 服务不可用')
          return undefined
        }
        let ref = null
        try {
          ref = sSvc.retain(sessionId, { source: 'macroAssistant' })
          setReference(ref)
        } catch (err) {
          const msg = messageOf(err)
          setError(msg)
          beacon('macro-retain-failed', msg)
          return undefined
        }
        return () => {
          setReference(null)
          try { if (ref && typeof ref.release === 'function') ref.release() } catch (ignored) { void ignored }
        }
      }, [sessionId])

      const header = React.createElement(
        'header',
        {
          'data-window-drag': true,
          style: {
            height: '44px',
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            position: 'relative',
            padding: '0 16px',
            borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.06))',
            background: 'var(--dsw-alias-bg-base, transparent)',
            userSelect: 'none',
          },
        },
        sidebarCollapsed
          ? React.createElement(
            'button',
            {
              type: 'button',
              title: '展开侧边栏',
              onClick: () => {
                const layout = layoutService()
                if (layout && typeof layout.toggleSidebar === 'function') layout.toggleSidebar()
              },
              style: {
                position: 'absolute',
                left: '12px',
                top: '50%',
                transform: 'translateY(-50%)',
                border: 'none',
                background: 'transparent',
                color: 'var(--dsw-alias-label-secondary, inherit)',
                cursor: 'pointer',
                padding: '4px 8px',
                borderRadius: '6px',
                fontSize: '13px',
              },
            },
            '☰',
          )
          : null,
        React.createElement(
          'div',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
            },
          },
          React.createElement('img', {
            src: avatarUrl(),
            alt: BUBBLE_TITLE,
            style: {
              width: '22px',
              height: '22px',
              borderRadius: '50%',
              objectFit: 'cover',
              display: 'block',
              flex: 'none',
            },
          }),
          React.createElement('span', {
            style: {
              fontSize: '13px',
              fontWeight: 600,
              color: 'var(--dsw-alias-label-primary, inherit)',
            },
          }, BUBBLE_TITLE),
          React.createElement('span', {
            style: {
              fontSize: '12px',
              color: 'var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.85))',
            },
          }, '· ' + BUBBLE_SUBTITLE),
        ),
        React.createElement(
          'button',
          {
            type: 'button',
            title: reviewOpen ? '收起复盘芯片' : '复盘最近会话（把某个会话的时间线带进对话）',
            'data-dafeiyu-review-toggle': '1',
            onClick: function () { setReviewOpen(!reviewOpen) },
            style: {
              position: 'absolute',
              right: sidebarCollapsed ? '12px' : '16px',
              top: '50%',
              transform: 'translateY(-50%)',
              padding: '4px 10px',
              borderRadius: '999px',
              border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
              background: reviewOpen ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))' : 'transparent',
              color: 'var(--dsw-alias-label-secondary, inherit)',
              fontSize: '12px',
              cursor: 'pointer',
            },
          },
          reviewOpen ? '收起复盘' : '复盘会话',
        ),
      )

      let body = null
      if (error !== '') {
        body = React.createElement(
          'div',
          {
            style: {
              flex: '1 1 0',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '12px',
              padding: '24px',
              color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))',
              fontSize: '13px',
            },
          },
          React.createElement('div', null, '大肥鱼启动失败：' + error),
          React.createElement(
            'button',
            {
              type: 'button',
              onClick: () => {
                setError('')
                setSessionId('')
                scope.macroSessionId = ''
                ensureMacroSession().then(setSessionId).catch((e) => setError(messageOf(e)))
              },
              style: {
                padding: '6px 14px',
                borderRadius: '8px',
                border: '1px solid var(--dsw-alias-border-l1, rgba(0,0,0,0.12))',
                background: 'var(--dsw-alias-bg-layer-1, transparent)',
                color: 'var(--dsw-alias-label-primary, inherit)',
                cursor: 'pointer',
                fontSize: '12px',
              },
            },
            '重试连接',
          ),
        )
      } else if (reference === null || typeof SessionProvider !== 'function' || typeof renderSlot !== 'function') {
        body = React.createElement(
          'div',
          {
            style: {
              flex: '1 1 0',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.8))',
              fontSize: '13px',
            },
          },
          '正在呼唤大肥鱼…',
        )
      } else {
        body = React.createElement(
          SessionProvider,
          { session: reference },
          React.createElement(
            'div',
            {
              style: {
                display: 'flex',
                flexDirection: 'column',
                flex: '1 1 0',
                minHeight: 0,
                width: '100%',
                height: '100%',
              },
            },
            reviewOpen ? React.createElement(ReviewChips, { reference: reference }) : null,
            React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0, width: '100%' } },
              renderSlot(MACRO_CONV_SLOT, {}),
            ),
          ),
        )
      }

      return React.createElement(
        'div',
        {
          'data-dafeiyu-panel': '1',
          style: {
            display: 'flex',
            flexDirection: 'column',
            flex: '1 1 0',
            minHeight: 0,
            height: '100%',
            width: '100%',
            background: 'var(--dsw-alias-bg-base, transparent)',
          },
        },
        header,
        body,
      )
    }

    function registerMacroEntry(ctx) {
      if (React === null) return
      const slots = service('slots')
      if (slots === null || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
        beacon('macro-slots-missing')
        return
      }
      try {
        const disposers = [
          slots.inject('main', function () {
            const disposePanel = slots.register({
              name: 'main',
              key: MACRO_PANEL_ID,
              children: {
                [MACRO_CONV_SLOT]: { kind: 'single', scope: 'session' },
              },
            }, MacroPanel)
            const disposeConv = slots.register({
              name: MACRO_CONV_SLOT,
            }, MacroConversation)
            return function () {
              if (typeof disposeConv === 'function') disposeConv()
              if (typeof disposePanel === 'function') disposePanel()
            }
          }),
          slots.inject('sidebar.panellist', function () {
            return slots.register({
              name: 'sidebar.panellist',
              id: MACRO_PANEL_ID,
              order: 15,
              label: function () { return MACRO_TITLE },
            }, MacroIcon)
          }),
        ]
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              disposers.forEach(function (dispose) {
                if (typeof dispose === 'function') dispose()
              })
              const tag = typeof document !== 'undefined' ? document.getElementById(HIDE_STYLE_ID) : null
              if (tag && tag.parentNode) tag.parentNode.removeChild(tag)
            }
          }, 'workspace-assistant: macro-slots')
        }
      } catch (error) {
        beacon('macro-register-failed', messageOf(error))
      }
    }

    /* ------------------------------------------------------------- 清理旧按钮 */

    function cleanupLegacyButtons() {
      try {
        Array.from(document.querySelectorAll('[data-dswa-btn], [data-dswa-fallback]')).forEach(function (el) {
          if (el && el.parentNode) el.parentNode.removeChild(el)
        })
      } catch (ignored) { void ignored }
    }

    /* ------------------------------------------------------------- 插件入口 */

    function apply(ctx) {
      beacon('apply', 'gen=' + GEN + ' build=' + CLIENT_BUILD)
      ctxRef = ctx
      cleanupLegacyButtons()
      registerMacroEntry(ctx)

      /* 启动时静默预读取唯一会话 ID，尽早生效侧边栏隐藏与防双开守卫 */
      getJson('/api/workspace-assistant/macro-session')
        .then(function (info) {
          if (info && info.needCreate === false && typeof info.sessionId === 'string' && info.sessionId !== '') {
            setMacroSessionId(info.sessionId)
            guardMainViewRedirect()
          }
        })
        .catch(function () {})

      /* 订阅 sessions.list 与 workspaces.list：维护空壳未分组隐藏 + 防搜索误入普通对话流 */
      const subs = []
      try {
        const sSvc = sessionsService()
        if (sSvc && sSvc.list && typeof sSvc.list.subscribe === 'function') {
          subs.push(sSvc.list.subscribe(function () {
            syncSidebarIsolation()
            guardMainViewRedirect()
          }))
        }
      } catch (ignored) { void ignored }

      /* 归属表首次拉取（客户端 workspaces 服务没有快照接口） */
      refreshWorkspaceMap()

      if (typeof ctx.effect === 'function' && subs.length > 0) {
        ctx.effect(function () {
          return function () {
            subs.forEach(function (unsub) { if (typeof unsub === 'function') unsub() })
          }
        }, 'workspace-assistant: sidebar-isolation')
      }
    }

    module.exports = { name: NAME, inject, apply }
    return module.exports
  },
})
