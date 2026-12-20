;window.__ModuleLoader__.load({
  id: 'dsh-acp-agy-agents-hub',
  factory(require) {
    /* dsh-agent-hub 客户端半：
       1. composer 左侧的「当前窗口接管器」大胶囊（conversation.input.left 槽位）：
          一个大胶囊内并排显示各独立小胶囊（DSH 原生 / AGY / 配置的 acpAgents），
          亮谁就代表当前窗口被谁接管，真实同步当前会话的 provider/binding；
          空闲时点击小胶囊即可无缝切换接管者，运行中点击会阻止直接切换并弹出
          确认（取消 / 强行中断并切换）；窄容器（卡片 ≤560px，手机 / 窄分栏，
          与宿主 composer 同一 @container 断点）下大胶囊折叠为单按钮，点按
          先弹出接管者列表再选择，避免分段被挤压。
       2. 模型隔离（2A）：拦截 ctx.modelDirectories.directoryFor 的 store.getSnapshot，
          按当前会话的接管者过滤模型选择器分组——DSH 只显示原生模型，AGY 只显示
          当前协议（ACP/直连）的 AGY 模型，Copilot 等 ACP 只显示其自身模型。
          模型选择统一且仅在右侧原生选择器进行，左侧胶囊面板不提供模型列表。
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
    // 右侧模型选择器对各接管引擎的最近选择（provider → model）：切换接管者时
    // 原样还原，而不是套用保存的默认或第一个模型——模型选择统一归右侧选择器。
    const lastHubSelections = new Map()

    function backendOfProvider(providerId) {
      if (providerId === 'antigravity') return 'direct'
      if (providerId === 'antigravity-acp') return 'antigravity-acp'
      if (typeof providerId === 'string' && providerId.startsWith('acp-') && providerId.length > 4) return providerId.slice(4)
      return ''
    }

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
      // 优先还原右侧选择器在该引擎上的最近选择（模型统一在右边选），
      // 其次才是宿主持久化的上次选择，最后才落到第一个模型。
      const remembered = lastHubSelections.get(spec.provider) ?? ''
      const savedModel = data?.prefs?.byBackend?.[spec.id]?.model ?? ''
      const models = Array.isArray(spec.models) ? spec.models : []
      for (const candidate of [remembered, savedModel]) {
        if (candidate !== '' && (models.length === 0 || models.some(m => m.id === candidate))) {
          return { provider: spec.provider, model: candidate, backendId: spec.id }
        }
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

    /* 胶囊分段的品牌 logo（内联 SVG，渲染 18px）：DSH 鲸 / AGY 星拱 / Copilot 护目镜
       / OpenAI 结花（Codex）/ Claude 星芒——均为官方 path（AGY 取自
       antigravity.google 的 favicon.svg，其余来自 simple-icons），
       Copilot/Codex 用 currentColor 继承 .ahub-seg 的主题前景色——近黑官方标
       （#24292F/#1F2328）在深色主题下不可见；鲸鱼蓝/AGY 渐变/Claude 橙在两
       种主题下都可读，保持品牌色。
       与 index.js 的 SEGMENT_MARKS 保持同步（路由侧发官方固定色，供独立引用）。
       未知 ACP agent 退化为首字母圆徽。文字标签保留在 title / aria-label 里。 */
    const SEGMENT_LOGOS = {
      dsh: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#4D6BFE" d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"/></svg>',
            agy: '<svg viewBox="21 20 94 94" fill="none" xmlns="http://www.w3.org/2000/svg"><g transform="translate(12 10)"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="#3186FF"/><mask id="ahubAgyIdm" style="mask-type:alpha" maskUnits="userSpaceOnUse" x="13" y="18" width="85" height="78"><path d="M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z" fill="black"/></mask><g mask="url(#ahubAgyIdm)"><g filter="url(#ahubAgyIdf0)"><ellipse cx="22.7873" cy="26.8098" rx="22.7873" ry="26.8098" transform="matrix(-0.112784 0.99362 -0.99362 -0.112781 66.2473 -15.5344)" fill="#FFE432"/></g><g filter="url(#ahubAgyIdf1)"><ellipse cx="96.491" cy="35.1231" rx="29.5007" ry="30.1492" transform="rotate(76.9243 96.491 35.1231)" fill="#FC413D"/></g><g filter="url(#ahubAgyIdf2)"><ellipse cx="9.02988" cy="41.6647" rx="30.832" ry="39.9417" transform="rotate(74.1257 9.02988 41.6647)" fill="#00B95C"/></g><g filter="url(#ahubAgyIdf3)"><ellipse cx="11.2212" cy="42.8915" rx="30.22" ry="33.2695" transform="rotate(45.6065 11.2212 42.8915)" fill="#00B95C"/></g><g filter="url(#ahubAgyIdf4)"><ellipse cx="75.7546" cy="104.822" rx="29.0177" ry="27.943" transform="rotate(76.9243 75.7546 104.822)" fill="#3186FF"/></g><g filter="url(#ahubAgyIdf5)"><ellipse cx="33.5661" cy="35.4043" rx="33.5661" ry="35.4043" transform="matrix(-0.409539 0.912293 -0.912294 -0.409537 101.25 -15.1674)" fill="#FBBC04"/></g><g filter="url(#ahubAgyIdf6)"><path d="M2.56802 149.695C-15.8116 142.48 15.5987 83.1163 23.4093 63.2203C31.22 43.3244 52.4514 33.0447 70.831 40.26C89.2107 47.4753 110.996 87.2162 103.185 107.112C95.3742 127.008 20.9477 156.91 2.56802 149.695Z" fill="#3186FF"/></g><g filter="url(#ahubAgyIdf7)"><path d="M113.934 75.8079C109.013 81.5509 96.1724 78.6224 85.253 69.2667C74.3335 59.911 69.4704 47.6711 74.391 41.928C79.3116 36.185 92.1525 39.1136 103.072 48.4692C113.991 57.8249 118.855 70.0648 113.934 75.8079Z" fill="#749BFF"/></g><g filter="url(#ahubAgyIdf8)"><ellipse cx="92.611" cy="23.7962" rx="44.2411" ry="27.5016" transform="rotate(34.0763 92.611 23.7962)" fill="#FC413D"/></g><g filter="url(#ahubAgyIdf9)"><ellipse cx="23.4949" cy="29.5887" rx="23.7071" ry="13.7869" transform="rotate(112.516 23.4949 29.5887)" fill="#FFEE48"/></g></g></g><defs><filter id="ahubAgyIdf0" x="2.49348" y="-26.5423" width="69.0899" height="61.2525" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="3.89034"/></filter><filter id="ahubAgyIdf1" x="28.7524" y="-32.0333" width="135.477" height="134.313" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="18.8078"/></filter><filter id="ahubAgyIdf2" x="-62.2884" y="-21.9253" width="142.637" height="127.18" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="15.9884"/></filter><filter id="ahubAgyIdf3" x="-52.5697" y="-20.8346" width="127.582" height="127.452" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="15.9884"/></filter><filter id="ahubAgyIdf4" x="17.3619" y="45.4646" width="116.786" height="118.715" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="15.1937"/></filter><filter id="ahubAgyIdf5" x="-7.44765" y="-60.4737" width="125.303" height="122.858" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="13.7698"/></filter><filter id="ahubAgyIdf6" x="-27.7086" y="13.3597" width="157.119" height="162.029" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="12.297"/></filter><filter id="ahubAgyIdf7" x="50.4638" y="16.981" width="87.3973" height="83.7738" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="11.0036"/></filter><filter id="ahubAgyIdf8" x="34.2604" y="-28.457" width="116.701" height="104.506" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="9.29385"/></filter><filter id="ahubAgyIdf9" x="-15.1522" y="-15.9493" width="77.2941" height="91.076" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="11.5027"/></filter></defs></svg>',
      copilot: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z"/></svg>',
      codex: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
      claude: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path fill="#D97757" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>',
    }

    /* 内联 SVG 的渐变 id 必须逐实例唯一：分段组 / 折叠按钮 / 列表行会同时
       渲染多个 AGY 轨道 SVG，同名 id 时引用解析到文档里第一个定义——若它
       恰好位于 display:none 子树（窄屏折叠隐藏的分段组），渐变不可渲染，
       图标就只剩渐变外那颗实心小圆点。 */
    let logoSeq = 0
    function renderSegmentLogo(agent) {
      const svg = SEGMENT_LOGOS[agent?.id]
      if (svg !== undefined) {
        const html = agent?.id === 'agy'
          ? (() => { const seq = ++logoSeq; return svg.replace(/ahubAgyId/g, 'ahubAgyId' + seq) })()
          : svg
        return h('span', { className: 'ahub-seg-logo', 'aria-hidden': 'true', dangerouslySetInnerHTML: { __html: html } })
      }
      const letter = String(agent?.label ?? agent?.id ?? '?').trim().slice(0, 1).toUpperCase() || '?'
      return h('span', { className: 'ahub-seg-letter', 'aria-hidden': 'true' }, letter)
    }

    /* 五枚已知后端全部有内置品牌矢量，直接内联渲染（零网络请求）；
       /agent-hub/icon 路由仍提供同一套 SVG 供直接引用。 */
    function SegmentLogo(props) {
      return renderSegmentLogo(props?.agent)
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
      const [externalOnlyAgySessions, setExternalOnlyAgySessions] = useState(true)
      const [agyCommands, setAgyCommands] = useState([])
      const [history, setHistory] = useState(null) // { convId, title, cwd, loading, error, turns }
      const groupRef = useRef(null)
      const menuRef = useRef(null)
      const lastReportedNativeRef = useRef('')
      const historyOpenRef = useRef(false)
      historyOpenRef.current = history !== null

      const sessionId = typeof props?.sessionId === 'string'
        ? props.sessionId
        : (typeof props?.session?.id === 'string' ? props.session.id : '')

      const stalePollTimerRef = useRef(null)
      const stalePollCountRef = useRef(0)
      const load = async (sid = sessionId) => {
        try {
          const qs = sid !== '' ? `?sessionId=${encodeURIComponent(sid)}` : ''
          const next = await getJson(`/agent-hub/agents${qs}`)
          setData(next)
          setError('')
          if (stalePollTimerRef.current !== null) {
            clearTimeout(stalePollTimerRef.current)
            stalePollTimerRef.current = null
          }
          // 目录还在后台刷新时自动轮询补全（约 3 秒一次，上限 20 次）。
          if (next?.stale === true && sid === sessionId && stalePollCountRef.current < 20) {
            stalePollCountRef.current += 1
            stalePollTimerRef.current = setTimeout(() => {
              stalePollTimerRef.current = null
              load(sid)
            }, 3000)
          } else if (next?.stale !== true) {
            stalePollCountRef.current = 0
          }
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
        if (stalePollTimerRef.current !== null) {
          clearTimeout(stalePollTimerRef.current)
          stalePollTimerRef.current = null
        }
        stalePollCountRef.current = 0
        load(sessionId)
        return () => {
          if (stalePollTimerRef.current !== null) {
            clearTimeout(stalePollTimerRef.current)
            stalePollTimerRef.current = null
          }
        }
      }, [sessionId])

      // 隐藏式交互：中键点击胶囊 → 绕过所有缓存强制重探各后端目录。
      const forceRefreshCatalogs = async () => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const qs = sessionId !== '' ? `?sessionId=${encodeURIComponent(sessionId)}&refresh=1` : '?refresh=1'
          const next = await getJson(`/agent-hub/agents${qs}`)
          setData(next)
          if (stalePollTimerRef.current !== null) {
            clearTimeout(stalePollTimerRef.current)
            stalePollTimerRef.current = null
          }
          stalePollCountRef.current = 0
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }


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
          && currentModel.provider !== '' && currentModel.model !== '') {
          const key = `${sessionId}:${currentModel.provider}:${currentModel.model}`
          if (isHubProvider(currentModel.provider)) {
            // 右侧选择器在接管引擎上选了模型：记住并上报宿主持久化，
            // 切换走再切回时原样还原这一个（模型统一在右边选）。
            lastHubSelections.set(currentModel.provider, currentModel.model)
            if (sessionId !== '' && lastReportedNativeRef.current !== key) {
              lastReportedNativeRef.current = key
              postJson('/agent-hub/prefs', {
                backend: backendOfProvider(currentModel.provider),
                model: currentModel.model,
              }).catch(() => {})
            }
          } else {
            lastNativeGlobal.current = { provider: currentModel.provider, model: currentModel.model }
            if (sessionId !== '' && lastReportedNativeRef.current !== key) {
              lastReportedNativeRef.current = key
              postJson('/agent-hub/binding', {
                sessionId,
                owner: 'dsh',
                lastNative: lastNativeGlobal.current,
              }).catch(() => {})
            }
          }
        }
      }, [sessionId, currentModel?.provider, currentModel?.model])

      useEffect(() => {
        if (popover === null) return undefined
        const onDown = event => {
          if (historyOpenRef.current) return
          if (menuRef.current !== null && !menuRef.current.contains(event.target)
            && groupRef.current !== null && !groupRef.current.contains(event.target)) {
            setPopover(null)
          }
        }
        const onKey = event => { if (event.key === 'Escape' && !historyOpenRef.current) setPopover(null) }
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
      const loadAgySessions = async (sid = sessionId, force = false) => {
        if (sid === '') return null
        try {
          const info = await getJson(`/agent-hub/agy-sessions?sessionId=${encodeURIComponent(sid)}&all=1${force ? '&refresh=1' : ''}`)
          setAgySessions(info)
          return info
        } catch {
          setAgySessions({ error: '会话列表加载失败' })
          return null
        }
      }
      // 查看历史：拉取该 agy 会话的重放记录并弹窗展示（恢复成功后也会自动打开）。
      const openHistory = async row => {
        if (row == null || typeof row.id !== 'string' || row.id === '') return
        setHistory({ convId: row.id, title: typeof row.title === 'string' ? row.title : '', cwd: typeof row.cwd === 'string' ? row.cwd : '', loading: true, error: '', turns: [] })
        try {
          const qs = '?convId=' + encodeURIComponent(row.id) + (row.cwd ? '&cwd=' + encodeURIComponent(row.cwd) : '')
          const response = await fetch('/agent-hub/history' + qs, { cache: 'no-store' })
          const info = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(info?.error ?? ('HTTP ' + String(response.status)))
          setHistory(prev => (prev === null || prev.convId !== row.id) ? prev : {
            ...prev,
            loading: false,
            error: typeof info?.error === 'string' ? info.error : '',
            turns: Array.isArray(info?.turns) ? info.turns : [],
          })
        } catch (e) {
          setHistory(prev => (prev === null || prev.convId !== row.id) ? prev : {
            ...prev,
            loading: false,
            error: e instanceof Error ? e.message : String(e),
          })
        }
      }
      useEffect(() => {
        if (popover?.kind !== 'active' || sessionId === '' || activeCmdBackend === '') return undefined
        const wantAgySessions = activeAgent?.kind === 'agy'
        let cancelled = false
        const fetchExtras = async () => {
          try {
            const qs = `?sessionId=${encodeURIComponent(sessionId)}`
            const [sessionsInfo, commandsInfo] = await Promise.all([
              wantAgySessions
                ? getJson(`/agent-hub/agy-sessions${qs}&all=1`)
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
      useEffect(() => {
        if (history === null) return undefined
        const onKey = event => { if (event.key === 'Escape') setHistory(null) }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [history === null])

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
          // 运行中强行切换同理：协议切换沿用当前 AGY 模型，不另选模型。
          const carryModel = transport !== undefined && currentModel
            && (currentModel.provider === 'antigravity' || currentModel.provider === 'antigravity-acp')
            ? currentModel.model : undefined
          const switchOpts = {
            ...(transport !== undefined ? { transport } : {}),
            ...(carryModel ? { modelOverride: carryModel } : {}),
          }
          try {
            await selectOnSession(sessionId, targetAgent, switchOpts)
          } catch (firstErr) {
            if (firstErr instanceof Error && /writer-held|in use/i.test(firstErr.message)) {
              await new Promise(resolve => setTimeout(resolve, 250))
              await selectOnSession(sessionId, targetAgent, switchOpts)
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
          // 协议切换不改模型：沿用当前 AGY 模型 id（两协议模型 id 相同）。
          const carryModel = currentModel && (currentModel.provider === 'antigravity' || currentModel.provider === 'antigravity-acp')
            ? currentModel.model : undefined
          await selectOnSession(sessionId, agyAgent, {
            transport: nextTransport,
            ...(carryModel ? { modelOverride: carryModel } : {}),
          })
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
        // 弹层宽度与下方 CSS 一致（agents 216 / slim 272 / 富内容桌面 324、
        // 手机 ≤480px 时 288px），左边缘跟随胶囊但夹在视口内，窄屏不溢出。
        const vw = window.innerWidth ?? 0
        const kind = popover?.kind
        const menuWidth = kind === 'agents'
          ? 216
          : (kind === 'running' || kind === 'offline')
            ? 272
            : (vw > 0 && vw <= 480 ? 288 : 324)
        const style = {
          position: 'fixed',
          left: `${Math.max(8, Math.min(rect?.left ?? 0, vw - menuWidth - 8))}px`,
          bottom: `${(window.innerHeight ?? 0) - (rect?.top ?? 0) + 8}px`,
          zIndex: 90,
        }

        // 窄容器折叠后的接管者列表：点行等价于点对应分段（切换 / 详情 /
        // 运行中确认 / 不可用重试，复用 handlePillClick 的全部分支）。
        if (popover?.kind === 'agents') {
          return h('div', { ref: menuRef, className: 'ahub-menu ahub-menu-agents', style, role: 'menu', 'aria-label': '选择接管者' },
            h('div', { className: 'ahub-menu-head' },
              h('span', { className: 'ahub-menu-title' }, '选择接管者'),
            ),
            h('div', { className: 'ahub-agents' },
              agents.map(agent => {
                const isActive = agent.id === activeOwner
                const isOffline = agent.available === false
                return h('button', {
                  key: agent.id,
                  type: 'button',
                  role: 'menuitem',
                  disabled: busy,
                  className: 'ahub-agent-row' + (isActive ? ' ahub-agent-row-on' : ''),
                  title: isActive
                    ? `${agent.label} 正在接管（点击查看模式；模型在右侧选择器切换）`
                    : (isOffline ? `${agent.label} 当前不可用（点击重试）` : `切换当前窗口由 ${agent.label} 接管`),
                  onClick: () => handlePillClick(agent),
                },
                  h(SegmentLogo, { agent }),
                  h('span', { className: 'ahub-agent-label' }, agent.label),
                  isActive
                    ? h('span', { className: 'ahub-status-tag' + (isRunning ? ' ahub-status-running' : '') }, isRunning ? '运行中' : '当前')
                    : (isOffline ? h('span', { className: 'ahub-status-tag' }, '不可用') : null),
                )
              }),
            ),
            h('div', { className: 'ahub-menu-foot' }, '空闲时选择即切换接管者；运行中会先确认再切换。'),
          )
        }

        if (popover?.kind === 'running') {
          const target = popover.targetAgent
          const targetDesc = popover.transport !== undefined
            ? `AGY (${popover.transport === 'acp' ? 'ACP' : '直连'})`
            : (target?.label ?? '')
          return h('div', { ref: menuRef, className: 'ahub-menu ahub-menu-slim', style, role: 'dialog' },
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
          return h('div', { ref: menuRef, className: 'ahub-menu ahub-menu-slim', style, role: 'dialog' },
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
          return h('div', { ref: menuRef, className: 'ahub-menu ahub-menu-slim', style, role: 'dialog' },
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
        const modes = spec?.modes ?? []
        const backendPrefs = (spec && data?.prefs?.byBackend?.[spec.id]) ?? { mode: '' }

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
            : null,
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
                        loadAgySessions(sessionId, true)
                        openHistory(first)
                      } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
                    },
                  }, '⟳ 恢复最近 (agy -c)'),
                ),
                h('div', { className: 'ahub-session-filter' },
                  h('label', { className: 'ahub-session-filter-label' },
                    h('input', {
                      type: 'checkbox',
                      checked: externalOnlyAgySessions,
                      onChange: e => setExternalOnlyAgySessions(Boolean(e?.target?.checked)),
                    }),
                    ` 只看外部会话（滤掉 DSH 自己派发/接管的 ${agySessions?.ownedCount ?? 0} 条）`,
                  ),
                  h('button', {
                    type: 'button',
                    className: 'ahub-session-refresh',
                    disabled: busy,
                    title: '强制刷新会话列表（绕过缓存）',
                    onClick: () => { loadAgySessions(sessionId, true) },
                  }, '⟳'),
                ),
                h('div', { className: 'ahub-session-list' },
                  (agySessions?.sessions ?? [])
                    .filter(row => !externalOnlyAgySessions || !row.owned)
                    .slice(0, 8).map(row => {
                    const currentId = activeAgyTransport === 'direct'
                      ? agySessions?.current?.direct
                      : agySessions?.current?.acp
                    const isCurrent = typeof currentId === 'string' && currentId === row.id
                    return h('div', {
                      key: row.id,
                      className: 'ahub-session' + (isCurrent ? ' ahub-session-on' : ''),
                    },
                      h('button', {
                        type: 'button',
                        className: 'ahub-session-main',
                        disabled: busy,
                        title: `${row.id}${row.cwd !== '' ? `\n${row.cwd}` : ''}${row.owned ? `\nDSH ${row.origin === 'tool' ? '工具' : row.origin === 'acp' || row.origin === 'resume' ? '会话' : '绑定'}产生的会话` : '\n外部会话（终端直接使用 agy）'}\n点击绑定此会话（下一轮恢复其上下文）`,
                        onClick: async () => {
                          setBusy(true); setError('')
                          try {
                            await postJson('/agent-hub/resume', {
                              sessionId,
                              backend: activeAgyTransport === 'direct' ? 'direct' : 'antigravity-acp',
                              convId: row.id,
                            })
                            setNotice(`已绑定 agy 会话 ${row.id.slice(0, 8)}…，下一轮恢复其上下文`)
                            loadAgySessions(sessionId, true)
                            openHistory(row)
                          } catch (e) { setError(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
                        },
                      },
                        h('span', { className: 'ahub-session-title' },
                          (row.title !== '' ? row.title : '(untitled)'),
                          isCurrent ? h('span', { className: 'ahub-session-check' }, ' ✓ 已绑定') : null),
                        h('span', { className: 'ahub-session-meta' },
                          row.owned ? h('span', { className: 'ahub-session-badge ahub-session-badge-dsh' },
                            `DSH·${row.origin === 'tool' ? '工具' : row.origin === 'acp' ? 'ACP' : row.origin === 'resume' ? '恢复' : '绑定'}`) : null,
                          row.cwdMatch ? h('span', { className: 'ahub-session-badge' }, '本工作区') : null,
                          h('span', null, String(row.updatedAt ?? '').replace('T', ' ').slice(0, 16)))),
                      h('button', {
                        type: 'button',
                        className: 'ahub-session-hist',
                        disabled: busy,
                        title: '查看历史对话（不绑定，仅回放）',
                        onClick: () => { openHistory(row) },
                      }, '史'))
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
                      try { navigator.clipboard?.writeText(cmd.name)?.catch(() => {}) } catch { /* clipboard unavailable */ }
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

      const renderHistoryTurn = (turn, index) => {
        if (turn?.role === 'thought') {
          return h('details', { key: index, className: 'ahub-hist ahub-hist-thought' },
            h('summary', null, '💭 思考过程'),
            h('div', { className: 'ahub-hist-text' }, turn.text ?? ''))
        }
        if (turn?.role === 'tool') {
          return h('div', { key: index, className: 'ahub-hist ahub-hist-tool' },
            h('span', { className: 'ahub-hist-tool-name' }, '🛠 ' + (turn.name || turn.title || 'tool')),
            turn.status !== '' ? h('span', { className: 'ahub-hist-tool-status' }, turn.status) : null,
            turn.title !== '' && turn.title !== turn.name
              ? h('span', { className: 'ahub-hist-tool-title' }, turn.title)
              : null)
        }
        return h('div', { key: index, className: 'ahub-hist ' + (turn?.role === 'user' ? 'ahub-hist-user' : 'ahub-hist-agent') },
          h('div', { className: 'ahub-hist-role' }, turn?.role === 'user' ? '用户' : 'AGY'),
          h('div', { className: 'ahub-hist-text' }, turn?.text ?? ''))
      }

      const renderHistoryModal = () => h('div', {
        className: 'ahub-modal-backdrop',
        onMouseDown: event => { if (event.target === event.currentTarget) setHistory(null) },
      },
        h('div', { className: 'ahub-modal', role: 'dialog', 'aria-label': 'agy 会话历史' },
          h('div', { className: 'ahub-modal-head' },
            h('span', { className: 'ahub-modal-title' }, history?.title != null && history.title !== '' ? history.title : '(untitled)'),
            h('span', { className: 'ahub-modal-sub' }, String(history?.convId ?? '').slice(0, 8) + '…'),
            h('button', { type: 'button', className: 'ahub-modal-close', onClick: () => setHistory(null) }, '✕ 关闭')),
          h('div', { className: 'ahub-modal-body' },
            history?.loading === true
              ? h('div', { className: 'ahub-hist-empty' }, '正在加载历史对话…')
              : history?.error
                ? h('div', { className: 'ahub-hist-empty ahub-hist-error' }, history.error)
                : (history?.turns ?? []).length === 0
                  ? h('div', { className: 'ahub-hist-empty' }, '（该会话没有可回放的历史记录）')
                  : (history?.turns ?? []).map(renderHistoryTurn))))

      /* 窄容器折叠：两个变体常驻 DOM（分段组 + 单按钮），由 CSS @container
         （composer 卡片 ≤560px，与宿主同一断点）决定显示哪个，避免 JS 监听
         宽度带来的闪烁。折叠按钮只显示当前接管者 logo，点按弹出接管者列表。 */
      const compactTitle = `当前由 ${activeAgent?.label ?? activeOwner} 接管${isRunning ? '（运行中）' : ''}（点击选择接管者）`

      return h(React.Fragment, null,
        h('div', {
          ref: groupRef,
          className: activeOwner !== 'dsh' ? 'ahub-group ahub-group-takeover' : 'ahub-group',
          role: 'group',
          'aria-label': '当前窗口接管者',
          title: '当前窗口接管者（点击切换 / 中键强制刷新目录）',
          onMouseDown: e => { if (e?.button === 1) e.preventDefault() },
          onAuxClick: e => {
            if (e?.button !== 1) return
            e.preventDefault()
            forceRefreshCatalogs()
          },
        },
          h('span', { className: 'ahub-segs' },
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
                ? `当前由 ${agent.label} 接管${isRunning ? '（运行中）' : ''}（点击查看详情 / 模式；模型在右侧选择器切换）`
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
                'aria-label': agent.label,
                onClick: () => handlePillClick(agent),
              },
                isActive
                  ? h('span', { className: 'ahub-dot' + (isRunning ? ' ahub-dot-running' : ''), 'aria-hidden': 'true' })
                  : null,
                h(SegmentLogo, { agent }),
                isOffline ? h('span', { className: 'ahub-seg-warn', 'aria-hidden': 'true' }, '!') : null,
              )
            }),
          ),
          h('button', {
            type: 'button',
            className: 'ahub-seg ahub-seg-compact',
            disabled: busy,
            title: compactTitle,
            'aria-haspopup': 'menu',
            'aria-expanded': popover?.kind === 'agents' ? 'true' : 'false',
            'aria-label': compactTitle,
            onClick: () => setPopover(popover?.kind === 'agents' ? null : { kind: 'agents' }),
          },
            isRunning ? h('span', { className: 'ahub-dot ahub-dot-running', 'aria-hidden': 'true' }) : null,
            h(SegmentLogo, { key: activeAgent?.id ?? 'compact', agent: activeAgent }),
            activeAgent?.available === false ? h('span', { className: 'ahub-seg-warn', 'aria-hidden': 'true' }, '!') : null,
            h('svg', { className: 'ahub-caret', viewBox: '0 0 8 8', 'aria-hidden': 'true' },
              h('path', { d: 'M1.2 2.6 4 5.4 6.8 2.6', fill: 'none', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round', strokeLinejoin: 'round' })),
          ),
        ),
        popover !== null ? portalOrInline(renderPopover()) : null,
        history !== null ? portalOrInline(renderHistoryModal()) : null,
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
    /* 设置中心：Agent Hub 一级分区                                          */
    /* 注册 settings.section（导航账本）+ settings.section.icon（分区图标）。 */
    /* 设置中心只在可调用 settings/describe 的 peer（owner）开放，远程只读     */
    /* 分享者看不到入口，与宿主设置外壳的访问控制一致。                       */
    /* ------------------------------------------------------------------ */

    function AgentHubSettingsIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 18
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('circle', { cx: 12, cy: 12, r: 3.1 }),
        h('circle', { cx: 4.6, cy: 5.4, r: 1.7 }),
        h('circle', { cx: 19.4, cy: 5.4, r: 1.7 }),
        h('circle', { cx: 4.6, cy: 18.6, r: 1.7 }),
        h('circle', { cx: 19.4, cy: 18.6, r: 1.7 }),
        h('path', { d: 'M6.1 6.5L9.9 10M17.9 6.5L14.1 10M6.1 17.5L9.9 14M17.9 17.5L14.1 14' }),
      )
    }

    function AgentHubSettingsSection() {
      const [backends, setBackends] = useState(null)
      const [prefsData, setPrefsData] = useState(null)
      const [draft, setDraft] = useState(null)
      const [canEdit, setCanEdit] = useState(false)
      const [originalAgentsKey, setOriginalAgentsKey] = useState('[]')
      const [probing, setProbing] = useState(false)
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState('')
      const [error, setError] = useState('')
      const reloadTimerRef = useRef(null)

      const loadAgents = async (force) => {
        try {
          const next = await getJson('/agent-hub/agents' + (force ? '?refresh=1' : ''))
          setBackends(Array.isArray(next?.backends) ? next.backends : null)
          setPrefsData(next?.prefs && typeof next.prefs === 'object' ? next.prefs : null)
          setError('')
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
      const loadSettings = async () => {
        try {
          const next = await getJson('/agent-hub/settings')
          const config = next?.config && typeof next.config === 'object' && !Array.isArray(next.config) ? next.config : {}
          // acpAgents 转成编辑器友好的形状（args 拍平成空格分隔的文本）。
          const agents = (Array.isArray(config.acpAgents) ? config.acpAgents : []).map(entry => ({
            id: String(entry?.id ?? ''),
            label: String(entry?.label ?? ''),
            preset: String(entry?.preset ?? ''),
            command: String(entry?.command ?? ''),
            argsText: Array.isArray(entry?.args) ? entry.args.join(' ') : String(entry?.args ?? ''),
            framing: entry?.framing === 'ndjson' ? 'ndjson' : entry?.framing === 'lsp' ? 'lsp' : '',
            initialize: entry?.initialize === 'best-effort' ? 'best-effort' : entry?.initialize === 'required' ? 'required' : '',
            contextWindow: entry?.contextWindow === undefined || entry?.contextWindow === null ? '' : String(entry.contextWindow),
          }))
          const nextDraft = { ...config, acpAgents: agents, presets: Array.isArray(next?.presets) ? next.presets : [], acpSniff: config?.acpSniff !== false }
          setDraft(nextDraft)
          setOriginalAgentsKey(JSON.stringify(agents))
          setCanEdit(next?.canEdit === true)
          setError('')
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
      useEffect(() => {
        loadAgents(false)
        loadSettings()
        return () => {
          if (reloadTimerRef.current !== null) {
            clearTimeout(reloadTimerRef.current)
            reloadTimerRef.current = null
          }
        }
      }, [])

      const sniff = async () => {
        if (probing) return
        setProbing(true)
        setNotice('')
        try {
          await loadAgents(true)
          setNotice('嗅探完成：各后端目录已刷新')
        } finally {
          setProbing(false)
        }
      }
      const setDefaultBackend = async backendId => {
        try {
          await postJson('/agent-hub/prefs', { backend: backendId })
          setPrefsData(prev => ({ ...(prev ?? {}), backend: backendId }))
          setNotice('默认接管已设为 ' + backendId)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      }
      const setField = (key, value) => setDraft(prev => ({ ...(prev ?? {}), [key]: value }))
      const setAgentField = (index, key, value) => setDraft(prev => ({
        ...(prev ?? {}),
        acpAgents: (Array.isArray(prev?.acpAgents) ? prev.acpAgents : []).map((entry, i) => (i === index ? { ...entry, [key]: value } : entry)),
      }))
      // 选择 preset：自动填显示名 / args / framing / initialize（label 与 args
      // 仅在留空时填，避免覆盖用户输入；切换为“自定义”只清 preset 字段）。
      const setAgentPreset = (index, presetId) => {
        const preset = (Array.isArray(draft?.presets) ? draft.presets : []).find(p => p?.id === presetId)
        setDraft(prev => ({
          ...(prev ?? {}),
          acpAgents: (Array.isArray(prev?.acpAgents) ? prev.acpAgents : []).map((entry, i) => {
            if (i !== index) return entry
            if (preset === undefined) return { ...entry, preset: presetId }
            return {
              ...entry,
              preset: presetId,
              ...(String(entry.label ?? '').trim() === '' && preset.label ? { label: preset.label } : {}),
              ...(String(entry.argsText ?? '').trim() === '' && Array.isArray(preset.args) && preset.args.length > 0 ? { argsText: preset.args.join(' ') } : {}),
              framing: typeof preset.framing === 'string' ? preset.framing : '',
              initialize: typeof preset.initialize === 'string' ? preset.initialize : '',
            }
          }),
        }))
      }
      const addAgent = () => setDraft(prev => ({
        ...(prev ?? {}),
        acpAgents: [...(Array.isArray(prev?.acpAgents) ? prev.acpAgents : []), { id: '', label: '', preset: '', command: '', argsText: '', framing: '', initialize: '', contextWindow: '' }],
      }))
      const removeAgent = index => setDraft(prev => ({
        ...(prev ?? {}),
        acpAgents: (Array.isArray(prev?.acpAgents) ? prev.acpAgents : []).filter((_, i) => i !== index),
      }))
      const save = async () => {
        if (saving || draft === null) return
        setSaving(true)
        setNotice('')
        setError('')
        // 空值字段不提交（行配置未写 = 用插件默认值），避免「只想切个开关
        // 却被其他空输入卡住」；非空但非法的值照常提交，由宿主校验报错。
        const patch = {
          permissions: draft.permissions === 'ask' ? 'ask' : 'skip',
          bindSlashCommands: draft.bindSlashCommands === true,
          probeOnStart: draft.probeOnStart === true,
          acpSniff: draft.acpSniff !== false,
          guidance: typeof draft.guidance === 'string' ? draft.guidance : '',
        }
        const cli = String(draft.cli ?? '').trim()
        if (cli !== '') patch.cli = cli
        const printTimeout = String(draft.printTimeout ?? '').trim()
        if (printTimeout !== '') patch.printTimeout = printTimeout
        for (const key of ['toolTimeoutMs', 'maxOutputChars']) {
          const raw = String(draft[key] ?? '').trim()
          if (raw !== '') patch[key] = Number(raw)
        }
        // acpAgents 仅在相对加载时快照有变化才提交，避免无谓的配置重写。
        const agentsKey = JSON.stringify(Array.isArray(draft.acpAgents) ? draft.acpAgents : [])
        if (agentsKey !== originalAgentsKey) {
          patch.acpAgents = (Array.isArray(draft.acpAgents) ? draft.acpAgents : []).map(entry => {
            const id = String(entry?.id ?? '').trim()
            const command = String(entry?.command ?? '').trim()
            const label = String(entry?.label ?? '').trim()
            const argsText = String(entry?.argsText ?? '').trim()
            const contextWindowRaw = String(entry?.contextWindow ?? '').trim()
            const contextWindow = Number(contextWindowRaw)
            return {
              ...(id !== '' ? { id } : {}),
              ...(label !== '' && label !== id ? { label } : {}),
              ...(String(entry?.preset ?? '') !== '' ? { preset: String(entry.preset) } : {}),
              ...(command !== '' ? { command } : {}),
              ...(argsText !== '' ? { args: argsText.split(/\s+/) } : {}),
              ...(entry?.framing === 'lsp' || entry?.framing === 'ndjson' ? { framing: entry.framing } : {}),
              ...(entry?.initialize === 'required' || entry?.initialize === 'best-effort' ? { initialize: entry.initialize } : {}),
              ...(contextWindowRaw !== '' ? { contextWindow } : {}),
            }
          })
        }
        let saved = false
        let message = ''
        try {
          const response = await fetch('/agent-hub/settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const data = await response.json().catch(() => ({}))
          if (response.ok) saved = true
          else message = String(data?.error ?? 'HTTP ' + String(response.status))
        } catch {
          // 连接被掐断通常是 configEditor 触发插件重载 —— 视为已保存，稍后回读确认。
          saved = true
        }
        setSaving(false)
        if (!saved) {
          setError(message || '保存失败')
          return
        }
        setNotice('已保存，插件重载中…')
        if (reloadTimerRef.current !== null) clearTimeout(reloadTimerRef.current)
        reloadTimerRef.current = setTimeout(() => {
          reloadTimerRef.current = null
          loadAgents(false)
          loadSettings().then(() => setNotice('已保存并生效'))
        }, 3000)
      }

      const backendLabel = backend => {
        if (backend?.id === 'direct') return 'Antigravity 直连（agy -p 每轮一进程）'
        if (backend?.id === 'antigravity-acp') return 'Antigravity（ACP 常驻进程）'
        return String(backend?.label ?? backend?.id ?? '')
      }
      const backendState = backend => {
        if (backend?.available === true) return { cls: 'ok', text: '可用' }
        if (String(backend?.error ?? '').includes('尚未探测')) return { cls: 'unknown', text: '未探测' }
        return { cls: 'bad', text: '不可用' }
      }
      const defaultBackend = String(prefsData?.backend ?? 'antigravity-acp')

      return h('div', { className: 'ahub-set' },
        h('div', { className: 'ahub-set-card' },
          h('div', { className: 'ahub-set-head' },
            h('div', { className: 'ahub-set-title' }, '接管后端'),
            h('button', {
              className: 'ahub-set-btn' + (probing ? ' is-busy' : ''),
              onClick: sniff,
              disabled: probing,
            }, probing ? '嗅探中…' : '⟳ 立即嗅探'),
          ),
          h('div', { className: 'ahub-set-hint' },
            '懒加载模式：仅在你主动嗅探、切换接管者或调用 antigravity_* 工具时才拉起 agy 进程。'),
          backends === null
            ? h('div', { className: 'ahub-set-hint' }, '加载中…')
            : backends.map(backend => {
                const state = backendState(backend)
                const modelCount = Array.isArray(backend?.models) ? backend.models.length : 0
                return h('div', { className: 'ahub-set-row', key: String(backend?.id ?? Math.random()) },
                  h('span', { className: 'ahub-set-dot ' + state.cls }),
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, backendLabel(backend)),
                    h('div', { className: 'ahub-set-sub' },
                      String(backend?.error ?? '') !== '' ? String(backend.error) : '模型 ' + modelCount + ' 个'),
                  ),
                  h('span', { className: 'ahub-set-state ' + state.cls }, state.text),
                )
              }),
        ),
        h('div', { className: 'ahub-set-card' },
          h('div', { className: 'ahub-set-title' }, '默认接管'),
          h('div', { className: 'ahub-set-hint' },
            '外部 Agent 接管的默认后端；DSH 原生接管在 composer 大胶囊里按会话选择，不在此列。'),
          backends === null
            ? null
            : h('div', { className: 'ahub-set-row' },
                h('select', {
                  className: 'ahub-set-input',
                  value: defaultBackend,
                  onChange: e => setDefaultBackend(e.target.value),
                }, backends
                  .filter(backend => backend?.id !== 'native')
                  .map(backend => h('option', { value: String(backend.id), key: String(backend.id) }, backendLabel(backend)))),
              ),
        ),
        draft === null
          ? null
          : h('div', { className: 'ahub-set-card' },
              h('div', { className: 'ahub-set-head' },
                h('div', { className: 'ahub-set-title' }, '额外 ACP 后端（acpAgents）'),
                h('button', { className: 'ahub-set-btn', onClick: addAgent, disabled: !canEdit }, '＋ 添加'),
              ),
              h('div', { className: 'ahub-set-hint' },
                '每个条目一个常驻 ACP 进程 + provider acp-<id>；id 兼作斜杠命令前缀（如 /copilot …）。选 preset 可免填 command（按 PATH → npx 适配器自动解析），id 即预设名（codex/claude/copilot/gemini/qwen/kimi）时也可不选。args 用空格分隔。'),
              !Array.isArray(draft.acpAgents) || draft.acpAgents.length === 0
                ? h('div', { className: 'ahub-set-hint' }, '未配置额外后端。')
                : draft.acpAgents.map((entry, index) => h('div', { className: 'ahub-set-agent', key: 'acp-' + index },
                    h('div', { className: 'ahub-set-grid' },
                      h('input', {
                        className: 'ahub-set-input',
                        placeholder: 'id（如 copilot）',
                        value: String(entry?.id ?? ''),
                        onChange: e => setAgentField(index, 'id', e.target.value),
                        disabled: !canEdit,
                      }),
                      h('input', {
                        className: 'ahub-set-input',
                        placeholder: '显示名（如 GitHub Copilot）',
                        value: String(entry?.label ?? ''),
                        onChange: e => setAgentField(index, 'label', e.target.value),
                        disabled: !canEdit,
                      }),
                      h('select', {
                        className: 'ahub-set-input',
                        value: String(entry?.preset ?? ''),
                        onChange: e => setAgentPreset(index, e.target.value),
                        disabled: !canEdit,
                      },
                        h('option', { value: '' }, 'preset：自定义（手填 command）'),
                        (Array.isArray(draft.presets) ? draft.presets : []).map(p => h('option', { key: p?.id, value: String(p?.id ?? '') }, `preset：${p?.label ?? p?.id}（留空 command 自动解析）`))),
                      h('input', {
                        className: 'ahub-set-input',
                        placeholder: 'command（如 copilot.exe；选 preset 可留空）',
                        value: String(entry?.command ?? ''),
                        onChange: e => setAgentField(index, 'command', e.target.value),
                        disabled: !canEdit,
                      }),
                      h('input', {
                        className: 'ahub-set-input',
                        placeholder: 'args（空格分隔，如 --acp）',
                        value: String(entry?.argsText ?? ''),
                        onChange: e => setAgentField(index, 'argsText', e.target.value),
                        disabled: !canEdit,
                      }),
                      h('select', {
                        className: 'ahub-set-input',
                        value: String(entry?.framing ?? ''),
                        onChange: e => setAgentField(index, 'framing', e.target.value),
                        disabled: !canEdit,
                      },
                        h('option', { value: '' }, '分帧：默认（lsp）'),
                        h('option', { value: 'lsp' }, 'lsp（Content-Length）'),
                        h('option', { value: 'ndjson' }, 'ndjson（行分帧）')),
                      h('select', {
                        className: 'ahub-set-input',
                        value: String(entry?.initialize ?? ''),
                        onChange: e => setAgentField(index, 'initialize', e.target.value),
                        disabled: !canEdit,
                      },
                      h('option', { value: '' }, 'initialize：默认（required）'),
                        h('option', { value: 'required' }, 'required（必须应答）'),
                        h('option', { value: 'best-effort' }, 'best-effort（超时放行）')),
                      h('input', {
                        className: 'ahub-set-input',
                        placeholder: 'contextWindow（正整数，默认 262144）',
                        value: String(entry?.contextWindow ?? ''),
                        onChange: e => setAgentField(index, 'contextWindow', e.target.value),
                        disabled: !canEdit,
                      }),
                    ),
                    h('div', { className: 'ahub-set-actions' },
                      h('button', { className: 'ahub-set-btn', onClick: () => removeAgent(index), disabled: !canEdit }, '移除'),
                    ),
                  )),
            ),
        h('div', { className: 'ahub-set-card' },
          h('div', { className: 'ahub-set-title' }, '运行偏好'),
          !canEdit && draft !== null
            ? h('div', { className: 'ahub-set-hint' }, '当前宿主未提供配置编辑器（configEditor），请在 profile 的 cordis.patch.yml 中手动修改。')
            : null,
          draft === null
            ? h('div', { className: 'ahub-set-hint' }, '加载中…')
            : h(React.Fragment, null,
                h('div', { className: 'ahub-set-row' },
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '权限模式'),
                    h('div', { className: 'ahub-set-sub' }, 'skip = 外部工具调用全放行；ask = 每次调用走 DSH 审批卡')),
                  h('select', {
                    className: 'ahub-set-input ahub-set-narrow',
                    value: draft.permissions === 'ask' ? 'ask' : 'skip',
                    onChange: e => setField('permissions', e.target.value),
                    disabled: !canEdit,
                  },
                    h('option', { value: 'skip' }, 'skip（全放行）'),
                    h('option', { value: 'ask' }, 'ask（审批卡）')),
                ),
                h('label', { className: 'ahub-set-row ahub-set-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: draft.probeOnStart === true,
                    onChange: e => setField('probeOnStart', e.target.checked),
                    disabled: !canEdit,
                  }),
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '启动预热（老自动识别）'),
                    h('div', { className: 'ahub-set-sub' }, '开启后 DSH 启动 2 秒即后台探测全部后端；默认关闭（懒加载）')),
                ),
                h('label', { className: 'ahub-set-row ahub-set-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: draft.acpSniff !== false,
                    onChange: e => setField('acpSniff', e.target.checked),
                    disabled: !canEdit,
                  }),
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '嗅探内置预设 agent'),
                    h('div', { className: 'ahub-set-sub' }, '扫描 PATH：检测到的预设（codex/claude/copilot/gemini/qwen/kimi 等）自动出现在接管列表，未检测到静默不显示；默认开启')),
                ),
                h('label', { className: 'ahub-set-row ahub-set-check' },
                  h('input', {
                    type: 'checkbox',
                    checked: draft.bindSlashCommands !== false,
                    onChange: e => setField('bindSlashCommands', e.target.checked),
                    disabled: !canEdit,
                  }),
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '外部斜杠命令绑定为原生命令'),
                    h('div', { className: 'ahub-set-sub' }, 'available_commands_update 采集到的命令自动注册（自动补全 + 描述）')),
                ),
                h('div', { className: 'ahub-set-row' },
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, 'agy 可执行文件'),
                    h('div', { className: 'ahub-set-sub' }, '可写绝对路径；改动保存后插件重载生效')),
                  h('input', {
                    className: 'ahub-set-input',
                    value: String(draft.cli ?? ''),
                    onChange: e => setField('cli', e.target.value),
                    placeholder: 'agy',
                    disabled: !canEdit,
                  }),
                ),
                h('div', { className: 'ahub-set-row' },
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '直连单轮超时'),
                    h('div', { className: 'ahub-set-sub' }, 'Go duration 语法，如 1h / 30m')),
                  h('input', {
                    className: 'ahub-set-input ahub-set-narrow',
                    value: String(draft.printTimeout ?? ''),
                    onChange: e => setField('printTimeout', e.target.value),
                    placeholder: '1h',
                    disabled: !canEdit,
                  }),
                ),
                h('div', { className: 'ahub-set-row' },
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '工具调用超时（毫秒）'),
                    h('div', { className: 'ahub-set-sub' }, 'DSH 侧等待单次工具返回的上限，>= 1000')),
                  h('input', {
                    className: 'ahub-set-input ahub-set-narrow',
                    type: 'number',
                    value: String(draft.toolTimeoutMs ?? ''),
                    onChange: e => setField('toolTimeoutMs', e.target.value),
                    disabled: !canEdit,
                  }),
                ),
                h('div', { className: 'ahub-set-row' },
                  h('div', { className: 'ahub-set-main' },
                    h('div', { className: 'ahub-set-label' }, '回复截断上限（字符）'),
                    h('div', { className: 'ahub-set-sub' }, '超出转存摘要，>= 1000')),
                  h('input', {
                    className: 'ahub-set-input ahub-set-narrow',
                    type: 'number',
                    value: String(draft.maxOutputChars ?? ''),
                    onChange: e => setField('maxOutputChars', e.target.value),
                    disabled: !canEdit,
                  }),
                ),
                h('div', { className: 'ahub-set-col' },
                  h('div', { className: 'ahub-set-label' }, '提示词引导（guidance）'),
                  h('div', { className: 'ahub-set-sub' }, '注入每个新建外部会话的首个 prompt；留空 = 不注入'),
                  h('textarea', {
                    className: 'ahub-set-input ahub-set-area',
                    rows: 3,
                    value: String(draft.guidance ?? ''),
                    onChange: e => setField('guidance', e.target.value),
                    placeholder: '例如：始终用中文回复；改动前先给出计划。',
                    disabled: !canEdit,
                  }),
                ),
                canEdit
                  ? h('div', { className: 'ahub-set-actions' },
                      h('button', {
                        className: 'ahub-set-btn ahub-set-primary' + (saving ? ' is-busy' : ''),
                        onClick: save,
                        disabled: saving,
                      }, saving ? '保存中…' : '保存（插件自动重载）'))
                  : null,
                h('div', { className: 'ahub-set-hint' },
                  '保存后全部偏好（含 acpAgents）经 configEditor 写回 profile，插件自动重载生效。'),
              ),
        ),
        error !== '' ? h('div', { className: 'ahub-set-error' }, error) : null,
        notice !== '' ? h('div', { className: 'ahub-set-notice' }, notice) : null,
      )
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
      /* ---- 大胶囊 + 图标分段（segmented control） ---- */
      /* 大胶囊不画外框（连 hover 与接管染色一并隐藏）：只保留底色胶囊与
         图标分段；需要边框时恢复 border 声明即可（见 git 历史 559ca46）。 */
      '.ahub-group { display: inline-flex; align-items: center; gap: 3px; height: 30px; padding: 2px; flex: none;',
      '  border: none; border-radius: 15px;',
      '  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12)); }',
      '.ahub-seg { position: relative; display: inline-flex; align-items: center; justify-content: center;',
      '  width: 40px; height: 24px; padding: 0; border: none; border-radius: 9px; background: transparent;',
      '  color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; font-family: inherit;',
      '  transition: background .15s ease, box-shadow .15s ease; }',
      '.ahub-seg:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-seg:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }',
      '.ahub-seg-active { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);',
      '  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, transparent); }',
      '.ahub-seg-active:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); }',
      '.ahub-seg-active::after { content: ""; position: absolute; bottom: 1px; left: 50%; transform: translateX(-50%);',
      '  width: 12px; height: 2px; border-radius: 1px; background: var(--dsw-alias-brand-primary); }',
      '.ahub-seg-busy { opacity: 0.65; }',
      '.ahub-seg-offline .ahub-seg-img, .ahub-seg-offline .ahub-seg-logo, .ahub-seg-offline .ahub-seg-letter { opacity: 0.45; filter: grayscale(0.8); }',
      '.ahub-dot { position: absolute; top: -3px; right: -3px; width: 9px; height: 9px; border-radius: 50%;',
      '  background: var(--dsw-alias-brand-primary); box-sizing: border-box;',
      '  border: 1.5px solid var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); }',
      '.ahub-dot-running { animation: ahubPulse 1.1s ease-in-out infinite; }',
      '@keyframes ahubPulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.8); } }',
      '.ahub-seg-warn { position: absolute; top: -3px; right: -3px; width: 12px; height: 12px; border-radius: 50%;',
      '  background: var(--dsw-alias-state-error-primary); color: #fff; font-size: 8px; font-weight: 800;',
      '  line-height: 12px; text-align: center; box-sizing: border-box;',
      '  border: 1.5px solid var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); }',
      '.ahub-seg-logo { width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; flex: none; }',
      '.ahub-seg-logo svg { width: 18px; height: 18px; display: block; }',
      '.ahub-seg-img { width: 18px; height: 18px; display: block; flex: none; object-fit: contain; border-radius: 4px; }',
      '.ahub-seg-letter { width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;',
      '  flex: none; font-size: 11px; font-weight: 700; line-height: 1; color: var(--dsw-alias-brand-primary);',
      '  background: var(--dsw-alias-interactive-bg-hover); }',
      /* 窄容器折叠：composer 卡片 ≤560px（与宿主同一 @container 断点，手机 /
         窄分栏）时，分段组隐藏、单按钮显示；宽容器反之。纯 CSS 切换。 */
      '.ahub-segs { display: inline-flex; align-items: center; gap: 3px; min-width: 0; }',
      '.ahub-seg-compact { display: none; width: auto; min-width: 40px; gap: 4px; padding: 0 9px; }',
      '@container (max-width: 560px) {',
      '  .ahub-segs { display: none; }',
      '  .ahub-seg-compact { display: inline-flex; }',
      '}',
      '.ahub-caret { width: 8px; height: 8px; flex: none; color: var(--dsw-alias-label-tertiary); }',
      /* ---- 弹层（popover 用 bg-overlay） ---- */
      '.ahub-menu { width: 324px; max-width: calc(100vw - 16px); max-height: 56vh; overflow: auto; padding: 8px;',
      '  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base)); color: var(--dsw-alias-label-primary);',
      '  border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;',
      '  box-shadow: 0 8px 24px rgba(0,0,0,0.22); font-size: 12px; }',
      /* 手机 / 窄视口：任何弹层都不得占满屏宽。注意本查询必须排在 slim /
         agents 变体之前，变体宽度才能继续覆盖基类。 */
      '@media (max-width: 480px) {',
      '  .ahub-menu { width: min(288px, calc(100vw - 24px)); }',
      '}',
      /* 简单弹层（运行中与不可用确认 / DSH 原生详情）内容少，用窄版宽度，
         避免手机上出现大片空白；富内容详情桌面 324px、手机 288px。 */
      '.ahub-menu-slim { width: min(272px, calc(100vw - 24px)); }',
      /* 接管者列表是纯选择器，行内长标签省略号截断，手机上更轻巧。 */
      '.ahub-menu-agents { width: min(216px, calc(100vw - 24px)); }',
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
      /* ---- 接管者列表（窄屏折叠弹层） ---- */
      '.ahub-agents { display: flex; flex-direction: column; gap: 1px; }',
      '.ahub-agent-row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border: none;',
      '  border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary); font-size: 12px;',
      '  text-align: left; cursor: pointer; font-family: inherit; }',
      '.ahub-agent-row:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-agent-row-on { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-agent-row:disabled { opacity: 0.55; cursor: default; }',
      '.ahub-agent-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }',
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
      '.ahub-session-filter { display: flex; align-items: center; gap: 6px; margin: 4px 0 2px; }',
      '.ahub-session-refresh { border: none; background: transparent; cursor: pointer; padding: 1px 4px;',
      '  border-radius: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1; }',
      '.ahub-session-refresh:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }',
      '.ahub-session-filter-label { display: inline-flex; align-items: center; gap: 4px; font-size: 11px;',
      '  color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; }',
      '.ahub-session-badge-dsh { opacity: 0.9; }',
      '.ahub-session { display: flex; align-items: stretch; gap: 2px; border-radius: 6px; }',
      '.ahub-session-main { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 4px 8px;',
      '  border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary);',
      '  font-size: 11px; text-align: left; cursor: pointer; font-family: inherit; }',
      '.ahub-session-main:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-session-on .ahub-session-main { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-session-hist { flex: none; align-self: center; padding: 2px 7px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1);',
      '  background: transparent; color: var(--dsw-alias-label-tertiary); font-size: 10px; cursor: pointer; font-family: inherit; }',
      '.ahub-session-hist:hover { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      '.ahub-session-check { color: var(--dsw-alias-brand-primary); font-size: 10px; margin-left: 4px; font-weight: 600; }',
      '.ahub-session-title { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }',
      '.ahub-session-meta { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-session-badge { padding: 0 5px; border-radius: 8px; font-size: 9px; color: var(--dsw-alias-brand-primary);',
      '  border: 1px solid var(--dsw-alias-brand-primary); }',
      '.ahub-cmds { padding: 4px 4px 2px; border-top: 1px solid var(--dsw-alias-border-l1); }',
      '.ahub-cmd-list { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }',
      '.ahub-cmd { padding: 1px 7px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: transparent;',
      '  color: var(--dsw-alias-label-secondary); font-size: 10px; cursor: pointer; font-family: inherit; }',
      '.ahub-cmd:hover { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }',
      /* ---- agy 会话历史弹窗 ---- */
      '.ahub-modal-backdrop { position: fixed; inset: 0; z-index: 9999; background: rgba(0,0,0,0.45);',
      '  display: flex; align-items: center; justify-content: center; }',
      '.ahub-modal { width: min(720px, calc(100vw - 48px)); max-height: min(640px, calc(100vh - 96px));',
      '  display: flex; flex-direction: column; border-radius: 10px; overflow: hidden;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-base));',
      '  box-shadow: 0 12px 40px rgba(0,0,0,0.35); }',
      '.ahub-modal-head { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }',
      '.ahub-modal-title { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary);',
      '  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.ahub-modal-sub { font-size: 10px; color: var(--dsw-alias-label-tertiary);',
      '  font-family: var(--dsh-alias-font-mono, var(--dsw-alias-font-mono, ui-monospace, monospace)); }',
      '.ahub-modal-close { border: none; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 12px;',
      '  padding: 3px 8px; border-radius: 6px; cursor: pointer; font-family: inherit; }',
      '.ahub-modal-close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-modal-body { overflow: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }',
      '.ahub-hist { display: flex; flex-direction: column; gap: 3px; }',
      '.ahub-hist-role { font-size: 10px; letter-spacing: 0.5px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-hist-user .ahub-hist-role { color: var(--dsw-alias-brand-primary); }',
      '.ahub-hist-text { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); white-space: pre-wrap; word-break: break-word; }',
      '.ahub-hist-user .ahub-hist-text { padding: 6px 10px; border-radius: 8px; background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-hist-thought { border-left: 2px solid var(--dsw-alias-border-l2, var(--dsw-alias-border-l1)); padding-left: 8px; }',
      '.ahub-hist-thought summary { font-size: 10px; color: var(--dsw-alias-label-tertiary); cursor: pointer; user-select: none; }',
      '.ahub-hist-thought .ahub-hist-text { color: var(--dsw-alias-label-secondary); font-size: 11px; }',
      '.ahub-hist-tool { display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap; padding: 3px 8px; border-radius: 6px;',
      '  background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-hist-tool-name { font-size: 11px; color: var(--dsw-alias-label-secondary);',
      '  font-family: var(--dsw-alias-font-mono, ui-monospace, monospace); }',
      '.ahub-hist-tool-status { font-size: 10px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-hist-tool-title { font-size: 10px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.ahub-hist-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary); padding: 24px 0; text-align: center; }',
      '.ahub-hist-error { color: var(--dsw-alias-state-error-primary); }',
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
      /* ---- 新建会话 hero:鲸鱼 logo 从标题同行移到标题上方(居中) ----
         宿主 EmptyHero 的鱼标与标题是同一行内两个换行单元,把鱼标容器撑满
         一行即可触发宿主自身的换行形态(独占一行、居中、行距 12px),无需
         改宿主。类名后缀取宿主 CSS modules 编译产物的稳定语义名,用
         [class$=] 匹配以免宿主升级更换哈希前缀后失效;如需恢复宿主默认
         (logo 与标题同行),删除本段即可。 */
      '[class$="_fishHitbox"] { width: 100%; justify-content: center; }',
      '[class$="_fishHitbox"] > svg { width: 44px; height: auto; }',
      /* ---- 设置中心 Agent Hub 分区 ---- */
      '.ahub-set { display: flex; flex-direction: column; gap: 14px; padding: 4px 2px 24px; }',
      '.ahub-set-card { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: 12px;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1, transparent); }',
      '.ahub-set-head { display: flex; align-items: center; gap: 10px; }',
      '.ahub-set-title { flex: 1; font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }',
      '.ahub-set-row { display: flex; align-items: center; gap: 10px; min-height: 32px; }',
      '.ahub-set-row + .ahub-set-row { border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; }',
      '.ahub-set-main { flex: 1; min-width: 0; }',
      '.ahub-set-label { font-size: 12px; color: var(--dsw-alias-label-primary); }',
      '.ahub-set-sub { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); margin-top: 1px;',
      '  word-break: break-word; }',
      '.ahub-set-hint { font-size: 11px; line-height: 17px; color: var(--dsw-alias-label-tertiary); }',
      '.ahub-set-input { font-size: 12px; color: var(--dsw-alias-label-primary); padding: 5px 8px; border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2, transparent);',
      '  max-width: 320px; width: 100%; box-sizing: border-box; }',
      '.ahub-set-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 0; }',
      '.ahub-set-input:disabled { opacity: 0.55; }',
      '.ahub-set-narrow { max-width: 160px; flex: none; }',
      '.ahub-set-area { resize: vertical; min-height: 64px; font-family: inherit; }',
      '.ahub-set-col { display: flex; flex-direction: column; gap: 4px; align-items: stretch; }',
      '.ahub-set-agent { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px;',
      '  border: 1px dashed var(--dsw-alias-border-l1); border-radius: 10px; }',
      '.ahub-set-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }',
      '.ahub-set-check { cursor: pointer; align-items: flex-start; }',
      '.ahub-set-check input { margin-top: 3px; flex: none; accent-color: var(--dsw-alias-brand-primary); }',
      '.ahub-set-actions { display: flex; justify-content: flex-end; gap: 8px; }',
      '.ahub-set-btn { font-size: 12px; color: var(--dsw-alias-label-primary); padding: 5px 12px; border-radius: 8px;',
      '  border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2, transparent);',
      '  cursor: pointer; flex: none; }',
      '.ahub-set-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }',
      '.ahub-set-btn:disabled { opacity: 0.55; cursor: default; }',
      '.ahub-set-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary);',
      '  color: var(--dsw-alias-label-on-brand, #fff); }',
      '.ahub-set-btn.is-busy { opacity: 0.7; }',
      '.ahub-set-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }',
      '.ahub-set-dot.ok { background: var(--dsw-alias-state-success-primary, #34a853); }',
      '.ahub-set-dot.bad { background: var(--dsw-alias-state-error-primary); }',
      '.ahub-set-dot.unknown { background: var(--dsw-alias-label-tertiary); }',
      '.ahub-set-state { font-size: 11px; color: var(--dsw-alias-label-tertiary); flex: none; }',
      '.ahub-set-state.ok { color: var(--dsw-alias-state-success-primary, #34a853); }',
      '.ahub-set-state.bad { color: var(--dsw-alias-state-error-primary); }',
      '.ahub-set-error { font-size: 12px; color: var(--dsw-alias-state-error-primary); }',
      '.ahub-set-notice { font-size: 12px; color: var(--dsw-alias-state-success-primary, #34a853); }',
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
        // 设置中心一级分区（导航账本）+ 匹配 id 的分区图标；同一 id 也会让
        // 「插件」页的本 bundle 行显示这张设置卡。
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'agent-hub',
          order: 500,
          label: 'Agent Hub',
        }, AgentHubSettingsSection))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'agent-hub',
        }, AgentHubSettingsIcon))
      },
    }
  },
})
