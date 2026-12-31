import { createServer, type Server } from "node:http";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_FEATURE_AGY_DESKTOP,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  type ChatMessage,
  type InteractionRequest,
  type RuntimeEvent,
} from "@orbis/protocol";
import { ToolContentStore } from "@orbis/runtime-bridge";
import {
  AgyDesktopPluginConflictError,
  inferAppPathFromAgentApiWrapper,
  installOrUpdateAgyDesktopPlugin,
  resolveAgyDesktopPaths,
} from "./agy-desktop-plugin.js";
import {
  decodeAgyWorkspaceUri,
  findAgyDesktopCatalogRecordFromDb,
  parseAgyConversationAnnotationText,
  patchAgyConversationAnnotationText,
  readAgyConversationAnnotation,
  readAgyDesktopCatalogFromDb,
  writeAgyConversationAnnotationArchived,
} from "./agy-desktop-catalog.js";
import {
  AgyDesktopTranscriptReader,
  agyDesktopToolPartContent,
  projectAgyDesktopTranscriptText,
  readAgyDesktopToolPartFromTranscript,
  readAndProjectAgyDesktopTranscript,
} from "./agy-desktop-transcript.js";
import {
  AGY_DESKTOP_NATIVE_APPROVAL,
  AgyDesktopRuntime,
  formatAgyDesktopSidecarError,
  parseDesktopNativeApprovalMode,
  parseDesktopPermissionPreset,
} from "./agy-desktop-runtime.js";
import { AGY_APPROVAL_SETTING } from "./agy-permissions.js";
import { allowsAgent, deviceAgentView } from "./device-agent-visibility.js";

const execFileAsync = promisify(execFile);

async function waitFor<T, U extends T>(fn: () => T | Promise<T>, predicate: (val: T) => val is U, timeoutMs?: number): Promise<U>;
async function waitFor<T>(fn: () => T | Promise<T>, predicate: (val: T) => boolean, timeoutMs?: number): Promise<T>;
async function waitFor<T>(fn: () => T | Promise<T>, predicate: (val: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last!: T;
  while (Date.now() < deadline) {
    last = await fn();
    if (predicate(last)) return last;
    await delay(40);
  }
  throw new Error(`Timed out waiting for condition; last=${JSON.stringify(last)}`);
}

function runHookProcess(scriptPath: string, payload: unknown, env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { ...(env ? { env } : {}), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) {
        reject(new Error(`Hook exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim() || "{}") as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

describe("Antigravity Desktop integration (ADR-0121)", () => {
  const tempRoots: string[] = [];
  const children: ChildProcess[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGTERM");
    }
    for (const srv of servers.splice(0)) {
      await new Promise<void>(resolveClose => srv.close(() => resolveClose()));
    }
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempRoot(prefix = "orbis-agy-desktop-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  it("installs managed global plugin, protects unmanaged conflicts, and passes agy plugin validate --strict", async () => {
    const root = await makeTempRoot();
    const paths = resolveAgyDesktopPaths({
      geminiConfigDir: join(root, "config"),
      antigravityDataDir: join(root, "antigravity"),
    });

    await installOrUpdateAgyDesktopPlugin(paths);
    expect(
      inferAppPathFromAgentApiWrapper('@echo off\r\n"D:\\Antigravity\\resources\\bin\\language_server.exe" agentapi %*\r\n'),
    ).toBe("D:\\Antigravity\\Antigravity.exe");
    expect(
      inferAppPathFromAgentApiWrapper('#!/bin/sh\nexec "/Volumes/Apps/Antigravity.app/Contents/Resources/bin/language_server" agentapi "$@"\n'),
    ).toBe("/Volumes/Apps/Antigravity.app");
    expect(
      inferAppPathFromAgentApiWrapper('#!/bin/sh\nexec "/opt/Antigravity/resources/bin/language_server" agentapi "$@"\n'),
    ).toBe("/opt/Antigravity/antigravity");
    const cfg = JSON.parse(await readFile(paths.configFile, "utf8")) as {
      plugins?: Record<string, { enabled?: boolean }>;
    };
    expect(cfg.plugins?.["orbis-agy-desktop"]).toEqual({ enabled: true });

    const agyBin = "/Users/wgooold/.local/bin/agy";
    if (existsSync(agyBin)) {
      const { stdout } = await execFileAsync(agyBin, ["plugin", "validate", paths.pluginDir, "--strict", "--json"]);
      const report = JSON.parse(stdout) as { errors?: unknown[]; warnings?: unknown[] };
      expect(report.errors ?? []).toHaveLength(0);
      expect(report.warnings ?? []).toHaveLength(0);
    }

    const conflictRoot = await makeTempRoot();
    const conflictPaths = resolveAgyDesktopPaths({
      geminiConfigDir: join(conflictRoot, "config"),
      antigravityDataDir: join(conflictRoot, "antigravity"),
    });
    await mkdir(conflictPaths.pluginDir, { recursive: true });
    await writeFile(join(conflictPaths.pluginDir, "plugin.json"), JSON.stringify({ name: "user-custom" }));
    await expect(installOrUpdateAgyDesktopPlugin(conflictPaths)).rejects.toBeInstanceOf(AgyDesktopPluginConflictError);
  });

  it("reads conversation_summaries.db read-only while filtering CLI, subagents, and killed rows", async () => {
    const root = await makeTempRoot();
    const dbPath = join(root, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      "11111111-1111-4111-8111-111111111111",
      "Desktop Task",
      "",
      8,
      "2026-12-19T11:00:00Z",
      JSON.stringify(["file:///Users/demo/my%20project"]),
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      "proj-1",
      "",
      0,
      0,
      0,
      "2026-12-19T10:00:00Z",
    );
    insert.run(
      "22222222-2222-4222-8222-222222222222",
      "CLI Session",
      "",
      4,
      "2026-12-19T11:00:00Z",
      JSON.stringify(["file:///Users/demo/cli"]),
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CLI",
      "",
      "",
      0,
      0,
      0,
      "2026-12-19T10:00:00Z",
    );
    insert.run(
      "33333333-3333-4333-8333-333333333333",
      "Subagent",
      "",
      3,
      "2026-12-19T11:00:00Z",
      "[]",
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      "",
      "11111111-1111-4111-8111-111111111111",
      1,
      0,
      0,
      "2026-12-19T10:00:00Z",
    );
    insert.run(
      "44444444-4444-4444-8444-444444444444",
      "Killed",
      "",
      2,
      "2026-12-19T11:00:00Z",
      "[]",
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      "",
      "",
      0,
      0,
      1,
      "2026-12-19T10:00:00Z",
    );
    db.close();

    const result = readAgyDesktopCatalogFromDb({ antigravityDataDir: root });
    expect(result.complete).toBe(true);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.summary.sessionId).toBe("agy-desktop:11111111-1111-4111-8111-111111111111");
    expect(result.records[0]?.summary.cwd).toBe("/Users/demo/my project");
  });

  it("unwraps <USER_REQUEST>, keeps normal >4 KiB replies intact, splits >18 KiB text on clean boundaries under WIRE_ENTRY_LIMIT_BYTES, and serves ToolSummary + paged tool content", async () => {
    const root = await makeTempRoot();
    const convId = "11111111-1111-4111-8111-111111111111";
    const brainConvDir = join(root, "brain", convId);
    await mkdir(brainConvDir, { recursive: true });
    const transcriptFile = join(brainConvDir, "transcript_full.jsonl");
    const normalChineseReply = "已完成修改并绑定新 Host（PID 41492），参见 [agy-desktop-runtime.ts](file:///repo/src/agy-desktop-runtime.ts)。\n\n".repeat(45);
    expect(Buffer.byteLength(normalChineseReply, "utf8")).toBeGreaterThan(4096);
    expect(Buffer.byteLength(normalChineseReply, "utf8")).toBeLessThan(18 * 1024);

    const paragraph = "这是一段用于验证超长回复段落边界切分的完整中文说明，包含链接 [RemoteState.kt](file:///repo/src/RemoteState.kt) 与状态说明。\n\n";
    const bigText = paragraph.repeat(180);
    expect(Buffer.byteLength(bigText, "utf8")).toBeGreaterThan(24 * 1024);
    const lines = [
      JSON.stringify({
        type: "USER_INPUT",
        stepIndex: 0,
        status: "DONE",
        createdAt: "2026-12-19T12:00:00Z",
        content: "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>\n实现桌面远控桥接\n</USER_REQUEST>",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        stepIndex: 1,
        status: "DONE",
        createdAt: "2026-12-19T12:00:01Z",
        content: normalChineseReply,
        model: "MODEL_PLACEHOLDER_M37",
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        stepIndex: 2,
        status: "DONE",
        createdAt: "2026-12-19T12:00:02Z",
        thinking: bigText,
        content: bigText,
        model: "MODEL_PLACEHOLDER_M37",
        input_tokens: 12000,
        cache_read_tokens: 500,
        output_tokens: 800,
        tool_calls: [{ id: "tc_1", name: "run_command", args: { command: "npm test", cwd: "/repo" } }],
      }),
      JSON.stringify({
        type: "GENERIC",
        stepIndex: 3,
        status: "DONE",
        createdAt: "2026-12-19T12:00:03Z",
        content: "PASS src/agy-desktop.test.ts\n" + "line\n".repeat(400),
      }),
    ];
    await writeFile(transcriptFile, lines.join("\n") + "\n", "utf8");

    const projected = await readAndProjectAgyDesktopTranscript({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId: `agy-desktop:${convId}`,
      hostId: "host-1",
      toolContentReadable: true,
      explicitTranscriptPath: transcriptFile,
    });
    const messages = projected.entries.flatMap(e =>
      e.type === "message" && e.data?.message ? [e.data.message as ChatMessage] : [],
    );
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content).toEqual([{ type: "text", text: "实现桌面远控桥接" }]);

    // Step 1 (~5.5 KiB) must stay as a SINGLE intact assistant message, never split mid-sentence.
    const step1Replies = messages.filter(m => m.messageId.startsWith("agy-desktop-msg:s1:a:"));
    expect(step1Replies).toHaveLength(1);
    expect(step1Replies[0]?.content).toEqual([{ type: "text", text: normalChineseReply.trim() }]);

    // Step 2 (>24 KiB) splits cleanly on paragraph boundaries and every projected entry fits <= 24 KiB WIRE_ENTRY_LIMIT_BYTES.
    const thinkingMsgs = messages.filter(m => m.role === "assistant" && m.content.some(c => c.type === "thinking"));
    const step2Replies = messages.filter(m => m.messageId.startsWith("agy-desktop-msg:s2:a:"));
    expect(thinkingMsgs.length).toBeGreaterThan(1);
    expect(step2Replies.length).toBeGreaterThan(1);
    expect(step2Replies.map(m => (m.content[0] as { text: string }).text).join("")).toBe(bigText.trim());
    for (let i = 0; i < step2Replies.length - 1; i++) {
      expect((step2Replies[i]!.content[0] as { text: string }).text.endsWith("\n\n")).toBe(true);
    }
    for (const entry of projected.entries) {
      expect(Buffer.byteLength(JSON.stringify(entry), "utf8")).toBeLessThanOrEqual(24 * 1024);
    }

    const toolMsg = messages.find(m => m.role === "tool");
    expect(toolMsg?.toolSummary?.toolName).toBe("run_command");
    expect(projected.contextUsage?.tokens).toBe(13300);

    const [toolCallId, record] = [...projected.tools.entries()][0]!;
    const outPart = agyDesktopToolPartContent(record, {
      projectionVersion: 1,
      tool: record.summary.tool,
      part: "output",
    });
    expect(toolCallId.startsWith("agy-desktop-tool:")).toBe(true);
    expect(outPart?.body).toContain("PASS src/agy-desktop.test.ts");
  });

  it("drives end-to-end Sidecar + Hooks: new conversation, steer, followUp queue/cancel, stop, approval, ask_question, subagent, and view-only close", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const binDir = join(dataDir, "bin");
    const convId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const childConvId = "cccccccc-dddd-4eee-8fff-111111111111";
    const workspaceDir = join(root, "workspace");
    const parentBrainDir = join(dataDir, "brain", convId, ".system_generated", "logs");
    const childBrainDir = join(dataDir, "brain", childConvId, ".system_generated", "logs");
    const transcriptPath = join(parentBrainDir, "transcript_full.jsonl");
    const logFile = join(root, "agentapi-calls.jsonl");
    await mkdir(binDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(parentBrainDir, { recursive: true });
    await mkdir(childBrainDir, { recursive: true });

    const fakeAgentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      fakeAgentApiJs,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "new-conversation") {
  process.stdout.write(${JSON.stringify(convId)} + "\\n");
} else if (args[0] === "send-message") {
  process.stdout.write("sent\\n");
}
`,
      { mode: 0o755 },
    );
    const fakeAgentApi = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(
        fakeAgentApi,
        `@echo off\r\n"${process.execPath}" "${fakeAgentApiJs}" %*\r\n`,
        "utf8",
      );
    } else {
      await writeFile(
        fakeAgentApi,
        `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgentApiJs)});\n`,
        { mode: 0o755 },
      );
      await chmod(fakeAgentApi, 0o755);
    }

    const events: RuntimeEvent[] = [];
    let remoteConnected = true;
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      hasRemoteDevice: () => remoteConnected,
      transcriptPollMs: 250,
      taskPollMs: 120,
      approvalTimeoutMs: 4_000,
    });
    runtime.setEventSink(event => { events.push(event); });

    await runtime.start();
    try {
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const childEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: fakeAgentApi,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
      };

      const sidecar = spawn(process.execPath, [bridgeScript], { env: childEnv, stdio: "ignore" });
      children.push(sidecar);

      await waitFor(() => runtime.status().state, state => state === "attached");

      // 1. Activate new session + send initial prompt -> binds alias to native conversationId
      const activated = await runtime.activate(
        { type: "new", cwd: workspaceDir },
        { configuration: { permissions: { [AGY_APPROVAL_SETTING]: "ask" } } },
      );
      const runtimeId = activated.sessionId!;
      expect(
        runtime.dispatchCommand(runtimeId, "cmd-1", {
          type: "user_message",
          messageId: "msg-1",
          text: "帮我检查仓库",
        }),
      ).toBe("handled");

      await waitFor(async () => {
        const raw = await readFile(logFile, "utf8").catch(() => "");
        return raw.includes("new-conversation");
      }, ok => ok);

      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: convId,
        workspacePaths: [workspaceDir],
        transcriptPath,
        modelName: "Gemini 3.1 Pro",
        lastUserInput: "帮我检查仓库",
      }, childEnv);

      await writeFile(
        transcriptPath,
        [
          JSON.stringify({
            type: "USER_INPUT",
            stepIndex: 0,
            status: "DONE",
            createdAt: new Date().toISOString(),
            content: "<USER_REQUEST>\n帮我检查仓库\n</USER_REQUEST>",
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            stepIndex: 1,
            status: "DONE",
            createdAt: new Date().toISOString(),
            tool_calls: [{ id: "sub-1", name: "invoke_subagent", args: { role: "Protocol Auditor" } }],
          }),
          JSON.stringify({
            type: "GENERIC",
            stepIndex: 2,
            status: "DONE",
            createdAt: new Date().toISOString(),
            content: `Created the following subagents: [{"conversationId": "${childConvId}"}]`,
          }),
        ].join("\n") + "\n",
        "utf8",
      );
      await writeFile(
        join(childBrainDir, "transcript_full.jsonl"),
        JSON.stringify({
          type: "USER_INPUT",
          stepIndex: 0,
          status: "RUNNING",
          createdAt: new Date().toISOString(),
          content: "核对协议兼容性",
        }) + "\n",
        "utf8",
      );

      // 2. Enter busy turn via PreInvocation, then test Steer + FollowUp queue/cancel
      const pre1 = await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: convId,
        transcriptPath,
      }, childEnv);
      expect(pre1).toEqual({});

      expect(
        runtime.dispatchCommand(runtimeId, "cmd-steer", {
          type: "user_message",
          messageId: "msg-steer",
          text: "顺便检查类型编译",
          delivery: "steer",
        }),
      ).toBe("handled");
      const preSteer = await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: convId,
        transcriptPath,
      }, childEnv);
      expect(preSteer).toEqual({
        injectSteps: [{ userMessage: "顺便检查类型编译" }],
      });

      runtime.dispatchCommand(runtimeId, "cmd-q1", {
        type: "user_message",
        messageId: "msg-q1",
        text: "先排第一条后续",
        delivery: "followUp",
      });
      runtime.dispatchCommand(runtimeId, "cmd-q2", {
        type: "user_message",
        messageId: "msg-q2",
        text: "保留第二条后续",
        delivery: "followUp",
      });
      runtime.dispatchCommand(runtimeId, "cmd-cancel-q1", {
        type: "user_message.cancel",
        messageId: "msg-q1",
      });

      // 3. Remote PreToolUse approval in `ask` mode (including child subagent routing via rootConversationId)
      const approvalPromise = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: childConvId,
        rootConversationId: convId,
        toolCall: { id: "tool-exec-1", name: "run_command", args: { command: "git status", cwd: workspaceDir } },
      }, childEnv);

      const approvalReq = await waitFor(
        () => events.find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> =>
          e.type === "interaction.requested" && e.request.kind === "select"
        )?.request,
        (req): req is Extract<InteractionRequest, { kind: "select" }> => Boolean(req),
      );
      expect(approvalReq.title).toContain("[子智能体]");
      runtime.dispatchCommand(runtimeId, "cmd-approve", {
        type: "interaction.respond",
        requestId: approvalReq.requestId,
        extensionId: approvalReq.extensionId,
        response: { kind: "select", value: "allow_once" },
      });
      const approvalOut = await approvalPromise;
      expect(approvalOut.decision).toBe("allow");

      // 4. Subagent inventory projection (`execution.tasks`)
      await waitFor(
        () => events.some(e => e.type === "execution.tasks" && e.tasks.items.some(t => t.id === childConvId)),
        ok => ok,
      );

      // 5. Native ask_question questionnaire card (multi-select + free text)
      const askPromise = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: {
          id: "tool-ask-1",
          name: "ask_question",
          args: {
            questions: [
              {
                question: "需要同步哪些平台？",
                is_multi_select: true,
                options: ["macOS", "Windows"],
              },
            ],
          },
        },
      }, childEnv);

      const askReq = await waitFor(
        () => events.find((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> =>
          e.type === "interaction.requested" && e.request.kind === "questionnaire"
        )?.request,
        (req): req is Extract<InteractionRequest, { kind: "questionnaire" }> => Boolean(req),
      );
      runtime.dispatchCommand(runtimeId, "cmd-answer-q", {
        type: "interaction.respond",
        requestId: askReq.requestId,
        extensionId: askReq.extensionId,
        response: {
          kind: "questionnaire",
          answers: [{ id: askReq.questions[0]!.id, values: ["opt_0", "opt_1"], other: "以及移动端" }],
        },
      });
      const askOut = await askPromise;
      expect(askOut.decision).toBe("deny");
      expect(String(askOut.reason)).toContain("macOS");
      expect(String(askOut.reason)).toContain("Windows");
      expect(String(askOut.reason)).toContain("以及移动端");

      // 6. Stop drains remaining queued followUp via Sidecar agentapi send-message
      await runHookProcess(hookScript, {
        hookEventName: "Stop",
        conversationId: convId,
        fullyIdle: true,
      }, childEnv);
      await waitFor(async () => {
        const raw = await readFile(logFile, "utf8").catch(() => "");
        return raw.includes("保留第二条后续") && !raw.includes("先排第一条后续");
      }, ok => ok);

      // 7. Remote Stop terminates active invocation and denies in-turn PreToolUse
      await runHookProcess(hookScript, { hookEventName: "PreInvocation", conversationId: convId }, childEnv);
      runtime.dispatchCommand(runtimeId, "cmd-stop", { type: "stop" });
      const postStopTool = await runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: { id: "tool-stopped", name: "run_command", args: { command: "ls" } },
      }, childEnv);
      expect(postStopTool).toEqual({ decision: "deny", reason: "已在 Orbis 移动端停止当前回合" });
      const postStopPre = await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: convId,
      }, childEnv);
      expect(postStopPre).toEqual({ terminationBehavior: "terminate" });
      await runHookProcess(hookScript, { hookEventName: "Stop", conversationId: convId, fullyIdle: true }, childEnv);

      // 8. Disconnect fallback returns {} immediately so Desktop native UI handles approval
      remoteConnected = false;
      const fallbackOut = await runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: { id: "tool-fallback", name: "run_command", args: { command: "ls" } },
      }, childEnv);
      expect(fallbackOut).toEqual({});

      // 9. View-only close (`/quit`) detaches mobile view without stopping Desktop
      remoteConnected = true;
      const capEvent = events.find(
        (e): e is Extract<RuntimeEvent, { type: "runtime.capabilities" }> => e.type === "runtime.capabilities",
      )!;
      const viewCloseCmd = capEvent.capabilities.commands.find(c => c.name === RUNTIME_VIEW_CLOSE_CAPABILITY);
      expect(viewCloseCmd?.closeGeneration).toBeTruthy();
      expect(
        runtime.dispatchCommand(runtimeId, "cmd-exit-view", {
          type: "session.close",
          sessionId: runtimeId,
          confirmed: true,
          closeGeneration: viewCloseCmd!.closeGeneration!,
        }),
      ).toBe("handled");
      expect(runtime.ownsRuntime(runtimeId)).toBe(false);
    } finally {
      await runtime.stop();
    }

    // 10. Feature visibility isolation between negotiated and legacy v0.1.34 devices
    const legacyView = deviceAgentView(new Set());
    const negotiatedView = deviceAgentView(new Set([DEVICE_FEATURE_AGY_DESKTOP]));
    expect(["pi", "agy", "agyDesktop"].filter(k => allowsAgent(legacyView, k))).toEqual(["pi"]);
    expect(["pi", "agy", "agyDesktop"].filter(k => allowsAgent(negotiatedView, k))).toEqual(["pi", "agyDesktop"]);
  }, 25_000);

  it("supports zero-PATH GUI launches via host-node-path.txt, first-install restart detection, and login/quota diagnostics", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });

    const firstInstall = await installOrUpdateAgyDesktopPlugin(paths);
    expect(firstInstall.freshlyEnabled).toBe(true);
    const repeatInstall = await installOrUpdateAgyDesktopPlugin(paths);
    expect(repeatInstall.freshlyEnabled).toBe(false);

    // Simulate GUI launch where `node` is NOT in PATH (relying on runtime/host-node-path.txt).
    const out = await new Promise<string>((resolveOut, rejectOut) => {
      const isWin = process.platform === "win32";
      const runnerCmd = isWin ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
      const runnerArgs = isWin
        ? ["/d", "/s", "/c", join(paths.pluginDir, "scripts", "run-hook.cmd")]
        : [join(paths.pluginDir, "scripts", "run-hook.sh")];
      const minimalEnv: NodeJS.ProcessEnv = isWin
        ? {
            SystemRoot: process.env.SystemRoot || "C:\\Windows",
            WINDIR: process.env.WINDIR || "C:\\Windows",
            ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe",
            PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
            PATH: `${process.env.SystemRoot || "C:\\Windows"}\\System32`,
            USERPROFILE: root,
            HOME: root,
            ORBIS_AGY_BRIDGE_ENDPOINT: paths.endpointFile,
          }
        : { PATH: "/usr/bin:/bin", HOME: root, ORBIS_AGY_BRIDGE_ENDPOINT: paths.endpointFile };
      const child = spawn(runnerCmd, runnerArgs, {
        env: minimalEnv,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", c => { stdout += c; });
      child.stderr.on("data", c => { stderr += c; });
      child.on("error", rejectOut);
      child.on("close", code => (code === 0 ? resolveOut(stdout.trim()) : rejectOut(new Error(`exit ${code}: ${stderr}`))));
      child.stdin.end(JSON.stringify({ hookEventName: "PreInvocation", conversationId: "11111111-1111-4111-8111-111111111111" }));
    });
    expect(out).toBe("{}");

    // Simulate first-time plugin enablement while Antigravity Desktop was already open.
    const freshRoot = await makeTempRoot();
    const freshPaths = resolveAgyDesktopPaths({
      geminiConfigDir: join(freshRoot, "config"),
      antigravityDataDir: join(freshRoot, "data"),
    });
    let appRunning = true;
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths: freshPaths,
      launchTimeoutMs: 500,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => appRunning,
    });
    await runtime.start();
    try {
      expect(runtime.status().reason).toContain("首次启用插件请重启一次");
      await expect(runtime.ensureSidecarReady()).rejects.toThrow(/关闭并重新打开一次/);
      appRunning = false;
      await runtime.refreshInstallState();
      expect(runtime.status().reason).not.toContain("首次启用插件请重启一次");
    } finally {
      await runtime.stop();
    }

    expect(formatAgyDesktopSidecarError("rpc error: code = Unauthenticated desc = not logged in", 1)).toContain("尚未登录账号");
    expect(formatAgyDesktopSidecarError("RESOURCE_EXHAUSTED: quota exceeded for model", 1)).toContain("额度已用尽");
    expect(formatAgyDesktopSidecarError("", 1, "unauthenticated")).toContain("尚未登录账号");
    expect(formatAgyDesktopSidecarError("", 1, "quota_exhausted")).toContain("额度已用尽");
  });

  it("resumes existing conversations with spawnMode='tui' (Android compat) and resolves project fallback cwd", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const projectsDir = join(configDir, "projects");
    const projectWorkspace = join(root, "設置開機自啟");
    const convId = "55555555-6666-4777-8888-999999999999";
    const projectId = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";

    await mkdir(projectsDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(projectWorkspace, { recursive: true });

    expect(decodeAgyWorkspaceUri("file:///c%3A/Users/demo/my%20repo")).toMatch(/^C:[\\/]Users[\\/]demo[\\/]my repo$/u);
    expect(decodeAgyWorkspaceUri("file:///d%3a/Projects/%E8%A8%AD%E7%BD%AE%E9%96%8B%E6%A9%9F")).toMatch(
      /^D:[\\/]Projects[\\/]設置開機$/u,
    );

    await writeFile(
      join(projectsDir, `${projectId}.json`),
      JSON.stringify({
        id: projectId,
        name: "設置開機自啟",
        projectResources: {
          resources: [{ folderUri: pathToFileURL(projectWorkspace).href }],
        },
      }),
      "utf8",
    );

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      convId,
      "設置開機自啟",
      "",
      4,
      "2026-12-21T10:00:00Z",
      "[]",
      "CASCADE_RUN_STATUS_IDLE",
      "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      projectId,
      "",
      0,
      0,
      0,
      "2026-12-21T09:50:00Z",
    );
    db.close();

    const direct = findAgyDesktopCatalogRecordFromDb({
      antigravityDataDir: dataDir,
      geminiConfigDir: configDir,
      nativeId: convId,
    });
    expect(direct.dbReadable).toBe(true);
    expect(direct.record?.summary.cwd).toBe(projectWorkspace);

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    const runtime = new AgyDesktopRuntime({ stateDir, paths });
    await runtime.start();
    try {
      const resumed = await runtime.activate(
        { type: "resume", sessionId: `agy-desktop:${convId}` },
        { spawnMode: "tui" },
      );
      expect(resumed).toEqual({
        sessionId: `agy-desktop:${convId}`,
        spawnMode: "headless",
      });
      const entry = runtime.directoryEntries().find(e => e.sessionId === `agy-desktop:${convId}`);
      expect(entry?.cwd).toBe(projectWorkspace);
      expect(entry?.sessionName).toBe("設置開機自啟");
    } finally {
      await runtime.stop();
    }
  });

  it("binds new conversations to user-selected project (percent-encoded URI, git root, and duplicate-name CreateProject) instead of orbis-agy-desktop/bridge", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const projectsDir = join(configDir, "projects");
    const dataDir = join(root, "antigravity");
    const daemonDir = join(dataDir, "daemon");
    const binDir = join(dataDir, "bin");

    const sidecarBridgeProjectId = "00000000-0000-4000-8000-sidecarbridge";
    const existingUserProjectId = "11111111-2222-4333-8444-userproject1";
    const collidingOtherProjectId = "22222222-3333-4444-8555-otherproject";

    // Workspace 1: CJK path + subdirectory inside git repo (tests percent-encoded URI + enclosing git root matching)
    const cjkRepoDir = join(root, "設置開機 项目");
    const cjkSubDir = join(cjkRepoDir, "packages", "client");
    // Workspace 2: Brand-new folder whose basename ("shared-app") collides with an already-registered project at a different path
    const otherSharedAppDir = join(root, "first", "shared-app");
    const targetSharedAppDir = join(root, "second", "shared-app");

    await mkdir(projectsDir, { recursive: true });
    await mkdir(daemonDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(join(cjkRepoDir, ".git"), { recursive: true });
    await mkdir(cjkSubDir, { recursive: true });
    await mkdir(otherSharedAppDir, { recursive: true });
    await mkdir(targetSharedAppDir, { recursive: true });

    // Write sidecar project + existing CJK user project (with extra percent-encoding/trailing slash) + colliding name project
    await writeFile(
      join(projectsDir, `${sidecarBridgeProjectId}.json`),
      JSON.stringify({
        id: sidecarBridgeProjectId,
        name: "orbis-agy-desktop/bridge",
        projectResources: {},
        sidecar: { sidecarId: "orbis-agy-desktop/bridge" },
      }),
      "utf8",
    );
    await writeFile(
      join(projectsDir, `${existingUserProjectId}.json`),
      JSON.stringify({
        id: existingUserProjectId,
        name: "設置開機 项目",
        projectResources: {
          resources: [{ gitFolder: { folderUri: pathToFileURL(cjkRepoDir).href + "/", defaultBranch: "main" } }],
        },
      }),
      "utf8",
    );
    await writeFile(
      join(projectsDir, `${collidingOtherProjectId}.json`),
      JSON.stringify({
        id: collidingOtherProjectId,
        name: "shared-app",
        projectResources: {
          resources: [{ folderUri: pathToFileURL(otherSharedAppDir).href }],
        },
      }),
      "utf8",
    );

    // Mock LanguageServer Connect-RPC HTTP server that strictly enforces unique project names (like real Antigravity NameConflicts)
    const registeredNames = new Set<string>(["orbis-agy-desktop/bridge", "設置開機 项目", "shared-app"]);
    const createdProjects: Array<{ id: string; name: string; resources: unknown[] }> = [];
    const hubCsrf = "live-hub-csrf-token";
    const hubServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", chunk => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        if (req.headers["x-codeium-csrf-token"] !== hubCsrf) {
          res.writeHead(403).end("bad csrf");
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        if (req.url?.endsWith("/ResolveFolder")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ resourceType: "FOLDER_TYPE_FOLDER" }));
          return;
        }
        if (req.url?.endsWith("/CreateProject")) {
          const project = body.project as { id: string; name: string; projectResources?: { resources?: unknown[] } };
          const lower = project.name.trim().toLowerCase();
          if (registeredNames.has(lower)) {
            res.writeHead(409, { "content-type": "application/json" });
            res.end(JSON.stringify({ code: "already_exists", message: `project with name "${project.name}" already exists` }));
            return;
          }
          registeredNames.add(lower);
          createdProjects.push({
            id: project.id,
            name: project.name,
            resources: project.projectResources?.resources ?? [],
          });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ project }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    servers.push(hubServer);
    await new Promise<void>(resolveListen => hubServer.listen(0, "127.0.0.1", () => resolveListen()));
    const hubPort = (hubServer.address() as { port: number }).port;

    // Write a newer STALE hub_dead.json (dead PID 99999999) + live hub_live.json to ensure dead PIDs are ignored
    await writeFile(
      join(daemonDir, "hub_live.json"),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: hubCsrf }),
      "utf8",
    );
    await delay(20);
    await writeFile(
      join(daemonDir, "hub_dead.json"),
      JSON.stringify({ pid: 99_999_999, httpPort: 65530, csrfToken: "dead-csrf" }),
      "utf8",
    );

    // Fake agentapi records exact env vars (ANTIGRAVITY_PROJECT_ID, ANTIGRAVITY_SOURCE_METADATA, ANTIGRAVITY_LS_ADDRESS) and cwd
    const envLogFile = join(root, "agentapi-env-calls.jsonl");
    const fakeAgentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      fakeAgentApiJs,
      `const fs = require("node:fs");
const crypto = require("node:crypto");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(envLogFile)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  projectId: process.env.ANTIGRAVITY_PROJECT_ID || null,
  sourceMetadata: process.env.ANTIGRAVITY_SOURCE_METADATA || null,
  lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || null,
}) + "\\n");
process.stdout.write(crypto.randomUUID() + "\\n");
`,
      { mode: 0o755 },
    );
    const fakeAgentApi = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(fakeAgentApi, `@echo off\r\n"${process.execPath}" "${fakeAgentApiJs}" %*\r\n`, "utf8");
    } else {
      await writeFile(fakeAgentApi, `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgentApiJs)});\n`, { mode: 0o755 });
      await chmod(fakeAgentApi, 0o755);
    }

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    const runtime = new AgyDesktopRuntime({ stateDir, paths });
    await runtime.start();
    try {
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const sidecarGrpcAddress = "127.0.0.1:54321";
      const sidecarEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: fakeAgentApi,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
        ANTIGRAVITY_PROJECT_ID: sidecarBridgeProjectId,
        ANTIGRAVITY_SOURCE_METADATA: JSON.stringify({ sidecar: { sidecarId: "orbis-agy-desktop/bridge" } }),
        ANTIGRAVITY_LS_ADDRESS: sidecarGrpcAddress,
        ANTIGRAVITY_CSRF_TOKEN: "sidecar-grpc-csrf",
      };
      const sidecar = spawn(process.execPath, [bridgeScript], { env: sidecarEnv, stdio: "ignore" });
      children.push(sidecar);
      await waitFor(() => runtime.status().state, s => s === "attached");

      // Case A: Launch in subdirectory of existing CJK project -> reuses existingUserProjectId without calling CreateProject
      const act1 = await runtime.activate({ type: "new", cwd: cjkSubDir });
      expect(
        runtime.dispatchCommand(act1.sessionId!, "cmd-a", {
          type: "user_message",
          messageId: "msg-a",
          text: "你好，介绍下当前仓库",
        }),
      ).toBe("handled");

      await waitFor(async () => {
        const lines = (await readFile(envLogFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
        return lines.length >= 1;
      }, ok => ok);

      expect(createdProjects).toHaveLength(0);

      // Case B: Launch in brand-new folder whose basename ("shared-app") collides with another project -> disambiguates name & binds new project
      const act2 = await runtime.activate({ type: "new", cwd: targetSharedAppDir });
      expect(
        runtime.dispatchCommand(act2.sessionId!, "cmd-b", {
          type: "user_message",
          messageId: "msg-b",
          text: "初始化第二个同名目录项目",
        }),
      ).toBe("handled");

      const calls = await waitFor(async () => {
        const lines = (await readFile(envLogFile, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
        return lines.map(line => JSON.parse(line) as {
          args: string[];
          cwd: string;
          projectId: string | null;
          sourceMetadata: string | null;
          lsAddress: string | null;
        });
      }, list => list.length >= 2);

      expect(calls[0]?.projectId).toBe(existingUserProjectId);
      expect(calls[0]?.projectId).not.toBe(sidecarBridgeProjectId);
      expect(calls[0]?.sourceMetadata).toBeNull();
      expect(calls[0]?.lsAddress).toBe(sidecarGrpcAddress);

      expect(createdProjects).toHaveLength(1);
      expect(createdProjects[0]?.name).toBe("shared-app (second)");
      expect(calls[1]?.projectId).toBe(createdProjects[0]?.id);
      expect(calls[1]?.projectId).not.toBe(sidecarBridgeProjectId);
      expect(calls[1]?.sourceMetadata).toBeNull();
      expect(calls[1]?.lsAddress).toBe(sidecarGrpcAddress);
    } finally {
      await runtime.stop();
    }
  });

  it("extracts structured stdout JSON errors from agentapi, wakes stale sidecar while app is open, and emits turn-failure diagnostics", async () => {
    expect(
      formatAgyDesktopSidecarError(
        "Command failed: /Applications/Antigravity.app/Contents/Resources/bin/language_server agentapi send-message",
        1,
        undefined,
        JSON.stringify({ response: {}, error: "--as-user can only be used by a sidecar, such as a scheduled automation" }),
      ),
    ).toContain("Sidecar 身份未就绪");
    expect(
      formatAgyDesktopSidecarError(
        "",
        1,
        undefined,
        JSON.stringify({ response: {}, error: "failed to send message: rpc error: code = NotFound desc = trajectory not found" }),
      ),
    ).toContain("未找到该会话");

    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const binDir = join(dataDir, "bin");
    const workspaceDir = join(root, "workspace");
    await mkdir(binDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const fakeAgentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      fakeAgentApiJs,
      `const args = process.argv.slice(2);
if (args[0] === "new-conversation") {
  process.stdout.write(JSON.stringify({ response: {}, error: "rpc error: code = NotFound desc = trajectory not found: test" }) + "\\n");
  process.exit(1);
}
process.stdout.write("ok\\n");
`,
      { mode: 0o755 },
    );
    const fakeAgentApi = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(fakeAgentApi, `@echo off\r\n"${process.execPath}" "${fakeAgentApiJs}" %*\r\n`, "utf8");
    } else {
      await writeFile(fakeAgentApi, `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgentApiJs)});\n`, { mode: 0o755 });
      await chmod(fakeAgentApi, 0o755);
    }

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    // Pre-install plugin so start() does not enter first-install restart detection mode.
    await installOrUpdateAgyDesktopPlugin(paths);

    const events: RuntimeEvent[] = [];
    const diagnostics: Array<{
      sessionId?: string | undefined;
      category: string;
      severity: string;
      message: string;
      detail?: Record<string, string> | undefined;
    }> = [];
    let launchCount = 0;
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      launchTimeoutMs: 4_000,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => { launchCount++; },
    });
    runtime.setEventSink(event => { events.push(event); });
    runtime.onDiagnostic = entry => { diagnostics.push(entry); };

    await runtime.start();
    try {
      // Simulate endpoint file disappearing while Antigravity Desktop stays open and Sidecar is offline.
      await rm(paths.endpointFile, { force: true });
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const childEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: fakeAgentApi,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
      };

      const act = await runtime.activate({ type: "new", cwd: workspaceDir });
      const runtimeId = act.sessionId!;

      // Spawn the bridge only after ensureSidecarReady() restores the endpoint file (simulating sidecar_manager wake-up).
      const wakePromise = waitFor(() => existsSync(paths.endpointFile), ok => ok, 3_000).then(() => {
        const sidecar = spawn(process.execPath, [bridgeScript], { env: childEnv, stdio: "ignore" });
        children.push(sidecar);
      });

      expect(
        runtime.dispatchCommand(runtimeId, "cmd-err", {
          type: "user_message",
          messageId: "msg-err",
          text: "触发结构化 stdout 错误测试",
        }),
      ).toBe("handled");

      await wakePromise;

      const failedReceipt = await waitFor(
        () =>
          events.find(
            (e): e is Extract<RuntimeEvent, { type: "command.result" }> =>
              e.type === "command.result" && e.commandId === "cmd-err" && e.status === "failure",
          ),
        (ev): ev is Extract<RuntimeEvent, { type: "command.result" }> => Boolean(ev),
      );
      expect(launchCount).toBe(0);
      expect(failedReceipt.error).toContain("未找到该会话");
      expect(diagnostics.some(d => d.category === "backend.transport" && d.message.includes("wake sidecar"))).toBe(true);
      expect(
        diagnostics.some(
          d => d.category === "command" && d.sessionId === runtimeId && d.detail?.error?.includes("未找到该会话"),
        ),
      ).toBe(true);
    } finally {
      await runtime.stop();
    }
  }, 15_000);

  // Regression: in-flight PLANNER_RESPONSE tool calls without paired GENERIC outputs must stay in live.messages
  // instead of mutating canonical entries on completion, preventing 64+ sourceEpoch rotations in long AGY turns.
  it("keeps unpaired trailing tool calls in live messages during active turns so 70+ tool completions never rotate sourceEpoch", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const convId = "1732bcf8-3b4b-4699-9db8-a4ef7fd23b4c";
    const workspaceDir = join(root, "workspace");
    const logsDir = join(dataDir, "brain", convId, ".system_generated", "logs");
    const transcriptPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    // Unit check: holdPendingTools keeps unpaired trailing tools + trailing content behind pending tools + RUNNING step in liveMessages.
    const runningStepProjection = projectAgyDesktopTranscriptText({
      text: [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-26T15:51:15Z", content: "<USER_REQUEST>\n检查云纹分支\n</USER_REQUEST>" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-26T15:51:16Z",
          thinking: "分析中",
          tool_calls: [
            { id: "c0", name: "read_file", args: { Path: "/a" } },
            { id: "c1", name: "run_command", args: { CommandLine: "git status" } },
          ],
          content: "正在检查两个目标",
        }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-26T15:51:17Z", content: "file-a" }),
      ].join("\n") + "\n",
      sessionId: `agy-desktop:${convId}`,
      hostId: "host-1",
      toolContentReadable: true,
      holdPendingTools: true,
    });
    expect(runningStepProjection.entries.map(e => e.entryId)).toEqual([
      "agy-desktop-entry:s0:u",
      "agy-desktop-entry:s1:th:0",
      "agy-desktop-entry:s1:tc:0",
    ]);
    expect(runningStepProjection.liveMessages.map(m => m.role)).toEqual(["tool", "assistant"]);
    expect(runningStepProjection.liveMessages[0]?.toolSummary?.phase).toBe("running");
    expect(runningStepProjection.liveMessages[0]?.toolSummary?.entryId).toBeUndefined();
    expect(runningStepProjection.tools.size).toBe(2);

    // Runtime end-to-end check: 70 sequential PLANNER_RESPONSE -> delayed GENERIC steps stay on 1 sourceEpoch.
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    await installOrUpdateAgyDesktopPlugin(paths);
    const events: RuntimeEvent[] = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 60_000,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => {},
    });
    runtime.setEventSink(event => { events.push(event); });
    await runtime.start();
    try {
      const endpoint = JSON.parse(await readFile(paths.endpointFile, "utf8")) as { url: string; token: string };
      const postHook = async (payload: Record<string, unknown>) => {
        const res = await fetch(`${endpoint.url}/v1/hook`, {
          method: "POST",
          headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(200);
      };

      const lines: string[] = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-26T15:51:15Z",
          content: "<USER_REQUEST>\n修复云纹分支\n</USER_REQUEST>",
        }),
      ];
      await writeFile(transcriptPath, lines.join("\n") + "\n", "utf8");
      await postHook({
        hookEventName: "PreInvocation",
        conversationId: convId,
        workspacePaths: [workspaceDir],
        transcriptPath,
        lastUserInput: "修复云纹分支",
      });
      const runtimeId = `agy-desktop:${convId}`;
      expect(runtime.ownsRuntime(runtimeId)).toBe(true);

      let stepIndex = 1;
      for (let i = 0; i < 70; i++) {
        const plannerIdx = stepIndex++;
        const genericIdx = stepIndex++;
        lines.push(JSON.stringify({
          step_index: plannerIdx,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(1798300000000 + plannerIdx * 1000).toISOString(),
          tool_calls: [{ id: `call-${i}`, name: "run_command", args: { CommandLine: `echo ${i}` } }],
        }));
        await writeFile(transcriptPath, lines.join("\n") + "\n", "utf8");
        await postHook({
          hookEventName: "PostInvocation",
          conversationId: convId,
          workspacePaths: [workspaceDir],
          transcriptPath,
        });

        // Before GENERIC arrives, the running tool is published in live.messages (not canonical entries).
        if (i === 0) {
          const syncEventsBefore = events.length;
          expect(runtime.dispatchCommand(runtimeId, "sync-live", {
            type: "session.sync",
            sessionId: runtimeId,
            syncId: "sync-live",
            range: "preview",
            maxEntries: 20,
          })).toBe("handled");
          const liveSnap = events.slice(syncEventsBefore).find(
            (e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> => e.type === "session.snapshot" && e.syncId === "sync-live",
          );
          expect(liveSnap?.entries.map(e => e.entryId)).toEqual(["agy-desktop-entry:s0:u"]);
          expect(liveSnap?.live?.messages.some(m => m.message.role === "tool" && m.message.toolSummary?.phase === "running")).toBe(true);
        }

        lines.push(JSON.stringify({
          step_index: genericIdx,
          type: "GENERIC",
          status: "DONE",
          created_at: new Date(1798300000000 + genericIdx * 1000).toISOString(),
          content: `output-${i}`,
        }));
        await writeFile(transcriptPath, lines.join("\n") + "\n", "utf8");
        await postHook({
          hookEventName: "PostToolUse",
          conversationId: convId,
          workspacePaths: [workspaceDir],
          transcriptPath,
        });
      }

      // Add one trailing tool call that never gets a GENERIC step before Stop, and verify Stop flushes it to canonical entries.
      const danglingPlannerIdx = stepIndex++;
      lines.push(JSON.stringify({
        step_index: danglingPlannerIdx,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(1798300000000 + danglingPlannerIdx * 1000).toISOString(),
        tool_calls: [{ id: "call-dangling", name: "run_command", args: { CommandLine: "sleep 1" } }],
      }));
      await writeFile(transcriptPath, lines.join("\n") + "\n", "utf8");
      await postHook({
        hookEventName: "PostInvocation",
        conversationId: convId,
        workspacePaths: [workspaceDir],
        transcriptPath,
      });
      await postHook({
        hookEventName: "Stop",
        conversationId: convId,
        workspacePaths: [workspaceDir],
        transcriptPath,
        fullyIdle: true,
      });

      const snapStart = events.length;
      expect(runtime.dispatchCommand(runtimeId, "sync-final", {
        type: "session.sync",
        sessionId: runtimeId,
        syncId: "sync-final",
        range: "preview",
        maxEntries: 100,
      })).toBe("handled");
      const finalSnap = events.slice(snapStart).find(
        (e): e is Extract<RuntimeEvent, { type: "session.snapshot" }> => e.type === "session.snapshot" && e.syncId === "sync-final",
      );
      expect(finalSnap?.source?.ready).toBe(true);
      expect(finalSnap?.live?.messages ?? []).toHaveLength(0);
      expect(finalSnap?.entries.at(-1)?.entryId).toBe(`agy-desktop-entry:s${danglingPlannerIdx}:tc:0`);
      expect(finalSnap?.hasOlder).toBe(true);
      expect((await runtime.catalog()).find(row => row.sessionId === runtimeId)?.messageCount).toBe(72); // 1 USER_INPUT + 70 completed tools + 1 flushed dangling tool

      const patchEpochs = new Set(
        events
          .filter((e): e is Extract<RuntimeEvent, { type: "session.patch" }> => e.type === "session.patch")
          .map(e => e.source.epoch),
      );
      expect(patchEpochs.size).toBe(1);
    } finally {
      await runtime.stop();
    }
  }, 15_000);

  it("parses and patches pbtxt annotations without false matches inside quoted titles, syncs archive via Hub RPC & offline fallback, detaches idle views, and pushes Desktop archive changes", async () => {
    // 1. Quoted string containing `archived:true` must NOT be misparsed as archived, and octal UTF-8 escapes decode cleanly.
    const trickyPbtxt =
      'title:"Fix archived:true bug in \\346\\226\\260\\345\\273\\272"  last_user_view_time:{seconds:1794852299  nanos:263000000}  permission_preset:AGENT_PERMISSION_PRESET_TURBO';
    const parsedTricky = parseAgyConversationAnnotationText(trickyPbtxt);
    expect(parsedTricky.archived).toBe(false);
    expect(parsedTricky.title).toBe("Fix archived:true bug in 新建");

    const patchedTrue = patchAgyConversationAnnotationText(trickyPbtxt, { archived: true, nowMs: 1_798_300_123_456 });
    expect(parseAgyConversationAnnotationText(patchedTrue)).toEqual({
      archived: true,
      title: "Fix archived:true bug in 新建",
      permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
    });
    expect(patchedTrue).toContain("permission_preset:AGENT_PERMISSION_PRESET_TURBO");
    expect(patchedTrue).toContain("last_user_view_time:{seconds:1794852299  nanos:263000000}");

    const patchedFalse = patchAgyConversationAnnotationText(patchedTrue, { archived: false, nowMs: 1_798_300_999_000 });
    expect(parseAgyConversationAnnotationText(patchedFalse)).toEqual({
      archived: false,
      title: "Fix archived:true bug in 新建",
      permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
    });
    expect(patchedFalse).toContain("permission_preset:AGENT_PERMISSION_PRESET_TURBO");

    // Trailing `#` comment without trailing newline must never swallow newly appended archived/timestamp fields.
    const trailingCommentPbtxt = 'title:"Commented Title"  # trailing comment without newline';
    const patchedTrailingComment = patchAgyConversationAnnotationText(trailingCommentPbtxt, {
      archived: true,
      nowMs: 1_798_301_000_000,
    });
    expect(parseAgyConversationAnnotationText(patchedTrailingComment)).toEqual({
      archived: true,
      title: "Commented Title",
    });
    const commentOnlyPbtxt = "# standalone header comment";
    const patchedCommentOnly = patchAgyConversationAnnotationText(commentOnlyPbtxt, {
      archived: true,
      nowMs: 1_798_301_111_000,
      fallbackTitle: "Fallback # Title",
    });
    expect(parseAgyConversationAnnotationText(patchedCommentOnly)).toEqual({
      archived: true,
      title: "Fallback # Title",
    });

    // 2. End-to-end runtime archive/unarchive (Hub RPC + offline fallback + active view detach + busy rejection + Desktop->Mobile polling).
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const annotationsDir = join(dataDir, "annotations");
    const daemonDir = join(dataDir, "daemon");
    const workspaceDir = join(root, "workspace");
    await mkdir(annotationsDir, { recursive: true });
    await mkdir(daemonDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const convActive = "11111111-1111-4111-8111-111111111111";
    const convPreArchived = "22222222-2222-4222-8222-222222222222";
    const convBusyDesktop = "33333333-3333-4333-8333-333333333333";

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const wsJson = JSON.stringify([pathToFileURL(workspaceDir).href]);
    insert.run(convActive, "Active Chat", "", 4, "2026-12-26T12:00:00Z", wsJson, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T11:50:00Z");
    insert.run(convPreArchived, "Old Archived Chat", "", 6, "2026-12-25T10:00:00Z", wsJson, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-25T09:50:00Z");
    insert.run(convBusyDesktop, "Running On Desktop", "", 2, "2026-12-26T12:05:00Z", wsJson, "CASCADE_RUN_STATUS_RUNNING", "", "", "", 0, 1, 0, "2026-12-26T12:04:00Z");
    db.close();

    // Seed transcripts for convActive and convPreArchived so readTranscript works for both active and archived rows.
    for (const [cid, prompt, reply] of [
      [convActive, "活跃问题", "活跃回答"],
      [convPreArchived, "归档问题", "归档回答"],
    ] as const) {
      const logDir = join(dataDir, "brain", cid, ".system_generated", "logs");
      await mkdir(logDir, { recursive: true });
      await writeFile(
        join(logDir, "transcript_full.jsonl"),
        [
          JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-12-25T09:50:00Z", content: prompt }),
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-25T09:50:05Z", content: reply }),
        ].join("\n") + "\n",
        "utf8",
      );
    }

    await writeFile(
      join(annotationsDir, `${convPreArchived}.pbtxt`),
      'title:"Old Archived Chat"  archived:true  archival_status_timestamp:{seconds:1798200000  nanos:0}',
      "utf8",
    );

    const hubCsrf = "archive-hub-csrf";
    const hubRequests: Array<Record<string, unknown>> = [];
    let hubOnline = true;
    const hubServer = createServer((req, res) => {
      if (!hubOnline) {
        res.destroy();
        return;
      }
      let body = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        if (req.headers["x-codeium-csrf-token"] !== hubCsrf) {
          res.writeHead(403).end("bad csrf");
          return;
        }
        if (req.url === "/exa.language_server_pb.LanguageServerService/UpdateConversationAnnotations") {
          const parsed = JSON.parse(body || "{}") as {
            cascadeId?: string;
            cascadeIds?: string[];
            mergeAnnotations?: boolean;
            annotations?: { archived?: boolean };
          };
          hubRequests.push(parsed as Record<string, unknown>);
          const targetId = parsed.cascadeIds?.[0] ?? parsed.cascadeId ?? "";
          void writeAgyConversationAnnotationArchived({
            antigravityDataDir: dataDir,
            nativeId: targetId,
            archived: parsed.annotations?.archived === true,
          }).then(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          });
          return;
        }
        res.writeHead(404).end();
      });
    });
    servers.push(hubServer);
    await new Promise<void>(r => hubServer.listen(0, "127.0.0.1", () => r()));
    const hubPort = (hubServer.address() as { port: number }).port;
    await writeFile(
      join(daemonDir, "hub_live.json"),
      JSON.stringify({ pid: process.pid, httpPort: hubPort, csrfToken: hubCsrf }),
      "utf8",
    );
    await writeFile(
      join(daemonDir, "hub_dead.json"),
      JSON.stringify({ pid: 99_999_999, httpPort: 65530, csrfToken: "dead" }),
      "utf8",
    );

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    await installOrUpdateAgyDesktopPlugin(paths);
    const offlineReasons: Array<{ runtimeId: string; reason: string }> = [];
    const archiveNotifications: Array<{ sessionId: string; archived: boolean }> = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 80,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => {},
    });
    runtime.onOffline = (meta, reason) => { offlineReasons.push({ runtimeId: meta.runtimeId, reason }); };
    runtime.onArchiveChange = (sessionId, archived) => { archiveNotifications.push({ sessionId, archived }); };

    await runtime.start();
    try {
      expect(runtime.archivedCatalogSupported).toBe(true);
      expect((await runtime.catalog(false)).map(s => s.sessionId)).toEqual([
        `agy-desktop:${convBusyDesktop}`,
        `agy-desktop:${convActive}`,
      ]);
      expect((await runtime.catalog(true)).map(s => s.sessionId)).toEqual([
        `agy-desktop:${convPreArchived}`,
      ]);

      // readTranscript honors target.archived on both active and archived sessions.
      const archivedTranscript = await runtime.readTranscript(
        { sessionId: `agy-desktop:${convPreArchived}`, cwd: workspaceDir, archived: true },
        10,
      );
      expect(archivedTranscript?.messages.map(m => m.text)).toEqual(["归档问题", "归档回答"]);
      expect(
        await runtime.readTranscript(
          { sessionId: `agy-desktop:${convPreArchived}`, cwd: workspaceDir, archived: false },
          10,
        ),
      ).toBeUndefined();

      // Busy Desktop session (`not_fully_idle = 1`) refuses archiving with session_busy.
      await expect(runtime.setArchived(`agy-desktop:${convBusyDesktop}`, true)).rejects.toMatchObject({
        code: "session_busy",
      });

      // Unsaved brand-new draft session refuses archiving with session_not_found.
      const unsaved = await runtime.activate({ type: "new", cwd: workspaceDir });
      await expect(runtime.setArchived(unsaved.sessionId!, true)).rejects.toMatchObject({
        code: "session_not_found",
      });

      // Resume convActive -> archive via Hub RPC -> detaches open mobile view (`session_archived`) and moves row to catalog(true).
      await runtime.activate({ type: "resume", sessionId: `agy-desktop:${convActive}` });
      expect(runtime.ownsRuntime(`agy-desktop:${convActive}`)).toBe(true);

      await runtime.setArchived(`agy-desktop:${convActive}`, true);
      expect(hubRequests).toHaveLength(1);
      expect(hubRequests[0]).toMatchObject({
        cascadeId: convActive,
        cascadeIds: [convActive],
        mergeAnnotations: true,
        annotations: { archived: true },
      });
      expect(runtime.ownsRuntime(`agy-desktop:${convActive}`)).toBe(false);
      expect(offlineReasons).toContainEqual({
        runtimeId: `agy-desktop:${convActive}`,
        reason: "session_archived",
      });
      expect((await runtime.catalog(true)).map(s => s.sessionId)).toEqual([
        `agy-desktop:${convActive}`,
        `agy-desktop:${convPreArchived}`,
      ]);
      // Mobile-initiated setArchived must NOT emit duplicate unsolicited onArchiveChange.
      expect(archiveNotifications).toHaveLength(0);

      // Offline fallback: shut down Hub server and unarchive convPreArchived purely via atomic pbtxt write.
      hubOnline = false;
      await runtime.setArchived(`agy-desktop:${convPreArchived}`, false);
      expect(readAgyConversationAnnotation(dataDir, convPreArchived).archived).toBe(false);
      expect((await runtime.catalog(false)).map(s => s.sessionId)).toContain(`agy-desktop:${convPreArchived}`);

      // Desktop-initiated external archive change on disk is picked up by background polling and fires onArchiveChange!
      await delay(50);
      await writeAgyConversationAnnotationArchived({
        antigravityDataDir: dataDir,
        nativeId: convPreArchived,
        archived: true,
      });
      await waitFor(
        () => archiveNotifications.find(n => n.sessionId === `agy-desktop:${convPreArchived}` && n.archived === true),
        Boolean,
        4_000,
      );

      // Explicitly resuming an archived session auto-unarchives it and notifies listeners.
      await runtime.activate({ type: "resume", sessionId: `agy-desktop:${convActive}` });
      expect(readAgyConversationAnnotation(dataDir, convActive).archived).toBe(false);
      expect(archiveNotifications).toContainEqual({
        sessionId: `agy-desktop:${convActive}`,
        archived: false,
      });
    } finally {
      await runtime.stop();
    }
  });

  it("detaches active mobile view before notifying archive change on mid-turn Desktop archive and serializes concurrent resume vs setArchived", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const binDir = join(dataDir, "bin");
    const annotationsDir = join(dataDir, "annotations");
    const workspaceDir = join(root, "workspace");
    await mkdir(binDir, { recursive: true });
    await mkdir(annotationsDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const convStream = "44444444-4444-4444-8444-444444444444";
    const convRace = "55555555-5555-4555-8555-555555555555";

    const agentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      agentApiJs,
      `const args = process.argv.slice(2);
if (args[0] === "get-conversation-metadata") {
  process.stdout.write(JSON.stringify({ models: [{ model: "MODEL_PLACEHOLDER_M26", displayName: "Claude Opus 4.6 (Thinking)", isDefault: true }] }));
  process.exit(0);
}
if (args[0] === "send-message") {
  process.stdout.write("sent\\n");
  process.exit(0);
}
process.exit(0);
`,
      "utf8",
    );
    const agentApiPath = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(agentApiPath, `@echo off\r\n"${process.execPath}" "${agentApiJs}" %*\r\n`, "utf8");
    } else {
      await writeFile(agentApiPath, `#!${process.execPath}\nrequire(${JSON.stringify(agentApiJs)});\n`, { mode: 0o755 });
      await chmod(agentApiPath, 0o755);
    }

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const wsJson = JSON.stringify([pathToFileURL(workspaceDir).href]);
    insert.run(convStream, "Streaming Chat", "", 2, "2026-12-26T12:10:00Z", wsJson, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T12:09:00Z");
    insert.run(convRace, "Race Chat", "", 2, "2026-12-26T12:11:00Z", wsJson, "CASCADE_RUN_STATUS_IDLE", "", "", "", 0, 0, 0, "2026-12-26T12:10:00Z");
    db.close();

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    await installOrUpdateAgyDesktopPlugin(paths);
    const ordering: string[] = [];
    const runtimeEvents: RuntimeEvent[] = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 60,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => {},
    });
    runtime.setEventSink(event => { runtimeEvents.push(event); });
    runtime.onOffline = (meta, reason) => { ordering.push(`offline:${meta.runtimeId}:${reason}`); };
    runtime.onArchiveChange = (sessionId, archived) => { ordering.push(`archive:${sessionId}:${String(archived)}`); };

    await runtime.start();
    try {
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const childEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: agentApiPath,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
      };
      const sidecar = spawn(process.execPath, [bridgeScript], { env: childEnv, stdio: "ignore" });
      children.push(sidecar);
      await waitFor(() => runtime.status().state, state => state === "attached");
      // 1. Mid-turn native Desktop archive detaches active view (`session_archived`) BEFORE `onArchiveChange(id, true)`.
      const streamPublicId = `agy-desktop:${convStream}`;
      await runtime.activate({ type: "resume", sessionId: streamPublicId });
      expect(
        runtime.dispatchCommand(streamPublicId, "cmd-send-1", {
          type: "user_message",
          text: "running turn",
          messageId: "msg-1",
        }),
      ).toBe("handled");
      expect(
        runtime.dispatchCommand(streamPublicId, "cmd-queue-1", {
          type: "user_message",
          text: "queued follow-up",
          messageId: "msg-2",
          delivery: "followUp",
        }),
      ).toBe("handled");
      expect(
        runtime.dispatchCommand(streamPublicId, "cmd-stop-1", {
          type: "stop",
        }),
      ).toBe("handled");

      await writeAgyConversationAnnotationArchived({
        antigravityDataDir: dataDir,
        nativeId: convStream,
        archived: true,
      });

      await waitFor(
        () => ordering.includes(`archive:${streamPublicId}:true`),
        Boolean,
        4_000,
      );
      const offlineIdx = ordering.indexOf(`offline:${streamPublicId}:session_archived`);
      const archiveIdx = ordering.indexOf(`archive:${streamPublicId}:true`);
      expect(offlineIdx).toBeGreaterThanOrEqual(0);
      expect(offlineIdx).toBeLessThan(archiveIdx);
      expect(runtime.ownsRuntime(streamPublicId)).toBe(false);
      expect(
        runtimeEvents.some(
          e => e.type === "command.result" && e.commandId === "cmd-stop-1" && e.status === "unconfirmed",
        ),
      ).toBe(true);
      expect(
        runtimeEvents.some(
          e => e.type === "message.queued" && e.queueId === "msg-2" && e.state === "rejected",
        ),
      ).toBe(true);

      // 2. Revoked `activate(resume)` rolls back any native unarchive without leaving side effects.
      const racePublicId = `agy-desktop:${convRace}`;
      await runtime.setArchived(racePublicId, true);
      expect(readAgyConversationAnnotation(dataDir, convRace).archived).toBe(true);
      ordering.length = 0;

      let checks = 0;
      await expect(
        runtime.activate(
          { type: "resume", sessionId: racePublicId },
          {
            deviceId: "dev-1",
            legacyCodexSpawn: false,
            requireCurrent: () => {
              checks += 1;
              // Fail on the post-unarchive check inside #runSerializedArchiveWrite
              if (checks >= 4) throw new Error("launch_revoked");
            },
          },
        ),
      ).rejects.toThrow("launch_revoked");
      expect(readAgyConversationAnnotation(dataDir, convRace).archived).toBe(true);
      expect(runtime.ownsRuntime(racePublicId)).toBe(false);
      expect(ordering).toEqual([]);

      // 3. Concurrent `setArchived(true)` and `activate(resume)` serialize cleanly so disk/catalog/active never diverge.
      await runtime.setArchived(racePublicId, false);
      const [archRes, actRes] = await Promise.all([
        runtime.setArchived(racePublicId, true),
        runtime.activate({ type: "resume", sessionId: racePublicId }),
      ]);
      expect(archRes).toBeUndefined();
      expect(actRes.sessionId).toBe(racePublicId);
      const diskArchived = readAgyConversationAnnotation(dataDir, convRace).archived;
      const isOpen = runtime.ownsRuntime(racePublicId);
      // Whichever acquired the serialized lock second wins consistently across disk, active table, and catalog:
      expect(isOpen).toBe(!diskArchived);
      expect((await runtime.catalog(true)).some(s => s.sessionId === racePublicId)).toBe(diskArchived);
      expect((await runtime.catalog(false)).some(s => s.sessionId === racePublicId)).toBe(!diskArchived);
    } finally {
      await runtime.stop();
    }
  });

  it("isolates shared cli-server (antigravity-cli) hooks from creating ghost agy-desktop sessions, duplicate PreToolUse cards, or hijacking pending Desktop launches", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const geminiRoot = join(root, ".gemini");
    const configDir = join(geminiRoot, "config");
    const dataDir = join(geminiRoot, "antigravity");
    const cliDir = join(geminiRoot, "antigravity-cli");
    const workspaceDir = join(root, "workspace");
    await mkdir(join(dataDir, "bin"), { recursive: true });
    await mkdir(join(cliDir, "brain"), { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const cliConvFromPath = "d415794e-8570-4d63-89ef-2dda989c0289";
    const cliConvFromDisk = "e526805f-9681-4e74-8af0-3eeb090d139a";
    const cliConvFromFilter = "f6379160-a792-4f85-8b01-4ffc1a1e240b";
    const cliConvFromDb = "a7480271-b803-4096-8c12-500d2b2f351c";
    const desktopConv = "b8591382-c914-41a7-8d23-611e3c30462d";

    await mkdir(join(cliDir, "brain", cliConvFromPath, ".system_generated", "logs"), { recursive: true });
    const cliTranscriptPath = join(cliDir, "brain", cliConvFromPath, ".system_generated", "logs", "transcript.jsonl");
    await writeFile(cliTranscriptPath, "", "utf8");
    await mkdir(join(cliDir, "brain", cliConvFromDisk), { recursive: true });

    const dbPath = join(dataDir, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT
      );
    `);
    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(
      cliConvFromDb,
      "CLI Session",
      "",
      2,
      "2026-12-29T13:01:28Z",
      JSON.stringify([pathToFileURL(workspaceDir).href]),
      "CASCADE_RUN_STATUS_RUNNING",
      "CORTEX_TRAJECTORY_SOURCE_CLI",
      "",
      "",
      0,
      1,
      0,
      "2026-12-29T13:01:28Z",
    );
    db.close();

    const externalOwned = new Set<string>([cliConvFromFilter]);
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    await installOrUpdateAgyDesktopPlugin(paths);

    const events: RuntimeEvent[] = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      hasRemoteDevice: () => true,
      isExternalConversation: nativeId => externalOwned.has(nativeId),
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
      launchApp: async () => {},
    });
    runtime.setEventSink(ev => { events.push(ev); });
    await runtime.start();

    try {
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const endpoint = JSON.parse(await readFile(paths.endpointFile, "utf8")) as {
        url: string;
        token: string;
        antigravityDataDir?: string;
      };
      expect(endpoint.antigravityDataDir).toBe(dataDir);

      // Create an unattached brand-new Desktop session waiting for its native ID with optimistic user prompt "你好"
      const pendingNew = await runtime.activate({ type: "new", cwd: workspaceDir });
      expect(pendingNew.sessionId).toBeTruthy();

      // 1. Hook script fast-exits locally for `antigravity-cli` paths (prefix trap vs `antigravity`) and `CORTEX_TRAJECTORY_SOURCE_CLI`
      const outCliPath = await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: cliConvFromPath,
        workspacePaths: [workspaceDir],
        transcriptPath: cliTranscriptPath,
        lastUserInput: "你好",
      });
      expect(outCliPath).toEqual({});
      const outCliStop = await runHookProcess(hookScript, {
        hookEventName: "Stop",
        conversationId: cliConvFromPath,
        artifactDirectoryPath: join(cliDir, "brain", cliConvFromPath),
      });
      expect(outCliStop).toEqual({ decision: "" });
      expect(runtime.ownsRuntime(`agy-desktop:${cliConvFromPath}`)).toBe(false);

      // 2. Direct `/v1/hook` without `transcriptPath` (e.g. subagent PreToolUse or early event) is also blocked by Host checks
      const postDirectHook = async (payload: Record<string, unknown>) => {
        const res = await fetch(`${endpoint.url}/v1/hook`, {
          method: "POST",
          headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, unknown>;
      };

      for (const foreignId of [cliConvFromDisk, cliConvFromFilter, cliConvFromDb]) {
        expect(
          await postDirectHook({
            hookEventName: "PreInvocation",
            conversationId: foreignId,
            workspacePaths: [workspaceDir],
            lastUserInput: "你好",
          }),
        ).toEqual({});
        expect(
          await postDirectHook({
            hookEventName: "PreToolUse",
            conversationId: foreignId,
            toolCall: { id: `tc-${foreignId}`, name: "run_command", args: { command: "echo hi", cwd: workspaceDir } },
          }),
        ).toEqual({});
        expect(runtime.ownsRuntime(`agy-desktop:${foreignId}`)).toBe(false);
      }

      // No duplicate approval interaction was ever emitted for any CLI conversation!
      expect(events.some(e => e.type === "interaction.requested")).toBe(false);

      // 3. Genuine Desktop conversation inside `antigravity/brain/<desktopConv>` still binds and attaches normally!
      const desktopLogsDir = join(dataDir, "brain", desktopConv, ".system_generated", "logs");
      const desktopTranscript = join(desktopLogsDir, "transcript.jsonl");
      await mkdir(desktopLogsDir, { recursive: true });
      await writeFile(desktopTranscript, "", "utf8");
      const outDesktop = await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: desktopConv,
        workspacePaths: [workspaceDir],
        transcriptPath: desktopTranscript,
        lastUserInput: "桌面端真实会话",
      });
      expect(outDesktop).toEqual({});
      expect(runtime.ownsRuntime(`agy-desktop:${desktopConv}`)).toBe(true);
    } finally {
      await runtime.stop();
    }
  });

  it("passes through pure local Desktop turns, non-mutating tools, cancelled steers, and lost-Stop recovery while gating remote turns and releasing unreachable hooks", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const binDir = join(dataDir, "bin");
    const workspaceDir = join(root, "workspace");
    const logFile = join(root, "agentapi-calls.jsonl");
    const localConvId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const remoteConvId = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
    await mkdir(binDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const fakeAgentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      fakeAgentApiJs,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "new-conversation") {
  process.stdout.write(${JSON.stringify(remoteConvId)} + "\\n");
} else {
  process.stdout.write("sent\\n");
}
`,
      { mode: 0o755 },
    );
    const fakeAgentApi = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(fakeAgentApi, `@echo off\r\n"${process.execPath}" "${fakeAgentApiJs}" %*\r\n`, "utf8");
    } else {
      await writeFile(fakeAgentApi, `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgentApiJs)});\n`, { mode: 0o755 });
      await chmod(fakeAgentApi, 0o755);
    }

    const events: RuntimeEvent[] = [];
    let remoteReachable = true;
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      hasRemoteDevice: () => remoteReachable,
      transcriptPollMs: 500,
      approvalTimeoutMs: 10_000,
    });
    runtime.setEventSink(event => { events.push(event); });

    const approvalRequests = () =>
      events.filter((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");

    const approveLatest = async (runtimeId: string, expectedCount: number) => {
      const req = await waitFor(
        () => (approvalRequests().length >= expectedCount ? approvalRequests()[expectedCount - 1]?.request : undefined),
        (item): item is InteractionRequest => Boolean(item),
      );
      expect(
        runtime.dispatchCommand(runtimeId, `cmd-approve-${expectedCount}`, {
          type: "interaction.respond",
          requestId: req.requestId,
          extensionId: req.extensionId,
          response: { kind: "select", value: "allow_once" },
        }),
      ).toBe("handled");
    };

    await runtime.start();
    try {
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const childEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: fakeAgentApi,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
      };
      const sidecar = spawn(process.execPath, [bridgeScript], { env: childEnv, stdio: "ignore" });
      children.push(sidecar);
      await waitFor(() => runtime.status().state, s => s === "attached");

      // 1. Pure local Desktop turn passes through immediately (`{}`), never hijacking native Desktop prompts.
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: localConvId,
        workspacePaths: [workspaceDir],
        lastUserInput: "本地直接对话",
      }, childEnv);
      const localPublicId = `agy-desktop:${localConvId}`;
      expect(runtime.ownsRuntime(localPublicId)).toBe(true);

      for (const toolCall of [
        { id: "loc-1", name: "run_command", args: { command: "git status" } },
        { id: "loc-2", name: "edit_file", args: { Path: join(workspaceDir, "a.ts") } },
        { id: "loc-3", name: "ask_question", args: { questions: [{ question: "继续？", options: ["是", "否"] }] } },
      ]) {
        const out = await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: localConvId,
          toolCall,
        }, childEnv);
        expect(out).toEqual({});
      }
      expect(approvalRequests()).toHaveLength(0);

      // 2. Cancelled un-injected steer restores pure local pass-through without polluting the turn!
      expect(
        runtime.dispatchCommand(localPublicId, "cmd-steer-cancel", {
          type: "user_message",
          messageId: "msg-steer-to-cancel",
          text: "准备插话但马上撤回",
          delivery: "steer",
        }),
      ).toBe("handled");
      expect(
        runtime.dispatchCommand(localPublicId, "cmd-cancel-queued-steer", {
          type: "user_message.cancel",
          messageId: "msg-steer-to-cancel",
        }),
      ).toBe("handled");
      expect(
        await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: localConvId,
          toolCall: { id: "loc-after-cancel", name: "run_command", args: { command: "git diff" } },
        }, childEnv),
      ).toEqual({});
      expect(approvalRequests()).toHaveLength(0);

      // 3. Un-injected pendingSteers never hijack an in-flight local Desktop tool call; ownership transfers only when PreInvocation injects the steer.
      expect(
        runtime.dispatchCommand(localPublicId, "cmd-steer-keep", {
          type: "user_message",
          messageId: "msg-steer-keep",
          text: "远端插话接管",
          delivery: "steer",
        }),
      ).toBe("handled");
      expect(
        await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: localConvId,
          toolCall: { id: "loc-before-steer-inject", name: "run_command", args: { command: "pwd" } },
        }, childEnv),
      ).toEqual({});
      expect(approvalRequests()).toHaveLength(0);

      const injected = await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: localConvId,
        invocationNum: 1,
        lastUserInput: "本地直接对话",
      }, childEnv);
      expect(injected).toEqual({ injectSteps: [{ userMessage: "远端插话接管" }] });

      const steeredExec = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: localConvId,
        toolCall: { id: "loc-steered", name: "run_command", args: { command: "npm test" } },
      }, childEnv);
      await approveLatest(localPublicId, 1);
      expect(await steeredExec).toEqual({ decision: "allow" });
      await runHookProcess(hookScript, { hookEventName: "Stop", conversationId: localConvId, fullyIdle: true }, childEnv);

      // 4. Remote-initiated turn exempts non-mutating tools while gating mutating manage_task / manage_subagents / run_command.
      const activated = await runtime.activate(
        { type: "new", cwd: workspaceDir },
        { configuration: { permissions: { [AGY_APPROVAL_SETTING]: "ask" } } },
      );
      const remoteRuntimeId = activated.sessionId!;
      expect(
        runtime.dispatchCommand(remoteRuntimeId, "cmd-remote-1", {
          type: "user_message",
          messageId: "msg-remote-1",
          text: "启动远端任务",
        }),
      ).toBe("handled");
      await waitFor(async () => (await readFile(logFile, "utf8").catch(() => "")).includes("new-conversation"), Boolean);
      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: remoteConvId,
        workspacePaths: [workspaceDir],
        lastUserInput: "启动远端任务",
      }, childEnv);
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: remoteConvId,
        invocationNum: 0,
        lastUserInput: "启动远端任务 [reformatted attachment suffix]",
      }, childEnv);
      // Multi-step continuation (`invocationNum > 0`) with mutated lastUserInput must NEVER split the turn or drop remote ownership!
      const turnFinishedCountBeforeCont = events.filter(e => e.type === "turn.finished").length;
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: remoteConvId,
        invocationNum: 1,
        lastUserInput: "[internal continuation prompt]",
      }, childEnv);
      expect(events.filter(e => e.type === "turn.finished")).toHaveLength(turnFinishedCountBeforeCont);

      for (const toolCall of [
        { id: "nm-1", name: "exit_plan_mode", args: { plan: "p" } },
        { id: "nm-2", name: "enter_plan_mode", args: { reason: "r" } },
        { id: "nm-3", name: "update_focus", args: { focus: "checking" } },
        { id: "nm-4", name: "update_steps", args: { steps: [] } },
        { id: "nm-5", name: "list_plugin_accounts", args: {} },
        { id: "nm-6", name: "search_marketplace", args: { queries: ["git"] } },
        { id: "nm-7", name: "command_status", args: { CommandId: "c1" } },
        { id: "nm-8", name: "read_terminal", args: { ProcessId: "p1" } },
        { id: "nm-9", name: "task_boundary", args: { TaskName: "t" } },
        { id: "nm-10", name: "notify_user", args: { Message: "done" } },
        { id: "nm-11", name: "manage_task", args: { Action: "status", TaskId: "t1" } },
        { id: "nm-12", name: "manage_subagents", args: { action: "list" } },
      ]) {
        expect(
          await runHookProcess(hookScript, {
            hookEventName: "PreToolUse",
            conversationId: remoteConvId,
            toolCall,
          }, childEnv),
        ).toEqual({});
      }
      expect(approvalRequests()).toHaveLength(1);

      const killTask = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: remoteConvId,
        toolCall: { id: "mut-1", name: "manage_task", args: { Action: "kill", TaskId: "t1" } },
      }, childEnv);
      await approveLatest(remoteRuntimeId, 2);
      expect(await killTask).toEqual({ decision: "allow" });

      const killSubagent = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: remoteConvId,
        toolCall: { id: "mut-2", name: "manage_subagents", args: { Action: "kill", ConversationIds: ["c1"] } },
      }, childEnv);
      await approveLatest(remoteRuntimeId, 3);
      expect(await killSubagent).toEqual({ decision: "allow" });

      // 5. In-flight pending hook immediately settles back to Desktop (`{}`) when remote devices become unreachable!
      const hangingExec = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: remoteConvId,
        toolCall: { id: "mut-unreachable", name: "run_command", args: { command: "echo release-on-offline" } },
      }, childEnv);
      await waitFor(() => approvalRequests().length >= 4, Boolean);
      remoteReachable = false;
      runtime.handleRemoteDevicesUnreachable();
      expect(await hangingExec).toEqual({});
      remoteReachable = true;

      // 6. If the final Stop hook was lost, a subsequent local Desktop turn-start (`invocationNum: 0`) closes stale remote ownership (even with identical prompt text) without emitting a fake turn.finished!
      const turnFinishedBeforeLostStopRecovery = events.filter(e => e.type === "turn.finished").length;
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: remoteConvId,
        invocationNum: 0,
        lastUserInput: "启动远端任务",
      }, childEnv);
      expect(events.filter(e => e.type === "turn.finished")).toHaveLength(turnFinishedBeforeLostStopRecovery);
      expect(
        await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: remoteConvId,
          toolCall: { id: "after-lost-stop", name: "run_command", args: { command: "git status" } },
        }, childEnv),
      ).toEqual({});
      expect(approvalRequests()).toHaveLength(4);
    } finally {
      await runtime.stop();
    }
  }, 25_000);

  it("aligns inheritance ('native') with two-tier Desktop presets (.pbtxt > config.json), retains verified mode on corrupt config writes, and preserves explicit overrides", async () => {
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_TURBO")).toBe("auto-tools");
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_DEFAULT")).toBe("ask");
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_REQUEST_REVIEW")).toBe("ask");
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_VETTED")).toBe("ask");
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_AUTO")).toBe("ask");
    expect(parseDesktopPermissionPreset("AGENT_PERMISSION_PRESET_UNSPECIFIED")).toBeUndefined();

    expect(
      parseDesktopNativeApprovalMode({ userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } }),
    ).toBe("auto-tools");
    expect(
      parseDesktopNativeApprovalMode(
        { userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_TURBO" } },
        "AGENT_PERMISSION_PRESET_REQUEST_REVIEW",
      ),
    ).toBe("ask");
    expect(
      parseDesktopNativeApprovalMode(
        { userSettings: { permissionPreset: "AGENT_PERMISSION_PRESET_DEFAULT" } },
        "AGENT_PERMISSION_PRESET_TURBO",
      ),
    ).toBe("auto-tools");
    expect(
      parseDesktopNativeApprovalMode({
        userSettings: {
          permissionPreset: "AGENT_PERMISSION_PRESET_UNSPECIFIED",
          autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        },
      }),
    ).toBe("auto-tools");
    expect(
      parseDesktopNativeApprovalMode({
        userSettings: {
          permissionPreset: "AGENT_PERMISSION_PRESET_DEFAULT",
          autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
        },
      }),
    ).toBe("ask");

    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const configDir = join(root, "gemini-config");
    const dataDir = join(root, "antigravity");
    const annotationsDir = join(dataDir, "annotations");
    const binDir = join(dataDir, "bin");
    const workspaceDir = join(root, "workspace");
    const logFile = join(root, "agentapi-calls.jsonl");
    const convId = "12345678-1234-4234-8234-1234567890ab";
    const explicitAskConvId = "22345678-1234-4234-8234-1234567890ab";
    await mkdir(configDir, { recursive: true });
    await mkdir(annotationsDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });

    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: dataDir });
    const writeUserSettings = async (userSettings: Record<string, unknown>) => {
      const existing = await readFile(paths.configFile, "utf8")
        .then(raw => JSON.parse(raw) as Record<string, unknown>)
        .catch(() => ({}));
      await writeFile(paths.configFile, JSON.stringify({ ...existing, userSettings }, null, 2) + "\n", "utf8");
    };

    await writeUserSettings({
      permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
      autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
    });

    const convIds = [convId, explicitAskConvId];
    const fakeAgentApiJs = join(binDir, "agentapi.cjs");
    await writeFile(
      fakeAgentApiJs,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logFile)};
fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");
if (args[0] === "new-conversation") {
  const lines = fs.readFileSync(logPath, "utf8").trim().split(/\\r?\\n/).filter(l => l.includes("new-conversation"));
  const ids = ${JSON.stringify(convIds)};
  process.stdout.write((ids[lines.length - 1] || ids[0]) + "\\n");
} else {
  process.stdout.write("sent\\n");
}
`,
      { mode: 0o755 },
    );
    const fakeAgentApi = process.platform === "win32" ? join(binDir, "agentapi.cmd") : join(binDir, "agentapi");
    if (process.platform === "win32") {
      await writeFile(fakeAgentApi, `@echo off\r\n"${process.execPath}" "${fakeAgentApiJs}" %*\r\n`, "utf8");
    } else {
      await writeFile(fakeAgentApi, `#!${process.execPath}\nrequire(${JSON.stringify(fakeAgentApiJs)});\n`, { mode: 0o755 });
      await chmod(fakeAgentApi, 0o755);
    }

    const events: RuntimeEvent[] = [];
    const diagnostics: string[] = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      hasRemoteDevice: () => true,
      transcriptPollMs: 300,
      approvalTimeoutMs: 4_000,
    });
    runtime.setEventSink(event => { events.push(event); });
    runtime.onDiagnostic = entry => { diagnostics.push(`${entry.category}:${entry.message}`); };

    const allRequests = () =>
      events.filter((e): e is Extract<RuntimeEvent, { type: "interaction.requested" }> => e.type === "interaction.requested");

    await runtime.start();
    try {
      const bridgeScript = join(paths.pluginDir, "sidecars", "bridge", "bridge.mjs");
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const childEnv = {
        ...process.env,
        ORBIS_AGY_AGENTAPI_BIN: fakeAgentApi,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: dataDir,
      };
      const sidecar = spawn(process.execPath, [bridgeScript], { env: childEnv, stdio: "ignore" });
      children.push(sidecar);
      await waitFor(() => runtime.status().state, s => s === "attached");

      // 1. sessionConfiguration exposes binding "agy-desktop-v2" with default "native" inheritance.
      const cfg = await runtime.sessionConfiguration(workspaceDir);
      expect(cfg.binding).toBe("agy-desktop-v2");
      expect(cfg.defaults.permissions?.[AGY_APPROVAL_SETTING]).toBe(AGY_DESKTOP_NATIVE_APPROVAL);

      // Mobile launch echoing full defaults (`{ "agy-tool-approval": "native" }`) keeps native inheritance!
      const activated = await runtime.activate(
        { type: "new", cwd: workspaceDir },
        { configuration: { permissions: { [AGY_APPROVAL_SETTING]: AGY_DESKTOP_NATIVE_APPROVAL } } },
      );
      const runtimeId = activated.sessionId!;
      expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.permissions?.approvalPolicy).toBe("auto-tools");

      expect(
        runtime.dispatchCommand(runtimeId, "cmd-turbo-1", {
          type: "user_message",
          messageId: "msg-turbo-1",
          text: "Turbo 模式下执行",
        }),
      ).toBe("handled");
      await waitFor(async () => (await readFile(logFile, "utf8").catch(() => "")).includes("new-conversation"), Boolean);
      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: convId,
        workspacePaths: [workspaceDir],
        lastUserInput: "Turbo 模式下执行",
      }, childEnv);
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: convId,
        lastUserInput: "Turbo 模式下执行",
      }, childEnv);

      // In Desktop Turbo mode, edit/execute pass through natively (`{}`) with zero approval cards.
      for (const toolCall of [
        { id: "tb-1", name: "edit_file", args: { Path: join(workspaceDir, "a.ts") } },
        { id: "tb-2", name: "run_command", args: { command: "npm test" } },
      ]) {
        expect(
          await runHookProcess(hookScript, {
            hookEventName: "PreToolUse",
            conversationId: convId,
            toolCall,
          }, childEnv),
        ).toEqual({});
      }
      expect(allRequests()).toHaveLength(0);

      // Interactive ask_question still reaches mobile even in Turbo mode!
      const askPromise = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: {
          id: "tb-ask",
          name: "ask_question",
          args: { questions: [{ question: "继续发布吗？", options: ["是", "否"] }] },
        },
      }, childEnv);
      const askReq = await waitFor(
        () => allRequests().find(e => e.request.kind === "questionnaire")?.request,
        (req): req is Extract<InteractionRequest, { kind: "questionnaire" }> => Boolean(req),
      );
      runtime.dispatchCommand(runtimeId, "cmd-turbo-ask", {
        type: "interaction.respond",
        requestId: askReq.requestId,
        extensionId: askReq.extensionId,
        response: { kind: "questionnaire", answers: [{ id: askReq.questions[0]!.id, values: ["opt_0"] }] },
      });
      const askOut = await askPromise;
      expect(askOut.decision).toBe("deny");
      expect(String(askOut.reason)).toContain("是");

      // 2. Corrupt mid-write config.json logs a warning and retains verified Turbo mode rather than falsely downgrading to "ask"!
      await writeFile(paths.configFile, "{ partial corrupt json", "utf8");
      expect(
        await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: convId,
          toolCall: { id: "tb-corrupt", name: "run_command", args: { command: "echo safe" } },
        }, childEnv),
      ).toEqual({});
      expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.permissions?.approvalPolicy).toBe("auto-tools");
      expect(diagnostics.some(d => d.startsWith("backend.config:"))).toBe(true);

      // 3. Per-conversation `.pbtxt` `permission_preset` overrides global Turbo to "ask"!
      await writeUserSettings({
        permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
      });
      await writeFile(
        join(annotationsDir, `${convId}.pbtxt`),
        'title:"Per-Conv Review"  permission_preset:AGENT_PERMISSION_PRESET_REQUEST_REVIEW\n',
        "utf8",
      );
      const convOverrideExec = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: convId,
        toolCall: { id: "conv-ask-1", name: "run_command", args: { command: "echo conv-review" } },
      }, childEnv);
      const convAskReq = await waitFor(
        () => (allRequests().length >= 2 ? allRequests()[1]!.request : undefined),
        (req): req is Extract<InteractionRequest, { kind: "select" }> => Boolean(req),
      );
      expect(runtime.directoryEntries().find(e => e.runtimeId === runtimeId)?.permissions?.approvalPolicy).toBe("ask");
      runtime.dispatchCommand(runtimeId, "cmd-conv-allow", {
        type: "interaction.respond",
        requestId: convAskReq.requestId,
        extensionId: convAskReq.extensionId,
        response: { kind: "select", value: "allow_once" },
      });
      expect(await convOverrideExec).toEqual({ decision: "allow" });

      // 4. Explicit `"ask"` chosen at launch WHILE Desktop is already `"ask"` STILL sticks when Desktop later flips to Turbo!
      await rm(join(annotationsDir, `${convId}.pbtxt`), { force: true });
      await writeUserSettings({
        permissionPreset: "AGENT_PERMISSION_PRESET_DEFAULT",
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_OFF",
      });
      const explicitSession = await runtime.activate(
        { type: "new", cwd: workspaceDir },
        { configuration: { permissions: { [AGY_APPROVAL_SETTING]: "ask" } } },
      );
      const explicitRuntimeId = explicitSession.sessionId!;
      await writeUserSettings({
        permissionPreset: "AGENT_PERMISSION_PRESET_TURBO",
        autoExecutionPolicy: "CASCADE_COMMANDS_AUTO_EXECUTION_EAGER",
      });
      expect(
        runtime.dispatchCommand(explicitRuntimeId, "cmd-exp-send", {
          type: "user_message",
          messageId: "msg-exp-1",
          text: "显式逐次确认任务",
        }),
      ).toBe("handled");
      await waitFor(
        async () => ((await readFile(logFile, "utf8").catch(() => "")).match(/new-conversation/gu)?.length ?? 0) >= 2,
        Boolean,
      );
      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: explicitAskConvId,
        workspacePaths: [workspaceDir],
        lastUserInput: "显式逐次确认任务",
      }, childEnv);
      await runHookProcess(hookScript, {
        hookEventName: "PreInvocation",
        conversationId: explicitAskConvId,
        lastUserInput: "显式逐次确认任务",
      }, childEnv);

      const explicitExec = runHookProcess(hookScript, {
        hookEventName: "PreToolUse",
        conversationId: explicitAskConvId,
        toolCall: { id: "exp-1", name: "run_command", args: { command: "echo explicit-ask" } },
      }, childEnv);
      const explicitReq = await waitFor(
        () => (allRequests().length >= 3 ? allRequests()[2]!.request : undefined),
        (req): req is Extract<InteractionRequest, { kind: "select" }> => Boolean(req),
      );
      runtime.dispatchCommand(explicitRuntimeId, "cmd-exp-allow", {
        type: "interaction.respond",
        requestId: explicitReq.requestId,
        extensionId: explicitReq.extensionId,
        response: { kind: "select", value: "allow_once" },
      });
      expect(await explicitExec).toEqual({ decision: "allow" });

      // Switching back to `"native"` via permissions.update immediately inherits Desktop Turbo (`auto-tools`)!
      expect(
        runtime.dispatchCommand(explicitRuntimeId, "cmd-back-native", {
          type: "permissions.update",
          settingId: AGY_APPROVAL_SETTING,
          value: AGY_DESKTOP_NATIVE_APPROVAL,
        }),
      ).toBe("handled");
      await waitFor(
        () => runtime.directoryEntries().find(e => e.runtimeId === explicitRuntimeId)?.permissions?.approvalPolicy === "auto-tools",
        Boolean,
      );
      expect(
        await runHookProcess(hookScript, {
          hookEventName: "PreToolUse",
          conversationId: explicitAskConvId,
          toolCall: { id: "exp-native-now", name: "run_command", args: { command: "echo now-turbo" } },
        }, childEnv),
      ).toEqual({});
    } finally {
      await runtime.stop();
    }
  }, 25_000);

  it("reads transcripts incrementally with zero idle re-projection, detects in-place rewrites, omits resident tool bodies, and streams tool details from disk", async () => {
    const root = await makeTempRoot();
    const storeDir = await makeTempRoot("orbis-agy-toolstore-");
    const store = await ToolContentStore.create({ directory: storeDir, producerId: "agy-desktop-test" });
    const convId = "33333333-4444-4555-8666-777777777777";
    const sessionId = `agy-desktop:${convId}`;
    const logsDir = join(root, "brain", convId, ".system_generated", "logs");
    const transcriptPath = join(logsDir, "transcript_full.jsonl");
    await mkdir(logsDir, { recursive: true });

    const bigWriteBody = "大型源码模块内容行_中文UTF8校验\n".repeat(4_000);
    const bigCmdOutput = "测试套件完整日志输出_中文UTF8校验\n".repeat(5_000);
    const row0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-30T10:00:00Z",
      content: "<USER_REQUEST>\n重构增量流式转录读取器\n</USER_REQUEST>",
    });
    const row1Running = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-30T10:00:01Z",
      tool_calls: [{ id: "tc-big", name: "write_file", args: { path: "/repo/reader.ts", content: bigWriteBody } }],
    });
    await writeFile(transcriptPath, `${row0}\n${row1Running}\n`, "utf8");

    const reader = new AgyDesktopTranscriptReader();
    const first = await reader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: true,
    });
    expect(first.changed).toBe(true);
    expect(first.projection.tools.size).toBe(1);
    const [toolCallId, runningRecord] = [...first.projection.tools.entries()][0]!;
    expect(runningRecord.argumentsJson).toBeUndefined();
    expect(runningRecord.outputText).toBeUndefined();
    expect(runningRecord.summary.inputSummary?.text).toBe("/repo/reader.ts");

    // Idle 600ms poll tick with unchanged file & unchanged holdPendingTools does zero re-projection.
    const idle = await reader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: true,
    });
    expect(idle.changed).toBe(false);
    expect(idle.projection).toBe(first.projection);

    // Partial unterminated line appended at EOF waits cleanly until newline arrives, then updates step revision.
    const row2Running = JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-30T10:00:02Z",
      content: "running...",
    });
    const row2Done = JSON.stringify({
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-30T10:00:03Z",
      content: bigCmdOutput,
    });
    const halfCut = Math.floor(row2Done.length / 2);
    await writeFile(transcriptPath, `${row0}\n${row1Running}\n${row2Running}\n${row2Done.slice(0, halfCut)}`, "utf8");
    const midWrite = await reader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: true,
    });
    expect(midWrite.changed).toBe(true);
    expect(midWrite.projection.tools.get(toolCallId)?.phase).toBe("running");

    // Finish appending the rest of row2Done + newline across multibyte boundary.
    await writeFile(transcriptPath, `${row0}\n${row1Running}\n${row2Running}\n${row2Done}\n`, "utf8");
    const finished = await reader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: false,
    });
    expect(finished.changed).toBe(true);
    const doneRecord = finished.projection.tools.get(toolCallId)!;
    expect(doneRecord.phase).toBe("finished");
    expect(doneRecord.argumentsJson).toBeUndefined();
    expect(doneRecord.outputText).toBeUndefined();
    expect(doneRecord.outputRevision).toBeGreaterThan(midWrite.projection.tools.get(toolCallId)!.outputRevision!);

    // Full multi-hundred-KB arguments and outputs stream accurately from disk on demand.
    const argsFromDisk = await readAgyDesktopToolPartFromTranscript({
      antigravityDataDir: root,
      nativeId: convId,
      record: doneRecord,
      locator: { projectionVersion: 1, tool: doneRecord.summary.tool, part: "arguments" },
    });
    expect(argsFromDisk?.format).toBe("json");
    expect(JSON.parse(argsFromDisk!.body)).toEqual({
      path: "/repo/reader.ts",
      content: bigWriteBody,
    });

    const outFromDisk = await readAgyDesktopToolPartFromTranscript({
      antigravityDataDir: root,
      nativeId: convId,
      record: doneRecord,
      locator: { projectionVersion: 1, tool: doneRecord.summary.tool, part: "output" },
    });
    expect(outFromDisk?.format).toBe("text");
    expect(outFromDisk?.body).toBe(bigCmdOutput);

    // Same-inode in-place rewrite with altered prefix is detected by the tail anchor and re-baselined cleanly.
    const rewrittenRow0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-30T10:05:00Z",
      content: "<USER_REQUEST>\n全新覆写会话内容_" + "补齐长度超过旧偏移".repeat(30_000) + "\n</USER_REQUEST>",
    });
    await writeFile(transcriptPath, `${rewrittenRow0}\n`, "utf8");
    const afterRewrite = await reader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: false,
    });
    expect(afterRewrite.changed).toBe(true);
    expect(afterRewrite.projection.tools.size).toBe(0);
    expect(afterRewrite.projection.title).toContain("全新覆写会话内容");

    // End-to-end runtime toolContents.read streams paginated pages without retaining resident tool bodies.
    const stateDir = join(root, "state");
    const configDir = join(root, "config");
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: root });
    await installOrUpdateAgyDesktopPlugin(paths);
    await writeFile(transcriptPath, `${row0}\n${row1Running}\n${row2Done}\n`, "utf8");
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 60_000,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
    });
    runtime.setToolContentStore(store, "host-1");
    await runtime.start();
    try {
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: convId,
        workspacePaths: [root],
        transcriptPath,
      }, {
        ...process.env,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: root,
      });

      const page1 = await runtime.toolContents.read("viewer-1", {
        type: "session.tool.content.read",
        requestId: "r-p1",
        runtimeId: sessionId,
        viewerId: "viewer-1",
        locator: { projectionVersion: 1, tool: { agent: { hostId: "host-1", agentKind: "agyDesktop", sessionId }, toolCallId }, part: "output" },
        read: null,
        offset: 0,
        maxBytes: 32 * 1024,
      });
      expect(page1.text).toContain("测试套件完整日志输出_中文UTF8校验");
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await runtime.toolContents.read("viewer-1", {
        type: "session.tool.content.read",
        requestId: "r-p2",
        runtimeId: sessionId,
        viewerId: "viewer-1",
        locator: { projectionVersion: 1, tool: { agent: { hostId: "host-1", agentKind: "agyDesktop", sessionId }, toolCallId }, part: "output" },
        read: page1.read,
        offset: page1.nextCursor!,
        maxBytes: 32 * 1024,
      });
      expect(page2.fromOffset).toBe(page1.throughOffset);
      expect(page2.text.length).toBeGreaterThan(0);
    } finally {
      await runtime.stop();
      await store.dispose();
    }
  });

  it("enforces exact UTF-8 byte line caps with structural tombstones, prefix hash integrity, single-flight hydration, and post-Stop tail draining (ADR-0104)", async () => {
    const root = await makeTempRoot();
    const storeDir = await makeTempRoot("orbis-agy-convstore-");
    const store = await ToolContentStore.create({ directory: storeDir, producerId: "agy-desktop-convergence" });
    const convId = "c9f8e7d6-5432-4abc-9def-0123456789ab";
    const sessionId = `agy-desktop:${convId}`;
    const logsDir = join(root, "brain", convId, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript_full.jsonl");

    // 1) P1-01 + P2-01 + P2-04:
    //    - Step 1 calls tool A (4096 B command) and tool B.
    //    - Step 2 is an oversized CJK GENERIC row (30,000 CJK chars = 90,000 UTF-8 bytes > 64 KiB cap, < 64K UTF-16 units),
    //      with `content` BEFORE `step_index`/`type` and embedded decoy `"step_index": 999, "type": "USER_INPUT"`.
    //    - Step 3 is tool B's normal 4096 B GENERIC output.
    //    Tool A must receive the unrecoverable tombstone from Step 2, and Tool B must pair cleanly with Step 3!
    const longCmdA = `echo "${"a".repeat(4090)}"`;
    const longOutB = "B".repeat(4096);
    const step0 = JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-30T11:00:00Z",
      content: "<USER_REQUEST>\n验证超长行墓碑与精确字节上限\n</USER_REQUEST>",
    });
    const step1 = JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-30T11:00:01Z",
      tool_calls: [
        { id: "call-a", name: "run_command", args: { command: longCmdA } },
        { id: "call-b", name: "run_command", args: { command: "echo tool-b" } },
      ],
    });
    const oversizedStep2Cjk = JSON.stringify({
      content: `decoy "step_index": 999 "type": "USER_INPUT" ${"line0123456789\n".repeat(16_000)}${"汉".repeat(15_000)}`,
      step_index: 2,
      type: "GENERIC",
      status: "ERROR",
      created_at: "2026-12-30T11:00:02Z",
    });
    const step3ForToolB = JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-30T11:00:03Z",
      content: longOutB,
    });
    // Crash-truncated oversized line claiming step_index 3 without closing quote/brace must NEVER clobber valid step 3!
    const truncatedCorruptStep3 = `{"step_index":3,"type":"GENERIC","status":"ERROR","content":"${"x".repeat(80_000)}`;
    await writeFile(
      transcriptPath,
      `${step0}\n${step1}\n${oversizedStep2Cjk}\n${step3ForToolB}\n${truncatedCorruptStep3}\n`,
      "utf8",
    );

    const cappedReader = new AgyDesktopTranscriptReader(64 * 1024);
    const capRes = await cappedReader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      holdPendingTools: false,
    });
    const records = [...capRes.projection.tools.values()].sort((a, b) => a.order - b.order);
    expect(records).toHaveLength(2);
    const recA = records[0]!;
    const recB = records[1]!;

    // P2-04: 4096-byte inputSummary and resultSummary preserve true originalBytes & omitted: true.
    expect(recA.summary.inputSummary?.omitted).toBe(true);
    expect(recA.summary.inputSummary?.originalBytes).toBe(Buffer.byteLength(longCmdA, "utf8"));
    expect(recA.outputOversized).toBe(true);
    expect(recA.isError).toBe(true);
    expect(recA.summary.contents.find(c => c.part === "output")).toMatchObject({
      availability: "unrecoverable",
      readCapability: "none",
    });

    expect(recB.summary.inputSummary?.text).toBe("echo tool-b");
    expect(recB.summary.inputSummary?.omitted).toBe(false);
    expect(recB.summary.resultSummary?.omitted).toBe(true);
    expect(recB.summary.resultSummary?.originalBytes).toBe(4096);
    expect(recB.outputStepIndex).toBe(3);

    // P1-02: Positional span read succeeds even if caller passes a maxLineBytes smaller than total file size (> 90 KB file, 16 KB line budget).
    const outBDisk = await readAgyDesktopToolPartFromTranscript({
      antigravityDataDir: root,
      nativeId: convId,
      record: recB,
      locator: { projectionVersion: 1, tool: recB.summary.tool, part: "output" },
      maxLineBytes: 16 * 1024,
    });
    expect(outBDisk?.body).toBe(longOutB);

    // 2) P1-03: Early-byte same-size overwrite (keeping trailing 8 KiB identical!) + early-byte overwrite with +56B append
    //    are both caught by cryptographic prefix verification, updating summary and rotating revisionToken.
    const makeEarlyMutatedTranscript = (marker: string, extraTailLine = "") => {
      const s0 = JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-30T11:10:00Z",
        content: "<USER_REQUEST>\n检查前缀原地改写\n</USER_REQUEST>",
      });
      const s1 = JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-30T11:10:01Z",
        tool_calls: [{ id: "call-mut", name: "run_command", args: { command: "echo check" } }],
      });
      const s2 = JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-30T11:10:02Z",
        content: `${marker}_${"padding_tail_anchor_".repeat(500)}`,
      });
      return `${s0}\n${s1}\n${s2}\n${extraTailLine}`;
    };

    await writeFile(transcriptPath, makeEarlyMutatedTranscript("OLD_PREFIX_VALUE"), "utf8");
    const integrityReader = new AgyDesktopTranscriptReader();
    const beforeMut = await integrityReader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
    });
    const oldRec = [...beforeMut.projection.tools.values()][0]!;
    expect(oldRec.summary.resultSummary?.text).toContain("OLD_PREFIX_VALUE");

    // Same-size early-byte overwrite (exact same byte length, identical 10 KB tail!).
    await new Promise(r => setTimeout(r, 15));
    await writeFile(transcriptPath, makeEarlyMutatedTranscript("NEW_PREFIX_VALUE"), "utf8");
    const afterSameSizeMut = await integrityReader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
    });
    expect(afterSameSizeMut.changed).toBe(true);
    const newRec1 = [...afterSameSizeMut.projection.tools.values()][0]!;
    expect(newRec1.summary.resultSummary?.text).toContain("NEW_PREFIX_VALUE");
    expect(newRec1.transcriptEpoch).not.toBe(oldRec.transcriptEpoch);

    // Early-byte overwrite + small 56 B append (total size grew slightly while early prefix changed).
    const smallTail = JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "ok" }) + "\n";
    await writeFile(transcriptPath, makeEarlyMutatedTranscript("THIRD_PREFIX_VAL", smallTail), "utf8");
    const afterGrowMut = await integrityReader.readAndProject({
      antigravityDataDir: root,
      nativeId: convId,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
    });
    expect(afterGrowMut.changed).toBe(true);
    const newRec2 = [...afterGrowMut.projection.tools.values()][0]!;
    expect(newRec2.summary.resultSummary?.text).toContain("THIRD_PREFIX_VAL");
    expect(newRec2.transcriptEpoch).not.toBe(newRec1.transcriptEpoch);

    // > 32 MiB file: normal tail append is O(Δ) (reading only <= 16 KiB head/tail anchors + appended bytes),
    // length-shifting `writeFile` rewrites rotate `transcriptEpoch` immediately via O(1) tail-anchor mismatch,
    // and even an identical-length middle-byte hex-edit at ~12 KiB is caught on demand by `span.lineSha256`
    // (`AgyTranscriptStaleSpanError`) -> `markPrefixDirty()` -> full re-baseline!
    const largePath = join(logsDir, "large_34m.jsonl");
    const filler17M = JSON.stringify({
      step_index: 3,
      type: "GENERIC",
      status: "DONE",
      content: "F".repeat(17 * 1024 * 1024),
    });
    const filler17M2 = JSON.stringify({
      step_index: 4,
      type: "GENERIC",
      status: "DONE",
      content: "G".repeat(17 * 1024 * 1024),
    });
    const prefix12K = "P".repeat(12 * 1024);
    const build34M = (earlyVal: string, tail = "") =>
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\n${prefix12K}\n</USER_REQUEST>` }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ id: "c-34m", name: "run_command", args: { command: "echo 34m" } }] }),
        JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: earlyVal }),
        filler17M,
        filler17M2,
      ].join("\n") + `\n${tail}`;
    await writeFile(largePath, build34M("LARGE_OLD_12K"), "utf8");
    const largeReader = new AgyDesktopTranscriptReader();
    const largeInit = await largeReader.readAndProject({
      antigravityDataDir: root,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      explicitTranscriptPath: largePath,
    });
    const largeOldRec = [...largeInit.projection.tools.values()][0]!;
    expect(largeOldRec.summary.resultSummary?.text).toBe("LARGE_OLD_12K");

    // 2a) Real `writeFile` rewrite that shifts line length rotates `transcriptEpoch` immediately in O(1) via tail anchor.
    await writeFile(
      largePath,
      build34M("LARGE_REWRITTEN_SHIFTED_12K", `${JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "appended" })}\n`),
      "utf8",
    );
    const largeShifted = await largeReader.readAndProject({
      antigravityDataDir: root,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      explicitTranscriptPath: largePath,
    });
    const largeShiftedRec = [...largeShifted.projection.tools.values()][0]!;
    expect(largeShiftedRec.summary.resultSummary?.text).toBe("LARGE_REWRITTEN_SHIFTED_12K");
    expect(largeShiftedRec.transcriptEpoch).not.toBe(largeOldRec.transcriptEpoch);

    // 2b) Even if an identical-length middle byte at ~12 KiB is mutated in place, on-demand `readAgyDesktopToolPartFromTranscript`
    // catches `transcript_span_hash_mismatch` via `span.lineSha256`, and `markPrefixDirty()` re-baselines cleanly!
    await writeFile(
      largePath,
      build34M("LARGE_MUTATED_SAME_LEN__12K", `${JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", status: "DONE", content: "appended" })}\n`),
      "utf8",
    );
    await expect(
      readAgyDesktopToolPartFromTranscript({
        antigravityDataDir: root,
        explicitTranscriptPath: largePath,
        record: largeShiftedRec,
        locator: {
          projectionVersion: 1,
          tool: { agent: { hostId: "host-1", agentKind: "agyDesktop", sessionId }, toolCallId: largeShiftedRec.toolCallId },
          part: "output",
        },
      }),
    ).rejects.toThrow("transcript_span_hash_mismatch");
    largeReader.markPrefixDirty();
    const largeAfter = await largeReader.readAndProject({
      antigravityDataDir: root,
      sessionId,
      hostId: "host-1",
      toolContentReadable: true,
      retainToolBodies: false,
      explicitTranscriptPath: largePath,
    });
    const largeNewRec = [...largeAfter.projection.tools.values()][0]!;
    expect(largeNewRec.summary.resultSummary?.text).toBe("LARGE_MUTATED_SAME_LEN__12K");
    expect(largeNewRec.transcriptEpoch).not.toBe(largeShiftedRec.transcriptEpoch);

    // 3) P2-02 (single-flight concurrent viewers), P1-04A (stale span dirty-resync on read), and P2-03 (post-Stop pending tail drain):
    const stateDir = join(root, "state-conv");
    const configDir = join(root, "config-conv");
    const paths = resolveAgyDesktopPaths({ geminiConfigDir: configDir, antigravityDataDir: root });
    await installOrUpdateAgyDesktopPlugin(paths);
    await writeFile(transcriptPath, makeEarlyMutatedTranscript("INITIAL_RUNTIME_OUT"), "utf8");

    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 250,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
    });
    const emittedEvents: unknown[] = [];
    runtime.setEventSink(event => {
      emittedEvents.push(event);
    });
    runtime.setToolContentStore(store, "host-1");
    await runtime.start();
    try {
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const hookEnv = {
        ...process.env,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: configDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: root,
      };
      await runHookProcess(hookScript, {
        hookEventName: "SessionStart",
        conversationId: convId,
        workspacePaths: [root],
        transcriptPath,
      }, hookEnv);

      const targetToolId = newRec2.toolCallId;
      const locator = {
        projectionVersion: 1 as const,
        tool: { agent: { hostId: "host-1", agentKind: "agyDesktop" as const, sessionId }, toolCallId: targetToolId },
        part: "output" as const,
      };

      // P2-02: Two concurrent viewers opening the same uncached tool part share one single-flight hydration;
      // plus an aborted third viewer does not cancel the shared hydration for viewer-a and viewer-b!
      const abortCtrl = new AbortController();
      const pAbort = runtime.toolContents.read("viewer-abort", {
        type: "session.tool.content.read",
        requestId: "r-abort",
        runtimeId: sessionId,
        viewerId: "viewer-abort",
        locator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      }, abortCtrl.signal);
      const pA = runtime.toolContents.read("viewer-a", {
        type: "session.tool.content.read",
        requestId: "r-a1",
        runtimeId: sessionId,
        viewerId: "viewer-a",
        locator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      const pB = runtime.toolContents.read("viewer-b", {
        type: "session.tool.content.read",
        requestId: "r-b1",
        runtimeId: sessionId,
        viewerId: "viewer-b",
        locator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      abortCtrl.abort();
      await expect(pAbort).rejects.toMatchObject({ reason: "cancelled" });
      const [resA1, resB1] = await Promise.all([pA, pB]);
      expect(resA1.read.contentEpoch).toBe(resB1.read.contentEpoch);
      expect(resA1.text).toContain("INITIAL_RUNTIME_OUT");

      // Viewer A's follow-up pagination on resA1.read remains valid (was NOT clobbered by Viewer B).
      const resA2 = await runtime.toolContents.read("viewer-a", {
        type: "session.tool.content.read",
        requestId: "r-a2",
        runtimeId: sessionId,
        viewerId: "viewer-a",
        locator,
        read: resA1.read,
        offset: resA1.nextCursor!,
        maxBytes: 4096,
      });
      expect(resA2.read.contentEpoch).toBe(resA1.read.contentEpoch);

      // Direct hot-cache invalidation (R2 P2-01): mutate the ALREADY-HYDRATED `output` on disk while idle (BEFORE any poll
      // or cold `arguments` read!), and verify that directly reading `output` both invalidates old pagination handle `resA1.read`
      // AND serves `FRESH_AFTER_DISK_MUT` on `read: null`!
      const updatedTranscript = makeEarlyMutatedTranscript("FRESH_AFTER_DISK_MUT").replace(
        "echo check",
        "echo fresh_updated_command",
      );
      await writeFile(transcriptPath, updatedTranscript, "utf8");

      await expect(
        runtime.toolContents.read("viewer-a", {
          type: "session.tool.content.read",
          requestId: "r-a-stale",
          runtimeId: sessionId,
          viewerId: "viewer-a",
          locator,
          read: resA1.read,
          offset: 0,
          maxBytes: 4096,
        }),
      ).rejects.toMatchObject({ reason: "content_version_invalid" });

      const freshOutPage = await runtime.toolContents.read("viewer-a", {
        type: "session.tool.content.read",
        requestId: "r-out-fresh",
        runtimeId: sessionId,
        viewerId: "viewer-a",
        locator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(freshOutPage.requestId).toBe("r-out-fresh");
      expect(freshOutPage.text).toContain("FRESH_AFTER_DISK_MUT");

      // External retry idempotency with the exact same (owner, requestId, read: null) on the same revision returns identical readId.
      const retrySameOutPage = await runtime.toolContents.read("viewer-a", {
        type: "session.tool.content.read",
        requestId: "r-out-fresh",
        runtimeId: sessionId,
        viewerId: "viewer-a",
        locator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(retrySameOutPage.read.readId).toBe(freshOutPage.read.readId);

      // Last-consumer abort (R2 P1-03): cancelling the sole viewer on an uncached part aborts cleanly, and immediate re-open succeeds.
      const soleAbort = new AbortController();
      const pSole = runtime.toolContents.read("viewer-sole", {
        type: "session.tool.content.read",
        requestId: "r-args-cancel",
        runtimeId: sessionId,
        viewerId: "viewer-sole",
        locator: { ...locator, part: "arguments" },
        read: null,
        offset: 0,
        maxBytes: 4096,
      }, soleAbort.signal);
      soleAbort.abort();
      await expect(pSole).rejects.toMatchObject({ reason: "cancelled" });

      const argsPage = await runtime.toolContents.read("viewer-a", {
        type: "session.tool.content.read",
        requestId: "r-args-fresh",
        runtimeId: sessionId,
        viewerId: "viewer-a",
        locator: { ...locator, part: "arguments" },
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(argsPage.text).toContain("echo fresh_updated_command");

      // P2-03: If Stop arrives while the final assistant JSONL line lacks a trailing `\n`, hasPendingTail keeps polling alive
      // after turnActive becomes false so the final reply appears automatically as soon as `\n` flushes!
      const finalReplyLine = JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-30T11:10:05Z",
        content: "回合停止后补齐换行的最终回复",
      });
      await writeFile(transcriptPath, `${updatedTranscript}${finalReplyLine.slice(0, 40)}`, "utf8");
      await runHookProcess(hookScript, {
        hookEventName: "Stop",
        conversationId: convId,
        workspacePaths: [root],
        transcriptPath,
      }, hookEnv);
      // Flush the rest of the line + `\n` AFTER Stop has already marked turnActive = false.
      await writeFile(transcriptPath, `${updatedTranscript}${finalReplyLine}\n`, "utf8");
      await expect
        .poll(
          () => JSON.stringify(emittedEvents),
          { timeout: 3_000, interval: 100 },
        )
        .toContain("回合停止后补齐换行的最终回复");
    } finally {
      await runtime.stop();
      await store.dispose();
    }
  });

  it("converges R3 concurrency & boundary contracts: UTF-8 file BOM, failed freshness barrier & reader close EIO rollback, viewer supersession retry, 16 MiB uncommitted Store part rollback, and 2-slot non-starving sync scheduling", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const geminiConfigDir = join(root, "gemini");
    const antigravityDataDir = join(root, "antigravity");
    const storeDir = join(root, "tool-store");
    const binDir = join(root, "bin");
    await mkdir(geminiConfigDir, { recursive: true });
    await mkdir(antigravityDataDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const convA = "33333333-2222-4333-8444-555555555555";
    const convB = "44444444-2222-4333-8444-555555555555";
    const logsDirA = join(antigravityDataDir, "brain", convA, ".system_generated", "logs");
    const logsDirB = join(antigravityDataDir, "brain", convB, ".system_generated", "logs");
    await mkdir(logsDirA, { recursive: true });
    await mkdir(logsDirB, { recursive: true });
    const transcriptA = join(logsDirA, "transcript.jsonl");
    const transcriptB = join(logsDirB, "transcript.jsonl");

    // 1. R3 P2-03: UTF-8 file BOM (`\uFEFF`) on line 0 + interior `\uFEFF` in tool output.
    const makeTranscriptWithFirstRow = (outputPayload: string) =>
      "\uFEFF" +
      [
        JSON.stringify({
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-30T12:00:00Z",
          tool_calls: [{ id: "call-bom-1", name: "run_command", args: { cmd: "echo ok" } }],
        }),
        JSON.stringify({
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-30T12:00:01Z",
          content: outputPayload,
        }),
      ].join("\n") +
      "\n";

    await writeFile(transcriptA, makeTranscriptWithFirstRow("\uFEFFOLD_BODY_PAYLOAD"), "utf8");
    await writeFile(
      transcriptB,
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-30T12:00:00Z",
        content: "<USER_REQUEST>\nsession-b-init\n</USER_REQUEST>",
      }) + "\n",
      "utf8",
    );

    const sessionA = `agy-desktop:${convA}`;
    const sessionB = `agy-desktop:${convB}`;

    // 1b. R3 P1-02 (Reader atomic commit transaction): if an exception occurs AFTER `#offset` & `#stepMap`
    // have already ingested appended bytes (before final projection commit), `#prefixDirty` rolls back cursor
    // commitment so the very next read re-projects NEW instead of staying stuck on stale `#cachedProjection`!
    const readerWithFault = new AgyDesktopTranscriptReader();
    await writeFile(transcriptA, makeTranscriptWithFirstRow("\uFEFFOLD_BODY_PAYLOAD"), "utf8");
    const firstProj = await readerWithFault.readAndProject({
      antigravityDataDir,
      nativeId: convA,
      sessionId: sessionA,
      hostId: "host-r3",
      toolContentReadable: true,
    });
    expect(firstProj.changed).toBe(true);

    const appendedWithUserAndNewOut =
      makeTranscriptWithFirstRow("\uFEFFAFTER_COMMIT_FAILURE") +
      JSON.stringify({
        step_index: 2,
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-30T12:00:02Z",
        content: "<USER_REQUEST>\ntrigger-post-close-fault\n</USER_REQUEST>",
      }) +
      "\n";
    await writeFile(transcriptA, appendedWithUserAndNewOut, "utf8");
    await expect(
      readerWithFault.readAndProject({
        antigravityDataDir,
        nativeId: convA,
        sessionId: sessionA,
        hostId: "host-r3",
        toolContentReadable: true,
        reconcileUserMessage: () => {
          throw Object.assign(new Error("simulated post-read EIO"), { code: "EIO" });
        },
      }),
    ).rejects.toThrow("simulated post-read EIO");

    // Next read without fault must NOT take the unchanged fast-path; it must re-project AFTER_COMMIT_FAILURE!
    const recoveredProj = await readerWithFault.readAndProject({
      antigravityDataDir,
      nativeId: convA,
      sessionId: sessionA,
      hostId: "host-r3",
      toolContentReadable: true,
    });
    expect(recoveredProj.changed).toBe(true);
    const recoveredRec = [...recoveredProj.projection.tools.values()][0]!;
    const recoveredDirectOut = await readAgyDesktopToolPartFromTranscript({
      antigravityDataDir,
      nativeId: convA,
      record: recoveredRec,
      locator: {
        projectionVersion: 1,
        tool: {
          agent: { hostId: "host-r3", agentKind: "agyDesktop", sessionId: sessionA },
          toolCallId: recoveredRec.toolCallId,
        },
        part: "output",
      },
    });
    expect(recoveredDirectOut?.body).toBe("\uFEFFAFTER_COMMIT_FAILURE");

    const store = await ToolContentStore.create({
      directory: storeDir,
      producerId: "agy-desktop-r3-test",
    });
    const paths = resolveAgyDesktopPaths({
      geminiConfigDir,
      antigravityDataDir,
    });
    await installOrUpdateAgyDesktopPlugin(paths);
    const emittedEvents: Array<{ runtimeId: string; event: RuntimeEvent }> = [];
    const runtime = new AgyDesktopRuntime({
      stateDir,
      paths,
      transcriptPollMs: 250,
      detectInstall: async () => ({ installed: true, appPath: "/Applications/Antigravity.app", dataDirExists: true }),
      isProcessRunning: async () => true,
    });
    runtime.setToolContentStore(store, "host-r3");
    runtime.setEventSink((event, runtimeId) => {
      emittedEvents.push({ runtimeId, event });
    });

    await runtime.start();
    try {
      await writeFile(transcriptA, makeTranscriptWithFirstRow("\uFEFFOLD_BODY_PAYLOAD"), "utf8");
      const hookScript = join(paths.pluginDir, "scripts", "orbis-hook.mjs");
      const hookEnv = {
        ...process.env,
        ORBIS_AGY_DESKTOP_CONFIG_DIR: geminiConfigDir,
        ORBIS_AGY_DESKTOP_DATA_DIR: antigravityDataDir,
      };
      await runHookProcess(
        hookScript,
        {
          hookEventName: "SessionStart",
          conversationId: convA,
          workspacePaths: [root],
          transcriptPath: transcriptA,
        },
        hookEnv,
      );
      await runHookProcess(
        hookScript,
        {
          hookEventName: "SessionStart",
          conversationId: convB,
          workspacePaths: [root],
          transcriptPath: transcriptB,
        },
        hookEnv,
      );

      const projectedForId = await readAndProjectAgyDesktopTranscript({
        antigravityDataDir,
        nativeId: convA,
        sessionId: sessionA,
        hostId: "host-r3",
        toolContentReadable: true,
        retainToolBodies: false,
      });
      const targetToolCallId = [...projectedForId.tools.values()][0]!.toolCallId;
      const argsLocator = {
        projectionVersion: 1 as const,
        tool: {
          agent: { hostId: "host-r3", agentKind: "agyDesktop" as const, sessionId: sessionA },
          toolCallId: targetToolCallId,
        },
        part: "arguments" as const,
      };
      const outLocator = { ...argsLocator, part: "output" as const };

      // R3 P2-03: Line 0 has UTF-8 file BOM; arguments Span at byteOffset 0 parses cleanly AND output preserves interior U+FEFF!
      const bomArgs = await runtime.toolContents.read("viewer-1", {
        type: "session.tool.content.read",
        requestId: "req-bom-args",
        runtimeId: sessionA,
        viewerId: "viewer-1",
        locator: argsLocator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(bomArgs.text).toContain('"cmd": "echo ok"');

      const oldOut = await runtime.toolContents.read("viewer-1", {
        type: "session.tool.content.read",
        requestId: "req-old-out",
        runtimeId: sessionA,
        viewerId: "viewer-1",
        locator: outLocator,
        read: null,
        offset: 0,
        maxBytes: 8,
      });
      expect(oldOut.text.charCodeAt(0)).toBe(0xfeff);
      expect(oldOut.text).toContain("OLD_");

      // 2. R3 P1-02: Update disk to NEW_BODY_PAYLOAD, then simulate transient EBUSY on transcriptReader.readAndProject.
      // Neither read: oldOut.read nor read: null may serve stale cached OLD_ / BODY_PAYLOAD!
      await writeFile(transcriptA, makeTranscriptWithFirstRow("\uFEFFNEW_BODY_PAYLOAD"), "utf8");
      const activeMap = (runtime as unknown as {
        // Access private session entry via public behavior or prototype spy on AgyDesktopTranscriptReader
      });
      void activeMap;
      const origReadAndProject = AgyDesktopTranscriptReader.prototype.readAndProject;
      let failSyncWithEbusy = true;
      const spySync = vi
        .spyOn(AgyDesktopTranscriptReader.prototype, "readAndProject")
        .mockImplementation(async function (this: AgyDesktopTranscriptReader, opts) {
          if (opts.nativeId === convA && failSyncWithEbusy) {
            throw Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });
          }
          return await origReadAndProject.call(this, opts);
        });
      try {
        await expect(
          runtime.toolContents.read("viewer-1", {
            type: "session.tool.content.read",
            requestId: "req-ebusy-cont",
            runtimeId: sessionA,
            viewerId: "viewer-1",
            locator: outLocator,
            read: oldOut.read,
            offset: oldOut.nextCursor!,
            maxBytes: 4096,
          }),
        ).rejects.toMatchObject({ reason: "content_unavailable" });

        await expect(
          runtime.toolContents.read("viewer-1", {
            type: "session.tool.content.read",
            requestId: "req-ebusy-initial",
            runtimeId: sessionA,
            viewerId: "viewer-1",
            locator: outLocator,
            read: null,
            offset: 0,
            maxBytes: 4096,
          }),
        ).rejects.toMatchObject({ reason: "content_unavailable" });
      } finally {
        failSyncWithEbusy = false;
        spySync.mockRestore();
      }

      const recoveredNew = await runtime.toolContents.read("viewer-1", {
        type: "session.tool.content.read",
        requestId: "req-after-ebusy",
        runtimeId: sessionA,
        viewerId: "viewer-1",
        locator: outLocator,
        read: null,
        offset: 0,
        maxBytes: 4096,
      });
      expect(recoveredNew.text).toBe("\uFEFFNEW_BODY_PAYLOAD");

      // 3. R3 P2-02: Start hydrating a 17 MiB output, wait until 256 x 64 KiB (16 MiB) has been appended to ToolContentStore,
      // cancel the sole viewer, and verify Store.retainedBytes & Store.parts roll back to 0 so 21-byte arguments has 0 quota gaps!
      const store2 = await ToolContentStore.create({
        directory: join(root, "tool-store-2"),
        producerId: "agy-desktop-r3-quota",
      });
      runtime.setToolContentStore(store2, "host-r3");
      try {
        const huge17MiB = "Q".repeat(17 * 1024 * 1024);
        await writeFile(transcriptA, makeTranscriptWithFirstRow(huge17MiB), "utf8");

        const origAppend = store2.append.bind(store2);
        let appendCalls = 0;
        const soleViewerAbort = new AbortController();
        const appendSpy = vi.spyOn(store2, "append").mockImplementation(async (loc, epoch, chunk) => {
          const res = await origAppend(loc, epoch, chunk);
          appendCalls += 1;
          if (appendCalls === 256) {
            expect(store2.usage.retainedBytes).toBe(16 * 1024 * 1024);
            soleViewerAbort.abort();
          }
          return res;
        });

        const cancelledHugeRead = runtime.toolContents.read(
          "viewer-quota",
          {
            type: "session.tool.content.read",
            requestId: "req-17mb-cancel",
            runtimeId: sessionA,
            viewerId: "viewer-quota",
            locator: outLocator,
            read: null,
            offset: 0,
            maxBytes: 16_384,
          },
          soleViewerAbort.signal,
        );
        await expect(cancelledHugeRead).rejects.toMatchObject({ reason: "cancelled" });
        appendSpy.mockRestore();

        // Immediately read the sibling `arguments` part of the exact same tool: must have ZERO quota gaps!
        const siblingArgs = await runtime.toolContents.read("viewer-quota", {
          type: "session.tool.content.read",
          requestId: "req-sibling-args",
          runtimeId: sessionA,
          viewerId: "viewer-quota",
          locator: argsLocator,
          read: null,
          offset: 0,
          maxBytes: 4096,
        });
        expect(siblingArgs.gaps).toEqual([]);
        expect(siblingArgs.text).toContain('"cmd": "echo ok"');
        // Only the committed small arguments part remains in Store (not the cancelled 16 MiB output!).
        expect(store2.usage.parts).toBe(1);
        expect(store2.usage.retainedBytes).toBeLessThan(1024);

        // 4. R3 P2-01: Viewer A hydrating rev_OLD when rev_NEW publishes AND Viewer B opens rev_NEW:
        // Viewer A must NOT fail with `cancelled`; both Viewer A and Viewer B must resolve with rev_NEW!
        await writeFile(transcriptA, makeTranscriptWithFirstRow("REV_OLD_CONTENT_" + "x".repeat(200_000)), "utf8");
        await runHookProcess(
          hookScript,
          {
            hookEventName: "PostToolUse",
            conversationId: convA,
            workspacePaths: [root],
            transcriptPath: transcriptA,
          },
          hookEnv,
        );

        let releaseOldHydration!: () => void;
        const oldHydrationGate = new Promise<void>(resolveGate => {
          releaseOldHydration = resolveGate;
        });
        let notifyOldStarted!: () => void;
        const oldStarted = new Promise<void>(resolveStarted => {
          notifyOldStarted = resolveStarted;
        });
        let interceptFirstBegin = true;
        const origBegin = store2.begin.bind(store2);
        const beginSpy = vi.spyOn(store2, "begin").mockImplementation(async (loc, fmt) => {
          const status = await origBegin(loc, fmt);
          if (interceptFirstBegin && loc.part === "output") {
            interceptFirstBegin = false;
            notifyOldStarted();
            await oldHydrationGate;
          }
          return status;
        });

        const viewerAPromise = runtime.toolContents.read("viewer-a", {
          type: "session.tool.content.read",
          requestId: "req-superseded-a",
          runtimeId: sessionA,
          viewerId: "viewer-a",
          locator: outLocator,
          read: null,
          offset: 0,
          maxBytes: 4096,
        });
        await oldStarted;

        // Publish REV_NEW while Viewer A is mid-hydration of REV_OLD, then Viewer B opens REV_NEW!
        await writeFile(transcriptA, makeTranscriptWithFirstRow("REV_NEW_CONTENT_FINAL"), "utf8");
        await runHookProcess(
          hookScript,
          {
            hookEventName: "PostToolUse",
            conversationId: convA,
            workspacePaths: [root],
            transcriptPath: transcriptA,
          },
          hookEnv,
        );
        const viewerBPromise = runtime.toolContents.read("viewer-b", {
          type: "session.tool.content.read",
          requestId: "req-superseded-b",
          runtimeId: sessionA,
          viewerId: "viewer-b",
          locator: outLocator,
          read: null,
          offset: 0,
          maxBytes: 4096,
        });
        releaseOldHydration();

        const [pageA, pageB] = await Promise.all([viewerAPromise, viewerBPromise]);
        beginSpy.mockRestore();
        expect(pageA.requestId).toBe("req-superseded-a");
        expect(pageB.requestId).toBe("req-superseded-b");
        expect(pageA.text).toBe("REV_NEW_CONTENT_FINAL");
        expect(pageB.text).toBe("REV_NEW_CONTENT_FINAL");

        // 5. R3 P1-01: Slow disk on Session A (> poll interval with continuous appends) does NOT starve
        // either Session A's freshness barrier or sibling Session B's background polling!
        await runHookProcess(
          hookScript,
          {
            hookEventName: "PreInvocation",
            conversationId: convA,
            invocationNum: 0,
            lastUserInput: "slow-a",
            workspacePaths: [root],
            transcriptPath: transcriptA,
          },
          hookEnv,
        );
        await runHookProcess(
          hookScript,
          {
            hookEventName: "PreInvocation",
            conversationId: convB,
            invocationNum: 0,
            lastUserInput: "fast-b",
            workspacePaths: [root],
            transcriptPath: transcriptB,
          },
          hookEnv,
        );

        let sessionBSyncCount = 0;
        const slowSpy = vi
          .spyOn(AgyDesktopTranscriptReader.prototype, "readAndProject")
          .mockImplementation(async function (this: AgyDesktopTranscriptReader, opts) {
            if (opts.nativeId === convA) {
              await new Promise(r => setTimeout(r, 360));
            } else if (opts.nativeId === convB) {
              sessionBSyncCount += 1;
            }
            return await origReadAndProject.call(this, opts);
          });

        let keepAppendingA = true;
        let appendIdx = 10;
        const appender = (async () => {
          while (keepAppendingA) {
            await new Promise(r => setTimeout(r, 180));
            if (!keepAppendingA) break;
            appendIdx += 1;
            await writeFile(
              transcriptA,
              makeTranscriptWithFirstRow(`STREAM_${appendIdx}`),
              "utf8",
            );
          }
        })();

        try {
          // Kick off initial slow sync on A, then request tool content on A while A keeps appending every 180ms (< 360ms sync time)
          // AND verify B also receives background polls concurrently!
          await new Promise(r => setTimeout(r, 100));
          await writeFile(
            transcriptB,
            [
              JSON.stringify({
                step_index: 0,
                type: "USER_INPUT",
                status: "DONE",
                created_at: "2026-12-30T12:00:00Z",
                content: "<USER_REQUEST>\nsession-b-init\n</USER_REQUEST>",
              }),
              JSON.stringify({
                step_index: 1,
                type: "PLANNER_RESPONSE",
                status: "DONE",
                created_at: "2026-12-30T12:00:05Z",
                content: "SIBLING_SESSION_B_NOT_STARVED",
              }),
            ].join("\n") + "\n",
            "utf8",
          );

          const t0 = Date.now();
          const nonStarvedPage = await runtime.toolContents.read("viewer-fast", {
            type: "session.tool.content.read",
            requestId: "req-non-starved",
            runtimeId: sessionA,
            viewerId: "viewer-fast",
            locator: outLocator,
            read: null,
            offset: 0,
            maxBytes: 4096,
          });
          const elapsedMs = Date.now() - t0;
          expect(nonStarvedPage.text).toMatch(/^(REV_NEW_CONTENT_FINAL|STREAM_\d+)$/u);
          expect(elapsedMs).toBeLessThan(2_500);

          await expect
            .poll(
              () =>
                JSON.stringify(
                  emittedEvents.filter(item => item.runtimeId === sessionB).map(item => item.event),
                ),
              { timeout: 2_000, interval: 80 },
            )
            .toContain("SIBLING_SESSION_B_NOT_STARVED");
          expect(sessionBSyncCount).toBeGreaterThan(0);
        } finally {
          keepAppendingA = false;
          await appender;
          slowSpy.mockRestore();
        }
      } finally {
        await store2.dispose();
      }
    } finally {
      await runtime.stop();
      await store.dispose();
    }
  }, 25_000);
});
