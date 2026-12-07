;window.__ModuleLoader__.load({
  id: 'dsh-acp-agy-agents-hub',
  factory(require) {
    /* dsh-agent-hub 客户端半：
       1. composer 左侧的「当前窗口接管器」大胶囊（conversation.input.left 槽位）：
          一个大胶囊内并排显示各独立小胶囊（DSH 原生 / AGY / 配置的 acpAgents），
          亮谁就代表当前窗口被谁接管，真实同步当前会话的 provider/binding；
          空闲时点击小胶囊即可无缝切换接管者，运行中点击会阻止直接切换并弹出
          确认（取消 / 强行中断并切换）。
       2. 模型隔离（2A）：拦截 ctx.modelDirectories.directoryFor 的 store.getSnapshot，
          按当前会话的接管者过滤模型选择器分组——DSH 只显示原生模型，AGY 只显示
          当前协议（ACP/直连）的 AGY 模型，Copilot 等 ACP 只显示其自身模型。
       3. antigravity 工具卡的实时进度视图（轮询宿主 /agent-hub/progress）。
       样式全部使用 DSH 注册的主题 token（--dsw-alias-*），明暗主题自动跟随。 */
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    const POLL_MS = 700
    const RAW_SNAP = Symbol('ahubRawGetSnapshot')
    const ORIG_PROP = Symbol('ahubOrigGetSnapshotProp')

    async function getJson(url) {
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) throw new Error('HTTP ' + String(response.status))
      return await response.json()
    }

    async function postJson(url, body) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data?.error ?? `HTTP ${String(response.status)}`)
      return data
    }

    function isHubProvider(providerId) {
      return typeof providerId === 'string'
        && (providerId === 'antigravity' || providerId === 'antigravity-acp' || providerId.startsWith('acp-'))
    }

    function ownerOfProvider(providerId) {
      if (providerId === 'antigravity' || providerId === 'antigravity-acp') return 'agy'
      if (typeof providerId === 'string' && providerId.startsWith('acp-') && providerId.length > 4) return providerId.slice(4)
      return 'dsh'
    }

    /* ------------------------------------------------------------------ */
    /* 模型目录过滤（2A）：按当前接管者隔离原生模型选择器的分组              */
    /* ------------------------------------------------------------------ */

    function filterModelSnapshot(raw) {
      if (raw === null || raw === undefined || typeof raw !== 'object') return raw
      const currentProvider = raw.current?.provider
      if (typeof currentProvider !== 'string' || currentProvider === '') return raw
      const keep = isHubProvider(currentProvider)
        ? id => id === currentProvider
        : id => !isHubProvider(id)
      const groups = Array.isArray(raw.groups) ? raw.groups.filter(g => keep(g?.id)) : raw.groups
      const failures = Array.isArray(raw.failures) ? raw.failures.filter(f => keep(f?.id)) : raw.failures
      const groupsSame = Array.isArray(raw.groups) && Array.isArray(groups) && groups.length === raw.groups.length
      const failuresSame = Array.isArray(raw.failures) && Array.isArray(failures) && failures.length === raw.failures.length
      if (groupsSame && failuresSame) return raw
      return { ...raw, groups, failures }
    }

    function getRawSnapshot(directory) {
      const store = directory?.store
      if (store === undefined || store === null) return null
      if (typeof store[RAW_SNAP] === 'function') return store[RAW_SNAP]()
      return typeof store.getSnapshot === 'function' ? store.getSnapshot() : null
    }

    const hostServices = {
      modelDirectories: null,
      sessions: null,
      uiWorkspace: null,
    }
    const patchedStores = new Set()

    function patchDirectory(directory) {
      const store = directory?.store
      if (store === undefined || store === null || typeof store.getSnapshot !== 'function') return directory
      if (typeof store[RAW_SNAP] === 'function') return directory
      const origProp = store.getSnapshot
      const hadOwn = Object.prototype.hasOwnProperty.call(store, 'getSnapshot')
      const rawGetSnapshot = origProp.bind(store)
      store[RAW_SNAP] = rawGetSnapshot
      store[ORIG_PROP] = { origProp, hadOwn }
      let lastRaw = null
      let lastOut = null
      store.getSnapshot = () => {
        const raw = rawGetSnapshot()
        if (raw === lastRaw && lastOut !== null) return lastOut
        lastRaw = raw
        lastOut = filterModelSnapshot(raw)
        return lastOut
      }
      patchedStores.add(store)
      if (typeof store.set === 'function') {
        const raw = rawGetSnapshot()
        if (filterModelSnapshot(raw) !== raw) {
          queueMicrotask(() => {
            try {
              const latest = rawGetSnapshot()
              if (latest !== null && typeof latest === 'object') store.set({ ...latest })
            } catch { /* ignore if disposed */ }
          })
        }
      }
      return directory
    }

    const lastNativeGlobal = { current: null }

    /* ------------------------------------------------------------------ */
    /* Agent 接管器大胶囊（conversation.input.left）                        */
    /* ------------------------------------------------------------------ */

    function resolveTransportSpec(agent, transport, prefs) {
      if (!agent) return null
      if (agent.kind === 'agy') {
        const key = transport === 'direct' ? 'direct' : 'acp'
        return agent.transports?.[key] ?? agent.transports?.acp ?? agent.transports?.direct ?? null
      }
      if (agent.kind === 'acp') {
        return {
          id: agent.id,
          provider: agent.provider ?? `acp-${agent.id}`,
          available: agent.available !== false,
          error: agent.error ?? '',
          models: Array.isArray(agent.models) ? agent.models : [],
          modes: Array.isArray(agent.modes) ? agent.modes : [],
        }
      }
      return null
    }

    function pickModelForAgent(agent, transport, data, rawGroups, hostBinding) {
      if (agent.kind === 'native') {
        const candidates = [
          hostBinding?.lastNative,
          data?.prefs?.lastNative,
          lastNativeGlobal.current,
        ]
        for (const item of candidates) {
          if (item && typeof item.provider === 'string' && typeof item.model === 'string'
            && item.provider !== '' && item.model !== '' && !isHubProvider(item.provider)) {
            if (!Array.isArray(rawGroups) || rawGroups.length === 0) return item
            const exists = rawGroups.some(g => g.id === item.provider && Array.isArray(g.models) && g.models.some(m => m.id === item.model))
            if (exists) return item
          }
        }
        if (Array.isArray(rawGroups)) {
          for (const group of rawGroups) {
            if (!isHubProvider(group?.id) && Array.isArray(group?.models) && group.models.length > 0) {
              return { provider: group.id, model: group.models[0].id }
            }
          }
        }
        return null
      }

      const spec = resolveTransportSpec(agent, transport, data?.prefs)
      if (!spec) return null
      const savedModel = data?.prefs?.byBackend?.[spec.id]?.model ?? ''
      const models = Array.isArray(spec.models) ? spec.models : []
      if (savedModel !== '' && (models.length === 0 || models.some(m => m.id === savedModel))) {
        return { provider: spec.provider, model: savedModel, backendId: spec.id }
      }
      if (models.length > 0) {
        return { provider: spec.provider, model: models[0].id, backendId: spec.id }
      }
      const fallbackGroup = Array.isArray(rawGroups) ? rawGroups.find(g => g?.id === spec.provider) : null
      if (fallbackGroup && Array.isArray(fallbackGroup.models) && fallbackGroup.models.length > 0) {
        return { provider: spec.provider, model: fallbackGroup.models[0].id, backendId: spec.id }
      }
      if (agent.kind === 'acp') return { provider: spec.provider, model: 'default', backendId: spec.id }
      return { provider: spec.provider, model: '', backendId: spec.id }
    }

    function AgentHubPicker(props) {
      const [popover, setPopover] = useState(null) // null | { kind: 'active' } | { kind: 'running', targetAgent, transport? } | { kind: 'offline', targetAgent }
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [dirSnap, setDirSnap] = useState(null)
      const [isRunning, setIsRunning] = useState(false)
      const [agySessions, setAgySessions] = useState(null)
      const [agyCommands, setAgyCommands] = useState([])
      const groupRef = useRef(null)
      const menuRef = useRef(null)
      const lastReportedNativeRef = useRef('')

      const sessionId = typeof props?.sessionId === 'string'
        ? props.sessionId
        : (typeof props?.session?.id === 'string' ? props.session.id : '')

      const load = async (sid = sessionId) => {
        try {
          const qs = sid !== '' ? `?sessionId=${encodeURIComponent(sid)}` : ''
          const next = await getJson(`/agent-hub/agents${qs}`)
          setData(next)
          setError('')
          return next
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
          return null
        }
      }

      useEffect(() => {
        setPopover(null)
        setError('')
        setNotice('')
        load(sessionId)
      }, [sessionId])


      useEffect(() => {
        if (sessionId === '') {
          setDirSnap(null)
          setIsRunning(false)
          return undefined
        }
        const unsubs = []
        const dirs = hostServices.modelDirectories
        if (dirs && typeof dirs.directoryFor === 'function') {
          try {
            const directory = patchDirectory(dirs.directoryFor(sessionId))
            setDirSnap(getRawSnapshot(directory))
            if (typeof directory?.store?.subscribe === 'function') {
              unsubs.push(directory.store.subscribe(() => {
                setDirSnap(getRawSnapshot(directory))
              }))
            }
          } catch { /* session scope may not be mounted yet */ }
        }
        const sessions = hostServices.sessions
        const readRunning = () => {
          let running = false
          try {
            if (sessions?.binding?.(sessionId)?.session?.getSnapshot?.()?.running === true) running = true
          } catch { /* ignore */ }
          try {
            if (sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.running === true) running = true
          } catch { /* ignore */ }
          return running
        }
        setIsRunning(readRunning())
        if (sessions && typeof sessions.binding === 'function') {
          try {
            const sessionHandle = sessions.binding(sessionId)?.session
            if (sessionHandle && typeof sessionHandle.subscribe === 'function') {
              unsubs.push(sessionHandle.subscribe(() => { setIsRunning(readRunning()) }))
            }
          } catch { /* ignore */ }
        }
        if (sessions?.list && typeof sessions.list.subscribe === 'function') {
          try {
            unsubs.push(sessions.list.subscribe(() => { setIsRunning(readRunning()) }))
          } catch { /* ignore */ }
        }
        return () => {
          for (const off of unsubs) {
            try { off() } catch { /* ignore */ }
          }
        }
      }, [sessionId])

      const currentModel = dirSnap?.current ?? null
      const rawGroups = Array.isArray(dirSnap?.groups) ? dirSnap.groups : []

      useEffect(() => {
        if (currentModel && typeof currentModel.provider === 'string' && typeof currentModel.model === 'string'
          && currentModel.provider !== '' && currentModel.model !== '' && !isHubProvider(currentModel.provider)) {
          lastNativeGlobal.current = { provider: currentModel.provider, model: currentModel.model }
          const key = `${sessionId}:${currentModel.provider}:${currentModel.model}`
          if (sessionId !== '' && lastReportedNativeRef.current !== key) {
            lastReportedNativeRef.current = key
            postJson('/agent-hub/binding', {
              sessionId,
              owner: 'dsh',
              lastNative: lastNativeGlobal.current,
            }).catch(() => {})
          }
        }
      }, [sessionId, currentModel?.provider, currentModel?.model])

      useEffect(() => {
        if (popover === null) return undefined
        const onDown = event => {
          if (menuRef.current !== null && !menuRef.current.contains(event.target)
            && groupRef.current !== null && !groupRef.current.contains(event.target)) {
            setPopover(null)
          }
        }
        const onKey = event => { if (event.key === 'Escape') setPopover(null) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [popover])

      const agents = Array.isArray(data?.agents) && data.agents.length > 0
        ? data.agents
        : [
            { id: 'dsh', kind: 'native', label: 'DSH', available: true },
            { id: 'agy', kind: 'agy', label: 'AGY', available: true },
          ]

      const hostBinding = data?.binding ?? null
      const activeProvider = typeof currentModel?.provider === 'string' ? currentModel.provider : ''
      const activeOwner = activeProvider !== ''
        ? ownerOfProvider(activeProvider)
        : (hostBinding?.owner ?? 'dsh')
      const activeAgyTransport = activeProvider === 'antigravity'
        ? 'direct'
        : activeProvider === 'antigravity-acp'
          ? 'acp'
          : (hostBinding?.transport ?? data?.prefs?.agyTransport ?? 'acp')

      const activeAgent = agents.find(a => a.id === activeOwner) ?? agents[0]

      // AGY popover extras: resumable conversation list + the agent's slash
      // commands (both fetched lazily only while the AGY popover is open).
      const agyPopoverOpen = popover?.kind === 'active' && activeAgent?.kind === 'agy'
      const activeCmdBackend = activeAgent?.kind === 'agy' ? 'antigravity-acp' : (activeAgent?.kind === 'acp' ? activeAgent.id : '')
      useEffect(() => {
        if (popover?.kind !== 'active' || sessionId === '' || activeCmdBackend === '') return undefined
        const wantAgySessions = activeAgent?.kind === 'agy'
        let cancelled = false
        const fetchExtras = async () => {
          try {
            const qs = `?sessionId=${encodeURIComponent(sessionId)}`
            const [sessionsInfo, commandsInfo] = await Promise.all([
              wantAgySessions
                ? getJson(`/agent-hub/agy-sessions${qs}`)
                : Promise.resolve(null),
              getJson(`/agent-hub/commands${qs}&backend=${encodeURIComponent(activeCmdBackend)}`).catch(() => ({ commands: [] })),
            ])
            if (cancelled) return
            if (sessionsInfo !== null) setAgySessions(sessionsInfo)
            setAgyCommands(Array.isArray(commandsInfo?.commands) ? commandsInfo.commands : [])
          } catch {
            if (!cancelled) setAgySessions({ error: '会话列表加载失败' })
          }
        }
        fetchExtras()
        return () => { cancelled = true }
      }, [agyPopoverOpen, sessionId, activeCmdBackend])

      const applyHostResult = result => {
        if (result?.prefs !== undefined || result?.binding !== undefined) {
          setData(prev => ({
            ...(prev ?? {}),
            ...(result?.prefs !== undefined ? { prefs: result.prefs } : {}),
            ...(result?.binding !== undefined ? { binding: result.binding } : {}),
          }))
        }
      }

      const selectOnSession = async (targetSid, targetAgent, opts = {}) => {
        const transport = opts.transport
          ?? (targetAgent.kind === 'agy' ? (targetAgent.defaultTransport ?? data?.prefs?.agyTransport ?? 'acp') : undefined)
        const targetGroups = opts.groups ?? rawGroups
        const pick = opts.modelOverride !== undefined
          ? {
              provider: opts.providerOverride ?? resolveTransportSpec(targetAgent, transport, data?.prefs)?.provider,
              model: opts.modelOverride,
              backendId: resolveTransportSpec(targetAgent, transport, data?.prefs)?.id,
            }
          : pickModelForAgent(targetAgent, transport, data, targetGroups, hostBinding)

        if (!pick || !pick.provider || !pick.model) {
          if (targetAgent.kind === 'native') {
            throw new Error('未找到可用的 DSH 原生模型，请先在设置中配置模型或检查提供商状态。')
          }
          const spec = resolveTransportSpec(targetAgent, transport, data?.prefs)
          throw new Error(spec?.error || `${targetAgent.label} 暂无可用模型，请检查 CLI 是否已安装并登录。`)
        }

        const nativeBackup = (currentModel && !isHubProvider(currentModel.provider) && currentModel.model)
          ? { provider: currentModel.provider, model: currentModel.model }
          : (lastNativeGlobal.current ?? undefined)

        let selectedViaDir = false
        const dirs = hostServices.modelDirectories
        if (dirs && typeof dirs.directoryFor === 'function' && targetSid !== '') {
          try {
            const directory = patchDirectory(dirs.directoryFor(targetSid))
            const res = await directory.select({ provider: pick.provider, model: pick.model })
            if (res && res.ok === false) {
              throw new Error(res.error?.message ?? '切换模型失败')
            }
            selectedViaDir = true
          } catch (e) {
            if (selectedViaDir === false && e instanceof Error && /writer-held|in use/i.test(e.message)) {
              throw e
            }
          }
        }

        const result = await postJson('/agent-hub/select', {
          sessionId: targetSid,
          owner: targetAgent.id,
          ...(transport !== undefined ? { transport } : {}),
          provider: pick.provider,
          model: pick.model,
          ...(nativeBackup !== undefined ? { lastNative: nativeBackup } : {}),
          skipSelectModel: selectedViaDir,
        })
        applyHostResult(result)
      }

      const handlePillClick = async agent => {
        setError('')
        setNotice('')
        if (agent.id === activeOwner) {
          if (popover?.kind === 'active') {
            setPopover(null)
          } else {
            setPopover({ kind: 'active' })
            load(sessionId)
          }
          return
        }
        if (agent.available === false) {
          setPopover({ kind: 'offline', targetAgent: agent })
          load(sessionId)
          return
        }
        if (isRunning) {
          setPopover({ kind: 'running', targetAgent: agent })
          return
        }
        setBusy(true)
        try {
          await selectOnSession(sessionId, agent)
          setPopover(null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
          setPopover({ kind: 'active' })
        } finally {
          setBusy(false)
        }
      }

      const handleForceInterruptAndSwitch = async (targetAgent, transport) => {
        setBusy(true)
        setError('')
        try {
          const sessions = hostServices.sessions
          const sessionHandle = sessionId !== '' ? sessions?.binding?.(sessionId)?.session : undefined
          if (sessionHandle && typeof sessionHandle.cancel === 'function') {
            try { await sessionHandle.cancel() } catch { /* ignore */ }
          }
          if (sessionId !== '') {
            await postJson('/agent-hub/cancel', { sessionId }).catch(() => {})
          }
          for (let i = 0; i < 10; i++) {
            const stillRunning = sessionHandle?.getSnapshot?.()?.running === true
              || sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.running === true
            if (!stillRunning) break
            await new Promise(resolve => setTimeout(resolve, 100))
          }
          try {
            await selectOnSession(sessionId, targetAgent, transport !== undefined ? { transport } : {})
          } catch (firstErr) {
            if (firstErr instanceof Error && /writer-held|in use/i.test(firstErr.message)) {
              await new Promise(resolve => setTimeout(resolve, 250))
              await selectOnSession(sessionId, targetAgent, transport !== undefined ? { transport } : {})
            } else {
              throw firstErr
            }
          }
          setPopover(null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const handleSetMode = async (backendId, modeId) => {
        setBusy(true)
        setError('')
        try {
          const result = await postJson('/agent-hub/prefs', {
            backend: backendId,
            mode: modeId,
            ...(sessionId !== '' ? { sessionId } : {}),
          })
          applyHostResult(result)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const handleSwitchAgyTransport = async nextTransport => {
        setError('')
        setNotice('')
        if (nextTransport === activeAgyTransport) return
        const agyAgent = agents.find(a => a.id === 'agy')
        if (isRunning) {
          setPopover({ kind: 'running', targetAgent: agyAgent, transport: nextTransport })
          return
        }
        setBusy(true)
        try {
          await selectOnSession(sessionId, agyAgent, { transport: nextTransport })
          setNotice(`当前窗口已切换为 AGY ${nextTransport === 'acp' ? 'ACP' : '直连'}`)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const handleResetContext = async () => {
        if (sessionId === '') return
        setBusy(true)
        setError('')
        try {
          const res = await postJson('/agent-hub/reset', { sessionId })
          applyHostResult(res)
          setNotice(res.cleared ? '已重置外部上下文，下轮将开启新外部会话。' : '当前会话尚未建立外部上下文。')
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const renderPopover = () => {
        const rect = groupRef.current?.getBoundingClientRect()
        const style = {
          position: 'fixed',
          left: `${Math.max(8, rect?.left ?? 0)}px`,
          bottom: `${(window.innerHeight ?? 0) - (rect?.top ?? 0) + 8}px`,
          zIndex: 90,
        }

        if (popover?.kind === 'running') {
          const target = popover.targetAgent
          const targetDesc = popover.transport !== undefined
            ? `AGY (${popover.transport === 'acp' ? 'ACP' : '直连'})`
            : (target?.label ?? '')
          return h('div', { ref: menuRef, className: 'ahub-menu', style, role: 'dialog' },
            h('div', { className: 'ahub-menu-head' },
              h('span', { className: 'ahub-menu-title' }, `${activeAgent?.label ?? activeOwner} 正在运行`),
              h('span', { className: 'ahub-status-tag ahub-status-running' }, '运行中'),
            ),
            h('div', { className: 'ahub-desc' },
              `当前窗口正由 ${activeAgent?.label ?? activeOwner} 执行中。此时切换到 ${targetDesc} 将强行中断当前运行，是否强行切换？`),
            error !== '' ? h('div', { className: 'ahub-menu-error' }, error) : null,
            h('div', { className: 'ahub-actions' },
              h('button', {
                type: 'button',
                className: 'ahub-btn',
                disabled: busy,
                onClick: () => setPopover(null),
              }, '取消'),
              h('button', {
                type: 'button',
                className: 'ahub-btn ahub-btn-danger',
                disabled: busy,
                onClick: () => handleForceInterruptAndSwitch(target, popover.transport),
              }, busy ? '中断切换中…' : '强行中断并切换'),
            ),
          )
        }

        if (popover?.kind === 'offline') {
          const target = popover.targetAgent
          return h('div', { ref: menuRef, className: 'ahub-menu', style, role: 'dialog' },
            h('div', { className: 'ahub-menu-head' },
              h('span', { className: 'ahub-menu-title' }, `${target.label} 当前不可用`),
              h('span', { className: 'ahub-status-tag' }, '不可用'),
            ),
            h('div', { className: 'ahub-desc' },
              target.error || `${target.label} 探测失败，请检查本机 CLI 与登录状态。`),
            error !== '' ? h('div', { className: 'ahub-menu-error' }, error) : null,
            h('div', { className: 'ahub-actions' },
              h('button', {
                type: 'button',
                className: 'ahub-btn',
                disabled: busy,
                onClick: () => setPopover(null),
              }, '关闭'),
              h('button', {
                type: 'button',
                className: 'ahub-btn ahub-btn-primary',
                disabled: busy,
                onClick: () => load(sessionId),
              }, '重试检测'),
            ),
          )
        }

        /* active popover */
        if (activeAgent?.kind === 'native') {
          return h('div', { ref: menuRef, className: 'ahub-menu', style, role: 'dialog' },
            h('div', { className: 'ahub-menu-head' },
              h('span', { className: 'ahub-menu-title' }, 'DSH 原生'),
              h('span', { className: 'ahub-status-tag' + (isRunning ? ' ahub-status-running' : '') }, isRunning ? '运行中' : '空闲'),
            ),
            h('div', { className: 'ahub-desc' },
              '当前窗口由 DSH 原生模型与工具（Skill / 插件 / 记忆）执行。右侧模型选择器仅显示 DSH 原生模型。'),
            error !== '' ? h('div', { className: 'ahub-menu-error' }, error) : null,
            h('div', { className: 'ahub-menu-foot' },
              '空闲时点击大胶囊任意小胶囊可直接切换接管者；运行中切换会提示确认是否中断。'),
          )
        }

        const spec = resolveTransportSpec(
          activeAgent,
          activeAgent?.kind === 'agy' ? activeAgyTransport : undefined,
          data?.prefs,
        )
        const models = spec?.models ?? []
        const modes = spec?.modes ?? []
        const backendPrefs = (spec && data?.prefs?.byBackend?.[spec.id]) ?? { model: '', mode: '' }
        const effectiveModel = (currentModel?.provider === spec?.provider && currentModel?.model)
          ? currentModel.model
          : backendPrefs.model

        return h('div', { ref: menuRef, className: 'ahub-menu', style, role: 'dialog' },
          h('div', { className: 'ahub-menu-head' },
            h('span', { className: 'ahub-menu-title' },
              activeAgent?.kind === 'agy'
                ? `AGY (${activeAgyTransport === 'acp' ? 'ACP' : '直连'})`
                : (activeAgent?.label ?? activeOwner)),
            h('span', { className: 'ahub-status-tag' + (isRunning ? ' ahub-status-running' : '') },
              spec?.available === false ? '离线' : (isRunning ? '运行中' : '已接管')),
          ),
          error !== '' ? h('div', { className: 'ahub-menu-error' }, error) : null,
          notice !== '' ? h('div', { className: 'ahub-menu-notice' }, notice) : null,
          spec?.available === false
            ? h('div', {
                className: 'ahub-menu-empty',
                style: { cursor: 'pointer' },
                onClick: () => load(sessionId),
              }, `${spec.error || '该后端当前离线'}（点击重试）`)
            : h('div', { className: 'ahub-models' },
                (models.length > 0 ? models : [{ id: 'default', label: activeAgent?.label ?? 'default' }])
                  .map(model => {
                    const checked = effectiveModel === model.id
                    return h('button', {
                      key: model.id,
                      type: 'button',
                      className: 'ahub-model' + (checked ? ' ahub-model-on' : ''),
                      disabled: busy,
                      title: model.id,
                      onClick: async () => {
                        setBusy(true)
                        setError('')
                        try {
                          await selectOnSession(sessionId, activeAgent, {
                            transport: activeAgent?.kind === 'agy' ? activeAgyTransport : undefined,
                            providerOverride: spec?.provider,
                            modelOverride: model.id,
                          })
                          setPopover(null)
                        } catch (e) {
                          setError(e instanceof Error ? e.message : String(e))
                        } finally {
                          setBusy(false)
                        }
                      },
                    },
                      h('span', { className: 'ahub-model-label' }, model.label || model.id),
                      h('span', { className: 'ahub-model-id' }, model.id),
                      checked ? h('span', { className: 'ahub-model-check' }, '✓') : null)
                  }),
              ),
          modes.length > 0 && spec
            ? h('div', { className: 'ahub-modes' },
                h('span', { className: 'ahub-modes-label' }, '模式'),
                modes.map(mode => h('button', {
                  key: mode.id,
                  type: 'button',
                  className: 'ahub-mode' + (backendPrefs.mode === mode.id ? ' ahub-mode-on' : ''),
                  disabled: busy,
                  title: mode.description || mode.label || mode.id,
                  onClick: () => handleSetMode(spec.id, mode.id),
                }, mode.label || mode.id)),
              )
            : null,
          activeAgent?.kind === 'agy'
            ? h('div', { className: 'ahub-modes' },
                h('span', { className: 'ahub-modes-label' }, '协议'),
                [
                  { id: 'acp', label: 'ACP (推荐)' },
                  { id: 'direct', label: '直连 CLI' },
                ].map(opt => {
                  const isOn = activeAgyTransport === opt.id
                  return h('button', {
                    key: opt.id,
                    type: 'button',
                    className: 'ahub-mode' + (isOn ? ' ahub-mode-on' : ''),
                    disabled: busy,
                    title: isRunning
                      ? '正在运行中；点击将确认是否中断并切换协议'
                      : '切换当前窗口的 AGY 连接方式',
                    onClick: () => handleSwitchAgyTransport(opt.id),
                  }, opt.label)
                }),
              )
            : null,
          activeAgent?.kind === 'agy' && agySessions !== null && !agySessions.error
            ? h('div', { className: 'ahub-sessions' },
                h('div', { className: 'ahub-sessions-head' },
                  h('span', { className: 'ahub-modes-label' }, `agy 会话（${Array.isArray(agySessions?.sessions) ? agySessions.sessions.length : 0}）`),
                  h('button', {
                    type: 'button',
                    className: 'ahub-link-btn',
                    disabled: busy || sessionId === '',
                    title: '恢复最近更新的 agy 会话（等价 agy -c）',
                    onClick: async () => {
                      const first = (agySessions?.sessions ?? []).find(s => (s?.id ?? '') !== '')
                      if (first === undefined) return
                      setBusy(true); setError('')
                      try {
                        await postJson('/agent-hub/resume', {
                          sessionId,
                          backend: activeAgyTransport === 'direct' ? 'direct' : 'antigravity-acp',
                          convId: first.id,
                        })
                        setNotice(`已绑定 agy 会话 ${first.id.slice(0, 8)}…，下一轮恢复其上下文`)
                      } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
                    },
                  }, '⟳ 恢复最近 (agy -c)'),
                ),
                h('div', { className: 'ahub-session-list' },
                  (agySessions?.sessions ?? []).slice(0, 8).map(row => {
                    const currentId = activeAgyTransport === 'direct'
                      ? agySessions?.current?.direct
                      : agySessions?.current?.acp
                    const isCurrent = typeof currentId === 'string' && currentId === row.id
                    return h('button', {
                      key: row.id,
                      type: 'button',
                      className: 'ahub-session' + (isCurrent ? ' ahub-session-on' : ''),
                      disabled: busy,
                      title: `${row.id}${row.cwd !== '' ? `\n${row.cwd}` : ''}`,
                      onClick: async () => {
                        setBusy(true); setError('')
                        try {
                          await postJson('/agent-hub/resume', {
                            sessionId,
                            backend: activeAgyTransport === 'direct' ? 'direct' : 'antigravity-acp',
                            convId: row.id,
                          })
                          setNotice(`已绑定 agy 会话 ${row.id.slice(0, 8)}…，下一轮恢复其上下文`)
                        } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
                      },
                    },
                      h('span', { className: 'ahub-session-title' },
                        (row.title !== '' ? row.title : '(untitled)'),
                        isCurrent ? h('span', { className: 'ahub-model-check' }, ' ✓当前') : null),
                      h('span', { className: 'ahub-session-meta' },
                        row.cwdMatch ? h('span', { className: 'ahub-session-badge' }, '本工作区') : null,
                        h('span', null, String(row.updatedAt ?? '').replace('T', ' ').slice(0, 16))))
                  }),
                ),
              )
            : activeAgent?.kind === 'agy' && agySessions?.error
              ? h('div', { className: 'ahub-menu-empty' }, String(agySessions.error))
              : null,
          activeAgent?.kind !== 'native' && agyCommands.length > 0
            ? h('div', { className: 'ahub-cmds' },
                h('span', { className: 'ahub-modes-label' }, `${activeAgent?.label ?? 'Agent'} 斜杠命令（已绑定为原生命令，点击复制）`),
                h('div', { className: 'ahub-cmd-list' },
                  agyCommands.slice(0, 24).map(cmd => h('button', {
                    key: cmd.name,
                    type: 'button',
                    className: 'ahub-cmd',
                    disabled: busy,
                    title: cmd.description !== '' ? cmd.description : cmd.name,
                    onClick: () => {
                      try { navigator.clipboard?.writeText(cmd.name) } catch { /* clipboard unavailable */ }
                      setNotice(`已复制 ${cmd.name}`)
                    },
                  }, cmd.name)),
                ),
              )
            : null,
          h('div', { className: 'ahub-menu-foot ahub-foot-row' },
            h('span', null, '右侧模型列表已限定为当前接管者'),
            h('button', {
              type: 'button',
              className: 'ahub-link-btn',
              disabled: busy || sessionId === '',
              onClick: handleResetContext,
            }, '重置上下文'),
          ),
        )
      }

      return h(React.Fragment, null,
        h('div', {
          ref: groupRef,
          className: activeOwner !== 'dsh' ? 'ahub-group ahub-group-takeover' : 'ahub-group',
          role: 'group',
          'aria-label': '当前窗口接管者',
        },
          agents.map(agent => {
            const isActive = agent.id === activeOwner
            const isOffline = agent.available === false
            const classes = [
              'ahub-seg',
              isActive ? 'ahub-seg-active' : '',
              !isActive && isRunning ? 'ahub-seg-busy' : '',
              isOffline ? 'ahub-seg-offline' : '',
            ].filter(Boolean).join(' ')
            const title = isActive
              ? `当前由 ${agent.label} 接管${isRunning ? '（运行中）' : ''}（点击查看详情 / 模型 / 模式）`
              : isOffline
                ? `${agent.label} 当前不可用（点击重试）`
                : (isRunning
                    ? `${activeAgent?.label ?? activeOwner} 正在运行，点击可选择强行中断并切换到 ${agent.label}`
                    : `切换当前窗口由 ${agent.label} 接管`)
            return h('button', {
              key: agent.id,
              type: 'button',
              className: classes,
              disabled: busy,
              title,
              'aria-pressed': isActive ? 'true' : 'false',
              onClick: () => handlePillClick(agent),
            },
              isActive
                ? h('span', { className: 'ahub-dot' + (isRunning ? ' ahub-dot-running' : ''), 'aria-hidden': 'true' })
                : null,
              h('span', { className: 'ahub-seg-label' }, agent.label),
              isOffline ? h('span', { className: 'ahub-seg-warn', 'aria-hidden': 'true' }, '!') : null,
              isActive ? h('span', { className: 'ahub-seg-caret', 'aria-hidden': 'true' }, '▾') : null,
            )
          }),
        ),
        popover !== null ? portalOrInline(renderPopover()) : null,
      )
    }

    /* react-dom createPortal；缺失时退化为内联渲染（可能被 composer 裁剪）。 */
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      createPortal = ReactDOM.createPortal?.bind(ReactDOM) ?? null
    } catch { /* react-dom unavailable in this client runtime */ }
    function portalOrInline(node) {
      if (createPortal !== null) return createPortal(node, document.body)
      return node
    }

    /* ------------------------------------------------------------------ */
    /* antigravity 工具卡的实时进度视图（保留原能力，路由换到 /agent-hub）      */
    /* ------------------------------------------------------------------ */

    function useProgress(active) {
      const [turns, setTurns] = useState([])
      useEffect(() => {
        if (!active) return
        let stopped = false
        let timer = null
        const poll = async () => {
          try {
            const data = await getJson('/agent-hub/progress')
            if (!stopped) setTurns(data.turns ?? [])
          } catch { /* 宿主路由暂不可达：静默，下一轮再试 */ }
          if (!stopped) timer = setTimeout(poll, POLL_MS)
        }
        poll()
        return () => { stopped = true; if (timer !== null) clearTimeout(timer) }
      }, [active])
      return turns
    }

    function stepText(step) {
      const who = step.tool ?? step.type
      const extra = []
      if (step.state !== '') extra.push(step.state)
      if (step.duration_seconds !== undefined) extra.push(step.duration_seconds.toFixed(1) + 's')
      if (step.chars > 0) extra.push(step.chars + 'ch')
      return who + (extra.length > 0 ? ' · ' + extra.join(' · ') : '')
    }

    function AntigravityToolView(props) {
      const turns = useProgress(true)
      let prompt = ''
      let callId = ''
      try {
        callId = String(props?.block?.callId ?? props?.call?.id ?? props?.callId ?? '')
        const args = props?.block?.arguments ?? props?.call?.arguments ?? props?.arguments ?? props?.node?.arguments
        if (typeof args === 'string') prompt = String(JSON.parse(args).prompt ?? '')
        else if (args !== null && typeof args === 'object') prompt = String(args.prompt ?? '')
      } catch { /* 保持空 */ }
      const matched = (callId !== '' ? turns.find(turn => turn.callId === callId) : undefined)
        ?? (prompt !== ''
          ? turns.find(turn => turn.prompt !== '' && prompt.startsWith(turn.prompt.slice(0, 60)))
          : undefined)
      const turn = matched ?? turns.find(t => !t.done) ?? turns[turns.length - 1]
      if (turn === undefined) {
        return h('div', { className: 'agy-toolview agy-toolview-idle' },
          h('span', { className: 'agy-toolview-title' }, prompt !== '' ? prompt.slice(0, 120) : 'Antigravity'))
      }
      return h('div', { className: 'agy-toolview' },
        h('div', { className: 'agy-toolview-head' },
          h('span', { className: 'agy-toolview-badge' }, 'AGY'),
          h('span', { className: 'agy-toolview-title' }, turn.prompt || prompt.slice(0, 120)),
          turn.done
            ? h('span', { className: 'agy-toolview-status' }, turn.status)
            : h('span', { className: 'agy-toolview-status agy-live-running' }, 'running…')),
        (turn.steps ?? []).slice(-10).map(step => h('div', {
          key: step.index,
          className: 'agy-live-step' + (step.state === 'ERROR' || step.error !== undefined ? ' agy-live-step-error' : ''),
        }, stepText(step))),
        turn.usage !== undefined
          ? h('div', { className: 'agy-toolview-usage' },
              turn.usage.total_tokens + ' tokens (' + turn.usage.input_tokens + ' in / ' + turn.usage.output_tokens + ' out)')
          : null)
    }

    /* 全部走 DSH 注册主题 token（--dsw-alias-*），明暗自动跟随。 */
    const CSS = [
      /* ---- 大胶囊 + 独立小胶囊 ---- */
      '.ahub-group { display: inline-flex; align-items: center; gap: 2px; height: 26px; padding: 2px;',
      '  border: 1.5px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128,128,128,0.4))); border-radius: 13px;',
      '  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12)); }',
      '.ahub-group:hover { border-color: var(--dsw-alias-border-l4, var(--dsw-alias-border-l3)); }',
      /* 被外部 Agent 接管时，大胶囊边框染上主题色，一眼可辨当前窗口被谁接管 */
      '.ahub-group-takeover, .ahub-group-takeover:hover {',
      '  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, var(--dsw-alias-border-l3, rgba(128,128,128,0.4))); }',
      '.ahub-seg { display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 8px;',
      '  border: none; border-radius: 10px; background: transparent;',
      '  color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1;',
      '  cursor: pointer; user-select: none; white-space: nowrap; font-family: inherit; }',
      '.ahub-seg:hover:not(:disabled) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-seg-active { background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base));',
      '  color: var(--dsw-alias-label-primary); font-weight: 600;',
      '  box-shadow: 0 1px 2px rgba(0,0,0,0.12); }',
      '.ahub-seg-active:hover:not(:disabled) { background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); }',
      '.ahub-seg-busy { opacity: 0.65; }',
      '.ahub-seg-offline .ahub-seg-label { opacity: 0.65; }',
      '.ahub-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-brand-primary); }',
      '.ahub-dot-running { animation: ahubPulse 1.1s ease-in-out infinite; }',
      '@keyframes ahubPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.8); } }',
      '.ahub-seg-offline .ahub-dot { background: var(--dsw-alias-state-error-primary); }',
      '.ahub-seg-warn { color: var(--dsw-alias-state-error-primary); font-weight: 700; font-size: 10px; }',
      '.ahub-seg-caret { font-size: 9px; opacity: 0.7; }',
      /* ---- 弹层（popover 用 bg-overlay） ---- */
      '.ahub-menu { width: 324px; max-height: 56vh; overflow: auto; padding: 8px;',
      '  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary);',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;',
      '  box-shadow: 0 8px 24px rgba(0,0,0,0.22); font-size: 12px; }',
      '.ahub-menu-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 4px 6px; }',
      '.ahub-menu-title { font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-primary); }',
      '.ahub-status-tag { font-size: 10px; padding: 1px 7px; border-radius: 9px;',
      '  border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); }',
      '.ahub-status-running { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.ahub-desc { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.5; padding: 2px 4px 6px; }',
      '.ahub-menu-error { color: var(--dsw-alias-state-error-primary); padding: 4px; font-size: 11px; }',
      '.ahub-menu-notice { color: var(--dsw-alias-brand-primary); padding: 4px; font-size: 11px; }',
      '.ahub-menu-empty { color: var(--dsw-alias-label-tertiary); padding: 8px 4px; font-size: 11px; }',
      '.ahub-menu-foot { color: var(--dsw-alias-label-tertiary); font-size: 10px; padding: 6px 4px 0;',
      '  border-top: 1px solid var(--dsw-alias-border-l1); margin-top: 6px; }',
      '.ahub-foot-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
      '.ahub-link-btn { border: none; background: transparent; color: var(--dsw-alias-brand-primary);',
      '  font-size: 10px; cursor: pointer; padding: 2px 4px; font-family: inherit; }',
      '.ahub-link-btn:hover:not(:disabled) { text-decoration: underline; }',
      '.ahub-actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; padding: 6px 4px 2px; }',
      '.ahub-btn { padding: 4px 10px; border-radius: 7px; font-size: 11px; cursor: pointer; font-family: inherit;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-primary); }',
      '.ahub-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; font-weight: 500; }',
      '.ahub-btn-danger { background: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); color: #fff; font-weight: 500; }',
      '.ahub-btn:disabled { opacity: 0.55; cursor: default; }',
      /* ---- 模型列表 ---- */
      '.ahub-models { display: flex; flex-direction: column; gap: 1px; max-height: 220px; overflow: auto; }',
      '.ahub-model { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border: none; border-radius: 6px;',
      '  background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px; text-align: left;',
      '  cursor: pointer; font-family: inherit; }',
      '.ahub-model:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-model-on { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-model-label { flex: none; font-weight: 500; }',
      '.ahub-model-id { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;',
      '  color: var(--dsw-alias-label-tertiary); font-size: 10px;',
      '  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); }',
      '.ahub-model-check { flex: none; color: var(--dsw-alias-brand-primary); font-size: 11px; }',
      /* ---- 模式 & 协议 chips ---- */
      '.ahub-modes { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding: 6px 4px 2px; }',
      '.ahub-modes-label { color: var(--dsw-alias-label-tertiary); font-size: 10px; padding-right: 2px; }',
      '.ahub-mode { padding: 2px 8px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1);',
      '  background: transparent; color: var(--dsw-alias-label-secondary); font-size: 10px; cursor: pointer; font-family: inherit; }',
      '.ahub-mode:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.ahub-mode-on { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      /* ---- AGY 会话恢复 + 斜杠命令 ---- */
      '.ahub-sessions { padding: 6px 4px 2px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.ahub-sessions-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
      '.ahub-session-list { display: flex; flex-direction: column; gap: 1px; max-height: 180px; overflow: auto; margin-top: 3px; }',
      '.ahub-session { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 4px 8px;',
      '  border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary);',
      '  font-size: 11px; text-align: left; cursor: pointer; font-family: inherit; }',
      '.ahub-session:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-session-on { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-session-title { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }',
      '.ahub-session-meta { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-session-badge { padding: 0 5px; border-radius: 8px; font-size: 9px; color: var(--dsw-alias-brand-primary);',
      '  border: 1px solid var(--dsw-alias-brand-primary); }',
      '.ahub-cmds { padding: 4px 4px 2px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.ahub-cmd-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }',
      '.ahub-cmd { padding: 1px 7px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: transparent;',
      '  color: var(--dsw-alias-label-secondary); font-size: 10px; cursor: pointer; font-family: inherit; }',
      '.ahub-cmd:hover { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      /* ---- 工具卡进度 ---- */
      '.agy-live-running { color: var(--dsw-alias-brand-primary); }',
      '.agy-live-step { font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-secondary);',
      '  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); padding-left: 12px; }',
      '.agy-live-step-error { color: var(--dsw-alias-state-error-primary); }',
      '.agy-toolview { display: flex; flex-direction: column; gap: 3px; padding: 4px 0; }',
      '.agy-toolview-head { display: flex; align-items: center; gap: 6px; }',
      '.agy-toolview-badge { font-size: 10px; font-weight: 600; letter-spacing: 0.4px; padding: 1px 5px; border-radius: 4px;',
      '  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.15)); color: var(--dsw-alias-label-secondary); flex: none; }',
      '.agy-toolview-title { flex: 1; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-primary);',
      '  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
      '.agy-toolview-status { font-size: 11px; color: var(--dsw-alias-label-tertiary); flex: none; font-variant-numeric: tabular-nums; }',
      '.agy-toolview-usage { font-size: 11px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }',
    ].join('\n')

    return {
      inject: ['slots'],
      apply(ctx) {
        hostServices.sessions = typeof ctx.get === 'function' ? (ctx.get('sessions') ?? null) : null
        hostServices.uiWorkspace = typeof ctx.get === 'function' ? (ctx.get('uiWorkspace') ?? null) : null

        if (typeof ctx.inject === 'function') {
          ctx.inject(['sessions'], scope => {
            hostServices.sessions = scope.sessions ?? null
            scope.effect(() => () => { hostServices.sessions = null }, 'dsh-agent-hub: sessions ref')
          })
          ctx.inject(['uiWorkspace'], scope => {
            hostServices.uiWorkspace = scope.uiWorkspace ?? null
            scope.effect(() => () => { hostServices.uiWorkspace = null }, 'dsh-agent-hub: uiWorkspace ref')
          })
          ctx.inject(['modelDirectories'], scope => {
            const dirs = scope.modelDirectories
            hostServices.modelDirectories = dirs ?? null
            let originalDirectoryFor = null
            if (dirs && typeof dirs.directoryFor === 'function') {
              originalDirectoryFor = dirs.directoryFor
              dirs.directoryFor = function (...args) {
                return patchDirectory(originalDirectoryFor.apply(this, args))
              }
            }
            scope.effect(() => () => {
              if (dirs && originalDirectoryFor !== null) {
                dirs.directoryFor = originalDirectoryFor
              }
              for (const store of patchedStores) {
                const saved = store[ORIG_PROP]
                if (saved !== undefined) {
                  if (saved.hadOwn) store.getSnapshot = saved.origProp
                  else delete store.getSnapshot
                  delete store[ORIG_PROP]
                }
                delete store[RAW_SNAP]
              }
              patchedStores.clear()
              hostServices.modelDirectories = null
            }, 'dsh-agent-hub: model directory filter')
          })
        }

        ctx.effect(() => {
          const element = document.createElement('style')
          element.setAttribute('data-plugin', 'dsh-acp-agy-agents-hub')
          element.textContent = CSS
          document.head.appendChild(element)
          return () => { element.remove() }
        }, 'dsh-agent-hub: stylesheet')
        ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
          name: 'tool.call.toolview',
          key: 'antigravity',
        }, AntigravityToolView))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'agent-hub',
          order: 5,
          label: 'Agent',
        }, AgentHubPicker))
      },
    }
  },
})
