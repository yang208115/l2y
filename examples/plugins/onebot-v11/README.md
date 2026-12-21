# OneBot v11 (QQ 适配器) 插件

参考 `nekro-nxt` 的 `adapter-onebot-11` 实现的零外部依赖 l2y QQ 适配器插件，直接接入 l2y 的**脱房个人 Agent 循环**。

## 模块结构

- `plugin.json`：运行时清单与动态配置表单
- `transport.mjs`：双模（反向/正向）WS、ping/pong 心跳、`get_login_info`/`get_version_info` 握手、指数退避重连、echo 错误分类与脱敏、`callOptional` 能力探测、消息去重与串行队列
- `decoder.mjs`：数组段与 CQ 码解析、`reply` 引用展开（`get_msg`）、`forward` 递归合并转发展开（`get_forward_msg`）、多模态图片下载与表情包识别、群/私聊通知事件解析
- `tools.mjs`：按开关注入基础 QQ 动作工具、群管动作工具（默认关闭）与受控 Raw API（默认关闭，拦截危险接口）
- `index.mjs`：主入口、静默群聊上下文沉淀、处理中表情反馈（`emoji_id: 212`，自动忽略回声）、戳一戳触发、`/reset` 与 `/status` 命令，以及仅本机 loopback 可访问的 `ctx.console` 控制接口
- `ui/`：自带零依赖控制面板 WebUI（`index.html`、`console.css`、`console.js`），由 l2y 宿主在沙箱 iframe 中挂载

## 安装与启用

1. 打开 l2y「设置 → 插件 → 从本地目录安装」，选中 `examples/plugins/onebot-v11`。
2. 预览（不会执行代码）→ 确认安装。
3. 点击「配置与运行」选择模式、填入 Access Token、人设与可选开关，点击「确认信任并启动」。
4. 启动后可在左侧栏 **「插件控制台」**（或插件卡片「打开控制台」）直接管理 QQ 机器人：查看连接状态与一键暂停/恢复回复、查看并清空群/私聊上下文、选群或好友发测试消息、查看实时活动流与日志，以及快捷修改触发策略与白名单。

## 更新与重启

请保留安装时选择的源目录。宿主每次启动插件时都会重新校验文件摘要，并从独立的临时目录加载已校验的代码。修改入口、辅助模块或控制台资源后，请在插件控制台检查更新，确认安装并重新授权启动。仅保存配置不会授权新版本。

开发插件时请将第三方依赖打包到插件模块中。临时目录不包含源目录的 `node_modules`，停用时会被清理。需要跨重启保留的数据请写入 `ctx.storage`。

## 连接方式

- **反向 WebSocket（推荐）**：
  - 本机同机对接：`ws://127.0.0.1:4321/ws/plugins/onebot-v11`（支持 `Authorization: Bearer <token>` 或 `?access_token=<token>`）。
  - 局域网 / 远程 QQ 端（如 Docker / 另一台主机）对接：不要修改 `L2Y_HOST`，请在「设置 → 插件」展开 **「插件外部入口（局域网 / 反向 WS）」** 并开启独立监听端口（默认 `0.0.0.0:4322`），然后将 QQ 端反向 WS 指向 `ws://<l2y-局域网-IP>:4322/ws/plugins/onebot-v11`（该端口仅开放 `/ws/plugins/*` 和 `/api/plugins/*/ext/*`，主管理面继续锁在 `127.0.0.1`）。
- **正向 WebSocket**：填入 QQ 端地址（如 `ws://127.0.0.1:3001`）与 Access Token，断线自动重连。
- **状态端点**：`GET /api/plugins/onebot-v11/ext/status`（开启外部入口后也可通过 `http://<l2y-局域网-IP>:4322/api/plugins/onebot-v11/ext/status` 访问）。

## 内置指令

- `/reset` / `/clear`：清空当前群或私聊上下文
- `/status`：查看账号、协议端版本、已处理消息数与活跃会话数
