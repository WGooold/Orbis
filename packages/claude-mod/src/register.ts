import type { Hook, Register } from "claude-code";

type Api = Parameters<Hook<"session.start">>[0];
type Connection = { activity: boolean; reportedActivity?: string; runtimeId: string; generation: string; sessionId: string; descriptor: Descriptor };
type Descriptor = { url: string; token: string };
type HelloReply = { ok: true; runtimeId: string; generation: string; resumed?: boolean } | { ok: false; error: string };
type PollReply = { ok: true; commands: { commandId: string; command: RemoteCommand }[]; pendingInteractions?: number;
  questionAnswers?: QuestionAnswer[] } | { ok: false; error: string };
type QuestionAnswer = { toolCallId: string; answers: Record<string, string> } | { toolCallId: string; deny: string };
type ToolCall = Parameters<Hook<"tool.call">>[1];
type ToolNext = Parameters<Hook<"tool.call">>[2];
type BridgeEvent = Record<string, unknown>;
type RemoteCommand = {
  type: "user_message"; text: string; messageId?: string; delivery?: "steer" | "followUp";
} | { type: "slash"; name: string; args: string } | { type: "stop" };
type CachedCommand = { state: "running"; commandType: "user_message" | "slash" } |
  { state: "running"; commandType: "stop"; turnId: string } | { state: "result"; event: BridgeEvent };

const INSTANCE_ID = crypto.randomUUID();
const COMMAND_CACHE_LIMIT = 128;
const MAX_HTTP_BODY = 240_000;
/** Polls between unchanged state reports (750 ms each). */
const STATE_EVERY = 20;
/** A Host refusal is not retried at poll speed. */
const REJECTED_RETRY_MS = 60_000;
const RESERVED_TOOL_FIELDS = new Set(["tool", "tool_use_id", "agentId", "requestMeta", "consent"]);
const commands = new Map<string, CachedCommand>();
// A successful submit can mean queued. Match only the main turn's actual text,
// locally; never forward the worker envelope or infer ownership from busy/idle.
const workerPrompts = new Map<string, string>();
/** Native AskUserQuestion calls also shown on the phone, by tool call, until either side answers. */
const questionWaiters = new Map<string, (answer: QuestionAnswer) => void>();
let connection: Connection | undefined;
let connecting: { epoch: number; promise: Promise<Connection | undefined> } | undefined;
let activeTurnId: string | undefined;
let activeTurnMeta: {
  turnId: string;
  sessionId: string;
  startedAt: number;
  workerCommandId?: string;
  announcedGenerations: Set<string>;
} | undefined;
const activeCompactions = new Set<symbol>();
// Main-loop response rows belong to the native step until its next request or turn completion.
// A step can append several UUIDs; neither text equality nor row order identifies a message.
let activeStep: {
  turnId: string;
  sessionId: string;
  stepIndex: number;
  uuids: string[];
  target: Connection | undefined;
  hadTarget: boolean;
  flushPending?: () => Promise<void>;
} | undefined;
let polling = false;
let pollingTimer: ReturnType<Api["clock"]["every"]> | undefined;
let probeTimer: ReturnType<Api["clock"]["after"]> | undefined;
let polls = 0;
let reportedState: { connection: Connection; encoded: string } | undefined;
let reporting = false;
let rejected: { error: string; until: number; descriptor: Descriptor } | undefined;
let unsupportedDesktopHost: Descriptor | undefined;
let status: string | undefined;
type BridgeMode = "inactive" | "terminal" | "desktop-candidate" | "desktop";
let bridgeMode: BridgeMode = "inactive";
let sessionEpoch = 0;
const DESKTOP_HELLO_PATH = "/v1/claude/mods/desktop/hello";
const DESKTOP_RETRY_DELAYS_MS = [300, 800, 2_000, 4_500, 9_000] as const;
const DESKTOP_ENTRYPOINTS = new Set([
  "claude-desktop",
  "claude-desktop-3p",
  "local-agent",
  "local_agent",
  "sdk",
  "sdk-ts",
]);
let nativeWaitingDialog = false;
let readingTasks = false;
let reportedTasks: { connection: Connection; encoded: string; at: number } | undefined;
type TaskStatus = "pending" | "running" | "waiting" | "idle" | "completed" | "failed" | "killed" | "unknown";
type InventoryItem = { id: string; parentId?: string; title: string; kind: string; status: TaskStatus };
const TASK_STATUSES = new Set<string>(["pending", "running", "waiting", "idle", "completed", "failed", "killed", "unknown"]);
/**
 * S60: background shells and Monitors of one native session. `agent.list` does not hold them.
 * A Bash / Monitor result adds one as it starts and a TaskStop result marks it stopped; the
 * session's own in-flight list on Stop / SubagentStop replaces the ledger, which is how an
 * ended task leaves. A Claude Code without that list (`supported: false`) reports none.
 */
let backgroundWork: { sessionId: string; items: Map<string, InventoryItem>; supported?: boolean } | undefined;
let permissionMode: { sessionId: string; mode: string } | undefined;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";
let selectedEffort: Effort | undefined;
// settings.read() excludes --effort and native model defaults. Retain the first
// main request's resolved effort only while its native selection inputs agree.
let observedEffort: { sessionId: string; model: string; modelSetting: unknown; setting: unknown; value?: string } | undefined;
let turnSelection: { turnId: string; model?: string; selectedModel?: string; effort?: Effort | number; captured: boolean } | undefined;
let currentTurnConfiguration: { turnId: string; requestIndex?: number; model?: { provider: string; id: string }; thinkingLevel?: string | null } | null = null;

export const register: Register = on => {
  on("classic.PermissionRequest", async ($, event, next) => {
    if (bridgeMode === "inactive") return await next(event);
    const epoch = sessionEpoch;
    const desktopSurface = bridgeMode === "desktop" || bridgeMode === "desktop-candidate";
    let descriptor: Descriptor | undefined;
    if (desktopSurface) {
      // Re-verify the live Host descriptor and Desktop opt-in before sending tool
      // input in case the Host restarted or toggled Claude integration between polls.
      const current = await resolveSessionConnection($, {
        allowCandidate: true,
        reverifyDesktop: true,
      }).catch(() => undefined);
      if (!current || current.sessionId !== event.session_id || epoch !== sessionEpoch) {
        return await next(event);
      }
      descriptor = current.descriptor;
    } else {
      descriptor = connection?.descriptor ?? await readDescriptor($);
    }
    if (descriptor === undefined) return await next(event);
    const clientPollId = crypto.randomUUID();
    let pendingRequestId: string | undefined;
    const onAbort = (): void => {
      void request($, "/v1/claude/hook", { _orbis_abort_client_id: clientPollId }, descriptor).catch(() => undefined);
    };
    next.signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (!next.signal.aborted) {
        const payload = pendingRequestId === undefined
          ? { ...event, _orbis_client_id: clientPollId, _orbis_poll_ms: 20_000 }
          : { _orbis_resume_id: pendingRequestId, _orbis_poll_ms: 20_000 };
        const response = await request<{
          orbisPendingRequestId?: string;
          hookSpecificOutput?: { decision?: { behavior?: string } };
        }>($, "/v1/claude/hook", payload, descriptor);
        if (
          desktopSurface
          && (
            epoch !== sessionEpoch
            || bridgeMode !== "desktop"
            || !connection
            || connection.sessionId !== event.session_id
            || !sameDescriptor(connection.descriptor, descriptor)
          )
        ) {
          break;
        }
        if (!response.ok || response.body === undefined) break;
        if (typeof response.body.orbisPendingRequestId === "string" && response.body.orbisPendingRequestId.length > 0) {
          pendingRequestId = response.body.orbisPendingRequestId;
          continue;
        }
        const decision = response.body.hookSpecificOutput?.decision;
        if (isRecord(decision) && (decision.behavior === "allow" || decision.behavior === "deny")) {
          return { decision: decision as import("claude-code").PermissionRequestDecision };
        }
        break;
      }
    } catch {
      // Without a usable Host answer, make no decision: the native TUI dialog stays in charge.
    } finally {
      next.signal.removeEventListener("abort", onAbort);
    }
    return await next(event);
  });
  // Native classic events include the effective mode even before the first prompt.
  on("classic.*", async ($, event, next) => {
    if ("permission_mode" in event && typeof event.permission_mode === "string" && typeof event.session_id === "string"
      && !("agent_id" in event && event.agent_id)) {
      permissionMode = { sessionId: event.session_id, mode: event.permission_mode };
      void reportState($, true);
    }
    if ("hook_event_name" in event && event.hook_event_name === "StopFailure" && !("agent_id" in event && event.agent_id)
      && connection !== undefined && connection.sessionId === event.session_id) {
      // Error details and the last assistant message can contain private data.
      await postEvent($, connection, { type: "turn.failure", turnId: activeTurnId,
        authentication: event.error === "authentication_failed" || event.error === "cloud_credential_error" });
    }
    if ("hook_event_name" in event && (event.hook_event_name === "Stop" || event.hook_event_name === "SubagentStop")) {
      reconcileBackgroundWork($, event.session_id, event.background_tasks);
    }
    return await next(event);
  });
  on("session.start", async ($, event, next) => {
    const epoch = ++sessionEpoch;
    pollingTimer?.cancel();
    pollingTimer = undefined;
    probeTimer?.cancel();
    probeTimer = undefined;
    connection = undefined;
    connecting = undefined;
    unsupportedDesktopHost = undefined;
    activeTurnId = undefined;
    activeTurnMeta = undefined;
    activeStep = undefined;
    currentTurnConfiguration = null;
    turnSelection = undefined;
    const terminal = event.isInteractive && event.surface === "terminal";
    const desktopCandidate = !terminal && ((event.isInteractive && event.surface === "desktop") || event.surface === null);
    bridgeMode = terminal ? "terminal" : desktopCandidate ? "desktop-candidate" : "inactive";
    const result = await next(event);
    if (epoch !== sessionEpoch) return result;
    if (bridgeMode === "terminal") {
      activateBridgePolling($, epoch);
    } else if (bridgeMode === "desktop-candidate") {
      void probeDesktopSession($, epoch, 0);
    }
    return result;
  });

  on("command.run", { command: "orbis-local" }, async $ => {
    const delivered = await emit($, { type: "interactions.local" });
    return { text: delivered ? "Orbis：待回答的请求已交回电脑。" : "Orbis：没有连上 Host，请直接在电脑上回答。" };
  });

  on("session.append", async ($, event, next) => {
    if (event.agentId !== undefined) return await next(event);
    const step = event.agentId === undefined && event.door === "response" && event.message.type === "assistant"
      ? activeStep : undefined;
    // Reserve before native storage: a sync triggered by another event must not publish the row
    // while its streaming twin is still live. The UUID is pinned by the public append contract.
    if (step?.target !== undefined) {
      const reservation = { type: "turn.step.row", turnId: step.turnId, stepIndex: step.stepIndex, uuid: event.uuid } as const;
      const wasActiveTarget = connection === step.target;
      let reserved = await postEvent($, step.target, reservation);
      if (!reserved && (wasActiveTarget || connection === undefined)) {
        // Reconnect before storage is announced; an unacknowledged reservation cannot safely
        // share a generation with the canonical append. Keep old-step chunks on their target.
        connection = undefined;
        const replacement = await resolveSessionConnection($);
        if (replacement !== undefined) {
          step.target = replacement;
          reserved = await postEvent($, replacement, reservation);
        } else if (bridgeMode !== "terminal") {
          // Desktop Host went offline or disabled Desktop opt-in: no remote streaming twin
          // exists anymore, so detach remote step projection without blocking native storage.
          step.target = undefined;
        }
      }
      if (!reserved && step.target !== undefined) {
        if (bridgeMode !== "terminal" && connection === undefined) {
          step.target = undefined;
        } else {
          throw new Error("Orbis Host 未确认 Claude 步骤身份，已阻止无身份交接。");
        }
      }
    }
    const stored = await next(event);
    if (!("message" in stored) || stored.message === undefined || stored.uuid === undefined) return stored;
    if (step !== undefined) step.uuids.push(stored.uuid);
    await emit($, { type: "session.append", uuid: stored.uuid, door: event.door });
    return stored;
  });

  on("session.compact", async ($, event, next) => {
    const owner = Symbol("compaction");
    activeCompactions.add(owner);
    const target = await resolveSessionConnection($);
    if (target) await postEvent($, target, { type: "compaction", phase: "running" });
    try {
      const result = await next(event);
      if (target) await postEvent($, target, { type: "compaction", phase: "idle" });
      return result;
    } catch (error) {
      if (target) await postEvent($, target, { type: "compaction", phase: "failed" });
      throw error;
    } finally { activeCompactions.delete(owner); }
  });

  on("turn.start", async ($, event, next) => {
    if (event.agentId === undefined) {
      const workerCommandId = [...workerPrompts].find(([, text]) => text === event.text)?.[0];
      if (workerCommandId) workerPrompts.delete(workerCommandId);
      const [sessionId, startedAt] = await Promise.all([
        $.session.id().catch(() => ""),
        $.clock.now(),
      ]);
      activeTurnId = event.turnId;
      activeTurnMeta = {
        turnId: event.turnId,
        sessionId,
        startedAt,
        ...(workerCommandId ? { workerCommandId } : {}),
        announcedGenerations: new Set(),
      };
      currentTurnConfiguration = { turnId: event.turnId };
      turnSelection = { turnId: event.turnId, ...(selectedEffort === undefined ? {} : { effort: selectedEffort }), captured: false };
      // Resolve the live session connection first (handling `/clear` rotation and
      // late-starting Desktop Hosts); `connectOnce` also announces `activeTurnMeta`
      // on newly established generations.
      const target = await resolveSessionConnection($, { allowCandidate: true }).catch(() => undefined);
      if (
        target !== undefined
        && activeTurnMeta?.turnId === event.turnId
        && !activeTurnMeta.announcedGenerations.has(target.generation)
      ) {
        const delivered = await postEvent($, target, {
          type: "turn.start",
          turnId: event.turnId,
          ...(workerCommandId ? { workerCommandId } : {}),
          startedAt,
        }).catch(() => false);
        if (delivered && activeTurnMeta?.turnId === event.turnId) {
          activeTurnMeta.announcedGenerations.add(target.generation);
        }
      }
    }
    return await next(event);
  });

  on("turn.step", async function* ($, event, next) {
    if (event.agentId === undefined) {
      await finishStep($);
      const initialTarget = await resolveSessionConnection($);
      const stepSessionId = activeTurnMeta?.turnId === event.turnId
        ? activeTurnMeta.sessionId
        : await $.session.id().catch(() => "");
      activeStep = {
        turnId: event.turnId,
        sessionId: stepSessionId,
        stepIndex: event.index,
        uuids: [],
        target: initialTarget,
        hadTarget: initialTarget !== undefined,
      };
    }
    const step = event.agentId === undefined ? activeStep : undefined;
    if (event.agentId === undefined && turnSelection?.turnId === event.turnId) {
      if (!turnSelection.captured) {
        turnSelection.model = event.model;
        turnSelection.effort ??= event.effort;
        turnSelection.captured = true;
        const [sessionId, model, rows, settings] = await Promise.all([
          $.session.id().catch(() => undefined), $.session.model().catch(() => undefined), $.config.list().catch(() => undefined),
          $.settings.read().catch(() => undefined),
        ]);
        // A fallback model (or a failed getter) cannot establish the selected session's effort.
        observedEffort = sessionId !== undefined && model === event.model && rows !== undefined && settings !== undefined
          ? { sessionId, model, modelSetting: rows.find(row => row.key === "model")?.value, setting: settings.effortLevel,
            ...(event.effort === undefined ? {} : { value: String(event.effort) }) } : undefined;
      }
      // Native turn.step is the documented per-request setter. Pin a turn's
      // values so a phone change during streaming affects the next turn only.
      event = { ...event, ...(turnSelection.selectedModel !== undefined && event.model === turnSelection.selectedModel && turnSelection.model !== undefined
        ? { model: turnSelection.model } : {}),
        ...(turnSelection.effort === undefined ? {} : { effort: turnSelection.effort }) };
    }
    if (event.agentId === undefined && activeTurnId === event.turnId) {
      currentTurnConfiguration = { turnId: event.turnId, requestIndex: event.index, model: { provider: "claude-code", id: event.model },
        thinkingLevel: event.effort === undefined ? null : String(event.effort) };
      // Publish the effective request after pinning, including native fallback models.
      await emit($, { type: "session.state", state: { currentTurnConfiguration } });
    }
    const stream = next(event);
    let pending: { blockIndex: number; contentType: "text" | "thinking"; delta: string }[] = [];
    let pendingChars = 0;
    const flush = async (): Promise<void> => {
      if (pending.length === 0 || event.agentId !== undefined) return;
      if (step?.target !== undefined) {
        const chunks = pending;
        pending = [];
        pendingChars = 0;
        for (let offset = 0; offset < chunks.length; offset += 64) {
          if (step.target === undefined) break;
          await postEvent($, step.target, {
            type: "turn.step.chunks",
            turnId: event.turnId,
            stepIndex: event.index,
            chunks: chunks.slice(offset, offset + 64),
          });
        }
        return;
      }
      // Retain up to 64 KB of pre-handshake prefix only while a delayed Desktop
      // session has never bound a remote source yet; drop immediately once a
      // previously bound source disconnects.
      if (step === undefined || step.hadTarget || pendingChars > 65_536) {
        pending = [];
        pendingChars = 0;
      }
    };
    if (step !== undefined) step.flushPending = flush;
    try {
      for await (const chunk of stream) {
        if (event.agentId === undefined && (chunk.kind === "text" || chunk.kind === "thinking")) {
          const last = pending.at(-1);
          if (
            step?.target === undefined
            && last !== undefined
            && last.blockIndex === chunk.index
            && last.contentType === chunk.kind
            && last.delta.length + chunk.text.length <= 8_192
          ) {
            last.delta += chunk.text;
          } else {
            pending.push({ blockIndex: chunk.index, contentType: chunk.kind, delta: chunk.text });
          }
          pendingChars += chunk.text.length;
          if (pending.length >= 8 || pendingChars >= 768) await flush();
        }
        yield chunk;
      }
      await flush();
      return await stream.result;
    } finally {
      if (step !== undefined && step.flushPending === flush) step.flushPending = undefined;
    }
  });

  on("turn.complete", async ($, event, next) => {
    const childTarget = event.agentId === undefined ? undefined : connection;
    if (event.agentId === undefined && activeStep?.turnId === event.turnId) await finishStep($);
    const result = await next(event);
    if (event.agentId !== undefined && childTarget) {
      await postEvent($, childTarget, { type: "task.turn.finished", agentId: event.agentId });
    }
    if (event.agentId === undefined) {
      try {
        const nativeEvent = { type: "turn.complete", turnId: event.turnId, durationMs: event.durationMs,
          answer: clipText(event.answer, 64_000), reason: event.reason, isAborted: event.isAborted } satisfies BridgeEvent;
        const stopCommandIds = [...commands].flatMap(([commandId, cached]) =>
          cached.state === "running" && cached.commandType === "stop" && cached.turnId === event.turnId ? [commandId] : []);
        const delivered = await emit($, nativeEvent);
        for (const commandId of stopCommandIds) {
          if (delivered) commands.delete(commandId);
          else commands.set(commandId, { state: "result", event: nativeEvent });
        }
      } finally {
        // Native completion always settles local turn state, even if Host is unreachable.
        if (activeTurnId === event.turnId) {
          activeTurnId = undefined;
          activeTurnMeta = undefined;
          currentTurnConfiguration = null;
        }
      }
      // Context fill and the model can change with every turn.
      void reportState($, true);
    }
    return result;
  });

  on("tool.call", async ($, event, next) => {
    const desktopSurface = bridgeMode === "desktop" || bridgeMode === "desktop-candidate";
    // Re-verify Desktop opt-in before emitting any event carrying AskUserQuestion text.
    const verifiedQuestionTarget = event.tool === "AskUserQuestion" && desktopSurface
      ? await resolveSessionConnection($, { allowCandidate: true, reverifyDesktop: true }).catch(() => undefined)
      : undefined;
    // Children have their own task identity. Their tool output is not a main-loop reply.
    if (event.agentId !== undefined) {
      const target = event.tool === "AskUserQuestion" && desktopSurface
        ? verifiedQuestionTarget
        : connection;
      const result = await runTool($, event, next, verifiedQuestionTarget);
      await noteBackgroundWork($, event, result).catch(() => undefined);
      if (target) await postEvent($, target, { type: "task.tool.finished", agentId: event.agentId,
        toolName: event.tool, toolCallId: event.tool_use_id,
        arguments: boundedValue(Object.fromEntries(Object.entries(event).filter(([key]) => !RESERVED_TOOL_FIELDS.has(key))), 24_000) });
      return result;
    }
    const toolName = event.tool;
    const toolCallId = event.tool_use_id;
    // The tool's own input, as a Hook's `tool_input` carries it: the engine's reserved fields left out.
    const argumentsValue = Object.fromEntries(Object.entries(event).filter(([key]) => !RESERVED_TOOL_FIELDS.has(key)));
    const skipRemoteQuestion = event.tool === "AskUserQuestion" && desktopSurface && verifiedQuestionTarget === undefined;
    if (!skipRemoteQuestion) {
      await emit($, { type: "tool.started", toolCallId, toolName, arguments: boundedValue(argumentsValue, 24_000) });
    }
    const result = await runTool($, event, next, verifiedQuestionTarget);
    await noteBackgroundWork($, event, result).catch(() => undefined);
    const resultRecord = result as { deny?: unknown; result?: unknown; text?: unknown; isError?: unknown };
    if (!skipRemoteQuestion) {
      await emit($, { type: "tool.finished", toolCallId, toolName,
        result: boundedValue(withoutToolMedia(resultRecord.result ?? resultRecord.text ?? resultRecord.deny ?? null), 24_000),
        isError: resultRecord.isError === true || typeof resultRecord.deny === "string" });
    }
    return result;
  }).catch(($, event, next) => next(event));
};

/**
 * AskUserQuestion stays answerable on both sides. The Host shows the question on the phone first,
 * then the native dialog opens; the first answer wins, and returning while the dialog is open
 * closes it. Without that acknowledgement (no Host, or an older one) only the native call runs.
 */
async function runTool(
  $: Api,
  event: ToolCall,
  next: ToolNext,
  preverifiedDesktopTarget?: Connection,
): ReturnType<ToolNext> {
  if (event.tool !== "AskUserQuestion" || bridgeMode === "inactive" || event.tool_use_id === undefined) {
    return await next(event);
  }
  const toolCallId = event.tool_use_id;
  const target = bridgeMode === "desktop" || bridgeMode === "desktop-candidate"
    ? preverifiedDesktopTarget
    : await resolveSessionConnection($);
  const shown = target !== undefined && await postEvent($, target, { type: "question.requested", toolCallId,
    ...(event.agentId === undefined ? {} : { agentId: event.agentId }), questions: event.questions });
  if (!shown) return await next(event);
  let answered!: (answer: QuestionAnswer) => void;
  const remote = new Promise<QuestionAnswer>(resolve => { answered = resolve; });
  questionWaiters.set(toolCallId, answered);
  const native = next(event);
  try {
    const first = await Promise.race([native.then(result => ({ result })), remote.then(answer => ({ answer }))]);
    if ("result" in first) return first.result;
    // The closed dialog settles the native call as declined; the phone answer replaces it.
    native.catch(() => undefined);
    return "deny" in first.answer ? { deny: first.answer.deny }
      : { result: { questions: event.questions, answers: first.answer.answers } };
  } finally { questionWaiters.delete(toolCallId); }
}

function isBridgeActive(): boolean {
  return bridgeMode === "terminal" || bridgeMode === "desktop";
}

function activateBridgePolling($: Api, epoch: number): void {
  if (epoch !== sessionEpoch || !isBridgeActive()) return;
  // Lets the person at the computer take back interactions that were sent to a phone.
  void $.command.register({
    name: "orbis-local",
    description: "把已发到手机的权限请求和问题收回到电脑上回答",
    immediate: true,
  }).catch(() => undefined);
  void poll($);
  if (pollingTimer === undefined) {
    pollingTimer = $.clock.every(750, () => {
      void poll($);
    });
  }
}

async function isLocalDesktopCandidate($: Api): Promise<boolean> {
  if (
    await $.env.get("ORBIS_CLAUDE_LAUNCH_ID")
    || await $.env.get("SSH_CONNECTION")
    || await $.env.get("WSL_DISTRO_NAME")
    || await $.env.get("CLAUDE_CODE_REMOTE")
  ) {
    return false;
  }
  const userProfile = await $.env.get("USERPROFILE");
  const home = await $.env.get("HOME");
  const hasLocalHome = (userProfile !== undefined && /^[a-z]:[\\/]/iu.test(userProfile))
    || (home !== undefined && home.startsWith("/"));
  if (!hasLocalHome) return false;
  const entrypoint = await $.env.get("CLAUDE_CODE_ENTRYPOINT");
  if (entrypoint && !DESKTOP_ENTRYPOINTS.has(entrypoint)) return false;
  const info = await $.session.info().catch(() => undefined) as {
    isWorkspaceRemote?: boolean;
    isHosted?: boolean;
    platform?: string;
  } | undefined;
  if (info?.isWorkspaceRemote || info?.isHosted) return false;
  if (info?.platform && !["windows", "darwin", "macos", "unknown"].includes(info.platform)) {
    return false;
  }
  return true;
}

// SDK-hosted local Code engines inside Claude Desktop can report `surface: null`
// at startup. Treat them strictly as unverified candidates until the local Host
// confirms both the live engine registration and the matching Desktop Code record.
async function probeDesktopSession($: Api, epoch: number, attempt: number): Promise<void> {
  if (epoch !== sessionEpoch || bridgeMode !== "desktop-candidate") return;
  try {
    const eligible = await isLocalDesktopCandidate($);
    if (epoch !== sessionEpoch || bridgeMode !== "desktop-candidate") return;
    if (!eligible) {
      bridgeMode = "inactive";
      return;
    }
    const linked = await connect($, true);
    if (epoch !== sessionEpoch || bridgeMode !== "desktop-candidate") return;
    if (linked !== undefined) {
      bridgeMode = "desktop";
      activateBridgePolling($, epoch);
      return;
    }
    if (unsupportedDesktopHost !== undefined) return;
  } catch {
    // Host or native session registration file may settle right after engine startup.
  }
  const delayMs = DESKTOP_RETRY_DELAYS_MS[attempt];
  if (delayMs !== undefined && epoch === sessionEpoch && bridgeMode === "desktop-candidate") {
    probeTimer = $.clock.after(delayMs, () => {
      probeTimer = undefined;
      void probeDesktopSession($, epoch, attempt + 1);
    });
  }
}

async function poll($: Api): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const current = await connect($);
    if (current === undefined) return;
    if (current.activity) await reportActivity($, current);
    if (connection !== current) return;
    void reportTasks($, current).catch(() => undefined);
    if (connection !== current) return;
    const response = await request<PollReply>($, "/v1/claude/mods/poll", {
      runtimeId: current.runtimeId, generation: current.generation,
    }, current.descriptor);
    if (!await isLiveConnection($, current)) return;
    const body = response.body;
    if (!response.ok || body === undefined || body.ok !== true) {
      const error = body !== undefined && "error" in body ? body.error : undefined;
      if (connection === current && (response.status === 401 || error === "stale_generation" || error === "bridge_offline")) {
        connection = undefined;
        showStatus($, bridgeMode === "desktop" ? undefined : "Orbis：Host 连接已断开，正在自动重连…");
      }
      return;
    }
    const pending = body.pendingInteractions ?? 0;
    const autoLocalDialog = pending === 0 && nativeWaitingDialog &&
      permissionMode?.sessionId === current.sessionId && permissionMode.mode === "auto";
    showStatus($, pending > 0
      ? `Orbis：${pending} 个请求已发到手机等待回答；要在电脑上回答，输入 /orbis-local`
      : autoLocalDialog
        ? "Orbis：自动模式的本地确认不会发往手机；按 Shift+Tab 切换权限模式即可在手机审批"
        : undefined);
    // Never awaited here: a submit or command can wait for the turn, and polling must go on
    // or the Host lease lapses. The command cache keeps a repeated poll from running it twice.
    for (const item of body.commands) void runCommand($, current, item.commandId, item.command);
    // The Host repeats an answer until the call finishes; a call already answered has no waiter.
    for (const answer of body.questionAnswers ?? []) questionWaiters.get(answer.toolCallId)?.(answer);
    if (++polls % STATE_EVERY === 0) void reportState($, false);
  } catch {
    // Keep a generation across a transient request failure. The next poll still
    // rediscovers the Host, whose port and token change after a restart.
    showStatus($, "Orbis：Host 连接已断开，正在自动重连…");
  } finally {
    polling = false;
  }
}

/** Full native inventory, independent of main turn boundaries; old reads cannot cross sessions. */
async function reportTasks($: Api, target: Connection): Promise<void> {
  if (readingTasks) return;
  readingTasks = true;
  try {
    const started = await $.clock.now();
    let tasks: { availability: "ready" | "unknown"; items: { id: string; parentId?: string; title: string; kind: string; status: string }[]; truncated: boolean };
    try {
      const agents = await $.agent.list();
      const agentItems = agents.map(agent => ({
        id: agent.id, ...(agent.parentId ? { parentId: agent.parentId } : {}),
        title: clipText(agent.description || agent.name || agent.type, 256), kind: clipText(agent.type, 128),
        // A pane teammate has no loop here: its roster may survive the process. Do not claim liveness.
        status: agent.teammateId === agent.id && !["completed", "failed", "killed"].includes(agent.status) ? "unknown" : agent.status,
      }));
      // One sender for the whole inventory: agents stay agent.list's, the ledger adds the rest by its own ids.
      const agentIds = new Set(agentItems.map(item => item.id));
      const work = backgroundWork?.sessionId === target.sessionId && backgroundWork.supported !== false
        ? [...backgroundWork.items.values()].filter(item => !agentIds.has(item.id)) : [];
      const items = [...agentItems, ...work];
      if (items.length > 256) tasks = { availability: "unknown", items: [], truncated: true };
      else tasks = { availability: "ready", truncated: false, items: items.sort((a, b) => a.id.localeCompare(b.id)) };
    } catch { tasks = { availability: "unknown", items: [], truncated: false }; }
    if (connection !== target || await $.session.id() !== target.sessionId) return;
    const at = await $.clock.now();
    // A slow source read cannot renew liveness with an old snapshot.
    if (at - started > 3_000) tasks = { availability: "unknown", items: [], truncated: false };
    const encoded = JSON.stringify(tasks);
    if (reportedTasks?.connection === target && reportedTasks.encoded === encoded && at - reportedTasks.at < 3_000) return;
    if (await postEvent($, target, { type: "tasks.snapshot", tasks })) reportedTasks = { connection: target, encoded, at };
  } finally { readingTasks = false; }
}

async function workLedger($: Api): Promise<NonNullable<typeof backgroundWork>> {
  const sessionId = await $.session.id();
  if (backgroundWork?.sessionId !== sessionId) backgroundWork = { sessionId, items: new Map() };
  return backgroundWork;
}

/** A started or stopped task, read from the tool's own result record, never its text. */
async function noteBackgroundWork($: Api, event: ToolCall, result: unknown): Promise<void> {
  const record = isRecord(result) ? result.result : undefined;
  if (!isRecord(record)) return;
  const id = event.tool === "Bash" ? record.backgroundTaskId : event.tool === "Monitor" ? record.taskId : undefined;
  const stopped = event.tool === "TaskStop" ? record.task_id : undefined;
  if (!validTaskId(id) && !validTaskId(stopped)) return;
  const ledger = await workLedger($);
  if (ledger.supported === false) return;
  if (validTaskId(id)) {
    const description = (event as Record<string, unknown>).description;
    // The description names the task; a raw command line can carry credentials.
    ledger.items.set(id, { id, ...(event.agentId === undefined ? {} : { parentId: event.agentId }),
      title: typeof description === "string" ? clipText(description, 120) : "",
      kind: event.tool === "Bash" ? "shell" : "monitor", status: "running" });
  } else {
    const known = ledger.items.get(stopped as string);
    if (known === undefined) return;
    ledger.items.set(known.id, { ...known, status: "killed" });
  }
  if (connection !== undefined) void reportTasks($, connection).catch(() => undefined);
}

/** The session's in-flight list replaces the ledger; agents in it remain agent.list's. */
function reconcileBackgroundWork($: Api, sessionId: unknown, inFlight: unknown): void {
  if (typeof sessionId !== "string" || sessionId === "") return;
  if (backgroundWork?.sessionId !== sessionId) backgroundWork = { sessionId, items: new Map() };
  const ledger = backgroundWork;
  if (!Array.isArray(inFlight)) {
    ledger.supported = false;
    ledger.items.clear();
  } else {
    ledger.supported = true;
    const items = new Map<string, InventoryItem>();
    for (const task of inFlight) {
      if (!isRecord(task) || !validTaskId(task.id) || task.type === "subagent") continue;
      const known = ledger.items.get(task.id);
      // Without a description of its own, a shell's falls back to its command line, credentials included.
      const description = typeof task.description === "string" && task.description !== "" &&
        !(typeof task.command === "string" && task.command.startsWith(task.description)) ? task.description : undefined;
      items.set(task.id, { id: task.id, ...(known?.parentId === undefined ? {} : { parentId: known.parentId }),
        title: description === undefined ? known?.title ?? "" : clipText(description, 120),
        // The list labels a Monitor's command as a shell; the call that started it knows better.
        kind: known?.kind ?? (typeof task.type === "string" && task.type !== "" ? clipText(task.type, 40) : "task"),
        status: typeof task.status === "string" && TASK_STATUSES.has(task.status) ? task.status as TaskStatus : "unknown" });
    }
    ledger.items = items;
  }
  if (connection !== undefined) void reportTasks($, connection).catch(() => undefined);
}

function validTaskId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 256;
}

async function isLiveConnection($: Api, target: Connection): Promise<boolean> {
  if (connection !== target) return false;
  const liveSessionId = await $.session.id().catch(() => undefined);
  if (liveSessionId !== target.sessionId) {
    if (connection === target) {
      connection = undefined;
      if (activeStep?.target === target) activeStep.target = undefined;
    }
    return false;
  }
  return true;
}

async function resolveSessionConnection(
  $: Api,
  options?: { allowCandidate?: boolean; reverifyDesktop?: boolean },
): Promise<Connection | undefined> {
  if (bridgeMode === "inactive") return undefined;
  const epoch = sessionEpoch;
  // Serialize lifecycle events (such as `turn.complete`) behind an in-flight
  // handshake so `turn.start` announcement finishes before `turn.complete` reads `bridgeMode`.
  if (!options?.reverifyDesktop && connecting !== undefined && connecting.epoch === epoch) {
    await connecting.promise.catch(() => undefined);
    if (epoch !== sessionEpoch) return undefined;
  }
  const allowCandidate = options?.allowCandidate === true;
  if (bridgeMode === "desktop-candidate" && !allowCandidate) return undefined;
  const currentSessionId = await $.session.id().catch(() => undefined);
  if (!currentSessionId) return undefined;
  if (connection !== undefined && connection.sessionId !== currentSessionId) {
    connection = undefined;
    if (activeStep) activeStep.target = undefined;
  }
  if (connection !== undefined && !options?.reverifyDesktop) {
    return connection;
  }
  return await connect($, allowCandidate, options?.reverifyDesktop === true);
}

async function connect($: Api, allowDesktopCandidate = false, reverifyDesktop = false): Promise<Connection | undefined> {
  const epoch = sessionEpoch;
  if (!reverifyDesktop && connecting !== undefined && connecting.epoch === epoch) return connecting.promise;
  const promise = connectOnce($, epoch, allowDesktopCandidate, reverifyDesktop);
  const current = { epoch, promise };
  connecting = current;
  try { return await promise; }
  finally { if (connecting === current) connecting = undefined; }
}

async function connectOnce(
  $: Api,
  epoch: number,
  allowDesktopCandidate = false,
  reverifyDesktop = false,
): Promise<Connection | undefined> {
  const desktopTransport = bridgeMode === "desktop" || (allowDesktopCandidate && bridgeMode === "desktop-candidate");
  if (!desktopTransport && bridgeMode !== "terminal") return undefined;
  if (bridgeMode === "desktop-candidate") {
    const eligible = await isLocalDesktopCandidate($);
    if (epoch !== sessionEpoch) return undefined;
    if (!eligible) {
      if (bridgeMode === "desktop-candidate") bridgeMode = "inactive";
      return undefined;
    }
  }
  const sessionId = await $.session.id().catch(() => "");
  if (!sessionId || epoch !== sessionEpoch) return undefined;
  // A cached endpoint can stay unreachable forever: Host restarts on a random
  // port and with a new token. Read discovery even while we have a generation.
  const descriptor = await readDescriptor($);
  if (epoch !== sessionEpoch) return undefined;
  if (descriptor === undefined) {
    if (desktopTransport) {
      connection = undefined;
      if (activeStep) activeStep.target = undefined;
      showStatus($, undefined);
    } else {
      showStatus($, "Orbis：正在等待本机 Host，启动后会自动连接…");
    }
    return undefined;
  }
  const matchingExisting = connection?.sessionId === sessionId && sameDescriptor(connection.descriptor, descriptor)
    ? connection
    : undefined;
  if (matchingExisting !== undefined && (!desktopTransport || !reverifyDesktop)) {
    return matchingExisting;
  }
  if (desktopTransport) {
    if (unsupportedDesktopHost !== undefined && sameDescriptor(unsupportedDesktopHost, descriptor)) {
      connection = undefined;
      if (activeStep) activeStep.target = undefined;
      showStatus($, undefined);
      return undefined;
    }
    // Probe capability without any session payload so a default or legacy Host
    // never receives Desktop session metadata. 404/503 are fixed per Host lifetime.
    let probe: { ok: boolean; status: number; body?: { desktop?: boolean } };
    try {
      probe = await request<{ desktop?: boolean }>($, DESKTOP_HELLO_PATH, { type: "probe" }, descriptor);
    } catch {
      connection = undefined;
      if (activeStep) activeStep.target = undefined;
      showStatus($, undefined);
      return undefined;
    }
    if (epoch !== sessionEpoch) return undefined;
    if (!probe.ok || probe.body?.desktop !== true) {
      connection = undefined;
      if (activeStep) activeStep.target = undefined;
      if (probe.status === 404 || probe.status === 503) {
        unsupportedDesktopHost = descriptor;
      }
      showStatus($, undefined);
      return undefined;
    }
    unsupportedDesktopHost = undefined;
    if (matchingExisting !== undefined && connection === matchingExisting) {
      return matchingExisting;
    }
    connection = undefined;
    if (activeStep) activeStep.target = undefined;
  } else if (rejected !== undefined && sameDescriptor(rejected.descriptor, descriptor) && rejected.until > Date.now()) {
    return undefined;
  }
  const version = await $.session.version();
  const cwd = await $.session.cwd();
  const configDir = await $.env.get("CLAUDE_CONFIG_DIR");
  const launchId = desktopTransport ? undefined : await $.env.get("ORBIS_CLAUDE_LAUNCH_ID");
  // process.run uses argv without a shell, so this child's parent is the native TUI.
  // Desktop sessions belong to Claude Desktop and must never expose an app PID to Host.
  const processId = desktopTransport
    ? undefined
    : await $.process.run(["node", "-e", "process.stdout.write(String(process.ppid))"], { timeoutMs: 3000 })
      .then(result => result.exitCode === 0 ? Number(result.stdout.trim()) : undefined, () => undefined);
  if (epoch !== sessionEpoch || await $.session.id().catch(() => "") !== sessionId) return undefined;
  const helloPath = desktopTransport ? DESKTOP_HELLO_PATH : "/v1/claude/mods/hello";
  let response: { ok: boolean; status: number; body?: HelloReply };
  try {
    response = await request<HelloReply>($, helloPath, {
      type: "hello", instanceId: INSTANCE_ID, sessionId, cwd,
      ...(Number.isSafeInteger(processId) && processId! > 1 ? { processId } : {}),
      ...(configDir === undefined || configDir.length === 0 ? {} : { configDir }),
      ...(launchId === undefined || launchId.length === 0 ? {} : { launchId }),
      interactive: true, claudeVersion: version.version, bridgeVersion: "4",
      capabilities: ["prompt.submit", "prompt.sendNow", "turn.abort", "session.append", "turn.start", "turn.complete", "turn.step.delta", "tool.call", "turn.step.identity", "agent.list", "configuration.turn", "configuration.observed", "configuration.effort.snapshot"],
    }, descriptor);
  } catch {
    if (desktopTransport) {
      showStatus($, undefined);
    } else {
      showStatus($, "Orbis：Host 连接已断开，正在自动重连…");
    }
    return undefined;
  }
  if (epoch !== sessionEpoch || await $.session.id().catch(() => "") !== sessionId) return undefined;
  if (!response.ok || response.body?.ok !== true) {
    if (desktopTransport) return undefined;
    const error = response.body !== undefined && "error" in response.body ? response.body.error : undefined;
    if (error !== undefined) {
      rejected = { error, until: Date.now() + REJECTED_RETRY_MS, descriptor };
      showStatus($, `Orbis：这个 Claude Code 会话无法连接 Host（${error}）`);
    }
    return undefined;
  }
  rejected = undefined;
  showStatus($, undefined);
  const parts = /^v?(\d+)\.(\d+)\.(\d+)/u.exec(version.version);
  const [, major, minor, patch] = parts?.map(Number) ?? [];
  const activity = major !== undefined && minor !== undefined && patch !== undefined &&
    (major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 333))));
  const next: Connection = { activity, runtimeId: response.body.runtimeId, generation: response.body.generation, sessionId, descriptor };
  if (connection?.generation !== next.generation) { commands.clear(); workerPrompts.clear(); }
  connection = next;
  const promotedCandidate = desktopTransport && bridgeMode === "desktop-candidate";
  if (promotedCandidate) {
    bridgeMode = "desktop";
    probeTimer?.cancel();
    probeTimer = undefined;
  }
  // Only an explicit Host acknowledgement can transfer an in-flight native step. A different
  // Session or a fresh Host must not receive old-generation chunks or command results.
  if (response.body.resumed === true && activeStep?.target?.sessionId === sessionId
    && activeStep.target.runtimeId === next.runtimeId) {
    activeStep.target = next;
    activeStep.hadTarget = true;
  }
  // If a native main turn began while this Desktop candidate was still probing,
  // announce `turn.start` on the newly established generation so streaming & stop work.
  if (
    desktopTransport
    && response.body.resumed !== true
    && activeTurnMeta !== undefined
    && activeTurnMeta.sessionId === sessionId
    && activeTurnId === activeTurnMeta.turnId
    && !activeTurnMeta.announcedGenerations.has(next.generation)
  ) {
    const turnToAnnounce = activeTurnMeta;
    const delivered = await postEvent($, next, {
      type: "turn.start",
      turnId: turnToAnnounce.turnId,
      ...(turnToAnnounce.workerCommandId ? { workerCommandId: turnToAnnounce.workerCommandId } : {}),
      startedAt: turnToAnnounce.startedAt,
    }).catch(() => false);
    if (delivered && activeTurnMeta === turnToAnnounce) {
      turnToAnnounce.announcedGenerations.add(next.generation);
      if (
        activeStep !== undefined
        && !activeStep.hadTarget
        && activeStep.target === undefined
        && activeStep.turnId === turnToAnnounce.turnId
        && activeStep.sessionId === sessionId
        && activeStep.uuids.length === 0
      ) {
        activeStep.target = next;
        activeStep.hadTarget = true;
        await activeStep.flushPending?.();
      }
    }
  }
  if (promotedCandidate) {
    activateBridgePolling($, epoch);
  }
  void reportState($, true);
  return next;
}

// session.state is coalesced, process-wide and not available on old engines.
// Read its authoritative snapshot in the serialized poll (including reconnect)
// rather than registering an unknown hook on those builds. This is NOT the
// configuration delta called session.state in the Orbis v4 bridge.
async function reportActivity($: Api, target: Connection): Promise<void> {
  try {
    const state = (await $.session.info()).state;
    if (!state || connection !== target) return;
    nativeWaitingDialog = state.status === "waiting";
    const activity = { type: "session.activity", status: state.status,
      ...(state.status === "waiting" ? { waitingFor: state.waitingFor } : {}) };
    const encoded = JSON.stringify(activity);
    if (target.reportedActivity === encoded) return;
    if (await postEvent($, target, activity)) target.reportedActivity = encoded;
  } catch { /* Missing API is not evidence of an idle or waiting session. */ }
}

/** Model, context fill, slash commands and effort: sent when they change, or forced. */
async function reportState($: Api, force: boolean): Promise<void> {
  if (reporting) return;
  reporting = true;
  try {
    const target = connection;
    if (target === undefined) return;
    const state: Record<string, unknown> = {};
    const model = await $.session.model().catch(() => undefined);
    if (typeof model === "string" && model.length > 0) state.model = model.slice(0, 256);
    const usage = await $.session.usage().catch(() => undefined);
    if (usage?.context !== undefined && usage.context.window > 0) {
      state.context = { window: usage.context.window,
        ...(usage.context.tokens === undefined ? {} : { tokens: usage.context.tokens }),
        ...(usage.context.percent === undefined ? {} : { percent: usage.context.percent }) };
    }
    const listed = await $.command.list().catch(() => undefined);
    if (listed !== undefined) {
      state.commands = listed.slice(0, 512).map(command => ({ name: command.name, source: command.source,
        description: clipText(command.description, 300) }));
      // `/model`'s own line names the model as Claude shows it: "(currently Opus 5.5)".
      const current = /\(currently ([^)]+)\)\s*$/u.exec(listed.find(command => command.name === "model")?.description ?? "")?.[1];
      if (current !== undefined) state.modelName = current.slice(0, 256);
    }
    const rows = await $.config.list().catch(() => undefined);
    const modelRow = rows?.find(row => row.key === "model");
    if (modelRow?.options !== undefined) state.modelOptions = modelRow.options.slice(0, 64);
    if (typeof modelRow?.value === "string" && modelRow.value.length > 0) state.modelSetting = modelRow.value;
    const settings = await $.settings.read().catch(() => undefined) as Record<string, unknown> | undefined;
    if (observedEffort !== undefined && (target.sessionId !== observedEffort.sessionId
      || model !== observedEffort.model || rows === undefined || settings === undefined
      || modelRow?.value !== observedEffort.modelSetting || settings.effortLevel !== observedEffort.setting)) observedEffort = undefined;
    if (selectedEffort !== undefined) state.effort = selectedEffort;
    else if (observedEffort !== undefined) {
      if (observedEffort.value !== undefined) state.effort = observedEffort.value;
    } else if (typeof settings?.effortLevel === "string" && settings.effortLevel.length > 0) state.effort = settings.effortLevel;
    // Read after asynchronous getters so a completed/replaced turn cannot be re-published.
    if (permissionMode?.sessionId === target.sessionId) state.permissionMode = permissionMode.mode;
    state.currentTurnConfiguration = currentTurnConfiguration;
    const encoded = JSON.stringify(state);
    if (!force && reportedState?.connection === target && reportedState.encoded === encoded) return;
    if (await postEvent($, target, { type: "session.state", state })) reportedState = { connection: target, encoded };
  } catch {
    // Reported again on the next turn or interval.
  } finally {
    reporting = false;
  }
}

async function readDescriptor($: Api): Promise<Descriptor | undefined> {
  const stateDir = await $.env.get("ORBIS_STATE_DIR");
  const home = await $.env.get("USERPROFILE") ?? await $.env.get("HOME");
  const at = (root: string): string =>
    `${root.replace(/[\\/]+$/u, "")}${root.includes("\\") ? "\\" : "/"}loopback.json`;
  // Same rule as the Host's resolveStateDir: a branding upgrade keeps the existing
  // ~/.pi-remote records, so ~/.orbis does not exist on an upgraded machine.
  const roots = stateDir !== undefined && stateDir.length > 0 ? [stateDir]
    : home === undefined ? [] : [`${home}${home.includes("\\") ? "\\" : "/"}.orbis`,
      `${home}${home.includes("\\") ? "\\" : "/"}.pi-remote`];
  for (const root of roots) {
    try {
      const parsed: unknown = JSON.parse(await $.fs.read(at(root)));
      if (!isRecord(parsed) || typeof parsed.url !== "string" || typeof parsed.token !== "string" ||
          !/^ws:\/\/127\.0\.0\.1:\d+$/u.test(parsed.url) || parsed.token.length < 16) continue;
      return { url: parsed.url.replace(/^ws:/u, "http:"), token: parsed.token };
    } catch { /* try the next state directory */ }
  }
  return undefined;
}

async function runCommand($: Api, target: Connection, commandId: string,
  command: RemoteCommand): Promise<void> {
  if (!await isLiveConnection($, target)) return;
  const cached = commands.get(commandId);
  if (cached?.state === "result") {
    if (await postEvent($, target, cached.event)) commands.delete(commandId);
    return;
  }
  if (cached?.state === "running") return;
  const sendNow = command.type === "user_message" && command.delivery === "steer";
  // prompt.submit waits for native idle. Leave the command on the Host until
  // the next idle poll instead of starting an idle-waiting Mods call during
  // native execution (unless steer explicitly interrupts the running turn).
  // Wait for any already-running command (including `stop`) so concurrent polls
  // never double-abort an active turn.
  if (command.type === "user_message" && (activeCompactions.size > 0 ||
      (!sendNow && activeTurnId !== undefined) ||
      [...commands.values()].some(item => item.state === "running"))) return;
  if (command.type === "slash" && ((!['model', 'effort'].includes(command.name) && (activeTurnId !== undefined || activeCompactions.size > 0)) ||
      [...commands.values()].some(item => item.state === "running" && item.commandType !== "stop"))) {
    await finishCommand($, target, commandId, { type: "command.result", commandId, ok: false,
      status: "failure", error: "runtime_busy" });
    return;
  }
  commands.set(commandId, command.type === "stop" && activeTurnId !== undefined
    ? { state: "running", commandType: "stop", turnId: activeTurnId }
    : { state: "running", commandType: command.type === "slash" ? "slash" : "user_message" });
  trimCommands();
  if (command.type === "user_message") {
    await submitNativePrompt($, target, commandId, command);
    return;
  }
  if (command.type === "slash") {
    try {
      let output: string | undefined;
      if (command.name === "model") {
        // The `/config` model row, as the settings menu changes it; `/model` alone opens a picker.
        const set = await $.config.set({ key: "model", value: command.args.trim() });
        if ("deny" in set && typeof set.deny === "string") throw new Error(set.deny);
        if (activeTurnId !== undefined && turnSelection?.turnId === activeTurnId)
          turnSelection.selectedModel = await $.session.model();
        output = `Model set to ${command.args.trim()}`;
      } else if (command.name === "effort") {
        const effort = command.args.trim();
        if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) throw new Error("effort_not_available");
        selectedEffort = effort as Effort;
        output = `Effort selected for subsequent turns: ${effort}`;
      } else {
        const ran = await $.command.run({ command: command.name, args: command.args });
        output = ran.text;
      }
      await finishCommand($, target, commandId, { type: "command.result", commandId, ok: true, status: "success",
        ...(output === undefined || output.length === 0 ? {} : { result: { text: clipText(output, 16_000) } }) });
    } catch (error) {
      await finishCommand($, target, commandId, { type: "command.result", commandId, ok: false,
        status: "failure", error: errorText(error) });
    }
    void reportState($, true);
    return;
  }
  if (command.type === "stop") {
    if (activeTurnId === undefined) {
      await finishCommand($, target, commandId, { type: "command.result", commandId, ok: false,
        status: "not_cancelable", error: "claude_turn_not_running" });
      return;
    }
    try { await $.turn.abort({ turnId: activeTurnId }); }
    catch (error) {
      await finishCommand($, target, commandId, { type: "command.result", commandId, ok: false,
        status: "not_cancelable", error: errorText(error) });
    }
  }
}

async function finishCommand($: Api, target: Connection, commandId: string, event: BridgeEvent): Promise<void> {
  // A result from the previous Host or rotated native session must not enter the new cache.
  if (!await isLiveConnection($, target)) return;
  commands.set(commandId, { state: "result", event });
  trimCommands();
  await postEvent($, target, event);
}

async function submitNativePrompt($: Api, target: Connection, commandId: string,
  command: Extract<RemoteCommand, { type: "user_message" }>): Promise<void> {
  if (!await isLiveConnection($, target)) return;
  if (command.text.trim().length === 0) {
    await finishCommand($, target, commandId, {
      type: "command.result", commandId, ok: false, status: "failure", error: "prompt_empty",
    });
    return;
  }
  if (command.delivery === "steer" && activeTurnId !== undefined) {
    const turnId = activeTurnId;
    try {
      await $.turn.abort({ turnId });
    } catch (error) {
      // Prompt was never submitted if abort failed while a turn is still running.
      if (activeTurnId !== undefined) {
        await finishCommand($, target, commandId, {
          type: "command.result", commandId, ok: false, status: "failure", error: errorText(error),
        });
        return;
      }
    }
    if (!await isLiveConnection($, target)) return;
  }
  try {
    if (commandId.startsWith("bot:")) {
      workerPrompts.set(commandId, command.text);
      if (workerPrompts.size > COMMAND_CACHE_LIMIT) workerPrompts.delete(workerPrompts.keys().next().value!);
    }
    const result = await $.prompt.submit({ text: command.text, asUser: true });
    const denied = "drop" in result && typeof result.drop === "string";
    if (denied) workerPrompts.delete(commandId);
    else if (typeof result.text !== "string") throw new Error("prompt_unconfirmed");
    await finishCommand($, target, commandId, {
      type: "command.result", commandId, ok: !denied, status: denied ? "failure" : "success",
      ...(denied ? { error: clipText(result.drop, 4_000) } : {}),
      ...(command.messageId === undefined ? {} : { result: { messageId: command.messageId } }),
    });
  } catch (error) {
    workerPrompts.delete(commandId);
    await finishCommand($, target, commandId, {
      type: "command.result", commandId, ok: false, status: "unconfirmed", error: errorText(error),
    });
  }
}

async function finishStep($: Api): Promise<void> {
  const step = activeStep;
  activeStep = undefined;
  if (step?.target === undefined) return;
  await postEvent($, step.target, { type: "turn.step.finished", turnId: step.turnId,
    stepIndex: step.stepIndex, uuids: step.uuids });
}

async function emit($: Api, event: BridgeEvent): Promise<boolean> {
  const target = await resolveSessionConnection($);
  if (target === undefined) return false;
  return await postEvent($, target, event);
}

async function postEvent($: Api, target: Connection, event: BridgeEvent): Promise<boolean> {
  if (connection !== target) return false;
  let response: { ok: boolean; status: number; body?: { result?: string } };
  try {
    response = await request<{ result?: string }>($, "/v1/claude/mods/event", {
      runtimeId: target.runtimeId, generation: target.generation, event,
    }, target.descriptor);
  } catch {
    return false;
  }
  if (connection !== target) return false;
  const accepted = response.ok && response.body?.result === "accepted";
  if (accepted && event.type === "command.result" && typeof event.commandId === "string") commands.delete(event.commandId);
  if (connection === target && !response.ok && (response.status === 401 || response.body?.result === "stale" || response.body?.result === "offline")) connection = undefined;
  return accepted;
}

async function request<T>($: Api, path: string, body: unknown, descriptor: Descriptor): Promise<{ ok: boolean; status: number; body?: T }> {
  const response = await $.http.fetch(`${descriptor.url}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${descriptor.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.text.length > MAX_HTTP_BODY) return { ok: false, status: response.status };
  try { return { ok: response.ok, status: response.status, body: JSON.parse(response.text) as T }; }
  catch { return { ok: response.ok, status: response.status }; }
}

function sameDescriptor(left: Descriptor, right: Descriptor): boolean {
  return left.url === right.url && left.token === right.token;
}

/** One pinned line under the prompt; only redrawn when it changes. */
function showStatus($: Api, text: string | undefined): void {
  if (text === status) return;
  status = text;
  $.ui.status(text);
}

// Run before bounding: once JSON becomes a clipped string the Host cannot recover its typed blocks.
function withoutToolMedia(value: unknown, depth = 0): unknown {
  if (depth >= 32) return { truncated: true };
  if (Array.isArray(value)) return value.map(item => withoutToolMedia(item, depth + 1));
  if (!isRecord(value)) return value;
  if (["image", "audio", "document", "attachment", "pdf"].includes(String(value.type))) {
    const nested = isRecord(value.source) && value.source.type === "base64" && typeof value.source.data === "string"
      || isRecord(value.file) && typeof value.file.base64 === "string";
    if (nested || typeof value.data === "string") return { type: value.type, unavailable: true };
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, withoutToolMedia(child, depth + 1)]));
}

function boundedValue(value: unknown, maximum: number): unknown {
  let encoded: string;
  try { encoded = JSON.stringify(value) ?? "null"; } catch { return { unavailable: true }; }
  if (encoded.length <= maximum) return value;
  return { truncated: true, preview: encoded.slice(0, maximum) };
}

function clipText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum)}… [truncated]`;
}

function trimCommands(): void {
  while (commands.size > COMMAND_CACHE_LIMIT) {
    const removable = [...commands].find(([, value]) => value.state === "result");
    if (removable === undefined) return;
    commands.delete(removable[0]);
  }
}

function errorText(error: unknown): string {
  return clipText(error instanceof Error ? error.message : String(error), 4_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
