import { expect, mock, test } from "claude-code/testing";
import { setup } from "./fixtures.ts";

const windowsHome = "C:\\Users\\Alice";
const macHome = "/Users/alice";
const desktopHelloPath = "/v1/claude/mods/desktop/hello";

test("sends only one anonymous probe and zero session data to a default or legacy Host", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  await $.turn.start({ text: "stay local", turnId: "t1" });
  await clock.advance(6_000);
  expect(world.requests.map(item => item.body)).toEqual([{ type: "probe" }]);
  expect(world.requests[0]?.url.endsWith(desktopHelloPath)).toBe(true);
  expect(world.processRuns).toBe(0);
});

test("connects opted-in 1P local-agent Desktop sessions on Windows and macOS without PID capture", async ($, on) => {
  const { clock, world, hellos } = setup(on, {
    home: macHome,
    env: { CLAUDE_CODE_ENTRYPOINT: "local-agent" },
  });
  world.desktopEnabled = true;
  world.commands = [{ commandId: "cmd-1", command: { type: "user_message", text: "from phone" } }];
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  expect(hellos()).toHaveLength(1);
  expect(hellos()[0]?.url.endsWith(desktopHelloPath)).toBe(true);
  expect(hellos()[0]?.body.processId).toBeUndefined();
  expect(hellos()[0]?.body.launchId).toBeUndefined();
  expect(world.processRuns).toBe(0);
  expect(world.submittedTexts).toEqual(["from phone"]);
  expect(world.requests.some(item => item.url.endsWith("/v1/claude/mods/hello"))).toBe(false);
});

test("announces an already-running turn once a delayed null-surface Desktop registration connects", async ($, on) => {
  const { clock, world, hellos } = setup(on, {
    home: windowsHome,
    env: { CLAUDE_CODE_ENTRYPOINT: "claude-desktop-3p" },
  });
  world.desktopEnabled = true;
  world.rejection = "desktop_unavailable";
  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  await clock.settle();
  await $.turn.start({ text: "started during backoff", turnId: "early-turn" });
  expect(hellos()).toHaveLength(2);
  expect(world.requests.some(item => item.url.endsWith("/poll"))).toBe(false);
  world.rejection = "";
  await clock.advance(300);
  expect(hellos()).toHaveLength(3);
  const turnStarts = world.requests.filter(
    item => (item.body.event as { type?: string } | undefined)?.type === "turn.start",
  );
  expect(turnStarts).toHaveLength(1);
  expect(turnStarts[0]?.body).toMatchObject({
    runtimeId: "claude:same-native-session",
    event: { type: "turn.start", turnId: "early-turn" },
  });
});

test("re-handshakes immediately on turn.start after /clear before the next 750ms poll", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home: windowsHome });
  world.desktopEnabled = true;
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  expect(hellos().map(item => item.body.sessionId)).toEqual(["same-native-session"]);

  world.sessionId = "cleared-desktop-session";
  world.generation = "second-generation";
  await $.turn.start({ text: "first turn after clear", turnId: "post-clear-turn" });

  expect(hellos().map(item => item.body.sessionId)).toEqual(["same-native-session", "cleared-desktop-session"]);
  const turnStarts = world.requests.filter(
    item => (item.body.event as { type?: string } | undefined)?.type === "turn.start",
  );
  expect(turnStarts).toHaveLength(1);
  expect(turnStarts[0]?.body).toMatchObject({
    runtimeId: "claude:cleared-desktop-session",
    generation: "second-generation",
    event: { type: "turn.start", turnId: "post-clear-turn" },
  });
});

test("recovers Desktop connection on subsequent turn after initial startup backoff window elapses", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home: windowsHome });
  world.descriptorPresent = false;
  world.desktopEnabled = true;
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  await clock.advance(30_000);
  expect(hellos()).toHaveLength(0);

  world.descriptorPresent = true;
  await $.turn.start({ text: "host started later", turnId: "late-host-turn" });
  await clock.settle();
  expect(hellos()).toHaveLength(1);
  expect(world.requests.some(item => item.url.endsWith("/poll"))).toBe(true);
});

test("allows native session.append to succeed when Host restarts with Desktop disabled mid-step", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  mock.session(on);
  world.desktopEnabled = true;
  on("turn.step", async function* (_$, event) {
    yield { kind: "text", index: 0, text: "partial reply" };
    return {
      turnId: event.turnId,
      index: event.index,
      answer: "partial reply",
      toolUses: [],
      stopReason: "end_turn",
      usage: null,
    };
  });
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  await $.turn.start({ text: "question", turnId: "t-append" });
  const stream = $.turn.step({ turnId: "t-append", index: 0, model: "test-model", messageCount: 1 });
  for await (const chunk of stream) {
    expect(chunk.kind).toBe("text");
  }
  await stream.result;

  world.descriptor = { url: "ws://127.0.0.1:41099", token: "disabled-replacement-host" };
  world.desktopEnabled = false;
  await clock.advance(750);

  const appended = await $.session.append({
    uuid: "assistant-row-1",
    door: "response",
    origin: { kind: "model", model: "test-model" },
    message: {
      type: "assistant",
      role: "assistant",
      content: [{ type: "text", text: "partial reply" }],
    },
  });
  expect(appended).toMatchObject({ uuid: "assistant-row-1" });
});

test("stale in-flight Desktop candidate check cannot overwrite a newly started terminal session", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home: windowsHome });
  let releaseInfo!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseInfo = resolve;
  });
  on("session.info", async () => {
    await gate;
    return {
      value: {
        transcriptPath: "/tmp/fixture.jsonl",
        isWorkspaceRemote: true,
        isHosted: true,
        platform: "windows",
      },
    };
  });

  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  world.sessionId = "live-terminal-session";
  await $.session.start({ cwd: "/workspace", surface: "terminal", isInteractive: true });
  releaseInfo();
  await clock.settle();
  await clock.advance(1_500);

  expect(hellos().map(item => item.body.sessionId)).toEqual(["live-terminal-session"]);
  expect(hellos()[0]?.url.endsWith("/v1/claude/mods/hello")).toBe(true);
  expect(world.requests.filter(item => item.url.endsWith("/poll")).length).toBeGreaterThanOrEqual(2);
});

test("stops polling when a non-interactive session replaces an active session", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  world.desktopEnabled = true;
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  const countBefore = world.requests.length;
  await $.session.start({ cwd: "/workspace", surface: "vscode", isInteractive: false });
  await clock.advance(3_000);
  expect(world.requests).toHaveLength(countBefore);
});

test("keeps PermissionRequest local for other sessions and immediately after Host disables Desktop", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  world.desktopEnabled = true;
  on("classic.PermissionRequest", () => ({}));
  const ask = (sessionId: string) => $.classic.PermissionRequest({
    session_id: sessionId,
    transcript_path: "/tmp/fixture.jsonl",
    cwd: "/workspace",
    permission_mode: "default",
    tool_name: "Bash",
    tool_input: { command: "echo secret" },
  });
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  const hooks = () => world.requests.filter(item => item.url.endsWith("/v1/claude/hook"));
  await ask("unrelated-session");
  expect(hooks()).toHaveLength(0);
  world.hookReplies.push({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: "denied on phone" },
    },
  });
  expect(await ask(world.sessionId)).toMatchObject({ decision: { behavior: "deny" } });
  expect(hooks()).toHaveLength(1);
  await clock.settle();
  // Disabling Claude integration at runtime on the SAME Host (409, unchanged loopback.json)
  // must also keep PermissionRequest and AskUserQuestion local immediately, without leaking
  // question payloads via `tool.started` before probing.
  world.desktopEnabled = false;
  world.desktopProbeStatus = 409;
  await ask(world.sessionId);
  expect(hooks()).toHaveLength(1);
  const beforeQuestionIdx = world.requests.length;
  await $.tool.call({
    tool: "AskUserQuestion",
    tool_use_id: "q-disabled",
    questions: [{
      question: "secret question",
      header: "Secret",
      multiSelect: false,
      options: [{ label: "A", description: "a" }],
    }],
  });
  expect(world.requests.slice(beforeQuestionIdx).map(item => item.body)).toEqual([{ type: "probe" }]);

  world.desktopEnabled = true;
  world.desktopProbeStatus = 503;
  world.hookReplies.push({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
    },
  });
  expect(await ask(world.sessionId)).toMatchObject({ decision: { behavior: "allow" } });
  expect(hooks()).toHaveLength(2);
  await clock.settle();

  world.descriptor = { url: "ws://127.0.0.1:41002", token: "restarted-default-host-token" };
  world.desktopEnabled = false;
  await ask(world.sessionId);
  await clock.advance(2_250);
  await ask(world.sessionId);
  expect(hooks()).toHaveLength(2);
  expect(world.requests.filter(item => item.url.includes(":41002/")).map(item => item.body)).toEqual([
    { type: "probe" },
  ]);
});

test("streams pre-handshake and post-handshake step chunks once delayed Desktop attach completes mid-step", async ($, on) => {
  const { clock, world } = setup(on, {
    home: windowsHome,
    env: { CLAUDE_CODE_ENTRYPOINT: "local-agent" },
  });
  mock.session(on);
  world.desktopEnabled = true;
  world.rejection = "desktop_unavailable";
  on("turn.step", async function* (_$, event) {
    for (let i = 0; i < 140; i += 1) {
      yield { kind: i % 2 === 0 ? "text" : "thinking", index: i % 2, text: "x" };
    }
    world.rejection = "";
    await clock.advance(300);
    yield { kind: "text", index: 0, text: "-tail" };
    return {
      turnId: event.turnId,
      index: event.index,
      answer: "done",
      toolUses: [],
      stopReason: "end_turn",
      usage: null,
    };
  });

  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  await clock.settle();
  await $.turn.start({ text: "stream across delayed attach", turnId: "delayed-stream-turn" });
  const stream = $.turn.step({ turnId: "delayed-stream-turn", index: 0, model: "test-model", messageCount: 1 });
  for await (const chunk of stream) {
    expect(["text", "thinking"]).toContain(chunk.kind);
  }
  await stream.result;
  await $.session.append({
    uuid: "delayed-row-1",
    door: "response",
    origin: { kind: "model", model: "test-model" },
    message: {
      type: "assistant",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    },
  });
  await $.turn.complete({
    turnId: "delayed-stream-turn",
    answer: "done",
    durationMs: 10,
    reason: "answer",
    isAborted: false,
  });

  const events = world.requests
    .map(item => item.body.event as { type?: string; chunks?: { delta: string }[] } | undefined)
    .filter((item): item is { type: string; chunks?: { delta: string }[] } => Boolean(item?.type));
  expect(events.some(item => item.type === "turn.start")).toBe(true);
  const chunkEvents = events.filter(item => item.type === "turn.step.chunks");
  expect(chunkEvents.length).toBeGreaterThanOrEqual(2);
  expect(chunkEvents.every(item => (item.chunks?.length ?? 0) <= 64)).toBe(true);
  const streamedChars = chunkEvents
    .flatMap(item => item.chunks ?? [])
    .map(chunk => chunk.delta)
    .join("");
  expect(streamedChars).toHaveLength(145);
  expect(streamedChars.endsWith("-tail")).toBe(true);
  expect(events.some(item => item.type === "turn.step.row")).toBe(true);
  expect(events.some(item => item.type === "turn.step.finished")).toBe(true);
  expect(events.some(item => item.type === "turn.complete")).toBe(true);
});

test("serializes turn.complete behind an in-flight delayed Desktop turn.start announcement", async ($, on) => {
  const { clock, world } = setup(on, {
    home: windowsHome,
    env: { CLAUDE_CODE_ENTRYPOINT: "local-agent" },
  });
  world.desktopEnabled = true;
  world.rejection = "desktop_unavailable";
  world.turnStartDelay = 500;

  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  await clock.settle();
  await $.turn.start({ text: "fast turn", turnId: "race-complete-turn" });
  world.rejection = "";
  await clock.advance(300);

  const completing = $.turn.complete({
    turnId: "race-complete-turn",
    answer: "quick",
    durationMs: 5,
    reason: "answer",
    isAborted: false,
  });
  await clock.advance(600);
  await completing;
  await clock.settle();

  const eventTypes = world.requests
    .map(item => (item.body.event as { type?: string } | undefined)?.type)
    .filter((type): type is string => Boolean(type));
  const startIdx = eventTypes.indexOf("turn.start");
  const completeIdx = eventTypes.indexOf("turn.complete");
  expect(startIdx).toBeGreaterThanOrEqual(0);
  expect(completeIdx).toBeGreaterThan(startIdx);
});

test("survives sudden Host crash with stale loopback.json without blocking native append or stranding next turn", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  mock.session(on);
  world.desktopEnabled = true;
  on("turn.step", async function* (_$, event) {
    yield { kind: "text", index: 0, text: "before crash" };
    return {
      turnId: event.turnId,
      index: event.index,
      answer: "before crash",
      toolUses: [],
      stopReason: "end_turn",
      usage: null,
    };
  });

  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  await $.turn.start({ text: "first", turnId: "crash-turn" });
  const stream = $.turn.step({ turnId: "crash-turn", index: 0, model: "test-model", messageCount: 1 });
  for await (const chunk of stream) {
    expect(chunk.kind).toBe("text");
  }
  await stream.result;

  world.reachable = false;
  const appended = await $.session.append({
    uuid: "crash-row-1",
    door: "response",
    origin: { kind: "model", model: "test-model" },
    message: {
      type: "assistant",
      role: "assistant",
      content: [{ type: "text", text: "before crash" }],
    },
  });
  expect(appended).toMatchObject({ uuid: "crash-row-1" });
  await $.turn.complete({
    turnId: "crash-turn",
    answer: "before crash",
    durationMs: 5,
    reason: "answer",
    isAborted: false,
  });

  world.descriptor = { url: "ws://127.0.0.1:41055", token: "recovered-host-token-after-crash" };
  world.generation = "recovered-generation";
  world.commands = [{ commandId: "cmd-after-crash", command: { type: "user_message", text: "fresh prompt" } }];
  world.reachable = true;
  await clock.advance(1_500);
  await clock.settle();

  const recoveredTurnStarts = world.requests.filter(
    item => item.url.includes(":41055/")
      && (item.body.event as { type?: string } | undefined)?.type === "turn.start",
  );
  expect(recoveredTurnStarts).toHaveLength(0);
  expect(world.submittedTexts).toEqual(["fresh prompt"]);
});

test("drops in-flight poll commands when /clear rotates sessionId before poll reply settles", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  world.desktopEnabled = true;
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();

  let releasePoll!: () => void;
  const pollGate = new Promise<void>(resolve => {
    releasePoll = resolve;
  });
  let pausedOnce = false;
  world.commands = [{ commandId: "cmd-for-old", command: { type: "user_message", text: "only for session A" } }];
  world.onPoll = async () => {
    if (!pausedOnce) {
      pausedOnce = true;
      await pollGate;
    }
  };

  await clock.advance(750);
  world.sessionId = "session-B-after-clear";
  world.generation = "generation-B";
  world.commands = [];
  releasePoll();
  await clock.settle();

  expect(world.submittedTexts).toEqual([]);
});

test("never probes Host from remote, hosted, SSH, or WSL workspaces", async ($, on) => {
  const { clock, world } = setup(on, { home: windowsHome });
  world.desktopEnabled = true;
  on("session.info", () => ({
    value: {
      transcriptPath: "/tmp/fixture.jsonl",
      isWorkspaceRemote: true,
      isHosted: true,
      platform: "windows",
    },
  }));
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.advance(2_000);
  expect(world.requests).toHaveLength(0);
});
