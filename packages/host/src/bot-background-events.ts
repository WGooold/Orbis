import { createHash } from "node:crypto";
import type { BotDispatchItem } from "@orbis/protocol";
import { CODEX_MCP_REQUEST } from "./codex-interactions.js";
import type { BotPendingApproval } from "./bot-manager.js";

/** Only these records can cross into the synthetic chat source. Never model input. */
export type BotNotice = {
  id: string;
  kind: "decision" | "result" | "blocked" | "reminder" | "suggestion";
  subject: string;
  text: string;
  timestamp: number;
};

export function eventKey(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

// No title, model output, arguments, token, question or command in this log.
export function recordActivity(item: BotDispatchItem, label: string): void {
  const at = new Date().toISOString().slice(5, 19).replace("T", " ");
  item.activityLog = [...(item.activityLog ?? []), `${at} UTC · #${item.round ?? 1} · ${label}`].slice(-12);
}

export function approvalKey(item: BotDispatchItem, req: BotPendingApproval): string {
  const identity = [item.id, item.round, req.runtimeId, req.sessionId, req.extensionId, req.requestId];
  return req.mcpAlways ? eventKey(...identity, req.mcpAlways, req.options?.map(o => [o.value, o.label])) : eventKey(...identity);
}

// Workbench shortcuts cannot express arbitrary input or MCP persistence.
export function requiresOriginalRequest(req: BotPendingApproval): boolean {
  if (req.toolName === CODEX_MCP_REQUEST) return true;
  if (req.kind === "confirm") return false;
  // A label is not evidence of a one-shot choice, even for a human shortcut.
  return req.kind !== "select" || !req.readOnly || !req.options?.some(o => o.value === req.readOnly?.once);
}

export function isReadOperation(operation: unknown): operation is string {
  return typeof operation === "string" && ["pwd", "/bin/pwd", "/bin/ls", "/bin/ls -1"].includes(operation);
}

const ONE_SHOT_APPROVAL_LABELS = new Set(["允许一次", "allow once", "allow_once"]);

/** A model may veto, never extend, the adapter's exact one-shot capability. */
export function eligibleApproval(item: BotDispatchItem, req: BotPendingApproval): boolean {
  const chosenLabel = req.options?.find(o => o.value === req.readOnly?.once)?.label?.trim().toLowerCase() ?? "";
  return item.origin !== "watched" && !!item.sessionId && item.sessionId === req.sessionId &&
    item.runtimeId === req.runtimeId && item.agentKind === "codex" && req.agentKind === "codex" &&
    req.extensionId === "codex" && req.kind === "select" && req.toolName === "commandExecution" &&
    !!req.readOnly && isReadOperation(req.readOnly.operation) && req.readOnly.cwd === item.cwd &&
    !!req.requestId && /^\d+$/.test(req.readOnly.once) &&
    ONE_SHOT_APPROVAL_LABELS.has(chosenLabel);
}

/** Per manager, deadline includes queue time. Hold the slot until actual exit even
 * if a provider ignores abort. Overload, expiry and shutdown all fail closed. */
export class BotBackgroundQueue {
  readonly #waiting = new Set<() => void>();
  readonly #cancel = new Set<() => void>();
  #running = 0;

  run<T>(task: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T | undefined> {
    if (this.#waiting.size >= 16) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const controller = new AbortController();
      const finish = (value?: T) => {
        clearTimeout(timer);
        this.#waiting.delete(start);
        this.#cancel.delete(cancel);
        resolve(value);
      };
      const cancel = () => {
        controller.abort();
        finish();
      };
      const start = () => {
        this.#waiting.delete(start);
        this.#running++;
        void Promise.resolve().then(() => task(controller.signal)).then(finish, () => finish()).finally(() => {
          this.#running--;
          this.#waiting.values().next().value?.();
        });
      };
      const timer = setTimeout(cancel, timeoutMs);
      timer.unref?.();
      this.#cancel.add(cancel);
      if (this.#running < 2) start();
      else this.#waiting.add(start);
    });
  }

  cancelAll(): void {
    for (const cancel of this.#cancel) cancel();
  }
}
