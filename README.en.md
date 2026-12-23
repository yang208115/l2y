<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/shiori-readme-hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/shiori-readme-hero-light.webp" />
    <img src="./docs/assets/shiori-readme-hero-light.webp" alt="l2y — Local-first personal AI Agent workbench and multi-agent chatroom · Mascot Shiori" width="960" />
  </picture>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#repository-layout">Repository Layout</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="./README.md">简体中文</a>
</p>

`l2y` is a local-first personal AI Agent workbench and multi-agent chatroom. On the server side, `RoomHub` (Hub-and-Spoke) coordinates a personal assistant (`@personal`), local CLI collaborators (`@codex`, `@agy`), custom subagents, MCP servers, and plugins inside a single room. All sessions, memories, artifacts, and settings are persisted locally under `.l2y/` (SQLite WAL + file artifacts).

<details>
  <summary>Expand to view mascot "Shiori" details and late-night study key visual</summary>
  <br />
  <p align="center">
    <img src="./docs/assets/shiori-key-visual.webp" alt="Shiori — l2y late-night study key visual" width="720" />
  </p>
  <p><strong>Shiori</strong> is the apprentice steward of <code>l2y</code>'s <code>RoomHub</code>, keeping collaboration orderly across local workspaces and rooms:</p>
  <ul>
    <li><strong>Bookmark checkpoints &amp; handoff anchors</strong>: keeps light-blue bookmarks on cross-agent handoffs (<code>@personal</code> / <code>@codex</code> / <code>@agy</code>) and <code>/btw</code> side threads so work can resume cleanly;</li>
    <li><strong>Artifact archiving &amp; clear trails</strong>: organizes <code>git diff</code>, command logs, review reports, and long-term memories so every change stays traceable;</li>
    <li><strong>Guarding without overstepping</strong>: surfaces the blast radius before the <code>ApprovalGate</code>, always leaving the final write decision to you.</li>
  </ul>
  <p>She appears on the Web empty-session welcome hero and sits first in the Settings → Web Pixel Pets gallery (enabled by default). Full-body transparent artwork: <a href="./docs/assets/shiori-standing.webp"><code>docs/assets/shiori-standing.webp</code></a>.</p>
</details>

## Features

- **Personal Assistant (`@personal`)**: Supports OpenAI / compatible proxies / Anthropic / Google and ChatGPT OAuth, with configurable personas, models, reasoning effort, tool/skill/MCP permissions, and custom subagent delegation.
- **Local CLI Collaborators (`@codex` / `@agy`)**: Connects local CLIs via `codex app-server` and `agy acp` under unified `RoomHub` guardrails, supporting explicit `@` routing, bounded handoffs, message queuing, mid-turn `steer`, and `/btw` side threads.
- **Safety Approvals &amp; Utility AI**: A unified `ApprovalGate` funnels local writes, MCP calls, and CLI permission requests with `manual` / `ai_guard` / `auto` modes, plus an optional lightweight Utility AI for thought translation, auto-titling, and safety review.
- **Long-Term Memory &amp; Three-Tier Profile Packs**: Supports global/workspace structured memories alongside portable L0/L1/L2 personal memory packs with proposal merging.
- **Skills, MCP &amp; Dual-Mode Plugins**: Supports `SKILL.md`, MCP (`stdio` / `http` / `sse`), declarative workspace plugins, and managed runtime plugins (including an optional separate external ingress).
- **Integrated Workbench &amp; Room Sharing**: Includes Git Diff review, file tree preview, multi-tab PTY terminals, context/cost telemetry, and boundary-isolated `/s/*` external viewing and collaboration shares.

## Quick Start

Prerequisites: Node.js 22+, `pnpm` (`pnpm@11.5.2`), and optionally installed &amp; signed-in `codex` / `agy` CLIs.

```bash
pnpm install
cp -n .env.example .env  # Keep existing settings; configure model keys and ports as needed
pnpm dev               # Web UI: http://127.0.0.1:5173 · API: http://127.0.0.1:4321
```

Common commands: `pnpm dev:stable` (no HMR/watch), `pnpm build`, `pnpm typecheck`, `pnpm --filter @l2y/server test`, `pnpm --filter @l2y/web test`. Both AGY and Codex run without sandboxing by default. To enable sandboxing in `.env`, set `L2Y_AGY_SANDBOX` to `1` for AGY or `L2Y_CODEX_SANDBOX` to `workspace-write` or `read-only` for Codex.

## Repository Layout

```text
l2y/
├── apps/
│   ├── server/                # Node 22 + Hono + better-sqlite3 + Vercel AI SDK (@l2y/server)
│   └── web/                   # React 19 + Vite 8 + Tailwind CSS v4 + xterm.js (@l2y/web)
├── packages/shared/           # Zod 4 schemas and shared types (@l2y/shared)
├── examples/plugins/          # Reference plugins (e.g. onebot-v11 QQ adapter)
├── docs/                      # Architecture and evolution design docs
└── .l2y/                      # Local runtime database, artifacts, credentials, and memory packs (gitignored)
```

## Documentation

The documents below are written in Chinese; earlier architecture and plugin notes are kept as historical design references:

- [Room sharing and plugin ingress](./docs/external-access.md): Link permissions and expiry, plugin authentication, and reverse proxy checklist
- [docs/architecture.md](./docs/architecture.md): Core architecture, domain models, and adapter contracts (early MVP reference)
- [docs/plugins.md](./docs/plugins.md): Workspace plugin design draft (initial reference)
- [docs/pair-mode.md](./docs/pair-mode.md): Pair Mode feasibility verification (draft)
- [docs/team-mode.md](./docs/team-mode.md): Team Mode multi-agent collaboration roadmap (draft)
- [examples/plugins/onebot-v11/README.md](./examples/plugins/onebot-v11/README.md): OneBot v11 (QQ adapter) reference plugin guide

---

This personal project does not guarantee turnkey setup, backward compatibility, or responses to feature and integration requests.

**License and Anthropic API support**: [MITNC-1.0](./LICENSE) (`LicenseRef-MITNC-1.0`) is a custom license, not standard MIT. Anthropic API support means technical compatibility only. Under Section 2(c), independent third-party licensees may choose tools or services for their own non-Anthropic purposes but must not knowingly provide the Work or its derivatives to an Excluded Party. Compatibility grants Anthropic and its affiliates no rights to retain, train on, evaluate on, or otherwise use the Work.
