;window.__ModuleLoader__.load({
  id: 'dsh-acp-agy-agents-hub',
  factory(require) {
    /* dsh-agent-hub 客户端半：
       1. composer 左侧的 Agent 选择器（conversation.input.left 槽位）——
          AionUi 式后端切换：Antigravity 直连 / Antigravity ACP / 配置的
          acpAgents 后端（列表来自宿主 /agent-hub/agents，不前端硬编码），
          模型与模式一键切换（经宿主 /agent-hub/select 走
          sessionController.selectModel）。
       2. antigravity 工具卡的实时进度视图（轮询宿主 /agent-hub/progress）。
       3. 主模型切换复用 DSH 原生模型选择器（provider: antigravity /
          antigravity-acp / acp-<id> 各组），快捷直达 /agy 斜杠命令。
       样式全部使用 DSH 注册的主题 token（--dsw-alias-bg-overlay 等），
       明暗主题自动跟随，不写死颜色。 */
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement

    const POLL_MS = 700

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

    /* ------------------------------------------------------------------ */
    /* Agent 选择器（composer 左侧）                                        */
    /* ------------------------------------------------------------------ */

    /* 后端短标签：tab 用 直连/ACP/id，pill 显示 直连/ACP/label。 */
    const tabTag = backend => backend.kind === 'direct' ? '直连' : (backend.id === 'antigravity-acp' ? 'ACP' : backend.id)
    const pillTagOf = backend => backend.kind === 'direct' ? '直连' : (backend.id === 'antigravity-acp' ? 'ACP' : (backend.label || backend.id))
    const normalizeBackend = id => {
      if (id === 'antigravity') return 'direct'
      if (id === 'acp') return 'antigravity-acp'
      return typeof id === 'string' && id !== '' ? id : 'direct'
    }

    function AgentHubPicker(props) {
      const [open, setOpen] = useState(false)
      const [tab, setTab] = useState(null)          // 后端 id（null = 跟随 prefs.backend）
      const [data, setData] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const buttonRef = useRef(null)
      const menuRef = useRef(null)
      const sessionId = typeof props?.sessionId === 'string'
        ? props.sessionId
        : (typeof props?.session?.id === 'string' ? props.session.id : '')

      const load = async () => {
        try {
          const next = await getJson('/agent-hub/agents')
          setData(next)
          setError('')
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }

      useEffect(() => {
        load()
      }, [])

      useEffect(() => {
        if (open && data === null) load()
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onDown = event => {
          if (menuRef.current !== null && !menuRef.current.contains(event.target)
            && buttonRef.current !== null && !buttonRef.current.contains(event.target)) {
            setOpen(false)
          }
        }
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('keydown', onKey)
        }
      }, [open])

      const prefs = data?.prefs ?? { backend: 'direct', model: '', mode: '', byBackend: {} }
      const prefsBackend = normalizeBackend(prefs.backend)
      const backends = Array.isArray(data?.backends) ? data.backends : []
      /* tab 顺序：首个 direct，其余按响应顺序。 */
      const orderedBackends = [...backends].sort((a, b) => (a.kind === 'direct' ? 0 : 1) - (b.kind === 'direct' ? 0 : 1))
      const activeTab = orderedBackends.some(b => b.id === tab) ? tab
        : (orderedBackends.some(b => b.id === prefsBackend) ? prefsBackend : (orderedBackends[0]?.id ?? 'direct'))
      const current = orderedBackends.find(b => b.id === activeTab) ?? orderedBackends[0]
      const activeBackend = orderedBackends.find(b => b.id === prefsBackend)
        ?? { id: prefsBackend, kind: prefsBackend === 'direct' ? 'direct' : 'acp', label: prefsBackend }
      const pillBadge = (activeBackend.id === 'direct' || activeBackend.id === 'antigravity-acp') ? 'AGY' : 'ACP'
      const pillTag = pillTagOf(activeBackend)
      const currentPrefs = (current && prefs.byBackend?.[current.id])
        ?? (prefsBackend === current?.id ? prefs : { model: '', mode: '' })

      const applyResult = result => {
        if (result?.prefs !== undefined) setData(value => ({ ...(value ?? {}), prefs: result.prefs, backends: (value ?? {}).backends ?? [] }))
      }

      const select = async (backend, model) => {
        setBusy(true)
        setError('')
        try {
          applyResult(await postJson('/agent-hub/select', {
            ...(sessionId !== '' ? { sessionId } : {}),
            backend,
            model,
          }))
          setOpen(false)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const setMode = async mode => {
        setBusy(true)
        try {
          applyResult(await postJson('/agent-hub/prefs', {
            backend: current?.id ?? prefsBackend,
            mode,
            ...(sessionId !== '' ? { sessionId } : {}),
          }))
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }

      const switchTab = async id => {
        setTab(id)
        if (prefsBackend !== id) {
          try { applyResult(await postJson('/agent-hub/prefs', { backend: id })) } catch { /* 视图切换不受影响 */ }
        }
        // 切 tab 顺带刷新目录：后端可能刚恢复（探测失败只缓存到下次调用）。
        load()
      }

      /* 下拉挂在 document.body（composer 内含 fixed 层，直接绝对定位会被裁剪）。 */
      const renderMenu = () => {
        const rect = buttonRef.current?.getBoundingClientRect()
        const style = {
          position: 'fixed',
          left: `${rect?.left ?? 0}px`,
          bottom: `${(window.innerHeight ?? 0) - (rect?.top ?? 0) + 8}px`,
          zIndex: 90,
        }
        return h('div', { ref: menuRef, className: 'ahub-menu', style, role: 'menu' },
          h('div', { className: 'ahub-menu-head' },
            h('span', { className: 'ahub-menu-title' }, 'Agent'),
            h('div', { className: 'ahub-tabs', role: 'tablist' },
              orderedBackends.map(b => h('button', {
                key: b.id,
                type: 'button',
                role: 'tab',
                className: 'ahub-tab' + (activeTab === b.id ? ' ahub-tab-on' : ''),
                onClick: () => switchTab(b.id),
              }, tabTag(b))),
            ),
          ),
          error !== '' ? h('div', { className: 'ahub-menu-error' }, error) : null,
          data === null && error === '' ? h('div', { className: 'ahub-menu-empty' }, '加载中…') : null,
          current === undefined && data !== null
            ? h('div', { className: 'ahub-menu-empty' }, '暂无可用 Agent 后端（请检查 agy CLI 或 acpAgents 配置）')
            : null,
          current !== undefined && current.available === false
            ? h('div', {
                className: 'ahub-menu-empty',
                style: { cursor: 'pointer' },
                onClick: () => { load() },
              }, `${current.error || '该后端不可用'}（点击重试）`)
            : null,
          current !== undefined && current.available !== false
            ? h('div', { className: 'ahub-models' },
                /* 无模型目录的后端（如 copilot）也显示单条 default 行。 */
                ((current.models ?? []).length > 0 ? current.models : [{ id: 'default', label: current.label }])
                  .map(model => h('button', {
                  key: model.id,
                  type: 'button',
                  className: 'ahub-model' + (prefsBackend === current.id && currentPrefs.model === model.id ? ' ahub-model-on' : ''),
                  disabled: busy,
                  title: model.id,
                  onClick: () => select(current.id, model.id),
                },
                  h('span', { className: 'ahub-model-label' }, model.label || model.id),
                  h('span', { className: 'ahub-model-id' }, model.id),
                  prefsBackend === current.id && currentPrefs.model === model.id
                    ? h('span', { className: 'ahub-model-check' }, '✓')
                    : null,
                )),
              )
            : null,
          current !== undefined && (current.modes ?? []).length > 0
            ? h('div', { className: 'ahub-modes' },
                h('span', { className: 'ahub-modes-label' }, '模式'),
                (current.modes ?? []).map(mode => h('button', {
                  key: mode.id,
                  type: 'button',
                  className: 'ahub-mode' + (currentPrefs.mode === mode.id ? ' ahub-mode-on' : ''),
                  disabled: busy,
                  title: mode.description || mode.label || mode.id,
                  onClick: () => setMode(mode.id),
                }, mode.label || mode.id)),
              )
            : null,
          h('div', { className: 'ahub-menu-foot' }, '点模型 = 切换当前会话；点模式 = 存为默认'),
        )
      }

      return h(React.Fragment, null,
        h('button', {
          ref: buttonRef,
          type: 'button',
          className: 'ahub-pill' + (open ? ' ahub-pill-open' : ''),
          title: 'Agent 后端与模型（直连 / ACP / acpAgents）',
          'aria-haspopup': 'menu',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => { setOpen(value => !value); if (!open) load() },
        },
          h('span', { className: 'ahub-pill-badge' }, pillBadge),
          h('span', { className: 'ahub-pill-tag' }, pillTag),
        ),
        open ? portalOrInline(renderMenu()) : null,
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

    /* 全部走 DSH 注册主题 token（--dsw-alias-bg-overlay / -border-l1 / -label-* /
       -brand-primary / -interactive-bg-hover / -state-error-primary），明暗自动。 */
    const CSS = [
      /* ---- agent 选择器：胶囊 ---- */
      '.ahub-pill { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px;',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 13px;',
      '  background: transparent; color: var(--dsw-alias-label-secondary);',
      '  font-size: 12px; line-height: 1; cursor: pointer; user-select: none; white-space: nowrap;',
      '  font-family: inherit; }',
      '.ahub-pill:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.ahub-pill-open { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary);',
      '  border-color: var(--dsw-alias-brand-primary); }',
      '.ahub-pill-badge { font-weight: 700; letter-spacing: 0.5px; font-size: 10px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-pill-tag { color: inherit; }',
      /* ---- agent 选择器：下拉（popover 用 bg-overlay） ---- */
      '.ahub-menu { width: 320px; max-height: 56vh; overflow: auto; padding: 6px;',
      '  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary);',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;',
      '  box-shadow: 0 8px 24px rgba(0,0,0,0.22); font-size: 12px; }',
      '.ahub-menu-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 6px 8px; }',
      '.ahub-menu-title { font-weight: 600; font-size: 12px; color: var(--dsw-alias-label-primary); }',
      '.ahub-tabs { display: inline-flex; flex-wrap: wrap; gap: 2px; padding: 2px; border-radius: 8px;',
      '  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.15)); }',
      '.ahub-tab { padding: 3px 10px; border: none; border-radius: 6px; background: transparent;',
      '  color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; cursor: pointer; font-family: inherit; }',
      '.ahub-tab:hover { color: var(--dsw-alias-label-primary); }',
      '.ahub-tab-on { background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary);',
      '  font-weight: 600; }',
      '.ahub-menu-error { color: var(--dsw-alias-state-error-primary); padding: 4px 6px; font-size: 11px; }',
      '.ahub-menu-empty { color: var(--dsw-alias-label-tertiary); padding: 10px 6px; }',
      '.ahub-menu-foot { color: var(--dsw-alias-label-tertiary); font-size: 10px; padding: 8px 6px 2px;',
      '  border-top: 1px solid var(--dsw-alias-border-l1); margin-top: 6px; }',
      /* ---- 模型列表 ---- */
      '.ahub-models { display: flex; flex-direction: column; gap: 1px; }',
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
      /* ---- 模式 chips ---- */
      '.ahub-modes { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding: 8px 6px 4px; }',
      '.ahub-modes-label { color: var(--dsw-alias-label-tertiary); font-size: 10px; padding-right: 2px; }',
      '.ahub-mode { padding: 2px 9px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l1);',
      '  background: transparent; color: var(--dsw-alias-label-secondary); font-size: 10px; cursor: pointer; font-family: inherit; }',
      '.ahub-mode:hover { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.ahub-mode-on { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      /* ---- 工具卡进度（token 同步修正） ---- */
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
