# l2y MVP Architecture Design

> Local-first personal agent & multi-agent Web chatroom (`TypeScript + pnpm + Node 22 + Zod`).
>
> **状态说明**：本文记录的是早期 MVP 架构设计；现行代码已演进并新增 `codex app-server`、三层个人记忆包、`SafetyGuard` + `Utility AI` 复审、声明式工作区插件与托管运行时插件、AGY Teamwork 实时监控以及 `/s/*` 房间分享能力。

## 1. Design Principles

1. **Hub-and-Spoke Orchestration (`l2y` as the single coordinator)**
   - External agents (`codex`, `agy`) never communicate directly with each other.
   - All messages, task dispatches, tool approvals, and outputs flow through `RoomHub` in `@l2y/server`.
   - Collaboration uses structured `AgentHandoff` records (`sourceTaskId`, `sourceMessageId`, `sourceAgent`, `targetAgent`, `instruction`, `contextMessageIds`, `artifactIds`, `depth`) triggered via explicit `@agent` routing or trailing `@agent` directives (excluding code blocks, blockquotes, lists, and package/CLI tokens), bounded by configurable `maxHandoffs` and guarded against self-handoff, disabled agents, cross-room references, and duplicate dispatch.
2. **Artifact-driven Handoff**
   - Instead of forwarding bloated raw chat transcripts across agents, `l2y` extracts deterministic artifacts (`git diff`, command output logs, file snapshots, structured reports) and stores them on disk under `.l2y/artifacts/<roomId>/`.
   - Tasks reference `inputArtifactIds`, `outputArtifactIds`, and `handoff` so handoffs stay concise, room-scoped, and verifiable (oversized upstream handoff replies > 16,000 chars are persisted as `markdown_report` artifacts with explicit file/API references).
3. **Pluggable Adapter Pattern (`AgentAdapter`)**
   - `PersonalAgentAdapter`, `CodexAdapter`, and `AgyAcpAdapter` all implement one uniform `AgentAdapter` contract and emit normalized `AgentEvent` items.
   - Frontend and `RoomHub` remain completely decoupled from CLI flags, stdio framing, or SDK specifics.
4. **Safety Boundaries, Crash Recovery & Unified Approval Gate**
   - Read-only local inspection is fast and frictionless; state-mutating operations (`write_file`, `run_command`, Codex `PermissionRequest`, ACP `session/request_permission`) all funnel into a single `ApprovalGate` with atomic SQLite idempotency (`pending` -> single terminal state).
   - On server startup, `InstanceLock` ensures another active server process is not sharing the same DB before `recoverInterruptedState()` atomically converges leftover `queued`/`running`/`waiting_approval` tasks to `failed` and pending approvals to `denied`, preserving history, artifacts, and `externalSessionId`.
   - Every room binds to a user-specified `workspacePath` (validated as an existing directory on dispatch), and multiple rooms can run concurrently on the same workspace.

---

## 2. System Architecture

```mermaid
flowchart TB
    User["User (Browser)"]

    subgraph Web["apps/web (React 19 + Vite + Tailwind v4)"]
        ChatUI["Chatroom (Persona Switcher / Workspace Bar / @mention)"]
        ArtifactCard["Artifact Cards & Drawer (git diff / logs)"]
        ApprovalUI["Unified Approval Banner (Approve / Deny)"]
    end

    subgraph Server["apps/server (Node 22 + Hono + SSE)"]
        API["REST API + Room SSE Stream"]
        Hub["RoomHub (Message Routing, Task Lifecycle)"]
        ApprovalGate["ApprovalGate (Pending Promises + Timeout)"]
        ArtifactStore["ArtifactStore (Disk Persistence + Git Diff Extractor)"]
        HookEndpoint["POST /internal/hooks/codex"]
        DB["SQLite (.l2y/l2y.db)"]
    end

    subgraph Backends["AgentAdapter Layer"]
        Personal["PersonalAgentAdapter\n(Vercel AI SDK + Persona + Local Tools)"]
        Codex["CodexAdapter\n(codex exec / resume + L2Y_* env + Hook Bridge)"]
        Agy["AgyAcpAdapter\n(agy acp stdio JSON-RPC Client)"]
    end

    User <--> Web
    Web <-->|"REST + SSE"| API
    API <--> Hub
    Hub <--> DB
    Hub <--> ArtifactStore
    Hub <--> ApprovalGate

    Hub --> Personal
    Hub --> Codex
    Hub --> Agy

    Personal -->|"write_file / run_command"| ApprovalGate
    Codex -.->|"PreToolUse / PermissionRequest / Stop"| HookEndpoint
    HookEndpoint --> Hub
    HookEndpoint --> ApprovalGate
    Agy <-->|"session/update & request_permission"| ApprovalGate
```

---

## 3. Core Domain Models (`packages/shared`)

All entities are defined with Zod schemas in `packages/shared` and inferred into TypeScript types shared across server and web.

- **`Persona`**: Custom identity for the personal agent (`id`, `name`, `avatar`, `systemPrompt`, `provider`, `model`, `baseUrl`, `reasoningEffort`, `temperature`, `maxSteps`, `enabledTools`, timestamps).
- **`Memory`**: Persistent cross-session memory entries (`id`, `scope`: `global | workspace`, `workspacePath`, `category`: `preference | fact | project | instruction | note`, `key`, `content`, `pinned`, `source`: `agent | user`, timestamps).
- **`Room`**: A chatroom bound to a user-configured `workspacePath`, a `defaultPersonaId`, and active `participants` (`['personal', 'codex', 'agy']`).
- **`ChatMessage`**: Room timeline entry (`senderType: 'user' | 'personal' | 'codex' | 'agy' | 'system'`, optional `targetAgent`, `content`, `taskId`, `artifactIds`).
- **`Task`**: Single execution unit (`roomId`, `agent`, `workspacePath`, `prompt`, `inputArtifactIds`, `externalSessionId`, optional `handoff`, `status`, `round`, `summary`, `error`, `outputArtifactIds`, `startedAt`, `finishedAt`).
- **`AgentHandoff`**: Structured handoff payload persisted on `Task` (`sourceTaskId`, `sourceMessageId`, `sourceAgent`, `targetAgent`, `instruction`, `contextMessageIds`, `artifactIds`, `depth`).
- **`Artifact`**: Deterministic output metadata (`type`: `git_diff | command_log | file_snapshot | structured_json | markdown_report`, `title`, `summary`, `filePath`, `byteSize`).
- **`ApprovalRequest`**: Unified confirmation record (`agent`, `toolName`, `description`, `payload`, `status`: `pending | approved | denied | timeout`).

### SQLite Schema (`.l2y/l2y.db`)

WAL mode and foreign keys are enabled at connection initialization. Tables:
- `personas`
- `memories`
- `rooms`
- `workspaces`
- `messages`
- `acp_messages`
- `tasks`
- `artifacts`
- `approvals`

Large artifact bodies are stored as files under `.l2y/artifacts/<roomId>/<artifactId>.<ext>` while SQLite holds searchable metadata and summaries.

---

## 4. `AgentAdapter` Contract & Normalized Events

Every backend implements `AgentAdapter`:

```ts
export interface AgentAdapter {
  readonly kind: AgentKind;
  healthCheck(): Promise<AgentHealth>;
  run(ctx: AdapterRunContext): Promise<void>;
  cancel(taskId: string): Promise<void>;
}
```

Events emitted via `ctx.emit(event)` (`AgentEvent`):
- `status`: Lifecycle transition (`queued`, `running`, `waiting_approval`, `completed`, `failed`, `cancelled`).
- `text_delta`: Incremental response chunk streamed to the chatroom UI.
- `tool_start` / `tool_end`: Tool invocation telemetry and brief summary.
- `session_bound`: Captures `codex` session ID or `agy` ACP session ID for optional room-level resume.
- `artifact_created`: Announces newly persisted deterministic artifacts.
- `completed` / `failed`: Terminal signals for `RoomHub` to persist the assistant message and close the `Task`.

---

## 5. Backend Adapter Specifications

### 5.1 `PersonalAgentAdapter`
- Vercel AI SDK v7 (`ai` 7.1.4) runs `streamText` with `buildPersonalInstructions` (persona system prompt + dynamic runtime context with local time/timezone and bound workspace + injected global & workspace memories), model, optional base URL, reasoning effort, temperature (omitted for `chatgpt-oauth`), configurable `maxSteps` (default 20), and `hasToolCall('ask_question')` stop condition. OpenAI and OpenAI-compatible providers share `OPENAI_API_KEY` and support `OPENAI_BASE_URL`. Anthropic and Google use `ANTHROPIC_API_KEY` and `GOOGLE_GENERATIVE_AI_API_KEY` respectively; `chatgpt-oauth` uses SIWC OAuth via Responses API.
- `buildPersonalModelMessages` shares the room history budgeting (expanded to 40 messages / 32,000 chars for personal conversations) and collaboration prompt formatting with `buildAgentPrompt`: Personal's own past replies map to `assistant`, while `user`, `codex`, and `agy` messages map to `user` with explicit speaker identity labels (`senderName`, `senderType`, `targetAgent`) marked as reference data (never promoted to `system` or disguised as Personal's own replies). Collaboration peers, `remainingHops`, and structured `handoff` context are injected cleanly without duplicating the direct upstream message or current user prompt.
- Built-in local tool registry (`apps/server/src/tools/`):
  - **Workspace read-only (auto-allowed when bound)**: `read_file` (line-numbered ranges + binary guard), `list_dir` (depth 1-4), `find_files` (glob/substring), `search_text` (literal/regex/filePattern), `git_status_diff` (unstaged/staged/stat/log).
  - **Workspace mutating/exec (approval-gated when bound)**: `edit_file` (exact snippet replacement with unified diff preview), `write_file` (diff/create preview), `run_command` (preserves exit code/output and persists >4 KiB logs as `command_log` artifacts) — all routed through `ctx.requestApproval`.
  - **Always-available non-workspace tools (active even in unbound independent chat)**: `ask_question` (structured interactive cards) and cross-session memory tools `remember`, `recall_memory`, `forget_memory` (auto-executed, visible in tool traces, and manageable in Settings → 长期记忆).
- A denial becomes a tool error the model can respond to. The Web timeline shows live calls by ID and the composer can stop a task even while approval is pending.

### 5.2 `CodexAdapter` (`codex exec` + Hooks)
- The local `codex exec` 0.172.0 probe ran non-interactively with approval policy `never`. Sandbox refusals did not prompt for approval. Web approval is available only when Codex actually emits a `PermissionRequest` hook.
- The observed JSONL sequence included `thread.started` with `thread_id`, `turn.started`, `item.started` / `item.completed` for tools such as `command_execution`, and `item.completed` carrying `agent_message.text` inside `item`. Multiple message items can surround a tool call. A turn ends with `turn.completed` or `turn.failed`.
- Spawns `codex exec --json` (and `codex exec resume <id>` when continuing a room session) inside `room.workspacePath`.
- Injects task-scoped environment variables:
  - `L2Y_TASK_ID`
  - `L2Y_ROOM_ID`
  - `L2Y_CALLBACK_URL=http://127.0.0.1:<port>/internal/hooks/codex`
  - `L2Y_TOKEN` (per-task shared secret verified by `/internal/hooks/codex`)
- **Non-intrusive Hook isolation**:
  - `apps/server/src/adapters/codex-hook.mjs` checks `process.env.L2Y_TASK_ID` immediately. If absent (e.g., normal terminal `codex` usage), it exits `0` with no side effects.
  - Existing user hook configurations in `~/.codex/hooks.json` (such as `ks` hooks) are never overwritten by `l2y` without explicit user setup.
- **Result verification**:
  - `codex exec` can exit `0` even when sandbox writes are rejected; `CodexAdapter` must always inspect deterministic workspace state (`git status` / `git diff`) via `ArtifactStore` rather than trusting final text alone.

### 5.3 `AgyAcpAdapter` (`agy acp` stdio JSON-RPC)
- The local `agy acp` 1.5.27 probe observed four valid `modeId` values, `default`, `accept-edits`, `auto` and `plan`.
- Spawns `agy acp --stdio` in the task workspace with optional `--sandbox`. The NDJSON client tries `session/resume`, then `session/load`, then `session/new`, and always sends `session/set_mode` before the prompt.
- **Stream hygiene**: `stdout` is strictly reserved for ACP JSON-RPC framing; `stderr` is captured into task diagnostics.
- **Permissions**: ACP `session/request_permission` callbacks map directly into `ctx.requestApproval(...)` so the user approves or denies from the same Web approval banner.
- **Cancellation & cleanup**: Abort signals and `cancel(taskId)` issue ACP cancel notifications and cleanly terminate child processes.

---

## 6. Unified Web Approval Flow (`ApprovalGate`)

1. Any adapter calls `ctx.requestApproval({ roomId, taskId, agent, toolName, description, payload })`.
2. `ApprovalGate` writes a `pending` record to SQLite and pushes `approval_requested` over room SSE.
3. The adapter `await`s the returned `Promise<boolean>` while the task status becomes `waiting_approval`.
4. The user clicks **Approve** or **Deny** in `ApprovalBanner.tsx`, calling `POST /api/approvals/:id/resolve`.
5. `ApprovalGate` delegates to `ApprovalRepo.resolveIfPending`, which performs an atomic `WHERE id = ? AND status = 'pending'` SQLite update inside a transaction. Only the winning transition (`approved`, `denied`, or `timeout`) emits `approval_resolved` once and resolves the pending promise (defaulting to `false` on timeout or task cancellation); conflicting late decisions return HTTP `409` while matching duplicates are idempotent.

---

## 7. Workspace, Concurrency & Artifact Attribution Guardrails

- Rooms do not enforce automatic `git worktree` creation in MVP; the user explicitly sets `workspacePath` per room.
- `RoomHub` synchronously validates `workspacePath` is an existing directory via `fs.realpathSync` on dispatch (throwing immediately on invalid/unresolvable paths), while allowing multiple rooms to run concurrently on the same, symlinked, or nested directories; single-room execution remains serialized per room.
- Before execution, `ArtifactStore.snapshotWorkspace` captures an isolated baseline without mutating `.git/index`, `HEAD`, or `.git/objects`:
  - **Git repositories** (including unborn `HEAD` and subdirectory workspaces): writes a baseline tree snapshot using a temporary `GIT_INDEX_FILE` and temporary `GIT_OBJECT_DIRECTORY` (with `GIT_ALTERNATE_OBJECT_DIRECTORIES` pointing read-only at the repo objects). At capture time, a second isolated tree snapshot is diffed via `git diff-tree -r -M --relative` against the baseline tree, accurately capturing task-window incremental edits, staged/unstaged/untracked changes, renames, deletions, and in-task commits while excluding pre-existing user changes and paths outside a subdirectory workspace.
  - **Sensitive/oversized/non-Git handling**: sensitive files (`.env`, `.env.*` except examples, keys/certs) are redacted and hashed without exposing secrets; files > 2 MiB are fingerprinted safely; symlinks and binaries are handled without reading arbitrary targets; non-Git workspaces safely degrade to bounded `file_snapshot` diffs (or `undefined` when unchanged/over file limits). Temp snapshot directories are always cleaned up in `finally` blocks.
- Captured artifacts explicitly state they represent workspace changes observed during the task window rather than cryptographically proven agent authorship.

---

## 8. Staged Implementation Roadmap

- **Stage 0 (complete)** — Workspace, SQLite storage, room orchestration, SSE, approval gate, artifact store and Web shell.
- **Stage 1 (complete)** — Personal agent loop with Vercel AI SDK v7, persona prompts, local tools, Web approvals, live tool traces and cancellation.
- **Stage 2 — `agy` ACP Integration**: Implement `AgyAcpAdapter` bidirectional ACP client, streaming updates, permission forwarding, and `git diff` artifact capture.
- **Stage 3 — `codex` Exec + Hook Integration**: Implement `CodexAdapter` process runner, `codex-hook.mjs` bridge, `/internal/hooks/codex` handling, and deterministic post-run `git diff` verification.
- **Stage 4 — End-to-End Room Collaboration**: Polish artifact attachment (`inputArtifactIds`) and multi-agent chatroom handoff UX (`personal` -> `@codex` -> inspect diff -> `@agy`).
