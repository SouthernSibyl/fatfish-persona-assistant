/**
 * dsh-workspace-assistant — 浏览器半（原生会话版）
 *
 * 形态：不自己搭聊天界面。点侧边栏工作区标题行里的「✦」，把「本工作区的助理会话」
 * 交给宿主原生的对话界面（uiWorkspace.openSession）打开——对话/轨迹/上下文/编队、
 * 模型下拉、思维链、子智能体卡片、/compact 全部由 ui-conversation 提供。
 *
 * 「不同的行为模式」由 preset 负责：本插件只保证会话带 agentPreset='workspace-assistant'，
 * 人格与工作区快照由 dsh-workspace-assistant-context 注入 systemPrompt。
 *
 * 两条硬约束（踩过坑后定下的）：
 *   1) 侧边栏入口只能用 DOM 注入；样式一律内联（Shadow DOM 里注入 <style> 不生效）。
 *   2) 取数一律 location.origin 拼绝对地址；宿主页面 origin 是 dsh-app://app。
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-assistant',
  factory: (require) => {
    var module = { exports: {} }
    void require

    /* 最先执行的一行：证明这份 bundle 到底有没有在浏览器里跑起来。失败也要留下证据。 */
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
          body: JSON.stringify({ probe: stage, detail: detail === undefined ? null : String(detail).slice(0, 400), href: location.href, at: Date.now() }),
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

    const inject = ['sessions', 'uiWorkspace']
    const NAME = 'dsh-workspace-assistant'
    const BTN_ATTR = 'data-dswa-btn'
    const ROW_ATTR = 'data-dswa-row'
    const ROW_SELECTOR = '[data-row-key^="workspace:"]'
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const ASSIST_PRESET = 'workspace-assistant'
    const ASSIST_TITLE = '工作区助理'
    /* 每次模块求值换一个代号：客户端热替换后，旧按钮上的旧处理器必须被换掉。 */
    const GEN = 'g' + Math.random().toString(36).slice(2, 8)

    const scope = { digest: null, build: '' }
    let ctxRef = null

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

    /* --------------------------------------------------------- 打开助理会话 */

    function messageOf(error) {
      return error && error.message ? error.message : String(error)
    }

    function delay(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, ms) })
    }

    /** 宿主原生导航：把某个会话放进主区（相当于在侧边栏点它）。 */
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

    /** 建会话：preset 被卸掉 / 旧 sessionId 跨 cwd 冲突时逐级降级，别把入口卡死。 */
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

    async function nameAssistant(sessionId) {
      const svc = sessionsService()
      if (svc === null) return
      try {
        /* 与宿主自己的重命名路径保持一致：source 必须用 workspaceOperation。 */
        const result = await svc.using(sessionId, { source: 'workspaceOperation' }, function (reference) {
          return reference.binding.session.rename(ASSIST_TITLE)
        })
        if (result !== null && result !== undefined && result.ok === false) beacon('assistant-rename-failed', result.error && result.error.message ? result.error.message : 'rename rejected')
      } catch (error) {
        beacon('assistant-rename-failed', messageOf(error))
      }
    }

    let opening = false
    let openingAt = 0

    /**
     * 入口动作：
     *   1. 问宿主身份表（assistants.json）这个工作区用哪个助理会话；
     *   2. 有 → 直接交给原生对话界面打开；
     *   3. 没有/打不开 → 建一个带 workspace-assistant preset 的会话，记身份，再打开。
     */
    async function openFor(workspaceId) {
      /* 每次都上报：先确认「点击确实进了处理器」，再谈后面卡在哪。 */
      beacon('entry-click', workspaceId + ' gen=' + GEN)
      if (opening && Date.now() - openingAt < 15000) {
        beacon('entry-busy', workspaceId + ' since=' + (Date.now() - openingAt) + 'ms')
        return
      }
      opening = true
      openingAt = Date.now()
      try {
        const nav = navigationService()
        beacon('entry-nav', nav === null ? 'null' : typeof nav.openSession)
        let known = ''
        try {
          const saved = await getJson('/api/workspace-assistant/assistant?workspace=' + encodeURIComponent(workspaceId))
          if (saved !== null && saved !== undefined && typeof saved.sessionId === 'string') known = saved.sessionId
        } catch (error) {
          beacon('assistant-identity-failed', messageOf(error))
        }
        if (known !== '') {
          if (await openWithRetry(known)) {
            beaconOnce('assistant-opened', known + ' ws=' + workspaceId)
            return
          }
          /* 身份表里的会话可能已被归档/删除：下面用同一个 id 让宿主复用空白会话。 */
        }
        const options = workspaceId === 'all'
          ? { agentPreset: ASSIST_PRESET }
          : { workspaceId: workspaceId, agentPreset: ASSIST_PRESET }
        if (known !== '') options.sessionId = known
        const actual = await createAssistantSession(options)
        beaconOnce('assistant-created', actual + ' ws=' + workspaceId)
        postJson('/api/workspace-assistant/assistant', { workspace: workspaceId, sessionId: actual }).catch(function (error) {
          beacon('assistant-identity-write-failed', messageOf(error))
        })
        nameAssistant(actual)
        if (!(await openWithRetry(actual))) {
          beacon('assistant-open-giveup', actual + ' ws=' + workspaceId)
          return
        }
        beaconOnce('assistant-opened', actual + ' ws=' + workspaceId)
      } catch (error) {
        beacon('assistant-failed', workspaceId + ' :: ' + messageOf(error))
        console.info('[workspace-assistant] open failed', messageOf(error))
      } finally {
        opening = false
      }
    }

    /* ------------------------------------------------------- 侧边栏入口 DOM */

    function iconNode() {
      const svg = document.createElementNS(SVG_NS, 'svg')
      svg.setAttribute('viewBox', '0 0 16 16')
      svg.setAttribute('width', '14')
      svg.setAttribute('height', '14')
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '1.4')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('stroke-linejoin', 'round')
      svg.setAttribute('aria-hidden', 'true')
      svg.style.display = 'block'
      svg.style.pointerEvents = 'none'
      const bubble = document.createElementNS(SVG_NS, 'path')
      bubble.setAttribute('d', 'M2.4 6.2a3.5 3.5 0 0 1 3.5-3.5h4.2a3.5 3.5 0 0 1 3.5 3.5v2.1a3.5 3.5 0 0 1-3.5 3.5H6.7L3.6 13.2v-1.8A3.5 3.5 0 0 1 2.4 8.3z')
      svg.appendChild(bubble)
      const spark = document.createElementNS(SVG_NS, 'path')
      spark.setAttribute('d', 'M8 5.3l.66 1.5 1.5.66-1.5.66L8 9.62l-.66-1.5-1.5-.66 1.5-.66z')
      spark.setAttribute('fill', 'currentColor')
      spark.setAttribute('stroke', 'none')
      svg.appendChild(spark)
      return svg
    }

    /** 从 data-row-key 里取工作区 id：workspace:<id> */
    function rowWorkspaceId(row) {
      const raw = row.getAttribute('data-row-key')
      if (raw === null) return ''
      const text = String(raw)
      if (text.indexOf('workspace:') !== 0) return ''
      return text.slice('workspace:'.length)
    }

    /** 找到这一行的按钮容器（rowActions）；找不到就返回 null，不硬塞 */
    function rowActionsOf(row) {
      const buttons = Array.from(row.querySelectorAll('button')).filter((item) => item.getAttribute(BTN_ATTR) === null)
      if (buttons.length === 0) return null
      const parents = new Map()
      buttons.forEach((button) => {
        const parent = button.parentElement
        if (parent === null) return
        const list = parents.get(parent) || []
        list.push(button)
        parents.set(parent, list)
      })
      let best = null
      let bestCount = 0
      parents.forEach((list, parent) => {
        if (list.length > bestCount) {
          best = parent
          bestCount = list.length
        }
      })
      return best
    }

    /** 该行里「新建会话」按钮（aria-label 来自 locale：new session / 新建会话） */
    function newSessionButton(row) {
      const buttons = Array.from(row.querySelectorAll('button'))
      for (const button of buttons) {
        if (button.getAttribute(BTN_ATTR) !== null) continue
        const label = String(button.getAttribute('aria-label') || '') + ' ' + String(button.getAttribute('title') || '')
        if (/new session|新建会话|新会话/i.test(label)) return button
      }
      return null
    }

    function styleButton(button) {
      button.style.cssText = [
        'display:inline-flex',
        'align-items:center',
        'justify-content:center',
        'flex:none',
        'width:20px',
        'height:20px',
        'padding:0',
        'margin:0',
        'border:0',
        'border-radius:5px',
        'background:transparent',
        'color:inherit',
        'opacity:0.66',
        'cursor:pointer',
        'line-height:1',
        'vertical-align:middle',
        'transition:opacity .12s ease, background .12s ease',
      ].join(';')
    }

    function describeWorkspace(workspace) {
      const counts = workspace !== null && typeof workspace === 'object' && workspace.counts !== null && typeof workspace.counts === 'object' ? workspace.counts : {}
      const parts = []
      if (typeof counts.sessions === 'number') parts.push(counts.sessions + ' 个会话')
      if (typeof counts.running === 'number' && counts.running > 0) parts.push(counts.running + ' 个在跑')
      if (typeof counts.waiting === 'number' && counts.waiting > 0) parts.push(counts.waiting + ' 个在等你')
      if (typeof counts.error === 'number' && counts.error > 0) parts.push(counts.error + ' 个出错')
      return '工作区助理' + (parts.length > 0 ? ' · ' + parts.join(' · ') : '')
    }

    function buildButton(workspace) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute(BTN_ATTR, workspace.id)
      button.setAttribute(ROW_ATTR, workspace.id)
      button.setAttribute('data-dswa-gen', GEN)
      button.setAttribute('aria-label', '工作区助理')
      button.title = describeWorkspace(workspace)
      styleButton(button)
      button.appendChild(iconNode())
      button.addEventListener('mouseenter', () => {
        button.style.opacity = '1'
        button.style.background = 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.16))'
      })
      button.addEventListener('mouseleave', () => {
        button.style.opacity = '0.66'
        button.style.background = 'transparent'
      })
      button.addEventListener('click', (event) => {
        // 行本身 onClick 是展开/折叠，这里必须挡住
        event.preventDefault()
        event.stopPropagation()
        openFor(workspace.id)
      })
      return button
    }

    function removeButton(button) {
      if (button !== null && button.parentNode !== null) button.parentNode.removeChild(button)
    }

    function reconcile() {
      const digest = scope.digest
      if (digest === null || digest === undefined || !Array.isArray(digest.workspaces)) return
      const rows = Array.from(document.querySelectorAll(ROW_SELECTOR))
      if (rows.length === 0) return

      const byId = new Map()
      digest.workspaces.forEach((workspace) => {
        if (workspace !== null && typeof workspace === 'object' && typeof workspace.id === 'string') byId.set(workspace.id, workspace)
      })

      let removed = 0
      try {
        // 1) 先扫掉所有「不在工作区行里」的按钮：旧版本残留在列表容器里的就是它们
        Array.from(document.querySelectorAll('[' + BTN_ATTR + ']')).forEach((button) => {
          if (button.closest(ROW_SELECTOR) === null) {
            removeButton(button)
            removed += 1
          }
        })

        // 2) 每一行只留一个属于自己的按钮，位置固定在 ⊕ 之前
        for (const row of rows) {
          const workspaceId = rowWorkspaceId(row)
          const workspace = byId.get(workspaceId)
          const found = Array.from(row.querySelectorAll('[' + BTN_ATTR + ']'))
          /* 热替换前的旧按钮：处理器还是旧模块的，必须整个换掉，不能复用。 */
          found.forEach((button) => {
            if (button.getAttribute('data-dswa-gen') !== GEN) { removeButton(button); removed += 1 }
          })
          const existing = found.filter((button) => button.parentNode !== null && button.getAttribute('data-dswa-gen') === GEN)
          if (workspace === undefined) {
            existing.forEach((button) => { removeButton(button); removed += 1 })
            continue
          }
          const actions = rowActionsOf(row)
          if (actions === null) {
            existing.forEach((button) => { removeButton(button); removed += 1 })
            continue
          }
          for (let i = 1; i < existing.length; i += 1) { removeButton(existing[i]); removed += 1 }
          let button = existing.length > 0 && existing[0].parentNode !== null ? existing[0] : null
          if (button === null) button = buildButton(workspace)
          if (button.getAttribute(BTN_ATTR) !== workspaceId) button.setAttribute(BTN_ATTR, workspaceId)
          button.title = describeWorkspace(workspace)
          const newButton = newSessionButton(row)
          if (newButton !== null && newButton.parentNode !== null) {
            if (button.nextElementSibling !== newButton) newButton.parentNode.insertBefore(button, newButton)
          } else if (button.parentNode !== actions) {
            actions.appendChild(button)
          }
        }
      } catch (error) {
        beacon('reconcile-error', messageOf(error))
        return
      }
      if (removed > 0) beacon('reconcile-cleaned', String(removed))
    }

    let reconcileTimer = null
    function scheduleReconcile() {
      if (reconcileTimer !== null) return
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null
        try {
          reconcile()
        } catch (error) {
          console.info('[workspace-assistant] reconcile failed', messageOf(error))
        }
      }, 120)
    }

    let digestLoading = false
    async function ensureDigest() {
      if (scope.digest !== null && scope.digest !== undefined) return
      if (digestLoading) return
      digestLoading = true
      try {
        const payload = await getJson('/api/workspace-assistant/digest?workspace=all')
        if (payload.ok === true) {
          scope.digest = payload
          scope.build = payload.build || ''
        }
      } catch (error) {
        console.info('[workspace-assistant] digest unavailable', messageOf(error))
      } finally {
        digestLoading = false
      }
    }

    function ensureFallback() {
      const old = document.querySelector('[data-dswa-fallback]')
      if (old !== null) {
        if (old.getAttribute('data-dswa-gen') === GEN) return
        removeButton(old)
      }
      const button = document.createElement('button')
      button.setAttribute('data-dswa-fallback', '1')
      button.setAttribute('data-dswa-gen', GEN)
      button.type = 'button'
      button.title = '工作区助理'
      button.setAttribute('aria-label', '工作区助理')
      styleButton(button)
      button.style.position = 'fixed'
      button.style.left = '12px'
      button.style.bottom = '12px'
      button.style.zIndex = '2147483000'
      button.style.width = '26px'
      button.style.height = '26px'
      button.style.borderRadius = '8px'
      button.style.border = '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.24))'
      button.style.background = 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,.08))'
      button.appendChild(iconNode())
      button.addEventListener('click', (event) => {
        event.preventDefault()
        openFor('all')
      })
      document.body.appendChild(button)
    }

    function startObserving() {
      ensureDigest().then(scheduleReconcile, scheduleReconcile)
      setInterval(() => {
        ensureDigest().then(scheduleReconcile, scheduleReconcile)
      }, 5000)
      try {
        const observer = new MutationObserver(() => scheduleReconcile())
        observer.observe(document.body, { childList: true, subtree: true })
      } catch (error) {
        void error
      }
    }

    /* --------------------------------------------------------- 自诊断上报 */

    async function runDiagnostics(reason) {
      const info = {
        reason,
        build: scope.build || '',
        at: new Date().toISOString(),
        href: typeof location !== 'undefined' ? String(location.href) : '',
        origin: typeof location !== 'undefined' ? String(location.origin) : '',
        readyState: document.readyState,
      }
      try {
        const probe = document.createElement('div')
        probe.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:10px;height:10px;border-radius:7px'
        document.body.appendChild(probe)
        info.inlineStyleWorks = getComputedStyle(probe).borderRadius === '7px'
        probe.remove()
        info.styleTags = document.querySelectorAll('style').length
        info.buttons = document.querySelectorAll('[' + BTN_ATTR + ']').length
        info.rows = document.querySelectorAll(ROW_SELECTOR).length
        info.keyedTotal = document.querySelectorAll('[data-row-key]').length
        const btnMap = []
        Array.from(document.querySelectorAll('[' + BTN_ATTR + ']')).forEach((button) => {
          const row = button.closest(ROW_SELECTOR)
          btnMap.push({
            id: button.getAttribute(BTN_ATTR),
            rowKey: row === null ? 'ORPHAN' : row.getAttribute('data-row-key'),
            inActions: row !== null && button.parentElement === rowActionsOf(row),
          })
        })
        info.btnMap = btnMap
      } catch (error) {
        info.domError = messageOf(error)
      }
      try {
        const response = await fetch(apiUrl('/api/workspace-assistant/report'), {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(info),
        })
        info.reportStatus = response.status
      } catch (error) {
        info.reportStatus = 'failed'
        info.reportError = messageOf(error)
      }
      try {
        console.info('[workspace-assistant] diagnostics', JSON.stringify(info))
      } catch (error) { void error }
      return info
    }

    /* ------------------------------------------------------------- 插件入口 */

    function apply(ctx) {
      beacon('apply', 'gen=' + GEN)
      ctxRef = ctx
      /* 捕获阶段先记一笔：证明点击有没有落到助理按钮上（区分「没点到」和「处理器是旧的」）。 */
      try {
        document.addEventListener('click', function (event) {
          const target = event !== null && event !== undefined ? event.target : null
          const button = target !== null && target !== undefined && typeof target.closest === 'function' ? target.closest('[' + BTN_ATTR + ']') : null
          if (button !== null && button !== undefined) {
            beacon('entry-dom-click', String(button.getAttribute(BTN_ATTR)) + ' gen=' + String(button.getAttribute('data-dswa-gen')))
          }
        }, true)
      } catch (error) { void error }
      startObserving()
      /* 侧边栏行还没挂出来时留一个兜底入口；行出现后主按钮会接管。 */
      setTimeout(() => {
        try {
          if (document.querySelectorAll('[' + BTN_ATTR + ']').length === 0) ensureFallback()
        } catch (error) { void error }
      }, 3000)
      try {
        runDiagnostics('boot')
      } catch (error) { void error }
    }

    module.exports = { name: NAME, inject, apply }
    return module.exports
  },
})
