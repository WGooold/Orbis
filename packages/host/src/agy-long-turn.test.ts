import { expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@orbis/protocol";
import { AcpClient, AcpUnconfirmedError } from "./acp-client.js";
import { AgyRuntime } from "./agy-runtime.js";

// AGY-20: use the real JSON-RPC boundary with an isolated process and a virtual Host clock.
const script = `
const send = value => console.log(JSON.stringify({jsonrpc:'2.0', ...value}));
const calls = []; let prompt, load, pendingPermissionReply;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  calls.push(method);
  const reply = result => send({id,result});
  if (method === 'initialize') reply({agentCapabilities:{sessionCapabilities:{close:{}}}});
  if (method === 'session/list') reply({sessions:[{sessionId:'old',cwd:process.cwd()}]});
  if (method === 'session/new') reply({sessionId:'live'});
  if (method === 'session/prompt' && params.sessionId === 'live') prompt = id;
  if (method === 'session/close') reply({});
  if (method === 'exit') process.exit(0);
  if (method === 'session/load') {load = id; send({method:'loading',params:{}});}
  if (method === 'session/cancel') send({id:prompt,result:{stopReason:'cancelled'}});
  if (method === 'step') {
    if (params.target) send({method:'session/update',params:{sessionId:params.target,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'progress'}}}});
    if (params.toolTitle) send({method:'session/update',params:{sessionId:params.toolSession || 'old',update:{sessionUpdate:'tool_call',toolCallId:'t-mb',title:params.toolTitle,status:'completed'}}});
    if (params.notifyMethod) send({method:params.notifyMethod,params:params.notifyParams || {}});
    if (params.permission) {
      pendingPermissionReply = id;
      send({id:'perm-throw',method:'session/request_permission',params:{sessionId:'old'}});
      return;
    }
    if (params.rawLine) { console.log(params.rawLine); return; }
    if (params.complete) send({id:prompt,result:{stopReason:'end_turn'}});
    if (params.loaded) send({id:load,result:{}});
    reply(calls);
  }
  if (id === 'perm-throw' && pendingPermissionReply) {
    const replyTo = pendingPermissionReply;
    pendingPermissionReply = undefined;
    send({id:replyTo,result:JSON.parse(line).result});
  }
});`;

async function withRuntime(run: (runtime: AgyRuntime, client: AcpClient, events: RuntimeEvent[]) => Promise<void>) {
  const client = await AcpClient.launch({ command: process.execPath, prefixArgs: ["-e", script, "--"] }, [], "fixture", { validate: () => {} });
  const runtime = new AgyRuntime(async () => client);
  const events: RuntimeEvent[] = [];
  runtime.setEventSink(event => events.push(event));
  try {
    await runtime.start();
    await runtime.activate({ type: "new", cwd: process.cwd() });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    runtime.dispatchCommand("agy:live", "write", { type: "user_message", text: "work", messageId: "msg" });
    await client.request("step", {});
    await run(runtime, client, events);
  } finally { vi.useRealTimers(); await runtime.stop(); }
}

it("keeps a long turn loadable across the old deadline and settles it exactly once", () => withRuntime(async (runtime, client, events) => {
  await vi.advanceTimersByTimeAsync(1_799_000);
  await client.request("step", { target: "live" });
  await vi.advanceTimersByTimeAsync(3_600_000);
  expect(client.connected).toBe(true);
  expect(runtime.ownsRuntime("agy:live")).toBe(true);
  runtime.dispatchCommand("agy:live", "read", { type: "session.sync", sessionId: "agy:live", range: "preview", syncId: "check" });
  expect(JSON.stringify(events.find(e => e.type === "session.snapshot"))).toContain("progress");
  const calls = await client.request("step", { complete: true }) as string[];
  expect(calls.filter(method => method === "session/prompt")).toHaveLength(1);
  expect(calls).not.toContain("$/cancel_request");
  expect(events.filter(e => e.type === "turn.finished")).toEqual([expect.objectContaining({ outcome: "completed" })]);
}));

it("isolates a timed-out control RPC from a running sibling and still accepts an explicit stop", () => withRuntime(async (runtime, client, events) => {
  const pending = expect(client.request("session/set_config_option", { sessionId: "other" }, 1000)).rejects.toBeInstanceOf(AcpUnconfirmedError);
  await vi.advanceTimersByTimeAsync(1001);
  await pending;
  expect(client.connected).toBe(true);
  expect(runtime.dispatchCommand("agy:live", "stop", { type: "stop" })).toBe("handled");
  const calls = await client.request("step", {});
  expect(calls).toContain("$/cancel_request");
  expect(events).toContainEqual(expect.objectContaining({ type: "turn.finished", outcome: "cancelled" }));
}));

it("lets a progressing history replay outlive the previous total budget", () => withRuntime(async (runtime, client, events) => {
  const loading = new Promise<void>(resolve => {
    const notify = client.onNotification;
    client.onNotification = (method, params) => { if (method === "loading") resolve(); else notify?.(method, params); };
  });
  const result = runtime.activate({ type: "resume", sessionId: "agy:old" }).catch(e => e);
  await loading;
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(80_000);
    await client.request("step", { target: "old" });
  }
  await client.request("step", { loaded: true });
  expect(await result).toMatchObject({ sessionId: "agy:old" });
  runtime.dispatchCommand("agy:old", "read", { type: "session.sync", sessionId: "agy:old", range: "preview", syncId: "history" });
  expect(JSON.stringify(events.find(e => e.type === "session.snapshot"))).toContain("progressprogressprogress");
  expect(runtime.ownsRuntime("agy:live")).toBe(true);
}));

it("does not let other sessions renew a stalled replay or a late reply settle another request", () => withRuntime(async (runtime, client, events) => {
  const replay = expect(client.request("session/load", { sessionId: "old" }, 120_000)).rejects.toBeInstanceOf(AcpUnconfirmedError);
  await vi.advanceTimersByTimeAsync(80_000);
  await client.request("step", { target: "live" });
  await vi.advanceTimersByTimeAsync(40_001);
  await replay;
  const calls = await client.request("step", { loaded: true, complete: true }) as string[];
  expect(calls.filter(method => method === "$/cancel_request")).toHaveLength(1);
  expect(runtime.ownsRuntime("agy:old")).toBe(false);
  expect(events.filter(e => e.type === "turn.finished")).toEqual([expect.objectContaining({ outcome: "completed" })]);
}));

it("settles an unlimited prompt once on actual child exit", () => withRuntime(async (runtime, client, events) => {
  await vi.advanceTimersByTimeAsync(3_600_000);
  await expect(client.request("exit", {})).rejects.toBeInstanceOf(AcpUnconfirmedError);
  expect(runtime.isReady()).toBe(false);
  expect(runtime.ownsRuntime("agy:live")).toBe(false);
  expect(events.filter(e => e.type === "turn.finished")).toEqual([expect.objectContaining({ outcome: "unknown" })]);
}));

it("releases a prompt on confirmed session close even without a separate prompt reply", () => withRuntime(async (runtime, client, events) => {
  const abandoned = expect(client.request("session/prompt", { sessionId: "other" }, 0)).rejects.toBeInstanceOf(AcpUnconfirmedError);
  await client.request("session/close", { sessionId: "other" });
  await abandoned;
  await client.request("step", { complete: true });
  expect(events.filter(e => e.type === "turn.finished")).toEqual([expect.objectContaining({ outcome: "completed" })]);
  expect(runtime.ownsRuntime("agy:live")).toBe(true);
}));

// Regression: loading a session with a >256 UTF-8 byte CJK tool title or encountering a handler throw
// must not close the shared ACP subprocess or kill sibling AGY sessions; invalid wire JSON still fails closed.
it("keeps sibling sessions alive across multi-byte tool replay and callback throws while still rejecting invalid wire frames", () => withRuntime(async (runtime, client, events) => {
  const loading = new Promise<void>(resolve => {
    const notify = client.onNotification;
    client.onNotification = (method, params) => {
      if (method === "loading") resolve();
      else if (method === "boom/notify") throw new Error("isolated notification bug");
      else notify?.(method, params);
    };
  });
  const baseRequest = client.onRequest;
  client.onRequest = rpc => {
    if (rpc.method === "session/request_permission" && rpc.params.sessionId === "old") throw new Error("isolated request bug");
    baseRequest?.(rpc);
  };

  const resumed = runtime.activate({ type: "resume", sessionId: "agy:old" });
  await loading;
  await client.request("step", { toolSession: "old", toolTitle: `grep -n "${"负责目录\\|".repeat(25)}" mobile.json` });
  await client.request("step", { notifyMethod: "boom/notify" });
  expect(await client.request("step", { permission: true })).toEqual({ outcome: { outcome: "cancelled" } });
  await client.request("step", { loaded: true });

  expect(await resumed).toMatchObject({ sessionId: "agy:old" });
  expect(client.connected).toBe(true);
  expect(runtime.ownsRuntime("agy:live")).toBe(true);
  expect(runtime.ownsRuntime("agy:old")).toBe(true);
  await client.request("step", { complete: true });
  expect(events.filter(e => e.type === "turn.finished")).toEqual([expect.objectContaining({ outcome: "completed" })]);

  // Invalid non-JSON wire output must still fail closed.
  await expect(client.request("step", { rawLine: "not-json-wire-corruption" })).rejects.toBeInstanceOf(AcpUnconfirmedError);
  expect(client.connected).toBe(false);
  expect(runtime.ownsRuntime("agy:live")).toBe(false);
}));
