import type { ChatMessage } from "@orbis/protocol";
import { normalizeBackgroundAssistantText } from "./session-profile.js";
import { withUploadedAttachments } from "./user-attachment-references.js";

const PREAMBLE = /^\[Orbis Bot (?:系统背景|背景已更新)\]\n[\s\S]*?\n\[\/Orbis Bot (?:系统背景|背景已更新)\]\n\n/;
const MEMORY_DELTA = /^\[(?:记忆更新|Orbis Bot 记忆更新)[^\]]*\]\n[\s\S]*?\n\[\/(?:记忆更新|Orbis Bot 记忆更新)[^\]]*\]\n\n/;
const CONTEXT_DELTA = /^\[Orbis Bot 上下文更新\]\n[\s\S]*?\n\[上下文更新结束\]\n\n/;
const ATTACHMENTS = "\n\n[用户附带的本机文件绝对路径（可在 dispatch_worker / send_to_worker 的 attachments 参数中透传）：";
const NON_IMAGES = "；非图片文件：";

export function botPromptWithAttachments(text: string, paths: readonly string[] | undefined, nonImages: readonly string[]): string {
  if (!paths?.length) return text;
  const extra = nonImages.length ? NON_IMAGES + JSON.stringify(nonImages) : "";
  return `${text}${ATTACHMENTS}${JSON.stringify(paths)}${extra}]`;
}

/** Native history stores model input, unlike the display-only standby mirrors. */
export function replayedBotUserText(text: string, botHome: string): string {
  const clean = text.replace(PREAMBLE, "").replace(MEMORY_DELTA, "").replace(CONTEXT_DELTA, "").trimEnd();
  const start = clean.lastIndexOf(ATTACHMENTS);
  if (start < 0 || !clean.endsWith("]")) return clean.trimStart();
  const body = clean.slice(0, start).trim();
  const payload = clean.slice(start + ATTACHMENTS.length, -1);
  // The first JSON list already includes non-images. The second list is a model hint only.
  const split = payload.indexOf(`]${NON_IMAGES}[`);
  try {
    const paths: unknown = JSON.parse(split < 0 ? payload : payload.slice(0, split + 1));
    if (Array.isArray(paths)) return withUploadedAttachments(body, paths.filter(path => typeof path === "string"), botHome);
  } catch {
    // A malformed private prompt trailer must not become visible text.
  }
  return body;
}

export function normalizeReplayedBotMessage(message: ChatMessage, botHome: string): ChatMessage | null {
  if (message.role !== "user" && message.role !== "assistant") return message;
  const content: ChatMessage["content"] = [];
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    const text = message.role === "assistant" ? normalizeBackgroundAssistantText(block.text) : replayedBotUserText(block.text, botHome);
    if (
      message.role === "user" &&
      (text?.startsWith("[后台事件：") || text?.startsWith("[定时任务触发]"))
    ) {
      return null;
    }
    if (text) content.push({ ...block, text });
  }
  return content.length ? { ...message, content } : null;
}
