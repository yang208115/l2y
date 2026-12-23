<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/shiori-readme-hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/shiori-readme-hero-light.webp" />
    <img src="./docs/assets/shiori-readme-hero-light.webp" alt="l2y — 本地优先的个人 AI Agent 工作台与多智能体协作聊天室 · 看板娘 栞 (Shiori)" width="960" />
  </picture>
</p>

<p align="center">
  <a href="#核心能力">核心能力</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#仓库结构">仓库结构</a> ·
  <a href="#文档索引">文档索引</a> ·
  <a href="./README.en.md">English</a>
</p>

`l2y` 是一个本地优先的个人 AI Agent 工作台与多智能体协作聊天室。服务端以 `RoomHub`（Hub-and-Spoke）为调度中枢，在同一房间内统筹个人助手（`@personal`）、本地 CLI 协作者（`@codex`、`@agy`）、自定义子智能体、MCP 与插件系统；所有会话、记忆、产物与配置均持久化在本地 `.l2y/`（SQLite WAL + 文件产物）。

<details>
  <summary>展开查看看板娘「栞（Shiori）」设定详情与深夜书房主视觉</summary>
  <br />
  <p align="center">
    <img src="./docs/assets/shiori-key-visual.webp" alt="栞（Shiori）— l2y 深夜书房主视觉" width="720" />
  </p>
  <p><strong>栞（Shiori）</strong> 是 <code>l2y</code>「页间中枢（RoomHub）」的见习管理员，负责在本地工作区与多房间之间照看协作秩序：</p>
  <ul>
    <li><strong>书签检查点与交接锚点</strong>：为跨角色接力（<code>@personal</code> / <code>@codex</code> / <code>@agy</code>）与 <code>/btw</code> 支线夹好浅蓝书签，随时可安稳续接；</li>
    <li><strong>产物归档与透明留痕</strong>：整理 <code>git diff</code>、命令日志、检查报告与长期记忆，让每一步变化有据可查；</li>
    <li><strong>守门不越权</strong>：在 <code>ApprovalGate</code> 审批门禁前将影响范围摊开确认，始终把落盘决定权交回给你。</li>
  </ul>
  <p>她已内置于 Web 空会话欢迎页，并收录在「设置 → 网页像素伙伴」图鉴首位（默认出场伙伴之一）。高清透明全身立绘见 <a href="./docs/assets/shiori-standing.webp"><code>docs/assets/shiori-standing.webp</code></a>。</p>
</details>

## 核心能力

- **个人助手（`@personal`）**：支持 OpenAI / 兼容代理 / Anthropic / Google 与 ChatGPT OAuth，可自定义人设、模型、推理强度与工具/技能/MCP 权限，并支持自定义子 Agent 委派。
- **本地 CLI 协作者（`@codex` / `@agy`）**：通过 `codex app-server` 与 `agy acp` 接入本地 CLI，在 `RoomHub` 统一护栏下进行显式 `@` 路由、受控接力、队列排队、中途 `steer` 纠偏与 `/btw` 支线追问。
- **安全审批与辅助 AI**：统一 `ApprovalGate` 收口本地写操作、MCP 与 CLI 权限请求，支持 `manual` / `ai_guard` / `auto` 三档策略，并可配置轻量辅助 AI 处理思考翻译、自动标题与风控复审。
- **长期记忆与三层记忆包**：支持全局/工作区结构化记忆，以及可迁移的 L0/L1/L2 个人记忆包与提案合并。
- **技能、MCP 与双形态插件**：支持 `SKILL.md`、MCP（`stdio` / `http` / `sse`）、声明式工作区插件与托管运行时插件（含独立可选插件外部入口）。
- **集成工作台与房间分享**：内置 Git Diff 审阅、文件树预览、多标签 PTY 终端、上下文/成本遥测，以及受边界隔离的 `/s/*` 外部查看与协作分享。

## 快速开始

环境要求：Node.js 22+、`pnpm`（`pnpm@11.5.2`），可选安装并登录 `codex` / `agy` CLI。

```bash
pnpm install
cp -n .env.example .env  # 不覆盖已有配置；按需填写模型密钥和端口
pnpm dev               # Web UI: http://127.0.0.1:5173 · API: http://127.0.0.1:4321
```

常用命令：`pnpm dev:stable`（禁用 HMR/watch 稳定模式）、`pnpm build`、`pnpm typecheck`、`pnpm --filter @l2y/server test`、`pnpm --filter @l2y/web test`。AGY 和 Codex 默认均不开启沙箱。如需启用，在 `.env` 中将 `L2Y_AGY_SANDBOX` 设为 `1`，或将 `L2Y_CODEX_SANDBOX` 设为 `workspace-write` 或 `read-only`。

## 仓库结构

```text
l2y/
├── apps/
│   ├── server/                # Node 22 + Hono + better-sqlite3 + Vercel AI SDK (@l2y/server)
│   └── web/                   # React 19 + Vite 8 + Tailwind CSS v4 + xterm.js (@l2y/web)
├── packages/shared/           # Zod 4 schemas 与共享类型 (@l2y/shared)
├── examples/plugins/          # 参考插件（如 onebot-v11 QQ 适配器）
├── docs/                      # 架构与演进设计文档
└── .l2y/                      # 本地运行时数据库、产物、凭据与记忆包（已 gitignore）
```

## 文档索引

- [房间分享与插件外部入口](./docs/external-access.md)：链接权限与过期、插件鉴权、反向代理检查表
- [docs/architecture.md](./docs/architecture.md)：核心架构、领域模型与适配器契约
- [docs/plugins.md](./docs/plugins.md)：工作区插件设计文档
- [docs/pair-mode.md](./docs/pair-mode.md)：Pair Mode 接入可行性验证（草案）
- [docs/team-mode.md](./docs/team-mode.md)：Team Mode 多 Agent 协同路线图（草案）
- [examples/plugins/onebot-v11/README.md](./examples/plugins/onebot-v11/README.md)：OneBot v11（QQ 适配器）参考插件说明

---

个人自用项目，不保证开箱即用或向后兼容，也不承诺响应外部功能请求与适配 Issue。

**许可与 Anthropic 接口**：本项目采用自定义许可 [MITNC-1.0](./LICENSE)（`LicenseRef-MITNC-1.0`），不是标准 MIT。支持 Anthropic API 仅表示技术兼容。按第 2(c) 条，独立第三方被许可人可为自身非 Anthropic 目的选用工具或服务，但不得明知对方属于排除对象仍向其提供本作品或衍生作品。接口兼容不授予 Anthropic 或其关联方保留、训练、评估或使用本作品的权利。
