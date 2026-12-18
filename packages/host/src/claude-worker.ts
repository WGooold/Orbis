import type { ClaudeWorkerEvidence } from "./claude-mods-bridge.js";

export const CLAUDE_LOCAL_WAIT = "等待电脑端处理，请检查 Claude Code 终端";
export const CLAUDE_AUTH_FAILURE = "Claude Code 认证失败，请在电脑端检查登录状态或供应商授权";

/** Per dispatch, not per session. No clock or transcript can prove delivery. */
export type ClaudeWorkerPrompt = {
  commandId: string;
  accepted?: boolean;
  localWait?: boolean;
  turnId?: string;
  answered?: boolean;
  summary?: string;
  // A worker can call worker-done from a tool before the main turn ends.
  report?: { summary: string; verdict?: "approve" | "request_changes" };
};

/** A submit receipt can precede the main turn or arrive after it ends.
 * The bridge itself accepts ends only for its current main turn. */
export function observeClaudePrompt(prompt: ClaudeWorkerPrompt, event: ClaudeWorkerEvidence): string | undefined {
  switch (event.type) {
    case "submitted":
      if (event.commandId !== prompt.commandId) break;
      if (event.result === "rejected") return "Claude Code 拒绝了任务消息，请检查电脑端";
      if (event.result === "unconfirmed") return "Claude Code 任务消息送达未确认，请检查电脑端";
      prompt.accepted = true;
      break;
    case "started":
      if (event.commandId === prompt.commandId) prompt.turnId ??= event.turnId;
      break;
    case "finished":
      if (event.turnId !== prompt.turnId) break;
      if (!event.answered) return "Claude Code 回合异常结束或已中止，请检查电脑端";
      prompt.answered = true;
      break;
    case "failure":
      if (event.turnId && event.turnId !== prompt.turnId) break;
      return event.authentication ? CLAUDE_AUTH_FAILURE : "Claude Code 请求失败，请检查电脑端";
  }
  return undefined;
}
