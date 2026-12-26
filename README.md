# CloverXiaoQ

将本机 QQ 内置 AI 助手「小Q」封装为本地 **OpenAI 兼容 HTTP API** 服务的 [CloverNT](https://github.com/CloverNT) 插件，让本机 AI 客户端、脚本与 OpenAI SDK 可直接调用已登录 QQ 的小Q 能力。

## 核心能力

- **复用原生 QQ 小Q**：直连 QQNT 原生 AI 助手服务，无需额外登录或第三方中转，支持小Q内置的联网搜索与深度思考能力。
- **标准 OpenAI 协议**：完整兼容 `GET /v1/models`、`POST /v1/chat/completions`（流式 SSE 与非流式 JSON）、`reasoning_content`、`stop` 停止序列与 `stream_options.include_usage`，开箱适配 Cherry Studio / OpenWebUI / Cursor / 各类 OpenAI SDK。
- **双会话模式**：
  - `xiaoq`（默认）：无状态单次对话，每次开启独立临时会话并完整携带 `messages` 上下文，结束后自动清理；支持开启“兼容任意模型名”，自动承接第三方客户端传入的任意 `model` 名称。
  - `xiaoq-session`：原生多轮会话，按 `X-Session-Id` 请求头或 `user` 字段复用小Q服务端上下文，支持 `GET /v1/sessions` 与 `DELETE /v1/sessions/:key` 手动管理及空闲自动回收。
- **零污染与响应清洗**：
  - 全程通过独立临时会话收发，不修改 QQ 小Q 主会话状态，也不在聊天列表留下残留记录。
  - 自动清理小Q私有渲染标签；联网检索附带的来源引用支持转为标准 Markdown 链接或静默隐藏。
  - 自动合并闲聊多气泡回复；客户端中途断开连接时即时向小Q发送中止指令。

## 安全设计

- 仅绑定 `127.0.0.1` 本地回环（默认端口 `31895`），校验 `Origin` 防止跨站网页访问
- 默认启用随机 Bearer API Key（`sk-xiaoq-...`）认证，支持随时重新生成
- 内置并发排队限制、单次请求超时保护与最近 50 条调用记录，均可在 QQ 设置 → **CloverXiaoQ** 中管理

## 接口一览

| 方法与路径 | 说明 |
| --- | --- |
| `GET /health` | 服务与 QQ 登录就绪状态检查（免认证） |
| `GET /v1/models` | 获取可用模型列表（`xiaoq`、`xiaoq-session`） |
| `GET /v1/models/:id` | 获取单个模型信息 |
| `POST /v1/chat/completions` | OpenAI 兼容对话接口（支持 `stream: true/false`） |
| `GET /v1/sessions` | 查看当前活跃的 `xiaoq-session` 多轮会话 |
| `DELETE /v1/sessions/:key` | 立即销毁并清理指定多轮会话 |

## 快速接入

在 QQ 设置 → **CloverXiaoQ** 中点击 **「复制 Base URL」** 与 API Key **「复制」**，填入任意支持自定义 OpenAI 接口的客户端即可：

```bash
curl -N http://127.0.0.1:31895/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-api-key>" \
  -d '{
    "model": "xiaoq",
    "stream": true,
    "messages": [
      {"role": "user", "content": "你好，用一句话介绍一下自己"}
    ]
  }'
```

## 开发与构建

```bash
pnpm install
pnpm run typecheck
pnpm run build
```

构建产物位于 `dist/CloverXiaoQ/`，复制到 CloverNT 的 `plugins/CloverXiaoQ/` 目录即可加载。
