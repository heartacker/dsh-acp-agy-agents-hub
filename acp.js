/**
 * dsh-agent-hub — ACP (Agent Client Protocol) client runtime.
 *
 * Speaks `agy acp --stdio` (and any ACP-compatible stdio agent): one
 * long-lived child process, JSON-RPC 2.0 with LSP-style Content-Length
 * framing. Every wire shape below was captured live against
 * `agy acp` (Antigravity ACP Server 1.5.22) — the tolerant parsing keeps
 * us alive across agy self-updates:
 *
 *   initialize                → {protocolVersion, agentCapabilities, agentInfo, authMethods}
 *   session/new {cwd}         → {sessionId, models:{availableModels,currentModelId},
 *                                modes:{availableModes,currentModeId}, configOptions,
 *                                _meta.antigravity.tier}
 *   session/set_model         → {}   (Antigravity extension; modelId may carry an
 *                                      effort suffix, e.g. gemini-4-neon-high)
 *   session/set_mode          → {}   (ACP spec; modeId from modes.availableModes)
 *   session/prompt            → {stopReason:'end_turn'|…, usage:{…Tokens}} — the
 *                                stop lands in the RESPONSE, agy sends no separate
 *                                stop notification.
 *   session/update (notify)   → agent_message_chunk | tool_call | tool_call_update |
 *                                usage_update {used,size} | session_info_update {title} |
 *                                available_commands_update
 *   session/request_permission→ server→client request; params.options is a FLAT array
 *                                [{optionId,name,kind:'allow_once'|'reject_once'}]
 *                                (diverges from the spec's nested shape).
 *   session/cancel (notify)   → best-effort abort of the active prompt.
 *   session/list              → {sessions:[{sessionId,cwd,title,updatedAt}]}
 *
 * Permission answers send {outcome:'selected', optionId:<string>};
 * cancellation answers {outcome:{outcome:'cancelled'}} which agy treats as
 * a deny.
 *
 * GitHub Copilot CLI (`copilot --acp`) reuses this runtime via two options
 * (wire facts captured in .dsh-debug/probe-copilot-acp2.mjs):
 *   framing:'ndjson'         — one JSON object per \n-terminated line, both
 *                              directions. Copilot ignores LSP frames and
 *                              agy ignores bare lines, so framing is a
 *                              per-connection choice.
 *   initialize:'best-effort' — defensive mode: copilot DOES answer
 *                              initialize (~830ms, Copilot 1.0.119) as long
 *                              as the stream is pure NDJSON from byte zero
 *                              (an LSP frame without a trailing newline
 *                              wedges its line reader — that artifact caused
 *                              the earlier "never answers" misread). Should
 *                              the response be slow or absent across
 *                              versions, best-effort times out
 *                              (initializeTimeoutMs, 8s default), logs one
 *                              warn, and treats the link as ready. Copilot's
 *                              session/new result carries configOptions
 *                              (mode/allow_all/…) and no models field.
 *
 * Windows npm shims: executables ending in .cmd/.bat (copilot.cmd) cannot be
 * spawned directly — start() routes them through `cmd.exe /d /s /c`.
 */

import { spawn } from 'node:child_process'

/** Idle grace before disposing a connection nobody has used (ms). */
const IDLE_DISPOSE_MS = 10 * 60_000
/** Request timeout for one JSON-RPC call (ms). session/prompt is exempt. */
const REQUEST_TIMEOUT_MS = 60_000

/**
 * One ACP child process with framing codec and pending-request table.
 * Never constructed directly — AcpRuntime.ensure() owns the lifecycle.
 */
class AcpConnection {
  constructor(executable, args, spawnCwd, onNotification, onServerRequest, onClosed, framing = 'lsp', env = null) {
    this.executable = executable
    this.args = args
    this.spawnCwd = spawnCwd
    /** Extra child-process env merged over process.env (adapter launch plans). */
    this.env = env !== null && typeof env === 'object' ? { ...env } : null
    /** 'lsp' (Content-Length) | 'ndjson' (newline-delimited JSON). */
    this.framing = framing === 'ndjson' ? 'ndjson' : 'lsp'
    /** Windows npm shim (.cmd/.bat) → must spawn through cmd.exe, see start(). */
    this.cmdShim = /\.(cmd|bat)$/i.test(executable)
    this.onNotification = onNotification
    this.onServerRequest = onServerRequest
    this.onClosed = onClosed
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.rxBuffer = Buffer.alloc(0)
    this.dead = false
    this.stderrTail = ''
    this.lastUsedAt = Date.now()
  }

  get alive() {
    return !this.dead && this.child !== null && this.child.exitCode === null
  }

  start() {
    // Windows npm installs agents as .cmd/.bat shims that CreateProcess
    // cannot execute directly — wrap them in cmd.exe (/d skips AutoRun
    // batch hooks, /s keeps argument quoting sane). Plain executables
    // ('agy', '*.exe') spawn exactly as before.
    const spawnOptions = {
      cwd: this.spawnCwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
    if (this.env !== null && Object.keys(this.env).length > 0) {
      spawnOptions.env = { ...process.env, ...this.env }
    }
    this.child = this.cmdShim
      ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', this.executable, ...this.args], spawnOptions)
      : spawn(this.executable, this.args, spawnOptions)
    // Raw byte chunks: framing must stay in byte space (see feed()).
    this.child.stdout.on('data', chunk => this.feed(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000)
    })
    this.child.on('error', error => this.die(error))
    this.child.on('close', code => this.die(new Error(`${this.executable} exited with code ${code}`)))
  }

  feed(chunk) {
    // Frame in BYTE space in BOTH modes: Content-Length counts bytes, and
    // NDJSON splits on 0x0a; bodies carry multibyte UTF-8 (agy's command
    // descriptions include CJK text), so character-based slicing desyncs
    // the stream. UTF-8 never embeds 0x0a inside a multibyte sequence, so
    // the newline splitter is byte-safe as well.
    this.rxBuffer = Buffer.concat([this.rxBuffer, chunk])
    if (this.framing === 'ndjson') {
      while (true) {
        const newline = this.rxBuffer.indexOf(0x0a)
        if (newline === -1) return
        const line = this.rxBuffer.subarray(0, newline).toString('utf8').trim()
        this.rxBuffer = this.rxBuffer.subarray(newline + 1)
        if (line === '') continue
        let message = null
        try {
          message = JSON.parse(line)
        } catch {
          continue // tolerant: skip unparsable lines (banners, progress, …)
        }
        this.dispatch(message)
      }
    }
    while (true) {
      const headerEnd = this.rxBuffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.rxBuffer.subarray(0, headerEnd).toString('latin1')
      const match = /Content-Length:\s*(\d+)/i.exec(header)
      if (match === null) {
        // Unframed garbage: drop the header block and continue scanning.
        this.rxBuffer = this.rxBuffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      if (this.rxBuffer.length < headerEnd + 4 + length) return
      const body = this.rxBuffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString('utf8')
      this.rxBuffer = this.rxBuffer.subarray(headerEnd + 4 + length)
      let message = null
      try {
        message = JSON.parse(body)
      } catch {
        continue // tolerant: skip unparsable frames
      }
      this.dispatch(message)
    }
  }

  dispatch(message) {
    this.lastUsedAt = Date.now()
    if (message.method !== undefined) {
      if (message.id !== undefined) {
        this.onServerRequest(this, message) // server → client request
      } else {
        this.onNotification(this, message) // notification
      }
      return
    }
    const waiter = this.pending.get(message.id)
    if (waiter === undefined) return
    this.pending.delete(message.id)
    if (waiter.timer !== null) clearTimeout(waiter.timer)
    if (message.error !== undefined) waiter.reject(new AcpMethodError(message.error, `ACP ${waiter.label} failed`))
    else waiter.resolve(message.result)
  }

  send(message) {
    if (!this.alive) throw new Error('dsh-agent-hub: ACP connection is not alive')
    const body = JSON.stringify(message)
    this.child.stdin.write(
      this.framing === 'ndjson'
        ? `${body}\n`
        : `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
    this.lastUsedAt = Date.now()
  }

  /** Fire one JSON-RPC request. `timeoutMs: 0` disables the timeout (session/prompt). */
  request(method, params, { label = method, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this.pending.delete(id)
            reject(new Error(`dsh-agent-hub: ACP ${label} timed out after ${timeoutMs}ms`))
          }, timeoutMs)
        : null
      this.pending.set(id, {
        label,
        resolve,
        reject,
        timer,
      })
      try {
        this.send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        if (timer !== null) clearTimeout(timer)
        reject(error)
      }
    })
  }

  notify(method, params) {
    try {
      this.send({ jsonrpc: '2.0', method, params })
    } catch { /* best-effort notification */ }
  }

  die(error) {
    if (this.dead) return
    this.dead = true
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      waiter.reject(new Error(`dsh-agent-hub: ACP connection lost: ${error instanceof Error ? error.message : String(error)}`))
    }
    this.pending.clear()
    this.onClosed(this, error)
  }

  kill() {
    this.dead = true
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== null) clearTimeout(waiter.timer)
      waiter.reject(new Error('dsh-agent-hub: ACP connection killed'))
    }
    this.pending.clear()
    if (this.child !== null && this.cmdShim && typeof this.child.pid === 'number') {
      // cmd.exe shim: the real agent is a GRANDCHILD of the wrapper, so
      // killing the wrapper alone orphans it — tear down the whole tree.
      try {
        const taskkill = spawn('taskkill', ['/pid', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        // Never let the teardown helper hold the event loop open (a hung
        // taskkill kept probe scripts alive after dispose) or crash the host
        // with an unhandled async 'error' (taskkill missing from PATH).
        taskkill.unref?.()
        taskkill.on?.('error', () => {})
      } catch { /* best effort */ }
    }
    try { this.child?.kill() } catch { /* already gone */ }
  }
}

/** JSON-RPC error from the agent, keeps code/message/data for callers. */
export class AcpMethodError extends Error {
  constructor(rpcError, prefix) {
    super(`${prefix}: ${JSON.stringify(rpcError)}`)
    this.rpcError = rpcError
    this.code = rpcError?.code
  }
}

/**
 * Tolerant content extraction: agy sends agent_message_chunk.content as a
 * SINGLE ContentBlock while the ACP spec says array. Accept both.
 */
export function chunkText(content) {
  const blocks = Array.isArray(content) ? content : content !== null && typeof content === 'object' ? [content] : []
  return blocks
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Fold captured session/load replay frames into display turns for the history
 * viewer: consecutive user/agent/thought chunks merge into one turn; tool_call
 * and tool_call_update collapse per toolCallId (last status/title wins).
 * Tolerates the flat and nested update shapes like onUpdate in prompt().
 * @param frames Captured session/update notification params.
 * @returns Array of { role: 'user'|'agent'|'thought'|'tool', text?, name?, title?, status?, rawOutput? }.
 */
function transcriptFromFrames(frames) {
  const turns = []
  const tools = new Map()
  const append = (role, text) => {
    if (text === '') return
    const last = turns[turns.length - 1]
    if (last !== undefined && last.role === role) last.text += text
    else turns.push({ role, text })
  }
  for (const params of frames) {
    const update = params?.update ?? params ?? {}
    const kind = update.sessionUpdate ?? update.update?.sessionUpdate
    if (kind === 'user_message_chunk') {
      append('user', chunkText(update.content ?? update.update?.content))
    } else if (kind === 'agent_message_chunk') {
      append('agent', chunkText(update.content ?? update.update?.content))
    } else if (kind === 'agent_thought_chunk') {
      append('thought', chunkText(update.content ?? update.update?.content))
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = String(update.toolCallId ?? '')
      if (id === '') continue
      const existing = tools.get(id)
      if (existing === undefined) {
        const turn = {
          role: 'tool',
          toolCallId: id,
          name: typeof update.name === 'string' ? update.name : '',
          title: typeof update.title === 'string' ? update.title : '',
          status: typeof update.status === 'string' ? update.status : '',
          rawOutput: typeof update.rawOutput === 'string' ? update.rawOutput : '',
        }
        tools.set(id, turn)
        turns.push(turn)
      } else {
        if (typeof update.status === 'string' && update.status !== '') existing.status = update.status
        if (typeof update.title === 'string' && update.title !== '') existing.title = update.title
        if (typeof update.rawOutput === 'string' && update.rawOutput !== '') existing.rawOutput = update.rawOutput
      }
    }
  }
  return turns
}

/**
 * Session registry + shared connection owner. One AcpRuntime per plugin
 * instance manages one agent process; sessions are keyed by the caller's
 * stable key (DSH SessionId).
 */
export class AcpRuntime {
  constructor(options) {
    this.executable = options.executable
    this.spawnArgs = options.spawnArgs ?? ['acp', '--stdio']
    this.spawnCwd = options.spawnCwd ?? process.cwd()
    /** Extra child-process env ({VAR: value}) merged over process.env at spawn. */
    this.env = options.env !== null && typeof options.env === 'object' ? { ...options.env } : null
    /** Wire framing passed through to AcpConnection: 'lsp' (agy) | 'ndjson' (Copilot CLI). */
    this.framing = options.framing === 'ndjson' ? 'ndjson' : 'lsp'
    /** 'required': initialize must answer (agy). 'best-effort': timeout/failure → warn + ready. */
    this.initializeMode = options.initialize === 'best-effort' ? 'best-effort' : 'required'
    this.initializeTimeoutMs = options.initializeTimeoutMs
      ?? (this.initializeMode === 'best-effort' ? 8_000 : 120_000)
    this.logger = options.logger
    this.onSessionUpdate = options.onSessionUpdate ?? (() => {})
    this.permissionBroker = options.permissionBroker ?? null // async (update, context) => 'allow' | 'deny'
    /** (acpSessionId, how:'new'|'load') — fires when this runtime creates or adopts a conversation. */
    this.onConversation = typeof options.onConversation === 'function' ? options.onConversation : null
    this.connection = null
    this.initializePromise = null
    /** key → {acpSessionId, cwd, catalog} */
    this.sessions = new Map()
    /** acpSessionId → key */
    this.byAcpId = new Map()
    /** acpSessionId currently running session/load (suppresses history replay notifications). */
    this.loadingSessions = new Set()
    /** acpSessionId → { frames: [] } while fetchHistory() captures a session/load replay. */
    this.historyCaptures = new Map()
    /** Serializes fetchHistory() loads so two replay captures never interleave. */
    this.historyTail = Promise.resolve()
    /** acpSessionIds currently running session/prompt (prevents fetchHistory from interrupting active turns). */
    this.activePrompts = new Set()
    /** Last non-empty catalog observed on this runtime for session/load fallback. */
    this.lastCatalog = null
    /** key → AbortSignal of the prompt currently running for that key */
    this.activeSignals = new Map()
    /** key → tail Promise for serializing prompt() calls per session key */
    this.sessionQueues = new Map()
    /** key → in-flight session() creation promise (per-key creation lock) */
    this.sessionCreating = new Map()
    /** key → slash commands from the last available_commands_update */
    this.sessionCommands = new Map()
    /** per-key update listeners (key, update) => void */
    this.updateListeners = new Set()
    this.agentInfo = null
    this.agentCapabilities = null
    this.promptCapabilities = null
    this.idleTimer = null
    this.disposed = false
  }

  startIdleMonitor() {
    if (this.idleTimer !== null) return
    this.idleTimer = setInterval(() => {
      if (
        this.connection !== null
        && this.connection.alive
        && this.activeSignals.size === 0
        && this.connection.pending.size === 0
        && Date.now() - this.connection.lastUsedAt > IDLE_DISPOSE_MS
      ) {
        this.log('info', 'disposing idle ACP connection')
        const conn = this.connection
        this.connection = null
        this.initializePromise = null
        this.agentCapabilities = null
        this.promptCapabilities = null
        this.sessions.clear()
        this.byAcpId.clear()
        this.loadingSessions.clear()
        this.activePrompts.clear()
        this.stopIdleMonitor()
        conn.kill()
      }
    }, 60_000)
    this.idleTimer.unref?.()
  }

  stopIdleMonitor() {
    if (this.idleTimer !== null) {
      clearInterval(this.idleTimer)
      this.idleTimer = null
    }
  }

  log(level, message) {
    this.logger?.[level]?.(`dsh-agent-hub acp: ${message}`)
  }

  /** Ensure a live, initialized connection; restart transparently on death. */
  ensure() {
    if (this.disposed) throw new Error('dsh-agent-hub: ACP runtime disposed')
    if (this.connection !== null && this.connection.alive && this.initializePromise !== null) {
      return this.initializePromise
    }
    if (this.initializePromise !== null) return this.initializePromise
    const connection = new AcpConnection(
      this.executable,
      this.spawnArgs,
      this.spawnCwd,
      (conn, message) => this.handleNotification(conn, message),
      (conn, message) => this.handleServerRequest(conn, message),
      conn => this.handleClosed(conn),
      this.framing,
      this.env,
    )
    this.connection = connection
    this.initializePromise = (async () => {
      connection.start()
      try {
        const result = await connection.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        }, { label: 'initialize', timeoutMs: this.initializeTimeoutMs })
        this.agentInfo = {
          name: result?.agentInfo?.name ?? 'ACP agent',
          version: result?.agentInfo?.version ?? '',
          protocolVersion: result?.protocolVersion,
        }
        this.agentCapabilities = result?.agentCapabilities ?? null
        this.promptCapabilities = result?.agentCapabilities?.promptCapabilities ?? result?.promptCapabilities ?? null
        this.log('info', `initialized ${this.agentInfo.name} ${this.agentInfo.version}`)
      } catch (error) {
        // best-effort (GitHub Copilot --acp never answers initialize): log
        // one warn and treat the connection as ready — session/new still
        // answers. A dead connection is NOT papered over: without a process
        // there is nothing to be ready.
        if (this.initializeMode !== 'best-effort' || !connection.alive) throw error
        this.log('warn', `initialize failed, continuing best-effort: ${error instanceof Error ? error.message : String(error)}`)
      }
      this.startIdleMonitor()
      return connection
    })().catch(error => {
      this.initializePromise = null
      if (this.connection === connection) this.connection = null
      connection.kill()
      throw error
    })
    return this.initializePromise
  }

  handleClosed(connection) {
    if (this.connection !== connection) return
    this.stopIdleMonitor()
    this.connection = null
    this.initializePromise = null
    this.agentCapabilities = null
    this.promptCapabilities = null
    // Sessions died with the process; drop the registry so callers re-create.
    for (const [key, session] of this.sessions) {
      this.onSessionUpdate(key, { sessionUpdate: 'connection_lost', sessionId: session.acpSessionId })
    }
    this.sessions.clear()
    this.byAcpId.clear()
    this.loadingSessions.clear()
    this.activePrompts.clear()
    this.sessionCommands.clear()
    this.sessionCreating.clear()
    this.log('warn', 'connection closed; session registry cleared')
  }

  handleNotification(connection, message) {
    const params = message.params ?? {}
    if (typeof params.sessionId === 'string') {
      // fetchHistory() captures this session's replay instead of dropping it.
      const capture = this.historyCaptures.get(params.sessionId)
      if (capture !== undefined) { capture.frames.push(params); return }
      if (this.loadingSessions.has(params.sessionId)) return
    }
    const key = this.byAcpId.get(params.sessionId)
    const update = params.update ?? params
    // available_commands_update: the agent's slash-command catalog for this
    // session (agy sends it after prompts); cached for /agy commands + the
    // picker popover. Tolerant of both nesting shapes like onUpdate above.
    const kind = update?.sessionUpdate ?? update?.update?.sessionUpdate
    if (kind === 'available_commands_update') {
      // Copilot 1.0.121 实测：字段名是 availableCommands（非规范里的
      // commands），名字不带前导斜杠，参数提示在 input.hint。
      const rawCommands = update.availableCommands ?? update.commands
        ?? update.update?.availableCommands ?? update.update?.commands
      if (Array.isArray(rawCommands) && key !== undefined) {
        const commands = rawCommands
          .map(c => ({
            name: String(c?.name ?? '').replace(/^\/+/, ''),
            description: String(c?.description ?? ''),
            hint: String(c?.input?.hint ?? c?.hint ?? ''),
          }))
          .filter(c => c.name !== '')
        if (commands.length > 0) this.sessionCommands.set(key, commands)
      }
    }
    if (key === undefined) return
    for (const listener of [...(this.updateListeners ?? [])]) listener(key, update)
    this.onSessionUpdate(key, update)
  }

  /** Slash commands last advertised for a caller key (empty before the agent sends any). */
  commandsFor(key) {
    return this.sessionCommands.get(key) ?? []
  }

  /**
   * Load a saved conversation purely to read back its replayed history: agy's
   * session/load re-sends the prior transcript as session/update notifications
   * (user/agent/thought chunks + tool calls), which the capture buffer collects
   * instead of the usual load-time suppression. The loaded session is NOT
   * registered in this.sessions/byAcpId, so live bindings are untouched, and
   * loads are serialized so two captures never interleave frames.
   * @param sessionId Saved conversation id from session/list.
   * @param cwd Workspace the conversation ran in (best effort).
   * @returns Normalized transcript turns for the history viewer.
   */
  async fetchHistory(sessionId, cwd) {
    await this.ensure()
    if (typeof sessionId !== 'string' || sessionId.trim() === '') throw new Error('dsh-agent-hub: fetchHistory requires a sessionId')
    if (this.agentCapabilities?.loadSession !== true) throw new Error('dsh-agent-hub: agent cannot load sessions')
    if (this.activePrompts.has(sessionId)) {
      throw new Error('dsh-agent-hub: session is currently running; wait for the turn to finish before loading history')
    }
    const run = this.historyTail.then(async () => {
      if (this.activePrompts.has(sessionId)) {
        throw new Error('dsh-agent-hub: session is currently running; wait for the turn to finish before loading history')
      }
      const capture = { frames: [] }
      this.historyCaptures.set(sessionId, capture)
      try {
        await this.connection.request('session/load', {
          sessionId,
          cwd: typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd(),
          mcpServers: [],
        }, { label: 'session/load (history)', timeoutMs: 60_000 })
        // Replay frames stream in around the response; drain until quiet.
        let seen = -1
        for (let i = 0; i < 8 && capture.frames.length !== seen; i++) {
          seen = capture.frames.length
          await new Promise(resolve => setTimeout(resolve, 350))
        }
        return transcriptFromFrames(capture.frames)
      } finally {
        this.historyCaptures.delete(sessionId)
      }
    })
    this.historyTail = run.then(() => undefined, () => undefined)
    return run
  }

  /** session/request_permission → permission broker → JSON-RPC response. */
  async handleServerRequest(connection, message) {
    if (message.method !== 'session/request_permission') {
      try {
        connection.send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: `Method not found: ${String(message.method)}` },
        })
      } catch { /* connection died mid-request */ }
      return
    }
    const params = message.params ?? {}
    const toolCall = params.toolCall ?? {}
    const toolName = typeof toolCall.name === 'string' && toolCall.name !== '' ? toolCall.name : 'unknown'
    const options = Array.isArray(params.options) ? params.options : []
    const allowOption = options.find(option => option?.kind === 'allow_once' || option?.kind === 'allow_always' || /^allow/i.test(String(option?.optionId ?? option?.name ?? '')))
    const denyOption = options.find(option => option?.kind === 'reject_once' || option?.kind === 'deny_once' || /^deny|^reject/i.test(String(option?.optionId ?? option?.name ?? '')))
    const answer = selected => {
      try {
        connection.send({
          jsonrpc: '2.0',
          id: message.id,
          result: { outcome: selected },
        })
      } catch { /* connection died mid-request */ }
    }
    const denyOutcome = () => (
      typeof denyOption?.optionId === 'string' && denyOption.optionId !== ''
        ? { outcome: 'selected', optionId: denyOption.optionId }
        : { outcome: 'cancelled' }
    )
    if (this.permissionBroker === null) {
      // No broker installed: deny (fail-closed, mirrors the direct bridge).
      answer(denyOutcome())
      return
    }
    let decision = 'deny'
    const key = this.byAcpId.get(params.sessionId)
    try {
      decision = await this.permissionBroker({
        toolName,
        title: typeof toolCall.title === 'string' ? toolCall.title : '',
        kind: typeof toolCall.kind === 'string' ? toolCall.kind : '',
        argsText: (() => {
          try { return JSON.stringify(toolCall.args ?? toolCall.rawInput ?? {}) } catch { return '{}' }
        })(),
        key,
        signal: key !== undefined ? this.activeSignals.get(key) : undefined,
        raw: toolCall,
      })
    } catch {
      decision = 'deny'
    }
    if (decision === 'allow' && typeof allowOption?.optionId === 'string' && allowOption.optionId !== '') {
      answer({ outcome: 'selected', optionId: allowOption.optionId })
    } else {
      answer(denyOutcome())
      this.log('info', `permission denied for ${toolName}`)
    }
  }

  parseCatalog(result, fallbackCatalog = null) {
    const models = Array.isArray(result?.models?.availableModels)
      ? result.models.availableModels
          .filter(m => typeof m?.modelId === 'string' && m.modelId !== '')
          .map(m => ({ id: m.modelId, label: typeof m.name === 'string' && m.name !== '' ? m.name : m.modelId }))
      : (fallbackCatalog?.models ?? [])
    const modes = Array.isArray(result?.modes?.availableModes)
      ? result.modes.availableModes
          .filter(m => typeof m?.id === 'string' && m.id !== '')
          .map(m => ({ id: m.id, label: typeof m?.name === 'string' && m?.name !== '' ? m.name : m.id, description: typeof m?.description === 'string' ? m.description : '' }))
      : (fallbackCatalog?.modes ?? [])
    const catalog = {
      models,
      currentModelId: typeof result?.models?.currentModelId === 'string' ? result.models.currentModelId : (fallbackCatalog?.currentModelId ?? ''),
      modes,
      currentModeId: typeof result?.modes?.currentModeId === 'string' ? result.modes.currentModeId : (fallbackCatalog?.currentModeId ?? ''),
      configOptions: Array.isArray(result?.configOptions) ? result.configOptions : (fallbackCatalog?.configOptions ?? []),
    }
    if (models.length > 0 || modes.length > 0) this.lastCatalog = catalog
    return catalog
  }

  /** Create (or return existing, or resume via session/load) an ACP session for a caller key. */
  async session(key, cwd, options = {}) {
    await this.ensure()
    const existing = this.sessions.get(key)
    if (existing !== undefined) return existing
    // Serialize creation per key: concurrent callers (two aux title jobs firing
    // together) would otherwise both see the registry empty and session/new
    // twice — the agent side ends up with two threads for one key (observed in
    // the codex app as duplicate threads created ~1ms apart).
    const inFlight = this.sessionCreating.get(key)
    if (inFlight !== undefined) return inFlight
    const creation = this.createSession(key, cwd, options)
    this.sessionCreating.set(key, creation)
    try {
      return await creation
    } finally {
      if (this.sessionCreating.get(key) === creation) this.sessionCreating.delete(key)
    }
  }

  /** Unlocked session creation — only call via session() (the per-key lock). */
  async createSession(key, cwd, options = {}) {
    const effectiveCwd = cwd ?? process.cwd()
    const resumeSessionId = typeof options?.resumeSessionId === 'string' && options.resumeSessionId.trim() !== ''
      ? options.resumeSessionId.trim()
      : ''
    if (resumeSessionId !== '' && this.agentCapabilities?.loadSession === true) {
      this.loadingSessions.add(resumeSessionId)
      try {
        const loaded = await this.connection.request('session/load', {
          sessionId: resumeSessionId,
          cwd: effectiveCwd,
          mcpServers: [],
        }, { label: 'session/load', timeoutMs: 60_000 })
        const catalog = this.parseCatalog(loaded, this.lastCatalog)
        const entry = {
          acpSessionId: resumeSessionId,
          cwd: effectiveCwd,
          appliedModel: typeof loaded?.models?.currentModelId === 'string' ? loaded.models.currentModelId : '',
          appliedMode: typeof loaded?.modes?.currentModeId === 'string' ? loaded.modes.currentModeId : '',
          catalog,
          resumed: true,
          recreatedFrom: '',
        }
        this.sessions.set(key, entry)
        this.byAcpId.set(resumeSessionId, key)
        if (this.onConversation !== null) { try { this.onConversation(resumeSessionId, 'load') } catch { /* listener error */ } }
        return entry
      } catch (error) {
        this.log('warn', `session/load ${resumeSessionId} failed, falling back to session/new: ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        this.loadingSessions.delete(resumeSessionId)
      }
    }
    const result = await this.connection.request('session/new', {
      cwd: effectiveCwd,
      mcpServers: [],
    }, { label: 'session/new', timeoutMs: 120_000 })
    const acpSessionId = String(result?.sessionId ?? '')
    if (acpSessionId === '') throw new Error('dsh-agent-hub: session/new returned no sessionId')
    if (this.onConversation !== null) { try { this.onConversation(acpSessionId, 'new') } catch { /* listener error */ } }
    const entry = {
      acpSessionId,
      cwd: effectiveCwd,
      appliedModel: typeof result?.models?.currentModelId === 'string' ? result.models.currentModelId : '',
      appliedMode: typeof result?.modes?.currentModeId === 'string' ? result.modes.currentModeId : '',
      catalog: this.parseCatalog(result),
      resumed: false,
      recreatedFrom: resumeSessionId,
    }
    this.sessions.set(key, entry)
    this.byAcpId.set(acpSessionId, key)
    return entry
  }

  /** Drop one caller session from the local ACP registry (used by /agy reset and aux cleanup). */
  resetSession(key) {
    const existing = this.sessions.get(key)
    this.activeSignals.delete(key)
    if (existing === undefined) return false
    this.sessions.delete(key)
    this.byAcpId.delete(existing.acpSessionId)
    return true
  }

  /** Best-effort model/mode application; redundant or unsupported ids are skipped. */
  async applyConfig(key, { model, mode }) {
    const entry = this.sessions.get(key)
    if (entry === undefined || this.connection === null) return
    try {
      if (
        typeof model === 'string'
        && model !== ''
        && model !== 'default'
        && entry.catalog.models.length > 0
        && entry.appliedModel !== model
      ) {
        await this.connection.request('session/set_model', { sessionId: entry.acpSessionId, modelId: model }, { label: 'session/set_model' })
        entry.appliedModel = model
      }
    } catch (error) {
      this.log('warn', `set_model ${model ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      if (
        typeof mode === 'string'
        && mode !== ''
        && entry.appliedMode !== mode
        && (entry.catalog.modes.length === 0 || entry.catalog.modes.some(m => m.id === mode))
      ) {
        await this.connection.request('session/set_mode', { sessionId: entry.acpSessionId, modeId: mode }, { label: 'session/set_mode' })
        entry.appliedMode = mode
      }
    } catch (error) {
      this.log('warn', `set_mode ${mode ?? ''} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Run one prompt turn. `promptInput` is either a plain text string or an
   * array of ACP ContentBlocks ([{type:'text',text}, {type:'image',data,mimeType}, …])
   * — agy declared promptCapabilities.image, so image blocks pass through.
   * Returns an async generator of normalized events:
   *   {type:'text', text}        — agent_message_chunk text delta
   *   {type:'tool', ...}         — tool_call / tool_call_update snapshot
   *   {type:'usage-context', used, size}
   *   {type:'done', stopReason, usage, context} — context carries the latest
   *                                usage_update reading: the agent's own view
   *                                of its context occupancy and capacity.
   * Aborting `signal` sends session/cancel and stops iterating.
   */
  async *prompt(key, promptInput, { signal } = {}) {
    const entry = this.sessions.get(key)
    if (entry === undefined) throw new Error('dsh-agent-hub: no ACP session for this key; call session() first')

    const prevTurn = this.sessionQueues.get(key) ?? Promise.resolve()
    let releaseTurn = () => {}
    const currentTurn = new Promise(resolve => { releaseTurn = resolve })
    const tail = prevTurn.then(() => currentTurn, () => currentTurn)
    this.sessionQueues.set(key, tail)

    await prevTurn.catch(() => {})
    if (signal?.aborted) {
      releaseTurn()
      if (this.sessionQueues.get(key) === tail) this.sessionQueues.delete(key)
      throw new Error('dsh-agent-hub: ACP prompt aborted')
    }

    await this.ensure()
    if (signal !== undefined && signal !== null) this.activeSignals.set(key, signal)
    const promptBlocks = typeof promptInput === 'string'
      ? [{ type: 'text', text: promptInput }]
      : Array.isArray(promptInput) && promptInput.length > 0
        ? promptInput
        : [{ type: 'text', text: String(promptInput ?? '') }]
    const acpSessionId = entry.acpSessionId
    const queue = []
    let wake = null
    let ended = false
    let failure = null
    /** Latest `usage_update` reading ({used, size}) seen during this prompt. */
    let lastUsageContext = null

    const push = event => {
      queue.push(event)
      if (wake !== null) { const fn = wake; wake = null; fn() }
    }

    const onUpdate = update => {
      const kind = update?.sessionUpdate ?? update?.update?.sessionUpdate
      if (kind === 'agent_message_chunk') {
        const content = update.content ?? update.update?.content
        const text = chunkText(content)
        if (text !== '') push({ type: 'text', text })
      } else if (kind === 'agent_thought_chunk') {
        const content = update.content ?? update.update?.content
        const text = chunkText(content)
        if (text !== '') push({ type: 'thought', text })
      } else if (kind === 'plan') {
        const entries = update.entries ?? update.update?.entries
        if (Array.isArray(entries)) push({ type: 'plan', entries })
      } else if (kind === 'tool_call' || kind === 'tool_call_update') {
        push({
          type: 'tool',
          callId: String(update.toolCallId ?? ''),
          name: typeof update.name === 'string' ? update.name : '',
          status: typeof update.status === 'string' ? update.status : '',
          title: typeof update.title === 'string' ? update.title : '',
          kind: typeof update.kind === 'string' ? update.kind : '',
          rawOutput: typeof update.rawOutput === 'string' ? update.rawOutput : '',
        })
      } else if (kind === 'usage_update') {
        const used = Number(update.used ?? update.update?.used ?? NaN)
        const size = Number(update.size ?? update.update?.size ?? NaN)
        if (!Number.isNaN(used)) {
          lastUsageContext = { used, size: Number.isNaN(size) ? undefined : size }
          push({ type: 'usage-context', used, size: lastUsageContext.size })
        }
      }
      // session_info_update / available_commands_update: cached elsewhere, not streamed.
    }

    const unsubscribe = this.subscribeSession(key, onUpdate)
    const onAbort = () => {
      this.notifyCancel(key)
      failure = new Error('dsh-agent-hub: ACP prompt aborted')
      ended = true
      if (wake !== null) { const fn = wake; wake = null; fn() }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    this.activePrompts.add(acpSessionId)
    const promptPromise = this.connection
      .request('session/prompt', { sessionId: acpSessionId, prompt: promptBlocks }, { label: 'session/prompt', timeoutMs: 0 })
      .then(
        result => {
          ended = true
          push({ type: 'done', stopReason: result?.stopReason ?? 'end_turn', usage: result?.usage, context: lastUsageContext ?? undefined })
        },
        error => {
          failure = error
          ended = true
          push({ type: 'done', stopReason: 'error' })
        },
      )

    try {
      while (true) {
        if (queue.length === 0) {
          if (ended) break
          await new Promise(resolve => { wake = resolve })
          continue
        }
        const event = queue.shift()
        if (event.type === 'done') {
          for (const rest of queue.splice(0)) {
            if (rest.type === 'text' || rest.type === 'thought') yield rest
          }
          if (failure !== undefined && failure !== null) throw failure
          yield event
          return
        }
        yield event
      }
      await promptPromise
      if (failure !== undefined && failure !== null) throw failure
      return { type: 'done', stopReason: 'end_turn', usage: undefined }
    } finally {
      this.activePrompts.delete(acpSessionId)
      signal?.removeEventListener('abort', onAbort)
      this.activeSignals.delete(key)
      unsubscribe()
      releaseTurn()
      if (this.sessionQueues.get(key) === tail) this.sessionQueues.delete(key)
    }
  }

  /** Per-key update subscription used by prompt(); returns unsubscriber. */
  subscribeSession(key, listener) {
    const wrapper = (updateKey, update) => {
      if (updateKey === key) listener(update)
    }
    const previous = this.updateListeners ?? (this.updateListeners = new Set())
    previous.add(wrapper)
    return () => previous.delete(wrapper)
  }

  notifyCancel(key) {
    const entry = this.sessions.get(key)
    if (entry === undefined || this.connection === null) return
    this.connection.notify('session/cancel', { sessionId: entry.acpSessionId })
  }

  /**
   * Live catalog for the agent list UI. Reuses one dedicated probe session
   * (created lazily, never closed — session/close proved to wedge the agy
   * server's ability to answer subsequent session/new calls on this
   * connection, so we avoid it entirely).
   */
  async probe(cwd) {
    const entry = await this.session('dsh-agent-hub:probe', cwd ?? process.cwd())
    return {
      models: entry.catalog.models,
      modes: entry.catalog.modes,
    }
  }

  dispose() {
    this.disposed = true
    this.stopIdleMonitor()
    if (this.connection !== null) this.connection.kill()
    this.connection = null
    this.initializePromise = null
    this.agentCapabilities = null
    this.promptCapabilities = null
    this.sessions.clear()
    this.byAcpId.clear()
    this.loadingSessions.clear()
    this.activePrompts.clear()
    this.sessionQueues.clear()
    this.sessionCommands.clear()
    this.sessionCreating.clear()
  }
}

export { AcpConnection }
