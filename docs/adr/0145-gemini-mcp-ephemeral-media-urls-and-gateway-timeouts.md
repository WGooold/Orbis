# ADR-0145：Gemini MCP 短时效能力 URL 媒体通道与网关安全内联等待

- 日期：2026-12-28
- 状态：Accepted（已合入本地 `main`：`ff13fc6d`）
- 关联：[ADR-0129](0129-gemini-mcp-opt-in-agent-orchestration.md)、[ADR-0134](0134-gemini-mcp-rich-document-reading-and-binary-guard.md)、[ADR-0135](0135-gemini-web-agent-chrome-bridge-and-mcp-correlation.md)

## Context

部分 MCP 宿主（如 Gemini Web）在转发工具响应时会剥离 MCP 原生 `ImageContent` 块，导致多模态模型无法真正“看到” `read_image`、`desktop_screenshot` 等工具返回的截图或图片；同时，过长的同步内联等待容易触碰上游网关超时，导致工具调用整体失败。

## Decision

1. **客户端作用域的短时效能力 URL（`GET/HEAD /mcp-media/<token>.<ext>`）**：
   - 在 `packages/host/src/gemini-mcp/http-handler.ts` 中新增内存级临时媒体表：
     - 令牌由 `randomBytes(32).toString("base64url")` 生成（256-bit 熵），路由校验 `EPHEMERAL_MEDIA_PATH_RE = /^\/mcp-media\/([A-Za-z0-9_-]{32,64})(?:\.[a-z0-9]{2,5})?$/`；
     - 有效期 `EPHEMERAL_MEDIA_TTL_MS = 5 * 60_000`（5 分钟）；
     - 资源硬上限：`MAX_EPHEMERAL_MEDIA_ITEMS = 64`、总字节上限 `MAX_EPHEMERAL_MEDIA_TOTAL_BYTES = 48 * 1024 * 1024`（`48 MiB`），按 FIFO 淘汰最早条目；
     - `resolveReachableMediaOrigin` 仅在非 loopback 的公网/可达 Origin 上签发 URL，并绑定授权作用域（`client:` / `grant:`）以便撤销或客户端隔离时清理对应媒体；
     - 工具返回中附带 `image_download_url` 与 `VISUAL_INSPECTION_HINT`，指导会剥离 `ImageContent` 的宿主下载至临时目录后通过 `view_file` 等多模态工具查看。

2. **网关安全内联等待（`<= 20s`）**：
   - 对可能阻塞的工具调用（含 `gemini-mcp/mcp-tools.ts`、`service.ts`、`agent-orchestration-tools.ts` 与 `doc-readers/read-document.ts`）收口内联等待时长，避免触发上游 HTTP/MCP 网关超时。

## 代码指针

- `packages/host/src/gemini-mcp/http-handler.ts`
- `packages/host/src/gemini-mcp/mcp-tools.ts`
- `packages/host/src/gemini-mcp/service.ts`
- `packages/host/src/gemini-mcp/agent-orchestration-tools.ts`
- `packages/host/src/gemini-mcp/doc-readers/read-document.ts`
- 测试：`packages/host/src/gemini-mcp/read-image.test.ts`

## Consequences

- **安全边界**：媒体 URL 为高熵随机能力令牌且 5 分钟自动过期、总量封顶 `48 MiB`，不落盘且不暴露本地绝对路径。
- **兼容性**：保留原有 MCP `ImageContent` 输出，支持原生图像的宿主行为不变，会剥离 `ImageContent` 的宿主可通过 `image_download_url` 正常完成视觉核验。
