/**
 * fatfish-persona-assistant — 浏览器半（大肥鱼 · 原生对话流版）
 *
 * 形态：
 *   1. 侧边栏顶部导航区唯一入口「大肥鱼」（sidebar.panellist），图标为图四 Q 版头像。
 *   2. 点击后直接用宿主原生对话界面（uiWorkspace.openSession）打开「大肥鱼」全局会话。
 *   3. 通过 conversation.hero.frame 在原生对话流顶部叠加「大肥鱼 · 跟进你的所有任务」悬浮气泡（图五/图三），
 *      空白会话时在中央展示大肥鱼立绘（图二），开始对话后自动切为纯净原生对话流。
 *   4. 不再向工作区行内注入「✦」按钮。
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

    const inject = ['sessions', 'uiWorkspace', 'slots']
    const NAME = 'fatfish-persona-assistant'
    const CLIENT_BUILD = 'v0.9.6-dafeiyu'
    const MACRO_PANEL_ID = 'workspace-assistant-macro'
    const ASSIST_PRESET = 'workspace-assistant'
    const MACRO_TITLE = '大肥鱼助理'
    const BUBBLE_TITLE = '大肥鱼'
    const BUBBLE_SUBTITLE = '跟进你的所有任务'
    const GEN = 'g' + Math.random().toString(36).slice(2, 8)

    const scope = {
      build: CLIENT_BUILD,
      macroSessionId: '',
      activeSessionId: '',
      activePreset: '',
      activeBlank: false,
      lastDafeiyuAt: 0,
      listeners: new Set(),
    }
    let ctxRef = null

    function notifyScope() {
      scope.listeners.forEach((listener) => {
        try { listener() } catch (ignored) { void ignored }
      })
    }

    function setMacroSessionId(id) {
      const next = typeof id === 'string' ? id : ''
      if (scope.macroSessionId === next) return
      scope.macroSessionId = next
      notifyScope()
    }

    function setActiveSessionId(id) {
      const next = typeof id === 'string' ? id : ''
      if (scope.activeSessionId === next) return
      scope.activeSessionId = next
      if (next === '') scope.activePreset = ''
      notifyScope()
    }

    function setActivePreset(preset, blank) {
      const nextPreset = typeof preset === 'string' ? preset : ''
      const nextBlank = Boolean(blank)
      if (scope.activePreset === nextPreset && scope.activeBlank === nextBlank) return
      scope.activePreset = nextPreset
      scope.activeBlank = nextBlank
      if (nextPreset === ASSIST_PRESET) scope.lastDafeiyuAt = Date.now()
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
      const where = ' [HTTP ' + status + ' ← ' + url + ']'
      return (detail !== '' ? detail : 'HTTP ' + status) + where
    }

    async function getJson(path) {
      const url = apiUrl(path)
      const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      const text = await readBody(response)
      if (!response.ok) throw new Error(explain(text, response.status, url))
      let parsed = null
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        throw new Error('返回的不是 JSON（HTTP ' + response.status + ' ← ' + url + '）')
      }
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
      try {
        return JSON.parse(text)
      } catch (error) {
        return { ok: true }
      }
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
    const navigationService = () => service('uiWorkspace')

    /* --------------------------------------------------------- 打开大肥鱼会话 */

    function messageOf(error) {
      return error && error.message ? error.message : String(error)
    }

    function delay(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms) })
    }

    function openNative(sessionId) {
      const nav = navigationService()
      if (nav === null) throw new Error('uiWorkspace 服务不可用')
      nav.openSession(sessionId)
    }

    async function openWithRetry(sessionId) {
      try {
        openNative(sessionId)
        return true
      } catch (first) {
        beacon('assistant-open-failed', sessionId + ' :: ' + messageOf(first))
        await delay(350)
        try {
          openNative(sessionId)
          return true
        } catch (second) {
          beacon('assistant-open-failed-again', sessionId + ' :: ' + messageOf(second))
          return false
        }
      }
    }

    async function createAssistantSession(base) {
      const svc = sessionsService()
      if (svc === null) throw new Error('客户端会话服务不可用')
      let firstFailure = null
      try {
        return String(await svc.create(base))
      } catch (error) {
        firstFailure = error
        beacon('assistant-create-failed', messageOf(error))
      }
      if (base.agentPreset !== undefined) {
        const plain = Object.assign({}, base)
        delete plain.agentPreset
        try {
          beacon('assistant-preset-fallback', messageOf(firstFailure))
          return String(await svc.create(plain))
        } catch (error) { void error }
      }
      if (base.sessionId !== undefined) {
        const fresh = Object.assign({}, base)
        delete fresh.sessionId
        try {
          return String(await svc.create(fresh))
        } catch (error) { void error }
      }
      throw firstFailure
    }

    async function nameAssistant(sessionId, title) {
      const svc = sessionsService()
      if (svc === null) return
      try {
        const result = await svc.using(sessionId, { source: 'workspaceOperation' }, function (reference) {
          return reference.binding.session.rename(title || MACRO_TITLE)
        })
        if (result !== null && result !== undefined && result.ok === false) {
          beacon('assistant-rename-failed', result.error && result.error.message ? result.error.message : 'rename rejected')
        }
      } catch (error) {
        beacon('assistant-rename-failed', messageOf(error))
      }
    }

    let opening = false
    let openingAt = 0

    async function openFor(workspaceId) {
      const ws = workspaceId || 'all'
      beacon('entry-click', ws + ' gen=' + GEN)
      if (opening && Date.now() - openingAt < 15000) {
        beacon('entry-busy', ws + ' since=' + (Date.now() - openingAt) + 'ms')
        return
      }
      opening = true
      openingAt = Date.now()
      try {
        const nav = navigationService()
        beacon('entry-nav', nav === null ? 'null' : typeof nav.openSession)
        let known = ''
        try {
          const saved = await getJson('/api/workspace-assistant/assistant?workspace=' + encodeURIComponent(ws))
          if (saved !== null && saved !== undefined && typeof saved.sessionId === 'string') known = saved.sessionId
        } catch (error) {
          beacon('assistant-identity-failed', messageOf(error))
        }
        if (known !== '') {
          let needNew = false
          try {
            const meta = await getJson('/api/workspace-assistant/session-meta?id=' + encodeURIComponent(known))
            if (meta && meta.agentPreset && meta.agentPreset !== ASSIST_PRESET) {
              const switched = await postJson('/api/workspace-assistant/session-preset', { sessionId: known, agentPreset: ASSIST_PRESET })
              if (!switched || switched.ok !== true) needNew = true
            }
          } catch (ignored) { void ignored }
          if (!needNew) {
            if (ws === 'all') setMacroSessionId(known)
            if (await openWithRetry(known)) {
              beaconOnce('assistant-opened', known + ' ws=' + ws)
              return
            }
          }
        }
        const options = ws === 'all'
          ? { agentPreset: ASSIST_PRESET }
          : { workspaceId: ws, agentPreset: ASSIST_PRESET }
        if (known !== '') options.sessionId = known
        const actual = await createAssistantSession(options)
        if (ws === 'all') setMacroSessionId(actual)
        beaconOnce('assistant-created', actual + ' ws=' + ws)
        postJson('/api/workspace-assistant/assistant', { workspace: ws, sessionId: actual }).catch(function (error) {
          beacon('assistant-identity-write-failed', messageOf(error))
        })
        nameAssistant(actual, MACRO_TITLE)
        if (!(await openWithRetry(actual))) {
          beacon('assistant-open-giveup', actual + ' ws=' + ws)
          return
        }
        beaconOnce('assistant-opened', actual + ' ws=' + ws)
      } catch (error) {
        beacon('assistant-failed', ws + ' :: ' + messageOf(error))
        console.info('[workspace-assistant] open failed', messageOf(error))
      } finally {
        opening = false
      }
    }

    /* --------------------------------------------- 侧边栏形象与原生对话流装饰 */

    function avatarUrl() {
      return apiUrl('/api/workspace-assistant/asset/avatar.jpg')
    }

    /** 侧边栏图标：图四 Q 版大肥鱼圆形头像 */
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

    /** 瞬时跳转器：点击侧边栏「大肥鱼」后立刻切入原生对话流 */
    function MacroLauncher() {
      React.useEffect(() => {
        openFor('all')
      }, [])
      return React.createElement('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.8))',
          fontSize: '13px',
        },
      }, '正在呼唤大肥鱼…')
    }

    /** 轻探针：挂载在 conversation.input.dock，实时同步当前会话 ID 与 agentPreset */
    function SessionTracker(props) {
      const sid = props && typeof props.sessionId === 'string' ? props.sessionId : ''
      const sidRef = React.useRef(sid)
      sidRef.current = sid

      React.useEffect(() => {
        return () => {
          const last = sidRef.current
          if (last !== '' && scope.activeSessionId === last) setActiveSessionId('')
        }
      }, [])

      React.useEffect(() => {
        const prevSid = scope.activeSessionId
        const cameFromDafeiyuBlank = scope.activeBlank && (
          scope.activePreset === ASSIST_PRESET ||
          (scope.macroSessionId !== '' && prevSid === scope.macroSessionId) ||
          Date.now() - scope.lastDafeiyuAt < 3000
        )
        if (sid !== prevSid && !cameFromDafeiyuBlank && sid !== scope.macroSessionId) {
          scope.activePreset = ''
          scope.activeBlank = false
        }
        setActiveSessionId(sid)
        if (sid === '') return undefined
        let cancelled = false
        getJson('/api/workspace-assistant/session-meta?id=' + encodeURIComponent(sid))
          .then(async function (meta) {
            if (cancelled || !meta) return
            let preset = typeof meta.agentPreset === 'string' ? meta.agentPreset : ''
            const blank = Boolean(meta.blank)
            /* 从大肥鱼空白页切换工作区时，自动把目标空白页也保持在大肥鱼 mode */
            if (blank && preset !== ASSIST_PRESET && cameFromDafeiyuBlank) {
              try {
                const res = await postJson('/api/workspace-assistant/session-preset', { sessionId: sid, agentPreset: ASSIST_PRESET })
                if (!cancelled && res && res.ok === true) preset = ASSIST_PRESET
              } catch (ignored) { void ignored }
            }
            if (!cancelled) setActivePreset(preset, blank)
          })
          .catch(function () {})
        return () => {
          cancelled = true
        }
      }, [sid])
      return null
    }

    /**
     * 原生对话流外框装饰（只在大肥鱼 mode 或大肥鱼主会话顶部显示悬浮气泡）。
     * 关键约束：
     *   1. 始终保持 React.Fragment + 下标 0 为 props.children，避免切换 isDafeiyu 时
     *      导致 React 卸载重建 scrollBody / 输入框 / SessionTracker（引发无限抽搐）。
     *   2. 气泡使用 position: absolute 悬浮在 body（position: relative）顶部，不占用
     *      flex 文档流高度，确保 scrollBody 仍是 body 的直接 flex 子项且高度零跳动。
     */
    function DafeiyuHeroFrame(props) {
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        const listener = () => setTick((t) => t + 1)
        scope.listeners.add(listener)
        return () => { scope.listeners.delete(listener) }
      }, [])

      const isDafeiyu = scope.activePreset === ASSIST_PRESET ||
        (scope.macroSessionId !== '' && scope.activeSessionId === scope.macroSessionId)

      const pill = isDafeiyu
        ? React.createElement(
          'div',
          {
            'data-dafeiyu-pill': '1',
            style: {
              position: 'absolute',
              top: '12px',
              left: 0,
              right: 0,
              zIndex: 20,
              display: 'flex',
              justifyContent: 'center',
              pointerEvents: 'none',
              padding: '0 12px',
            },
          },
          React.createElement(
            'div',
            {
              style: {
                pointerEvents: 'none',
                userSelect: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '10px',
                padding: '6px 16px 6px 8px',
                borderRadius: '999px',
                background: 'var(--dsw-alias-bg-layer-1, rgba(255, 255, 255, 0.92))',
                backdropFilter: 'blur(12px)',
                WebkitBackdropFilter: 'blur(12px)',
                border: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, 0.08))',
                boxShadow: '0 4px 16px rgba(0, 0, 0, 0.06)',
              },
            },
            React.createElement('img', {
              src: avatarUrl(),
              alt: BUBBLE_TITLE,
              style: {
                width: '28px',
                height: '28px',
                borderRadius: '50%',
                objectFit: 'cover',
                display: 'block',
                flex: 'none',
              },
            }),
            React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', lineHeight: 1.25 } },
              React.createElement('span', {
                style: {
                  fontSize: '13px',
                  fontWeight: 600,
                  color: 'var(--dsw-alias-label-primary, inherit)',
                },
              }, BUBBLE_TITLE),
              React.createElement('span', {
                style: {
                  fontSize: '11px',
                  color: 'var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.85))',
                },
              }, BUBBLE_SUBTITLE),
            ),
          ),
        )
        : null

      return React.createElement(
        React.Fragment,
        null,
        props ? props.children : null,
        pill,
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
            return slots.register({ name: 'main', key: MACRO_PANEL_ID }, MacroLauncher)
          }),
          slots.inject('sidebar.panellist', function () {
            return slots.register({
              name: 'sidebar.panellist',
              id: MACRO_PANEL_ID,
              order: 15,
              label: function () { return MACRO_TITLE },
            }, MacroIcon)
          }),
          slots.inject('conversation.input.dock', function () {
            return slots.register({
              name: 'conversation.input.dock',
              id: 'dafeiyu-session-tracker',
              order: 99,
              inject: function (sessionId) {
                return { sessionId: typeof sessionId === 'string' ? sessionId : '' }
              },
            }, SessionTracker)
          }),
          slots.inject('conversation.hero.frame', function () {
            return slots.register({ name: 'conversation.hero.frame', id: 'dafeiyu-hero-frame', order: 10 }, DafeiyuHeroFrame)
          }),
        ]
        if (typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              disposers.forEach(function (dispose) {
                if (typeof dispose === 'function') dispose()
              })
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
      beacon('apply', 'gen=' + GEN)
      ctxRef = ctx
      cleanupLegacyButtons()
      registerMacroEntry(ctx)

      getJson('/api/workspace-assistant/assistant?workspace=all')
        .then(function (saved) {
          if (saved && typeof saved.sessionId === 'string' && saved.sessionId !== '') {
            setMacroSessionId(saved.sessionId)
          }
        })
        .catch(function () {})
    }

    module.exports = { name: NAME, inject, apply }
    return module.exports
  },
})
