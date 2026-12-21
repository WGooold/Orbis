import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEVICE_FEATURE_AGY_DESKTOP,
  RUNTIME_VIEW_CLOSE_CAPABILITY,
  type ChatMessage,
  type InteractionRequest,
  type RuntimeEvent,
} from "@orbis/protocol";
import {
  AgyDesktopPluginConflictError,
  inferAppPathFromAgentApiWrapper,
  installOrUpdateAgyDesktopPlugin,
  resolveAgyDesktopPaths,
} from "./agy-desktop-plugin.js";
import { readAgyDesktopCatalogFromDb } from "./agy-desktop-catalog.js";
import { agyDesktopToolPartContent, readAndProjectAgyDesktopTranscript } from "./agy-desktop-transcript.js";
import { AgyDesktopRuntime, formatAgyDesktopSidecarError } from "./agy-desktop-runtime.js";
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

function runHookProcess(scriptPath: string, payload: unknown, env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { env, stdio: ["pipe", "pipe", "pipe"] });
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

  afterEach(async () => {
    for (const child of children.splice(0)) {
      child.kill("SIGTERM");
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

  it("unwraps <USER_REQUEST>, splits >4 KiB UTF-8 segments, and serves ToolSummary + paged tool content", async () => {
    const root = await makeTempRoot();
    const convId = "11111111-1111-4111-8111-111111111111";
    const brainConvDir = join(root, "brain", convId);
    await mkdir(brainConvDir, { recursive: true });
    const transcriptFile = join(brainConvDir, "transcript_full.jsonl");
    const bigText = "甲乙丙丁".repeat(1500);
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
        stepIndex: 2,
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

    const thinkingMsgs = messages.filter(m => m.role === "assistant" && m.content.some(c => c.type === "thinking"));
    const assistantTextMsgs = messages.filter(m => m.role === "assistant" && m.content.some(c => c.type === "text"));
    expect(thinkingMsgs.length).toBeGreaterThan(1);
    expect(assistantTextMsgs.length).toBeGreaterThan(1);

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
});
