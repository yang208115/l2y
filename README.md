<p>
  <img src="./apps/web/public/favicon.svg" alt="l2y" width="56" height="56" />
</p>

# l2y

**Local-first, lightweight personal AI agent & multi-agent collaboration chatroom.**

`l2y` is a personal agent workspace built around a **Hub-and-Spoke** architecture: you interact through a local Web chatroom with your own customizable persona agent (`personal`), while dispatching coding or inspection tasks to local CLI agents such as `codex` (via `codex exec` + Hooks) and `agy` (via `agy acp` stdio JSON-RPC) without letting external agents loop directly with each other.

## Core Capabilities

1. **Personal Agent (Core)**
   - Direct LLM API integration via Vercel AI SDK (`openai`, `openai-compatible`, `anthropic`, `google`), plus **Sign in with ChatGPT (`chatgpt-oauth`)** to run on your ChatGPT Plus / Pro subscription via official OAuth 2.1.
   - Customizable personas (`Persona`: name, system prompt, model/provider, enabled local tools).
   - Tiered local tool permissions: read-only tools run automatically; file writes and shell execution require explicit Web approval.
2. **External Agent Adapters**
   - **`codex`**: Invoked via `codex exec` / `resume` with `L2Y_*` environment isolation and non-intrusive Hook callbacks (`PreToolUse`, `PermissionRequest`, `Stop`), leaving your global `~/.codex/hooks.json` workflow intact.
   - **`agy`**: Connected over `agy acp --stdio` JSON-RPC with unified streaming updates and permission forwarding.
3. **Local-first Web Chatroom**
   - Bind each room to a user-configured local workspace path (`workspacePath`).
   - Chat with your personal agent by default, or target `@codex` / `@agy` directly.
   - Unified Web approval cards and deterministic artifacts (`git diff`, command logs, snapshots) persisted under `.l2y/`.

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Configure environment variables
cp .env.example .env
# Edit .env and fill in at least one LLM provider key for PersonalAgent

# 3. Start backend + frontend in development mode
pnpm dev
```

- Web UI: `http://127.0.0.1:5173`
- Backend API: `http://127.0.0.1:4321`

To restart the local backend, hold the **l2y logo or connection status** in the sidebar for 0.8 seconds and confirm. Rooms reconnect automatically. Save work in the built-in terminals first, as restart closes them. Finish or cancel active tasks and pending approvals before restarting.

Web restart requires a loopback address and the launcher used by `pnpm dev`, `pnpm dev:stable` or `pnpm --filter @l2y/server start` (after building). If upgrading from an older version, stop and start the backend once from your terminal.

### External agents

Install and sign in to the CLIs you plan to use. The server runs them in the room's workspace. Both receive the task prompt plus up to 8 KiB of text from each attached artifact. Git artifacts reflect the current workspace, including pre-existing changes.

For agy, set `L2Y_AGY_MODE` (default `accept-edits`) and optionally `L2Y_AGY_SANDBOX=1` in the server environment. The adapter reapplies the mode on every turn.

For codex, `CodexAdapter` defaults to `danger-full-access` (sandbox disabled, matching `L2Y_AGY_SANDBOX=0`). Set `L2Y_CODEX_SANDBOX` to `workspace-write` (or `1`) or `read-only` to restrict `codex exec` / `resume`, while `/plan` and ephemeral `/btw` remain `read-only`.

Codex streams JSONL without hooks. To enable Web approvals for `PermissionRequest` events, run this from the repository root after `pnpm build` to **print** the optional hook configuration.

```sh
node --input-type=module <<'JS'
import { resolve } from 'node:path';
import { buildCodexHookConfigSnippet } from './apps/server/dist/adapters/codex.js';
const script = resolve('apps/server/src/adapters/codex-hook.mjs');
console.log(JSON.stringify(buildCodexHookConfigSnippet(script), null, 2));
JS
```

Merge the generated entries into the target project's hook configuration, preserving any existing commands. Review and trust the hooks in Codex. The server never edits your hooks. Web approvals depend on Codex sending the event under its active policy. The bridge exits silently outside l2y tasks.

## Project Structure

```text
l2y/
├── docs/
│   └── architecture.md        # Detailed MVP architecture & protocol design
├── packages/
│   └── shared/                # Zod schemas & shared TypeScript types (@l2y/shared)
├── apps/
│   ├── server/                # Local Node 22 + Hono + SQLite + SSE server (@l2y/server)
│   └── web/                   # React 19 + Vite + Tailwind v4 Web chatroom (@l2y/web)
└── .l2y/                      # Runtime SQLite DB & artifacts (gitignored)
```

For full architectural details, data models, adapter contracts, and the staged roadmap, see [docs/architecture.md](./docs/architecture.md).
