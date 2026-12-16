# l2y Team Mode 协同开发设计方案

> 从串行接力式 AI 群聊，升级为“共享黑板 + 最小硬不变量 + 内置协作 MCP”驱动的多 Agent 协同开发环境。

## 1. 设计原则

1. **硬不变量由程序强控，软协作由 Agent 自主**
   - 服务端只强控 4 条物理与安全底线：写入安全（互斥写锁或 Worktree 隔离）、主人抢占优先、预算与空转熔断、基于真实仓库状态的完成门禁。
   - 拒绝重型工单流转（8 态工作项 / 8 动词“微型 Jira”）造成的僵化；Agent 发现代码新约束后可直接拆分、调整工作项并发起协商。
2. **共享黑板是唯一事实源（SSOT）**
   - 共同目标、技术决策、接口契约、轻量任务板、阻塞审查意见统一沉淀在 Room 级黑板（SQLite + Artifacts）。
   - 不依赖各自外部 CLI 会话（Codex thread / AGY session）的私有记忆；上下文压缩或会话重建时，统一以黑板最新版本号为准。
3. **先闭环、再只读并行、后 Worktree 并行**
   - **M1**：优先跑通串行协同闭环与真实验收门禁；
   - **M2**：补齐内置协作 MCP 总线与只读并行分析/评审；
   - **M3**：开放 `l2y` 托管的 Git Worktree 并行开发与崩溃恢复。
4. **主人指令永远最高优先级**
   - 主人的排队消息、中途引导与暂停取消永远抢占自动协作流转；被挂起的下一步计划可由 `Personal` 恢复、改写或作废。
5. **模块化演进，不膨胀 `RoomHub`**
   - 协作编排逻辑独立收口至 `apps/server/src/core/collab/`，直接复用现有的 SQLite、`ArtifactStore`、`ApprovalGate`、`RoomEventBus`、`AdapterRegistry` 与 `TokenUsage`。

---

## 2. 角色分工与职责边界

| 角色 | 定位 | 核心职责与权限边界 |
|---|---|---|
| **主人 (User)** | 决策者 / 最高仲裁 | 提出需求、回答确认卡片、随时排队插话或 `steer()` 纠偏、审批写操作/命令、最终拍板争议。 |
| **Personal (嘻阳 / Team Lead)** | 入口门 & 出口门 & 仲裁者 | **入口门**：借 `ask_question` 与长期记忆澄清模糊需求，冻结 `Goal Brief` 与验收标准。<br>**分歧仲裁**：仅在需求边界变更、Agent 间无法收敛或触发熔断时介入，不每步轮询唤醒，节省 Token。<br>**出口门**：所有门禁通过后，向主人做一次结构化终态验收汇报。 |
| **Codex & AGY** | 对等协作者 | 动态承担分析、实现、方案评审与代码审查角色；通过黑板共享认知，主动质疑过时决策（`proposal`）、发起求助（`request`）与交叉审查（`review`）。 |

---

## 3. 系统架构

```mermaid
flowchart TB
    User["主人 (Browser)"]

    subgraph Web["apps/web (React 19 + Vite)"]
        ChatUI["Chat Timeline & Queue"]
        BoardUI["Blackboard Panel & Multi-Draft Stream"]
    end

    subgraph Server["apps/server (Hono + SQLite + SSE)"]
        Hub["RoomHub (Messages, Queue, User Preemption, Multi-Drafts)"]
        Collab["CollabCoordinator (apps/server/src/core/collab/)"]
        Locks["WorkspaceLockManager (RWLock) & WorktreeManager (M3)"]
        Artifacts["ArtifactStore (Git treeOid & Diff)"]
        McpBus["Built-in Collab MCP (Loopback Tool Bus)"]
        DB["SQLite (.l2y/l2y.db)"]
    end

    subgraph Adapters["AgentAdapter Layer"]
        Personal["PersonalAgentAdapter (Native Tools)"]
        AGY["AgyAcpAdapter (ACP mcpServers + set_mode)"]
        Codex["CodexAdapter (codex exec/resume + Host MCP)"]
    end

    User <-->|"REST + SSE"| ChatUI
    User <-->|"REST + SSE"| BoardUI
    ChatUI <--> Hub
    BoardUI <--> Collab
    Hub <--> Collab
    Collab <--> DB
    Collab <--> Artifacts
    Hub <--> Locks
    McpBus <--> Collab

    Hub --> Personal
    Hub --> AGY
    Hub --> Codex

    Personal <-->|"TOOL_REGISTRY"| McpBus
    AGY <-->|"ACP mcpServers"| McpBus
    Codex <-->|"Host MCP (L2Y_TASK_ID/TOKEN)"| McpBus
```

---

## 4. 核心数据模型（SQLite + `@l2y/shared`）

### 4.1 协作表结构

1. **`collab_goals`（协作目标与全局状态）**
   - 字段：`id`, `room_id`, `title`, `brief`, `acceptance_criteria_json`, `status` (`active | paused | completed | cancelled`), `version`（单调递增的黑板版本号，用于增量同步与乐观锁）, `plan_review_enabled`, `budget_json` (`maxTurns`, `maxReworksPerItem`, `maxNoProgressRuns`, `maxTokenBudget`), `paused_continuation_json`, `created_at`, `updated_at`。
2. **`collab_items`（4 态轻量任务板）**
   - 字段：`id`, `goal_id`, `title`, `description`, `owner`, `reviewer`, `depends_on_json`, `status` (`todo | active | in_review | done`), `blocked_reason`, `acceptance`, `rework_count`, `latest_task_id`, `latest_tree_hash`, `verified_tree_hash`, `artifact_ids_json`, `version`, `created_at`, `updated_at`。
   - 约定：允许 Agent 在摸清代码实际结构后直接拆分、合并或调整工作项，不做重型工单审批流。
3. **`collab_entries`（共享决策、契约、发现与协商条目）**
   - 字段：`id`, `goal_id`, `kind` (`decision | contract | finding | proposal | request`), `entry_key`, `version`, `status` (`open | accepted | superseded | resolved | rejected`), `author`, `target_agent`, `title`, `content`, `artifact_id`, `supersedes_id`, `affected_item_ids_json`, `created_at`, `updated_at`。
   - 异议机制：Agent 对已有 `decision` / `contract` 存在异议时提交 `proposal`；确认采纳后旧版标为 `superseded`，新版升为 `accepted`，关联的 `affected_item_ids` 自动标脏待复核。
4. **`collab_reviews`（绑定仓库状态的轻量审查记录）**
   - 字段：`id`, `goal_id`, `item_id`, `task_id`, `reviewer`, `target_tree_hash`（绑定 `ArtifactStore` 捕获的精确 `after.treeOid`）, `verdict` (`approve | request_changes | escalate`), `blocking_issues_json`（元素结构：`{ file?, line?, summary, suggestion? }`）, `summary`, `created_at`。
5. **`collab_evidence`（客观验证证据）**
   - 字段：`id`, `goal_id`, `item_id`, `task_id`, `tree_hash`, `kind` (`typecheck | test | build | lint | custom`), `command`, `exit_code`, `artifact_id`, `created_at`。

### 4.2 `tasks` 表增量列

在现有 `tasks` 表上补充协作关联与基线字段：
- `goal_id`、`item_id`
- `access_mode` (`read_only | workspace_write`)
- `tree_before`、`tree_after`、`head_before`、`head_after`
- `blackboard_version_seen`

---

## 5. 共享上下文注入与增量同步（`prompt-builder.ts`）

当前仅 `PersonalAgentAdapter`（`apps/server/src/adapters/personal.ts`）读取 `memories`，`Codex` 与 `AGY` 完全不可见。`buildAgentPrompt` 统一在三方 Prompt 中注入低预算 `[Team Blackboard Context]`（默认预算上限 `<= 6,000` 字符，超长契约或报告外置 `ArtifactStore` 路径指针）：

- **常驻真值**：`Goal Brief`、当前阶段、生效中（`accepted`）的 `decision` / `contract`（含版本号）、归属或依赖当前 Agent 的 `collab_items`、未解决的 `blocking_issues` 与 `request`。
- **增量游标**：基于该 Agent 上一次任务记录的 `blackboard_version_seen`，仅注入 `blackboard_version_seen -> currentVersion` 之间新增的 `finding`、`proposal` 与状态变更。
- **冷启动/重建兜底**：当该 Agent 尚未绑定外部会话，或会话恢复失败降级为新会话时（例如 `AcpClient.openSession` 回退到 `session/new`），忽略旧游标并重放全量紧凑黑板摘要。
- **防漂移规则**：明确约定若模型内部记忆与黑板最新版本号冲突，无条件以黑板为准。

---

## 6. 统一协作工具通道（Built-in Loopback Collab MCP）

当前存在工具通道断层：`Personal` 有本地 `TOOL_REGISTRY`，`Codex` 为无交互 `codex exec --json` 子进程，`AGY` 在 `apps/server/src/adapters/acp-client.ts` 的 `session/new` / `resume` / `load` 中硬编码传入 `mcpServers: []`。

为此，由 `l2y` 服务端提供内置 Loopback Collaboration MCP，暴露 **4 个核心工具**（替代 8 动词强状态机）：

| 工具名 | 职责与核心参数 |
|---|---|
| `collab_read` | 按 `scope` 读取黑板紧凑快照、特定条目详情或关联 Artifact 摘要。 |
| `collab_upsert_item` | 认领、更新、动态拆分工作项，填写 `blockedReason` 或推进至 `in_review`。 |
| `collab_post_entry` | 发布 `finding` / `decision` / `contract` / `proposal`（质疑旧决策）/ `request`（协助请求）。 |
| `collab_submit_review` | 提交绑定 `targetTreeHash` 的审查结论（`verdict`、`blockingIssues[]`、`summary`）；仅阻塞项强制结构化，非阻塞建议保留自然语言交流。 |

**三方接入路径**：
- **Personal**：直接注册到 `apps/server/src/tools/registry.ts` 作为本地原生工具。
- **AGY**：通过 `AcpClient.openSession` 的 `mcpServers` 参数挂载。
- **Codex**：挂载宿主侧 MCP 配置，复用单任务凭证 `L2Y_TASK_ID` + `L2Y_TOKEN` 鉴权（由于 MCP Server 运行在宿主侧而非命令沙箱内，即使 Codex 运行在 `-s read-only` 下仍可正常读写黑板）。
- **M1 过渡策略**：在 M2 内置 MCP 接通前，M1 先由 `Personal` 维护黑板状态，外部 Agent 通过最小结构化尾注完成交接与审查回传。

---

## 7. 四大核心运行机制

### 7.1 开发与审查闭环

1. **Plan-before-Code（写前方案互审）**：
   - 复杂或多文件改动默认开启开发前只读 Plan 评审（复用 `AcpClient` 已捕获的 `plan_exited` / `update_steps` 事件）；简单单点改动由 `Personal` 关闭 `plan_review_enabled` 直接跳过。
2. **双重完成门禁（不信任口头“已完成”）**：
   - **客观门禁**：存在绑定当前 `latest_tree_hash` 且 `exit_code === 0` 的 `collab_evidence`（typecheck / test / build 等）。
   - **主观交叉审查门禁**：存在 `collab_reviews` 记录满足 `verdict === 'approve'` 且 `target_tree_hash === latest_tree_hash`。
   - **零成本版本绑定**：复用 `ArtifactStore.captureGitDiff` 已通过临时 index 计算出的 `treeBefore` 与 `after.treeOid`（零污染 `.git/index`）并持久化；任何未提交改动或人工补改都会立即使 `latest_tree_hash` 变化，旧版 `approve` 自动失效。
3. **禁止 Agent 间半途 `steer()`**：
   - `steer()` 专属于主人中途纠偏；禁止 Agent 在另一方写入代码半途直接注入转向指令，避免半成品编辑、`splitDraftAtSteer` 切碎输出与 diff 归因失真。
   - 回合内的跨 Agent 咨询统一在 M2 通过拉取式只读 `consult_peer` 工具完成。

### 7.2 主人抢占与挂起恢复

- 修正 `apps/server/src/core/hub.ts` 中任务结束后的调度优先级：
  **主人排队消息 (`queuedMessages`) > 未投递引导消息 (`pendingSteers`) > 自动协作流转 (`CollabCoordinator` / `handoff`)**。
- 当自动流转被主人消息抢占时，Coordinator 将原计划的下一步写入 `collab_goals.paused_continuation_json` 并暂停自动推进；由 `Personal` 响应主人后决定继续执行、修改黑板或取消挂起项。

### 7.3 防无限循环与熔断预算

保留现有 `maxHandoffs` 作为最后兜底，同时在 Goal 级别强制以下硬预算（默认初始值可配置）：
- 单工作项自动返工上限：`maxReworksPerItem = 2`。
- 同一 `proposal` 或分歧条目连续讨论上限：`3` 轮。
- **零成本空转熔断**：连续 `2` 次写入任务满足 `tree_before === tree_after` 且黑板无有效 `decision` / `contract` 变更，立即中止自动调度。
- Goal 级总执行轮数（`maxTurns`）与 Token 预算上限（`maxTokenBudget`，复用 `TokenUsage` 累计）。
- 任一熔断触发后，自动汇总争议与最新状态转交 `Personal` 通知主人决策。

### 7.4 并发演进与源码避坑清单

1. **显式只读语义**：`AdapterRunContext` 增加 `accessMode: 'read_only' | 'workspace_write'`。
2. **读写锁与快照跳过**：`WorkspaceLockManager`（`apps/server/src/core/workspace-lock.ts`）由纯互斥锁升级为读写锁（多读共存、读写互斥）；`accessMode === 'read_only'` 任务在 `RoomHub.executeTask` 中跳过 `snapshotWorkspace / captureGitDiff`，防止将并发写者的变更误归因为只读任务产物。
3. **Codex 只读会话隔离**：`codex exec resume` 不支持 `-s / --sandbox` 与 `-C` 参数；因此只读并行任务严禁直接 resume 已有可写会话，须以独立 `codex exec -s read-only --ephemeral`（或 `fork`）执行；`AGY` 通过 `session/set_mode` 切换为 `plan` 模式。
4. **多并发输出流**：将 `RoomHub.activeRoomIds`（单房间单任务标记）、`RoomHub.getDraft()`、`apps/server/src/routes/rooms.ts` SSE `connected` 事件的单个 `draft`，以及前端 `apps/web/src/useSession.ts` 的单个 `streaming` 状态统一升级为按 `taskId` 索引的多 `StreamingDraft` 列表（`drafts[]`）。
5. **Worktree 托管与故障恢复（M3）**：
   - 由 `l2y` 统一创建和回收 `git worktree`，新工作区路径天然隔离 `getLatestExternalSessionId(roomId, agent, workspacePath)` 外部会话，合回主分支前统一执行集成测试与交叉审查。
   - 升级 `apps/server/src/core/recovery.ts`：服务端重启后保留黑板与 Goal 状态；对被中断的写入任务，比对当前工作区 `treeOid` 与任务 `tree_before`——若一致则自动安全重跑，若工作区已产生部分改动则暂停并交由主人确认。

---

## 8. 三阶段落地路线与验收标准

| 阶段 | 核心交付 | 主要改动范围 | 验收标准 |
|---|---|---|---|
| **M1：黑板 + 串行真闭环** | 1. 修正主人抢占优先级与 `paused_continuation` 挂起<br>2. 持久化 `ArtifactStore` 的 `treeBefore / treeAfter`<br>3. 新建 `CollabCoordinator` 与 SQLite 黑板表<br>4. `prompt-builder.ts` 三方统一注入 `[Team Blackboard Context]`<br>5. 串行跑通 `Plan 评审 -> 开发 -> 客观检查 -> treeOid 审查 -> 自动返工(<=2次)`<br>6. Web 侧轻量黑板抽屉/面板 | `packages/shared`<br>`apps/server/src/db/`<br>`apps/server/src/core/collab/`<br>`apps/server/src/core/hub.ts`<br>`apps/server/src/core/artifacts.ts`<br>`apps/server/src/adapters/prompt-builder.ts`<br>`apps/web/` | 主人提出需求后，`Personal` 澄清并建目标，`Codex` 实现并跑通测试，`AGY` 发现阻塞问题触发返工，`Codex` 修复通过测试后 `AGY` 基于新 `treeOid` 批准，`Personal` 完成终态汇报；全程无需主人手动 `@` 接力，且主人随时插话立即抢占。 |
| **M2：内置协作 MCP + 只读并行** | 1. 内置 Loopback Collaboration MCP（4 核心工具 + `consult_peer` 只读咨询）<br>2. 打通 `AgyAcpAdapter` `mcpServers` 与 `CodexAdapter` 宿主 MCP<br>3. `accessMode` + `WorkspaceLockManager` 读写锁 + 只读跳过 diff 快照<br>4. Codex 只读独立隔离执行与 AGY `plan` 模式<br>5. 前后端按 `taskId` 维护多条 `StreamingDraft` | `apps/server/src/mcp/`<br>`apps/server/src/tools/`<br>`apps/server/src/adapters/`<br>`apps/server/src/core/workspace-lock.ts`<br>`apps/server/src/routes/rooms.ts`<br>`apps/web/src/useSession.ts` | `Codex` 与 `AGY` 在回合中可通过 MCP 自主读写黑板并只读咨询对方；多个只读分析/评审任务可同时在前端并行流式输出，互不覆盖草稿，且不产生误归因的 diff 产物。 |
| **M3：Worktree 并行开发 + 故障恢复** | 1. `WorktreeManager` 托管并行写入任务隔离、合并前集成测试与清理<br>2. `recovery.ts` 协作状态恢复与重启 `treeOid` 脏检查 | `apps/server/src/core/collab/`<br>`apps/server/src/core/recovery.ts`<br>`apps/server/src/core/hub.ts` | 无依赖的前后端工作项可在独立 worktree 并行开发、统一合回并跑通集成验收；服务在任务执行中途重启后，黑板进度不丢失且脏工作区不会静默覆盖重跑。 |
