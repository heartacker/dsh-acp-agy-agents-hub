# dsh-acp-agy-agents-hub

DeepSeek Harness (DSH) 统一 agent 桥插件：**一个项目同时支持 ACP 协议与 agy 直连**，并带 composer 级 **agent 选择器**——脸是 DSH 的脸（原生卡片 / 审批 / 渲染 / 模型选择器），心是 AGY 的心（引擎完全跑在 agy 上），能力对齐并超出 AionUi/AionCore 的桥接层。

前身 `dsh-antigravity-bridge`（`@local/dsh-antigravity`），改名并扩展而来；prefs / 会话映射文件自动从旧文件迁移。

## 两个后端

| | direct（直连） | acp（ACP 协议） |
| --- | --- | --- |
| 进程模型 | 每轮一个 `agy -p` 进程 | 一个常驻 `agy acp --stdio` 进程 |
| LLM Provider | `antigravity` | `antigravity-acp` |
| 流式输出 | 回合结束一次性 | `agent_message_chunk` 实时 text-delta |
| 工具进度 | reasoning 折叠块（事后） | `tool_call/_update` 实时进 reasoning |
| 权限门控 | PreToolUse hook → DSH 审批 | `session/request_permission` → DSH 审批 |
| 上下文用量 | 无 | `usage_update {used,size}`（1M 窗口） |
| 会话模式 | accept-edits / auto / plan | default / accept-edits / auto / plan |
| 模型 id | 完整 id（含 effort 后缀） | `session/set_model`（完整 id，同上） |
| 独有能力 | `--json-schema` 结构化输出、项目/工作区参数 | 斜杠命令清单、会话标题、tier 信息 |

两后端共享 `~/.dsh/agent-hub-prefs.json` 偏好（backend / model / mode / effort）与 `~/.dsh/agent-hub-sessions.json` 会话映射（自动迁移旧 `antigravity-*.json`）。

## Agent 选择器（composer 左侧）

`conversation.input.left` 槽位上的 **AGY 胶囊按钮**：

- 点开下拉：两个后端各自的模型列表（直连 = `agy models` TSV；ACP = `session/new` 目录）+ 模式 chips
- **点模型 = 一键切换**：`POST /agent-hub/select` → 宿主调 `sessionController.selectModel({sessionId, provider, model})`，当前会话的下一轮立即路由到该后端；同时持久化为默认
- 点模式 chip = 保存为该后端默认模式（ACP 会话实时 `session/set_mode`）
- 模型也照常出现在 **DSH 原生模型选择器**（两个 provider 组：Antigravity / Antigravity ACP）
- `/agy backend [direct|acp]` 命令行切换默认后端

## 提供的工具（模型面，全部保留）

| 工具 | 作用 |
| --- | --- |
| `antigravity` | 跑一轮 agy agent（直连后端，无头 print 模式）。返回最终回复、agy conversation_id（传回即可续聊）、token 用量、逐步摘要（含工具参数 / 错误 / 耗时）、被阻断步骤列表 |
| `antigravity_models` | 列出本机 agy 可用模型（完整 id 含 effort 后缀，可直接作 `model` 参数） |
| `antigravity_conversations` | 列出 agy 已保存会话（id 可作 `conversation_id` 续聊） |
| `antigravity_usage` | 查询账号配额（各模型家族的周/五小时限额、剩余百分比、重置时间） |
| `antigravity_mcp` | 列出 agy 配置的 MCP 服务器（名称 / 类型 / 状态 / 命令） |
| `antigravity_conversation_compact` | 预览或执行 agy 会话压缩（默认 dry-run；原件保留为备份，支持 undo） |

## ACP 运行时（acp.js）

全部 wire 形状经真机探针验证（Antigravity ACP Server 1.5.22），容错解析应对 agy 自升级：

```mermaid
sequenceDiagram
    participant DSH as DSH 宿主 (LLM 适配器 antigravity-acp)
    participant RT as AcpRuntime (acp.js)
    participant AGY as agy acp --stdio

    DSH->>RT: session(key=DSH sessionId, cwd)
    RT->>AGY: session/new {cwd, mcpServers:[]}
    AGY-->>RT: {sessionId, models, modes, configOptions}
    DSH->>RT: applyConfig (set_model / set_mode)
    loop 每轮
        DSH->>RT: prompt(key, text)
        RT->>AGY: session/prompt {sessionId, prompt}
        AGY-->>RT: session/update: tool_call / tool_call_update / usage_update
        AGY->>RT: session/request_permission (工具需要授权时)
        RT->>DSH: ctx.approval.request → DSH 审批卡
        DSH-->>RT: allowed-once / rejected
        RT-->>AGY: {outcome: selected option} / {outcome: cancelled}
        AGY-->>RT: session/update: agent_message_chunk (实时文本)
        AGY-->>RT: 响应 {stopReason, usage}
        RT-->>DSH: text-delta / reasoning / usage / finish
    end
```

实测确认的协议要点（与 ACP 规范的差异处已按实际实现处理）：

- 帧：LSP 风格 `Content-Length: N\r\n\r\n{json}`（双向）
- `initialize` → protocolVersion 1、loadSession、promptCapabilities.image、authMethods
- `session/new` → `models.availableModels`（20 个，完整 id）、`modes`（含 `default`）、`configOptions`（model / thought_level / mode）、`_meta.antigravity.tier`
- **无独立 stop 通知**：`stopReason` 在 `session/prompt` 响应里（`end_turn` / `cancelled` / …）+ 六项 token 用量
- `agent_message_chunk.content` 是**单个对象**（规范说数组）→ 容错两者
- `session/request_permission` 的 `params.options` 是**扁平数组**（规范是嵌套），选项带 `optionId`/`kind: allow_once|reject_once`，请求 id 是字符串；回答须**原样回显选项对象**
- `session/list` 可列历史会话；`session/cancel` 通知用于中止

## 权限门控（permissions: ask）

- **直连后端**：PreToolUse hook（`<workspace>/.agents/hooks.json` 临时注册，回合结束字节级还原）→ 回环 HTTP → `ctx.approval.request` → DSH 审批卡；拒绝 reason 传回 agy 模型
- **ACP 后端**：`session/request_permission` → 同一条 `ctx.approval.request` 链；allowed-once → 回显 allow 选项，其余 → cancelled（agy 按拒绝处理，rawOutput 含“不得绕过”模型提示）
- `permissions: skip`（改配置）= 两后端全放行

## 宿主 web 路由（客户端半使用）

| 路由 | 作用 |
| --- | --- |
| `GET /agent-hub/agents` | 双后端目录（模型 + 模式 + 可用性）+ prefs |
| `POST /agent-hub/select` | `{sessionId, backend, model, mode}` → 切当前会话模型 + 持久化 |
| `POST /agent-hub/prefs` | 更新默认偏好 |
| `GET /agent-hub/state` / `/agent-hub/models` / `/agent-hub/progress` | 状态 / 直连模型表 / 工具卡实时进度 |

## 前置条件

- 本机安装 Antigravity CLI 且已登录：`agy` 在 PATH 上（安装后 DSH 重启生效）
- ACP 后端需要 `agy acp` 子命令（1.5.x 自带）

## 安装

### 方式一：通过 DSH CLI 安装（GitHub / npm）

```sh
# 从 GitHub 安装
dsh plugin add github:heartacker/dsh-acp-agy-agents-hub

# 或发布到 npm 后：
dsh plugin add dsh-acp-agy-agents-hub
```

### 方式二：本地开发 link 安装

1. 本目录放入工作区，然后在目标 profile（`~/.dsh/profiles/desktop` 或 `web`）的 `package.json`：
   - `dsh.profile.bundles` 加 `"dsh-acp-agy-agents-hub"`
   - `dependencies` 加 `"dsh-acp-agy-agents-hub": "link:<本目录绝对路径>"`
2. 在 profile 目录执行 pnpm install（用 DSH 自带 runtime 的 pnpm）
3. 重启 DSH（或等 Loader 实时重载）

## 配置（profile patch 里该行 config）

```yaml
- id: tool-agent-hub
  name: 'dsh-acp-agy-agents-hub'
  config:
    cli: agy            # agy 可执行文件，可写绝对路径
    printTimeout: 1h    # 直连后端单轮 --print-timeout（Go duration 语法）
    toolTimeoutMs: 900000   # DSH 工具调用超时
    maxOutputChars: 100000  # 回复文本截断上限
    permissions: ask    # ask = 每个 agy 工具调用走 DSH 审批；skip（默认）= 全放行
```

## 测试

- `.dsh-debug/probe-agy-acp*.mjs`：ACP wire 协议真机探针（帧格式 / initialize / session/new / set_model / set_mode / prompt 流 / request_permission / session/list）
- `.dsh-debug/test-antigravity.mjs`：直连后端单元测试（真实抓包帧）
- `.dsh-debug/test-antigravity-apply.mjs`：直连端到端干跑（stub 审批链）

## DSH ↔ ACP 能力映射（研究结论）

| DSH 能力 | 映射方式 | 状态 |
| --- | --- | --- |
| 权限管理（审批卡） | ACP `session/request_permission` → DSH `ctx.approval.request`；`permissions: skip` 时自动放行 | ✅ 双向打通 |
| 模型选择 | 大胶囊/模型选择器 → `session/set_model`（目录来自 `session/new`）；右侧原生选择器按接管者隔离 | ✅ |
| 执行模式 | 大胶囊模式 chips → `session/set_mode`（default/accept-edits/auto/plan；copilot 为 agent/plan/autopilot） | ✅ |
| 斜杠命令 | agy 经 `available_commands_update` 推送 → `/agy commands` + 大胶囊弹层"斜杠命令"区（点击复制） | ✅ 只读透出 |
| 提示词引导 | ① 配置 `guidance`：注入每个【新建】外部会话的首个 prompt（ACP 无 system-prompt 字段，以首帧指令块实现；各 acpAgents 可覆盖）② agy 原生读工作区 `AGENTS.md` ③ copilot 原生读 `.github/copilot-instructions.md` | ✅ 互补三层 |
| 上下文用量 | `usage_update {used,size}` → reasoning 区 `[context used/size]` | ✅ |
| **ask-user 提问** | **ACP 协议无此机制**（只有 request_permission），外部 agent 无法触发 DSH 提问卡；其内部澄清只能靠 agent 自身多轮文本 | ❌ 协议限制 |
| /usage 配额 | 仅 agy：`/agy usage`（`agy usage` CLI）；copilot 等无 ACP 配额接口 | ⚠️ agy 专属 |
| DSH 工具/Skill 目录 | 不透传（外部 agent 自带工具集）；显式 `/技能名` 调用的正文会随消息合并带给外部 agent | 按设计 |

## 会话恢复（resume）

- **大胶囊 AGY 弹层 → "agy 会话"区**：列出 agy 历史会话（ACP `session/list`，带 cwd；ACP 不可用时回退 `agy conversations list`），**当前工作区的会话排前并带"本工作区"徽标**，点击即绑定；"⟳ 恢复最近 (agy -c)" 一键恢复最近一条
- **`/agy resume [id]`**：不带 id = 恢复最近一条（等价 `agy -c`）；直连后端下一轮走 `--conversation`，ACP 后端下一轮走 `session/load`
- 恢复的会话不注入 guidance、不注入 DSH 历史摘要（保留 agy 原上下文）

## 切换时的上下文与提示词注入行为

- **切到已有绑定的 agent**：只发送自该 agent 上次发言以来的新消息（末尾连续 user 消息合并，DSH 注入的 `Time sampled...` 等元信息帧不再吞掉真实输入）
- **切到新 agent / 新建绑定**：注入 `[Prior conversation context]` 近期历史摘要
- **中途切走再切回**：期间发生在其他 agent 上的对话以 `[Turns on another agent since last message]` 补入
- **DSH 系统提示词/技能目录**：不注入外部 agent（它们有自己的工具体系）；新会话的 guidance 配置例外（见上表）

## 已知边界

- ACP 后端下 agy 是完整 agent 而非裸 LLM：DSH 侧工具 schema 不透传（agy 用自己的工具）
- **图像透传**：ACP 后端把最后一条用户消息的图片经 `attachments.readImageRequest` 读出字节，作为 ACP `image` ContentBlock（base64）直传（agy 声明 `promptCapabilities.image`，已用红图视觉往返实测）；字节不可用时退化为宿主路径文本。直连后端（print 模式无图像通道）始终用路径文本提示 agy 自行读取
- 辅助 purpose（标题/摘要）在 ACP 后端走独立 plan-mode 会话（`dsh-agent-hub:aux`），仍有 token 成本
- ACP 进程崩溃后自动重启，会话注册表清空（agy 磁盘会话仍在；`session/load` 重连是后续增强）
- `--remote-agent` / `--remote-control`、`agy update` 等进程级/远端能力未接入
- 其他 ACP agent（如 GitHub Copilot CLI 的 `copilot --acp`，已实测可用但用 **NDJSON 帧**而非 LSP 帧）接入需要帧格式自适应 + 配置化注册表，是下一步增强
