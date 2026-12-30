import { expect, test } from "claude-code/testing";
import { setup } from "./fixtures.ts";

const home = "C:\\Example";
const path = "/v1/claude/mods/desktop/hello";

test("a disabled or old Host gets one anonymous capability probe and no Desktop events", async ($, on) => {
  const { clock, world } = setup(on, { home });
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  await $.turn.start({ text: "kept local", turnId: "local" });
  await clock.advance(5000);
  expect(world.requests.map(item => item.body)).toEqual([{ type: "probe" }]);
  expect(world.requests[0]?.url.endsWith(path)).toBe(true);
  expect(world.processRuns).toBe(0);
});

test("an opted-in Desktop never sends a terminal PID or starts a terminal helper", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home });
  world.desktopEnabled = true;
  world.commands = [{ commandId: "first", command: { type: "user_message", text: "test only" } }];
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  expect(hellos()).toHaveLength(1);
  expect(hellos()[0]?.url.endsWith(path)).toBe(true);
  expect(hellos()[0]?.body.processId).toBeUndefined();
  expect(hellos()[0]?.body.launchId).toBeUndefined();
  expect(world.processRuns).toBe(0);
  expect(world.submittedTexts).toEqual(["test only"]);
  await clock.advance(1500);
  expect(world.submits).toBe(1);
  expect(world.requests.some(item => item.url.endsWith("/v1/claude/mods/hello"))).toBe(false);
});

test("a null startup surface cannot poll before Host verifies the native Desktop registration", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home });
  world.desktopEnabled = true;
  world.rejection = "desktop_unavailable";
  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  await clock.settle();
  expect(hellos()).toHaveLength(1);
  expect(world.requests.every(item => item.url.endsWith(path))).toBe(true);
  world.rejection = "";
  await clock.advance(300);
  expect(hellos()).toHaveLength(2);
  expect(world.requests.some(item => item.url.endsWith("/poll"))).toBe(true);
  expect(world.processRuns).toBe(0);
});

test("a delayed Desktop registration cannot claim a replacement terminal session", async ($, on) => {
  const { clock, world, hellos } = setup(on, { home });
  world.desktopEnabled = true;
  world.rejection = "desktop_unavailable";
  await $.session.start({ cwd: "/workspace", surface: null, isInteractive: false });
  await clock.settle();
  world.rejection = "";
  world.sessionId = "different";
  await $.session.start({ cwd: "/workspace", surface: "terminal", isInteractive: true });
  await clock.advance(1500);
  expect(hellos().map(item => item.body.sessionId)).toEqual(["same-native-session", "different"]);
  expect(hellos()[1]?.body.processId).toBe(4242);
  expect(hellos()[1]?.url.endsWith("/v1/claude/mods/hello")).toBe(true);
});

test("keeps permission requests local on another session or after Desktop is disabled", async ($, on) => {
  const { clock, world } = setup(on, { home });
  world.desktopEnabled = true;
  on("classic.PermissionRequest", () => ({}));
  const ask = (sessionId: string) => $.classic.PermissionRequest({
    hook_event_name: "PermissionRequest", session_id: sessionId, transcript_path: "/tmp/fixture.jsonl", cwd: "/workspace",
    permission_mode: "default", tool_name: "Bash", tool_input: { command: "test only" },
  });
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.settle();
  const hooks = () => world.requests.filter(item => item.url.endsWith("/v1/claude/hook"));
  await ask("another");
  expect(hooks()).toHaveLength(0);
  world.hookReplies.push({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "fixture" } } });
  expect(await ask(world.sessionId)).toMatchObject({ decision: { behavior: "deny" } });
  expect(hooks()).toHaveLength(1);
  await clock.settle();
  world.descriptor = { url: "ws://127.0.0.1:41002", token: "replacement-host-for-test" };
  world.desktopEnabled = false;
  // Even before the next periodic poll, the new Host must not see the request.
  await ask(world.sessionId);
  await clock.advance(2250);
  await ask(world.sessionId);
  expect(hooks()).toHaveLength(1);
  expect(world.requests.filter(item => item.url.includes(":41002/")).map(item => item.body)).toEqual([{ type: "probe" }]);
});

test("hosted and remote workspaces never send a Desktop probe", async ($, on) => {
  const { clock, world } = setup(on, { home });
  world.desktopEnabled = true;
  on("session.info", () => ({ value: { isWorkspaceRemote: true, isHosted: true, platform: "windows" } }));
  await $.session.start({ cwd: "/workspace", surface: "desktop", isInteractive: true });
  await clock.advance(1500);
  expect(world.requests).toHaveLength(0);
});
