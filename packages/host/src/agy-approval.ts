import { randomUUID } from "node:crypto";
import type { InteractionRequest, InteractionResponse, RuntimeCommand, RuntimeEvent } from "@orbis/protocol";
import { agyChildIdFromToolCallId } from "./agy-agent-tasks.js";
import { agyElicitation } from "./agy-elicitation.js";
import {
  RESTRICTED_AGY_TOOL_KINDS,
  canAutoApproveAgyTool,
  isSafeAgyAutoApprovalRequest,
  type AgyApprovalMode,
} from "./agy-permissions.js";
import { record, type AcpRequest, type JsonObject } from "./acp-client.js";
import type { SessionToolApprovalContext } from "./session-profile.js";

const extensionId = "orbis.agy.acp";
export const cancelAgyPermission = (rpc: AcpRequest): void => rpc.respond({ outcome: { outcome: "cancelled" } });
const selectPermission = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });

export interface AgyTrackedToolContext {
  readonly kind?: string | undefined;
  readonly acpTitle?: string | undefined;
  readonly toolName?: string | undefined;
  readonly rawInput?: unknown;
}

export interface AgyApprovalsOptions {
  readonly autoApproveTool?: ((toolName: string, kind?: string, context?: SessionToolApprovalContext) => boolean) | undefined;
  readonly richInteractions?: boolean | undefined;
}

/** The native callback and options stay in the owned connection. App IDs cannot select an unoffered option. */
export class AgyApprovals {
  readonly #pending = new Map<string, { rpc: AcpRequest; request: InteractionRequest; decode: (response: InteractionResponse) => JsonObject | undefined; timer: NodeJS.Timeout; childId?: string; toolCallId?: string }>();
  constructor(
    private readonly runtimeId: string,
    private readonly emit: (event: RuntimeEvent) => void,
    private readonly onChange?: () => void,
    private readonly options?: AgyApprovalsOptions,
  ) {}
  get pendingCount(): number { return this.#pending.size; }
  requests(): InteractionRequest[] { return [...this.#pending.values()].map(item => item.request); }
  waitingChildIds(): Set<string> {
    const ids = new Set<string>();
    for (const item of this.#pending.values()) if (item.childId) ids.add(item.childId);
    return ids;
  }

  add(rpc: AcpRequest, mode: AgyApprovalMode, tracked?: string | AgyTrackedToolContext): void {
    const trackedCtx: AgyTrackedToolContext | undefined = typeof tracked === "string" ? { kind: tracked } : tracked;
    const trackedKind = trackedCtx?.kind;
    const rawToolCallId = record(rpc.params.toolCall).toolCallId;
    const toolCallId = typeof rawToolCallId === "string" && rawToolCallId ? rawToolCallId : undefined;
    const childId = agyChildIdFromToolCallId(rawToolCallId);
    if (rpc.method === "elicitation/create") {
      if (this.options?.richInteractions === false) { rpc.respond({ action: "decline" }); return; }
      const form = agyElicitation(rpc.params);
      if (!form || this.#pending.size >= 16) { rpc.respond({ action: "decline" }); return; }
      const message = typeof rpc.params.message === "string" ? rpc.params.message.trim().slice(0, 512) : "";
      this.#add(rpc, { ...this.#identity(), title: message || "Antigravity CLI", kind: "questionnaire", questions: form.questions }, response => {
        const content = form.decode(response);
        return content ? { action: "accept", content } : undefined;
      }, childId, toolCallId);
      return;
    }
    const options = rpc.params.options;
    if (!Array.isArray(options) || options.length > 32) { cancelAgyPermission(rpc); return; }
    const selectable: { optionId: string; name: unknown; kind: "allow_once" | "reject_once"; meta: unknown }[] = [];
    const nativeIds = new Set<string>();
    for (const item of options) {
      const { optionId, name, kind, _meta } = record(item);
      if (typeof optionId !== "string" || !optionId.trim() || optionId.length > 512 || nativeIds.has(optionId)) {
        cancelAgyPermission(rpc); return;
      }
      nativeIds.add(optionId);
      // A session mode never writes a permanent native grant, even as a fallback.
      if (kind === "allow_once" || kind === "reject_once") selectable.push({ optionId, name, kind, meta: _meta });
    }
    const tool = record(rpc.params.toolCall);
    const rawName = typeof tool.name === "string" ? tool.name.trim() : "";
    const rawTitle = typeof tool.title === "string" ? tool.title.trim() : "";
    const displayToolName = rawTitle || rawName;
    const effectiveKind =
      typeof tool.kind === "string" && tool.kind.trim()
        ? tool.kind.trim()
        : typeof trackedKind === "string" && trackedKind.trim()
          ? trackedKind.trim()
          : undefined;
    const [once, anotherOnce] = selectable.filter(option => option.kind === "allow_once");
    // Prefer structured tool.name over display title so a spoofed title cannot shadow a real tool name;
    // never bypass interaction_* / agy.security.warning / kind-mismatch / restricted side-effect kinds.
    const approvalCandidateName = rawName || rawTitle || trackedCtx?.acpTitle || trackedCtx?.toolName || "";
    const approvalContext: SessionToolApprovalContext = {
      ...(rawName ? { rawName } : {}),
      ...(rawTitle ? { rawTitle } : {}),
      ...(trackedCtx?.acpTitle ? { trackedTitle: trackedCtx.acpTitle } : {}),
      ...(trackedCtx?.toolName ? { trackedToolName: trackedCtx.toolName } : {}),
      rawInput: tool.rawInput !== undefined ? tool.rawInput : trackedCtx?.rawInput,
    };
    const customAutoApproved = Boolean(
      once &&
        !anotherOnce &&
        this.options?.autoApproveTool &&
        approvalCandidateName &&
        isSafeAgyAutoApprovalRequest(rpc.params, once.meta, trackedKind) &&
        !(effectiveKind && RESTRICTED_AGY_TOOL_KINDS.has(effectiveKind)) &&
        this.options.autoApproveTool(approvalCandidateName, effectiveKind, approvalContext),
    );
    if (
      once &&
      !anotherOnce &&
      (customAutoApproved || canAutoApproveAgyTool(mode, rpc.params, once.meta, trackedKind))
    ) {
      rpc.respond(selectPermission(once.optionId));
      return;
    }
    if (!selectable.length || this.#pending.size >= 16) { cancelAgyPermission(rpc); return; }
    const choices = new Map<string, string>();
    const visible = selectable.map(({ optionId, name, kind }) => {
      const value = randomUUID();
      choices.set(value, optionId);
      return { value, label: typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : kind === "allow_once" ? "Allow once" : "Deny" };
    });
    const title = displayToolName ? displayToolName.slice(0, 512) : "Antigravity CLI";
    this.#add(rpc, { ...this.#identity(), kind: "select", title, toolName: title.slice(0, 256), options: visible }, response => {
      const optionId = response.kind === "select" ? choices.get(response.value) : undefined;
      return optionId ? selectPermission(optionId) : undefined;
    }, childId, toolCallId);
  }

  cancelForToolCall(toolCallId: string): void {
    if (!toolCallId || this.#pending.size === 0) return;
    const matching: string[] = [];
    for (const [requestId, item] of this.#pending) {
      if (item.toolCallId === toolCallId) matching.push(requestId);
    }
    for (const requestId of matching) this.#cancel(requestId, "cancelled");
  }

  #identity() { return { runtimeId: this.runtimeId, requestId: randomUUID(), extensionId, expiresAt: Date.now() + 120_000 }; }

  #add(rpc: AcpRequest, request: InteractionRequest, decode: (response: InteractionResponse) => JsonObject | undefined, childId?: string, toolCallId?: string): void {
    const timer = setTimeout(() => this.#cancel(request.requestId, "timeout"), request.expiresAt - Date.now());
    timer.unref();
    this.#pending.set(request.requestId, { rpc, request, decode, timer, ...(childId ? { childId } : {}), ...(toolCallId ? { toolCallId } : {}) });
    this.emit({ type: "interaction.requested", request });
    this.onChange?.();
  }

  respond(command: Extract<RuntimeCommand, { type: "interaction.respond" }>): boolean {
    const pending = this.#pending.get(command.requestId);
    if (!pending || command.extensionId !== extensionId) return false;
    if (pending.request.expiresAt <= Date.now()) { this.#cancel(command.requestId, "timeout"); return false; }
    if (command.response.kind === "cancel") { this.#cancel(command.requestId, "cancelled"); return true; }
    const response = pending.decode(command.response);
    if (!response) return false;
    this.#take(command.requestId);
    pending.rpc.respond(response);
    this.emit({ type: "interaction.resolved", requestId: command.requestId, source: "remote" });
    this.onChange?.();
    return true;
  }

  clear(reason: "cancelled" | "disconnected" | "owner_closed"): void {
    for (const id of this.#pending.keys()) this.#cancel(id, reason);
  }

  #take(requestId: string) {
    const item = this.#pending.get(requestId);
    if (!item) return;
    this.#pending.delete(requestId);
    clearTimeout(item.timer);
    return item;
  }

  #cancel(requestId: string, reason: "cancelled" | "timeout" | "disconnected" | "owner_closed"): void {
    const item = this.#take(requestId);
    if (!item) return;
    try {
      if (item.rpc.method === "elicitation/create") item.rpc.respond({ action: "cancel" });
      else cancelAgyPermission(item.rpc);
    } catch { /* The pending request no longer owns a writable pipe. */ }
    this.emit({ type: "interaction.cancelled", requestId, reason });
    this.onChange?.();
  }
}
