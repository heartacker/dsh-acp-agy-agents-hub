# 斜杠命令作为标准交互接口（Slash Commands as Interface）

> 本文档回答一个问题：**插件该如何把能力以斜杠命令的形式贡献给 DSH，让用户、模型、其他插件都能以统一的方式调用？**
> 它是 dsh-acp-agy-agents-hub 实践的提炼，也可作为向 DSH 上游提案的生态规范底稿。

## 1. 为什么是斜杠命令

DSH 插件有三条能力出口，各有分工：

| 出口 | 受众 | 适合 |
| --- | --- | --- |
| 模型面工具（`ctx.tools`） | 当前会话的模型 | 模型自主调用的原子操作 |
| UI 槽位（`ctx.slots`） | 浏览器用户 | 常驻可视化组件 |
| **斜杠命令（`ctx.commands`）** | **用户直接键入** | **即用即走的动作与查询** |

斜杠命令的独特价值：**它是用户视角的"函数调用"**——有名字、有参数、有返回值、可自动补全，而且天然穿越会话边界（DSH 原生会话里也能使唤外部 agent）。

## 2. DSH 现有注册契约

```js
ctx.effect(() => ctx.commands.register({
  definitionId: '<plugin-scope>:<command>',   // 命名空间，防冲突
  name: 'agy',                                 // 单 token，用户键入 /agy
  description: 'Run a prompt in agy, or /agy models | usage | status',  // 自动补全提示
  async handler(invocation) {
    // invocation.rawInput  — 命令后的原始文本参数（自行解析）
    // invocation.agent     — { id: sessionId, session: { cwd } }
    // invocation.signal    — AbortSignal（用户取消命令时触发）
    return { kind: 'success', text: '结果文本（Markdown）' }
    // 或  return { kind: 'error', text: '失败原因' }
  },
}))
```

## 3. 规范建议（实践提炼）

### 命名
- 命令名：**单 token、全小写**（DSH 命令名必须是 `^[A-Za-z0-9][A-Za-z0-9_-]*$`）
- `definitionId` 必须带插件作用域前缀（如 `dsh-acp-agy-agents-hub:agy`），注册面用它消歧
- 运行时重名：**让位而非报错**（try/catch skip），生态里先到先得

### 自描述
每个命令族至少提供 `help` 与 `status` 两个子命令，空参时回显用法——命令行用户的第一直觉。

### 生命周期
- 长任务**必须**尊重 `invocation.signal`；被取消时返回 `{ kind: 'error', text: '已取消' }` 而不是抛异常
- 注册随插件启停清理（`ctx.effect` 返回注销函数）

### 结果
- 纯文本 + Markdown；**末尾附元信息行**（`来源 · 会话 id 摘要 · token 用量`），方便追溯
- 命令不做交互式多轮——那是 ask-user 工具的职责

### 作用域
- **全局命令**：任何会话可用（如 `/agy <task>`、`/agy models`）
- **接管态命令**：仅当某外部 agent 接管会话时有意义（如 copilot 的 `/compact`）——处理器内部校验当前接管者，不匹配时给出提示而非静默失败，description 里注明"XX 接管会话时可用"

### 派发模式（把 agent 当工具使唤）
`/<agentId> <task>` 在该 agent 自己的会话里执行任务、结果回到当前对话，**DSH 保持会话所有权**——不切 provider、不接管、上下文按 DSH 会话续聊。这是"DSH 为主、外部 agent 为仆"的标准形态：

```
/copilot 帮我把 docs/ 下的英文注释翻译成中文并提交 PR 草稿
/agy 用 stream-json 模式跑一遍回归并汇总失败原因
```

## 4. 对 DSH 上游的提案建议

1. **固化契约**：把 invocation/result 的形状作为公开类型导出，避免各插件自行猜
2. **参数补全**：支持 `hint` / 参数 schema，补全候选从"命令名"升级到"命令 + 参数"
3. **流式结果**：长任务允许 `kind: 'progress'` 增量帧，命令边跑边显示
4. **作用域声明**：注册时声明 global / session / takeover-scoped，宿主统一做守卫与灰显
5. **冲突策略文档化**：明确先到先得语义，提供 `dsh commands list` 诊断命令

## 5. 本插件命令面一览

| 命令 | 作用域 | 说明 |
| --- | --- | --- |
| `/agy <task>` | 全局 | 派发任务到 agy（默认后端），结果回帖，DSH 保持所有权 |
| `/agy models \| usage \| status \| backend \| commands \| resume \| reset` | 全局 | agy 管理面 |
| `/<acpAgentId> <task>`（如 `/copilot`） | 全局 | 派发任务到任意配置的 ACP agent |
| `/<外部命令>`（如 `/compact` `/plan`） | 接管态 | 外部 agent 经 `available_commands_update` 推送的命令，绑定后免前缀直达 |
