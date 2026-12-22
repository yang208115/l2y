<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/shiori-readme-hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/shiori-readme-hero-light.webp" />
    <img src="./docs/assets/shiori-readme-hero-light.webp" alt="l2y — 本地优先的个人 AI Agent 工作台与多智能体协作聊天室 · 看板娘 栞 (Shiori)" width="960" />
  </picture>
</p>

<p align="center">
  <a href="#核心能力">核心能力</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#配置与环境变量">配置与环境变量</a> ·
  <a href="#仓库结构与技术栈">仓库结构</a> ·
  <a href="#文档索引">文档索引</a>
</p>

> [!NOTE]
> **个人自用声明**
>
> 本项目为作者面向个人日常工作流构建的**个人自用项目**，整体架构、交互细节与集成能力（如本地 CLI 协作者、个人记忆包、人设/看板娘、风控与工作台配置等）均围绕个人使用习惯**高度自定义**：
> - **以自用需求优先**：功能设计与迭代完全服务于个人实际场景，不追求通用化开箱体验，可能随时包含破坏性变更（Breaking Changes），不保证向后兼容或全环境适配。
> - **欢迎参考与 Fork**：代码公开仅供学习参考或自行 Fork 魔改；由于精力有限，不承诺响应外部功能请求、通用适配 Issue 或合并 PR。
> - **本地执行风险自担**：项目涉及本地文件读写、终端执行与外部 CLI / 插件调用，如需自行部署试用，请先阅读配置说明并自行评估安全边界。

`l2y` 采用 **Hub-and-Spoke** 架构：以本地服务端 `RoomHub` 为统一调度中枢，在 Web 聊天室中统筹你的专属个人助手（`@personal`）、本地 CLI 协作者（`@codex`、`@agy`）、自定义子智能体、MCP 工具以及双形态插件系统，避免外部 CLI 智能体绕过宿主失控互调。所有会话、记忆、产物与配置均持久化在本地 `.l2y/` 目录（SQLite WAL + 文件产物）。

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

### 1. 个人助手（`@personal`）与多模型接入
- **多通道模型支持**：基于 Vercel AI SDK v7 接入 `openai`、`openai-compatible`（兼容代理 / Ollama）、`anthropic`、`google`，并支持 **Sign in with ChatGPT (`chatgpt-oauth`)** 通过官方 OAuth 2.1 复用 ChatGPT Plus / Pro 订阅（含额度查询、订阅联网搜索与图像生成）。
- **可定制人设（Persona）**：支持配置头像、系统提示词、服务商与模型、推理强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）、采样参数，并按白名单精细控制可用的本地工具、技能、MCP 服务与可委派子智能体。
- **19 个内置本地工具**（读写分级控制）：
  - 文件与代码检索：`read_file`、`list_dir`、`find_files`、`search_text`、`edit_file`、`write_file`
  - Git 与终端：`git_status_diff`、`run_command`
  - 交互：`ask_question`
  - 记忆与画像：`remember`、`recall_memory`、`forget_memory`、`search_personal_archive`、`propose_profile_memory`
  - 技能与委派：`use_skill`、`delegate_agent`
  - 联网与生图：`web_search`、`web_fetch`、`generate_image`
- **自定义 Agent**：支持独立提示词、模型和权限边界，可通过 `@slug` 直接召唤，或由主助手经 `delegate_agent` 委派执行。

### 2. 本地 CLI 协作者与受控接力（`@codex` / `@agy`）
- **`@codex`**：默认通过 `codex app-server` 协议流式交互，支持按工作区切换模型、`/` 与 `$` 命令补全、交互式提问（blocking / async）、回合中途 `steer` 纠偏、`/plan` 与临时只读 `/btw`；同时保留 `L2Y_CODEX_TRANSPORT=exec` 回退至 `codex exec` / `resume`（配合可选 Hook 桥接 `PermissionRequest`）。
- **`@agy`**：通过 `agy acp --stdio` JSON-RPC 接入 Antigravity，支持模型与思考深度选择、`/compact` / `/usage` 等原生命令、计划输出展示、权限请求转发，以及 Gemini / Claude-GPT 分组额度窗口（5 小时 / 周额度）预览与回合后自动刷新。
- **Hub-and-Spoke 协作护栏**：支持显式 `@agent` 路由与尾行接力指令，内置可配置的 `maxHandoffs` 上限、主人队列/中途纠偏抢占挂起（`PausedHandoffBar` 支持继续或取消）、Git 仓库状态证据与空转熔断（stagnation brake）；超长接力回复自动转存为 `markdown_report` 产物供后续引用。

### 3. 三档安全审批与辅助 AI
- **统一 `ApprovalGate`**：集中收口本地敏感工具、MCP 调用以及 Codex / AGY 权限请求，支持配置新房间默认策略与房间内即时切换：
  - `manual`（手动审批）：写操作与命令等需在 Web 端显式确认。
  - `ai_guard`（AI 安全风控）：通过 Decision Model / SystemOne 评估真实运行时风险；对模糊或中等风险操作，结合上下文交由辅助 AI 二次复审，并自动脱敏凭据。
  - `auto`（自动批准）：自动放行并保留审批审计记录。
- **专业辅助 AI（Utility AI）**：可独立配置轻量模型，用于自动翻译思考过程与 Agy 计划、在首轮实质性回复后自动生成会话标题，以及执行 `ai_guard` 上下文复审。

### 4. 长期记忆与三层个人记忆包（L0 / L1 / L2）
- **结构化记忆条目**：支持 `global` / `workspace` 作用域与 `preference` / `fact` / `project` / `instruction` / `note` 分类，支持置顶与关键词检索。
- **可迁移三层个人记忆包**：支持配置目录、校验导入与隐私脱敏扫描：
  - **L0 核心画像**：`core_profile.md`
  - **L1 主题路由胶囊**：`capsules.json`、`atoms_reduced.json`、`preference_rubric.md`
  - **L2 历史归档检索库**：`archive.db`
  - 支持 `inbox.jsonl` / `inbox_archived.jsonl` 待确认记忆提案与受控合并。

### 5. 技能、MCP 与双形态插件系统
- **技能（`SKILL.md`）**：支持数据库维护、文件系统自动发现与工作区隔离，可在输入框通过 `/slug` 补全激活。
- **MCP 服务**：支持 `stdio`、Streamable `http` 与 `sse`，支持 JSON 批量导入、连通性测试及按服务配置审批模式（`always` / `write_only` / `never`）。
- **工作区声明式插件**：从本地目录零执行预览、摘要校验安装、按工作区启用与冲突检测，可贡献技能、子 Agent、MCP 服务及工作台实时任务统计面板（`room_task_stats`）。
- **托管运行时插件（`runtime.entry`）**：启动时复核源目录文件摘要并加载至独立临时目录，提供脱房个人 Agent 循环（Headless Agent）、正/反向 WebSocket、HTTP 子路由、持久化存储、环形日志与沙箱 iframe 控制台 UI。
  - 支持独立开启 **插件外部入口（Plugin Ingress）**（如 `0.0.0.0:4322`），仅暴露 `/ws/plugins/*` 与 `/api/plugins/*/ext/*`，主管理面继续锁定在 `127.0.0.1`。
  - 仓库自带零外部依赖参考插件 [`examples/plugins/onebot-v11`](./examples/plugins/onebot-v11/README.md)（OneBot v11 QQ 适配器与内置控制台）。

### 6. 集成工作台、遥测与房间分享
- **工作台侧栏（Workbench）**：
  - **Review**：工作区 Git Diff 审阅（支持 all / unstaged / staged）。
  - **File**：文件树浏览与预览（支持 Markdown 本地文件链接直接跳转打开）。
  - **Terminal**：基于 `node-pty` + `xterm.js` 的多标签内置终端。
  - **Side Question**：`/btw` 并发侧栏追问，不中断主任务，支持带附件提升为主对话。
  - **插件面板**：动态挂载已授权工作区插件贡献的实时面板。
- **队列、并发与恢复**：支持执行中排队/编辑/插队与 `steer` 纠偏、多房间同工作区并发、`InstanceLock` 启动防双开与异常中断恢复。
- **上下文与性能遥测**：展示上下文占用分解（含缓存命中）、实时生成速度、模型/工具/审批等待耗时与估算成本统计。
- **房间分享（`/s/*`）**：支持创建只读（`view`）或协作（`collaborate`）分享链接并绑定公网反代域名（`L2Y_SHARE_PUBLIC_URL`）。外部访客或外部 AI 可查看对话、上传文件（单文件上限 50 MiB，可一键导入工作区）并按权限 `@` 唤醒本地 Agent；公网来源流量经边界中间件严格隔离在 `/s/*`。
- **界面体验**：完整 Markdown 渲染（GFM / KaTeX / Mermaid / highlight.js）、产物抽屉、浅色/深色主题、提示音、设置全局搜索以及可选网页像素伙伴。

## 系统架构

```mermaid
flowchart TB
    User["主人 / 本地浏览器 (apps/web)"]
    Guest["外部访客 / 外部 AI"]
    ExtDevice["外部协议端 (如 OneBot QQ)"]

    subgraph Server["本地服务端 (apps/server: Hono + SSE + WS)"]
        API["REST API / Room SSE"]
        Hub["RoomHub (路由、队列、抢占、接力护栏)"]
        Safety["ApprovalGate + SafetyGuard + Utility AI"]
        Memory["长期记忆 & L0/L1/L2 记忆包"]
        Ext["Skills / MCP / 双形态插件运行时"]
        Workbench["Workbench API & node-pty 终端"]
        Share["Share Boundary (/s/*)"]
        Ingress["Plugin Ingress (独立可选端口)"]
    end

    subgraph Data["本地持久化 (.l2y/)"]
        DB["SQLite WAL (l2y.db)"]
        Artifacts["产物存储 (artifacts/)"]
    end

    subgraph Adapters["AgentAdapter 层"]
        Personal["PersonalAgentAdapter (Vercel AI SDK)"]
        Codex["CodexAdapter (app-server / exec)"]
        Agy["AgyAcpAdapter (agy acp --stdio)"]
    end

    User <-->|"REST + SSE + PTY WS"| API
    API <--> Hub
    API <--> Workbench
    Guest <-->|"公网反代 /s/*"| Share
    Share <--> Hub
    ExtDevice <-->|"WS / ext HTTP"| Ingress
    Ingress <--> Ext
    Ext <-->|"Headless Agent / 面板流"| Hub

    Hub <--> Safety
    Hub <--> Memory
    Hub <--> DB
    Hub <--> Artifacts

    Hub --> Personal
    Hub --> Codex
    Hub --> Agy
    Personal --> Ext
```

## 快速开始

### 环境要求
- Node.js 22+
- `pnpm`（仓库指定 `pnpm@11.5.2`）
- 可选：本机已安装并登录 `codex` 或 `agy` CLI

### 安装与启动

```bash
# 1. 安装依赖
pnpm install

# 2. 复制环境变量模板
cp .env.example .env
# 编辑 .env，为 PersonalAgent 填入至少一个 LLM API Key（也可启动后在 Web 设置页配置或使用 ChatGPT OAuth）

# 3. 启动前后端开发服务
pnpm dev
```

- Web UI：`http://127.0.0.1:5173`
- Backend API：`http://127.0.0.1:4321`

### 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 并行启动前后端开发服务（后端带 `tsx watch` 与 supervisor） |
| `pnpm dev:stable` | 稳定开发模式（禁用前端 HMR 与后端文件监听） |
| `pnpm dev:server` / `pnpm dev:server:stable` | 仅启动后端服务 |
| `pnpm dev:web` | 仅启动前端 Vite 服务 |
| `pnpm build` | 依次构建 `@l2y/shared`、`@l2y/server` 与 `@l2y/web` |
| `pnpm typecheck` | 全仓库 TypeScript 类型检查 |
| `pnpm --filter @l2y/server start` | 运行构建后的后端服务（`node dist/launcher.js`） |
| `pnpm --filter @l2y/server test` | 运行服务端测试 |
| `pnpm --filter @l2y/web test` | 运行前端单元测试 |

### Web 端平滑重启后端

长按左侧栏的 **l2y Logo 或连接状态** 0.8 秒并确认，即可触发后端重启并自动重连聊天室。

- 仅在回环地址（loopback）且由 launcher（`pnpm dev`、`pnpm dev:stable` 或 `pnpm --filter @l2y/server start`）托管时可用。
- 重启会关闭所有内置终端会话；请先完成或取消活跃任务与待处理审批项。

## 配置与环境变量

后端启动时会读取仓库根目录的 `.env` 文件；多项模型密钥、辅助 AI、分享公网域名与插件外部入口也可在 Web 设置页中配置并持久化到本地 SQLite。

| 分类 | 变量名 | 默认值 | 说明 |
| --- | --- | --- | --- |
| 服务与数据 | `L2Y_HOST` | `127.0.0.1` | 主服务监听地址 |
| 服务与数据 | `L2Y_PORT` | `4321` | 主服务监听端口 |
| 服务与数据 | `L2Y_DATA_DIR` | `.l2y` | SQLite 数据库、产物与凭据存放目录 |
| 服务与数据 | `L2Y_WEB_NO_HMR` | 未设置 | 设为 `1` 时关闭 Vite HMR（`dev:stable` 自动启用） |
| 默认模型与密钥 | `L2Y_DEFAULT_PROVIDER` | `openai-compatible` | 新人设默认服务商（`openai` / `openai-compatible` / `anthropic` / `google` / `chatgpt-oauth`） |
| 默认模型与密钥 | `L2Y_DEFAULT_MODEL` | `gpt-4o-mini` | 默认模型 ID |
| 默认模型与密钥 | `OPENAI_API_KEY` | 空 | OpenAI / 兼容接口密钥（可被设置页覆盖） |
| 默认模型与密钥 | `OPENAI_BASE_URL` | 空 | OpenAI 兼容接口地址（代理 / Ollama） |
| 默认模型与密钥 | `ANTHROPIC_API_KEY` | 空 | Anthropic API 密钥 |
| 默认模型与密钥 | `GOOGLE_GENERATIVE_AI_API_KEY` | 空 | Google Gemini API 密钥 |
| 外部 CLI | `L2Y_AGY_MODE` | `accept-edits` | `agy acp` 每回合重申的运行模式 |
| 外部 CLI | `L2Y_AGY_SANDBOX` | `0` | 设为 `1` 时开启 `agy` 沙箱模式 |
| 外部 CLI | `L2Y_CODEX_SANDBOX` | `danger-full-access` | `codex` 沙箱策略（`danger-full-access` / `workspace-write` / `read-only`，兼容 `0` / `1`）；`/plan` 与临时 `/btw` 固定 `read-only` |
| 外部 CLI | `L2Y_CODEX_TRANSPORT` | `app-server` | 设为空或默认使用 `codex app-server`；设为 `exec` 时回退至 `codex exec` / `resume` |
| 风控 / 分享 / 插件 | `DASHSCOPE_API_KEY` | 空 | 安全风控模型回退密钥（优先使用辅助 AI 密钥） |
| 风控 / 分享 / 插件 | `L2Y_SAFETY_SYSTEMONE_URL` | 内置默认地址 | 覆盖 AI 安全风控 SystemOne 端点 URL |
| 风控 / 分享 / 插件 | `L2Y_SHARE_PUBLIC_URL` | 空 | `/s/*` 外部房间分享的公网反代基础 URL |
| 风控 / 分享 / 插件 | `L2Y_PLUGIN_INGRESS_HOST` | 空 | 可选插件外部入口监听地址（如 `0.0.0.0`，建议优先在设置页开启） |
| 风控 / 分享 / 插件 | `L2Y_PLUGIN_INGRESS_PORT` | 空 | 可选插件外部入口端口（如 `4322`） |

### 外部 CLI 补充说明

- 服务端会在聊天室绑定的工作区目录中运行 `codex` 与 `agy`，附带任务提示词与附件文本片段（Git 产物反映当前工作区完整状态）。
- 默认的 `codex app-server` 模式已原生支持实时流式事件、提问与中途 `steer` 纠偏。若切换为 `L2Y_CODEX_TRANSPORT=exec` 并希望将 Codex 的 `PermissionRequest` 接入 Web 审批，可在 `pnpm build` 后运行以下命令**打印**可选 Hook 配置：

```sh
node --input-type=module <<'JS'
import { resolve } from 'node:path';
import { buildCodexHookConfigSnippet } from './apps/server/dist/adapters/codex.js';
const script = resolve('apps/server/src/adapters/codex-hook.mjs');
console.log(JSON.stringify(buildCodexHookConfigSnippet(script), null, 2));
JS
```

请手动将输出合并至目标项目的 Codex Hook 配置并自行确认信任；服务端不会自动修改你的全局或项目 Hook 文件，该桥接脚本在非 `l2y` 任务中会静默退出。

## 仓库结构与技术栈

```text
l2y/
├── apps/
│   ├── server/                # Node 22 + Hono 5 + better-sqlite3 + SSE/WS 服务端 (@l2y/server)
│   └── web/                   # React 19 + Vite 8 + Tailwind CSS v4 Web 工作台 (@l2y/web)
├── packages/
│   └── shared/                # Zod 4 schemas 与共享 TypeScript 类型 (@l2y/shared)
├── examples/
│   └── plugins/
│       └── onebot-v11/        # 零外部依赖的 OneBot v11 QQ 适配器参考插件与内置控制台
├── docs/                      # 架构说明与演进设计文档
└── .l2y/                      # 运行时 SQLite 数据库、产物、凭据与记忆包（已 gitignore）
```

**核心技术栈**：
- **服务端**：Node.js 22、TypeScript 5.8、Hono 5、better-sqlite3（WAL）、Vercel AI SDK 7、`@modelcontextprotocol/sdk`、`@agentclientprotocol/sdk`、`node-pty`、`ws`
- **前端**：React 19、Vite 8、Tailwind CSS v4、`@xterm/xterm`、`react-markdown`、`remark-gfm`、`katex`、`mermaid`、`highlight.js`、`lucide-react`
- **共享层**：Zod 4、`@l2y/shared`

## 文档索引

- [docs/architecture.md](./docs/architecture.md)：核心 MVP 架构、领域模型与适配器契约说明。
- [docs/plugins.md](./docs/plugins.md)：工作区插件设计草案（注：当前代码已在此基础上进一步落地了声明式插件、托管运行时、沙箱控制台 UI 与独立插件外部入口）。
- [docs/pair-mode.md](./docs/pair-mode.md)：Pair Mode V1 接入可行性验证记录（演进设计文档，尚未作为运行时功能落地）。
- [docs/team-mode.md](./docs/team-mode.md)：Team Mode 共享黑板与多 Agent 协同长期路线图（演进设计文档，尚未作为运行时功能落地）。
- [examples/plugins/onebot-v11/README.md](./examples/plugins/onebot-v11/README.md)：OneBot v11（QQ 适配器）插件安装、更新、连接与控制台使用说明。
