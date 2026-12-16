# Pair Mode V1：Step 0 接入验证

> **Step 0 结论：可进入 Step 1；暂不启用 Codex 协作工具。** 保留 Loopback Streamable HTTP MCP 方案。Codex 真实 CLI 端到端验收是 Step 2 正式接入的前置条件（§6），三方闭环尚未验证。本文是 [Team Mode 长期路线图](team-mode.md) 的 V1 收敛方案，仅记录可行性验证与设计决策，不修改运行时代码、表结构或用户 MCP 配置。

## 1. 验证范围与结论

目标是串行结对开发：Personal 确认目标与验收标准、协调分歧、最终验收；Codex 与 AGY 轮流承担 Driver 和 Copilot。程序在任务边界推进，允许小步检查点和异议，不允许 Agent 向另一方 `steer()`。Solo 保持默认，不引入并行工作区或任务 DAG。

| 入口 | 证据 | 当前结论 |
| --- | --- | --- |
| Personal | 真实适配器、AI SDK 模拟模型、内存 SQLite 及 `ApprovalGate` | 支持原生工具，需隔离工具可见性与工作区变更标记 |
| AGY | AGY 回传的本机 `agy 1.5.30` 实测，核对 ACP 源码 | 支持任务级 HTTP MCP；所有实测模式均触发工具权限请求 |
| Codex | 同版本源码、配置校验、模拟子进程及进程内 HTTP 审批原型 | 源码支持，局部实测通过；真实 CLI 端到端待验证 |
| 协作服务 | 临时 Hono + MCP SDK Loopback 原型，非生产端点 | 验证了按请求鉴权和写入前复核，未验证持久化事务与真实 Git 门禁 |

V1 由同一个服务端 `CollabService` 处理三个工具的输入、授权和业务逻辑。Personal 通过任务私有原生工具调用；AGY、Codex 通过任务级 HTTP MCP 接入，不沿用路线图 §6 中的全局工具注册或 Hook 凭证复用方案。

`collab_read` 读取当前有效状态；`collab_note` 记录方案、异议、求助和决策；`collab_review` 提交绑定目标版本的交叉审查。调用者身份、角色和房间不由模型填写。验收证据只能由服务端写入。

## 2. Personal：原生工具与审批

**源码。** [personal.ts](../apps/server/src/adapters/personal.ts) 的 `buildPersonalTools()` 遍历 `TOOL_REGISTRY` 并应用 `effectivePersona.enabledTools`，自定义 Agent 也复用该构建函数。全局工具名还会经 [agents.ts](../apps/server/src/routes/agents.ts) 暴露。现有 `ctx.collaboration` 只描述群聊接力参与者和剩余次数，不是 Pair 授权。[registry.ts](../apps/server/src/tools/registry.ts) 的 `executeToolWithApproval()` 先解析输入，再按 `requiresApproval` 请求审批，最后执行。

**实测。** 独立 Node 进程临时注册三个空载荷探针，用 `MockLanguageModelV4` 驱动真实 `PersonalAgentAdapter` 和 SDK 工具循环，未发起远程模型请求。Persona 白名单为空时三个工具均不可见，显式加入后全部可见。工具拿到当前 `taskId / roomId / toolCallId / signal`。读取未触发审批；写入通过 `ApprovalGate.autoApprove()`，内存 SQLite 可读到 approved；对审查探针调用 `denyAllForTask()` 后得到 denied，SDK 返回工具错误且执行函数未运行。这是审批路径测试，不代表 Personal 获得交叉审查权。

**副作用。** 在提供工作区基线并对 `captureGitDiff` 计数时，单独批准黑板写入就触发了 1 次捕获。当前审批回调在获批后调用 `onMutation()`。建议把“需要审批”与“可能修改工作区”分开；黑板写入不应单独触发工作区 diff，也不能因此关闭审批。

**建议。** 在 `buildPersonalTools()` 按显式 Pair 授权构造任务私有工具集，从服务端闭包取得受限调用身份。不修改全局 `TOOL_REGISTRY`、Persona 记录或用户 `McpManager` 配置。Solo、自定义 Agent 和委派子 Agent 默认不可见；Personal 可读和记录决策，不代替 Copilot 批准代码。工具发现过滤之外，执行时仍须检查权限。

## 3. AGY：ACP 动态挂载

**源码。** [acp-client.ts](../apps/server/src/adapters/acp-client.ts) 的 `openSession()` 在 `session/resume → session/load → session/new` 共用含 `mcpServers: []` 的参数，可在此传入任务配置。模型探测 `probe()` 仍应使用空数组。`permission()` 将 `toolCall` 交给 `ctx.requestApproval()`；`dispatch()` 在 `openSession()` 返回并绑定 `sessionId` 后才消费会话更新。

**AGY 实测回传。** 本机 `agy acp --stdio`，轻量模型 `gemini-4-hydrogen / low`，Hono 5 + MCP SDK 1.32.2：

- 声明 `mcpCapabilities.http = true`。无状态 `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` 可用。此版本先发 `server/discover`，收到 400 后回退到 `initialize`、`tools/list` 和 `tools/call`。握手和调用均透传自定义 Header。stdio 也能握手，但子进程在 `session/close` 后仍存活至 ACP 进程退出。
- 跨进程 `resume` 和 `load` 都可替换服务器配置与凭证；改传空数组后旧端点未收到请求，所检查的全局 `settings.json` 哈希不变。`load` 会在 RPC 返回前重放历史输出及工具事件，应保留上述 `sessionId` 门控。
- `--sandbox` 下 Loopback 可达，`plan` 下可读黑板并提交审查。`default / accept-edits / auto / plan` 四种模式都观察到 `session/request_permission`，包括 `readOnlyHint: true` 的工具。调用表现为 `call_mcp_tool`、`kind: execute`，参数含 `ServerName / ToolName / Arguments`。`plan` 不替代服务端授权。
- 握手 401 可导致工具未挂载但会话继续；工具 `isError: true` 与 `reject_once` 能反馈失败。不能把“外部会话启动成功”当成“黑板可用”或“审查通过”。

**建议。** 按任务生成不冲突的服务器名，使用 HTTP。默认保留审批，只有主人明确授权的协作范围才允许通过 `ApprovalGate.autoApprove()` 留痕放行。匹配活动任务、会话、确切服务器和工具、角色与阶段，拒绝未知或不一致的参数；不能按 `call_mcp_tool`、标题或只读注解整体放行。服务端再次鉴权，不把 ACP 权限提示作为唯一防线。

## 4. Codex：源码支持，局部实测通过，真实 CLI 端到端待验证

### 4.1 动态挂载与恢复

[当前适配器](../apps/server/src/adapters/codex.ts) 新建用 `exec --json -s workspace-write -C ...`，恢复用 `exec resume <sessionId> --json ...`，两条路径均设置子进程 `cwd`，尚未注入协作 MCP。以下为 Codex 回传的本机安装包 `0.177.3` 对应版本证据，不是实际 CLI 运行结果。

- [配置覆盖解析](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/utils/cli/src/config_override.rs)和[上游恢复测试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/exec/tests/suite/resume.rs#L593-L609)支持单次 `-c / --config` 覆盖，包括恢复路径。建议在 `buildCodexExecArgs()` 返回值前加两个独立 argv 元素：`-c` 和下方单行 TOML，均放在 `exec` **之前**。样例通过 TOML 解析和同版本配置 Schema 校验，另有 3 个错误样例被拒绝。

```toml
mcp_servers.l2y_pair_9ca1={url="http://127.0.0.1:41321/mcp",bearer_token_env_var="L2Y_PAIR_9CA1_TOKEN",required=true,startup_readiness="connection",enabled_tools=["collab_read","collab_note","collab_review"],tool_timeout_sec=330}
```

- 端口、服务器名和变量名仅为示例。新建、跨进程恢复均按任务生成新名称和短期凭证；argv 仅引用变量名。Solo 不注入，不调用 `codex mcp add`，不自动 `--trust`，不写全局配置。
- 路线图 §7.4 的参数限制应区分 `resume` 子命令与父命令：源码中 `exec --sandbox <mode> resume ...` 有传参路径，不等于 `resume` 后能追加相同参数，也不证明可写会话恢复后会降权。宿主 HTTP MCP 与命令沙箱分离是源码推断。V1 审查使用独立 `exec -s read-only --ephemeral`，不恢复可写会话。

### 4.2 审批与提交证据

**适配器实测。** 真实 `CodexAdapter` 配合模拟子进程，在新建和恢复时都注入一次失败的 MCP 调用和一个成功结束的回合。两条路径均未调用 `ctx.requestApproval()`，`tool_end.isError === true` 之后仍发出 `completed`。[CodexStream](../apps/server/src/adapters/codex-stream.ts) 没有保留原始 MCP `server` 字段。该测试不覆盖真实 [Hook](../apps/server/src/adapters/codex-hook.mjs) 调用。

**上游行为。** [MCP 审批判定](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/mcp_tool_call.rs#L3111-L3138)受工具注解和审批模式影响。若 Hook 或策略未处理，请求进入[非交互 `exec` 的交互确认分支](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/exec/src/lib.rs#L2495-L2510)，该请求会被取消，可能根本到不了协作服务。

**服务端原型实测。** 真实 MCP SDK Client、Hono、`RoomHub`、`ApprovalGate`、内存 SQLite 与模拟 Codex 任务共发出 15 次进程内 HTTP 请求。Hook 凭证访问协作端点返回 401；协作凭证可初始化、列举三工具并读取。4 次写入中仅正常获批的 1 次提交；拒绝审查、审批中轮换凭证（旧请求随后获批）、审批中取消均未提交。旧凭证和取消后的凭证返回 401，新凭证可重连，待审批项归零。

**验证边界。** Codex 侧未启动外部 CLI，沙箱未允许监听本机端口；上述请求不经过 TCP，与 §5 的独立 Loopback 原型不同。所检查的全局配置哈希未变，不能证明实际挂载无污染。现有 `codex / approvals` 回归测试 29/29 通过，与 §5 的测试有重叠，不累加。

### 4.3 凭证继承风险

Codex 侧在当前房间命令子进程中确认 `L2Y_TASK_ID`、`L2Y_TOKEN` 存在，`L2Y_COLLAB_TOKEN` 不存在；仅检查变量是否存在，未读取或输出值。`L2Y_TOKEN` 是现有 Hook 凭证，不得复用。此结果说明存在继承风险，不代表已测试未来协作凭证的隔离。

[宿主 MCP](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/codex-mcp/src/rmcp_client.rs#L1189-L1219)从宿主环境取 Bearer；[命令环境策略](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/config/src/shell_environment_policy.rs#L136-L161)默认 `ignore_default_excludes=true`，不能依赖变量名含 `TOKEN` 自动隔离。必须显式过滤协作凭证，保留用户原有 `exclude / include_only / filters` 限制。命令、Hook、第三方 MCP 子进程的继承范围要分别验证，不能假定同一过滤策略覆盖全部路径。无法证明隔离时不启用该注入方式。

## 5. 认证、房间隔离与生命周期

**源码。** [index.ts](../apps/server/src/index.ts) 以 `config.host` 监听主服务，回调 URL 指向本机不代表路由仅本机可达。[hub.ts](../apps/server/src/core/hub.ts) 的 `verifyHookToken()` 限 Codex；`cancelTask()` 先 abort 再拒绝待审批项，`executeTask()` 在 `finally` 清理审批、工作区锁和运行句柄。现有 Hook Token 不用于协作。

**原型实测。** 临时服务只监听 `127.0.0.1` 随机端口，运行真实 Hono + SDK 无状态 HTTP 传输。用两个模拟房间、随机 Bearer 摘要索引、内存版本和模拟 tree 值发送 17 次请求：

| 场景 | 观察结果 |
| --- | --- |
| 列举工具、读 A/B、尝试在入参指定其他房间 | 列出三工具；按凭证返回各自房间，严格 Schema 拒绝额外房间字段 |
| 含外部 Origin、任务标识不匹配、过期、错误 Bearer | 分别返回 403、401、401、401 |
| Driver 自审、Copilot 审查旧树和匹配树 | 分别拒绝、拒绝、接受 |
| 同版本并发写入 | 仅一次成功，另一次返回版本过期 |
| 异步写入等待期间 abort，随后重发旧凭证、换新凭证、清空注册表 | 提交前复核拒绝写入；旧凭证 401，新凭证可读且版本未增加，清空后 401 |

这组测试验证的是**原型的行为**。未做生产集成、SQLite 并发事务、进程崩溃重启或真实仓库树变动测试。另跑现有 `personal / approvals / handoff-collab / recovery / session` 五个定向测试文件，80/80 通过；这些不是新增 Pair 覆盖。

**生产建议（尚未实现）。**

1. 单独绑定 Loopback 监听器，校验 Host 与 Origin，不复用对外监听或宽松 CORS。每请求校验短期高熵凭证，服务端映射 `taskId / roomId / pairSessionId / agent / role / accessMode / expiresAt`。附加任务头只作一致性校验，不授予权限。原始凭证不进入提示词、命令行、审批载荷、日志、SSE 或持久化配置。
2. 仅活动 Pair 任务在启动适配器前获得身份。恢复外部会话重新签发；取消、暂停、角色或需求变更、终态立即撤销，`finally` 幂等清理，重启默认无有效凭证。关闭服务同时关闭监听器。审批等待和其他异步操作返回后，写事务内复核活动状态、当前角色、阶段、版本和审查目标，防止过期请求迟到落库。
3. 统一处理器强制区分黑板权限与工作区权限。只读审查可写审查结论，不代表可以写文件。任何需审批的行为仍经 [ApprovalGate](../apps/server/src/core/approvals.ts)，未授权的 Shell、文件修改、第三方 MCP 不继承协作授权。验收命令另由主人预先确认，不接受 Agent 自报退出码。

4. `CollabService` 主动校验每次写入的授权和审批，不能假定调用已由 CLI 或 Hook 批准。提交时复核凭证仍有效，只有黑板中已提交、与当前目标、角色、阶段和目标树匹配的记录才可推进对应步骤。工具名、`completed`、审批通过或 Agent 自报均不是提交证据。

**失败处理。** 挂载失败、凭证异常、审批被拒或超时、必要工具被取消或缺少预期提交记录，均暂停自动流转，保存挂起原因和待执行步骤，撤销该任务凭证并交由 Personal 或主人裁决。不自动重试写入、不放宽权限、不补造批准或验收证据。经授权可用只读黑板摘要继续分析。若仅外部会话恢复失败，重建时须重新授权、重新挂载并注入完整有效摘要；恢复自动流转前先核对黑板，避免重复提交。

## 6. Step 2 启用 Codex 前的验收清单

需在允许启动真实 CLI 和监听 Loopback 的环境中验证。记录 CLI 版本、脱敏请求与审批结果、黑板提交记录及配置哈希；以下项目未全部通过前，保持 Codex 协作工具关闭。

- [ ] **新建与调用**：真实 `exec` 通过单次 `-c` 连接本机 TCP 端点，完成握手、列举及三工具调用。按 Driver、Copilot 分别验证权限，拒绝自审和跨 Room 访问。
- [ ] **恢复与卸载**：跨进程 `exec resume` 更换服务器名和凭证，新凭证可用，旧凭证及轮换前的在途写入失效。去掉配置后旧工具不可用、旧端点无请求；Solo 不挂载，全局配置前后哈希一致。
- [ ] **只读与凭证隔离**：独立只读审查任务无法改工作区，宿主 MCP 仍可按角色读黑板、提交审查；命令、Hook、第三方 MCP 子进程均拿不到协作凭证。仅记录是否可见，不输出值。
- [ ] **审批与熔断**：覆盖真实审批通过、拒绝、超时、取消、握手 401 和非交互确认取消。只允许正常获批的写入提交一次，其余不留待审批项。即使回合返回 `completed`，缺少有效提交也不得推进。

## 7. 下一阶段边界

- **Step 1**：处理主人抢占与持久挂起，顺序为排队消息、未投递引导、自动流转。当前 Hub 在 `finally` 先尝试 handoff，不能直接沿用。持久化 `treeBefore / treeAfter`；[ArtifactStore](../apps/server/src/core/artifacts.ts) 对敏感及超大文件另行处理，不能未经验证就把现有 `treeOid` 当成覆盖全部文件的证明。全仓范围不完整或基线不可用时不得自动通过。
- **Step 2**：只引入 `pair_sessions`、`pair_notes` 两张协作表，单调版本、增量注入、会话重建时回放当前有效状态；三工具共用处理器，黑板而非聊天记录是事实源。
- **Step 3**：Driver 提案 → Copilot 质疑 → 共同方案 → 实现 → 服务端执行预批检查并记录日志、退出码 → Copilot 交叉审查 → Personal 验收。证据和批准均绑定同一目标与当前全仓树，变化即失效。每目标返工最多 2 次，分歧最多 3 轮，连续 2 次无实质进展或超调用/Token 预算即暂停仲裁。
- **Step 4**：最小前端和端到端验收，覆盖暂停、恢复、取消、改需求及 Solo 兼容。
