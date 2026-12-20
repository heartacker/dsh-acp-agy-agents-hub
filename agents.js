/**
 * dsh-agent-hub — built-in ACP agent presets + launch resolution.
 *
 * Adapting a new ACP agent used to mean hand-writing command + args +
 * framing + initialize quirks in `acpAgents`. This module turns that
 * knowledge into a data table (modeled on Octopus's agent catalog +
 * adapter-resolution layer, AIDotNet/Octopus src/Octopus.Acp):
 *
 *   - ACP_AGENT_PRESETS — one verified entry per known agent: executable
 *     names to look for on PATH, the official npm adapter package as a
 *     fallback (`npx -y <pkg>`), wire framing, initialize strictness, and
 *     the env var adapters use to find the locally installed native CLI
 *     (CLAUDE_CODE_EXECUTABLE / CODEX_PATH / …).
 *   - resolveAcpAgentEntry — resolves one configured `acpAgents` entry to a
 *     concrete launch plan: explicit user command wins verbatim; otherwise
 *     preset executables are scanned on PATH; otherwise the npx package
 *     runner is used. Returns null only when nothing resolvable exists.
 *
 * Windows notes (mirrors acp.js): Node cannot spawn bare names or .ps1
 * shims, so the PATH scan only accepts .com/.exe/.cmd/.bat — .cmd/.bat
 * shims are later wrapped in `cmd.exe /d /s /c` by AcpConnection. When a
 * preset declares resolveWindowsBatchShim, a resolved .cmd/.bat "native
 * CLI" is further resolved to its underlying node_modules script, because
 * adapters like claude-code-acp spawn that path WITHOUT a shell (EINVAL on
 * a shim), while cross-spawn-based adapters (codex-acp) need the shim.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

/**
 * Built-in presets. Every field was verified against the agent's own docs/
 * wire (copilot, codex-acp, claude adapters probed live on Windows) or
 * taken from Octopus's maintained catalog (gemini/qwen/kimi CLI flags).
 */
export const ACP_AGENT_PRESETS = {
  codex: {
    label: 'Codex CLI',
    executables: ['codex-acp'],
    npxPackage: '@agentclientprotocol/codex-acp',
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    nativeExecutableEnvVar: 'CODEX_PATH',
    nativeExecutables: ['codex'],
    // codex-acp spawns the path through cross-spawn, which runs .cmd shims
    // directly — resolving the shim would actually break it.
    resolveWindowsBatchShim: false,
    notes: '适配器 codex-acp（@agentclientprotocol/codex-acp）；CODEX_PATH 指向本地 codex CLI。',
  },
  claude: {
    label: 'Claude Code',
    executables: ['claude-agent-acp', 'claude-code-acp'],
    npxPackage: '@agentclientprotocol/claude-agent-acp',
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    nativeExecutableEnvVar: 'CLAUDE_CODE_EXECUTABLE',
    nativeExecutables: ['claude'],
    // claude-agent-acp spawns the path WITHOUT a shell: an npm .cmd shim
    // fails with EINVAL, so resolve the shim to its underlying JS entry.
    resolveWindowsBatchShim: true,
    notes: '适配器 claude-agent-acp / claude-code-acp；CLAUDE_CODE_EXECUTABLE 指向本地 claude CLI。',
  },
  copilot: {
    label: 'GitHub Copilot CLI',
    executables: ['copilot'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'best-effort',
    initializeTimeoutMs: 8_000,
    notes: 'copilot --acp 原生 ACP；initialize 慢或不答时超时放行（best-effort）。',
  },
  gemini: {
    label: 'Gemini CLI',
    executables: ['gemini'],
    args: ['--acp', '--approval-mode', 'default'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'gemini --acp（CLI >= 0.68）；工具名编在 toolCallId 里由容错解析处理。',
  },
  qwen: {
    label: 'Qwen Code',
    executables: ['qwen'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'qwen --acp（CLI >= 0.16）。',
  },
  kimi: {
    label: 'Kimi Code CLI',
    executables: ['kimi'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'kimi acp（子命令形式，CLI >= 2.5）。',
  },
  // ---- 以下对齐 Octopus（AIDotNet）Catalog 的全部 ACP agent；本机未安装
  // 的也预置好，嗅探到（PATH / runner）才在接管列表出现，没有就静默。----
  auggie: {
    label: 'Augment Code (Auggie)',
    executables: ['auggie'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'auggie --acp（CLI >= 1.2）。',
  },
  autohand: {
    label: 'Autohand Code',
    executables: ['autohand'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'autohand --acp。',
  },
  bob: {
    label: 'IBM Bob',
    executables: ['bob'],
    args: ['acp'],
    npxPackage: '@ibm/bob',
    npxArgs: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'bob acp；无本地 CLI 时 npx -y @ibm/bob acp 自包含拉起。',
  },
  cline: {
    label: 'Cline',
    executables: ['cline'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'cline --acp（CLI >= 3.0.66）。',
  },
  codebuddy: {
    label: 'CodeBuddy Code',
    executables: ['codebuddy', 'cbc'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'codebuddy/cbc --acp（CLI >= 2.121）。',
  },
  cursor: {
    label: 'Cursor Agent',
    executables: ['cursor-agent'],
    args: ['--disable-auto-update', 'acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'cursor-agent acp（--disable-auto-update 防止会话中自更新断链）。',
  },
  devin: {
    label: 'Devin CLI',
    executables: ['devin'],
    args: ['acp', '--process-model', 'in-process'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'devin acp --process-model in-process。',
  },
  doubao: {
    label: 'Doubao CLI',
    executables: ['doubao'],
    args: ['acp', 'serve'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'doubao acp serve。',
  },
  droid: {
    label: 'Factory Droid',
    executables: ['droid'],
    args: ['exec', '--output-format', 'acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'droid exec --output-format acp（CLI >= 0.236）。',
  },
  goose: {
    label: 'Goose',
    executables: ['goose'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'goose acp（CLI >= 1.42）。',
  },
  grok: {
    label: 'Grok CLI',
    executables: ['grok'],
    args: ['agent', 'stdio'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'grok agent stdio。',
  },
  hermes: {
    label: 'Hermes Agent',
    executables: ['hermes'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'hermes acp。',
  },
  junie: {
    label: 'Junie',
    executables: ['junie'],
    args: ['--acp=true'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'junie --acp=true。',
  },
  kilo: {
    label: 'Kilo Code',
    executables: ['kilo', 'kilocode'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'kilo/kilocode acp。',
  },
  kiro: {
    label: 'Kiro',
    executables: ['kiro-cli'],
    args: ['acp', '--agent-engine', 'v3'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'kiro-cli acp --agent-engine v3（CLI >= 3.1）。',
  },
  mimo: {
    label: 'MiMo Code',
    executables: ['mimo'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'mimo acp。',
  },
  minimax: {
    label: 'MiniMax Code',
    executables: ['mcode'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'mcode acp。',
  },
  muse: {
    label: 'Muse Code',
    executables: ['muse'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'muse acp。',
  },
  omp: {
    label: 'omp',
    executables: ['omp'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'omp acp（CLI >= 17.0.5）。',
  },
  opencode: {
    label: 'OpenCode',
    executables: ['opencode', 'opencode-cli'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'opencode/opencode-cli acp（CLI >= 1.19.3）。',
  },
  openhands: {
    label: 'OpenHands CLI',
    executables: ['openhands'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'openhands acp。',
  },
  qoder: {
    label: 'Qoder CLI',
    executables: ['qodercli', 'qoder'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'qodercli/qoder --acp。',
  },
  'qoder-cn': {
    label: 'Qoder CLI CN',
    executables: ['qoderclicn', 'qodercn'],
    args: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'qoderclicn/qodercn --acp（国内版）。',
  },
  stakpak: {
    label: 'Stakpak',
    executables: ['stakpak'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'stakpak acp。',
  },
  vtcode: {
    label: 'VT Code',
    executables: ['vtcode'],
    args: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'vtcode acp。',
  },
  // ---- 纯适配器（部分自带 agent 本体，部分仅本地安装可嗅探）----
  amp: {
    label: 'Amp',
    executables: ['amp-acp'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'amp-acp 适配器（仅本地安装可嗅探）。',
  },
  cortex: {
    label: 'Cortex Code',
    executables: ['cortex'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'cortex 适配器（仅本地安装可嗅探）。',
  },
  corust: {
    label: 'Corust Agent',
    executables: ['corust-agent-acp'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'corust-agent-acp 适配器（仅本地安装可嗅探）。',
  },
  crow: {
    label: 'crow-cli',
    executables: ['crow-cli'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'crow-cli 适配器（仅本地安装可嗅探）。',
  },
  deepagents: {
    label: 'DeepAgents',
    executables: ['deepagents-acp'],
    args: [],
    npxPackage: 'deepagents-acp',
    framing: 'ndjson',
    initialize: 'required',
    notes: 'deepagents-acp 自包含适配器，npx 按需拉起。',
  },
  dimcode: {
    label: 'DimCode',
    executables: ['dimcode', 'dim'],
    args: [],
    npxPackage: 'dimcode',
    npxArgs: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'dimcode/dim acp，npx 按需拉起。',
  },
  dirac: {
    label: 'Dirac',
    executables: ['dirac'],
    args: [],
    npxPackage: 'dirac-cli',
    npxArgs: ['--acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'dirac 自包含适配器，npx -y dirac-cli --acp。',
  },
  'fast-agent': {
    label: 'fast-agent',
    executables: ['fast-agent-acp'],
    args: [],
    uvxPackage: 'fast-agent-acp',
    uvxArgs: ['-x'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'fast-agent-acp 适配器，uvx 按需拉起。',
  },
  glm: {
    label: 'GLM Agent',
    executables: ['glm-acp-agent'],
    args: [],
    npxPackage: 'glm-acp-agent',
    framing: 'ndjson',
    initialize: 'required',
    notes: 'glm-acp-agent 自包含适配器，npx 按需拉起。',
  },
  harn: {
    label: 'Harn',
    executables: ['harn'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'harn 适配器（仅本地安装可嗅探）。',
  },
  kimchi: {
    label: 'Kimchi',
    executables: ['kimchi'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'kimchi 适配器（仅本地安装可嗅探）。',
  },
  minion: {
    label: 'Minion Code',
    executables: ['minion-code'],
    args: [],
    uvxPackage: 'minion-code',
    uvxArgs: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'minion-code 适配器，uvx minion-code acp。',
  },
  nova: {
    label: 'Nova',
    executables: ['nova', 'compass'],
    args: [],
    npxPackage: '@compass-ai/nova',
    npxArgs: ['acp'],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'nova/compass acp，npx -y @compass-ai/nova acp。',
  },
  pi: {
    label: 'Pi',
    executables: ['pi-acp'],
    args: [],
    npxPackage: 'pi-acp',
    framing: 'ndjson',
    initialize: 'required',
    notes: 'pi-acp 自包含适配器，npx 按需拉起。',
  },
  poolside: {
    label: 'Poolside',
    executables: ['pool', 'pool-darwin-arm64', 'pool-darwin-amd64', 'pool-linux-arm64', 'pool-linux-amd64', 'pool-windows-arm64', 'pool-windows-amd64'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'pool 适配器（仅本地安装可嗅探）。',
  },
  sigit: {
    label: 'siGit Code',
    executables: ['sigit', 'sigit-linux-arm64', 'sigit-linux-amd64', 'sigit-win-arm64', 'sigit-win-amd64'],
    args: [],
    npxPackage: '@smbcloud/sigit',
    framing: 'ndjson',
    initialize: 'required',
    notes: 'sigit 适配器，npx -y @smbcloud/sigit。',
  },
  vibe: {
    label: 'Mistral Vibe',
    executables: ['vibe-acp'],
    args: [],
    framing: 'ndjson',
    initialize: 'required',
    notes: 'vibe-acp 适配器（仅本地安装可嗅探）。',
  },
}

/** Windows PATHEXT entries Node can actually spawn (never .ps1/.vbs). */
const WINDOWS_RUNNABLE_EXTS = ['', '.com', '.exe', '.cmd', '.bat']

/**
 * Resolve an executable name against a PATH list. Accepts dependency
 * injection (pathEnv/pathExt/exists) so tests stay deterministic.
 * @returns Absolute path, or null when not found.
 */
export function scanPathForExecutable(name, options = {}) {
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  if (typeof name !== 'string' || name.trim() === '') return null
  const trimmed = name.trim()
  const hasDir = isAbsolute(trimmed) || trimmed.includes('/') || (platform === 'win32' && trimmed.includes('\\'))
  // Windows: a bare extensionless hit (npm also writes bash shims without
  // an extension) cannot be spawned by Node — only .com/.exe/.cmd/.bat.
  const candidates = hasDir ? [trimmed] : platform === 'win32'
    ? (/\.[a-z0-9]+$/i.test(trimmed) ? [trimmed] : WINDOWS_RUNNABLE_EXTS.filter(ext => ext !== '').map(ext => `${trimmed}${ext}`))
    : [trimmed]
  const pathEnv = options.pathEnv ?? process.env.PATH ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const dirs = pathEnv.split(delimiter).map(dir => dir.trim()).filter(dir => dir !== '')
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = hasDir ? candidate : join(dir, candidate)
      try { if (exists(full)) return full } catch { /* unreadable dir entry */ }
    }
    if (hasDir) break
  }
  return null
}

/**
 * Resolve an npm .cmd/.bat shim (e.g. claude.cmd) to the node_modules JS
 * entry it wraps, for adapters that spawn the path without a shell.
 * @returns The underlying script path when found and existing, else null.
 */
export function resolveBatchShimTarget(shimPath, options = {}) {
  const readFileSyncFn = options.readFileSync ?? readFileSync
  const exists = options.exists ?? existsSync
  try {
    const text = readFileSyncFn(shimPath, 'utf8')
    // npm shims exec either a node JS entry (node … "%dp0%\node_modules\…\cli.js")
    // or a native binary straight out of node_modules (claude → bin/claude.exe).
    // Capture the first node_modules-scoped runnable target either way — the
    // program token in front of it may be node, %_prog%, or nothing.
    const match = /([^"\s&|]+node_modules[^"\s&|]+\.(?:exe|cjs|mjs|js|cmd|bat))/i.exec(text)
    if (match === null) return null
    let target = match[1]
      .replace(/%~dp0/gi, `${dirname(shimPath)}\\`)
      .replace(/%dp0%/gi, dirname(shimPath))
    // Shim text builds paths as <dir>\ + \relative (Windows tolerates the
    // doubled separator; the exists() probe should not care). UNC (\\server)
    // prefixes are left untouched.
    if (!target.startsWith('\\\\')) target = target.replace(/\\{2,}/g, '\\')
    // join() never resets to an absolute path (unlike resolve()) — a target
    // already rooted (\npm\… or C:\…) must not get dirname prepended again.
    const rooted = /^[a-z]:/i.test(target) || target.startsWith('\\') || target.startsWith('/')
    if (!rooted) target = join(dirname(shimPath), target)
    return exists(target) ? target : null
  } catch {
    return null
  }
}

/**
 * Which preset backs a configured entry: the explicit `preset` field when
 * valid, else the entry id when it names a preset, else null.
 */
export function presetNameOf(entry, presets = ACP_AGENT_PRESETS) {
  if (entry === null || typeof entry !== 'object') return null
  const explicit = typeof entry.preset === 'string' ? entry.preset.trim() : ''
  if (explicit !== '') return Object.hasOwn(presets, explicit) ? explicit : null
  const id = typeof entry.id === 'string' ? entry.id.trim() : ''
  return id !== '' && Object.hasOwn(presets, id) ? id : null
}

/**
 * Sniff whether a preset is usable on this machine — the gate that decides
 * whether the hub shows the agent at all (absent → silent, no backend row):
 *   - adapter/agent executable on PATH → usable as-is (the ONLY sniff signal);
 *   - everything else stays silent: a runner being available (npx/uvx could
 *     download the package) does not count — unprobed placeholder backends
 *     would otherwise litter the picker with red "unavailable" badges. Users
 *     opt into not-installed agents with an explicit acpAgents entry, whose
 *     launch still falls back to the npx/uvx runner.
 * @returns A resolved launch plan, or null when the preset stays silent.
 */
export function sniffPreset(preset, options = {}) {
  if (preset === null || preset === undefined || typeof preset !== 'object') return null
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const find = name => scanPathForExecutable(name, { platform, pathEnv: options.pathEnv, pathExt: options.pathExt, exists })
  const adapter = (Array.isArray(preset.executables) ? preset.executables : []).map(find).find(hit => hit !== null) ?? null
  // The sniff scan found the adapter on PATH — label the plan source "path"
  // (resolveAcpAgentEntry would otherwise report the neutral "entry").
  if (adapter !== null) {
    const plan = resolveAcpAgentEntry({ command: adapter }, preset, options)
    return plan !== null ? { ...plan, source: 'path' } : null
  }
  // Strict local-presence sniffing: a runner being available (npx/uvx could
  // download the package on demand) does NOT count — otherwise every npm
  // machine surfaces deepagents/glm/pi/… as backends that cannot probe until a
  // download succeeds, painting the picker with red "unavailable" badges.
  // Runner fallback stays available for explicit acpAgents entries.
  return null
}

/**
 * Preset metadata for the settings UI: identity + the launch fields the
 * editor autofills when the user picks a preset (no functions inside).
 */
export function presetSummaries(presets = ACP_AGENT_PRESETS) {
  return Object.entries(presets).map(([id, preset]) => ({
    id,
    label: preset.label ?? id,
    ...(Array.isArray(preset.args) ? { args: preset.args.slice() } : {}),
    ...(preset.framing !== undefined ? { framing: preset.framing } : {}),
    ...(preset.initialize !== undefined ? { initialize: preset.initialize } : {}),
    ...(preset.initializeTimeoutMs !== undefined ? { initializeTimeoutMs: preset.initializeTimeoutMs } : {}),
    ...(preset.contextWindow !== undefined ? { contextWindow: preset.contextWindow } : {}),
    notes: preset.notes ?? '',
  }))
}

/**
 * Resolve one configured `acpAgents` entry against its preset into a launch
 * plan. Entry `command`/`args` win verbatim when set; otherwise preset
 * executables are searched on PATH, then the preset's npx package runs via
 * a resolved npx binary (`npx -y <pkg>`). When the preset declares a native
 * CLI env var and that CLI exists on PATH, the resolved path is exported to
 * the child process env so adapters find the locally installed CLI.
 * @returns {command,args,env,source,framing,initialize,...} or null when
 *   nothing resolvable exists (caller keeps its current behavior).
 */
export function resolveAcpAgentEntry(entry, preset, options = {}) {
  if (preset === null || preset === undefined || typeof preset !== 'object') return null
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const find = name => scanPathForExecutable(name, { platform, pathEnv: options.pathEnv, pathExt: options.pathExt, exists })

  let command = typeof entry.command === 'string' && entry.command.trim() !== '' ? entry.command.trim() : null
  let source = command !== null ? 'entry' : null
  const args = Array.isArray(entry.args) && entry.args.length > 0 ? entry.args.slice() : (preset.args ?? []).slice()

  if (command === null) {
    for (const name of Array.isArray(preset.executables) ? preset.executables : []) {
      const hit = find(name)
      if (hit !== null) { command = hit; source = 'path'; break }
    }
  }
  if (command === null && typeof preset.npxPackage === 'string' && preset.npxPackage !== '') {
    const npx = find('npx')
    if (npx !== null) {
      command = npx
      // Runner form replaces the native-form args wholesale (a preset like
      // bob carries native args ['acp'] that would corrupt `npx -y pkg acp`);
      // explicit entry args still ride along after the package.
      args.length = 0
      args.push('-y', preset.npxPackage, ...(Array.isArray(preset.npxArgs) ? preset.npxArgs : []), ...(entry.args ?? []))
      source = 'npx'
    }
  }
  if (command === null && typeof preset.uvxPackage === 'string' && preset.uvxPackage !== '') {
    const uvx = find('uvx')
    if (uvx !== null) {
      command = uvx
      args.length = 0
      args.push(preset.uvxPackage, ...(Array.isArray(preset.uvxArgs) ? preset.uvxArgs : []), ...(entry.args ?? []))
      source = 'uvx'
    }
  }
  if (command === null) return null

  // Point companion adapters at the locally installed native CLI.
  const env = { ...(options.extraEnv ?? {}), ...(entry.env && typeof entry.env === 'object' ? entry.env : {}) }
  const envVar = typeof preset.nativeExecutableEnvVar === 'string' ? preset.nativeExecutableEnvVar : ''
  if (envVar !== '' && env[envVar] === undefined) {
    let native = null
    for (const name of Array.isArray(preset.nativeExecutables) ? preset.nativeExecutables : []) {
      const hit = find(name)
      if (hit !== null) { native = hit; break }
    }
    if (native !== null && platform === 'win32' && preset.resolveWindowsBatchShim !== false && /\.(cmd|bat)$/i.test(native)) {
      native = resolveBatchShimTarget(native, { exists, readFileSync: options.readFileSync }) ?? native
    }
    if (native !== null) env[envVar] = native
  }

  return {
    command,
    args,
    env,
    source,
    framing: preset.framing,
    initialize: preset.initialize,
    // Runner-sourced launches pay a cold npx/uvx download on first start.
    ...(preset.initializeTimeoutMs !== undefined || source === 'entry' || source === 'path'
      ? { initializeTimeoutMs: preset.initializeTimeoutMs }
      : { initializeTimeoutMs: 180_000 }),
    ...(preset.contextWindow !== undefined ? { contextWindow: preset.contextWindow } : {}),
  }
}
