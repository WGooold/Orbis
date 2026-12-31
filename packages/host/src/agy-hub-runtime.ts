import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import {
  RUNTIME_CLOSE_CAPABILITY,
  RecoverableSessionSource,
  SessionSyncPreparer,
  ToolContentReadRequestSchema,
  agentKeyId,
  orbisEnvironment,
  toolContentLocatorId,
  type AgentKey,
  type AgentSessionSummary,
  type ChatMessage,
  type InteractionRequest,
  type InteractionResponse,
  type RemoteSessionEntry,
  type RuntimeCommand,
  type RuntimeContextUsage,
  type RuntimeEvent,
  type RuntimeMetadata,
  type RuntimeModelInfo,
  type RuntimeSlashCommand,
  type SessionConfigurationCatalog,
  type SessionSourceEpoch,
  type SpawnMode,
  type ToolContentPage,
  type ToolContentReadRequest,
} from "@orbis/protocol";
import { ToolContentReadError, type ToolContentReader, type ToolContentStore } from "@orbis/runtime-bridge";
import type {
  AgentActivateContext,
  AgentActivateTarget,
  AgentBackend,
  BackendActivation,
  CommandDispatch,
} from "./agent-backend.js";
import { AgyAgentTasks } from "./agy-agent-tasks.js";
import { decodeAgyWorkspaceUri, parseAgyWorkspaceUris } from "./agy-desktop-catalog.js";
import { extractAgyUserRequestText, normalizeUserMatchText } from "./agy-desktop-transcript.js";
import type { AgyHubStreamSubscription } from "./agy-hub-client.js";
import {
  AGY_HUB_EXTENSION_ID,
  agyHubToolPartContent,
  buildAgyHubConfigurationCatalog,
  buildAgyHubInteraction,
  extractHubUserInputText,
  parseAgyHubModelCatalog,
  projectAgyHubSteps,
  resolveAgyHubModelSelection,
  type AgyHubModelCatalog,
  type AgyHubModelFamily,
  type AgyHubModelVariant,
  type AgyHubToolRecord,
} from "./agy-hub-projection.js";
import { AgyHubWorkspaceTracker, type AgyHubServiceConnection } from "./agy-hub-service.js";
import {
  AGY_APPROVAL_SETTING,
  agyPermissionMetadata,
  isAgyApprovalMode,
  type AgyApprovalMode,
} from "./agy-permissions.js";
import type { AgySubmissionFence } from "./agy-submission-fence.js";
import {
  assertWorkerSelection,
  choicesText,
  resolveWorkerChoice,
  type WorkerBinding,
  type WorkerSelection,
} from "./bot-worker-selection.js";
import { localHostname } from "./sessions.js";
import { SessionArchiveError } from "./session-archive.js";
import { matchesViewExit } from "./shared-session-view.js";
import { ActivationError, hasDesktopSession } from "./spawner.js";
import { withUserAttachments } from "./user-attachment-references.js";
import { normalizeWorkspaceCwd } from "./workspace-path.js";

const AGY_KIND = "agy" as const;
const publicId = (nativeId: string): string => `agy:${nativeId}`;
const isAgyId = (id: unknown): id is string => typeof id === "string" && id.startsWith("agy:");
const validNativeId = (id: unknown): id is string => typeof id === "string" && /^[\w.-]{1,120}$/u.test(id);
const validCwd = (cwd: unknown): cwd is string => typeof cwd === "string" && cwd.length > 0 && cwd.length <= 4096 && isAbsolute(cwd);

const MODEL_CATALOG_TTL_MS = 30_000;
const INTERACTION_TIMEOUT_MS = 120_000;
const MAX_HYDRATED_STEPS = 4_000;
const STEER_CONVERGE_TIMEOUT_MS = 4_000;
const TURN_BASELINE_TIMEOUT_MS = 8_000;
const MAX_TOOL_PART_UTF8_BYTES = 16 * 1024 * 1024;
const TOOL_PART_TRUNCATE_NOTICE = "\n...[内容超过 16 MiB 上限，已截断]";

type PromptCommand = Extract<RuntimeCommand, { type: "user_message" }>;
type DeliveryMode = NonNullable<PromptCommand["delivery"]>;
type QueueEvent = Extract<RuntimeEvent, { type: "message.queued" }>;
type ReceiptStatus = "pending" | "success" | "failure" | "cancelled" | "unconfirmed";

interface CommandReceipt {
  readonly fingerprint: string;
  status: ReceiptStatus;
}

interface OptimisticSend {
  readonly messageId: string;
  readonly clientMessageId?: string | undefined;
  readonly normalizedText: string;
  readonly minStepIndex: number;
  readonly createdAt: number;
  matchedStepIndex?: number | undefined;
}

interface PendingHubInteraction {
  readonly stepIndex: number;
  readonly request: InteractionRequest;
  readonly cancelPayload: Record<string, unknown>;
  readonly decode: (response: InteractionResponse) => {
    readonly payload: Record<string, unknown>;
    readonly switchApprovalMode?: AgyApprovalMode | undefined;
  } | undefined;
  readonly timer: NodeJS.Timeout;
}

interface PendingSteerItem {
  readonly userId: string;
  readonly commandId: string;
  readonly command: PromptCommand;
  readonly promptText: string;
}

interface ParsedHubSummary {
  readonly nativeId: string;
  readonly row: AgentSessionSummary;
  readonly archived: boolean;
  readonly status: string;
  readonly isRunning: boolean;
  readonly rawStepCount: number;
  readonly hasExplicitWorkspace: boolean;
}

interface ActiveHubSession {
  readonly publicId: string;
  readonly nativeId: string;
  readonly brainDir?: string | undefined;
  trajectoryId: string;
  row: AgentSessionSummary;
  readonly stepsByIndex: Map<number, Record<string, unknown>>;
  entries: RemoteSessionEntry[];
  tools: Map<string, AgyHubToolRecord>;
  readonly source: RecoverableSessionSource;
  readonly preparer: SessionSyncPreparer;
  readonly tasks: AgyAgentTasks;
  readonly receipts: Map<string, CommandReceipt>;
  readonly optimisticSends: OptimisticSend[];
  readonly matchedSteps: Map<number, { messageId: string; clientMessageId?: string | undefined }>;
  readonly liveOptimisticUsers: Map<string, ChatMessage>;
  readonly liveStreamedTexts: Map<string, { kind: "thinking" | "text"; text: string }>;
  liveProjectedMessages: Map<string, string>;
  readonly finishedMessageIds: Set<string>;
  readonly deliveries: Map<string, QueueEvent>;
  readonly localQueuedFollowUps: Map<
    string,
    {
      commandId?: string | undefined;
      text: string;
      sentToServer: boolean;
      cancelled: boolean;
      sendPromise?: Promise<void> | undefined;
    }
  >;
  readonly serverQueuedSteps: Map<string, number>; // clientMessageId -> stepIndex
  readonly cancellingQueuedSteps: Map<string, Promise<boolean>>; // clientMessageId -> DeleteQueuedUserInputStep result
  readonly pendingSteers: PendingSteerItem[];
  readonly pendingInteractions: Map<string, PendingHubInteraction>; // requestId -> PendingHubInteraction
  readonly interactionByStep: Map<number, string>; // stepIndex -> requestId
  readonly autoApprovedSteps: Set<number>;
  readonly pendingTurnCommands: Set<string>;
  readonly pendingStopCommands: Set<string>;
  activeTurnUserId?: string | undefined;
  approvalMode: AgyApprovalMode;
  selectedFamilyId?: string | undefined;
  selectedThinking?: string | undefined;
  explicitModelConfigured: boolean;
  lastAdoptedModelStepIndex: number;
  observedModel?: RuntimeModelInfo | undefined;
  contextUsage?: RuntimeContextUsage | undefined;
  configRevision: number;
  sourceRevision: number;
  configuring: boolean;
  workerFirstPending?: boolean | undefined;
  generation: string;
  streamSub?: AgyHubStreamSubscription | undefined;
  streamReconnectTimer?: NodeJS.Timeout | undefined;
  steerTimer?: NodeJS.Timeout | undefined;
  steerEscalated: boolean;
  steerEpoch: number;
  dispatchingSteer: boolean;
  rehydrating?: Promise<void> | undefined;
  streamFrameSeq: number;
  lastServerTotalLength?: number | undefined;
  readonly cancelledQueuedMessageIds: Set<string>;
  awaitingTurnBaseline?: { readonly minStepIndex: number; readonly deadlineMs: number } | undefined;
  turnBaselineTimer?: NodeJS.Timeout | undefined;
  inFlightSendCount: number;
  cascadeStatus: string;
  fullyIdle: boolean;
  turnActive: boolean;
  turnId?: string | undefined;
  turnStartedAt: number;
  turnCancelRequested: boolean;
  hasLiveTitle: boolean;
  spawnMode: "tui" | "headless";
  closing: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseProtoTimeMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.floor(value * 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (isRecord(value) && (value.seconds !== undefined || value.nanos !== undefined)) {
    const sec = Number(value.seconds ?? 0);
    const nanos = Number(value.nanos ?? 0);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.floor(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1_000_000 : 0));
    }
  }
  return 0;
}

function cleanSessionTitle(annotationsTitle: unknown, summaryText: unknown): string | undefined {
  for (const candidate of [annotationsTitle, summaryText]) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const unwrapped = extractAgyUserRequestText(candidate) ?? candidate;
    const compact = unwrapped.replace(/\s+/gu, " ").trim();
    if (compact && !compact.startsWith("<SYSTEM_MESSAGE>")) {
      return compact.slice(0, 256);
    }
  }
  return undefined;
}

function isRunningCascadeStatus(status: string, notFullyIdle: boolean, waitingCount: number): boolean {
  if (waitingCount > 0 || notFullyIdle) return true;
  return (
    status === "CASCADE_RUN_STATUS_RUNNING" ||
    status === "CASCADE_RUN_STATUS_BUSY" ||
    status === "CASCADE_RUN_STATUS_CANCELING"
  );
}

function clampToolPartBodyToLimit(body: string): string {
  if (Buffer.byteLength(body, "utf8") <= MAX_TOOL_PART_UTF8_BYTES) return body;
  const noticeBytes = Buffer.byteLength(TOOL_PART_TRUNCATE_NOTICE, "utf8");
  const targetBytes = MAX_TOOL_PART_UTF8_BYTES - noticeBytes;
  const buf = Buffer.from(body, "utf8");
  let end = Math.min(buf.byteLength, targetBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return `${buf.subarray(0, end).toString("utf8")}${TOOL_PART_TRUNCATE_NOTICE}`;
}

const TRANSCRIPT_TIMESTAMP_HEADER_RE = /^Created At: [^\r\n]+\r?\nCompleted At: [^\r\n]+\r?\n/u;
const TRANSCRIPT_LEADING_STEP_INDEX_RE = /^\s*\{\s*"step_index"\s*:\s*(\d+)\b/u;

function isPathStrictlyInside(parentRealPath: string, candidateRealPath: string): boolean {
  const rel = relative(parentRealPath, candidateRealPath);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function readBoundedConfinedTextFile(
  sessionRealRoot: string,
  candidatePath: string,
): Promise<string | undefined> {
  const realCandidate = await realpath(candidatePath).catch(() => "");
  if (!realCandidate || !isPathStrictlyInside(sessionRealRoot, realCandidate)) {
    return undefined;
  }
  const fh = await open(realCandidate, "r").catch(() => undefined);
  if (!fh) return undefined;
  try {
    const info = await fh.stat();
    if (!info.isFile()) return undefined;
    const maxReadBytes = Math.min(info.size, MAX_TOOL_PART_UTF8_BYTES + 256);
    if (maxReadBytes <= 0) return "";
    const buf = Buffer.allocUnsafe(maxReadBytes);
    let total = 0;
    while (total < maxReadBytes) {
      const { bytesRead } = await fh.read(buf, total, maxReadBytes - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    return buf.subarray(0, total).toString("utf8");
  } finally {
    await fh.close().catch(() => {});
  }
}

async function readStepContentFromTranscriptJsonl(
  sessionRealRoot: string,
  transcriptPath: string,
  stepIndex: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const realTranscript = await realpath(transcriptPath).catch(() => "");
  if (!realTranscript || !isPathStrictlyInside(sessionRealRoot, realTranscript)) {
    return undefined;
  }
  const fallbackNeedle = new RegExp(`"step_index"\\s*:\\s*${stepIndex}(?!\\d)`, "u");
  const stream = createReadStream(realTranscript, { encoding: "utf8", highWaterMark: 64 * 1024 });
  const rl = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    for await (const line of rl) {
      if (signal?.aborted) throw new ToolContentReadError("cancelled");
      if (!line) continue;
      const lead = TRANSCRIPT_LEADING_STEP_INDEX_RE.exec(line);
      if (lead) {
        if (Number(lead[1]) !== stepIndex) continue;
      } else if (!fallbackNeedle.test(line)) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || parsed.step_index !== stepIndex) continue;
      if (typeof parsed.content !== "string") return undefined;
      return parsed.content.replace(TRANSCRIPT_TIMESTAMP_HEADER_RE, "");
    }
    return undefined;
  } catch (error) {
    if (error instanceof ToolContentReadError) throw error;
    return undefined;
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function readAgySessionStepDiskOutput(
  brainDir: string,
  nativeId: string,
  stepIndex: number,
  fullOutputUri?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (!validNativeId(nativeId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return undefined;
  }
  const realBrain = await realpath(brainDir).catch(() => "");
  if (!realBrain) return undefined;
  const sessionRealRoot = await realpath(join(realBrain, nativeId)).catch(() => "");
  if (!sessionRealRoot || !isPathStrictlyInside(realBrain, sessionRealRoot)) {
    return undefined;
  }

  let triedUriPath = "";
  if (fullOutputUri) {
    const decoded = decodeAgyWorkspaceUri(fullOutputUri);
    if (decoded) {
      triedUriPath = decoded;
      const fromUri = await readBoundedConfinedTextFile(sessionRealRoot, decoded);
      if (fromUri !== undefined) return fromUri;
    }
  }
  if (signal?.aborted) throw new ToolContentReadError("cancelled");

  const stepOutputPath = join(sessionRealRoot, ".system_generated", "steps", String(stepIndex), "output.txt");
  if (stepOutputPath !== triedUriPath) {
    const fromStepFile = await readBoundedConfinedTextFile(sessionRealRoot, stepOutputPath);
    if (fromStepFile !== undefined) return fromStepFile;
  }
  if (signal?.aborted) throw new ToolContentReadError("cancelled");

  const logsDir = join(sessionRealRoot, ".system_generated", "logs");
  const fromFull = await readStepContentFromTranscriptJsonl(
    sessionRealRoot,
    join(logsDir, "transcript_full.jsonl"),
    stepIndex,
    signal,
  );
  if (fromFull !== undefined) return fromFull;

  return await readStepContentFromTranscriptJsonl(
    sessionRealRoot,
    join(logsDir, "transcript.jsonl"),
    stepIndex,
    signal,
  );
}

export class AgyHubRuntime implements AgentBackend {
  readonly kind = AGY_KIND;
  readonly archivedCatalogSupported = true;

  readonly #active = new Map<string, ActiveHubSession>();
  readonly #nativeToPublic = new Map<string, string>();
  readonly #summaries = new Map<string, ParsedHubSummary>();
  readonly #hiddenNativeIds = new Set<string>();
  readonly #detachedWhileRunning = new Set<string>();
  readonly #autoAttaching = new Set<string>();
  readonly #activations = new Map<string, Promise<BackendActivation>>();
  readonly #recentReceipts = new Map<string, Map<string, CommandReceipt>>();
  readonly #hydratedToolKeys = new Map<string, string>();
  readonly #toolLocatorQueues = new Map<string, Promise<unknown>>(); // serializes hydrate + read per locatorKey
  readonly #summaryDirtyDuringRefresh = new Map<string, ParsedHubSummary | null>();

  #admittedActivations = 0;
  #attachingConn: AgyHubServiceConnection | undefined;
  #conn: AgyHubServiceConnection | undefined;
  #connectedAt = 0;
  #stopping = false;
  #reason = "Antigravity Hub 未连接";
  #catalogComplete = false;
  #summaryStreamSub: AgyHubStreamSubscription | undefined;
  #summaryReconnectTimer: NodeJS.Timeout | undefined;
  #catalogRefreshing: { readonly conn: AgyHubServiceConnection; readonly promise: Promise<void> } | undefined;
  #modelCatalog: AgyHubModelCatalog = {
    families: [],
    familyById: new Map(),
    variantByModelId: new Map(),
    variantByPlanModel: new Map(),
    fetchedAt: 0,
  };
  #modelRefreshing:
    | { readonly conn: AgyHubServiceConnection; readonly promise: Promise<AgyHubModelCatalog> }
    | undefined;

  #toolStore: ToolContentStore | undefined;
  #toolHostId: string;
  #sink: (event: RuntimeEvent, runtimeId: string) => void = () => {};
  readonly #passiveAutoAttaching = new Set<string>();
  readonly #headWindows = new Map<string, number>(); // nativeId -> launchedAtMs
  readonly #headWindowsSeen = new Set<string>();
  #headWatcher: NodeJS.Timeout | undefined;
  #checkingHeadWindows = false;

  onReadyChange?: () => void;
  onCatalogChange?: () => void;
  onMetadataChange?: (metadata: RuntimeMetadata) => void;
  onOffline?: (metadata: RuntimeMetadata, reason: string) => void;
  onBusyStateSettled?: () => void;

  readonly toolContents: ToolContentReader = {
    read: (owner, input, signal) => this.#readToolContent(owner, input, signal),
    cancel: async (owner, readId) => {
      await this.#toolStore?.cancel(owner, readId);
    },
  };

  constructor(
    private readonly hostId = "local",
    private readonly fence?: AgySubmissionFence,
    private readonly options?: {
      brainDir?: string | undefined;
      taskPollMs?: number | undefined;
      headless?: boolean | undefined;
    },
  ) {
    this.#toolHostId = hostId;
  }

  get catalogComplete(): boolean {
    return this.#catalogComplete;
  }

  get pid(): number | undefined {
    return this.#conn?.pid;
  }

  get isStarting(): boolean {
    return false;
  }

  get profileLocked(): boolean {
    return false;
  }

  get reason(): string {
    return this.#reason;
  }

  isReady(): boolean {
    return this.#conn !== undefined && !this.#stopping;
  }

  ownsRuntime(id: string): boolean {
    return this.#active.has(id);
  }

  hasConversation(nativeId: string): boolean {
    const clean = isAgyId(nativeId) ? nativeId.slice(4) : nativeId;
    if (!validNativeId(clean)) return false;
    return this.#summaries.has(clean) || this.#active.has(publicId(clean)) || this.#autoAttaching.has(clean);
  }

  conversationSource(runtimeId: string, sessionId: string): SessionSourceEpoch | undefined {
    if (!this.isReady()) return undefined;
    const session = this.#active.get(runtimeId);
    if (!session || session.closing || session.row.sessionId !== sessionId) return undefined;
    return session.source.published().version;
  }

  hasBusySession(): boolean {
    if (this.#admittedActivations > 0) return true;
    for (const session of this.#active.values()) {
      if (
        session.turnActive ||
        session.inFlightSendCount > 0 ||
        session.pendingSteers.length > 0 ||
        session.configuring ||
        session.closing
      ) {
        return true;
      }
    }
    return false;
  }

  setEventSink(sink: (event: RuntimeEvent, runtimeId: string) => void): void {
    this.#sink = sink;
  }

  setToolContentStore(store: ToolContentStore, hostId: string): void {
    this.#toolStore = store;
    this.#toolHostId = hostId;
  }

  registerHiddenSessionId(sessionId: string): void {
    const nativeId = isAgyId(sessionId) ? sessionId.slice(4) : sessionId;
    if (!validNativeId(nativeId)) return;
    this.#hiddenNativeIds.add(nativeId);
    this.#summaries.delete(nativeId);
    if (this.#catalogRefreshing) {
      this.#summaryDirtyDuringRefresh.set(nativeId, null);
    }
  }

  async mintBootstrapUrl(signal?: AbortSignal): Promise<string | undefined> {
    if (!this.#conn || this.#stopping) return undefined;
    return this.#conn.mintBootstrapUrl(signal);
  }

  async attachConnection(conn: AgyHubServiceConnection, signal: AbortSignal): Promise<void> {
    this.#stopping = false;
    this.#summaries.clear();
    this.#catalogComplete = false;
    this.#attachingConn = conn;
    try {
      await Promise.all([
        this.#refreshModelCatalog(conn, true, signal),
        this.#refreshCatalogFromRpc(conn, signal),
      ]);
      signal.throwIfAborted();
      if (this.#stopping || this.#attachingConn !== conn) {
        throw new Error("Antigravity Hub 连接已变化或已停止");
      }
    } finally {
      if (this.#attachingConn === conn) {
        this.#attachingConn = undefined;
      }
    }
    this.#conn = conn;
    this.#connectedAt = Date.now();
    this.#reason = "";
    conn.onExit = reason => {
      if (this.#conn !== conn) return;
      this.#disconnect(reason);
    };
    let resolveInitialFrame: (() => void) | undefined;
    const initialFramePromise = new Promise<void>(resolveFrame => {
      resolveInitialFrame = resolveFrame;
    });
    this.#startSummaryStream(conn, 500, () => resolveInitialFrame?.());
    if (this.#summaries.size === 0) {
      // On shared cli-server, GetAllCascadeTrajectories only returns resident trajectories (often {}),
      // whereas JetboxSubscribeToSummaries streams the full cached historical index on Frame 1 (~20-50ms).
      await Promise.race([
        initialFramePromise,
        delay(350, undefined, { ref: false, signal }).catch(() => {}),
      ]);
      signal.throwIfAborted();
      if (this.#stopping || this.#conn !== conn) {
        throw new Error("Antigravity Hub 连接已变化或已停止");
      }
    }
    this.#catalogComplete = true;
    this.#autoAttachRunningFromSummaries();
  }

  async hotSwapConnection(conn: AgyHubServiceConnection, signal: AbortSignal): Promise<void> {
    this.#stopping = false;
    const oldConn = this.#conn;
    if (oldConn) {
      oldConn.onExit = undefined;
    }
    this.#stopSummaryStream();
    await oldConn?.stop().catch(() => {});
    signal.throwIfAborted();
    if (this.#stopping) return;

    this.#summaries.clear();
    this.#catalogComplete = false;
    this.#attachingConn = conn;
    try {
      await Promise.all([
        this.#refreshModelCatalog(conn, true, signal),
        this.#refreshCatalogFromRpc(conn, signal),
      ]);
      signal.throwIfAborted();
      if (this.#stopping || this.#attachingConn !== conn) {
        throw new Error("Antigravity Hub 连接已变化或已停止");
      }
    } finally {
      if (this.#attachingConn === conn) {
        this.#attachingConn = undefined;
      }
    }

    this.#conn = conn;
    this.#connectedAt = Date.now();
    this.#reason = "";
    conn.onExit = reason => {
      if (this.#conn !== conn) return;
      this.#disconnect(reason);
    };

    let resolveInitialFrame: (() => void) | undefined;
    const initialFramePromise = new Promise<void>(resolveFrame => {
      resolveInitialFrame = resolveFrame;
    });
    this.#startSummaryStream(conn, 500, () => resolveInitialFrame?.());
    if (this.#summaries.size === 0) {
      await Promise.race([
        initialFramePromise,
        delay(350, undefined, { ref: false, signal }).catch(() => {}),
      ]);
      signal.throwIfAborted();
      if (this.#stopping || this.#conn !== conn) {
        throw new Error("Antigravity Hub 连接已变化或已停止");
      }
    }
    this.#catalogComplete = true;

    for (const session of [...this.#active.values()]) {
      if (this.#stopping || this.#conn !== conn) break;
      if (session.closing) continue;
      await conn.workspaces.ensureTracked(session.row.cwd, this.#pinnedWorkspaces()).catch(() => {});
      this.#openSessionStateStream(session, conn, 500, true);
      this.#publish(session);
      this.#announceSession(session);
    }
    this.onCatalogChange?.();
    this.#autoAttachRunningFromSummaries();
  }

  revoke(): void {
    this.#stopping = true;
    this.#stopSummaryStream();
  }

  async stop(): Promise<void> {
    this.revoke();
    const conn = this.#conn;
    this.#disconnect("Antigravity Hub 已停止");
    await conn?.stop().catch(() => {});
  }

  #disconnect(disconnectReason?: string): void {
    this.#stopSummaryStream();
    this.#stopHeadWatcher();
    this.#headWindows.clear();
    this.#headWindowsSeen.clear();
    this.#conn = undefined;
    this.#reason = disconnectReason || "Antigravity Hub 已断开";
    this.#catalogComplete = false;

    for (const session of this.#active.values()) {
      this.#teardownSessionTimersAndStream(session);
      const staleTasks = session.tasks.stale();
      session.tasks.dispose();
      this.#clearPendingInteractions(session, "disconnected", false);
      if (session.turnActive) {
        this.#finishTurn(session, "unconfirmed", this.#reason, false);
      }
      this.#declinePendingDeliveries(session);
      session.source.flushPending();
      this.#emit(session, { type: "execution.tasks", tasks: staleTasks });
      this.onOffline?.(this.#metadata(session), this.#reason);
    }
    this.#active.clear();
    this.#nativeToPublic.clear();
    this.#summaries.clear();
    this.#hydratedToolKeys.clear();
    this.#toolLocatorQueues.clear();
    this.#summaryDirtyDuringRefresh.clear();
    this.onCatalogChange?.();
    if (!this.#stopping) this.onReadyChange?.();
  }

  #stopSummaryStream(): void {
    if (this.#summaryReconnectTimer) {
      clearTimeout(this.#summaryReconnectTimer);
      this.#summaryReconnectTimer = undefined;
    }
    this.#summaryStreamSub?.close();
    this.#summaryStreamSub = undefined;
  }

  #startSummaryStream(
    conn: AgyHubServiceConnection,
    backoffMs = 500,
    onFirstFrame?: () => void,
  ): void {
    if (this.#stopping || this.#conn !== conn) return;
    this.#stopSummaryStream();
    let receivedAny = false;
    const currentSub: AgyHubStreamSubscription = conn.client.stream<Record<string, unknown>>(
      "JetboxSubscribeToSummaries",
      { forceRefresh: false },
      {
        onMessage: frame => {
          if (this.#summaryStreamSub !== currentSub || this.#stopping || this.#conn !== conn) return;
          const isFirst = !receivedAny;
          receivedAny = true;
          this.#applySummaryDelta(frame);
          if (isFirst) onFirstFrame?.();
        },
        onError: () => {
          if (this.#summaryStreamSub !== currentSub) return;
          this.#scheduleSummaryReconnect(conn, receivedAny ? 500 : Math.min(5_000, backoffMs * 2));
        },
        onEnd: () => {
          if (this.#summaryStreamSub !== currentSub) return;
          this.#scheduleSummaryReconnect(conn, receivedAny ? 500 : Math.min(5_000, backoffMs * 2));
        },
      },
    );
    this.#summaryStreamSub = currentSub;
  }

  #scheduleSummaryReconnect(conn: AgyHubServiceConnection, delayMs: number): void {
    if (this.#stopping || this.#conn !== conn || this.#summaryReconnectTimer) return;
    this.#summaryReconnectTimer = setTimeout(() => {
      this.#summaryReconnectTimer = undefined;
      if (this.#stopping || this.#conn !== conn) return;
      void this.#refreshCatalogFromRpc(conn).catch(() => {});
      this.#startSummaryStream(conn, delayMs);
    }, delayMs);
    this.#summaryReconnectTimer.unref?.();
  }

  #parseSummaryEntry(nativeId: string, raw: Record<string, unknown>, fallbackCwd?: string): ParsedHubSummary | undefined {
    if (!validNativeId(nativeId) || this.#hiddenNativeIds.has(nativeId)) return undefined;
    if (raw.killed === true) return undefined;
    const source = asString(raw.source).trim();
    if (source === "CORTEX_TRAJECTORY_SOURCE_SUBAGENT") return undefined;
    const trajMeta = isRecord(raw.trajectoryMetadata) ? raw.trajectoryMetadata : {};
    if (asString(trajMeta.parentConversationId).trim()) return undefined;

    const workspaces = parseAgyWorkspaceUris(raw.workspaces);
    const activeSession = this.#active.get(publicId(nativeId));
    const prevSummary = this.#summaries.get(nativeId);
    const cwd =
      workspaces[0] ??
      activeSession?.row.cwd ??
      (prevSummary?.hasExplicitWorkspace ? prevSummary.row.cwd : undefined) ??
      fallbackCwd ??
      normalizeWorkspaceCwd(homedir());

    const annotations = isRecord(raw.annotations) ? raw.annotations : {};
    const archived = annotations.archived === true;
    const name = cleanSessionTitle(annotations.title, raw.summary) ?? activeSession?.row.name ?? prevSummary?.row.name;
    const modifiedAt =
      parseProtoTimeMs(raw.lastModifiedTime) ||
      parseProtoTimeMs(raw.lastUserInputTime) ||
      parseProtoTimeMs(raw.createdTime) ||
      prevSummary?.row.modifiedAt ||
      Date.now();
    const createdAt = parseProtoTimeMs(raw.createdTime) || prevSummary?.row.createdAt || modifiedAt;
    const stepCount = typeof raw.stepCount === "number" && Number.isFinite(raw.stepCount)
      ? Math.max(0, Math.floor(raw.stepCount))
      : prevSummary?.row.messageCount ?? 0;
    const status = asString(raw.status);
    const waitingCount = Array.isArray(raw.waitingSteps) ? raw.waitingSteps.length : 0;
    const isRunning = isRunningCascadeStatus(status, raw.notFullyIdle === true, waitingCount);

    return {
      nativeId,
      row: {
        sessionId: publicId(nativeId),
        cwd,
        agentKind: AGY_KIND,
        hostname: localHostname(),
        ...(name ? { name } : {}),
        createdAt,
        modifiedAt,
        messageCount: activeSession ? activeSession.entries.length : stepCount,
      },
      archived,
      status,
      isRunning,
      rawStepCount: stepCount,
      hasExplicitWorkspace: workspaces.length > 0 || Boolean(activeSession) || Boolean(prevSummary?.hasExplicitWorkspace),
    };
  }

  #applySummaryDelta(frame: Record<string, unknown>): void {
    let changed = false;
    const deletes = Array.isArray(frame.deletes) ? frame.deletes : [];
    for (const delId of deletes) {
      if (typeof delId !== "string") continue;
      if (this.#summaries.delete(delId)) changed = true;
      if (this.#catalogRefreshing) {
        this.#summaryDirtyDuringRefresh.set(delId, null);
      }
      this.#detachedWhileRunning.delete(delId);
      const active = this.#active.get(publicId(delId));
      if (active && !active.closing) {
        this.#detachSessionView(active, "session_deleted");
      }
    }

    const updates = isRecord(frame.updates) ? frame.updates : {};
    for (const [cascadeId, rawVal] of Object.entries(updates)) {
      if (!isRecord(rawVal)) continue;
      const prevSummary = this.#summaries.get(cascadeId);
      const parsed = this.#parseSummaryEntry(cascadeId, rawVal);
      if (!parsed) {
        if (this.#summaries.delete(cascadeId)) changed = true;
        if (this.#catalogRefreshing) {
          this.#summaryDirtyDuringRefresh.set(cascadeId, null);
        }
        if (rawVal.killed === true) {
          this.#detachedWhileRunning.delete(cascadeId);
          const active = this.#active.get(publicId(cascadeId));
          if (active && !active.closing) {
            this.#detachSessionView(active, "session_deleted");
          }
        }
        continue;
      }
      this.#summaries.set(cascadeId, parsed);
      if (this.#catalogRefreshing) {
        this.#summaryDirtyDuringRefresh.set(cascadeId, parsed);
      }
      changed = true;

      const stepIncreased = prevSummary !== undefined && parsed.rawStepCount > prevSummary.rawStepCount;
      const newlyCreatedLive =
        prevSummary === undefined &&
        this.#catalogComplete &&
        parsed.row.modifiedAt >= this.#connectedAt - 2_000;
      const freshLiveActivity =
        (stepIncreased || newlyCreatedLive) &&
        parsed.row.modifiedAt >= this.#connectedAt - 2_000;

      if (!parsed.isRunning || stepIncreased) {
        this.#detachedWhileRunning.delete(cascadeId);
      }

      const active = this.#active.get(parsed.row.sessionId);
      if (active && !active.closing) {
        if (parsed.archived) {
          this.#detachSessionView(active, "archived");
          continue;
        }
        let metaChanged = false;
        if (parsed.row.name && parsed.row.name !== active.row.name) {
          active.row = { ...active.row, name: parsed.row.name };
          active.hasLiveTitle = true;
          metaChanged = true;
        }
        if (parsed.hasExplicitWorkspace && parsed.row.cwd !== active.row.cwd) {
          active.row = { ...active.row, cwd: parsed.row.cwd };
          metaChanged = true;
        }
        if (metaChanged) this.#publish(active);
      } else if (
        (parsed.isRunning || freshLiveActivity) &&
        !parsed.archived &&
        !this.#detachedWhileRunning.has(cascadeId) &&
        this.#active.size < 64
      ) {
        this.#autoAttachLiveSession(cascadeId);
      }
    }

    if (changed) {
      this.onCatalogChange?.();
    }
  }

  #autoAttachRunningFromSummaries(): void {
    for (const item of this.#summaries.values()) {
      if (
        item.isRunning &&
        !item.archived &&
        !this.#active.has(item.row.sessionId) &&
        !this.#detachedWhileRunning.has(item.nativeId) &&
        this.#active.size < 64
      ) {
        this.#autoAttachLiveSession(item.nativeId);
      }
    }
  }

  #autoAttachLiveSession(nativeId: string): void {
    if (this.#autoAttaching.has(nativeId) || this.#active.has(publicId(nativeId))) return;
    this.#autoAttaching.add(nativeId);
    this.#passiveAutoAttaching.add(nativeId);
    void this.activate({ type: "resume", sessionId: publicId(nativeId) })
      .catch(() => {})
      .finally(() => {
        this.#passiveAutoAttaching.delete(nativeId);
        this.#autoAttaching.delete(nativeId);
      });
  }

  #activationSpawnMode(
    requested: SpawnMode | undefined,
    conn: AgyHubServiceConnection,
    context: AgentActivateContext | undefined,
    passiveAttach: boolean,
  ): "tui" | "headless" {
    if (passiveAttach) return "tui";
    if (context?.deviceId === "host:bot") return "headless";
    const headDisabled = this.options?.headless === true || orbisEnvironment(process.env, "AGY_HEAD") === "0";
    const canOpenWindow =
      (process.platform === "darwin" || process.platform === "win32") &&
      hasDesktopSession() &&
      typeof conn.openTerminalWindow === "function";

    if (requested === "tui" && context?.legacyCodexSpawn !== true) {
      if (this.options?.headless === true) {
        throw new ActivationError("spawn_failed", "此无头 Host 仅支持无头 Antigravity 会话；请使用自动或无头启动模式");
      }
      if (orbisEnvironment(process.env, "AGY_HEAD") === "0") {
        throw new ActivationError("spawn_failed", "Antigravity 终端窗口已由 Host 配置关闭；请使用自动或无头启动模式");
      }
      if (!canOpenWindow) {
        throw new ActivationError("spawn_failed", "此 Host 没有可用的 Antigravity 终端窗口；请使用自动或无头启动模式");
      }
      return "tui";
    }
    if (requested === "headless" || headDisabled) return "headless";
    return canOpenWindow ? "tui" : "headless";
  }

  async #ensureTerminalHeadWindow(
    nativeId: string,
    cwd: string,
    conn: AgyHubServiceConnection,
    spawnMode: "tui" | "headless",
    passiveAttach: boolean,
    requireCurrent?: () => void,
  ): Promise<void> {
    if (passiveAttach || spawnMode !== "tui" || !conn.openTerminalWindow) return;
    if (orbisEnvironment(process.env, "AGY_HEAD") === "0" || this.options?.headless === true) return;
    const alreadyOpen = (await conn.hasTerminalWindow?.(nativeId).catch(() => false)) === true;
    if (!alreadyOpen) {
      requireCurrent?.();
      await conn.openTerminalWindow({ sessionId: nativeId, cwd, requireCurrent });
    }
    this.#trackHeadWindow(nativeId);
  }

  #trackHeadWindow(nativeId: string): void {
    this.#headWindows.set(nativeId, Date.now());
    this.#startHeadWatcher();
  }

  #startHeadWatcher(): void {
    if (this.#headWatcher !== undefined) return;
    this.#headWatcher = setInterval(() => {
      void this.#checkHeadWindows().catch(() => {});
    }, 5_000);
    this.#headWatcher.unref?.();
  }

  #stopHeadWatcher(): void {
    if (this.#headWatcher === undefined) return;
    clearInterval(this.#headWatcher);
    this.#headWatcher = undefined;
  }

  async #checkHeadWindows(): Promise<void> {
    if (this.#checkingHeadWindows || this.#stopping || !this.#conn?.hasTerminalWindow) return;
    if (this.#headWindows.size === 0) {
      this.#stopHeadWatcher();
      return;
    }
    this.#checkingHeadWindows = true;
    const conn = this.#conn;
    try {
      const now = Date.now();
      for (const [nativeId, launchedAt] of [...this.#headWindows.entries()]) {
        if (this.#stopping || this.#conn !== conn) return;
        const session = this.#active.get(publicId(nativeId));
        if (!session) {
          this.#headWindows.delete(nativeId);
          this.#headWindowsSeen.delete(nativeId);
          continue;
        }
        const alive = await conn.hasTerminalWindow!(nativeId).catch(() => false);
        if (alive) {
          this.#headWindowsSeen.add(nativeId);
          continue;
        }
        const seenBefore = this.#headWindowsSeen.has(nativeId);
        if (!seenBefore && now - launchedAt < 15_000) {
          continue;
        }
        this.#headWindows.delete(nativeId);
        this.#headWindowsSeen.delete(nativeId);
        if (!session.closing && !session.turnActive) {
          this.#detachSessionView(session, "terminal_closed");
        }
      }
      if (this.#headWindows.size === 0) {
        this.#stopHeadWatcher();
      }
    } finally {
      this.#checkingHeadWindows = false;
    }
  }

  async #refreshCatalogFromRpc(conn: AgyHubServiceConnection, signal?: AbortSignal): Promise<void> {
    if (this.#catalogRefreshing?.conn === conn) return this.#catalogRefreshing.promise;
    this.#summaryDirtyDuringRefresh.clear();
    let entry: { readonly conn: AgyHubServiceConnection; readonly promise: Promise<void> } | undefined;
    const promise = (async () => {
      const res = await conn.client.call<Record<string, unknown>>(
        "GetAllCascadeTrajectories",
        { excludeSubtrajectories: true },
        { timeoutMs: 10_000, signal },
      );
      if (
        this.#catalogRefreshing !== entry ||
        this.#stopping ||
        signal?.aborted ||
        (this.#conn !== conn && this.#attachingConn !== conn)
      ) {
        return;
      }
      const map = isRecord(res.trajectorySummaries) ? res.trajectorySummaries : {};
      const next = new Map<string, ParsedHubSummary>();
      for (const [cascadeId, raw] of Object.entries(map)) {
        if (!isRecord(raw)) continue;
        const parsed = this.#parseSummaryEntry(cascadeId, raw);
        if (parsed) next.set(cascadeId, parsed);
      }
      // Merge resident trajectories from GetAllCascadeTrajectories without wiping out
      // non-resident historical summaries cached via JetboxSubscribeToSummaries on cli-server.
      for (const hiddenId of this.#hiddenNativeIds) {
        this.#summaries.delete(hiddenId);
      }
      for (const [k, v] of next) {
        if (!this.#hiddenNativeIds.has(k)) {
          this.#summaries.set(k, v);
        }
      }
      for (const [dirtyId, dirtyVal] of this.#summaryDirtyDuringRefresh) {
        if (dirtyVal === null || this.#hiddenNativeIds.has(dirtyId)) {
          this.#summaries.delete(dirtyId);
        } else {
          this.#summaries.set(dirtyId, dirtyVal);
        }
      }
      if (this.#conn === conn || next.size > 0) {
        this.#catalogComplete = true;
      }
    })().finally(() => {
      if (this.#catalogRefreshing === entry) {
        this.#summaryDirtyDuringRefresh.clear();
        this.#catalogRefreshing = undefined;
      }
    });
    entry = { conn, promise };
    this.#catalogRefreshing = entry;
    return promise;
  }

  async #refreshModelCatalog(
    conn: AgyHubServiceConnection,
    force = false,
    signal?: AbortSignal,
  ): Promise<AgyHubModelCatalog> {
    if (
      !force &&
      this.#modelCatalog.families.length > 0 &&
      Date.now() - this.#modelCatalog.fetchedAt < MODEL_CATALOG_TTL_MS
    ) {
      return this.#modelCatalog;
    }
    if (this.#modelRefreshing?.conn === conn) return this.#modelRefreshing.promise;
    let entry: { readonly conn: AgyHubServiceConnection; readonly promise: Promise<AgyHubModelCatalog> } | undefined;
    const promise = (async () => {
      let rawConfigData: unknown;
      try {
        const userRes = await conn.client.call<Record<string, unknown>>(
          "GetUserStatus",
          { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } },
          { timeoutMs: 8_000, signal },
        );
        if (isRecord(userRes.userStatus) && isRecord(userRes.userStatus.cascadeModelConfigData)) {
          rawConfigData = userRes.userStatus.cascadeModelConfigData;
        }
      } catch {
        // Fall through to GetCascadeModelConfigData.
      }
      if (!rawConfigData) {
        rawConfigData = await conn.client
          .call<Record<string, unknown>>("GetCascadeModelConfigData", {}, { timeoutMs: 8_000, signal })
          .catch(() => ({}));
      }
      if (
        this.#modelRefreshing !== entry ||
        this.#stopping ||
        signal?.aborted ||
        (this.#conn !== conn && this.#attachingConn !== conn)
      ) {
        return this.#modelCatalog;
      }
      const parsed = parseAgyHubModelCatalog(rawConfigData, Date.now());
      if (parsed.families.length > 0 || this.#modelCatalog.families.length === 0) {
        this.#modelCatalog = parsed;
      }
      return this.#modelCatalog;
    })().finally(() => {
      if (this.#modelRefreshing === entry) {
        this.#modelRefreshing = undefined;
      }
    });
    entry = { conn, promise };
    this.#modelRefreshing = entry;
    return promise;
  }

  async catalog(archived = false): Promise<AgentSessionSummary[]> {
    const conn = this.#conn;
    if (!conn || this.#stopping) throw new Error(this.#reason || "Antigravity Hub 已断开");
    if (!this.#catalogComplete) {
      await this.#refreshCatalogFromRpc(conn);
    }
    const rows = new Map<string, AgentSessionSummary>();
    for (const item of this.#summaries.values()) {
      if (this.#hiddenNativeIds.has(item.nativeId)) continue;
      if (item.archived !== archived) continue;
      rows.set(item.row.sessionId, item.row);
    }
    if (!archived) {
      for (const [id, session] of this.#active) {
        if (this.#hiddenNativeIds.has(session.nativeId)) continue;
        const existing = rows.get(id);
        const name = session.hasLiveTitle ? session.row.name : existing?.name ?? session.row.name;
        rows.set(id, {
          ...session.row,
          ...(name ? { name } : {}),
          messageCount: session.entries.length,
        });
      }
    }
    return [...rows.values()];
  }

  async setArchived(
    sessionId: string,
    archived: boolean,
    requireCurrent?: (cwd: string, modifiedAt?: number) => void,
  ): Promise<void> {
    const conn = this.#conn;
    if (!conn || this.#stopping) throw new Error(this.#reason || "Antigravity Hub 已断开");
    if (!isAgyId(sessionId)) throw new SessionArchiveError("session_not_found", "不属于 Antigravity CLI 的会话");
    const nativeId = sessionId.slice(4);
    if (!validNativeId(nativeId)) throw new SessionArchiveError("session_not_found", "无效的 Antigravity 会话 ID");

    let existing = this.#summaries.get(nativeId);
    if (!existing) {
      await this.#refreshCatalogFromRpc(conn).catch(() => {});
      existing = this.#summaries.get(nativeId);
    }
    const active = this.#active.get(sessionId);
    if (!existing && !active) {
      throw new SessionArchiveError("session_not_found", "找不到这个 Antigravity 会话");
    }
    const isBusy = active ? active.turnActive : Boolean(existing?.isRunning);
    if (isBusy) {
      throw new SessionArchiveError("session_busy", "Antigravity 会话正在执行中，请先停止再归档");
    }
    const targetRow = active?.row ?? existing!.row;
    requireCurrent?.(targetRow.cwd, targetRow.modifiedAt);

    await conn.client.call(
      "UpdateConversationAnnotations",
      {
        cascadeId: nativeId,
        annotations: { archived },
        mergeAnnotations: true,
      },
      { timeoutMs: 10_000 },
    );

    if (this.#conn !== conn || this.#stopping) return;
    const latestSummary = this.#summaries.get(nativeId) ?? existing;
    if (latestSummary) {
      const updated = { ...latestSummary, archived };
      this.#summaries.set(nativeId, updated);
      if (this.#catalogRefreshing) {
        this.#summaryDirtyDuringRefresh.set(nativeId, updated);
      }
    }
    const currentActive = this.#active.get(sessionId);
    if (archived && currentActive && !currentActive.closing) {
      this.#detachSessionView(currentActive, "archived");
    }
    this.onCatalogChange?.();
  }

  async sessionConfiguration(cwd: string): Promise<SessionConfigurationCatalog> {
    await this.#checkDirectory(cwd);
    const conn = this.#conn;
    const modelCatalog = conn && !this.#stopping
      ? await this.#refreshModelCatalog(conn).catch(() => this.#modelCatalog)
      : this.#modelCatalog;
    return buildAgyHubConfigurationCatalog(
      modelCatalog,
      agyPermissionMetadata("ask").permissionManagement!.settings,
    );
  }

  syncNotifications(runtimeId: string): void {
    const session = this.#active.get(runtimeId);
    if (session) {
      this.#emit(session, {
        type: "interaction.snapshot",
        requests: [...session.pendingInteractions.values()].map(item => item.request),
      });
    }
  }

  announce(runtimeId?: string): void {
    if (!this.#conn || this.#stopping) return;
    const targets =
      runtimeId === undefined
        ? [...this.#active.values()]
        : this.#active.has(runtimeId)
          ? [this.#active.get(runtimeId)!]
          : [];
    for (const session of targets) {
      this.#announceSession(session);
    }
  }

  #announceSession(session: ActiveHubSession): void {
    this.#emitCapabilities(session);
    this.#emit(session, {
      type: "delivery.snapshot",
      items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
        queueId,
        text,
        delivery,
        state,
        ...(error ? { error } : {}),
      })),
      complete: session.deliveries.size < 96,
    });
    this.#emit(session, {
      type: "interaction.snapshot",
      requests: [...session.pendingInteractions.values()].map(item => item.request),
    });
    this.#emit(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
    session.tasks.scheduleRefresh(0);
  }

  directoryEntries(): RuntimeMetadata[] {
    return [...this.#active.values()].map(session => this.#metadata(session));
  }

  async readSessionEntry(runtimeId: string, sessionId: string, entryId: string): Promise<RemoteSessionEntry | undefined> {
    return runtimeId === sessionId ? this.#active.get(runtimeId)?.source.entry(entryId) : undefined;
  }

  activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (target.type === "new") return this.#admitActivation(target, context);
    if (!isAgyId(target.sessionId)) {
      return Promise.reject(new ActivationError("session_not_found", "不属于 Antigravity CLI 的会话"));
    }
    const prior = this.#activations.get(target.sessionId);
    if (prior) return prior;
    const operation = this.#admitActivation(target, context).finally(() => this.#activations.delete(target.sessionId));
    this.#activations.set(target.sessionId, operation);
    return operation;
  }

  async #admitActivation(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    if (
      this.#admittedActivations >= 8 ||
      (this.#active.size + this.#admittedActivations >= 64 &&
        !(target.type === "resume" && this.#active.has(target.sessionId)))
    ) {
      throw new ActivationError("spawn_failed", "Antigravity session limit reached");
    }
    this.#admittedActivations++;
    try {
      return await this.#activate(target, context);
    } finally {
      this.#admittedActivations--;
    }
  }

  #parseRequestedConfiguration(values: AgentActivateContext["configuration"]): {
    approvalMode: AgyApprovalMode;
    family?: AgyHubModelFamily | undefined;
    variant?: AgyHubModelVariant | undefined;
    thinking?: string | undefined;
  } {
    const mode = values?.permissions?.[AGY_APPROVAL_SETTING] ?? "ask";
    if (
      !isAgyApprovalMode(mode) ||
      Object.keys(values?.permissions ?? {}).some(id => id !== AGY_APPROVAL_SETTING)
    ) {
      throw new ActivationError("agent_unsupported", "Antigravity Hub 不支持所选权限配置项");
    }
    if (values?.model !== undefined || values?.thinking !== undefined) {
      if (this.#modelCatalog.families.length > 0) {
        const resolved = resolveAgyHubModelSelection(this.#modelCatalog, values.model, values.thinking);
        if (!resolved) {
          throw new ActivationError("agent_unsupported", "所选 Antigravity 模型或思考强度不可用");
        }
        return {
          approvalMode: mode,
          family: resolved.family,
          variant: resolved.variant,
          ...(resolved.thinking ? { thinking: resolved.thinking } : {}),
        };
      }
    }
    const fallback = resolveAgyHubModelSelection(this.#modelCatalog);
    return {
      approvalMode: mode,
      ...(fallback
        ? {
            family: fallback.family,
            variant: fallback.variant,
            ...(fallback.thinking ? { thinking: fallback.thinking } : {}),
          }
        : {}),
    };
  }

  #pinnedWorkspaces(): Set<string> {
    const set = new Set<string>();
    for (const session of this.#active.values()) {
      set.add(session.row.cwd);
      set.add(AgyHubWorkspaceTracker.toWorkspaceUri(session.row.cwd));
    }
    return set;
  }

  #nextStepBaseline(session: ActiveHubSession): number {
    let maxIdx = -1;
    for (const idx of session.stepsByIndex.keys()) {
      if (idx > maxIdx) maxIdx = idx;
    }
    return maxIdx + 1;
  }

  #seedHistoricalUserStepBindings(session: ActiveHubSession): void {
    for (const [stepIndex, step] of session.stepsByIndex) {
      const stepType = asString(step.type);
      const status = asString(step.status);
      if (status === "CORTEX_STEP_STATUS_QUEUED" || status === "CORTEX_STEP_STATUS_INVALID") {
        continue;
      }
      if (isRecord(step.userInput) || stepType === "CORTEX_STEP_TYPE_USER_INPUT") {
        const ui = isRecord(step.userInput) ? step.userInput : {};
        const cleanText = extractHubUserInputText(ui);
        if (!cleanText) continue;
        const clientMessageId = asString(ui.clientMessageId).trim() || undefined;
        session.matchedSteps.set(stepIndex, {
          messageId: clientMessageId ?? `agy-hub-msg:s${stepIndex}:u:0`,
          ...(clientMessageId ? { clientMessageId } : {}),
        });
      }
    }
  }

  async #fetchInitialSteps(
    conn: AgyHubServiceConnection,
    nativeId: string,
  ): Promise<{
    trajectoryId: string;
    status: string;
    totalSteps: number;
    waitingSteps?: unknown[] | undefined;
    stepsByIndex: Map<number, Record<string, unknown>>;
  }> {
    const stepsByIndex = new Map<number, Record<string, unknown>>();
    const res = await conn.client.call<Record<string, unknown>>(
      "GetCascadeTrajectory",
      {
        cascadeId: nativeId,
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
      },
      { timeoutMs: 20_000 },
    );
    const traj = isRecord(res.trajectory) ? res.trajectory : {};
    const trajectoryId = asString(traj.trajectoryId).trim() || nativeId;
    const status = asString(res.status);
    const waitingSteps = Array.isArray(res.waitingSteps) ? res.waitingSteps : undefined;
    const activeWin = isRecord(traj.activeWindow) ? traj.activeWindow : {};
    const stepStart = typeof activeWin.stepStart === "number" && Number.isInteger(activeWin.stepStart) && activeWin.stepStart >= 0
      ? activeWin.stepStart
      : 0;
    const initialSteps = Array.isArray(traj.steps) ? traj.steps : [];
    const totalSteps = typeof res.numTotalSteps === "number" && Number.isInteger(res.numTotalSteps)
      ? res.numTotalSteps
      : stepStart + initialSteps.length;
    const startWindow = Math.max(0, totalSteps - MAX_HYDRATED_STEPS);

    for (let i = 0; i < initialSteps.length; i++) {
      const idx = stepStart + i;
      const step = initialSteps[i];
      if (idx >= startWindow && idx < totalSteps && isRecord(step)) {
        stepsByIndex.set(idx, step);
      }
    }

    const desiredCount = Math.max(0, totalSteps - startWindow);
    if (stepsByIndex.size < desiredCount) {
      let offset = startWindow;
      while (offset < totalSteps && stepsByIndex.size < desiredCount) {
        if (stepsByIndex.has(offset)) {
          offset++;
          continue;
        }
        let page: Record<string, unknown> | undefined;
        for (let retry = 0; retry < 2 && !page; retry++) {
          if (retry > 0) await delay(150, undefined, { ref: false });
          page = await conn.client
            .call<Record<string, unknown>>(
              "GetCascadeTrajectorySteps",
              {
                cascadeId: nativeId,
                stepOffset: offset,
                trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
              },
              { timeoutMs: 15_000 },
            )
            .catch(() => undefined);
        }
        const pageSteps = page && Array.isArray(page.steps) ? page.steps : [];
        if (pageSteps.length === 0) break;
        for (let i = 0; i < pageSteps.length; i++) {
          const idx = offset + i;
          const s = pageSteps[i];
          if (idx >= startWindow && idx < totalSteps && isRecord(s)) {
            stepsByIndex.set(idx, s);
          }
        }
        offset += pageSteps.length;
      }
    }

    return {
      trajectoryId,
      status,
      totalSteps,
      ...(waitingSteps ? { waitingSteps } : {}),
      stepsByIndex,
    };
  }

  async #rehydrateSessionState(session: ActiveHubSession, conn: AgyHubServiceConnection): Promise<void> {
    if (this.#stopping || this.#conn !== conn || session.closing || this.#active.get(session.publicId) !== session) {
      return;
    }
    if (session.rehydrating) return session.rehydrating;
    session.rehydrating = (async () => {
      const seqBefore = session.streamFrameSeq;
      try {
        const hydrated = await this.#fetchInitialSteps(conn, session.nativeId);
        if (this.#stopping || this.#conn !== conn || session.closing || this.#active.get(session.publicId) !== session) {
          return;
        }
        if (session.streamFrameSeq !== seqBefore) {
          // Live StreamAgentStateUpdates frames or local turn dispatches arrived while the RPC was in flight;
          // backfill only missing step indices below lastServerTotalLength (excluding cancelled queued messages)
          // so a stale snapshot never rolls back newer steps or resurrects truncated/deleted steps.
          const missingIndices = [...hydrated.stepsByIndex.keys()]
            .filter(idx => {
              if (session.stepsByIndex.has(idx)) return false;
              if (session.lastServerTotalLength !== undefined && idx >= session.lastServerTotalLength) {
                return false;
              }
              const candidate = hydrated.stepsByIndex.get(idx);
              const ui = candidate && isRecord(candidate.userInput) ? candidate.userInput : undefined;
              const cid = ui ? asString(ui.clientMessageId).trim() : "";
              if (cid && session.cancelledQueuedMessageIds.has(cid)) return false;
              return true;
            })
            .sort((a, b) => a - b);
          if (missingIndices.length > 0) {
            const missingSteps = missingIndices.map(idx => hydrated.stepsByIndex.get(idx)!);
            this.#applyAgentStateUpdate(
              session,
              conn,
              {
                trajectoryId: hydrated.trajectoryId,
                mainTrajectoryUpdate: {
                  stepsUpdate: {
                    indices: missingIndices,
                    steps: missingSteps,
                  },
                },
              },
              true,
            );
          }
          return;
        }
        const orderedIndices = [...hydrated.stepsByIndex.keys()].sort((a, b) => a - b);
        const orderedSteps = orderedIndices.map(idx => hydrated.stepsByIndex.get(idx)!);
        const effectiveStatus = hydrated.status || session.cascadeStatus || "CASCADE_RUN_STATUS_IDLE";
        this.#applyAgentStateUpdate(session, conn, {
          trajectoryId: hydrated.trajectoryId,
          status: effectiveStatus,
          ...(effectiveStatus === "CASCADE_RUN_STATUS_IDLE" ? { fullyIdle: true } : {}),
          mainTrajectoryUpdate: {
            stepsUpdate: {
              indices: orderedIndices,
              steps: orderedSteps,
              totalLength: hydrated.totalSteps,
            },
            ...(hydrated.waitingSteps ? { waitingSteps: hydrated.waitingSteps } : {}),
          },
        });
      } catch {
        // Stream or subsequent reconnect will retry.
      } finally {
        session.rehydrating = undefined;
      }
    })();
    return session.rehydrating;
  }

  async #activate(target: AgentActivateTarget, context?: AgentActivateContext): Promise<BackendActivation> {
    const conn = this.#conn;
    if (!conn || this.#stopping) throw new ActivationError("agent_unsupported", this.#reason);
    await this.#refreshModelCatalog(conn).catch(() => {});
    const chosen = this.#parseRequestedConfiguration(context?.configuration);

    const requireCurrent = () => {
      context?.requireCurrent?.();
      if (conn !== this.#conn || this.#stopping) {
        throw new ActivationError("spawn_failed", "Antigravity Hub 连接已变化");
      }
    };
    requireCurrent();

    let nativeId: string;
    let row: AgentSessionSummary;
    let initialTrajectoryId = "";
    let initialStatus = "CASCADE_RUN_STATUS_IDLE";
    let initialTotalSteps: number | undefined;
    let initialSteps = new Map<number, Record<string, unknown>>();
    const passiveAttach =
      target.type === "resume" &&
      isAgyId(target.sessionId) &&
      this.#passiveAutoAttaching.has(target.sessionId.slice(4));
    const actualSpawnMode = this.#activationSpawnMode(context?.spawnMode, conn, context, passiveAttach);

    if (target.type === "resume") {
      const existingActive = this.#active.get(target.sessionId);
      if (existingActive?.closing) throw new ActivationError("spawn_failed", "Antigravity 会话正在关闭");
      if (existingActive) {
        if (actualSpawnMode === "tui" && !passiveAttach && existingActive.spawnMode !== "tui") {
          try {
            await this.#ensureTerminalHeadWindow(
              existingActive.nativeId,
              existingActive.row.cwd,
              conn,
              actualSpawnMode,
              false,
              requireCurrent,
            );
            existingActive.spawnMode = "tui";
          } catch (error) {
            throw new ActivationError(
              "spawn_failed",
              `无法打开 Antigravity 终端窗口：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return { sessionId: target.sessionId, spawnMode: existingActive.spawnMode };
      }

      nativeId = target.sessionId.slice(4);
      if (!validNativeId(nativeId)) {
        throw new ActivationError("session_not_found", "无效的 Antigravity 会话 ID");
      }
      this.#detachedWhileRunning.delete(nativeId);

      let summary = this.#summaries.get(nativeId);
      if (!summary) {
        await this.#refreshCatalogFromRpc(conn).catch(() => {});
        summary = this.#summaries.get(nativeId);
      }
      if (!summary) {
        throw new ActivationError(
          this.#catalogComplete ? "session_not_found" : "spawn_failed",
          "未找到该 Antigravity 会话",
        );
      }

      let resolvedCwd = summary.row.cwd;
      if (!(await stat(resolvedCwd).then(s => s.isDirectory(), () => false)) && !summary.hasExplicitWorkspace) {
        resolvedCwd = normalizeWorkspaceCwd(homedir());
      }
      await this.#checkDirectory(resolvedCwd);
      requireCurrent();

      await conn.workspaces.ensureTracked(resolvedCwd, this.#pinnedWorkspaces());
      const hydrated = await this.#fetchInitialSteps(conn, nativeId);
      requireCurrent();

      initialTrajectoryId = hydrated.trajectoryId;
      initialStatus = hydrated.status || summary.status;
      initialTotalSteps = hydrated.totalSteps;
      initialSteps = hydrated.stepsByIndex;
      row = { ...summary.row, cwd: resolvedCwd };
    } else {
      const cwd = normalizeWorkspaceCwd(target.cwd);
      await this.#checkDirectory(cwd);
      requireCurrent();

      const workspaceUri = await conn.workspaces.ensureTracked(cwd, this.#pinnedWorkspaces());
      const startPayload: Record<string, unknown> = {
        source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
        workspaceUris: [workspaceUri],
      };
      if (chosen.variant?.planModel) {
        startPayload.requestedModel = chosen.variant.planModel;
      }

      const created = await conn.client
        .call<Record<string, unknown>>("StartCascade", startPayload, { timeoutMs: 20_000 })
        .catch(err => {
          throw new ActivationError(
            "spawn_failed",
            err instanceof Error ? err.message.slice(0, 256) : "Antigravity Hub 会话创建失败",
          );
        });
      requireCurrent();
      if (!validNativeId(created.cascadeId)) {
        throw new ActivationError("spawn_failed", "Antigravity Hub 未返回有效的会话 ID");
      }
      nativeId = created.cascadeId;
      if (this.#active.has(publicId(nativeId)) || this.#nativeToPublic.has(nativeId)) {
        throw new ActivationError("spawn_failed", "Duplicate Antigravity Hub session identity");
      }
      initialTrajectoryId = nativeId;
      initialTotalSteps = 0;
      const now = Date.now();
      row = {
        sessionId: publicId(nativeId),
        cwd,
        agentKind: AGY_KIND,
        hostname: localHostname(),
        createdAt: now,
        modifiedAt: now,
        messageCount: 0,
      };
    }

    const result: BackendActivation = { sessionId: row.sessionId, spawnMode: actualSpawnMode };
    await context?.onCreated?.(result);
    requireCurrent();

    const id = row.sessionId;
    const source = new RecoverableSessionSource(id, event => this.#sink(event, id), { coalesceMs: 40 });
    const brainDir = this.options?.brainDir ?? conn.brainDir;
    const tasks = new AgyAgentTasks(nativeId, {
      ...(brainDir ? { brainDir } : {}),
      connectedAtMs: this.#connectedAt,
      ...(this.options?.taskPollMs !== undefined ? { pollMs: this.options.taskPollMs } : {}),
      onChange: next => {
        const current = this.#active.get(id);
        if (current && current.tasks === tasks && !this.#stopping && !current.closing) {
          this.#emit(current, { type: "execution.tasks", tasks: next });
        }
      },
    });

    const receipts = this.#recentReceipts.get(id) ?? new Map<string, CommandReceipt>();
    this.#recentReceipts.delete(id);
    this.#recentReceipts.set(id, receipts);
    if (this.#recentReceipts.size > 128) {
      const inactive = [...this.#recentReceipts.keys()].find(key => key !== id && !this.#active.has(key));
      if (inactive) this.#recentReceipts.delete(inactive);
    }

    let initialWaitingCount = 0;
    for (const step of initialSteps.values()) {
      if (asString(step.status) === "CORTEX_STEP_STATUS_WAITING") initialWaitingCount++;
    }
    const initialRunning = isRunningCascadeStatus(initialStatus, false, initialWaitingCount);
    const hasExplicitModelConfig =
      context?.configuration?.model !== undefined || context?.configuration?.thinking !== undefined;
    const session: ActiveHubSession = {
      publicId: id,
      nativeId,
      ...(brainDir ? { brainDir } : {}),
      trajectoryId: initialTrajectoryId || nativeId,
      row,
      stepsByIndex: initialSteps,
      entries: [],
      tools: new Map(),
      source,
      preparer: new SessionSyncPreparer(),
      tasks,
      receipts,
      optimisticSends: [],
      matchedSteps: new Map(),
      liveOptimisticUsers: new Map(),
      liveStreamedTexts: new Map(),
      liveProjectedMessages: new Map(),
      finishedMessageIds: new Set(),
      deliveries: new Map(),
      localQueuedFollowUps: new Map(),
      serverQueuedSteps: new Map(),
      cancellingQueuedSteps: new Map(),
      pendingSteers: [],
      pendingInteractions: new Map(),
      interactionByStep: new Map(),
      autoApprovedSteps: new Set(),
      pendingTurnCommands: new Set(),
      pendingStopCommands: new Set(),
      approvalMode: chosen.approvalMode,
      ...(chosen.family ? { selectedFamilyId: chosen.family.familyId } : {}),
      ...(chosen.thinking ? { selectedThinking: chosen.thinking } : {}),
      explicitModelConfigured: hasExplicitModelConfig,
      lastAdoptedModelStepIndex: -1,
      configRevision: 0,
      sourceRevision: 0,
      configuring: false,
      generation: randomUUID(),
      steerEscalated: false,
      steerEpoch: 0,
      dispatchingSteer: false,
      streamFrameSeq: 0,
      ...(initialTotalSteps !== undefined ? { lastServerTotalLength: initialTotalSteps } : {}),
      cancelledQueuedMessageIds: new Set(),
      inFlightSendCount: 0,
      cascadeStatus: initialStatus,
      fullyIdle: !initialRunning,
      turnActive: initialRunning,
      ...(initialRunning ? { turnId: randomUUID(), turnStartedAt: Date.now() } : { turnStartedAt: 0 }),
      turnCancelRequested: false,
      hasLiveTitle: row.name !== undefined,
      spawnMode: actualSpawnMode,
      closing: false,
    };

    this.#seedHistoricalUserStepBindings(session);

    const initialProjected = this.#projectSession(session);
    session.entries = initialProjected.entries;
    session.tools = initialProjected.tools;
    if (initialProjected.observedModel) session.observedModel = initialProjected.observedModel;
    if (initialProjected.observedVariant) {
      session.lastAdoptedModelStepIndex = initialProjected.observedVariant.stepIndex;
      if (!session.explicitModelConfigured) {
        session.selectedFamilyId = initialProjected.observedVariant.familyId;
        session.selectedThinking = initialProjected.observedVariant.thinking;
      }
    }
    if (initialProjected.contextUsage) session.contextUsage = initialProjected.contextUsage;
    if (!session.row.name && initialProjected.derivedTitle) {
      session.row = { ...session.row, name: initialProjected.derivedTitle };
    }
    session.row = { ...session.row, messageCount: session.entries.length };

    this.#active.set(id, session);
    this.#nativeToPublic.set(nativeId, id);
    if (!this.#summaries.has(nativeId)) {
      const createdSummary: ParsedHubSummary = {
        nativeId,
        row: session.row,
        archived: false,
        status: initialStatus,
        isRunning: initialRunning,
        rawStepCount: session.entries.length,
        hasExplicitWorkspace: true,
      };
      this.#summaries.set(nativeId, createdSummary);
      if (this.#catalogRefreshing) {
        this.#summaryDirtyDuringRefresh.set(nativeId, createdSummary);
      }
    }

    source.transaction(() => {
      source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
      for (const live of initialProjected.liveMessages) {
        const msgId = live.message.messageId;
        session.liveProjectedMessages.set(msgId, JSON.stringify(live.message));
        if (live.kind === "thinking" || live.kind === "text") {
          const block = live.message.content[0];
          const curText = block && "text" in block ? block.text : "";
          session.liveStreamedTexts.set(msgId, { kind: live.kind, text: curText });
        }
        source.upsertMessage({
          message: live.message,
          finished: false,
          contentComplete: live.kind !== "thinking" && live.kind !== "text",
        });
      }
      source.setAvailability(true, true);
    });
    if (initialRunning) {
      session.tasks.setTurnRunning(true);
    }

    this.#openSessionStateStream(session, conn, 500, false);
    if (initialWaitingCount > 0) {
      this.#reconcileWaitingInteractions(session, conn, this.#currentWaitingIndices(session));
    }
    this.#publish(session);
    this.#announceSession(session);
    this.onCatalogChange?.();

    try {
      await this.#ensureTerminalHeadWindow(
        nativeId,
        session.row.cwd,
        conn,
        actualSpawnMode,
        passiveAttach,
        requireCurrent,
      );
    } catch (error) {
      if (target.type === "new" && !session.turnActive && session.entries.length === 0) {
        this.#detachSessionView(session, "terminal_spawn_failed");
      }
      throw new ActivationError(
        "spawn_failed",
        `无法打开 Antigravity 终端窗口：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (target.type === "new" && context?.workerSelection) {
      const workerBinding = await this.prepareWorker(id, session.generation, context.workerSelection, requireCurrent);
      return { ...result, workerBinding };
    }
    return result;
  }

  #openSessionStateStream(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    backoffMs = 500,
    isReconnect = false,
  ): void {
    if (this.#stopping || this.#conn !== conn || session.closing || this.#active.get(session.publicId) !== session) {
      return;
    }
    const prevSub = session.streamSub;
    session.streamSub = undefined;
    prevSub?.close();
    if (session.streamReconnectTimer) {
      clearTimeout(session.streamReconnectTimer);
      session.streamReconnectTimer = undefined;
    }

    let sawUpdate = false;
    const currentSub: AgyHubStreamSubscription = conn.client.stream<Record<string, unknown>>(
      "StreamAgentStateUpdates",
      {
        conversationId: session.nativeId,
        subscriberId: randomUUID(),
        trajectoryVerbosity: "CLIENT_TRAJECTORY_VERBOSITY_PROD_UI",
      },
      {
        onMessage: frame => {
          if (
            session.streamSub !== currentSub ||
            this.#stopping ||
            this.#conn !== conn ||
            session.closing ||
            this.#active.get(session.publicId) !== session
          ) {
            return;
          }
          sawUpdate = true;
          session.streamFrameSeq++;
          const update = isRecord(frame.update) ? frame.update : frame;
          this.#applyAgentStateUpdate(session, conn, update);
        },
        onError: () => {
          if (session.streamSub !== currentSub) return;
          this.#scheduleSessionStreamReconnect(session, conn, sawUpdate ? 500 : Math.min(5_000, backoffMs * 2));
        },
        onEnd: () => {
          if (session.streamSub !== currentSub) return;
          this.#scheduleSessionStreamReconnect(session, conn, sawUpdate ? 500 : Math.min(5_000, backoffMs * 2));
        },
      },
    );
    session.streamSub = currentSub;
    if (isReconnect) {
      void this.#rehydrateSessionState(session, conn);
    }
  }

  #scheduleSessionStreamReconnect(session: ActiveHubSession, conn: AgyHubServiceConnection, delayMs: number): void {
    if (
      this.#stopping ||
      this.#conn !== conn ||
      session.closing ||
      this.#active.get(session.publicId) !== session ||
      session.streamReconnectTimer
    ) {
      return;
    }
    session.streamReconnectTimer = setTimeout(() => {
      session.streamReconnectTimer = undefined;
      this.#openSessionStateStream(session, conn, delayMs, true);
    }, delayMs);
    session.streamReconnectTimer.unref?.();
  }

  #projectSession(session: ActiveHubSession) {
    return projectAgyHubSteps({
      stepsByIndex: session.stepsByIndex,
      sessionId: session.publicId,
      hostId: this.#toolHostId,
      cascadeRunning: session.turnActive,
      toolContentReadable: this.#toolStore !== undefined,
      diskOutputReadable: Boolean(session.brainDir),
      modelCatalog: this.#modelCatalog,
      reconcileUserMessage: (stepIndex, cleanText, clientMessageId) =>
        this.#reconcileOptimisticUser(session, stepIndex, cleanText, clientMessageId),
    });
  }

  #reconcileOptimisticUser(
    session: ActiveHubSession,
    stepIndex: number,
    cleanText: string,
    clientMessageId?: string,
  ): { messageId: string; clientMessageId?: string | undefined } | undefined {
    const existing = session.matchedSteps.get(stepIndex);
    if (existing) return existing;

    if (clientMessageId) {
      const byId = session.optimisticSends.find(
        item => item.matchedStepIndex === undefined && (item.clientMessageId === clientMessageId || item.messageId === clientMessageId),
      );
      if (byId) {
        byId.matchedStepIndex = stepIndex;
        const bound = { messageId: byId.messageId, ...(byId.clientMessageId ? { clientMessageId: byId.clientMessageId } : {}) };
        session.matchedSteps.set(stepIndex, bound);
        return bound;
      }
    }

    const normalized = normalizeUserMatchText(cleanText);
    const byText = session.optimisticSends.find(
      item =>
        item.matchedStepIndex === undefined &&
        stepIndex >= item.minStepIndex &&
        item.normalizedText === normalized,
    );
    if (byText) {
      byText.matchedStepIndex = stepIndex;
      const bound = { messageId: byText.messageId, ...(byText.clientMessageId ? { clientMessageId: byText.clientMessageId } : {}) };
      session.matchedSteps.set(stepIndex, bound);
      return bound;
    }
    return undefined;
  }

  #currentWaitingIndices(session: ActiveHubSession): Set<number> {
    const set = new Set<number>();
    for (const [idx, step] of session.stepsByIndex) {
      if (asString(step.status) === "CORTEX_STEP_STATUS_WAITING") {
        set.add(idx);
      }
    }
    return set;
  }

  #armTurnBaseline(session: ActiveHubSession, conn: AgyHubServiceConnection, minStepIndex: number): void {
    this.#clearTurnBaseline(session);
    const deadlineMs = Date.now() + TURN_BASELINE_TIMEOUT_MS;
    session.awaitingTurnBaseline = { minStepIndex, deadlineMs };
    session.turnBaselineTimer = setTimeout(() => {
      session.turnBaselineTimer = undefined;
      if (this.#stopping || this.#conn !== conn || session.closing || this.#active.get(session.publicId) !== session) {
        return;
      }
      if (session.awaitingTurnBaseline && Date.now() >= session.awaitingTurnBaseline.deadlineMs) {
        session.awaitingTurnBaseline = undefined;
        void this.#rehydrateSessionState(session, conn);
      }
    }, TURN_BASELINE_TIMEOUT_MS + 50);
    session.turnBaselineTimer.unref?.();
  }

  #clearTurnBaseline(session: ActiveHubSession): void {
    session.awaitingTurnBaseline = undefined;
    if (session.turnBaselineTimer) {
      clearTimeout(session.turnBaselineTimer);
      session.turnBaselineTimer = undefined;
    }
  }

  #markCancelledQueuedMessage(session: ActiveHubSession, messageId: string): void {
    session.streamFrameSeq++;
    session.cancelledQueuedMessageIds.add(messageId);
    while (session.cancelledQueuedMessageIds.size > 256) {
      session.cancelledQueuedMessageIds.delete(session.cancelledQueuedMessageIds.values().next().value!);
    }
  }

  #deleteServerQueuedStep(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    messageId: string,
    stepIndex: number,
    text: string,
  ): Promise<boolean> {
    const existing = session.cancellingQueuedSteps.get(messageId);
    if (existing) return existing;

    session.streamFrameSeq++;
    session.serverQueuedSteps.delete(messageId);
    session.stepsByIndex.delete(stepIndex);
    session.matchedSteps.delete(stepIndex);

    const op = conn.client
      .call("DeleteQueuedUserInputStep", { cascadeId: session.nativeId, stepIndex }, { timeoutMs: 8_000 })
      .then(
        () => {
          this.#markCancelledQueuedMessage(session, messageId);
          session.serverQueuedSteps.delete(messageId);
          session.localQueuedFollowUps.delete(messageId);
          session.stepsByIndex.delete(stepIndex);
          session.matchedSteps.delete(stepIndex);
          this.#removeOptimisticSend(session, messageId);
          const rec = session.receipts.get(messageId);
          if (rec) rec.status = "cancelled";
          this.#recordDelivery(session, messageId, text, "followUp", "cancelled");
          return true;
        },
        () => {
          const localFollow = session.localQueuedFollowUps.get(messageId);
          if (localFollow) {
            localFollow.cancelled = false;
          }
          return false;
        },
      )
      .finally(() => {
        if (session.cancellingQueuedSteps.get(messageId) === op) {
          session.cancellingQueuedSteps.delete(messageId);
        }
      });

    session.cancellingQueuedSteps.set(messageId, op);
    return op;
  }

  #removeOptimisticSend(session: ActiveHubSession, userId: string): void {
    for (let i = session.optimisticSends.length - 1; i >= 0; i--) {
      const item = session.optimisticSends[i]!;
      if (item.messageId === userId) {
        if (item.matchedStepIndex !== undefined) {
          session.matchedSteps.delete(item.matchedStepIndex);
        }
        session.optimisticSends.splice(i, 1);
      }
    }
  }

  #isSessionCascadeIdle(session: ActiveHubSession): boolean {
    if (session.inFlightSendCount > 0) return false;
    if (session.awaitingTurnBaseline && Date.now() < session.awaitingTurnBaseline.deadlineMs) {
      return false;
    }
    const waitingCount = this.#currentWaitingIndices(session).size;
    const notFullyIdle = !session.fullyIdle && session.cascadeStatus !== "CASCADE_RUN_STATUS_IDLE";
    return !isRunningCascadeStatus(session.cascadeStatus, notFullyIdle, waitingCount);
  }

  #applyAgentStateUpdate(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    update: Record<string, unknown>,
    isBackfill = false,
  ): void {
    const main = isRecord(update.mainTrajectoryUpdate) ? update.mainTrajectoryUpdate : {};
    const trajId = asString(update.trajectoryId).trim();
    if (trajId) session.trajectoryId = trajId;

    const status = asString(update.status) || asString(main.status) || session.cascadeStatus;
    session.cascadeStatus = status;
    if (typeof update.fullyIdle === "boolean") {
      session.fullyIdle = update.fullyIdle;
    } else if (typeof main.fullyIdle === "boolean") {
      session.fullyIdle = main.fullyIdle;
    } else if (status === "CASCADE_RUN_STATUS_IDLE") {
      session.fullyIdle = true;
    } else if (status === "CASCADE_RUN_STATUS_RUNNING" || status === "CASCADE_RUN_STATUS_BUSY") {
      session.fullyIdle = false;
    }

    const updatedWaitingInThisFrame = new Set<number>();
    if (isRecord(main.stepsUpdate)) {
      const su = main.stepsUpdate;
      const steps = Array.isArray(su.steps) ? su.steps : [];
      const indices = Array.isArray(su.indices) ? su.indices : [];
      const startIndex =
        isRecord(su.pageBounds) && typeof su.pageBounds.startIndex === "number"
          ? Math.max(0, Math.floor(su.pageBounds.startIndex))
          : 0;
      const explicitTotalLength =
        typeof su.totalLength === "number" && Number.isInteger(su.totalLength) && su.totalLength >= 0
          ? su.totalLength
          : undefined;
      for (let i = 0; i < steps.length; i++) {
        const rawStep = steps[i];
        if (!isRecord(rawStep)) continue;
        const idx = typeof indices[i] === "number" && Number.isInteger(indices[i]) ? indices[i]! : startIndex + i;
        if (asString(rawStep.status) === "CORTEX_STEP_STATUS_QUEUED" && isRecord(rawStep.userInput)) {
          const cid = asString(rawStep.userInput.clientMessageId).trim();
          if (cid) {
            if (session.cancelledQueuedMessageIds.has(cid)) {
              session.stepsByIndex.delete(idx);
              session.matchedSteps.delete(idx);
              continue;
            }
            const localFollow = session.localQueuedFollowUps.get(cid);
            if (localFollow?.cancelled) {
              session.stepsByIndex.delete(idx);
              session.matchedSteps.delete(idx);
              void this.#deleteServerQueuedStep(session, conn, cid, idx, localFollow.text);
              continue;
            }
          }
        }
        session.stepsByIndex.set(idx, rawStep);
        if (
          !isBackfill &&
          explicitTotalLength === undefined &&
          session.lastServerTotalLength !== undefined &&
          idx >= session.lastServerTotalLength
        ) {
          session.lastServerTotalLength = idx + 1;
        }
        if (asString(rawStep.status) === "CORTEX_STEP_STATUS_WAITING") {
          updatedWaitingInThisFrame.add(idx);
        }
      }
      if (explicitTotalLength !== undefined) {
        session.lastServerTotalLength = explicitTotalLength;
        for (const key of [...session.stepsByIndex.keys()]) {
          if (key >= explicitTotalLength) {
            session.stepsByIndex.delete(key);
            session.autoApprovedSteps.delete(key);
            session.matchedSteps.delete(key);
            for (const opt of session.optimisticSends) {
              if (opt.matchedStepIndex === key) {
                opt.matchedStepIndex = undefined;
              }
            }
          }
        }
        for (const [queuedId, queuedStepIdx] of [...session.serverQueuedSteps]) {
          if (queuedStepIdx >= explicitTotalLength) {
            session.serverQueuedSteps.delete(queuedId);
            const queuedInfo = session.localQueuedFollowUps.get(queuedId);
            session.localQueuedFollowUps.delete(queuedId);
            this.#removeOptimisticSend(session, queuedId);
            if (queuedInfo && !queuedInfo.cancelled) {
              const rec = session.receipts.get(queuedId);
              if (rec && rec.status === "pending") rec.status = "failure";
              this.#recordDelivery(session, queuedId, queuedInfo.text, "followUp", "rejected", "排队消息已被服务端回滚");
            }
          }
        }
      }
    }

    const hasExplicitWaitingList = Array.isArray(main.waitingSteps);
    const waitingEntries = hasExplicitWaitingList ? (main.waitingSteps as unknown[]) : [];
    const waitingIndices = new Set<number>();
    for (const w of waitingEntries) {
      if (!isRecord(w) || typeof w.stepIndex !== "number" || !Number.isInteger(w.stepIndex)) continue;
      waitingIndices.add(w.stepIndex);
      if (isRecord(w.step)) {
        const prev = session.stepsByIndex.get(w.stepIndex);
        session.stepsByIndex.set(w.stepIndex, {
          ...(prev ?? {}),
          ...w.step,
          status: asString(w.step.status) || "CORTEX_STEP_STATUS_WAITING",
        });
      }
    }
    for (const [idx, step] of session.stepsByIndex) {
      if (asString(step.status) === "CORTEX_STEP_STATUS_WAITING") {
        if (hasExplicitWaitingList && !waitingIndices.has(idx) && !updatedWaitingInThisFrame.has(idx)) {
          session.stepsByIndex.set(idx, { ...step, status: "CORTEX_STEP_STATUS_RUNNING" });
        } else {
          waitingIndices.add(idx);
        }
      }
    }

    const cascadeBusy =
      status === "CASCADE_RUN_STATUS_RUNNING" ||
      status === "CASCADE_RUN_STATUS_BUSY" ||
      status === "CASCADE_RUN_STATUS_CANCELING" ||
      (!session.fullyIdle && status !== "CASCADE_RUN_STATUS_IDLE");

    if (session.awaitingTurnBaseline) {
      const minStep = session.awaitingTurnBaseline.minStepIndex;
      let hasNewStepSinceBaseline = false;
      for (const [idx, st] of session.stepsByIndex) {
        if (idx >= minStep) {
          const stepStatus = asString(st.status);
          if (
            stepStatus !== "CORTEX_STEP_STATUS_QUEUED" &&
            stepStatus !== "CORTEX_STEP_STATUS_CLEARED" &&
            stepStatus !== "CORTEX_STEP_STATUS_INVALID"
          ) {
            hasNewStepSinceBaseline = true;
            break;
          }
        }
      }
      if (
        cascadeBusy ||
        waitingIndices.size > 0 ||
        hasNewStepSinceBaseline ||
        Date.now() >= session.awaitingTurnBaseline.deadlineMs
      ) {
        this.#clearTurnBaseline(session);
      }
    }

    const holdingTurnBaseline = Boolean(
      session.awaitingTurnBaseline && Date.now() < session.awaitingTurnBaseline.deadlineMs,
    );
    const wasRunning = session.turnActive;
    const nextRunning = cascadeBusy || waitingIndices.size > 0 || session.inFlightSendCount > 0 || holdingTurnBaseline;
    session.turnActive = nextRunning;

    if (!wasRunning && nextRunning) {
      this.#ensureTurnStarted(session);
    }

    const projected = this.#projectSession(session);
    session.tools = projected.tools;
    let metaChanged = wasRunning !== nextRunning;

    if (projected.observedModel && projected.observedModel.id !== session.observedModel?.id) {
      session.observedModel = projected.observedModel;
      metaChanged = true;
    }
    if (
      projected.observedVariant &&
      projected.observedVariant.stepIndex > session.lastAdoptedModelStepIndex
    ) {
      session.lastAdoptedModelStepIndex = projected.observedVariant.stepIndex;
      if (
        session.selectedFamilyId !== projected.observedVariant.familyId ||
        session.selectedThinking !== projected.observedVariant.thinking
      ) {
        session.selectedFamilyId = projected.observedVariant.familyId;
        session.selectedThinking = projected.observedVariant.thinking;
        metaChanged = true;
        this.#emitCapabilities(session);
      }
    }
    if (
      projected.contextUsage &&
      (projected.contextUsage.tokens !== session.contextUsage?.tokens ||
        projected.contextUsage.contextWindow !== session.contextUsage?.contextWindow)
    ) {
      session.contextUsage = projected.contextUsage;
      metaChanged = true;
    }
    if (!session.row.name && projected.derivedTitle) {
      session.row = { ...session.row, name: projected.derivedTitle };
      session.hasLiveTitle = true;
      metaChanged = true;
    }

    const currentQueuedIds = new Set<string>();
    for (const q of projected.queuedUserSteps) {
      if (q.clientMessageId) {
        if (session.cancelledQueuedMessageIds.has(q.clientMessageId)) {
          session.stepsByIndex.delete(q.stepIndex);
          session.matchedSteps.delete(q.stepIndex);
          continue;
        }
        const localFollow = session.localQueuedFollowUps.get(q.clientMessageId);
        if (localFollow?.cancelled) {
          void this.#deleteServerQueuedStep(session, conn, q.clientMessageId, q.stepIndex, localFollow.text);
          continue;
        }
        currentQueuedIds.add(q.clientMessageId);
        session.serverQueuedSteps.set(q.clientMessageId, q.stepIndex);
      }
    }
    for (const [queuedId] of [...session.serverQueuedSteps]) {
      if (!currentQueuedIds.has(queuedId)) {
        session.serverQueuedSteps.delete(queuedId);
        const queuedInfo = session.localQueuedFollowUps.get(queuedId);
        if (queuedInfo) {
          session.localQueuedFollowUps.delete(queuedId);
          if (!queuedInfo.cancelled) {
            this.#recordDelivery(session, queuedId, queuedInfo.text, "followUp", "delivered");
            const rec = session.receipts.get(queuedId);
            if (rec && rec.status === "pending") rec.status = "success";
          }
        }
      }
    }

    const matchedOptIds: string[] = [];
    for (const [optId] of [...session.liveOptimisticUsers]) {
      const matched = session.optimisticSends.some(item => item.messageId === optId && item.matchedStepIndex !== undefined);
      if (matched) {
        session.liveOptimisticUsers.delete(optId);
        matchedOptIds.push(optId);
      }
    }

    const merged = this.#mergeCanonicalEntries(session.entries, projected.entries);
    const nextLiveIds = new Set(projected.liveMessages.map(l => l.message.messageId));
    for (const [prevMsgId] of [...session.liveStreamedTexts]) {
      if (!nextLiveIds.has(prevMsgId)) {
        session.liveStreamedTexts.delete(prevMsgId);
        const committed = merged.entries.find(
          e => (e.data.message as ChatMessage | undefined)?.messageId === prevMsgId,
        );
        if (committed && !session.finishedMessageIds.has(prevMsgId)) {
          session.finishedMessageIds.add(prevMsgId);
          while (session.finishedMessageIds.size > 2_048) {
            session.finishedMessageIds.delete(session.finishedMessageIds.values().next().value!);
          }
          this.#emit(session, {
            type: "message.finished",
            message: committed.data.message as ChatMessage,
          });
        }
      }
    }

    const nextLiveMap = new Map<string, string>();
    const toUpsert: typeof projected.liveMessages = [];
    for (const live of projected.liveMessages) {
      const msgId = live.message.messageId;
      const sig = JSON.stringify(live.message);
      nextLiveMap.set(msgId, sig);
      if (session.liveProjectedMessages.get(msgId) !== sig) {
        toUpsert.push(live);
      }
      if (live.kind === "thinking" || live.kind === "text") {
        const block = live.message.content[0];
        const curText = block && "text" in block ? block.text : "";
        const prev = session.liveStreamedTexts.get(msgId);
        if (!prev) {
          this.#emit(session, { type: "message.started", message: { ...live.message, content: [] } });
          if (curText) {
            this.#emit(session, {
              type: "message.delta",
              messageId: msgId,
              contentType: live.kind,
              contentIndex: 0,
              delta: curText,
            });
          }
        } else if (curText.length > prev.text.length && curText.startsWith(prev.text)) {
          this.#emit(session, {
            type: "message.delta",
            messageId: msgId,
            contentType: live.kind,
            contentIndex: 0,
            delta: curText.slice(prev.text.length),
          });
        }
        session.liveStreamedTexts.set(msgId, { kind: live.kind, text: curText });
      }
    }

    const toDiscard: string[] = [];
    for (const prevId of session.liveProjectedMessages.keys()) {
      if (!nextLiveMap.has(prevId)) toDiscard.push(prevId);
    }

    const liveChanged = matchedOptIds.length > 0 || toUpsert.length > 0 || toDiscard.length > 0;
    if (merged.changed) {
      session.sourceRevision++;
      session.entries = merged.entries;
      if (session.row.messageCount !== session.entries.length) {
        session.row = { ...session.row, messageCount: session.entries.length, modifiedAt: Date.now() };
        metaChanged = true;
      }
    }
    session.liveProjectedMessages = nextLiveMap;

    if (merged.changed || liveChanged) {
      session.source.transaction(() => {
        for (const optId of matchedOptIds) {
          session.source.discardLiveMessage(optId);
        }
        if (merged.changed) {
          session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
        }
        for (const prevId of toDiscard) {
          session.source.discardLiveMessage(prevId);
        }
        for (const live of toUpsert) {
          session.source.upsertMessage({
            message: live.message,
            finished: false,
            contentComplete: live.kind !== "thinking" && live.kind !== "text",
          });
        }
      });
      // Flush canonical step commits immediately instead of letting rapid tool completions
      // pile up inside the 40ms token-coalesce window and trip the 64 KiB batch ceiling.
      if (merged.changed) {
        session.source.flushPending();
      }
    }

    this.#reconcileWaitingInteractions(session, conn, waitingIndices);

    if (
      !cascadeBusy &&
      !holdingTurnBaseline &&
      waitingIndices.size === 0 &&
      session.inFlightSendCount === 0 &&
      session.pendingSteers.length > 0 &&
      !session.dispatchingSteer
    ) {
      void this.#flushNextSteer(session, conn);
      if (metaChanged) this.#publish(session);
      return;
    }

    if (wasRunning && !nextRunning && session.pendingSteers.length === 0) {
      const outcome: ReceiptStatus = session.turnCancelRequested ? "cancelled" : "success";
      this.#finishTurn(session, outcome, undefined, true);
    } else if (metaChanged) {
      this.#publish(session);
    }
  }

  #reconcileWaitingInteractions(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    waitingIndices: ReadonlySet<number>,
  ): void {
    for (const [stepIndex, reqId] of [...session.interactionByStep]) {
      if (waitingIndices.has(stepIndex)) continue;
      const pending = session.pendingInteractions.get(reqId);
      session.interactionByStep.delete(stepIndex);
      if (!pending) continue;
      session.pendingInteractions.delete(reqId);
      clearTimeout(pending.timer);
      const step = session.stepsByIndex.get(stepIndex);
      const st = step ? asString(step.status) : "";
      const resolvedLocally =
        st === "CORTEX_STEP_STATUS_DONE" ||
        st === "CORTEX_STEP_STATUS_RUNNING" ||
        (step !== undefined && Array.isArray(step.completedInteractions) && step.completedInteractions.length > 0);
      if (resolvedLocally) {
        this.#emit(session, { type: "interaction.resolved", requestId: reqId, source: "local" });
      } else {
        this.#emit(session, { type: "interaction.cancelled", requestId: reqId, reason: "cancelled" });
      }
    }

    for (const stepIndex of waitingIndices) {
      if (session.interactionByStep.has(stepIndex) || session.autoApprovedSteps.has(stepIndex)) continue;
      const step = session.stepsByIndex.get(stepIndex);
      if (!step) continue;

      const expiresAt = Date.now() + INTERACTION_TIMEOUT_MS;
      const built = buildAgyHubInteraction({
        runtimeId: session.publicId,
        trajectoryId: session.trajectoryId,
        stepIndex,
        step,
        approvalMode: session.approvalMode,
        expiresAt,
      });
      if (!built) continue;

      if (built.autoApprovePayload) {
        session.autoApprovedSteps.add(stepIndex);
        while (session.autoApprovedSteps.size > 2_048) {
          session.autoApprovedSteps.delete(session.autoApprovedSteps.values().next().value!);
        }
        void conn.client
          .call(
            "HandleCascadeUserInteraction",
            { cascadeId: session.nativeId, interaction: built.autoApprovePayload },
            { timeoutMs: 10_000 },
          )
          .catch(() => {
            session.autoApprovedSteps.delete(stepIndex);
          });
        continue;
      }

      if (!built.request || !built.decode || session.pendingInteractions.size >= 16) continue;
      const request = built.request;
      const timer = setTimeout(() => {
        this.#cancelSingleInteraction(session, conn, request.requestId, "timeout", true);
      }, INTERACTION_TIMEOUT_MS);
      timer.unref?.();

      session.pendingInteractions.set(request.requestId, {
        stepIndex,
        request,
        cancelPayload: built.cancelPayload,
        decode: built.decode,
        timer,
      });
      session.interactionByStep.set(stepIndex, request.requestId);
      this.#emit(session, { type: "interaction.requested", request });
    }
  }

  #cancelSingleInteraction(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection | undefined,
    requestId: string,
    reason: "cancelled" | "timeout" | "disconnected" | "owner_closed",
    sendRpc: boolean,
  ): void {
    const pending = session.pendingInteractions.get(requestId);
    if (!pending) return;
    session.pendingInteractions.delete(requestId);
    session.interactionByStep.delete(pending.stepIndex);
    clearTimeout(pending.timer);
    if (sendRpc && conn && !this.#stopping) {
      const payload = reason === "timeout"
        ? { ...pending.cancelPayload, timedOut: true }
        : pending.cancelPayload;
      void conn.client
        .call(
          "HandleCascadeUserInteraction",
          { cascadeId: session.nativeId, interaction: payload },
          { timeoutMs: 8_000 },
        )
        .catch(() => {});
    }
    this.#emit(session, { type: "interaction.cancelled", requestId, reason });
  }

  #clearPendingInteractions(
    session: ActiveHubSession,
    reason: "cancelled" | "disconnected" | "owner_closed",
    sendRpc: boolean,
  ): void {
    for (const reqId of [...session.pendingInteractions.keys()]) {
      this.#cancelSingleInteraction(session, this.#conn, reqId, reason, sendRpc);
    }
  }

  #ensureTurnStarted(session: ActiveHubSession): void {
    if (session.turnId) return;
    const startedAt = Date.now();
    session.turnId = randomUUID();
    session.turnStartedAt = startedAt;
    session.turnActive = true;
    session.turnCancelRequested = false;
    session.tasks.setTurnRunning(true);
    const existingSummary = this.#summaries.get(session.nativeId);
    if (existingSummary && !existingSummary.isRunning) {
      this.#summaries.set(session.nativeId, {
        ...existingSummary,
        status: "CASCADE_RUN_STATUS_RUNNING",
        isRunning: true,
      });
    }
    const started: RuntimeEvent = { type: "turn.started", turnId: session.turnId, startedAt };
    session.source.observe(started);
    this.#emit(session, started);
  }

  #finishTurn(
    session: ActiveHubSession,
    status: ReceiptStatus,
    errorMessage: string | undefined,
    publishAfter: boolean,
  ): void {
    this.#clearTurnBaseline(session);
    const turnId = session.turnId ?? randomUUID();
    const startedAt = session.turnStartedAt || Date.now();
    session.turnId = undefined;
    session.turnStartedAt = 0;
    session.turnActive = false;
    const wasCancelRequested = session.turnCancelRequested;
    session.turnCancelRequested = false;
    session.tasks.setTurnRunning(false);
    const existingSummary = this.#summaries.get(session.nativeId);
    if (existingSummary && existingSummary.isRunning) {
      this.#summaries.set(session.nativeId, {
        ...existingSummary,
        status: "CASCADE_RUN_STATUS_IDLE",
        isRunning: false,
      });
    }

    if (session.activeTurnUserId) {
      const rec = session.receipts.get(session.activeTurnUserId);
      if (rec && rec.status === "pending") rec.status = status;
      session.activeTurnUserId = undefined;
    }

    const detail = errorMessage || "Antigravity Hub 未完成回合";
    for (const cmdId of [...session.pendingTurnCommands]) {
      session.pendingTurnCommands.delete(cmdId);
      this.#result(session, cmdId, status, status === "failure" ? detail : undefined);
    }

    for (const stopCmdId of [...session.pendingStopCommands]) {
      session.pendingStopCommands.delete(stopCmdId);
      const stopStatus =
        status === "cancelled" || wasCancelRequested
          ? "success"
          : status === "unconfirmed"
            ? "unconfirmed"
            : "not_cancelable";
      this.#result(session, stopCmdId, stopStatus);
    }

    const finished: RuntimeEvent = {
      type: "turn.finished",
      turnId,
      startedAt,
      durationMs: Math.max(0, Date.now() - startedAt),
      outcome:
        status === "success"
          ? "completed"
          : status === "cancelled"
            ? "cancelled"
            : status === "failure"
              ? "failed"
              : "unknown",
      persistedMessages: [],
    };
    const hadDeferredLive = session.liveProjectedMessages.size > 0;
    const flushedProjection = publishAfter && hadDeferredLive ? this.#projectSession(session) : undefined;
    const flushedMerged = flushedProjection ? this.#mergeCanonicalEntries(session.entries, flushedProjection.entries) : undefined;
    if (flushedProjection && flushedMerged) {
      session.tools = flushedProjection.tools;
      if (flushedMerged.changed) {
        session.sourceRevision++;
        session.entries = flushedMerged.entries;
        session.row = { ...session.row, messageCount: session.entries.length, modifiedAt: Date.now() };
      }
    }
    session.source.transaction(() => {
      for (const [optId] of [...session.liveOptimisticUsers]) {
        session.liveOptimisticUsers.delete(optId);
        session.source.discardLiveMessage(optId);
      }
      if (flushedMerged?.changed) {
        session.source.reconcile(session.entries, session.entries.at(-1)?.entryId ?? null);
      }
      for (const [msgId] of [...session.liveProjectedMessages]) {
        session.liveProjectedMessages.delete(msgId);
        session.source.discardLiveMessage(msgId);
      }
      for (const [msgId] of [...session.liveStreamedTexts]) {
        session.liveStreamedTexts.delete(msgId);
        session.source.discardLiveMessage(msgId);
      }
      session.source.observe(finished);
    });
    this.#emit(session, finished);

    if (publishAfter && this.isReady() && !session.closing) {
      this.#publish(session);
      this.onCatalogChange?.();
    }
    if (!this.hasBusySession()) {
      this.onBusyStateSettled?.();
    }
  }

  #buildCascadeConfig(session: ActiveHubSession): Record<string, unknown> {
    const resolved = resolveAgyHubModelSelection(
      this.#modelCatalog,
      session.selectedFamilyId,
      session.selectedThinking,
    );
    const autoPolicy =
      session.approvalMode === "auto-tools"
        ? "CASCADE_COMMANDS_AUTO_EXECUTION_AUTO"
        : "CASCADE_COMMANDS_AUTO_EXECUTION_OFF";

    const plannerConfig: Record<string, unknown> = {
      supportsLatexRendering: true,
      toolConfig: {
        runCommand: {
          autoCommandConfig: {
            autoExecutionPolicy: autoPolicy,
          },
        },
      },
    };
    if (resolved?.variant.planModel) {
      plannerConfig.planModel = resolved.variant.planModel;
    } else if (resolved?.variant.alias) {
      plannerConfig.requestedModel = { alias: resolved.variant.alias };
    }
    return { plannerConfig };
  }

  #metadata(session: ActiveHubSession): RuntimeMetadata {
    const resolved = resolveAgyHubModelSelection(
      this.#modelCatalog,
      session.selectedFamilyId,
      session.selectedThinking,
    );
    const modelInfo: RuntimeModelInfo | undefined = resolved
      ? { provider: "agy", id: resolved.family.familyId, name: resolved.variant.label }
      : session.observedModel;
    const thinking = resolved?.thinking ?? session.selectedThinking;

    return {
      runtimeId: session.publicId,
      sessionId: session.publicId,
      name: "Antigravity CLI",
      cwd: session.row.cwd,
      hostname: session.row.hostname,
      ...(session.row.name !== undefined ? { sessionName: session.row.name } : {}),
      status: session.turnActive ? "running" : "idle",
      sessionGraphSync: true,
      sessionLeafId: session.entries.at(-1)?.entryId ?? null,
      ...(modelInfo ? { model: modelInfo } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(modelInfo || thinking
        ? {
            modelSelection: {
              ...(modelInfo ? { model: modelInfo.id } : {}),
              ...(thinking ? { thinking } : {}),
            },
          }
        : {}),
      ...agyPermissionMetadata(session.approvalMode),
      ...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
      currentTurnConfigurationSupported: false,
      steerSupported: true,
    };
  }

  #slashCommands(session: ActiveHubSession): RuntimeSlashCommand[] {
    const commands: RuntimeSlashCommand[] = [];
    if (this.#modelCatalog.families.length > 0) {
      commands.push({
        name: "model",
        source: "builtin",
        description: "切换 Antigravity 模型",
        argument: {
          kind: "select",
          required: true,
          options: this.#modelCatalog.families.map(f => ({
            value: f.familyId,
            label: f.label,
          })),
        },
      });
      const currentFamily =
        (session.selectedFamilyId ? this.#modelCatalog.familyById.get(session.selectedFamilyId) : undefined) ??
        this.#modelCatalog.defaultFamily;
      if (currentFamily && currentFamily.thinking.length > 0) {
        commands.push({
          name: "thinking",
          source: "builtin",
          description: "切换模型思考强度",
          argument: {
            kind: "select",
            required: true,
            options: currentFamily.thinking,
          },
        });
      }
    }
    commands.push({
      name: "fork",
      source: "builtin",
      description: "从当前会话创建分叉副本",
      argument: {
        kind: "text",
        required: false,
        hint: "可选：分叉后的首条补充说明",
      },
    });
    commands.push({
      name: RUNTIME_CLOSE_CAPABILITY,
      source: "builtin",
      closeGeneration: session.generation,
    });
    return commands;
  }

  #emitCapabilities(session: ActiveHubSession): void {
    this.#emit(session, {
      type: "runtime.capabilities",
      capabilities: { commands: this.#slashCommands(session) },
    });
  }

  async prepareWorker(
    id: string,
    generation: string,
    requested: WorkerSelection,
    requireCurrent?: () => void,
  ): Promise<WorkerBinding> {
    const session = this.#active.get(id);
    const conn = this.#conn;
    if (!session || !conn || session.generation !== generation || session.configuring) {
      throw new Error("AGY Hub 新会话已变化或正在配置");
    }
    const check = () => {
      requireCurrent?.();
      if (
        this.#conn !== conn ||
        this.#active.get(id) !== session ||
        this.#stopping ||
        session.closing ||
        session.turnActive ||
        session.entries.length > 0
      ) {
        throw new Error("AGY Hub 新会话已变化或非空");
      }
    };
    check();
    session.configuring = true;
    const confirmed: WorkerSelection = {};
    try {
      await this.#refreshModelCatalog(conn).catch(() => {});
      check();
      const modelChoices = this.#modelCatalog.families.map(f => ({ value: f.familyId, label: f.label }));
      if (requested.model !== undefined) {
        const directVariant = this.#modelCatalog.variantByModelId.get(requested.model.trim());
        if (directVariant) {
          session.selectedFamilyId = directVariant.familyId;
          if (directVariant.thinkingSuffix && requested.thinking === undefined) {
            session.selectedThinking = directVariant.thinkingSuffix;
          }
          confirmed.model = directVariant.familyId;
        } else {
          if (modelChoices.length === 0) throw new Error("AGY Hub 未提供模型列表");
          const chosenFamilyId = resolveWorkerChoice("model", requested.model, modelChoices);
          session.selectedFamilyId = chosenFamilyId;
          confirmed.model = chosenFamilyId;
        }
        session.configRevision++;
      } else if (session.selectedFamilyId) {
        confirmed.model = session.selectedFamilyId;
      }

      const activeFamily = session.selectedFamilyId
        ? this.#modelCatalog.familyById.get(session.selectedFamilyId)
        : this.#modelCatalog.defaultFamily;
      if (activeFamily && session.selectedThinking && !activeFamily.variantsByThinking.has(session.selectedThinking)) {
        session.selectedThinking = activeFamily.defaultThinking;
      }

      if (requested.thinking !== undefined) {
        if (!activeFamily || activeFamily.thinking.length === 0) {
          throw new Error("当前 AGY Hub 模型未提供 thinking 选项");
        }
        const chosenThinking = resolveWorkerChoice("thinking", requested.thinking, activeFamily.thinking);
        session.selectedThinking = chosenThinking;
        confirmed.thinking = chosenThinking;
        session.configRevision++;
      }

      session.explicitModelConfigured = true;
      session.lastAdoptedModelStepIndex = Math.max(
        session.lastAdoptedModelStepIndex,
        this.#nextStepBaseline(session) - 1,
      );
      this.#publish(session);
      this.#emitCapabilities(session);
      assertWorkerSelection(confirmed, this.#metadata(session).modelSelection ?? {});
      session.workerFirstPending = true;
      return { requested, confirmed, generation, revision: session.configRevision };
    } catch (error) {
      check();
      const modelChoices = this.#modelCatalog.families.map(f => ({ value: f.familyId, label: f.label }));
      const activeFamily = session.selectedFamilyId
        ? this.#modelCatalog.familyById.get(session.selectedFamilyId)
        : this.#modelCatalog.defaultFamily;
      const diag = [
        `model: ${choicesText(modelChoices)}`,
        `thinking: ${choicesText(activeFamily?.thinking ?? [])}`,
      ];
      const reason = error instanceof Error ? error.message.slice(0, 300) : "AGY Hub 配置未确认";
      return {
        requested,
        confirmed,
        generation,
        revision: session.configRevision,
        blocked: `${reason}；首句未发送。${diag.join("；")}`,
      };
    } finally {
      session.configuring = false;
    }
  }

  workerConfigurationStamp(id: string): { generation: string; revision: number } | undefined {
    const session = this.#active.get(id);
    return session && !session.workerFirstPending && !session.closing
      ? { generation: session.generation, revision: session.configRevision }
      : undefined;
  }

  async sendWorkerPrompt(id: string, commandId: string, text: string, binding?: WorkerBinding): Promise<boolean> {
    const session = this.#active.get(id);
    const conn = this.#conn;
    if (
      !session ||
      !conn ||
      this.#stopping ||
      session.closing ||
      session.configuring ||
      session.turnActive ||
      session.pendingSteers.length > 0 ||
      session.receipts.has(commandId)
    ) {
      return false;
    }
    if (binding) {
      if (binding.blocked) return false;
      if (
        session.workerFirstPending &&
        (session.receipts.size > 0 || session.entries.length > 0 || binding.generation !== session.generation)
      ) {
        return false;
      }
      try {
        assertWorkerSelection(binding.confirmed, this.#metadata(session).modelSelection ?? {});
      } catch {
        return false;
      }
    }
    delete session.workerFirstPending;
    this.#submitPrompt(session, conn, commandId, { type: "user_message", messageId: commandId, text });
    return session.receipts.has(commandId);
  }

  dispatchCommand(runtimeId: string, commandId: string, command: RuntimeCommand): CommandDispatch {
    const session = this.#active.get(runtimeId);
    const conn = this.#conn;
    if (!session || !conn || this.#stopping) return "offline";
    if (session.closing && command.type !== "session.sync") {
      this.#result(session, commandId, "failure", "session_closing");
      return "handled";
    }

    switch (command.type) {
      case "slash.execute":
        if (command.name === "model") {
          this.#setModelSelection(session, commandId, command.args, undefined);
          return "handled";
        }
        if (command.name === "thinking") {
          this.#setModelSelection(session, commandId, undefined, command.args);
          return "handled";
        }
        if (command.name === "fork") {
          void this.#forkSession(session, conn, commandId, command.args);
          return "handled";
        }
        if (command.name === "quit") {
          void this.#exitSessionView(session, conn, commandId);
          return "handled";
        }
        return "unsupported";

      case "permissions.update":
        if (command.settingId !== AGY_APPROVAL_SETTING || !isAgyApprovalMode(command.value)) {
          this.#result(session, commandId, "failure", "configuration_unavailable");
          return "handled";
        }
        if (session.approvalMode !== command.value) {
          session.approvalMode = command.value;
          this.#publish(session);
        }
        this.#result(session, commandId, "success");
        return "handled";

      case "session.close": {
        const matchesClose =
          command.confirmed === true &&
          command.sessionId === runtimeId &&
          (command.closeGeneration === undefined || command.closeGeneration === session.generation);
        if (!matchesClose && !matchesViewExit(command, runtimeId, session.generation)) {
          return "unsupported";
        }
        void this.#exitSessionView(session, conn, commandId);
        return "handled";
      }

      case "interaction.respond":
        void this.#respondInteraction(session, conn, commandId, command);
        return "handled";

      case "user_message.cancel":
        void this.#cancelQueuedMessage(session, conn, commandId, command.messageId);
        return "handled";

      case "session.sync":
        if (command.sessionId !== runtimeId) {
          this.#result(session, commandId, "failure", "session_mismatch");
          return "handled";
        }
        session.source.flushPending();
        this.#emit(
          session,
          session.preparer.select({
            entries: session.entries,
            sessionId: runtimeId,
            leafId: session.entries.at(-1)?.entryId ?? null,
            request: command,
            source: session.source.published(),
            revision: session.sourceRevision,
          }),
        );
        this.#emitCapabilities(session);
        this.#emit(session, {
          type: "delivery.snapshot",
          items: [...session.deliveries.values()].map(({ queueId, text, delivery, state, error }) => ({
            queueId,
            text,
            delivery,
            state,
            ...(error ? { error } : {}),
          })),
          complete: session.deliveries.size < 96,
        });
        this.syncNotifications(runtimeId);
        this.#emit(session, { type: "execution.tasks", tasks: session.tasks.snapshot() });
        session.tasks.scheduleRefresh(0);
        this.#result(session, commandId, "success");
        return "handled";

      case "user_message":
        this.#submitPrompt(session, conn, commandId, command);
        return "handled";

      case "stop":
        if (!session.turnActive && session.pendingSteers.length === 0) {
          this.#result(session, commandId, "not_cancelable");
          return "handled";
        }
        if (session.pendingStopCommands.size >= 64) {
          this.#result(session, commandId, "not_cancelable");
          return "handled";
        }
        session.pendingStopCommands.add(commandId);
        this.#result(session, commandId, "pending");
        void this.#cancelActiveTurn(session, conn, true);
        return "handled";

      default:
        return "unsupported";
    }
  }

  #setModelSelection(
    session: ActiveHubSession,
    commandId: string,
    requestedModel: string | undefined,
    requestedThinking: string | undefined,
  ): void {
    if (session.turnActive || session.configuring || session.pendingSteers.length > 0) {
      this.#result(session, commandId, "failure", "configuration_unavailable");
      return;
    }
    const targetModel = requestedModel !== undefined ? requestedModel.trim() : session.selectedFamilyId;
    const targetThinking =
      requestedThinking !== undefined
        ? requestedThinking.trim()
        : requestedModel !== undefined
          ? undefined
          : session.selectedThinking;
    const resolved = resolveAgyHubModelSelection(
      this.#modelCatalog,
      targetModel,
      requestedThinking !== undefined ? targetThinking : session.selectedThinking,
    ) ?? (requestedModel !== undefined ? resolveAgyHubModelSelection(this.#modelCatalog, targetModel) : undefined);

    if (!resolved) {
      this.#result(session, commandId, "failure", "configuration_unavailable");
      return;
    }
    if (requestedThinking !== undefined && resolved.thinking !== requestedThinking.trim().toLowerCase()) {
      this.#result(session, commandId, "failure", "configuration_unavailable");
      return;
    }

    session.selectedFamilyId = resolved.family.familyId;
    session.selectedThinking = resolved.thinking;
    session.explicitModelConfigured = true;
    session.lastAdoptedModelStepIndex = Math.max(
      session.lastAdoptedModelStepIndex,
      this.#nextStepBaseline(session) - 1,
    );
    session.configRevision++;
    this.#publish(session);
    this.#emitCapabilities(session);
    this.#result(session, commandId, "success");
  }

  async #forkSession(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    commandId: string,
    noteText: string,
  ): Promise<void> {
    try {
      const workspaceUri = AgyHubWorkspaceTracker.toWorkspaceUri(session.row.cwd);
      const trimmed = noteText.trim();
      const res = await conn.client.call<Record<string, unknown>>(
        "ForkConversation",
        {
          sourceCascadeId: session.nativeId,
          targetForkWorkspace: workspaceUri,
          sourceWorkspaceUris: [workspaceUri],
          ...(trimmed ? { items: [{ text: trimmed }] } : {}),
        },
        { timeoutMs: 20_000 },
      );
      if (!validNativeId(res.newCascadeId)) {
        this.#result(session, commandId, "failure", "fork_failed");
        return;
      }
      await this.#refreshCatalogFromRpc(conn).catch(() => {});
      this.onCatalogChange?.();
      this.#result(session, commandId, "success");
    } catch {
      this.#result(session, commandId, "failure", "fork_failed");
    }
  }

  async #exitSessionView(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    commandId: string,
  ): Promise<void> {
    if (session.configuring) {
      this.#result(session, commandId, "failure", "configuration_pending");
      return;
    }
    session.closing = true;
    try {
      this.#headWindows.delete(session.nativeId);
      this.#headWindowsSeen.delete(session.nativeId);
      if (session.turnActive) {
        this.#detachedWhileRunning.add(session.nativeId);
        await conn.client
          .call(
            "CancelCascadeInvocation",
            { cascadeId: session.nativeId, killBackgroundTasks: true },
            { timeoutMs: 8_000 },
          )
          .catch(() => {});
      }
      await conn.closeTerminalWindows?.(session.nativeId).catch(() => false);
      if (this.#conn !== conn || this.#stopping || this.#active.get(session.publicId) !== session) {
        return;
      }
      this.#result(session, commandId, "success");
      this.#detachSessionView(session, "session_closed");
    } finally {
      session.closing = false;
    }
  }

  #detachSessionView(session: ActiveHubSession, reason: string): void {
    if (this.#active.get(session.publicId) !== session) {
      return;
    }
    this.#teardownSessionTimersAndStream(session);
    session.tasks.dispose();
    this.#clearPendingInteractions(session, "owner_closed", false);
    if (session.turnActive) {
      this.#finishTurn(session, "cancelled", reason, false);
    }
    this.#declinePendingDeliveries(session);
    session.source.flushPending();
    this.#active.delete(session.publicId);
    this.#headWindows.delete(session.nativeId);
    this.#headWindowsSeen.delete(session.nativeId);
    if (this.#nativeToPublic.get(session.nativeId) === session.publicId) {
      this.#nativeToPublic.delete(session.nativeId);
    }
    this.onOffline?.(this.#metadata(session), reason);
    this.onCatalogChange?.();
  }

  #teardownSessionTimersAndStream(session: ActiveHubSession): void {
    const prevSub = session.streamSub;
    session.streamSub = undefined;
    prevSub?.close();
    if (session.streamReconnectTimer) {
      clearTimeout(session.streamReconnectTimer);
      session.streamReconnectTimer = undefined;
    }
    if (session.steerTimer) {
      clearTimeout(session.steerTimer);
      session.steerTimer = undefined;
    }
    this.#clearTurnBaseline(session);
  }

  async #respondInteraction(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    commandId: string,
    command: Extract<RuntimeCommand, { type: "interaction.respond" }>,
  ): Promise<void> {
    const pending = session.pendingInteractions.get(command.requestId);
    if (!pending || command.extensionId !== AGY_HUB_EXTENSION_ID) {
      this.#result(session, commandId, "failure", "interaction_changed");
      return;
    }
    if (pending.request.expiresAt <= Date.now()) {
      this.#cancelSingleInteraction(session, conn, command.requestId, "timeout", true);
      this.#result(session, commandId, "failure", "interaction_expired");
      return;
    }
    if (command.response.kind === "cancel") {
      this.#cancelSingleInteraction(session, conn, command.requestId, "cancelled", true);
      this.#result(session, commandId, "success");
      return;
    }
    const decoded = pending.decode(command.response);
    if (!decoded) {
      this.#result(session, commandId, "failure", "interaction_invalid");
      return;
    }

    session.pendingInteractions.delete(command.requestId);
    session.interactionByStep.delete(pending.stepIndex);
    clearTimeout(pending.timer);

    try {
      await conn.client.call(
        "HandleCascadeUserInteraction",
        {
          cascadeId: session.nativeId,
          interaction: decoded.payload,
        },
        { timeoutMs: 12_000 },
      );
      if (decoded.switchApprovalMode && session.approvalMode !== decoded.switchApprovalMode) {
        session.approvalMode = decoded.switchApprovalMode;
        this.#publish(session);
      }
      this.#emit(session, { type: "interaction.resolved", requestId: command.requestId, source: "remote" });
      this.#result(session, commandId, "success");
    } catch {
      const stillConnected = this.isReady() && this.#conn === conn && !session.closing;
      this.#emit(session, {
        type: "interaction.cancelled",
        requestId: command.requestId,
        reason: stillConnected ? "cancelled" : "disconnected",
      });
      this.#result(session, commandId, "unconfirmed", "interaction_unconfirmed");
      if (stillConnected) {
        void this.#rehydrateSessionState(session, conn);
      }
    }
  }

  async #cancelQueuedMessage(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    commandId: string,
    messageId: string,
  ): Promise<void> {
    const steerIdx = session.pendingSteers.findIndex(item => item.userId === messageId);
    if (steerIdx >= 0) {
      const removed = session.pendingSteers.splice(steerIdx, 1)[0]!;
      if (session.pendingSteers.length === 0) {
        if (session.steerTimer) {
          clearTimeout(session.steerTimer);
          session.steerTimer = undefined;
        }
        session.steerEscalated = false;
        session.steerEpoch++;
      }
      const rec = session.receipts.get(removed.userId);
      if (rec) rec.status = "cancelled";
      this.#recordDelivery(session, removed.userId, removed.command.text, "steer", "cancelled");
      this.#result(session, commandId, "cancelled");
      return;
    }

    const localFollow = session.localQueuedFollowUps.get(messageId);
    if (localFollow && !localFollow.sentToServer && !localFollow.sendPromise) {
      localFollow.cancelled = true;
      this.#markCancelledQueuedMessage(session, messageId);
      session.localQueuedFollowUps.delete(messageId);
      const rec = session.receipts.get(messageId);
      if (rec) rec.status = "cancelled";
      this.#recordDelivery(session, messageId, localFollow.text, "followUp", "cancelled");
      this.#result(session, commandId, "cancelled");
      return;
    }

    if (localFollow) {
      localFollow.cancelled = true;
      session.streamFrameSeq++;
      if (localFollow.sendPromise) {
        await localFollow.sendPromise.catch(() => {});
      }
      if (!localFollow.sentToServer) {
        this.#markCancelledQueuedMessage(session, messageId);
        session.localQueuedFollowUps.delete(messageId);
        const rec = session.receipts.get(messageId);
        if (rec) rec.status = "cancelled";
        this.#recordDelivery(session, messageId, localFollow.text, "followUp", "cancelled");
        this.#result(session, commandId, "cancelled");
        return;
      }
    }

    let inFlightDelete = session.cancellingQueuedSteps.get(messageId);
    let stepIndex = session.serverQueuedSteps.get(messageId);
    if (!inFlightDelete && stepIndex === undefined && localFollow) {
      const waitDeadline = Date.now() + 1_200;
      while (!inFlightDelete && stepIndex === undefined && Date.now() < waitDeadline) {
        if (
          session.deliveries.get(messageId)?.state === "delivered" ||
          session.cancelledQueuedMessageIds.has(messageId)
        ) {
          break;
        }
        await delay(30, undefined, { ref: false });
        inFlightDelete = session.cancellingQueuedSteps.get(messageId);
        stepIndex = session.serverQueuedSteps.get(messageId);
      }
    }

    if (session.cancelledQueuedMessageIds.has(messageId)) {
      this.#result(session, commandId, "cancelled");
      return;
    }

    if (inFlightDelete || stepIndex !== undefined) {
      const op =
        inFlightDelete ??
        this.#deleteServerQueuedStep(session, conn, messageId, stepIndex!, localFollow?.text ?? messageId);
      const deleted = await op;
      this.#result(session, commandId, deleted ? "cancelled" : "unconfirmed");
      return;
    }
    if (localFollow) {
      localFollow.cancelled = false;
    }

    if (session.deliveries.get(messageId)?.state === "delivered") {
      session.localQueuedFollowUps.delete(messageId);
      this.#emit(session, { type: "command.result", commandId, status: "already_delivered", ok: false });
      return;
    }

    while (session.localQueuedFollowUps.size > 64) {
      const oldestKey = session.localQueuedFollowUps.keys().next().value;
      if (oldestKey === undefined) break;
      session.localQueuedFollowUps.delete(oldestKey);
    }
    this.#result(session, commandId, localFollow ? "unconfirmed" : "not_cancelable");
  }

  #submitPrompt(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    commandId: string,
    command: PromptCommand,
  ): void {
    if (!command.text.trim() || command.attachments?.some(p => !validCwd(p))) {
      this.#result(session, commandId, "failure", "Invalid Antigravity message");
      return;
    }

    const userId = command.messageId ?? randomUUID();
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([command.text, command.attachments ?? [], command.delivery ?? null]))
      .digest("base64url");

    const previous = session.receipts.get(userId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        this.#result(session, commandId, "message_id_conflict");
        return;
      }
      const delivery = session.deliveries.get(userId);
      if (
        delivery?.state === "accepted" ||
        session.pendingSteers.some(s => s.userId === userId) ||
        session.localQueuedFollowUps.has(userId)
      ) {
        if (delivery) this.#emit(session, delivery);
        this.#result(session, commandId, "success");
        return;
      }
      if (previous.status === "pending" && session.activeTurnUserId === userId && session.pendingTurnCommands.size < 64) {
        session.pendingTurnCommands.add(commandId);
      }
      this.#result(session, commandId, previous.status === "success" ? "already_delivered" : previous.status);
      return;
    }

    const busy = session.turnActive || session.pendingSteers.length > 0 || session.inFlightSendCount > 0;
    if (session.configuring || (!command.delivery && busy)) {
      this.#result(session, commandId, "failure", "runtime_busy");
      return;
    }
    if (session.receipts.size >= 2_048 || session.entries.length >= 20_000 || session.pendingSteers.length >= 16) {
      this.#result(session, commandId, "failure", "Antigravity session projection limit reached");
      return;
    }

    const promptText = withUserAttachments(command.text, command.attachments);
    session.receipts.set(userId, { fingerprint, status: "pending" });

    if (busy && command.delivery === "followUp") {
      const followEntry: {
        commandId?: string | undefined;
        text: string;
        sentToServer: boolean;
        cancelled: boolean;
        sendPromise?: Promise<void> | undefined;
      } = {
        commandId,
        text: command.text,
        sentToServer: false,
        cancelled: false,
      };
      session.localQueuedFollowUps.set(userId, followEntry);
      this.#recordDelivery(session, userId, command.text, "followUp", "accepted");
      this.#result(session, commandId, "success");
      followEntry.sendPromise = this.#sendFollowUpToHub(session, conn, userId, command, promptText, followEntry);
      return;
    }

    if (busy && command.delivery === "steer") {
      session.pendingSteers.push({ userId, commandId, command, promptText });
      this.#recordDelivery(session, userId, command.text, "steer", "accepted");
      this.#result(session, commandId, "success");
      void this.#initiateSteerConvergence(session, conn);
      return;
    }

    void this.#dispatchImmediateTurn(session, conn, userId, commandId, command, promptText);
  }

  async #sendFollowUpToHub(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    userId: string,
    command: PromptCommand,
    promptText: string,
    followEntry: {
      sentToServer: boolean;
      cancelled: boolean;
    },
  ): Promise<void> {
    try {
      if (followEntry.cancelled) return;
      if (this.fence && !(await this.fence(session.nativeId, userId))) {
        throw new Error("Antigravity message identity already submitted");
      }
      if (followEntry.cancelled) return;
      session.streamFrameSeq++;
      session.optimisticSends.push({
        messageId: userId,
        ...(command.messageId ? { clientMessageId: command.messageId } : {}),
        normalizedText: normalizeUserMatchText(promptText),
        minStepIndex: this.#nextStepBaseline(session),
        createdAt: Date.now(),
      });
      while (session.optimisticSends.length > 64) {
        session.optimisticSends.shift();
      }
      followEntry.sentToServer = true;
      await conn.client.call(
        "SendUserCascadeMessage",
        {
          cascadeId: session.nativeId,
          clientMessageId: userId,
          items: [{ text: promptText }],
          deliveryStrategy: "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE",
          cascadeConfig: this.#buildCascadeConfig(session),
        },
        { timeoutMs: 20_000 },
      );
    } catch (error) {
      followEntry.sentToServer = false;
      this.#removeOptimisticSend(session, userId);
      if (followEntry.cancelled) return;
      session.localQueuedFollowUps.delete(userId);
      const rec = session.receipts.get(userId);
      if (rec) rec.status = "failure";
      this.#recordDelivery(
        session,
        userId,
        command.text,
        "followUp",
        "rejected",
        error instanceof Error ? error.message.slice(0, 256) : "排队消息发送失败",
      );
    }
  }

  #scheduleSteerConvergenceTimer(session: ActiveHubSession, conn: AgyHubServiceConnection): void {
    if (session.steerTimer || session.pendingSteers.length === 0) return;
    session.steerTimer = setTimeout(() => {
      session.steerTimer = undefined;
      if (this.#conn === conn && this.#active.get(session.publicId) === session && !session.closing) {
        void this.#onSteerConvergenceTimeout(session, conn);
      }
    }, STEER_CONVERGE_TIMEOUT_MS);
    session.steerTimer.unref?.();
  }

  async #initiateSteerConvergence(session: ActiveHubSession, conn: AgyHubServiceConnection): Promise<void> {
    this.#clearPendingInteractions(session, "cancelled", true);
    try {
      await conn.client.call(
        "CancelCascadeInvocation",
        { cascadeId: session.nativeId, killBackgroundTasks: false },
        { timeoutMs: 8_000 },
      );
    } catch {
      // Convergence timer below will re-hydrate and verify idle state before dispatching.
    }
    if (this.#conn !== conn || this.#active.get(session.publicId) !== session || session.closing) return;
    if (session.pendingSteers.length === 0) return;
    if (this.#isSessionCascadeIdle(session)) {
      await this.#flushNextSteer(session, conn);
      return;
    }
    this.#scheduleSteerConvergenceTimer(session, conn);
  }

  async #onSteerConvergenceTimeout(session: ActiveHubSession, conn: AgyHubServiceConnection): Promise<void> {
    if (session.pendingSteers.length === 0 || session.dispatchingSteer) return;
    const epoch = session.steerEpoch;
    await this.#rehydrateSessionState(session, conn);
    if (
      this.#conn !== conn ||
      this.#active.get(session.publicId) !== session ||
      session.closing ||
      session.steerEpoch !== epoch
    ) {
      return;
    }
    if (session.pendingSteers.length === 0 || session.dispatchingSteer) return;

    if (this.#isSessionCascadeIdle(session)) {
      await this.#flushNextSteer(session, conn);
      return;
    }

    const shouldAbortEscalation = () =>
      this.#conn !== conn ||
      this.#active.get(session.publicId) !== session ||
      session.closing ||
      session.steerEpoch !== epoch ||
      session.pendingSteers.length === 0 ||
      session.dispatchingSteer ||
      !session.steerEscalated;

    if (!session.steerEscalated) {
      session.steerEscalated = true;
      await conn.client
        .call("CancelCascadeInvocation", { cascadeId: session.nativeId, killBackgroundTasks: true }, { timeoutMs: 8_000 })
        .catch(() => {});
      if (shouldAbortEscalation()) return;
      if (this.#isSessionCascadeIdle(session)) {
        await this.#flushNextSteer(session, conn);
        return;
      }
      if (session.tasks.hasActiveTasks()) {
        await conn.client
          .call("ForceStopCascadeTree", { conversationId: session.nativeId }, { timeoutMs: 6_000 })
          .catch(() => {});
        if (shouldAbortEscalation()) return;
        if (this.#isSessionCascadeIdle(session)) {
          await this.#flushNextSteer(session, conn);
          return;
        }
      }
      this.#scheduleSteerConvergenceTimer(session, conn);
      return;
    }

    session.steerEscalated = false;
    for (const item of session.pendingSteers.splice(0)) {
      const rec = session.receipts.get(item.userId);
      if (rec) rec.status = "failure";
      this.#recordDelivery(
        session,
        item.userId,
        item.command.text,
        "steer",
        "rejected",
        "当前轮次未能及时停止，插话未发送",
      );
    }
  }

  async #flushNextSteer(session: ActiveHubSession, conn: AgyHubServiceConnection): Promise<void> {
    if (session.dispatchingSteer || session.pendingSteers.length === 0) return;
    if (!this.#isSessionCascadeIdle(session)) {
      this.#scheduleSteerConvergenceTimer(session, conn);
      return;
    }
    if (session.steerTimer) {
      clearTimeout(session.steerTimer);
      session.steerTimer = undefined;
    }
    session.steerEscalated = false;
    session.steerEpoch++;
    const next = session.pendingSteers.shift()!;
    session.dispatchingSteer = true;
    try {
      await this.#dispatchImmediateTurn(session, conn, next.userId, undefined, next.command, next.promptText, "steer");
    } finally {
      session.dispatchingSteer = false;
      if (session.pendingSteers.length > 0 && this.#conn === conn && !session.closing) {
        void this.#initiateSteerConvergence(session, conn);
      }
    }
  }

  async #dispatchImmediateTurn(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    userId: string,
    commandId: string | undefined,
    command: PromptCommand,
    promptText: string,
    confirmDeliveryOnSend?: DeliveryMode | undefined,
  ): Promise<void> {
    const now = Date.now();
    session.streamFrameSeq++;
    const minStepIndex = this.#nextStepBaseline(session);
    session.inFlightSendCount++;
    let releasedInFlight = false;
    const releaseInFlight = () => {
      if (!releasedInFlight) {
        releasedInFlight = true;
        session.inFlightSendCount = Math.max(0, session.inFlightSendCount - 1);
      }
    };

    session.activeTurnUserId = userId;
    if (commandId !== undefined) {
      session.pendingTurnCommands.add(commandId);
      this.#result(session, commandId, "pending");
    }

    session.optimisticSends.push({
      messageId: userId,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
      normalizedText: normalizeUserMatchText(promptText),
      minStepIndex,
      createdAt: now,
    });
    while (session.optimisticSends.length > 64) {
      session.optimisticSends.shift();
    }

    const userBubble: ChatMessage = {
      messageId: userId,
      ...(command.messageId ? { clientMessageId: command.messageId } : {}),
      role: "user",
      content: [{ type: "text", text: promptText }],
      timestamp: now,
    };
    session.liveOptimisticUsers.set(userId, userBubble);
    session.source.upsertMessage({ message: userBubble, finished: false, contentComplete: false });

    this.#armTurnBaseline(session, conn, minStepIndex);
    this.#ensureTurnStarted(session);
    const ownedTurnId = session.turnId;
    this.#publish(session);

    const isSessionStale = () =>
      this.#conn !== conn ||
      this.#active.get(session.publicId) !== session ||
      this.#stopping ||
      session.closing;

    const abortStaleSend = () => {
      releaseInFlight();
      this.#clearTurnBaseline(session);
      this.#removeOptimisticSend(session, userId);
      if (session.liveOptimisticUsers.delete(userId)) {
        session.source.discardLiveMessage(userId);
      }
      const rec = session.receipts.get(userId);
      if (rec && rec.status === "pending") {
        rec.status = confirmDeliveryOnSend ? "failure" : "unconfirmed";
      }
      if (confirmDeliveryOnSend && session.deliveries.get(userId)?.state === "accepted") {
        this.#recordDelivery(
          session,
          userId,
          command.text,
          confirmDeliveryOnSend,
          "rejected",
          "Antigravity 会话已关闭或连接已变化",
        );
      }
    };

    try {
      if (this.fence && !(await this.fence(session.nativeId, userId))) {
        throw new Error("Antigravity message identity already submitted");
      }
      if (isSessionStale()) {
        abortStaleSend();
        return;
      }
      await conn.workspaces.ensureTracked(session.row.cwd, this.#pinnedWorkspaces());
      if (isSessionStale()) {
        abortStaleSend();
        return;
      }
      await conn.client.call(
        "SendUserCascadeMessage",
        {
          cascadeId: session.nativeId,
          clientMessageId: userId,
          items: [{ text: promptText }],
          cascadeConfig: this.#buildCascadeConfig(session),
        },
        { timeoutMs: 30_000 },
      );
      releaseInFlight();
      if (confirmDeliveryOnSend) {
        this.#recordDelivery(session, userId, command.text, confirmDeliveryOnSend, "delivered");
      }
    } catch (error) {
      releaseInFlight();
      this.#clearTurnBaseline(session);
      this.#removeOptimisticSend(session, userId);
      const errMsg = error instanceof Error ? error.message.slice(0, 256) : "Antigravity Hub 发送失败";
      const rec = session.receipts.get(userId);
      if (rec) rec.status = "failure";
      if (confirmDeliveryOnSend) {
        this.#recordDelivery(session, userId, command.text, confirmDeliveryOnSend, "rejected", errMsg);
      }
      if (!isSessionStale() && session.turnActive && session.turnId === ownedTurnId) {
        this.#finishTurn(session, "failure", errMsg, true);
      } else if (commandId !== undefined && session.pendingTurnCommands.delete(commandId)) {
        this.#result(session, commandId, "failure", errMsg);
      }
    } finally {
      releaseInFlight();
    }
  }

  async #cancelActiveTurn(
    session: ActiveHubSession,
    conn: AgyHubServiceConnection,
    killBackgroundTasks: boolean,
  ): Promise<void> {
    session.turnCancelRequested = true;
    this.#clearTurnBaseline(session);
    this.#clearPendingInteractions(session, "cancelled", true);
    this.#declinePendingDeliveries(session);
    try {
      await conn.client.call(
        "CancelCascadeInvocation",
        { cascadeId: session.nativeId, killBackgroundTasks },
        { timeoutMs: 10_000 },
      );
      if (this.#conn !== conn || this.#active.get(session.publicId) !== session || session.closing) {
        return;
      }
      if (session.tasks.hasActiveTasks()) {
        await conn.client
          .call("ForceStopCascadeTree", { conversationId: session.nativeId }, { timeoutMs: 6_000 })
          .catch(() => {});
      }
      await delay(250, undefined, { ref: false });
      if (
        this.#conn === conn &&
        this.#active.get(session.publicId) === session &&
        session.turnActive &&
        session.cascadeStatus === "CASCADE_RUN_STATUS_IDLE" &&
        session.inFlightSendCount === 0
      ) {
        this.#finishTurn(session, "cancelled", undefined, true);
      }
    } catch {
      for (const stopId of [...session.pendingStopCommands]) {
        session.pendingStopCommands.delete(stopId);
        this.#result(session, stopId, "unconfirmed");
      }
    }
  }

  #recordDelivery(
    session: ActiveHubSession,
    queueId: string,
    text: string,
    delivery: DeliveryMode,
    state: QueueEvent["state"],
    error?: string,
  ): void {
    const event: QueueEvent = {
      type: "message.queued",
      queueId,
      text: text.slice(0, 4096) || " ",
      delivery,
      state,
      ...(error ? { error } : {}),
    };
    session.deliveries.set(queueId, event);
    if (session.deliveries.size > 96) {
      const oldestSettled = [...session.deliveries].find(
        ([, val]) => val.state !== "accepted" && val.state !== "unconfirmed",
      );
      if (oldestSettled) session.deliveries.delete(oldestSettled[0]);
      else session.deliveries.delete(session.deliveries.keys().next().value!);
    }
    this.#emit(session, event);
  }

  #declinePendingDeliveries(session: ActiveHubSession): void {
    if (session.steerTimer) {
      clearTimeout(session.steerTimer);
      session.steerTimer = undefined;
    }
    session.steerEscalated = false;
    session.steerEpoch++;
    for (const item of session.pendingSteers.splice(0)) {
      const rec = session.receipts.get(item.userId);
      if (rec) rec.status = "failure";
      this.#recordDelivery(session, item.userId, item.command.text, "steer", "rejected", "Antigravity queued message was not sent");
    }
    for (const [userId, info] of [...session.localQueuedFollowUps]) {
      session.localQueuedFollowUps.delete(userId);
      session.serverQueuedSteps.delete(userId);
      const rec = session.receipts.get(userId);
      if (rec) rec.status = "failure";
      if (!info.cancelled) {
        this.#recordDelivery(session, userId, info.text, "followUp", "rejected", "Antigravity queued message was not sent");
      }
    }
  }

  async #readToolContent(owner: string, input: ToolContentReadRequest, signal?: AbortSignal): Promise<ToolContentPage> {
    const store = this.#toolStore;
    if (!store) throw new ToolContentReadError("content_unavailable");
    const request = ToolContentReadRequestSchema.parse(input);
    const session = this.#active.get(request.runtimeId);
    if (!owner.trim() || !session || session.closing) {
      throw new ToolContentReadError("content_unavailable");
    }
    const expectedAgent: AgentKey = {
      hostId: this.#toolHostId,
      agentKind: AGY_KIND,
      sessionId: session.publicId,
    };
    if (agentKeyId(request.locator.tool.agent) !== agentKeyId(expectedAgent)) {
      throw new ToolContentReadError("scope_mismatch");
    }
    if (signal?.aborted) throw new ToolContentReadError("cancelled");

    const record = session.tools.get(request.locator.tool.toolCallId);
    if (!record) throw new ToolContentReadError("content_unavailable");
    const locatorKey = toolContentLocatorId(request.locator);
    const isOutputPart = request.locator.part === "output" || request.locator.part === "result";
    const canTryDiskOutput =
      isOutputPart &&
      record.phase === "finished" &&
      Boolean(session.brainDir) &&
      (record.preferDiskOutput === true || record.outputText === undefined);
    const diskCacheSig = canTryDiskOutput
      ? `disk:${session.nativeId}:${record.stepIndex}:${record.fullOutputUri ?? ""}`
      : undefined;

    const inlinePart = !canTryDiskOutput ? agyHubToolPartContent(record, request.locator) : undefined;
    if (!canTryDiskOutput && !inlinePart) {
      throw new ToolContentReadError("content_unavailable");
    }

    const runExclusive = async (): Promise<ToolContentPage> => {
      if (signal?.aborted) throw new ToolContentReadError("cancelled");
      if (this.#stopping || session.closing || this.#active.get(request.runtimeId) !== session) {
        throw new ToolContentReadError("content_unavailable");
      }

      const currentSig = this.#hydratedToolKeys.get(locatorKey);
      if (diskCacheSig && currentSig === diskCacheSig) {
        try {
          return await store.read(owner, request, signal);
        } catch (error) {
          if (
            request.read !== null ||
            !(error instanceof ToolContentReadError) ||
            !["content_expired", "content_unavailable"].includes(error.reason)
          ) {
            throw error;
          }
          this.#hydratedToolKeys.delete(locatorKey);
        }
      }

      let resolvedPart = inlinePart;
      let targetSig: string;
      if (canTryDiskOutput) {
        const diskBody = session.brainDir
          ? await readAgySessionStepDiskOutput(
              session.brainDir,
              session.nativeId,
              record.stepIndex,
              record.fullOutputUri,
              signal,
            )
          : undefined;
        if (diskBody !== undefined) {
          resolvedPart = { format: "text", body: diskBody };
          targetSig = diskCacheSig!;
        } else {
          resolvedPart = agyHubToolPartContent(record, request.locator);
          if (!resolvedPart) throw new ToolContentReadError("content_unavailable");
          targetSig = createHash("sha256").update(clampToolPartBodyToLimit(resolvedPart.body)).digest("hex");
        }
      } else {
        targetSig = createHash("sha256").update(clampToolPartBodyToLimit(resolvedPart!.body)).digest("hex");
      }

      if (request.read !== null && currentSig !== targetSig) {
        throw new ToolContentReadError("content_version_invalid");
      }
      if (currentSig === targetSig) {
        try {
          return await store.read(owner, request, signal);
        } catch (error) {
          if (
            request.read !== null ||
            !(error instanceof ToolContentReadError) ||
            !["content_expired", "content_unavailable"].includes(error.reason)
          ) {
            throw error;
          }
          this.#hydratedToolKeys.delete(locatorKey);
        }
      }

      const boundedBody = clampToolPartBodyToLimit(resolvedPart!.body);
      const begun = await store.begin(request.locator, resolvedPart!.format);
      for (let offset = 0; offset < boundedBody.length; ) {
        let end = Math.min(boundedBody.length, offset + 64 * 1024);
        const prevCode = boundedBody.charCodeAt(end - 1);
        if (end < boundedBody.length && prevCode >= 0xd800 && prevCode <= 0xdbff) end--;
        await store.append(request.locator, begun.contentEpoch, boundedBody.slice(offset, end));
        offset = end;
      }
      await store.finish(request.locator, begun.contentEpoch);
      this.#hydratedToolKeys.set(locatorKey, targetSig);
      while (this.#hydratedToolKeys.size > 512) {
        this.#hydratedToolKeys.delete(this.#hydratedToolKeys.keys().next().value!);
      }

      if (signal?.aborted) throw new ToolContentReadError("cancelled");
      return await store.read(owner, request, signal);
    };

    const prior = this.#toolLocatorQueues.get(locatorKey);
    const chained = (prior ? prior.catch(() => {}) : Promise.resolve()).then(runExclusive);
    const tracked = chained.finally(() => {
      if (this.#toolLocatorQueues.get(locatorKey) === tracked) {
        this.#toolLocatorQueues.delete(locatorKey);
      }
    });
    this.#toolLocatorQueues.set(locatorKey, tracked);
    return await tracked;
  }

  async #checkDirectory(cwd: string): Promise<void> {
    if (!validCwd(cwd) || !(await stat(cwd).then(s => s.isDirectory(), () => false))) {
      throw new ActivationError("cwd_missing", "工作目录不可用");
    }
  }

  #emit(session: ActiveHubSession, event: RuntimeEvent): void {
    this.#sink(event, session.publicId);
  }

  /**
   * Preserves unchanged canonical entry object references across updates (ADR-0035 §2)
   * so `RecoverableSessionSource.reconcile` skips O(N) fingerprinting on unchanged prefixes.
   */
  #mergeCanonicalEntries(
    prev: readonly RemoteSessionEntry[],
    next: readonly RemoteSessionEntry[],
  ): { entries: RemoteSessionEntry[]; changed: boolean } {
    let changed = prev.length !== next.length;
    const merged: RemoteSessionEntry[] = new Array(next.length);
    for (let i = 0; i < next.length; i++) {
      const incoming = next[i]!;
      const existing = prev[i];
      if (
        existing !== undefined &&
        existing.entryId === incoming.entryId &&
        existing.parentId === incoming.parentId &&
        existing.type === incoming.type &&
        existing.timestamp === incoming.timestamp &&
        JSON.stringify(existing.data) === JSON.stringify(incoming.data)
      ) {
        merged[i] = existing;
      } else {
        merged[i] = incoming;
        changed = true;
      }
    }
    return { entries: merged, changed };
  }

  #publish(session: ActiveHubSession): void {
    this.onMetadataChange?.(this.#metadata(session));
  }

  #result(
    session: ActiveHubSession,
    commandId: string,
    status: ReceiptStatus | "not_cancelable" | "message_id_conflict" | "already_delivered",
    error?: string,
  ): void {
    this.#emit(session, {
      type: "command.result",
      commandId,
      status,
      ok: ["pending", "success", "cancelled", "already_delivered"].includes(status),
      ...(error ? { error } : {}),
    });
  }
}
