import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  RuntimeEventSchema,
  SessionConfigurationCatalogSchema,
  classifyFoldedToolCategory,
  type ChatMessage,
  type InteractionRequest,
  type RuntimeEvent,
  type RuntimeMetadata,
} from "@orbis/protocol";
import { ToolContentStore } from "@orbis/runtime-bridge";
import { AgyAccountManager } from "./agy-accounts.js";
import {
  AGY_ACP_TOKEN_FILE,
  AGY_HUB_TOKEN_FILE,
  agyAcpTokenPath,
  agyHubTokenPath,
  agyProfile,
  ensureAgyHubHomeBridge,
  syncAgyProfileOAuthTokens,
} from "./agy-auth.js";
import { openAgyBackend, openAgyProfile } from "./agy-client.js";
import {
  AGY_LANGUAGE_SERVER_SERVICE,
  AgyHubClient,
  AgyHubRpcError,
  ConnectJsonFrameDecoder,
  buildLoopbackOrigin,
  encodeConnectJsonEnvelope,
} from "./agy-hub-client.js";
import { parseAgyWorkspaceUris } from "./agy-desktop-catalog.js";
import { AGY_HUB_EXTENSION_ID, buildAgyHubInteraction, projectAgyHubSteps } from "./agy-hub-projection.js";
import { AgyHubWorkspaceTracker, type AgyHubServiceConnection } from "./agy-hub-service.js";
import { AgyRuntime } from "./agy-runtime.js";
import { queryAgySubscriptionQuotaFromTokenSource } from "./agy-usage.js";
import { createStandardSessionProfile } from "./session-profile.js";

function encodeEndStreamFrame(error?: { code: string; message: string }): Uint8Array {
  const payload = Buffer.from(JSON.stringify(error ? { error } : {}), "utf8");
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = 0x02;
  new DataView(out.buffer).setUint32(1, payload.byteLength, false);
  out.set(payload, 5);
  return out;
}

class MockHubServer {
  readonly calls: { method: string; body: Record<string, unknown> }[] = [];
  readonly summarySubscribers = new Set<ServerResponse>();
  readonly stateSubscribers = new Map<string, Set<ServerResponse>>();
  readonly trajectories = new Map<string, Record<string, unknown>>();
  readonly stepsByCascade = new Map<string, Record<string, unknown>[]>();
  readonly consumedBootstrapTokens = new Set<string>();
  readonly validSessionTokens = new Set<string>(["csrf-fixture-token"]);
  validBootstrapToken = "boot-once-token-123456";
  authenticated = true;
  port = 0;
  origin = "";
  #server = createServer((req, res) => void this.#handle(req, res));

  async start(): Promise<void> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.#server.once("error", rejectListen);
      this.#server.listen(0, "127.0.0.1", () => {
        const addr = this.#server.address();
        this.port = typeof addr === "object" && addr ? addr.port : 0;
        this.origin = buildLoopbackOrigin("127.0.0.1", this.port);
        resolveListen();
      });
    });
  }

  async stop(): Promise<void> {
    for (const sub of this.summarySubscribers) sub.end();
    for (const set of this.stateSubscribers.values()) {
      for (const sub of set) sub.end();
    }
    await new Promise<void>(resolveClose => this.#server.close(() => resolveClose()));
  }

  pushSummaryDelta(payload: Record<string, unknown>): void {
    const frame = encodeConnectJsonEnvelope(payload);
    for (const res of this.summarySubscribers) {
      res.write(frame);
    }
  }

  pushStateUpdate(cascadeId: string, update: Record<string, unknown>): void {
    const frame = encodeConnectJsonEnvelope({ update });
    for (const res of this.stateSubscribers.get(cascadeId) ?? []) {
      res.write(frame);
    }
  }

  async #readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawBody = await this.#readBody(req);
    const url = new URL(req.url ?? "/", this.origin);

    if (url.pathname === "/auth") {
      const originHeader = String(req.headers.origin ?? "");
      if (!originHeader || new URL(originHeader).port !== String(this.port)) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("Forbidden Origin");
        return;
      }
      const parsed = JSON.parse(rawBody.toString("utf8") || "{}") as { bootstrapToken?: string };
      if (
        !parsed.bootstrapToken ||
        parsed.bootstrapToken !== this.validBootstrapToken ||
        this.consumedBootstrapTokens.has(parsed.bootstrapToken)
      ) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "unauthenticated", message: "Bootstrap token invalid or already consumed" }));
        return;
      }
      this.consumedBootstrapTokens.add(parsed.bootstrapToken);
      const mintedSession = "exchanged-session-token-999";
      this.validSessionTokens.add(mintedSession);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ sessionToken: mintedSession }));
      return;
    }

    const csrf = String(req.headers["x-codeium-csrf-token"] ?? "");
    if (!this.validSessionTokens.has(csrf)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "permission_denied", message: "Invalid CSRF token" }));
      return;
    }

    if (url.pathname === "/auth/mint") {
      this.validBootstrapToken = "minted-browser-token-777";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bootstrapToken: this.validBootstrapToken }));
      return;
    }

    const prefix = `/${AGY_LANGUAGE_SERVER_SERVICE}/`;
    if (!url.pathname.startsWith(prefix)) {
      res.writeHead(404);
      res.end();
      return;
    }
    const method = decodeURIComponent(url.pathname.slice(prefix.length));
    const isConnectStream = String(req.headers["content-type"] ?? "").includes("application/connect+json");
    let body: Record<string, unknown> = {};
    if (isConnectStream) {
      const frames = new ConnectJsonFrameDecoder().push(new Uint8Array(rawBody));
      body = frames[0]?.payload ?? {};
    } else if (rawBody.byteLength > 0) {
      body = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
    }
    this.calls.push({ method, body });

    if (method === "JetboxSubscribeToSummaries") {
      res.writeHead(200, { "content-type": "application/connect+json" });
      this.summarySubscribers.add(res);
      req.on("close", () => this.summarySubscribers.delete(res));
      return;
    }

    if (method === "StreamAgentStateUpdates") {
      const cid = String(body.conversationId ?? "");
      res.writeHead(200, { "content-type": "application/connect+json" });
      let subs = this.stateSubscribers.get(cid);
      if (!subs) {
        subs = new Set();
        this.stateSubscribers.set(cid, subs);
      }
      subs.add(res);
      req.on("close", () => subs?.delete(res));
      const existingSteps = this.stepsByCascade.get(cid) ?? [];
      if (existingSteps.length > 0) {
        res.write(
          encodeConnectJsonEnvelope({
            update: {
              conversationId: cid,
              trajectoryId: cid,
              status: "CASCADE_RUN_STATUS_IDLE",
              fullyIdle: true,
              mainTrajectoryUpdate: {
                stepsUpdate: {
                  indices: existingSteps.map((_, idx) => idx),
                  steps: existingSteps,
                  totalLength: existingSteps.length,
                },
              },
            },
          }),
        );
      }
      return;
    }

    const sendJson = (payload: Record<string, unknown>) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    switch (method) {
      case "GetServerConfiguration":
        sendJson({ config: { appDataDir: "antigravity-acp", antigravityHub: true } });
        return;
      case "HasAuthToken":
        sendJson({ hasToken: this.authenticated, supportsUnifiedLogin: true });
        return;
      case "GetAuthStatus":
        sendJson({ authResult: { hasValidAuth: this.authenticated } });
        return;
      case "GetUserStatus":
        if (!this.authenticated) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "unauthenticated", message: "You are not logged into Antigravity." }));
          return;
        }
        sendJson({
          userStatus: {
            email: "dev@example.com",
            cascadeModelConfigData: {
              defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M527" } },
              clientModelConfigs: [
                {
                  modelId: "gemini-4-neon-low",
                  label: "Gemini 4 Neon (Low)",
                  modelOrAlias: { model: "MODEL_PLACEHOLDER_M526" },
                  quotaInfo: { remainingFraction: 0.9 },
                },
                {
                  modelId: "gemini-4-neon-high",
                  label: "Gemini 4 Neon (High)",
                  modelOrAlias: { model: "MODEL_PLACEHOLDER_M527" },
                  quotaInfo: { remainingFraction: 0.85 },
                },
                {
                  modelId: "claude-sonnet-5-5-medium",
                  label: "Claude Sonnet 5.5 (Medium)",
                  modelOrAlias: { model: "MODEL_PLACEHOLDER_M601" },
                  quotaInfo: { remainingFraction: 0.75 },
                },
                {
                  modelId: "claude-sonnet-5-5-high",
                  label: "Claude Sonnet 5.5 (High)",
                  modelOrAlias: { model: "MODEL_PLACEHOLDER_M602" },
                  quotaInfo: { remainingFraction: 0.75 },
                },
                {
                  modelId: "gemini-pro-orchestrator-neon",
                  label: "Gemini Pro Orchestrator",
                  modelOrAlias: { model: "MODEL_PLACEHOLDER_M700" },
                },
              ],
            },
          },
        });
        return;
      case "GetWorkspaceInfos":
        sendJson({ workspaceInfos: [] });
        return;
      case "AddTrackedWorkspace":
      case "RemoveTrackedWorkspace":
      case "HandleCascadeUserInteraction":
      case "CancelCascadeInvocation":
      case "ForceStopCascadeTree":
      case "DeleteQueuedUserInputStep":
        sendJson({});
        return;
      case "GetAllCascadeTrajectories":
        sendJson({ trajectorySummaries: Object.fromEntries(this.trajectories) });
        return;
      case "UpdateConversationAnnotations": {
        const cid = String(body.cascadeId ?? "");
        const prev = this.trajectories.get(cid) ?? {};
        const prevAnn = (prev.annotations as Record<string, unknown> | undefined) ?? {};
        const patchAnn = (body.annotations as Record<string, unknown> | undefined) ?? {};
        this.trajectories.set(cid, {
          ...prev,
          annotations: body.mergeAnnotations ? { ...prevAnn, ...patchAnn } : patchAnn,
        });
        sendJson({});
        return;
      }
      case "StartCascade": {
        if (body.requestedModel !== undefined && typeof body.requestedModel !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: "invalid_argument", message: "invalid value for enum field requestedModel" }));
          return;
        }
        const cid = `conv-${this.trajectories.size + 1}`;
        this.trajectories.set(cid, {
          summary: "",
          stepCount: 0,
          status: "CASCADE_RUN_STATUS_IDLE",
          workspaces: body.workspaceUris ?? [],
          annotations: {},
        });
        this.stepsByCascade.set(cid, []);
        sendJson({ cascadeId: cid, workspaceUris: body.workspaceUris ?? [] });
        return;
      }
      case "GetCascadeTrajectory": {
        const cid = String(body.cascadeId ?? "");
        const steps = this.stepsByCascade.get(cid) ?? [];
        const activeWindowStart = Math.max(0, steps.length - 500);
        sendJson({
          trajectory: {
            trajectoryId: cid,
            activeWindow: { stepStart: activeWindowStart },
            steps: steps.slice(activeWindowStart),
          },
          status: String(this.trajectories.get(cid)?.status ?? "CASCADE_RUN_STATUS_IDLE"),
          numTotalSteps: steps.length,
        });
        return;
      }
      case "GetCascadeTrajectorySteps": {
        const cid = String(body.cascadeId ?? "");
        const steps = this.stepsByCascade.get(cid) ?? [];
        const offset = typeof body.stepOffset === "number" ? Math.max(0, Math.floor(body.stepOffset)) : 0;
        sendJson({
          steps: steps.slice(offset, offset + 500),
        });
        return;
      }
      case "SendUserCascadeMessage":
        sendJson({});
        return;
      case "ForkConversation": {
        const forkedId = `forked-${this.trajectories.size + 1}`;
        this.trajectories.set(forkedId, {
          summary: "Forked conversation",
          stepCount: 2,
          status: "CASCADE_RUN_STATUS_IDLE",
          workspaces: body.sourceWorkspaceUris ?? [],
          annotations: { title: "Forked conversation" },
        });
        sendJson({ newCascadeId: forkedId });
        return;
      }
      default:
        sendJson({});
    }
  }
}

describe("ADR-0139 Antigravity Hub C/S runtime & ACP fallback", () => {
  it("decodes fragmented Connect-RPC 5-byte frames and propagates EndStream errors", () => {
    const decoder = new ConnectJsonFrameDecoder();
    const f1 = encodeConnectJsonEnvelope({ hello: "world", seq: 1 });
    const f2 = encodeEndStreamFrame({ code: "resource_exhausted", message: "Quota reached" });
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    const out = [];
    for (let i = 0; i < combined.byteLength; i += 3) {
      out.push(...decoder.push(combined.subarray(i, Math.min(combined.byteLength, i + 3))));
    }
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ endStream: false, payload: { hello: "world", seq: 1 } });
    expect(out[1]?.endStream).toBe(true);
    expect(out[1]?.payload).toEqual({ error: { code: "resource_exhausted", message: "Quota reached" } });
  });

  it("bridges <home>/.gemini -> <geminiDir> and bidirectionally reconciles ACP & Hub OAuth tokens", async () => {
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-bridge-"));
    try {
      const profile = agyProfile(root, "oauth-personal");
      await ensureAgyHubHomeBridge(profile);
      const linkInfo = await lstat(join(profile.home, ".gemini"));
      expect(linkInfo.isSymbolicLink()).toBe(true);

      // Write older ACP token and fresher Hub token; syncAgyProfileOAuthTokens + agy-usage must pick the fresher Hub token.
      const futureOld = new Date(Date.now() + 10 * 60_000).toISOString();
      const futureFresh = new Date(Date.now() + 55 * 60_000).toISOString();
      const expired = new Date(Date.now() - 5 * 60_000).toISOString();

      await mkdir(join(profile.geminiDir, profile.appDataDir), { recursive: true, mode: 0o700 });
      await writeFile(
        agyAcpTokenPath(profile),
        JSON.stringify({ auth_method: "oauth-personal", token: { access_token: "stale-expired-tok", expiry: expired } }),
        { mode: 0o600 },
      );
      await writeFile(
        agyHubTokenPath(profile),
        JSON.stringify({ auth_method: "oauth-personal", token: { access_token: "fresh-hub-tok", expiry: futureFresh } }),
        { mode: 0o600 },
      );

      // Even before syncing, quota reader must prefer the non-expired Hub token over an expired ACP token.
      let seenAuthHeader = "";
      const quota = await queryAgySubscriptionQuotaFromTokenSource({
        stateDir: root,
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        fetcher: async (_input, init) => {
          seenAuthHeader = String((init?.headers as Record<string, string>)?.Authorization ?? "");
          return new Response(
            JSON.stringify({
              buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.8 }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      expect(seenAuthHeader).toBe("Bearer fresh-hub-tok");
      expect(quota.windows.find(w => w.name === "five_hour")?.remainingPercent).toBe(80);

      // Sync mirrors the fresher Hub token back into the ACP token file.
      await syncAgyProfileOAuthTokens(profile);
      const syncedAcp = JSON.parse(await readFile(agyAcpTokenPath(profile), "utf8")) as { token: { access_token: string } };
      expect(syncedAcp.token.access_token).toBe("fresh-hub-tok");

      // AgyAccountManager dual-writes both files on save & switch.
      await writeFile(
        agyAcpTokenPath(profile),
        JSON.stringify({ auth_method: "oauth-personal", token: { access_token: "acct-a-tok", expiry: futureOld } }),
        { mode: 0o600 },
      );
      await writeFile(
        agyHubTokenPath(profile),
        JSON.stringify({ auth_method: "oauth-personal", token: { access_token: "acct-a-tok", expiry: futureOld } }),
        { mode: 0o600 },
      );
      const accounts = new AgyAccountManager(root, Date.now, async () => ({
        subject: "sub-1",
        email: "user1@example.com",
      }));
      await accounts.savePersonalFromProfile(profile.geminiDir, profile.appDataDir, { activate: true });
      await expect(stat(agyAcpTokenPath(profile))).resolves.toBeDefined();
      await expect(stat(agyHubTokenPath(profile))).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drives Hub C/S end-to-end: model/thinking catalog, streaming steps, folded history, tool content reader, approvals, ask_question, followUp cancel, anti-dual-reply steer, archive, fork, and view close", async () => {
    const server = new MockHubServer();
    await server.start();
    const workspace = await mkdtemp(join(tmpdir(), "orbis-agy-hub-ws-"));
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-hub-state-"));

    try {
      server.trajectories.set("existing-1", {
        summary: "Existing Hub Conversation",
        stepCount: 2,
        status: "CASCADE_RUN_STATUS_IDLE",
        workspaces: [`file://${workspace}`],
        annotations: { title: "Existing Hub Conversation", archived: false },
      });
      server.stepsByCascade.set("existing-1", [
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          userInput: { items: [{ text: "Inspect repo" }] },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          plannerResponse: { thinking: "Checking files", response: "Repo looks clean." },
        },
      ]);

      // Bot ACP mock connection to verify isolated BotManagedAgySession compatibility while Hub is active.
      const mockBotAcpClient = {
        pid: 4242,
        connected: true,
        supportsClose: true,
        supportsLogout: false,
        onNotification: undefined as ((method: string, params: Record<string, unknown>) => void) | undefined,
        onRequest: undefined,
        onExit: undefined,
        async request(method: string) {
          if (method === "session/list") return { sessions: [] };
          if (method === "session/new") return { sessionId: "bot-isolated-1", configOptions: [] };
          if (method === "session/close") return {};
          return {};
        },
        notify() {},
        async stop() {},
      };

      const client = new AgyHubClient({ origin: server.origin, token: "csrf-fixture-token" });
      const hubConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "orbis",
        client,
        workspaces: new AgyHubWorkspaceTracker(client),
        origin: server.origin,
        pid: 9001,
        mintBootstrapUrl: () => client.mintBootstrapUrl(),
        openBotAcpConnection: async () => mockBotAcpClient,
        stop: async () => client.close(),
      };

      const runtime = new AgyRuntime(async () => hubConn, "host-test");
      const toolStore = await ToolContentStore.create({ directory: stateDir, producerId: "agy-hub-test" });
      runtime.setToolContentStore(toolStore, "host-test");

      const events: { runtimeId: string; event: RuntimeEvent }[] = [];
      const metadataUpdates: RuntimeMetadata[] = [];
      const offlineNotices: { runtimeId: string; reason: string }[] = [];
      runtime.setEventSink((event, runtimeId) => {
        // Every emitted RuntimeEvent must conform strictly to @orbis/protocol RuntimeEventSchema!
        RuntimeEventSchema.parse(event);
        events.push({ runtimeId, event });
      });
      runtime.onMetadataChange = m => metadataUpdates.push(m);
      runtime.onOffline = (m, reason) => offlineNotices.push({ runtimeId: m.runtimeId, reason });

      await runtime.start();
      expect(runtime.isReady()).toBe(true);
      expect(runtime.transport).toBe("hub");
      expect(runtime.archivedCatalogSupported).toBe(true);

      // 1. Verify minted browser WebUI bootstrap URL.
      const browserUrl = await runtime.mintHubBootstrapUrl();
      expect(browserUrl).toBe(`http://localhost:${server.port}/#t=minted-browser-token-777`);

      // 2. Verify pre-session configuration catalog (grouped base models + thinking levels).
      const configCatalog = await runtime.sessionConfiguration(workspace);
      SessionConfigurationCatalogSchema.parse(configCatalog);
      expect(configCatalog.binding).toBe("agy-hub-v1");
      expect(configCatalog.models.map(m => m.value)).toEqual([
        "gemini-4-neon",
        "claude-sonnet-5-5",
        "gemini-pro-orchestrator-neon",
      ]);
      const neonModel = configCatalog.models.find(m => m.value === "gemini-4-neon")!;
      expect(neonModel.thinking.map(t => t.value)).toEqual(["low", "high"]);
      expect(neonModel.defaultThinking).toBe("high");

      // 3. Catalog + native archive round-trip.
      const initialList = await runtime.catalog(false);
      expect(initialList.map(r => r.sessionId)).toContain("agy:existing-1");
      await runtime.setArchived("agy:existing-1", true);
      expect((await runtime.catalog(false)).map(r => r.sessionId)).not.toContain("agy:existing-1");
      expect((await runtime.catalog(true)).map(r => r.sessionId)).toContain("agy:existing-1");
      await runtime.setArchived("agy:existing-1", false);
      expect((await runtime.catalog(false)).map(r => r.sessionId)).toContain("agy:existing-1");

      // 4. Create new session with explicit model + thinking selection.
      const activated = await runtime.activate(
        { type: "new", cwd: workspace },
        {
          configuration: {
            model: "claude-sonnet-5-5",
            thinking: "high",
            permissions: { "agy-tool-approval": "ask" },
          },
        },
      );
      const sessionId = activated.sessionId!;
      const nativeId = sessionId.slice(4);
      expect(sessionId).toBe("agy:conv-2");
      expect(metadataUpdates.at(-1)?.modelSelection).toEqual({
        model: "claude-sonnet-5-5",
        thinking: "high",
      });

      // Wait for StreamAgentStateUpdates subscription to attach.
      await vi.waitFor(() => expect((server.stateSubscribers.get(nativeId)?.size ?? 0) > 0).toBe(true));

      // 5. Send user message -> stream thinking + 4 tool steps + approval + ask_question + reply.
      expect(
        runtime.dispatchCommand(sessionId, "cmd-send-1", {
          type: "user_message",
          messageId: "msg-user-1",
          text: "Build and test feature",
        }),
      ).toBe("handled");

      await vi.waitFor(() =>
        expect(server.calls.some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-user-1")).toBe(true),
      );
      const sendCall = server.calls.find(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-user-1")!;
      expect((sendCall.body.cascadeConfig as { plannerConfig: { planModel: string } }).plannerConfig.planModel).toBe(
        "MODEL_PLACEHOLDER_M602",
      );

      // Push streaming steps including a WAITING command approval step.
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [0, 1, 2],
            totalLength: 3,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_DONE",
                userInput: { clientMessageId: "msg-user-1", items: [{ text: "Build and test feature" }] },
              },
              {
                type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                status: "CORTEX_STEP_STATUS_DONE",
                plannerResponse: { thinking: "I should run the test command first." },
              },
              {
                type: "CORTEX_STEP_TYPE_RUN_COMMAND",
                status: "CORTEX_STEP_STATUS_WAITING",
                runCommand: { proposedCommandLine: "npm test", cwd: workspace },
                requestedInteraction: { runCommand: {} },
              },
            ],
          },
          waitingSteps: [
            {
              stepIndex: 2,
              step: {
                type: "CORTEX_STEP_TYPE_RUN_COMMAND",
                status: "CORTEX_STEP_STATUS_WAITING",
                runCommand: { proposedCommandLine: "npm test", cwd: workspace },
                requestedInteraction: { runCommand: {} },
              },
            },
          ],
        },
      });

      let approvalReq: InteractionRequest | undefined;
      await vi.waitFor(() => {
        const found = events.find(
          e => e.runtimeId === sessionId && e.event.type === "interaction.requested" && e.event.request.kind === "select",
        );
        expect(found).toBeDefined();
        if (found && found.event.type === "interaction.requested") approvalReq = found.event.request;
      });

      // Approve command via Orbis interaction.respond.
      runtime.dispatchCommand(sessionId, "cmd-approve-1", {
        type: "interaction.respond",
        requestId: approvalReq!.requestId,
        extensionId: AGY_HUB_EXTENSION_ID,
        response: { kind: "select", value: "allow_once" },
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(
            c =>
              c.method === "HandleCascadeUserInteraction" &&
              ((c.body.interaction as { runCommand?: { confirm?: boolean } })?.runCommand?.confirm === true),
          ),
        ).toBe(true),
      );

      // Push command completion + 3 more tool steps (so >= 4 consecutive process entries trigger ADR-0137 folding!) + WAITING ask_question!
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [2, 3, 4, 5, 6],
            totalLength: 7,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_RUN_COMMAND",
                status: "CORTEX_STEP_STATUS_DONE",
                runCommand: {
                  commandLine: "npm test",
                  cwd: workspace,
                  exitCode: 0,
                  stdoutOutput: "PASS src/app.test.ts\nAll 12 tests passed.",
                },
              },
              {
                type: "CORTEX_STEP_TYPE_GENERIC",
                status: "CORTEX_STEP_STATUS_DONE",
                metadata: {
                  toolCall: {
                    name: "view_file",
                    argumentsJson: JSON.stringify({ AbsolutePath: join(workspace, "index.ts") }),
                  },
                },
                generic: {
                  args: { AbsolutePath: join(workspace, "index.ts") },
                  result: { result: "export const ok = true;\n" },
                },
              },
              {
                type: "CORTEX_STEP_TYPE_GREP_SEARCH",
                status: "CORTEX_STEP_STATUS_DONE",
                grepSearch: { query: "ok", rawOutput: "index.ts:1:export const ok = true;" },
              },
              {
                type: "CORTEX_STEP_TYPE_LIST_DIRECTORY",
                status: "CORTEX_STEP_STATUS_DONE",
                listDirectory: { directoryPathUri: `file://${workspace}`, results: [{ name: "index.ts", isDir: false }] },
              },
              {
                type: "CORTEX_STEP_TYPE_ASK_QUESTION",
                status: "CORTEX_STEP_STATUS_WAITING",
                askQuestion: {
                  questions: [
                    {
                      question: "Which target environment should we deploy to?",
                      isMultiSelect: false,
                      options: [
                        { id: "staging", text: "Staging" },
                        { id: "prod", text: "Production" },
                      ],
                    },
                  ],
                },
                requestedInteraction: {
                  askQuestion: {
                    questions: [
                      {
                        question: "Which target environment should we deploy to?",
                        isMultiSelect: false,
                        options: [
                          { id: "staging", text: "Staging" },
                          { id: "prod", text: "Production" },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
          },
          waitingSteps: [{ stepIndex: 6 }],
        },
      });

      let questionReq: Extract<InteractionRequest, { kind: "questionnaire" }> | undefined;
      await vi.waitFor(() => {
        const found = events.find(
          e => e.runtimeId === sessionId && e.event.type === "interaction.requested" && e.event.request.kind === "questionnaire",
        );
        expect(found).toBeDefined();
        if (found && found.event.type === "interaction.requested" && found.event.request.kind === "questionnaire") {
          questionReq = found.event.request;
        }
      });

      // Answer questionnaire.
      runtime.dispatchCommand(sessionId, "cmd-answer-q1", {
        type: "interaction.respond",
        requestId: questionReq!.requestId,
        extensionId: AGY_HUB_EXTENSION_ID,
        response: {
          kind: "questionnaire",
          answers: [{ id: questionReq!.questions[0]!.id, values: ["staging"] }],
        },
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(
            c =>
              c.method === "HandleCascadeUserInteraction" &&
              Array.isArray((c.body.interaction as { askQuestion?: { responses?: unknown[] } })?.askQuestion?.responses),
          ),
        ).toBe(true),
      );

      // Test followUp queue + DeleteQueuedUserInputStep while still running!
      runtime.dispatchCommand(sessionId, "cmd-followup-1", {
        type: "user_message",
        messageId: "msg-queued-1",
        text: "Queued follow-up task",
        delivery: "followUp",
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(
            c =>
              c.method === "SendUserCascadeMessage" &&
              c.body.clientMessageId === "msg-queued-1" &&
              c.body.deliveryStrategy === "MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE",
          ),
        ).toBe(true),
      );
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [7],
            totalLength: 8,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_QUEUED",
                userInput: { clientMessageId: "msg-queued-1", items: [{ text: "Queued follow-up task" }] },
              },
            ],
          },
        },
      });
      runtime.dispatchCommand(sessionId, "cmd-cancel-q1", {
        type: "user_message.cancel",
        messageId: "msg-queued-1",
      });
      await vi.waitFor(() =>
        expect(server.calls.some(c => c.method === "DeleteQueuedUserInputStep" && c.body.stepIndex === 7)).toBe(true),
      );

      // Test anti-dual-reply `steer`: must call CancelCascadeInvocation BEFORE dispatching steer SendUserCascadeMessage!
      const callsBeforeSteer = server.calls.length;
      runtime.dispatchCommand(sessionId, "cmd-steer-1", {
        type: "user_message",
        messageId: "msg-steer-1",
        text: "Steer immediately",
        delivery: "steer",
      });
      await vi.waitFor(() =>
        expect(server.calls.slice(callsBeforeSteer).some(c => c.method === "CancelCascadeInvocation")).toBe(true),
      );
      expect(
        server.calls.slice(callsBeforeSteer).some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-steer-1"),
      ).toBe(false);

      // Once Hub reports IDLE convergence, the queued steer message dispatches automatically!
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_IDLE",
        fullyIdle: true,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [6, 7],
            totalLength: 8,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_ASK_QUESTION",
                status: "CORTEX_STEP_STATUS_DONE",
                askQuestion: { questions: [{ question: "Which target environment should we deploy to?" }] },
              },
              {
                type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                status: "CORTEX_STEP_STATUS_DONE",
                plannerResponse: { response: "Deploying to staging complete." },
              },
            ],
          },
        },
      });
      await vi.waitFor(() =>
        expect(
          server.calls.slice(callsBeforeSteer).some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-steer-1"),
        ).toBe(true),
      );

      // Simulate JetboxSubscribeToSummaries reporting RUNNING while the steered turn is executing,
      // and lagging behind StreamAgentStateUpdates when the turn finishes.
      server.pushSummaryDelta({
        updates: {
          [nativeId]: {
            summary: "Steer immediately",
            stepCount: 9,
            status: "CASCADE_RUN_STATUS_RUNNING",
            notFullyIdle: true,
            workspaces: [{ workspaceFolderAbsoluteUri: `file://${workspace}` }],
            annotations: {},
          },
        },
      });

      // Complete the steered turn cleanly to IDLE via StreamAgentStateUpdates (before summary stream catches up).
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_IDLE",
        fullyIdle: true,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [8, 9],
            totalLength: 10,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_DONE",
                userInput: { clientMessageId: "msg-steer-1", items: [{ text: "Steer immediately" }] },
              },
              {
                type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                status: "CORTEX_STEP_STATUS_DONE",
                plannerResponse: { response: "Steered response ready." },
              },
            ],
          },
        },
      });

      await vi.waitFor(() => expect(metadataUpdates.at(-1)?.status).toBe("idle"));

      // 6. Verify ADR-0137 folded process history (`processFold: "fold"`) & ToolContentReader!
      runtime.dispatchCommand(sessionId, "cmd-sync-fold", {
        type: "session.sync",
        sessionId,
        syncId: "sync-fold-1",
        range: "preview",
        processFold: "fold",
      });
      const foldSnap = events.find(
        e => e.runtimeId === sessionId && e.event.type === "session.snapshot" && e.event.syncId === "sync-fold-1",
      )?.event;
      expect(foldSnap?.type).toBe("session.snapshot");
      if (foldSnap?.type === "session.snapshot") {
        expect((foldSnap.foldedSpans?.length ?? 0) >= 1).toBe(true);
      }

      // Read full tool output on-demand via `runtime.toolContents.read`.
      runtime.dispatchCommand(sessionId, "cmd-sync-expand", {
        type: "session.sync",
        sessionId,
        syncId: "sync-expand-1",
        range: "preview",
        processFold: "expand",
      });
      const expandSnap = events.find(
        e => e.runtimeId === sessionId && e.event.type === "session.snapshot" && e.event.syncId === "sync-expand-1",
      )?.event;
      const runCmdEntry =
        expandSnap?.type === "session.snapshot"
          ? expandSnap.entries.find(e => (e.data.message as { toolName?: string } | undefined)?.toolName === "run_command")
          : undefined;
      expect(runCmdEntry).toBeDefined();
      const toolSummary = (runCmdEntry!.data.message as { toolSummary: { tool: { agent: { hostId: string; agentKind: "agy"; sessionId: string }; toolCallId: string } } }).toolSummary;
      const outputPage = await runtime.toolContents.read("device-1", {
        type: "session.tool.content.read",
        requestId: "read-out-1",
        runtimeId: sessionId,
        viewerId: "viewer-1",
        locator: {
          projectionVersion: 1,
          tool: toolSummary.tool,
          part: "output",
        },
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(outputPage.text).toContain("All 12 tests passed.");

      // 7. Verify `/fork` slash command creates forked session in catalog.
      runtime.dispatchCommand(sessionId, "cmd-fork-1", {
        type: "slash.execute",
        name: "fork",
        args: "",
      });
      await vi.waitFor(() =>
        expect(events.some(e => e.event.type === "command.result" && e.event.commandId === "cmd-fork-1" && e.event.status === "success")).toBe(true),
      );
      expect((await runtime.catalog(false)).some(r => r.sessionId.startsWith("agy:forked-"))).toBe(true);

      // 8. Verify BotManagedAgySession (`openManagedSession`) works concurrently via isolated Bot ACP channel!
      const managed = await runtime.openManagedSession({
        cwd: workspace,
        mcpServers: [{ name: "orbis-bot", command: process.execPath, args: ["-e", ""], env: [] }],
        profile: createStandardSessionProfile(),
        onEvent: () => {},
        onMetadataChange: () => {},
      });
      expect(managed.nativeSessionId).toBe("agy:bot-isolated-1");
      await managed.close();

      // 9. Verify `/quit` (`session.close` with `closeGeneration`) detaches only the active view while leaving Hub ready!
      const capsEvent = [...events]
        .reverse()
        .find(e => e.runtimeId === sessionId && e.event.type === "runtime.capabilities")?.event;
      const closeCmd =
        capsEvent?.type === "runtime.capabilities"
          ? capsEvent.capabilities.commands.find(c => c.closeGeneration !== undefined)
          : undefined;
      expect(closeCmd?.closeGeneration).toBeTruthy();

      runtime.dispatchCommand(sessionId, "cmd-quit-view", {
        type: "session.close",
        sessionId,
        confirmed: true,
        closeGeneration: closeCmd!.closeGeneration!,
      });
      await vi.waitFor(() =>
        expect(offlineNotices).toContainEqual({ runtimeId: sessionId, reason: "session_closed" }),
      );
      expect(runtime.ownsRuntime(sessionId)).toBe(false);
      expect(runtime.isReady()).toBe(true);

      // 10. Immediate post-turn setArchived succeeds even before JetboxSubscribeToSummaries emits its IDLE delta.
      await runtime.setArchived(sessionId, true);
      expect((await runtime.catalog(true)).map(r => r.sessionId)).toContain(sessionId);

      await runtime.stop();
      await toolStore.dispose();
    } finally {
      await server.stop();
      await rm(workspace, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("enforces transport routing matrix and caches one-time #t= bootstrap exchange on ORBIS_AGY_HUB_URL", async () => {
    const server = new MockHubServer();
    await server.start();
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-routing-"));
    try {
      const signal = new AbortController().signal;

      // 1. API Key with explicit ORBIS_AGY_TRANSPORT=hub must fail closed instead of silently misrouting.
      await expect(
        openAgyBackend(stateDir, signal, {
          auth: { authMethod: "gemini-api-key", apiKey: "valid-api-key-1234567890", gcpProject: "", gcpLocation: "" },
          env: { ...process.env, ORBIS_AGY_TRANSPORT: "hub" },
          verify: async () => "verified",
        }),
      ).rejects.toThrow("仅支持 Google 账号");

      // 2. External ORBIS_AGY_HUB_URL with one-time `#t=<bootstrapToken>` succeeds on first connect AND second connect!
      const externalUrl = `http://localhost:${server.port}/#t=${server.validBootstrapToken}`;
      const firstConn = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env: { ...process.env, ORBIS_AGY_HUB_URL: externalUrl },
      });
      expect("transport" in firstConn && firstConn.transport).toBe("hub");
      await firstConn.stop();

      // Bootstrap token is now consumed on MockHubServer, so second connect proves sessionToken cache reuse!
      expect(server.consumedBootstrapTokens.has(server.validBootstrapToken)).toBe(true);
      const secondConn = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env: { ...process.env, ORBIS_AGY_HUB_URL: externalUrl },
      });
      expect("transport" in secondConn && secondConn.transport).toBe("hub");
      await secondConn.stop();

      // 3. Managed Hub spawn on fake CLI >= 1.6.2 holds single-writer `owner.lock` against concurrent ACP `openAgyProfile`!
      const fakeAgyBin = join(stateDir, "fake-agy-164");
      await writeFile(
        fakeAgyBin,
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("1.6.4");
  process.exit(0);
}
if (args.includes("--hub")) {
  const portIdx = args.indexOf("--hub-port");
  const port = Number(args[portIdx + 1]);
  const appDirArg = args.find(a => a.startsWith("--app_data_dir=")) || "--app_data_dir=antigravity-cli";
  const appDataDir = appDirArg.split("=")[1];
  const tokenFile = path.join(process.env.HOME, ".gemini", "${AGY_HUB_TOKEN_FILE}");
  if (!fs.existsSync(tokenFile)) {
    console.error("Missing jetski-standalone-oauth-token at " + tokenFile);
    process.exit(31);
  }
  const daemonDir = path.join(process.env.HOME, ".gemini", appDataDir, "daemon");
  fs.mkdirSync(daemonDir, { recursive: true });
  const csrfToken = "spawned-hub-csrf-123";
  const srv = http.createServer((req, res) => {
    if (req.headers["x-codeium-csrf-token"] !== csrfToken) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.endsWith("/GetServerConfiguration")) res.end(JSON.stringify({ config: { appDataDir } }));
    else if (req.url.endsWith("/GetUserStatus")) res.end(JSON.stringify({ userStatus: { email: "hub@example.com", cascadeModelConfigData: { clientModelConfigs: [{ modelId: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }] } } }));
    else if (req.url.endsWith("/GetAllCascadeTrajectories")) res.end(JSON.stringify({ trajectorySummaries: {} }));
    else res.end("{}");
  });
  srv.listen(port, "127.0.0.1", () => {
    fs.writeFileSync(path.join(daemonDir, "hub_" + port + ".json"), JSON.stringify({
      pid: process.pid, httpPort: port, httpsPort: 0, lsVersion: "2.43.0", csrfToken, subclientType: "hub"
    }));
  });
  process.on("SIGTERM", () => { srv.close(() => process.exit(0)); });
}
`,
        { mode: 0o700 },
      );

      // Seed ONLY the ACP token filename; `launchManagedAgyHubService` must mirror it to `jetski-standalone-oauth-token` and bridge `<home>/.gemini`!
      const personalProfile = agyProfile(stateDir, "oauth-personal");
      await mkdir(join(personalProfile.geminiDir, personalProfile.appDataDir), { recursive: true, mode: 0o700 });
      await writeFile(
        join(personalProfile.geminiDir, personalProfile.appDataDir, AGY_ACP_TOKEN_FILE),
        JSON.stringify({
          auth_method: "oauth-personal",
          token: { access_token: "live-oauth-tok", expiry: new Date(Date.now() + 3600_000).toISOString() },
        }),
        { mode: 0o600 },
      );

      const managedHub = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env: { PATH: process.env.PATH ?? "", ORBIS_AGY_ENTRY: fakeAgyBin, ORBIS_AGY_TRANSPORT: "hub" },
      });
      expect("transport" in managedHub && managedHub.transport).toBe("hub");

      // Single-writer guard: attempting to open ACP concurrently on the same profile MUST reject with AgyProfileLockedError!
      await expect(
        openAgyProfile(stateDir, signal, {
          auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
          env: { PATH: process.env.PATH ?? "", ORBIS_AGY_ENTRY: fakeAgyBin },
        }),
      ).rejects.toThrow("专用目录已被占用");

      await managedHub.stop();
      await expect(stat(personalProfile.lock)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await server.stop();
      await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("prevents cross-account OAuth clobbering, outside-workspace auto-approval, duplicate-text user ID hijacking, premature turn.finished, and stream-gap hangs", async () => {
    // 1. Folded tool category classification covers Hub-specific step names.
    expect(classifyFoldedToolCategory("shell_exec")).toBe("command");
    expect(classifyFoldedToolCategory("command_status")).toBe("command");
    expect(classifyFoldedToolCategory("search_web")).toBe("web");
    expect(classifyFoldedToolCategory("read_url_content")).toBe("web");

    // 2. Step-level filePermissionRequest with BLOCK_REASON_OUTSIDE_WORKSPACE must NEVER auto-approve under auto-tools or auto-edit.
    for (const mode of ["auto-tools", "auto-edit"] as const) {
      const builtRead = buildAgyHubInteraction({
        runtimeId: "agy:sec-1",
        trajectoryId: "sec-1",
        stepIndex: 3,
        approvalMode: mode,
        expiresAt: Date.now() + 60_000,
        step: {
          type: "CORTEX_STEP_TYPE_VIEW_FILE",
          status: "CORTEX_STEP_STATUS_WAITING",
          viewFile: {
            absolutePathUri: "file:///etc/hosts",
            filePermissionRequest: {
              absolutePathUri: "file:///etc/hosts",
              blockReason: "BLOCK_REASON_OUTSIDE_WORKSPACE",
            },
          },
        },
      });
      expect(builtRead?.autoApprovePayload).toBeUndefined();
      expect(builtRead?.request?.kind).toBe("select");
      if (builtRead?.request?.kind === "select") {
        expect(builtRead.request.options.some(o => o.value === "allow_auto_tools")).toBe(false);
      }
    }

    // 3. Cross-account OAuth sync prefers newer mtimeMs when JWT sub differs even if old account has longer expiry,
    //    and savePersonalFromProfile(targetId) rejects mismatched Google identity.
    const makeJwt = (sub: string, email: string) => {
      const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
      const body = Buffer.from(
        JSON.stringify({ iss: "https://accounts.google.com", sub, email, email_verified: true }),
      ).toString("base64url");
      return `${hdr}.${body}.sig`;
    };

    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-reg-state-"));
    const workspace = await mkdtemp(join(tmpdir(), "orbis-agy-reg-ws-"));
    const server = new MockHubServer();
    await server.start();

    try {
      const profile = agyProfile(stateDir, "oauth-personal");
      await mkdir(join(profile.geminiDir, profile.appDataDir), { recursive: true, mode: 0o700 });
      const oldAccountLongExpiry = JSON.stringify({
        auth_method: "oauth-personal",
        id_token: makeJwt("sub-old", "old@example.com"),
        token: { access_token: "old-acct-tok", expiry_date: Date.now() + 120 * 60_000 },
      });
      const newAccountShortExpiry = JSON.stringify({
        auth_method: "oauth-personal",
        id_token: makeJwt("sub-new", "new@example.com"),
        token: { access_token: "new-acct-tok", expiry_date: Date.now() + 30 * 60_000 },
      });

      await writeFile(agyHubTokenPath(profile), oldAccountLongExpiry, { mode: 0o600 });
      await new Promise(r => setTimeout(r, 25));
      await writeFile(agyAcpTokenPath(profile), newAccountShortExpiry, { mode: 0o600 });

      const chosen = await syncAgyProfileOAuthTokens(profile);
      expect(chosen).toContain("new-acct-tok");

      const accounts = new AgyAccountManager(stateDir);
      const savedFirst = await accounts.savePersonalFromProfile(profile.geminiDir, profile.appDataDir, { activate: true });
      expect(savedFirst.account.subject).toBe("sub-new");

      // Overwrite staging dir with a different Google account and verify targetId re-login rejects cross-account overwrite.
      const stagingDir = join(stateDir, "staging-other");
      await mkdir(join(stagingDir, "antigravity-acp"), { recursive: true, mode: 0o700 });
      await writeFile(
        join(stagingDir, "antigravity-acp", AGY_ACP_TOKEN_FILE),
        JSON.stringify({
          auth_method: "oauth-personal",
          id_token: makeJwt("sub-intruder", "intruder@example.com"),
          token: { access_token: "intruder-tok", expiry: new Date(Date.now() + 3600_000).toISOString() },
        }),
        { mode: 0o600 },
      );
      await expect(
        accounts.savePersonalFromProfile(stagingDir, "antigravity-acp", { targetId: savedFirst.account.id }),
      ).rejects.toThrow("不一致");

      // 4. Resume conversation with historical step 0 = "continue" (no clientMessageId), send new "continue",
      //    push a stale pre-turn IDLE frame (only steps 0..1), verify:
      //    - step 0 historical messageId is NOT rewritten to the new optimistic send's messageId
      //    - stale IDLE frame does NOT fire premature turn.finished
      //    - dropping StreamAgentStateUpdates while turn finishes on server re-hydrates via GetCascadeTrajectory and finishes cleanly!
      server.trajectories.set("resumed-dup", {
        summary: "continue",
        stepCount: 2,
        status: "CASCADE_RUN_STATUS_IDLE",
        workspaces: [`file://${workspace}`],
        annotations: { title: "Resumed Dup Test", archived: false },
      });
      server.stepsByCascade.set("resumed-dup", [
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          userInput: { items: [{ text: "continue" }] },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          plannerResponse: { response: "First reply." },
        },
      ]);

      const client = new AgyHubClient({ origin: server.origin, token: "csrf-fixture-token" });
      const hubConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "orbis",
        client,
        workspaces: new AgyHubWorkspaceTracker(client),
        origin: server.origin,
        pid: 9002,
        mintBootstrapUrl: () => client.mintBootstrapUrl(),
        stop: async () => client.close(),
      };
      const runtime = new AgyRuntime(async () => hubConn, "host-reg");
      const toolStore = await ToolContentStore.create({ directory: stateDir, producerId: "agy-hub-reg" });
      runtime.setToolContentStore(toolStore, "host-reg");

      const events: RuntimeEvent[] = [];
      runtime.setEventSink(ev => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      });

      await runtime.start();
      const resumed = await runtime.activate({ type: "resume", sessionId: "agy:resumed-dup" });
      expect(resumed.sessionId).toBe("agy:resumed-dup");
      await vi.waitFor(() => expect((server.stateSubscribers.get("resumed-dup")?.size ?? 0) > 0).toBe(true));

      const beforeSendEvents = events.length;
      runtime.dispatchCommand("agy:resumed-dup", "cmd-dup-2", {
        type: "user_message",
        messageId: "msg-continue-new",
        text: "continue",
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-continue-new"),
        ).toBe(true),
      );

      // Push a stale IDLE frame containing ONLY historical steps 0..1 (before Hub appended step 2).
      server.pushStateUpdate("resumed-dup", {
        conversationId: "resumed-dup",
        trajectoryId: "resumed-dup",
        status: "CASCADE_RUN_STATUS_IDLE",
        fullyIdle: true,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [0, 1],
            totalLength: 2,
            steps: server.stepsByCascade.get("resumed-dup")!,
          },
        },
      });

      // Must NOT have prematurely finished the new turn, and step 0 must retain its historical messageId!
      expect(events.slice(beforeSendEvents).some(e => e.type === "turn.finished")).toBe(false);
      const step0Entry = await runtime.readSessionEntry("agy:resumed-dup", "agy:resumed-dup", "agy-hub-entry:s0:u");
      expect((step0Entry?.data.message as ChatMessage | undefined)?.messageId).toBe("agy-hub-msg:s0:u:0");

      // Now transition to RUNNING on step 2, then simulate stream drop while Hub finishes step 3 to IDLE in GetCascadeTrajectory!
      server.pushStateUpdate("resumed-dup", {
        conversationId: "resumed-dup",
        trajectoryId: "resumed-dup",
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [2],
            totalLength: 3,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_DONE",
                userInput: { items: [{ text: "continue" }] },
              },
            ],
          },
        },
      });

      // Update server trajectory to finished IDLE (4 steps including a tool step + final reply) and abruptly drop active stream subscribers!
      server.trajectories.set("resumed-dup", {
        summary: "continue",
        stepCount: 5,
        status: "CASCADE_RUN_STATUS_IDLE",
        workspaces: [`file://${workspace}`],
        annotations: { title: "Resumed Dup Test", archived: false },
      });
      server.stepsByCascade.set("resumed-dup", [
        ...server.stepsByCascade.get("resumed-dup")!,
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          userInput: { items: [{ text: "continue" }] },
        },
        {
          type: "CORTEX_STEP_TYPE_SHELL_EXEC",
          status: "CORTEX_STEP_STATUS_DONE",
          shellExec: { command: "echo hi", output: "hi\n", exitCode: 0 },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          plannerResponse: { response: "Recovered after stream drop." },
        },
      ]);
      // Clear stepsByCascade auto-push behavior on stream subscribe? No, even if StreamAgentStateUpdates pushed nothing on reconnect,
      // let's temporarily empty stateSubscribers push by closing current stream responses; reconnect will call GetCascadeTrajectory!
      for (const sub of server.stateSubscribers.get("resumed-dup") ?? []) {
        sub.end();
      }

      // Wait for reconnect + re-hydration to finish the turn and reconcile step 2's optimistic messageId!
      await vi.waitFor(
        () =>
          expect(
            events.slice(beforeSendEvents).some(e => e.type === "turn.finished" && e.outcome === "completed"),
          ).toBe(true),
        { timeout: 4_000 },
      );
      const step2Entry = await runtime.readSessionEntry("agy:resumed-dup", "agy:resumed-dup", "agy-hub-entry:s2:u");
      expect((step2Entry?.data.message as ChatMessage | undefined)?.messageId).toBe("msg-continue-new");

      // Concurrent toolContents.read calls on the newly hydrated shell_exec step must deduplicate cleanly without racing ToolContentStore.begin().
      const toolEntry = await runtime.readSessionEntry("agy:resumed-dup", "agy:resumed-dup", "agy-hub-entry:s3:tool");
      const toolLocator = (toolEntry?.data.message as { toolSummary: { tool: { agent: { hostId: string; agentKind: "agy"; sessionId: string }; toolCallId: string } } }).toolSummary.tool;
      const [r1, r2] = await Promise.all([
        runtime.toolContents.read("dev-a", {
          type: "session.tool.content.read",
          requestId: "r-1",
          runtimeId: "agy:resumed-dup",
          viewerId: "v-1",
          locator: { projectionVersion: 1, tool: toolLocator, part: "output" },
          read: null,
          offset: 0,
          maxBytes: 1024,
        }),
        runtime.toolContents.read("dev-b", {
          type: "session.tool.content.read",
          requestId: "r-2",
          runtimeId: "agy:resumed-dup",
          viewerId: "v-2",
          locator: { projectionVersion: 1, tool: toolLocator, part: "output" },
          read: null,
          offset: 0,
          maxBytes: 1024,
        }),
      ]);
      expect(r1.text).toBe("hi\n");
      expect(r2.text).toBe("hi\n");

      await runtime.stop();
      await toolStore.dispose();
    } finally {
      await server.stop();
      await rm(workspace, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("handles unexpected managed Hub crash lock cleanup, >4000-step tail hydration, queued follow-up cancellation vs rehydration races, and cross-account expired OAuth token rejection", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-r5-state-"));
    const workspace = await mkdtemp(join(tmpdir(), "orbis-agy-r5-ws-"));
    const server = new MockHubServer();
    await server.start();

    try {
      // 1. Cross-account OAuth quota query: if newest account's token is expired, must throw expired error
      //    and NEVER fall back to an older account's still-valid token!
      const makeJwt = (sub: string, email: string) => {
        const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
        const body = Buffer.from(
          JSON.stringify({ iss: "https://accounts.google.com", sub, email, email_verified: true }),
        ).toString("base64url");
        return `${hdr}.${body}.sig`;
      };
      const quotaProfile = agyProfile(stateDir, "oauth-personal", "quota-cross");
      await mkdir(join(quotaProfile.geminiDir, quotaProfile.appDataDir), { recursive: true, mode: 0o700 });
      await writeFile(
        agyHubTokenPath(quotaProfile),
        JSON.stringify({
          auth_method: "oauth-personal",
          id_token: makeJwt("sub-stale-acct", "stale@example.com"),
          token: { access_token: "stale-valid-tok", expiry_date: Date.now() + 3600_000 },
        }),
        { mode: 0o600 },
      );
      await new Promise(r => setTimeout(r, 25));
      await writeFile(
        agyAcpTokenPath(quotaProfile),
        JSON.stringify({
          auth_method: "oauth-personal",
          id_token: makeJwt("sub-active-acct", "active@example.com"),
          token: { access_token: "active-expired-tok", expiry_date: Date.now() - 120_000 },
        }),
        { mode: 0o600 },
      );
      await expect(
        queryAgySubscriptionQuotaFromTokenSource({
          stateDir,
          auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
          instanceId: "quota-cross",
          fetcher: async () => new Response("{}", { status: 200 }),
        }),
      ).rejects.toThrow("已过期");

      // 2. Unexpected managed `agy --hub` process crash MUST release `owner.lock` before firing `onExit`!
      const crashAgyBin = join(stateDir, "fake-agy-crash");
      await writeFile(
        crashAgyBin,
        `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("1.6.4"); process.exit(0); }
if (args.includes("--hub")) {
  const port = Number(args[args.indexOf("--hub-port") + 1]);
  const appDataDir = (args.find(a => a.startsWith("--app_data_dir=")) || "--app_data_dir=antigravity-acp").split("=")[1];
  const daemonDir = path.join(process.env.HOME, ".gemini", appDataDir, "daemon");
  fs.mkdirSync(daemonDir, { recursive: true });
  const csrfToken = "crash-csrf-999";
  const srv = http.createServer((req, res) => {
    if (req.headers["x-codeium-csrf-token"] !== csrfToken) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.endsWith("/GetServerConfiguration")) res.end(JSON.stringify({ config: { appDataDir } }));
    else if (req.url.endsWith("/GetUserStatus")) res.end(JSON.stringify({ userStatus: { email: "c@example.com", cascadeModelConfigData: { clientModelConfigs: [{ modelId: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }] } } }));
    else if (req.url.endsWith("/GetAllCascadeTrajectories")) res.end(JSON.stringify({ trajectorySummaries: {} }));
    else res.end("{}");
  });
  srv.listen(port, "127.0.0.1", () => {
    fs.writeFileSync(path.join(daemonDir, "hub_" + port + ".json"), JSON.stringify({
      pid: process.pid, httpPort: port, httpsPort: 0, lsVersion: "2.43.0", csrfToken, subclientType: "hub"
    }));
  });
}
`,
        { mode: 0o700 },
      );
      const crashProfile = agyProfile(stateDir, "oauth-personal", "crash-inst");
      await mkdir(join(crashProfile.geminiDir, crashProfile.appDataDir), { recursive: true, mode: 0o700 });
      await writeFile(
        agyAcpTokenPath(crashProfile),
        JSON.stringify({
          auth_method: "oauth-personal",
          token: { access_token: "crash-test-tok", expiry: new Date(Date.now() + 3600_000).toISOString() },
        }),
        { mode: 0o600 },
      );
      const crashHub = await openAgyBackend(stateDir, new AbortController().signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        instanceId: "crash-inst",
        env: { PATH: process.env.PATH ?? "", ORBIS_AGY_ENTRY: crashAgyBin, ORBIS_AGY_TRANSPORT: "hub" },
      });
      expect("transport" in crashHub && crashHub.transport).toBe("hub");
      let exitReleasedLock = false;
      const exitedPromise = new Promise<void>(resolveExit => {
        crashHub.onExit = () => {
          void stat(crashProfile.lock).then(
            () => {
              exitReleasedLock = false;
              resolveExit();
            },
            () => {
              exitReleasedLock = true;
              resolveExit();
            },
          );
        };
      });
      process.kill(crashHub.pid!, "SIGKILL");
      await exitedPromise;
      expect(exitReleasedLock).toBe(true);

      // 3. Long conversation (> 4,000 steps) hydration MUST preserve the newest tail `[totalSteps - 4000, totalSteps)`.
      const totalLongSteps = 4_250;
      const longSteps: Record<string, unknown>[] = [];
      for (let i = 0; i < totalLongSteps; i++) {
        if (i % 2 === 0) {
          longSteps.push({
            type: "CORTEX_STEP_TYPE_USER_INPUT",
            status: "CORTEX_STEP_STATUS_DONE",
            userInput: { items: [{ text: `Prompt #${i}` }] },
          });
        } else {
          longSteps.push({
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            status: "CORTEX_STEP_STATUS_DONE",
            plannerResponse: { response: `Reply #${i}` },
          });
        }
      }
      server.trajectories.set("long-conv", {
        summary: "Long conversation",
        stepCount: totalLongSteps,
        status: "CASCADE_RUN_STATUS_IDLE",
        workspaces: [pathToFileURL(workspace).href],
        annotations: { title: "Long Conv", archived: false },
      });
      server.stepsByCascade.set("long-conv", longSteps);

      // Prevent StreamAgentStateUpdates initial dump on subscribe so we strictly test `#fetchInitialSteps` pagination!
      const client = new AgyHubClient({ origin: server.origin, token: "csrf-fixture-token" });
      const hubConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "orbis",
        client,
        workspaces: new AgyHubWorkspaceTracker(client),
        origin: server.origin,
        pid: 9100,
        mintBootstrapUrl: () => client.mintBootstrapUrl(),
        stop: async () => client.close(),
      };
      const runtime = new AgyRuntime(async () => hubConn, "host-r5");
      const events: RuntimeEvent[] = [];
      runtime.setEventSink(ev => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      });
      await runtime.start();

      // Temporarily empty stepsByCascade only during StreamAgentStateUpdates? Actually MockHubServer pushes stepsByCascade on StreamAgentStateUpdates;
      // let's check step 4249 entry BEFORE any stream frame or even with stream frame: let's verify GetCascadeTrajectorySteps offsets started at 250!
      await runtime.activate({ type: "resume", sessionId: "agy:long-conv" });
      const pageCalls = server.calls.filter(c => c.method === "GetCascadeTrajectorySteps" && c.body.cascadeId === "long-conv");
      expect(pageCalls.length).toBeGreaterThan(0);
      expect(pageCalls[0]?.body.stepOffset).toBe(totalLongSteps - 4_000);
      const tailEntry = await runtime.readSessionEntry("agy:long-conv", "agy:long-conv", `agy-hub-entry:s${totalLongSteps - 1}:a:0`);
      expect((tailEntry?.data.message as ChatMessage | undefined)?.content[0]).toMatchObject({
        type: "text",
        text: `Reply #${totalLongSteps - 1}`,
      });

      // 4. Queued `followUp` cancellation + concurrent stream frames must delete the server queued step once and never resurrect it!
      const created = await runtime.activate({ type: "new", cwd: workspace });
      const qSessionId = created.sessionId!;
      const qNativeId = qSessionId.slice(4);
      await vi.waitFor(() => expect((server.stateSubscribers.get(qNativeId)?.size ?? 0) > 0).toBe(true));

      runtime.dispatchCommand(qSessionId, "cmd-q-turn1", {
        type: "user_message",
        messageId: "msg-q-1",
        text: "Start busy turn",
      });
      server.pushStateUpdate(qNativeId, {
        conversationId: qNativeId,
        trajectoryId: qNativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [0],
            totalLength: 1,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_DONE",
                userInput: { clientMessageId: "msg-q-1", items: [{ text: "Start busy turn" }] },
              },
            ],
          },
        },
      });

      runtime.dispatchCommand(qSessionId, "cmd-q-follow", {
        type: "user_message",
        messageId: "msg-q-follow",
        text: "Queued follow-up to cancel",
        delivery: "followUp",
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-q-follow"),
        ).toBe(true),
      );
      server.pushStateUpdate(qNativeId, {
        conversationId: qNativeId,
        trajectoryId: qNativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [1],
            totalLength: 2,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_QUEUED",
                userInput: { clientMessageId: "msg-q-follow", items: [{ text: "Queued follow-up to cancel" }] },
              },
            ],
          },
        },
      });

      runtime.dispatchCommand(qSessionId, "cmd-q-cancel", {
        type: "user_message.cancel",
        messageId: "msg-q-follow",
      });
      await vi.waitFor(() =>
        expect(
          events.some(e => e.type === "command.result" && e.commandId === "cmd-q-cancel" && e.status === "cancelled"),
        ).toBe(true),
      );
      expect(server.calls.filter(c => c.method === "DeleteQueuedUserInputStep").length).toBe(1);

      // Even if a delayed stream frame arrives still carrying `msg-q-follow` as QUEUED before server truncation,
      // `cancelledQueuedMessageIds` must suppress it and never flip delivery to `"delivered"` when turn finishes!
      server.pushStateUpdate(qNativeId, {
        conversationId: qNativeId,
        trajectoryId: qNativeId,
        status: "CASCADE_RUN_STATUS_RUNNING",
        fullyIdle: false,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [1],
            totalLength: 2,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_USER_INPUT",
                status: "CORTEX_STEP_STATUS_QUEUED",
                userInput: { clientMessageId: "msg-q-follow", items: [{ text: "Queued follow-up to cancel" }] },
              },
            ],
          },
        },
      });
      server.pushStateUpdate(qNativeId, {
        conversationId: qNativeId,
        trajectoryId: qNativeId,
        status: "CASCADE_RUN_STATUS_IDLE",
        fullyIdle: true,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [1],
            totalLength: 2,
            steps: [
              {
                type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                status: "CORTEX_STEP_STATUS_DONE",
                plannerResponse: { response: "Turn 1 finished cleanly." },
              },
            ],
          },
        },
      });
      const followEvents = events.filter(
        (e): e is Extract<RuntimeEvent, { type: "message.queued" }> =>
          e.type === "message.queued" && e.queueId === "msg-q-follow",
      );
      expect(followEvents.at(-1)?.state).toBe("cancelled");

      // 5. Connect-RPC non-2xx EndStream error with `code: "internal"` preserves server message,
      //    and `mintBootstrapUrl()` derives port 80 / 443 when omitted.
      const errClient = new AgyHubClient({
        origin: "http://127.0.0.1",
        token: "tok",
        fetcher: async (input) => {
          const u = String(input);
          if (u.endsWith("/auth/mint")) {
            return new Response(JSON.stringify({ bootstrapToken: "b-80" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            Buffer.from(encodeEndStreamFrame({ code: "internal", message: "Cortex database busy" })),
            { status: 500, headers: { "content-type": "application/connect+json" } },
          );
        },
      });
      expect(await errClient.mintBootstrapUrl()).toBe("http://localhost:80/#t=b-80");
      const streamErrors: Error[] = [];
      const sub = errClient.stream("StreamAgentStateUpdates", {}, {
        onMessage: () => {},
        onError: err => streamErrors.push(err),
      });
      await vi.waitFor(() => expect(streamErrors.length).toBe(1));
      expect(streamErrors[0]).toBeInstanceOf(AgyHubRpcError);
      expect(streamErrors[0]?.message).toContain("Cortex database busy");
      sub.close();
      errClient.close();

      await runtime.stop();
    } finally {
      await server.stop();
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("connects to shared cli-server by default (zero ACP fallback) and syncs bidirectionally with Terminal TUI windows", async () => {
    const {
      closeAgyTerminalTuisForSession,
      ensureAgySharedServerSettings,
      parseMacAgyTerminalTuis,
      parseWindowsAgyTerminalTuis,
    } = await import("./agy-terminal.js");
    const { RUNTIME_CLOSE_CAPABILITY } = await import("@orbis/protocol");
    const { readFile } = await import("node:fs/promises");
    const { readAgyCliServerSshAuthMode, stopAgyCliServer } = await import("./agy-hub-service.js");
    const { hasDesktopSession } = await import("./spawner.js");

    const stateDir = await mkdtemp(join(tmpdir(), "orbis-agy-clisrv-state-"));
    const homeDir = await mkdtemp(join(tmpdir(), "orbis-agy-clisrv-home-"));
    const workspace = await mkdtemp(join(tmpdir(), "orbis-agy-clisrv-ws-"));
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    await mkdir(cliDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(cliDir, "settings.json"),
      JSON.stringify({ colorScheme: "tokyo night", trustedWorkspaces: ["/existing/ws"] }),
      { mode: 0o600 },
    );

    const fakeCli = join(stateDir, "fake-agy-clisrv");
    await writeFile(
      fakeCli,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const daemonDir = path.join(process.env.HOME, ".gemini", "antigravity-cli", "daemon");
const srvJson = path.join(daemonDir, "cli-server.json");

if (args.includes("--version")) {
  console.log("1.6.4");
  process.exit(0);
}
if (args[0] === "server" && args[1] === "stop") {
  if (fs.existsSync(srvJson)) {
    try {
      const d = JSON.parse(fs.readFileSync(srvJson, "utf8"));
      process.kill(d.pid, "SIGTERM");
    } catch {}
    try { fs.unlinkSync(srvJson); } catch {}
  }
  process.exit(0);
}
if (args[0] === "server" && args[1] === "start") {
  const child = spawn(process.execPath, [__filename, "__daemon__"], {
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  const deadline = Date.now() + 5000;
  const poll = () => {
    if (fs.existsSync(srvJson)) process.exit(0);
    if (Date.now() > deadline) process.exit(1);
    setTimeout(poll, 40);
  };
  poll();
  return;
}
if (args[0] === "__daemon__") {
  fs.mkdirSync(daemonDir, { recursive: true });
  const csrfToken = "cli-server-csrf-999";
  const unifiedFile = path.join(process.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
  let activeEmail = "tui@example.com";
  if (process.env.SSH_CONNECTION && fs.existsSync(unifiedFile)) {
    try {
      const parsedTok = JSON.parse(fs.readFileSync(unifiedFile, "utf8"));
      if (parsedTok.id_token_email) activeEmail = parsedTok.id_token_email;
    } catch {}
  }
  const srv = http.createServer((req, res) => {
    if (req.headers["x-codeium-csrf-token"] !== csrfToken) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url.endsWith("/GetServerConfiguration")) res.end(JSON.stringify({ config: { appDataDir: "antigravity-cli" } }));
    else if (req.url.endsWith("/GetUserStatus")) res.end(JSON.stringify({ userStatus: { email: activeEmail, cascadeModelConfigData: { clientModelConfigs: [{ modelId: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }] } } }));
    else if (req.url.endsWith("/GetAllCascadeTrajectories")) res.end(JSON.stringify({ trajectorySummaries: {} }));
    else res.end("{}");
  });
  srv.listen(0, "127.0.0.1", () => {
    const port = srv.address().port;
    fs.writeFileSync(srvJson, JSON.stringify({
      schemaVersion: 1, protocolVersion: 1, pid: process.pid, port, csrfToken, version: "1.6.4", mode: "local"
    }));
    fs.writeFileSync(path.join(daemonDir, "cli_" + port + ".json"), JSON.stringify({
      pid: process.pid, httpPort: port, httpsPort: 0, lsVersion: "1.6.4", csrfToken, subclientType: "cli"
    }));
  });
  process.on("SIGTERM", () => {
    try { fs.unlinkSync(srvJson); } catch {}
    srv.close(() => process.exit(0));
  });
}
`,
      { mode: 0o700 },
    );

    const mockServer = new MockHubServer();
    await mockServer.start();
    const env = { PATH: process.env.PATH ?? "", HOME: homeDir, ORBIS_AGY_ENTRY: fakeCli };
    try {
      // 1. Rejects ORBIS_AGY_TRANSPORT=acp and non-OAuth user configs with zero ACP fallback.
      const signal = new AbortController().signal;
      await expect(
        openAgyBackend(stateDir, signal, {
          auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
          env: { ...env, ORBIS_AGY_TRANSPORT: "acp" },
        }),
      ).rejects.toThrow("已移除 ACP");
      await expect(
        openAgyBackend(stateDir, signal, {
          auth: { authMethod: "gemini-api-key", apiKey: "valid-key-12345678", gcpProject: "", gcpLocation: "" },
          env,
        }),
      ).rejects.toThrow("仅支持 Google 账号");

      // 2. Default openAgyBackend launches `agy server start`, writes `sharedServer: "auto-start"`, and preserves cli-server across stop()!
      const sharedConn = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env,
      });
      expect("owner" in sharedConn && sharedConn.owner).toBe("shared");
      const daemonPid = sharedConn.pid!;
      expect(daemonPid).toBeGreaterThan(0);

      await ensureAgySharedServerSettings(cliDir, workspace);
      const savedSettings = JSON.parse(await readFile(join(cliDir, "settings.json"), "utf8")) as Record<string, unknown>;
      expect(savedSettings.colorScheme).toBe("tokyo night");
      expect(savedSettings.sharedServer).toBe("auto-start");
      expect(savedSettings.trustedWorkspaces).toEqual(expect.arrayContaining(["/existing/ws", workspace]));

      await sharedConn.stop();
      // Stopping Orbis Host connection must NOT kill the shared cli-server daemon!
      expect(() => process.kill(daemonPid, 0)).not.toThrow();

      // Re-attaching reuses the exact same running cli-server PID!
      const reattached = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env,
      });
      expect(reattached.pid).toBe(daemonPid);
      expect(await readAgyCliServerSshAuthMode(stateDir, cliDir, env)).toBe(false);
      await reattached.stop();

      // Switching Google account in Orbis while OS Keyring still holds tui@example.com:
      // must reject the running tui@example.com daemon, relaunch with SSH_CONNECTION=1 on switched@example.com,
      // and removing the last personal account must also purge antigravity-oauth-token-unified (zero zombie resurrection)!
      const makeSwitchJwt = (sub: string, email: string) => {
        const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
        const body = Buffer.from(
          JSON.stringify({ iss: "https://accounts.google.com", sub, email, email_verified: true }),
        ).toString("base64url");
        return `${hdr}.${body}.sig`;
      };
      const defaultProfile = agyProfile(stateDir, "oauth-personal");
      await mkdir(join(defaultProfile.geminiDir, defaultProfile.appDataDir), { recursive: true, mode: 0o700 });
      await writeFile(
        agyAcpTokenPath(defaultProfile),
        JSON.stringify({
          auth_method: "consumer",
          unified: true,
          id_token_email: "switched@example.com",
          id_token: makeSwitchJwt("sub-switched", "switched@example.com"),
          token: {
            access_token: "switched-access-tok",
            refresh_token: "switched-refresh-tok",
            expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        }),
        { mode: 0o600 },
      );
      const acctMgr = new AgyAccountManager(stateDir, Date.now, undefined, { userCliDir: cliDir });
      const savedSwitched = await acctMgr.savePersonalFromProfile(defaultProfile.geminiDir, defaultProfile.appDataDir, {
        activate: true,
      });
      expect(savedSwitched.account.email).toBe("switched@example.com");

      const switchedConn = await openAgyBackend(stateDir, signal, {
        auth: { authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" },
        env,
      });
      expect(switchedConn.pid).not.toBe(daemonPid);
      expect(await readAgyCliServerSshAuthMode(stateDir, cliDir, env)).toBe(true);
      await switchedConn.stop();
      await stopAgyCliServer({ cli: { command: process.execPath, prefixArgs: [fakeCli] }, env, cliDir });

      await acctMgr.remove(savedSwitched.account.id);
      expect(await acctMgr.adoptLegacy(undefined, false)).toEqual([]);

      // 3. Process parser & targeted closer accurately distinguish interactive TUIs from server/hub/acp processes!
      const targetUuid = "11111111-2222-4333-8444-555555555555";
      const otherUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const macSample = [
        ` 4101 ttys001  Mon Dec 26 10:00:00 2026 /Users/u/.local/bin/agy --server --resume ${targetUuid}`,
        ` 4102 ttys002  Mon Dec 26 10:01:00 2026 agy -i "hello"`,
        ` 4103 ??       Mon Dec 26 10:00:00 2026 agy server run`,
        ` 4104 ttys003  Mon Dec 26 10:02:00 2026 agy --hub --hub-port 4400`,
        ` 4105 ttys004  Mon Dec 26 10:03:00 2026 agy -r ${otherUuid}`,
      ].join("\n");
      const parsedMac = parseMacAgyTerminalTuis(macSample);
      expect(parsedMac.map(p => ({ pid: p.pid, sessionId: p.sessionId }))).toEqual([
        { pid: 4101, sessionId: targetUuid },
        { pid: 4102, sessionId: undefined },
        { pid: 4105, sessionId: otherUuid },
      ]);
      const parsedWin = parseWindowsAgyTerminalTuis(
        JSON.stringify([
          { ProcessId: 5101, CreationDate: "t1", CommandLine: `"C:\\agy\\agy.exe" --server --resume=${targetUuid}` },
          { ProcessId: 5102, CreationDate: "t2", CommandLine: `"C:\\agy\\agy.exe" server start` },
        ]),
      );
      expect(parsedWin).toEqual([expect.objectContaining({ pid: 5101, sessionId: targetUuid })]);

      const killedPids: number[] = [];
      let liveTuis = [...parsedMac];
      const closed = await closeAgyTerminalTuisForSession(targetUuid, {
        list: async () => liveTuis,
        signal: pid => {
          killedPids.push(pid);
          liveTuis = liveTuis.filter(item => item.pid !== pid);
        },
        wait: async () => {},
      });
      expect(closed).toBe(true);
      expect(killedPids).toEqual([4101]);

      // 4. Bidirectional live sync: passive auto-attach from Terminal TUI (even on fast idle turns) + active TUI spawn & RUNTIME_CLOSE_CAPABILITY!
      const openedWindows: Array<{ sessionId?: string; cwd: string }> = [];
      const openWindowIds = new Set<string>();
      const closedWindowIds: string[] = [];
      const rpcClient = new AgyHubClient({ origin: mockServer.origin, token: "csrf-fixture-token" });
      const bidiConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "shared",
        client: rpcClient,
        workspaces: new AgyHubWorkspaceTracker(rpcClient),
        origin: mockServer.origin,
        pid: 8801,
        mintBootstrapUrl: async () => mockServer.origin,
        openTerminalWindow: async ({ sessionId, cwd }) => {
          openedWindows.push({ ...(sessionId ? { sessionId } : {}), cwd });
          if (sessionId) openWindowIds.add(sessionId);
        },
        hasTerminalWindow: async nativeId => openWindowIds.has(nativeId),
        closeTerminalWindows: async nativeId => {
          const had = openWindowIds.delete(nativeId);
          if (had) closedWindowIds.push(nativeId);
          return had;
        },
        stop: async () => rpcClient.close(),
      };
      const runtime = new AgyRuntime(async () => bidiConn, "host-bidi");
      const events: RuntimeEvent[] = [];
      runtime.setEventSink(ev => events.push(ev));
      await runtime.start();
      await vi.waitFor(() => expect(mockServer.summarySubscribers.size).toBeGreaterThan(0));

      // Simulate non-resident historical summary delivered via JetboxSubscribeToSummaries (absent from GetAllCascadeTrajectories):
      const nonResidentId = "11111111-2222-4333-8444-555555555555";
      mockServer.pushSummaryDelta({
        updates: {
          [nonResidentId]: {
            summary: "Historical Non-Resident CLI Session",
            stepCount: 8,
            status: "CASCADE_RUN_STATUS_IDLE",
            lastModifiedTime: "2026-11-20T10:00:00.000Z",
            createdTime: "2026-11-20T09:50:00.000Z",
            workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(workspace).href }],
            annotations: { archived: false },
          },
        },
      });

      // Simulate user typing bare `agy` in Terminal using Claude Sonnet 5.5 (Medium) and completing a fast 1-turn exchange:
      const tuiConvId = "22222222-3333-4444-8555-666666666666";
      mockServer.stepsByCascade.set(tuiConvId, [
        { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { items: [{ text: "From Terminal TUI" }] } },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { generatorModel: "MODEL_PLACEHOLDER_M601" },
          plannerResponse: { response: "Live synced to phone!" },
        },
      ]);
      const summaryNow = new Date().toISOString();
      mockServer.trajectories.set(tuiConvId, {
        summary: "From Terminal TUI",
        stepCount: 2,
        status: "CASCADE_RUN_STATUS_IDLE",
        lastModifiedTime: summaryNow,
        createdTime: summaryNow,
        // agy 1.6.4 emits workspace objects rather than bare URI strings.
        workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(workspace).href }],
        annotations: { archived: false },
      });
      mockServer.pushSummaryDelta({
        updates: {
          [tuiConvId]: mockServer.trajectories.get(tuiConvId),
        },
      });

      // Phone automatically attaches `agy:<tuiConvId>` WITHOUT spawning a duplicate Terminal window,
      // adopts Terminal TUI's active model + thinking (`claude-sonnet-5-5` / `medium`),
      // AND re-activating that already-active TUI session also keeps `openedWindows` empty!
      await vi.waitFor(() =>
        expect(
          runtime
            .directoryEntries()
            .some(
              r =>
                r.runtimeId === `agy:${tuiConvId}` &&
                r.cwd === workspace &&
                r.modelSelection?.model === "claude-sonnet-5-5" &&
                r.modelSelection?.thinking === "medium",
            ),
        ).toBe(true),
      );
      // Force an RPC catalog refresh (e.g. via setArchived lookup miss) and verify non-resident summaries are NOT wiped out!
      await expect(runtime.setArchived("agy:99999999-9999-4999-8999-999999999999", true)).rejects.toThrow();
      const postRefreshCatalog = await runtime.catalog(false);
      expect(postRefreshCatalog.some(r => r.sessionId === `agy:${nonResidentId}` && r.cwd === workspace)).toBe(true);
      expect(parseAgyWorkspaceUris([
        pathToFileURL(workspace).href,
        { workspaceFolderAbsoluteUri: pathToFileURL(join(workspace, "app")).href },
        { gitRootAbsoluteUri: pathToFileURL(join(workspace, "repo")).href },
      ])).toEqual([workspace, join(workspace, "app"), join(workspace, "repo")]);
      expect(openedWindows).toEqual([]);
      const reactivatedTui = await runtime.activate(
        { type: "resume", sessionId: `agy:${tuiConvId}` },
        hasDesktopSession() ? { spawnMode: "tui" } : { spawnMode: "headless" },
      );
      expect(reactivatedTui).toEqual({ sessionId: `agy:${tuiConvId}`, spawnMode: "tui" });
      expect(openedWindows).toEqual([]);

      // Capabilities advertise RUNTIME_CLOSE_CAPABILITY ("orbis-close") matching iOS/Android/HostService terminal TUI close contract!
      const capEvent = [...events]
        .reverse()
        .find((e): e is Extract<RuntimeEvent, { type: "runtime.capabilities" }> => e.type === "runtime.capabilities");
      const closeCmd = capEvent?.capabilities.commands.find(c => c.name === RUNTIME_CLOSE_CAPABILITY);
      expect(closeCmd?.closeGeneration).toBeTruthy();

      // Closing a phone-activated session closes its tracked Terminal TUI window!
      const phoneCreated = await runtime.activate(
        { type: "new", cwd: workspace },
        hasDesktopSession() ? { spawnMode: "tui" } : { spawnMode: "headless" },
      );
      const phoneSessionId = phoneCreated.sessionId!;
      const phoneNativeId = phoneSessionId.slice(4);
      if (hasDesktopSession()) {
        expect(phoneCreated.spawnMode).toBe("tui");
        expect(openedWindows).toEqual([{ sessionId: phoneNativeId, cwd: workspace }]);
      }
      runtime.dispatchCommand(phoneSessionId, "cmd-close-phone", {
        type: "session.close",
        sessionId: phoneSessionId,
        confirmed: true,
      });
      await vi.waitFor(() =>
        expect(runtime.directoryEntries().some(r => r.runtimeId === phoneSessionId)).toBe(false),
      );
      if (hasDesktopSession()) {
        expect(closedWindowIds).toContain(phoneNativeId);
      }

      await runtime.stop();
    } finally {
      await stopAgyCliServer({ cli: { command: process.execPath, prefixArgs: [fakeCli] }, env, cliDir }).catch(() => {});
      await mockServer.stop();
      await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  // Regression: in-flight tool steps, streaming planner responses, and out-of-order parallel tool waves
  // must stay behind the monotone live frontier instead of prematurely mutating canonical entries and
  // rotating sourceEpoch on every tool call.
  it("holds in-flight tools and parallel waves in liveMessages and advances canonically with zero sourceEpoch rotations", async () => {
    // 1. Pure projection unit check: parallel wave [s2 RUNNING, s3 DONE, s4 PENDING] all stay in liveMessages
    // until s2 finishes, then s2+s3 commit together in order while s4 stays live; idle flushes all remaining.
    const stepMap = new Map<number, Record<string, unknown>>([
      [0, { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { items: [{ text: "Fix layout" }] } }],
      [1, { type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", plannerResponse: { thinking: "Plan", response: "Checking files" } }],
      [2, { type: "CORTEX_STEP_TYPE_RUN_COMMAND", status: "CORTEX_STEP_STATUS_RUNNING", runCommand: { commandLine: "npm test" } }],
      [3, { type: "CORTEX_STEP_TYPE_VIEW_FILE", status: "CORTEX_STEP_STATUS_DONE", viewFile: { absolutePathUri: "file:///a.ts", content: "ok" } }],
      [4, { type: "CORTEX_STEP_TYPE_GREP_SEARCH", status: "CORTEX_STEP_STATUS_PENDING", grepSearch: { query: "foo" } }],
    ]);
    const wave1 = projectAgyHubSteps({
      stepsByIndex: stepMap,
      sessionId: "agy:s1",
      hostId: "host-1",
      cascadeRunning: true,
      toolContentReadable: true,
    });
    expect(wave1.entries.map(e => e.entryId)).toEqual([
      "agy-hub-entry:s0:u",
      "agy-hub-entry:s1:th:0",
      "agy-hub-entry:s1:a:0",
    ]);
    expect(wave1.liveMessages.map(m => [m.stepIndex, m.kind, m.message.toolSummary?.phase, m.message.toolSummary?.entryId])).toEqual([
      [2, "tool", "running", undefined],
      [3, "tool", "finished", undefined],
      [4, "tool", "started", undefined],
    ]);
    // Tools remain readable via ToolContentReader even while held in liveMessages.
    expect(wave1.tools.size).toBe(3);

    stepMap.set(2, {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_DONE",
      runCommand: { commandLine: "npm test", exitCode: 0, stdoutOutput: "PASS" },
    });
    const wave2 = projectAgyHubSteps({
      stepsByIndex: stepMap,
      sessionId: "agy:s1",
      hostId: "host-1",
      cascadeRunning: true,
      toolContentReadable: true,
    });
    expect(wave2.entries.map(e => e.entryId)).toEqual([
      "agy-hub-entry:s0:u",
      "agy-hub-entry:s1:th:0",
      "agy-hub-entry:s1:a:0",
      "agy-hub-entry:s2:tool",
      "agy-hub-entry:s3:tool",
    ]);
    expect(wave2.liveMessages.map(m => [m.stepIndex, m.kind])).toEqual([[4, "tool"]]);

    // Idle flush commits even a dangling pending step cleanly.
    const flushed = projectAgyHubSteps({
      stepsByIndex: stepMap,
      sessionId: "agy:s1",
      hostId: "host-1",
      cascadeRunning: false,
      toolContentReadable: true,
    });
    expect(flushed.liveMessages).toEqual([]);
    expect(flushed.entries.map(e => e.entryId)).toContain("agy-hub-entry:s4:tool");

    // 2. End-to-end AgyRuntime check across 70+ sequential/parallel tool calls with interleaved commentary:
    // sourceEpoch must stay strictly constant (1 epoch, 0 ready=false resets) and a single folded preview
    // must keep the user prompt and fold all 70+ tools into 1 span.
    const server = new MockHubServer();
    await server.start();
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-hub-frontier-"));
    const workspace = join(root, "ws");
    const stateDir = join(root, "state");
    await mkdir(workspace, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    try {
      const client = new AgyHubClient({ origin: server.origin, token: "csrf-fixture-token" });
      const hubConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "orbis",
        client,
        workspaces: new AgyHubWorkspaceTracker(client),
        origin: server.origin,
        pid: 9012,
        mintBootstrapUrl: () => client.mintBootstrapUrl(),
        stop: async () => client.close(),
      };
      const runtime = new AgyRuntime(async () => hubConn, "host-frontier");
      const toolStore = await ToolContentStore.create({ directory: stateDir, producerId: "agy-frontier" });
      runtime.setToolContentStore(toolStore, "host-frontier");

      const events: RuntimeEvent[] = [];
      const observedEpochs = new Set<string>();
      const unknownResetPatches: { seq: number; epoch: string; head: string | null; prevPatchEntries: number }[] = [];
      let lastPatchEntries = 0;
      runtime.setEventSink(event => {
        RuntimeEventSchema.parse(event);
        events.push(event);
        if (event.type === "session.patch") {
          observedEpochs.add(event.source.epoch);
          if (!event.source.ready) {
            unknownResetPatches.push({
              seq: event.source.seq,
              epoch: event.source.epoch,
              head: event.head.leafId,
              prevPatchEntries: lastPatchEntries,
            });
          } else {
            lastPatchEntries = event.entries?.length ?? 0;
          }
        }
      });

      await runtime.start();
      const activated = await runtime.activate({ type: "new", cwd: workspace });
      const sessionId = activated.sessionId!;
      expect(sessionId).toBeTruthy();
      const nativeId = sessionId.slice(4);
      await vi.waitFor(() => expect((server.stateSubscribers.get(nativeId)?.size ?? 0) > 0).toBe(true));

      const pushSteps = (
        indices: number[],
        steps: Record<string, unknown>[],
        totalLength: number,
        running = true,
      ) => {
        server.pushStateUpdate(nativeId, {
          conversationId: nativeId,
          trajectoryId: nativeId,
          status: running ? "CASCADE_RUN_STATUS_RUNNING" : "CASCADE_RUN_STATUS_IDLE",
          fullyIdle: !running,
          mainTrajectoryUpdate: {
            stepsUpdate: { indices, steps, totalLength },
          },
        });
      };

      pushSteps(
        [0],
        [{ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", userInput: { items: [{ text: "Optimize native sheet" }] } }],
        1,
        true,
      );

      let nextIdx = 1;
      for (let i = 0; i < 40; i++) {
        const plannerIdx = nextIdx++;
        const toolA = nextIdx++;
        const toolB = nextIdx++;
        // Streaming planner thinking + commentary text while GENERATING -> DONE
        pushSteps(
          [plannerIdx],
          [{
            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
            status: "CORTEX_STEP_STATUS_GENERATING",
            metadata: { createdAt: 1798300000000 + plannerIdx * 1000 },
            plannerResponse: { thinking: `Thinking round ${i}`, response: `iOS Simulator check ${i}` },
          }],
          plannerIdx + 1,
          true,
        );
        pushSteps(
          [plannerIdx, toolA, toolB],
          [
            {
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: { createdAt: 1798300000000 + plannerIdx * 1000, completedAt: 1798300000000 + plannerIdx * 1000 + 200 },
              plannerResponse: { thinking: `Thinking round ${i}`, response: `iOS Simulator check ${i}` },
            },
            {
              type: "CORTEX_STEP_TYPE_RUN_COMMAND",
              status: "CORTEX_STEP_STATUS_RUNNING",
              metadata: { createdAt: 1798300000000 + toolA * 1000 },
              runCommand: { commandLine: `echo run-${i}`, stdoutOutput: "partial" },
            },
            {
              type: "CORTEX_STEP_TYPE_VIEW_FILE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: { createdAt: 1798300000000 + toolB * 1000, completedAt: 1798300000000 + toolB * 1000 + 80 },
              viewFile: { absolutePathUri: `file://${workspace}/f${i}.ts`, content: "const ok = 1;" },
            },
          ],
          toolB + 1,
          true,
        );

        // Verify live tool snapshot on round 0: toolA (running) & toolB (behind toolA) live in `live.messages`.
        if (i === 0) {
          await vi.waitFor(() => {
            const syncBefore = events.length;
            runtime.dispatchCommand(sessionId, "cmd-live-check", {
              type: "session.sync",
              sessionId,
              syncId: "sync-live-check",
              range: "preview",
              maxEntries: 30,
            });
            const snap = events
              .slice(syncBefore)
              .find((e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> => e.type === "session.snapshot" && e.syncId === "sync-live-check");
            expect(snap?.live?.messages.some(m => m.message.role === "tool" && m.message.toolSummary?.phase === "running")).toBe(true);
            expect(snap?.entries.some(e => e.entryId === `agy-hub-entry:s${toolA}:tool`)).toBe(false);
            expect(snap?.entries.some(e => e.entryId === `agy-hub-entry:s${toolB}:tool`)).toBe(false);
          });
        }

        // Complete toolA -> both toolA and toolB advance cleanly into canonical entries!
        pushSteps(
          [toolA],
          [{
            type: "CORTEX_STEP_TYPE_RUN_COMMAND",
            status: "CORTEX_STEP_STATUS_DONE",
            metadata: { createdAt: 1798300000000 + toolA * 1000, completedAt: 1798300000000 + toolA * 1000 + 150 },
            runCommand: { commandLine: `echo run-${i}`, exitCode: 0, stdoutOutput: `done-${i}` },
          }],
          toolB + 1,
          true,
        );
      }

      const finalIdx = nextIdx++;
      pushSteps(
        [finalIdx],
        [{
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { createdAt: 1798300500000, completedAt: 1798300500500 },
          plannerResponse: { response: "原生模式应用上拉栏已优化完成。" },
        }],
        finalIdx + 1,
        false,
      );

      await vi.waitFor(() => {
        const before = events.length;
        runtime.dispatchCommand(sessionId, "cmd-fold-final", {
          type: "session.sync",
          sessionId,
          syncId: `sync-fold-final-${before}`,
          range: "preview",
          maxEntries: 30,
          processFold: "fold",
        });
        const snap = events
          .slice(before)
          .find((e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> => e.type === "session.snapshot" && e.syncId === `sync-fold-final-${before}`);
        expect(snap?.entries.some(e => e.entryId === `agy-hub-entry:s${finalIdx}:a:0`)).toBe(true);
        // Entire 80-tool turn with 40 interleaved commentaries collapses into 1 span and keeps the user prompt!
        expect(snap?.entries.some(e => e.entryId === "agy-hub-entry:s0:u")).toBe(true);
        expect(snap?.complete).toBe(true);
        expect(snap?.hasOlder).toBe(false);
        expect(snap?.foldedSpans).toHaveLength(1);
        expect(snap?.foldedSpans?.[0]?.toolCount).toBe(79); // 80 tools minus anchor bookend
      });

      expect(unknownResetPatches).toEqual([]);
      expect(observedEpochs.size).toBe(1);

      await runtime.stop();
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("retains CORTEX_STEP_STATUS_CLEARED history for upward paging, protects cleared user bindings, and loads evicted tool outputs on-demand from brain disk", async () => {
    const server = new MockHubServer();
    await server.start();
    const root = await mkdtemp(join(tmpdir(), "orbis-agy-cleared-"));
    const workspace = join(root, "ws");
    const stateDir = join(root, "state");
    const brainDir = join(root, "brain");
    const nativeId = "cleared-conv-1";
    const sessionId = `agy:${nativeId}`;
    await mkdir(workspace, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const sysGenDir = join(brainDir, nativeId, ".system_generated");
    await mkdir(join(sysGenDir, "steps", "3"), { recursive: true });
    await mkdir(join(sysGenDir, "steps", "9"), { recursive: true });
    await mkdir(join(sysGenDir, "logs"), { recursive: true });

    const readmeUri = pathToFileURL(join(workspace, "AGENTS.override.md")).href;
    const ktUri = pathToFileURL(join(workspace, "RemoteDesktop.kt")).href;
    const swiftUri = pathToFileURL(join(workspace, "StageModels.swift")).href;
    const manageOutPath = join(sysGenDir, "steps", "9", "output.txt");
    const manageOutUri = pathToFileURL(manageOutPath).href;
    const outsideSecretPath = join(root, "outside-secret.txt");
    await writeFile(outsideSecretPath, "TOP_SECRET_DO_NOT_READ", "utf8");
    const outsideUri = pathToFileURL(outsideSecretPath).href;

    await writeFile(
      join(sysGenDir, "steps", "3", "output.txt"),
      "Command exited with code 127.\n\nCommand output:\nzsh:1: operation not permitted: rg\n",
      "utf8",
    );
    await writeFile(manageOutPath, "Task task-1092 finished: 9/9 iOS Simulator P2P scenarios passed.\n", "utf8");
    await writeFile(
      join(sysGenDir, "logs", "transcript_full.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: "continue" }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-12-30T22:52:25+08:00\nCompleted At: 2026-12-30T22:52:26+08:00\nShowing lines 1-59 of 59\n1: # Orbis Local Override\n",
        }),
        JSON.stringify({
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          exit_code: 127,
          content: "Created At: 2026-12-30T22:52:26+08:00\nCompleted At: 2026-12-30T22:52:28+08:00\nshort fallback",
        }),
        JSON.stringify({
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-12-31T02:05:08+08:00\nCompleted At: 2026-12-31T02:05:56+08:00\nApplied 25 edits in RemoteDesktop.kt (+186/-48 lines).",
        }),
        JSON.stringify({
          step_index: 8,
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-12-31T02:06:06+08:00\nCompleted At: 2026-12-31T02:07:13+08:00\nAdded 24 lines to StageModels.swift.",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const initialSteps: Record<string, unknown>[] = [
      {
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { createdAt: "2026-12-30T14:52:15Z" },
        userInput: { items: [{ text: "continue" }] },
      },
      {
        type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { createdAt: "2026-12-30T14:52:16Z", completedAt: "2026-12-30T14:52:20Z" },
        plannerResponse: { providerAssignedMessageId: "evicted-thinking-only" },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { toolCall: { id: "call_read", name: "read_file" } },
        generic: {
          result: {
            stepRenderInfo: {
              titlePrefix: "Analyzed",
              titleParts: [{ file: { uri: readmeUri, startLine: 1, endLine: 59 } }],
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { toolCall: { id: "call_cmd", name: "run_command" } },
        generic: {
          result: {
            stepRenderInfo: {
              titlePrefix: "Ran",
              titleParts: [{ text: "search native mode" }, { text: "· Exited with code 127" }],
              contentBlocks: [
                {
                  terminal: {
                    command: "rg -n VideoToolbox packages",
                    cwd: workspace,
                    exitCode: 127,
                    output: "zsh:1: operation not permitted: rg\r\n",
                  },
                },
              ],
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { toolCall: { id: "call_edit", name: "edit_file" } },
        generic: {
          result: {
            stepRenderInfo: {
              titlePrefix: "Edited",
              titleParts: [
                { file: { uri: ktUri } },
                { fileDiff: { uri: ktUri, diffStats: { additions: 186, deletions: 48 } } },
              ],
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { toolCall: { id: "call_hidden_steps", name: "update_steps" } },
        generic: {
          result: {
            stepRenderInfo: {
              title: "Checklist update",
              markdown: "- [x] Step 1",
              hidden: true,
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { createdAt: "2026-12-30T15:00:00Z", completedAt: "2026-12-30T15:00:05Z" },
        plannerResponse: { response: "第一轮根因分析：Mac 原生模式快滑糊源自在帧率与码率分配模型错位。" },
      },
      {
        type: "CORTEX_STEP_TYPE_USER_INPUT",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { createdAt: "2026-12-30T18:00:00Z" },
        userInput: { items: [{ text: "继续修复并跑完双端回归" }] },
      },
      {
        type: "CORTEX_STEP_TYPE_CODE_ACTION",
        status: "CORTEX_STEP_STATUS_DONE",
        codeAction: {
          actionSpec: { command: { isEdit: true, file: { absoluteUri: swiftUri } } },
          diffStats: { additions: 24 },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { toolCall: { id: "call_task", name: "manage_task" } },
        generic: {
          result: {
            fullOutputUri: manageOutUri,
            payload: { action: "status", taskIds: ["task-1092"] },
            stepRenderInfo: {
              titlePrefix: "Checked task",
              titleParts: [{ text: "Run iOS Simulator P2P gate" }],
              contentBlocks: [{ markdown: "**Status**: RUNNING" }],
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_GENERIC",
        status: "CORTEX_STEP_STATUS_CLEARED",
        metadata: { toolCall: { id: "call_escape", name: "read_file" } },
        generic: {
          result: {
            fullOutputUri: outsideUri,
            stepRenderInfo: {
              titleParts: [{ text: "escape attempt" }],
            },
          },
        },
      },
      {
        type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
        status: "CORTEX_STEP_STATUS_DONE",
        metadata: { createdAt: "2026-12-30T18:25:00Z", completedAt: "2026-12-30T18:25:10Z" },
        plannerResponse: { response: "已完成全链路重构与热更新。" },
      },
    ];

    server.trajectories.set(nativeId, {
      summary: "Explain macOS native scrolling blur issue",
      stepCount: initialSteps.length,
      status: "CASCADE_RUN_STATUS_IDLE",
      workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(workspace).href }],
      annotations: { title: "Explain macOS native scrolling blur issue", archived: false },
    });
    server.stepsByCascade.set(nativeId, initialSteps);

    try {
      const client = new AgyHubClient({ origin: server.origin, token: "csrf-fixture-token" });
      const hubConn: AgyHubServiceConnection = {
        transport: "hub",
        owner: "shared",
        client,
        workspaces: new AgyHubWorkspaceTracker(client),
        origin: server.origin,
        pid: 9033,
        brainDir,
        mintBootstrapUrl: () => client.mintBootstrapUrl(),
        stop: async () => client.close(),
      };
      const runtime = new AgyRuntime(async () => hubConn, "host-cleared");
      const toolStore = await ToolContentStore.create({ directory: stateDir, producerId: "agy-cleared" });
      runtime.setToolContentStore(toolStore, "host-cleared");

      const events: RuntimeEvent[] = [];
      runtime.setEventSink(ev => {
        RuntimeEventSchema.parse(ev);
        events.push(ev);
      });

      await runtime.start();
      await runtime.activate({ type: "resume", sessionId }, { spawnMode: "headless" });
      await vi.waitFor(() => expect((server.stateSubscribers.get(nativeId)?.size ?? 0) > 0).toBe(true));

      // 1. Preview sync with maxEntries=4 leaves hasOlder=true, and paging upward with beforeEntryId reaches step 0!
      const previewStart = events.length;
      runtime.dispatchCommand(sessionId, "cmd-preview-cleared", {
        type: "session.sync",
        sessionId,
        syncId: "sync-preview-cleared",
        range: "preview",
        maxEntries: 4,
      });
      const previewSnap = events
        .slice(previewStart)
        .find(
          (e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> =>
            e.type === "session.snapshot" && e.syncId === "sync-preview-cleared",
        )!;
      expect(previewSnap).toBeDefined();
      expect(previewSnap.hasOlder).toBe(true);
      expect(previewSnap.entries[0]?.parentId).not.toBeNull();

      const pageStart = events.length;
      runtime.dispatchCommand(sessionId, "cmd-older-cleared", {
        type: "session.sync",
        sessionId,
        syncId: "sync-older-cleared",
        range: "history",
        beforeEntryId: previewSnap.entries[0]!.entryId,
        maxEntries: 20,
      });
      const olderSnap = events
        .slice(pageStart)
        .find(
          (e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> =>
            e.type === "session.snapshot" && e.syncId === "sync-older-cleared",
        )!;
      expect(olderSnap).toBeDefined();
      expect(olderSnap.hasOlder).toBe(false);
      expect(olderSnap.entries[0]?.entryId).toBe("agy-hub-entry:s0:u");
      expect(olderSnap.entries[0]?.parentId).toBeNull();
      // Hidden update_steps (step 5) must NOT appear as a bogus tool entry!
      expect(olderSnap.entries.some(e => e.entryId === "agy-hub-entry:s5:tool")).toBe(false);
      // Cleared assistant reply (step 6) IS preserved!
      expect(olderSnap.entries.some(e => e.entryId === "agy-hub-entry:s6:a:0")).toBe(true);

      // 2. stepRenderInfo summaries & synthesized args on CLEARED steps + PROD_UI CODE_ACTION command.file path:
      const s2Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s2:tool");
      const s2Summary = (s2Entry?.data.message as ChatMessage).toolSummary!;
      expect(s2Summary.toolName).toBe("read_file");
      expect(s2Summary.inputSummary?.text).toBe(join(workspace, "AGENTS.override.md"));
      expect(s2Summary.resultSummary).toBeUndefined(); // must NOT dump raw {"stepRenderInfo":...} JSON!

      const s3Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s3:tool");
      const s3Summary = (s3Entry?.data.message as ChatMessage).toolSummary!;
      expect(s3Summary.toolName).toBe("run_command");
      expect(s3Summary.inputSummary?.text).toBe("rg -n VideoToolbox packages");
      expect(s3Summary.exitCode).toBe(127);
      expect(s3Summary.isError).toBe(true);

      const s4Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s4:tool");
      const s4Summary = (s4Entry?.data.message as ChatMessage).toolSummary!;
      expect(s4Summary.toolName).toBe("edit_file");
      expect(s4Summary.inputSummary?.text).toBe(join(workspace, "RemoteDesktop.kt"));
      expect(s4Summary.resultSummary?.text).toBe("+186 / -48");

      const s8Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s8:tool");
      const s8Summary = (s8Entry?.data.message as ChatMessage).toolSummary!;
      expect(s8Summary.inputSummary?.text).toBe(join(workspace, "StageModels.swift"));
      expect(s8Summary.resultSummary?.text).toBe("+24 / -0");

      // 3. On-demand toolContents.read loads CLEARED outputs from transcript_full.jsonl (step 2 & 4)
      //    and steps/<idx>/output.txt (step 3 & DONE fullOutputUri step 9), and blocks outside-session URIs (step 10)!
      const readToolPart = (tool: typeof s2Summary.tool, part: "arguments" | "output") =>
        runtime.toolContents.read("dev-1", {
          type: "session.tool.content.read",
          requestId: `req-${tool.toolCallId}-${part}`,
          runtimeId: sessionId,
          viewerId: "viewer-1",
          locator: { projectionVersion: 1, tool, part },
          read: null,
          offset: 0,
          maxBytes: 16 * 1024,
        });

      const s2Args = await readToolPart(s2Summary.tool, "arguments");
      expect(JSON.parse(s2Args.text)).toEqual({
        path: join(workspace, "AGENTS.override.md"),
        startLine: 1,
        endLine: 59,
      });
      const s2Out = await readToolPart(s2Summary.tool, "output");
      expect(s2Out.text).toBe("Showing lines 1-59 of 59\n1: # Orbis Local Override\n");

      const s3Out = await readToolPart(s3Summary.tool, "output");
      expect(s3Out.text).toContain("Command exited with code 127.");

      const s4Out = await readToolPart(s4Summary.tool, "output");
      expect(s4Out.text).toBe("Applied 25 edits in RemoteDesktop.kt (+186/-48 lines).");

      const s8Out = await readToolPart(s8Summary.tool, "output");
      expect(s8Out.text).toBe("Added 24 lines to StageModels.swift.");

      const s9Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s9:tool");
      const s9Summary = (s9Entry?.data.message as ChatMessage).toolSummary!;
      const s9Out = await readToolPart(s9Summary.tool, "output");
      expect(s9Out.text).toBe("Task task-1092 finished: 9/9 iOS Simulator P2P scenarios passed.\n");

      const s10Entry = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s10:tool");
      const s10Summary = (s10Entry?.data.message as ChatMessage).toolSummary!;
      await expect(readToolPart(s10Summary.tool, "output")).rejects.toMatchObject({ reason: "content_unavailable" });

      // 4. Sending a new "continue" prompt must NOT hijack CLEARED historical step 0's messageId!
      runtime.dispatchCommand(sessionId, "cmd-new-continue", {
        type: "user_message",
        messageId: "msg-after-cleared",
        text: "continue",
      });
      await vi.waitFor(() =>
        expect(
          server.calls.some(c => c.method === "SendUserCascadeMessage" && c.body.clientMessageId === "msg-after-cleared"),
        ).toBe(true),
      );
      server.pushStateUpdate(nativeId, {
        conversationId: nativeId,
        trajectoryId: nativeId,
        status: "CASCADE_RUN_STATUS_IDLE",
        fullyIdle: true,
        mainTrajectoryUpdate: {
          stepsUpdate: {
            indices: [0],
            totalLength: initialSteps.length,
            steps: [initialSteps[0]!],
          },
        },
      });
      const step0After = await runtime.readSessionEntry(sessionId, sessionId, "agy-hub-entry:s0:u");
      expect((step0After?.data.message as ChatMessage).messageId).toBe("agy-hub-msg:s0:u:0");

      await runtime.stop();
      await toolStore.dispose();
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
