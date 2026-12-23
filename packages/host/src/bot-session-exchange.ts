import { open, realpath } from "node:fs/promises";
import { sep } from "node:path";
import type { SessionExchange } from "./bot-suggestions.js";
import { sameWorkspaceCwd } from "./workspace-path.js";

// Only read the native file selected by a catalog, never a path from chat.
// Do not export thinking, tools, images, or an earlier success over a new turn.
export async function readFileExchange(
  file: string, roots: string[], modifiedAt: number, pi?: { sessionId: string; cwd: string },
): Promise<SessionExchange | undefined> {
  const actual = await realpath(file);
  const parents = await Promise.all(roots.map(root => realpath(root).catch(() => undefined)));
  if (!parents.some(parent => parent && actual.startsWith(parent + sep))) return;
  const handle = await open(actual, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || Math.round(info.mtimeMs) !== modifiedAt) return;
    if (pi) {
      const buf = Buffer.alloc(Math.min(8192, info.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const header = JSON.parse(buf.toString("utf8", 0, bytesRead).split("\n")[0]!);
      if (header.type !== "session" || header.id !== pi.sessionId || !sameWorkspaceCwd(header.cwd, pi.cwd)) return;
    }
    const bytes = Buffer.alloc(Math.min(64 * 1024, info.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, info.size - bytes.length);
    if (bytesRead !== bytes.length) return;
    const lines = bytes.toString("utf8").trimEnd().split("\n");
    if (info.size > bytes.length) lines.shift();
    let result: string | undefined;
    for (const line of lines.reverse()) {
      const row = JSON.parse(line);
      if (["session_info", "last-prompt", "file-history-snapshot", "ai-title", "custom-title"].includes(row.type)) continue;
      const msg = row.message;
      if (!msg || row.isSidechain || row.isMeta) return;
      const text = typeof msg.content === "string" ? msg.content.trim() : Array.isArray(msg.content)
        ? msg.content.map((c: { type: string; text?: string }) => c.type === "text" ? c.text : "").join("").trim() : "";
      if (!result) {
        if (msg.role !== "assistant" || (msg.stopReason !== "stop" && msg.stop_reason !== "end_turn") || !text) return;
        result = text;
      } else if (msg.role === "user" && text) {
        const after = await handle.stat();
        if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) return;
        return { request: text, result };
      }
    }
  } finally {
    await handle.close();
  }
}
