# dsh-acp-agy-agents-hub

> **DeepSeek Harness (DSH) 的统一 Agent 接管层** —— 一个插件，让本机任意 ACP 协议 Agent（Google Antigravity、GitHub Copilot CLI…）与 agy 直连同时入驻 DSH：脸是 DSH 的脸（原生卡片 / 审批 / 渲染 / 模型选择器），心是外部 Agent 的心（引擎完全跑在 agy / copilot 上）。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![DSH Plugin](https://img.shields.io/badge/DSH-plugin-brightgreen)](https://github.com/heartacker/dsh-acp-agy-agents-hub)
[![ACP](https://img.shields.io/badge/protocol-ACP-1.0-orange)](https://agentclientprotocol.com)

## 为什么需要它

DSH 原生模型很强，但你本机可能已经装好了更强的 Agent 引擎——Antigravity（agy）、GitHub Copilot CLI……它们有自己的工具、上下文管理、权限体系。**在此之前，想在 DSH 里用它们，要么开终端切窗口，要么忍受简陋的协议桥。**

这个插件把"接管"做成了一等公民：

- 🎛️ **一个会话同一时间只被一个引擎接管**，点一下大胶囊即切换（DSH 原生 / AGY / Copilot / 任意配置的 ACP Agent）
- 🔀 **切换不丢上下文**：切走再切回，中间的对话自动接力；首次接手自动注入近期历史摘要
- 🧠 **外部会话可恢复**：从 DSH 里直接续聊 agy 命令行的历史会话（等价 `agy -c`），按工作区过滤；绑定即打勾确认，并可回放该会话的完整历史（用户消息 / 思考链 / 工具调用 / 回复）
- ⚡ **流式体验完整透传**：正文、思考链（thought）、plan、工具进度、上下文用量全部实时流式
- 🛡️ **权限映射到 DSH 审批卡**：外部 Agent 的每个工具调用都走 DSH 原生审批链（或一键全放行）
- 🗣️ **外部 Agent 的斜杠命令直接绑定为 DSH 原生命令**：自动补全、带描述、免前缀直达
- 🖼️ **图片透传**：ACP 通道原生 base64 图片直传（视觉往返实测）
- ♻️ **进程自治**：常驻 ACP 进程空闲 10 分钟自动回收，下次发消息自动拉起并 `session/load` 无缝续接

## 🙏 打赏

> [!TIP]
> 开源靠爱发电，也可以靠投喂 —— 一点 token、一杯咖啡，都会变成下一行代码。

| ⚡ 买点 token · 让 AI 写得更 6 | ☕ 请喝杯咖啡 · 给作者提提神 | 🌟 GitHub Sponsors |
| :---: | :---: | :---: |
| ![微信收款码 · 给 AI 买 token](docs/sponsor-wechat.png) | ![支付宝收款码 · 请作者喝咖啡](docs/sponsor-alipay.png) | ![GitHub Sponsors](docs/sponsor-qr.png) |
| 微信扫一扫 | 支付宝扫一扫 | 访问 [sponsors/heartacker](https://github.com/sponsors/heartacker) |

## 大胶囊：当前窗口由谁接管

composer 左侧的分段式胶囊，**亮谁就是谁在接管**（严格跟随当前会话的真实状态，双向同步）：

```text
╭────────────────────────────────────────────╮
│ [ DSH ]   [ ● AGY ▾ ]   [ Copilot ]        │
╰────────────────────────────────────────────╯
```

- **空闲时点击任意小胶囊** → 立即切换接管者（自动沿用该引擎上次的模型）
- **运行中点击** → 弹出确认框（"正在运行，是否强行中断并切换？"）
- **被外部 Agent 接管时**大胶囊边框染主题色，一眼可辨
- **窄屏自动折叠**：composer 卡片宽度 ≤560px（手机、窄分栏，与宿主同一断点）时，
  分段胶囊折叠为「当前接管者」单按钮，点按弹出接管者列表再选择，不再被挤压
- 点**已激活**的小胶囊展开详情面板：
  - 模型选择不在面板内：**统一用右侧原生模型选择器**（自动隔离为当前接管者的模型，绝不串台）
  - 执行模式 chips（agy: default/accept-edits/auto/plan；copilot: Agent/Plan/Autopilot）
  - AGY 专属：**协议切换**（ACP 推荐 / 直连 CLI）、**agy 历史会话恢复列表**（带"本工作区"徽标 + `⟳ 恢复最近 (agy -c)`；点击即绑定并立即打勾 ✓ 已绑定，每行右侧「史」按钮可查看历史回放，恢复成功后自动弹出完整对话记录）
  - **斜杠命令区**（该 Agent 推送的命令，已绑定为原生命令，点击复制）
  - **重置上下文**按钮（等价 `/agy reset`）
- **右侧模型选择器自动隔离**：DSH 接管只看原生模型，AGY 接管只看 AGY 模型，绝不串台

## 新建会话页：徽标移到标题上方

客户端半会注入少量样式，把宿主新建会话页（EmptyHero）的鲸鱼徽标从「标题同行左侧」
移到「标题上方居中」（44px）。选择器按宿主 CSS modules 编译产物的语义后缀匹配
（[class$="_fishHitbox"]），宿主升级更换哈希前缀也不受影响；想恢复宿主默认布局
（徽标与标题同行），删除 client.js 样式表末尾「新建会话 hero」一段即可。

## 架构

```mermaid
flowchart LR
    subgraph DSH["DSH 宿主"]
        UI["Web GUI<br/>大胶囊 / 审批卡 / 模型选择器"] --> HUB["dsh-acp-agy-agents-hub<br/>(index.js)"]
    end
    subgraph HUBL["接管层"]
        HUB --> BIND["会话绑定表<br/>agent-hub-bindings.json"]
        HUB --> CMD["斜杠命令动态绑定"]
        HUB --> GUIDE["guidance 首帧注入"]
    end
    subgraph RT["AcpRuntime 多实例 (acp.js)"]
        BIND --> AGY["antigravity-acp<br/>agy acp --stdio (LSP 帧)"]
        BIND --> CP["acp-copilot<br/>copilot.cmd --acp (NDJSON 帧)"]
        BIND --> DIR["antigravity 直连<br/>agy -p 每轮一进程"]
    end
    AGY --> G[("agy 磁盘会话<br/>session/list · session/load")]
    CP --> C[("GitHub Copilot")]
    DIR --> G
```

两个后端共享 `~/.dsh/agent-hub-prefs.json`（偏好）与 `~/.dsh/agent-hub-bindings.json`（每会话绑定），旧 `antigravity-*.json` 自动迁移。

## DSH ↔ ACP 能力映射

| DSH 能力 | 映射方式 | 状态 |
| --- | --- | --- |
| 权限管理（审批卡） | ACP `session/request_permission` → DSH `ctx.approval.request`；`permissions: skip` 时自动放行 | ✅ |
| 模型选择 | 大胶囊/选择器 → `session/set_model`；右侧选择器按接管者隔离 | ✅ |
| 执行模式 | 模式 chips → `session/set_mode` | ✅ |
| 斜杠命令 | `available_commands_update` → **动态注册为 DSH 原生命令**（自动补全 + 描述 + owner 守卫） | ✅ |
| 提示词引导 | `guidance` 配置注入新会话首帧 + agy 原生 `AGENTS.md` + copilot 原生 `.github/copilot-instructions.md` | ✅ 三层互补 |
| 上下文用量 | `usage_update` → reasoning 区 `[context used/size]`（每轮终值必现） | ✅ |
| 会话恢复 | `session/list`（带 cwd）→ 选择器；`session/load` / `--conversation` 续接 | ✅ |
| **ask-user 提问卡** | ACP 协议无此机制（仅 request_permission），无法实现 | ❌ 协议限制 |
| 配额 /usage | 仅 agy（`/agy usage`）；copilot 等无 ACP 配额接口 | ⚠️ agy 专属 |

## 安装

### 方式一：DSH CLI（推荐）

```sh
dsh plugin add github:heartacker/dsh-acp-agy-agents-hub
# 或发布到 npm 后：
dsh plugin add dsh-acp-agy-agents-hub
```

### 方式二：本地开发 link

1. 目标 profile（`~/.dsh/profiles/desktop` 或 `web`）的 `package.json`：
   - `dsh.profile.bundles` 加 `"dsh-acp-agy-agents-hub"`
   - `dependencies` 加 `"dsh-acp-agy-agents-hub": "link:<本目录绝对路径>"`
2. profile 目录执行 pnpm install（用 DSH 自带 runtime 的 pnpm）
3. 重启 DSH（或修改 profile 的 `cordis.patch.yml` 内容触发 Loader 热重载——注意：必须真实修改内容，仅触摸 mtime 无效）

## 配置

```yaml
- id: tool-agent-hub
  name: 'dsh-acp-agy-agents-hub'
  config:
    cli: agy                # agy 可执行文件（可写绝对路径）
    printTimeout: 1h        # 直连后端单轮超时（Go duration 语法）
    toolTimeoutMs: 900000   # DSH 工具调用超时
    maxOutputChars: 100000  # 回复文本截断上限
    permissions: skip       # ask = 外部工具调用走 DSH 审批卡；skip = 全放行
    bindSlashCommands: true # 外部 agent 斜杠命令绑定为 DSH 原生命令（默认开）
    probeOnStart: false     # true = 启动 2 秒后后台探测全部后端（老自动识别）；默认懒加载
    guidance: ''            # 提示词引导：注入每个新建外部会话的首个 prompt
    acpAgents:              # 额外 ACP stdio agent（每项一个常驻运行时 + provider）
      # 内置预设（agents.js）：id 命中 codex/claude/copilot/gemini/qwen/kimi 时
      # command 都可以省 —— 启动时按 PATH → 官方 npx 适配器 自动解析，
      # 并注入本地 CLI 环境变量（CLAUDE_CODE_EXECUTABLE / CODEX_PATH）。
      - id: copilot           # 预设：copilot --acp（NDJSON + best-effort 自动带上）
      - id: claude            # 预设：claude-agent-acp / claude-code-acp 适配器
      - id: codex             # 预设：codex-acp 适配器（CODEX_PATH 指本地 codex）
      # 自定义 agent 仍然全手写：
      - id: myagent
        label: My Agent
        command: myagent.cmd
        args: ['--acp']
        framing: ndjson          # ACP 规范帧；agy acp 走 lsp Content-Length（预设已带）
        initialize: required
        # env: { MY_VAR: 'x' }    # 额外子进程环境变量
        # guidance: '...'        # 覆盖全局 guidance
```

## 内置预设与嗅探（acpSniff）

`agents.js` 内置 **48 个 ACP 预设**（对齐 Octopus Catalog 的全部 ACP agent，agy 已由 `antigravity-acp` 内置故不在预设内）。apply() 时扫描 PATH 做嗅探：

- **嗅探到 → 自动挂载并出现在接管列表**：仅当适配器/agent 可执行文件真实存在于 PATH（本地已安装）。
- **没嗅探到 → 静默**：不出现在后端列表、不报错（仅一条 info 汇总）。仅有 npx/uvx runner（包本体未装）不算嗅探到 —— 否则每台 npm 机器都会显示一排拉不起来的占位后端；想用未安装的包，显式加一条 `acpAgents` 条目（启动时 npx/uvx 按需拉包，initialize 超时放宽 180s）。
- 显式 `acpAgents` 条目同 id 时优先，预设不再重复嗅探；设置中心「嗅探内置预设 agent」开关（`acpSniff`，默认开）可整体关闭。
- 预设保证"能启动、能会话、能权限/命令采集"；各 CLI 的方言级 quirks（如 gemini 工具名编码在 toolCallId）由 acp.js 的容错解析尽力兜住，特化适配按需再补。


## 设置中心：Agent Hub 分区

DSH 设置面板新增一级分区 **Agent Hub**（同时出现在「插件」页的本 bundle 行上）：

- **接管后端**：各后端可用状态 + 模型数 + **⟳ 立即嗅探**（等价胶囊中键刷新，主动拉起 agy 探测目录并写盘）；
- **默认接管**：新会话外部 Agent 的默认后端（direct / antigravity-acp / acp-*）；
- **运行偏好**：权限模式（skip/ask）、启动预热开关、**嗅探内置预设 agent（acpSniff）**、斜杠命令绑定、agy 可执行文件、超时与截断上限、guidance —— 保存即写回 profile 行配置（configEditor），插件自动重载生效；
- **额外 ACP 后端（acpAgents）**：条目增删改（id / label / **preset** / command / args / framing / initialize / contextWindow），与其他偏好一起经 configEditor 写回并重载，校验规则与启动时一致（严格模式：非法条目直接报错，不静默丢弃）。选 preset 后 command 可留空（自动解析并预填 framing/initialize），id 即预设名时也可不选。`contextWindow`（正整数，默认 262144）供 DSH 模型切换时的上下文压缩计算容量，缺失时 acp-* 切换会报 MODEL_SWITCH_COMPACTION_FAILED。

目录探测是**懒加载**的（`probeOnStart: false` 默认）：只有主动嗅探、切换接管者或调用 antigravity_* 工具时才拉起 agy 进程；探测结果变化会发布 `llm/models-updated`，右侧模型选择器自动补全，无需重启。这样也顺带避免 Windows 上 agy 自身子进程弹出黑色控制台窗口的骚扰。

兼容性：已在 DSH NEXT（0.3.0-rc.3）上核实——rc.1→rc.3 升级指南无一触及本插件的接口面，`settings.section` 契约未变，插件与设置分区正常运行。

## 斜杠命令

| 命令 | 作用 |
| --- | --- |
| `/agy <prompt>` | 直接把指令发给本机 agy（自动续聊当前会话；DSH 保持会话所有权，结果回帖） |
| 会话历史过滤 | AGY 面板默认"只看外部会话"——DSH 自己派发/接管/绑定产生的 agy 会话被滤掉（可勾选显示，带 DSH 徽标） |
| `/<acpAgentId> <task>` | 派发任务到任意配置的 ACP agent（如 `/copilot <task>`），结果回帖，不接管会话 |
| `/agy models` | 列出 agy 可用模型 |
| `/agy usage` | 查看 Antigravity 账号配额 |
| `/agy status` | 当前会话的绑定与配置 |
| `/agy commands` | 列出本会话采集到的外部斜杠命令 |
| `/agy resume [id]` | 恢复 agy 历史会话（不带 id = 最近一条，等价 `agy -c`） |
| `/agy reset` | 清除续聊绑定（下次开新会话） |
| `/agy backend [值]` | 查看/设置默认后端 |
| `/<外部命令>` | **外部 Agent 推送的命令直接可用**（如 copilot 接管时 `/compact`、`/plan`），自动补全带描述，处理器自动校验接管状态 |

## 提供的模型面工具

| 工具 | 作用 |
| --- | --- |
| `antigravity` | 跑一轮 agy agent（直连后端，无头 print 模式），返回回复 / conversation_id / 用量 / 逐步摘要 |
| `antigravity_models` | 本机 agy 可用模型（完整 id 含 effort 后缀） |
| `antigravity_conversations` | agy 已保存会话（id 可续聊） |
| `antigravity_usage` | 账号配额（周/五小时限额） |
| `antigravity_mcp` | agy 配置的 MCP 服务器 |
| `antigravity_conversation_compact` | 会话压缩（dry-run / 执行 / undo） |

## 切换时的上下文与提示词注入

- **切回已有绑定的 Agent**：只发送它上次发言以来的新消息（末尾连续 user 消息合并；DSH 注入的 `Time sampled...` 元信息帧不再吞掉真实输入）
- **切到新 Agent**：注入 `[Prior conversation context]` 近期历史摘要 + guidance（若配置）
- **中途切走再切回**：期间发生在其他 Agent 上的对话以 `[Turns on another agent]` 补入，不断片
- **DSH 系统提示词 / 技能目录**：不注入外部 Agent（它们有自己的工具体系）；显式 `/技能名` 调用的正文会随消息带给外部 Agent
- **恢复的历史会话**：不注入 guidance、不注入历史摘要（保留 agy 原上下文）

## 权限门控

- **直连后端**：PreToolUse hook（工作区 `.agents/hooks.json` 临时注册，回合结束字节级还原）→ 回环 HTTP → DSH 审批卡；拒绝 reason 传回 agy 模型
- **ACP 后端**：`session/request_permission` → 同一条审批链；allowed-once → 回显 allow 选项，其余 → 按拒绝处理
- `permissions: skip` = 两后端全放行（ACP 自动回 allow）

## ACP 运行时（acp.js）

全部 wire 形状经真机探针验证（Antigravity ACP Server 1.5.x、Copilot CLI 1.0.12x），容错解析应对自升级：

- 帧：LSP 风格 `Content-Length`（agy）/ NDJSON 行帧（copilot），每连接一选
- `initialize`：required（agy）/ best-effort（copilot 初始化慢或不答时超时放行）
- `session/new` → 模型目录 / 模式 / configOptions / tier；`session/load` → 恢复磁盘会话（抑制历史重放帧）
- `session/update`：agent_message_chunk（实时文本）/ agent_thought_chunk（思考链）/ plan / tool_call(_update) / usage_update / available_commands_update（斜杠命令采集）
- `session/request_permission`：扁平 options 数组（与规范的嵌套形状不同），回答原样回显选项对象
- Windows npm 垫片：.cmd/.bat 自动经 `cmd.exe /d /s /c` 启动
- **适配器解析（agents.js 预设）**：command 省略时按 PATH → 官方 npx 包（`npx -y @agentclientprotocol/*`）解析；PATH 扫描只认 Node 可 spawn 的 .com/.exe/.cmd/.bat（跳过 npm 的无扩展名 bash shim）；`CLAUDE_CODE_EXECUTABLE`/`CODEX_PATH` 指向本地 CLI，且按预设把 .cmd shim 解析到 node_modules 内真实目标（claude shim 实为 `bin/claude.exe`）——参照 Octopus 的 catalog/adapter 层
- 空闲 10 分钟自动回收连接；同会话 prompt 串行化；崩溃自动重启

## 斜杠命令作为标准接口

想把外部 agent 当"被使唤的工具"而不是接管者？详见 [docs/slash-command-interface.md](docs/slash-command-interface.md)——以 `/agy <task>`、`/<agentId> <task>` 派发任务、结果回到当前对话、DSH 保持会话所有权的完整规范，以及向 DSH 上游提案斜杠命令接口标准化的建议。

## 测试

- `.dsh-debug/test-agent-hub-acp.mjs`：ACP 真机回归（17 项）
- `.dsh-debug/test-antigravity.mjs`：直连后端单元测试（真实抓包帧）
- `.dsh-debug/test-antigravity-apply.mjs`：apply() 干跑 + web 路由端到端
- `.dsh-debug/test-commands-capture.mjs`：斜杠命令采集与绑定归一化
- `.dsh-debug/test-copilot-acp.mjs`：NDJSON 帧格式 + copilot 真机
- `.dsh-debug/verify-next.mjs`：DSH NEXT 运行时验证（acpAgents 校验器严格/宽松 + `agy models` 真机解析 + `copilot.exe --acp` ACP 真机握手，全部通过）
- `.dsh-debug/render-smoke.mjs`：设置视图冒烟渲染（桩 React 执行 client.js factory，断言注册 + 分区/copilot 条目/后端行渲染，9/9 通过）

## 已知边界

- ACP 后端下外部 Agent 是完整 agent 而非裸 LLM：DSH 侧工具 schema 不透传（外部 Agent 用自己的工具）
- **ask-user 提问卡**：ACP 协议无此机制，外部 Agent 无法触发 DSH 提问
- 辅助 purpose（标题/摘要）走独立 plan-mode 会话（`dsh-agent-hub:aux`），仍有 token 成本
- `--remote-agent` / `--remote-control`、`agy update` 等进程级/远端能力未接入
- 外部斜杠命令与 DSH 已有命令同名时会跳过注册（可用 `bindSlashCommands: false` 整体关闭）

## License

[MIT](LICENSE)
