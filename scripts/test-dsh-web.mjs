// Opt-in integration check for the installed DSH Web surface.  The script starts
// its own Web process, temporary DSH_HOME, and loopback OpenAI-compatible model;
// it never attaches to the user's running Web or Host process.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { resolveDshCommand } from "../packages/host/dist/dsh-client.js";
import { DshWebClient } from "../packages/host/dist/dsh-web-client.js";
import { applyDshWebProvider } from "../packages/host/dist/dsh-web-provider.js";
import { DshRuntime } from "../packages/host/dist/dsh-runtime.js";
import { loadDshStreamDecoder } from "../packages/host/dist/dsh-web-history.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "orbis-dsh-web-smoke-")));
const home = join(root, "dsh-home");
const workspace = join(root, "workspace");
await mkdir(join(home, "profiles"), { recursive: true });
await mkdir(workspace, { recursive: true });
// `dsh web` accepts --patch only before the profile app arguments.  A home-level
// patch is cleaner for this smoke and is exactly the launcher layer production
// uses for a shared provider/default selection.
const patch = join(home, "cordis.patch.yml");
await writeFile(patch, `
- id: llm-pi-ai
  config:
    providers:
      smoke:
        apiKeyEnv: ORBIS_DSH_WEB_TEST_KEY
        baseURL: http://127.0.0.1:__MODEL_PORT__/v1
        api: openai-completions
        models:
          - id: smoke-model
- id: agent-default-model
  config:
    provider: smoke
    model: smoke-model
- id: llm-retry
  disabled: true
- id: session-title-llm
  disabled: true
`);

let modelRequests = 0;
let lastModelPath;
let releaseFirst;
const firstResponseGate = new Promise(resolve => { releaseFirst = resolve; });
let releaseSecond;
const secondResponseGate = new Promise(resolve => { releaseSecond = resolve; });
const model = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (request.method !== "POST" || !["/v1/chat/completions", "/v2/chat/completions"].includes(request.url)) { response.writeHead(404).end(); return; }
  assert.equal(request.headers.authorization, request.url.startsWith("/v2/") ? "Bearer switched-local-key" : "Bearer orbis-local-web-smoke");
  modelRequests++;
  lastModelPath = request.url;
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.equal(body.model, "smoke-model");
  if (modelRequests === 1) await firstResponseGate;
  if (modelRequests === 2) await secondResponseGate;
  response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive", "cache-control": "no-cache" });
  response.flushHeaders();
  const toolRequested = body.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes("WEB_SMOKE_TOOL"));
  const toolReturned = body.messages.some(message => message.role === "tool");
  if (toolRequested && !toolReturned) {
    const call = { id: "web-smoke-tool-call", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "printf WEB_TOOL_OK", workdir: workspace }) } };
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] } }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
    return;
  }
  const text = toolReturned ? "WEB_SMOKE_TOOL_DONE" : modelRequests === 1 ? "WEB_SMOKE_TOKEN" : "WEB_SMOKE_FOLLOW";
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant", content: text.slice(0, 8) } }] },
    { choices: [{ index: 0, delta: { content: text.slice(8) } }] },
    { choices: [{ index: 0, delta: {} , finish_reason: "stop" }] },
  ];
  for (const frame of frames) { response.write(`data: ${JSON.stringify(frame)}\n\n`); await delay(10); }
  response.end("data: [DONE]\n\n");
});
await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));
const modelPort = model.address().port;
const patchText = await (await import("node:fs/promises")).readFile(patch, "utf8");
await writeFile(patch, patchText.replace("__MODEL_PORT__", String(modelPort)));

const cli = await resolveDshCommand();
// Seed a durable, cold Session with the matching official writer. Discovery and
// history reads must leave it cold until a browser explicitly prompts it.
const dshRequire = createRequire(cli.prefixArgs[0]);
const nativeImport = name => import(pathToFileURL(dshRequire.resolve(name)).href);
const { Context } = await nativeImport("@deepseek-ai/cordis");
// 0.2.x 的持久化包只导出命名成员（name / apply / Config），没有 default；两种形状都接受。
const persistenceModule = await nativeImport("@deepseek-ai/dsh-session-persistence-jsonl");
const persistence = persistenceModule.default ?? persistenceModule;
const { SESSION_FORMAT_VERSION } = await nativeImport("@deepseek-ai/dsh-session");
const coldId = "session-orbis-cold-smoke";
const seedContext = new Context();
try {
  await seedContext.plugin(persistence, { root: join(home, "sessions") });
  const handle = await seedContext.sessionPersistence.create({ id: coldId, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: workspace, isSeeded: false });
  await handle.flush();
  await handle.close();
} finally { await seedContext.fiber.dispose(); }
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: "1" };
delete env.ORBIS_DSH_WEB_TEST_KEY;
const child = spawn(cli.command, [...cli.prefixArgs, "--profile", "web", "--host", "127.0.0.1", "--no-open", "--port", "0"], { env, cwd: workspace, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
let output = "";
child.stdout.on("data", chunk => { output += chunk.toString(); });
child.stderr.on("data", chunk => { output += chunk.toString(); });
const started = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`DSH Web did not announce a URL: ${output.slice(-2_000)}`)), 45_000);
  const onData = () => {
    const found = /dsh web:\s+(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i.exec(output);
    if (found) { clearTimeout(timer); resolve(found[1]); }
  };
  child.stdout.on("data", onData); child.stderr.on("data", onData);
  child.once("exit", code => { clearTimeout(timer); reject(new Error(`DSH Web exited (${code}): ${output.slice(-2_000)}`)); });
});

let first;
let second;
let mobile;
let mobileClient;
const waitFor = async (predicate, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) throw new Error("Timed out waiting for DSH Web smoke event"); await delay(25); }
};
// 结束的 turn 会带着 durationMs 留在 live 里（手机用它显示这一轮耗时），所以「这一轮
// 已经落定」的判据是 durationMs 已确定 + 收到 turn/end，不是 turn 变回 null。
const turnSettled = ({ event, runtimeId }, id) => runtimeId === `dsh:${id}` && event.type === "session.patch" &&
  event.live.turn?.durationMs !== undefined && event.entries?.some(entry => entry.data.dshEvent === "turn/end");
try {
  const url = await started;
  first = await DshWebClient.connect({ url, cliEntry: cli.prefixArgs[0], timeoutMs: 15_000 });
  second = await DshWebClient.connect({ url, cliEntry: cli.prefixArgs[0], timeoutMs: 15_000 });
  await applyDshWebProvider(first, { ...env, ORBIS_DSH_PROVIDER_ENV: JSON.stringify({ ORBIS_DSH_WEB_TEST_KEY: "orbis-local-web-smoke" }) });
  const list = await first.request("session/list", { _request: {} });
  assert.ok(list && Array.isArray(list.items));
  const created = await first.request("session/create", { request: { cwd: workspace } });
  const sessionId = created.sessionId;
  mobileClient = await DshWebClient.connect({ url, cliEntry: cli.prefixArgs[0], timeoutMs: 15_000 });
  mobile = new DshRuntime(mobileClient, await loadDshStreamDecoder(cli.prefixArgs[0]));
  const mobileEvents = [];
  mobile.setEventSink((event, runtimeId) => mobileEvents.push({ event, runtimeId }));
  await mobile.start();
  assert.equal(mobile.ownsRuntime(`dsh:${sessionId}`), false, "an idle browser Session occupies no online card");
  // 原生 `blank` 表示这条会话还没有任何内容：它是浏览器草稿，不进会话目录（见 catalog()）。
  // 目录里的行要等它真的装了一轮对话，下面的断言在那之后。
  assert.equal((await mobile.catalog()).some(item => item.sessionId === `dsh:${sessionId}`), false,
    "a blank draft is not a Session catalog row");
  assert.equal(mobile.ownsRuntime(`dsh:${coldId}`), false);
  await first.request("session/events", { request: { address: { kind: "session", sessionId: coldId }, throughSeq: -1, maxMessages: 10 } })
    .catch(error => {
      if (!/invocation-unavailable|method-unavailable|HTTP 404/i.test(String(error))) throw error;
      return first.request("session/page", { request: { address: { kind: "session", sessionId: coldId }, throughSeq: -1, maxMessages: 10 } });
    });
  assert.equal((await first.request("session/list", { _request: {} })).items.find(item => item.sessionId === coldId)?.agentAvailable, false,
    "automatic discovery and reading history must not revive a cold Agent");
  const frames = [];
  const dispose = second.subscribe("session/follow", { request: { address: { kind: "session", sessionId }, assistantStream: true } }, frame => frames.push(frame), error => { throw error; });
  await first.request("session/prompt", { request: { sessionId, requestId: "web-first", mode: "queue", content: [{ type: "text", text: "WEB_SMOKE_FIRST" }] } });
  await waitFor(() => mobile.ownsRuntime(`dsh:${sessionId}`));
  // 有了第一轮内容，原生 `blank` 清零，它就成为目录里的一行。
  for (const deadline = Date.now() + 15_000; !(await mobile.catalog()).some(item => item.sessionId === `dsh:${sessionId}`); await delay(100)) {
    if (Date.now() > deadline) throw new Error("a Session with content never became a catalog row");
  }
  await waitFor(() => modelRequests >= 1);
  const queued = await second.request("session/prompt", { request: { sessionId, requestId: "web-queued", mode: "queue", content: [{ type: "text", text: "WEB_SMOKE_QUEUED" }] } });
  assert.equal(queued.accepted, true);
  // Queue mutation uses the official Web API and is intentionally exercised even
  // when the model completes too quickly to retain an item in the inbox.
  await second.request("session/updateQueue", { request: { sessionId, itemId: "web-queued", action: { kind: "remove" } } }).catch(error => assert.match(String(error), /queue-item-not-found|pending/));
  releaseFirst();
  await waitFor(() => frames.some(frame => JSON.stringify(frame).includes("WEB_SMOKE_TOKEN")));
  await waitFor(() => mobileEvents.some(({ event }) => event.type === "session.patch" && event.entries?.some(entry => JSON.stringify(entry).includes("WEB_SMOKE_TOKEN"))));
  await first.request("session/prompt", { request: { sessionId, requestId: "web-follow", mode: "queue", content: [{ type: "text", text: "WEB_SMOKE_FOLLOW" }] } });
  await waitFor(() => modelRequests >= 2);
  await second.request("session/cancel", { request: { sessionId } });
  releaseSecond();
  await waitFor(() => frames.some(frame => JSON.stringify(frame).includes("WEB_SMOKE_FOLLOW")));
  await first.request("session/prompt", { request: { sessionId, requestId: "web-tool", mode: "queue", content: [{ type: "text", text: "WEB_SMOKE_TOOL" }] } });
  await waitFor(() => modelRequests >= 3 && frames.some(frame => JSON.stringify(frame).includes("WEB_SMOKE_TOOL_DONE")));
  await waitFor(() => mobile.directoryEntries().find(item => item.sessionId === `dsh:${sessionId}`)?.status === "idle");
  const fresh = await first.request("session/create", { request: { cwd: workspace } });
  assert.equal(mobile.ownsRuntime(`dsh:${fresh.sessionId}`), false, "a new idle Session waits for someone to open it");
  await mobile.activate({ type: "resume", sessionId: `dsh:${fresh.sessionId}` });
  const browserFrames = [];
  const closeBrowser = first.subscribe("session/follow", { request: { address: { kind: "session", sessionId: fresh.sessionId }, assistantStream: true } }, frame => browserFrames.push(frame));
  assert.equal(mobile.dispatchCommand(`dsh:${fresh.sessionId}`, "app-prompt", { type: "user_message", text: "APP_TO_BROWSER", messageId: "app-prompt" }), "handled");
  await waitFor(() => browserFrames.some(frame => frame.type === "event" && frame.event.type === "user/message" && frame.event.data.source.rpcId === "app-prompt"));
  await waitFor(() => mobileEvents.some(item => turnSettled(item, fresh.sessionId)));
  // A permission transition injects model-facing context into the native inbox.
  // It must remain there for the Agent, without becoming a user queue item or
  // starting a model request. Exercise the actual installed permission handler.
  const permissionBefore = await first.request("session/projections", { request: { sessionId: fresh.sessionId } });
  const previousPreset = permissionBefore.values.permissions.currentValue;
  const nextPreset = previousPreset === "danger-full-access" ? "workspace-write" : "danger-full-access";
  const requestsBeforePermission = modelRequests;
  const permissionStart = mobileEvents.length;
  assert.equal(mobile.dispatchCommand(`dsh:${fresh.sessionId}`, "app-permission", {
    type: "permissions.update", settingId: "permission-preset", value: nextPreset,
  }), "handled");
  await waitFor(() => mobileEvents.some(({ event }) => event.type === "command.result" && event.commandId === "app-permission"));
  assert.equal(mobileEvents.find(({ event }) => event.type === "command.result" && event.commandId === "app-permission").event.ok, true);
  const permissionAfter = await first.request("session/projections", { request: { sessionId: fresh.sessionId } });
  assert.equal(permissionAfter.values.permissions.currentValue, nextPreset);
  const nativeContext = [...permissionAfter.values.inbox["next-turn"], ...permissionAfter.values.inbox["next-step"]];
  assert.ok(nativeContext.some(message => message.source.kind === "user-approval"), "native approval context is retained for the next model step");
  await waitFor(() => mobileEvents.slice(permissionStart).some(({ event, runtimeId }) => runtimeId === `dsh:${fresh.sessionId}` && event.type === "delivery.snapshot" && event.complete));
  const permissionQueues = mobileEvents.slice(permissionStart).filter(({ event, runtimeId }) => runtimeId === `dsh:${fresh.sessionId}` && event.type === "delivery.snapshot");
  assert.ok(permissionQueues.every(({ event }) => event.items.length === 0), "approval context is not a human queue item");
  assert.equal(modelRequests, requestsBeforePermission, "permission switching does not send a model prompt");
  console.log("PASS: permission switching retains native context, creates no user queue item and sends no model request");
  await first.request("workspace/archiveSession", { request: { sessionId: fresh.sessionId } });
  await waitFor(() => !mobile.ownsRuntime(`dsh:${fresh.sessionId}`));
  await first.request("workspace/unarchiveSession", { request: { sessionId: fresh.sessionId } });
  await delay(500);
  assert.equal(mobile.ownsRuntime(`dsh:${fresh.sessionId}`), false, "unarchiving an idle Session leaves it a catalog row");
  assert.ok((await mobile.catalog()).some(item => item.sessionId === `dsh:${fresh.sessionId}`));
  closeBrowser();
  await first.request("session/prompt", { request: { sessionId: coldId, requestId: "web-resume", mode: "queue", content: [{ type: "text", text: "RESUME_COLD_HISTORY" }] } });
  await waitFor(() => mobile.ownsRuntime(`dsh:${coldId}`));
  await waitFor(() => mobileEvents.some(item => turnSettled(item, coldId)));
  mobile.dispatchCommand(`dsh:${coldId}`, "recover-cold", { type: "session.sync", sessionId: `dsh:${coldId}`, syncId: "recover-cold", range: "preview" });
  await waitFor(() => mobileEvents.some(({ event }) => event.type === "session.snapshot" && event.syncId === "recover-cold"));
  const recovered = mobileEvents.find(({ event }) => event.type === "session.snapshot" && event.syncId === "recover-cold").event;
  assert.equal(recovered.source.ready, true);
  assert.equal(recovered.live.complete, true);
  assert.deepEqual(recovered.live.messages, []);
  assert.ok(recovered.live.turn === null || typeof recovered.live.turn.durationMs === "number",
    "a recovered cold Session reports no in-flight turn");
  mobile.dispatchCommand(`dsh:${coldId}`, "confirm-cold", { type: "session.sync", sessionId: `dsh:${coldId}`, syncId: "confirm-cold", range: "preview",
    knownState: { epoch: recovered.source.epoch, seq: recovered.source.seq, head: recovered.checkpoint.head } });
  await waitFor(() => mobileEvents.some(({ event }) => event.type === "session.snapshot" && event.syncId === "confirm-cold" && event.selection === "unchanged"));
  const switched = (await (await import("node:fs/promises")).readFile(patch, "utf8")).replace("/v1\n", "/v2\n");
  await writeFile(patch, switched);
  await applyDshWebProvider(first, { ...env, ORBIS_DSH_PROVIDER_ENV: JSON.stringify({ ORBIS_DSH_WEB_TEST_KEY: "switched-local-key" }) });
  const beforeSwitch = modelRequests;
  await first.request("session/prompt", { request: { sessionId, requestId: "web-switched", mode: "queue", content: [{ type: "text", text: "VERIFY_SWITCH" }] } });
  await waitFor(() => modelRequests > beforeSwitch);
  assert.equal(lastModelPath, "/v2/chat/completions");
  dispose();
  console.log("PASS: isolated DSH Web launch, working Agents attached while idle ones stay catalog rows, cold history stays inactive, browser-to-APP and APP-to-browser messages, archive/unarchive, streamed token/tool, versioned canonical handoff and checkpoint/unchanged recovery, queue mutation, stop, and live provider URL/key switch");
} finally {
  await mobile?.stop().catch(() => {});
  await mobileClient?.stop().catch(() => {});
  await first?.stop().catch(() => {});
  await second?.stop().catch(() => {});
  if (child.exitCode === null) { child.kill(); await new Promise(resolve => child.once("exit", resolve)); }
  model.closeAllConnections(); await new Promise(resolve => model.close(resolve));
  await rm(root, { recursive: true, force: true });
}
