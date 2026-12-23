import { expect, test } from "claude-code/testing";
import { setup } from "./fixtures.ts";

const permissionInput = {
  hook_event_name: "PermissionRequest" as const,
  session_id: "same-native-session",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/workspace",
  permission_mode: "default" as const,
  tool_name: "Bash",
  tool_input: { command: "printf ok" },
};

test("relays PermissionRequest in-process without external Node hooks and resumes across 20s poll windows", async ($, on) => {
  const { clock, world } = setup(on);
  on("classic.PermissionRequest", () => ({}));
  world.hookReplies = [
    { orbisPendingRequestId: "claude-hook:pending-1" },
    { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow",
      updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } } },
  ];

  await $.session.start({ cwd: "/workspace", surface: "terminal", isInteractive: true });
  await clock.settle();

  const result = await $.classic.PermissionRequest(permissionInput);
  expect(result).toEqual({
    decision: {
      behavior: "allow",
      updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
    },
  });
  const hooks = world.requests.filter(request => request.url.endsWith("/v1/claude/hook"));
  expect(hooks).toHaveLength(2);
  expect(hooks[0]?.body).toMatchObject({
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    _orbis_poll_ms: 20_000,
  });
  expect(typeof hooks[0]?.body._orbis_client_id).toBe("string");
  expect(hooks[1]?.body).toEqual({
    _orbis_resume_id: "claude-hook:pending-1",
    _orbis_poll_ms: 20_000,
  });
});

test("defers PermissionRequest to native TUI when Host returns an empty passthrough", async ($, on) => {
  const { clock, world } = setup(on);
  let fellThrough = false;
  on("classic.PermissionRequest", () => {
    fellThrough = true;
    return {};
  });
  world.hookReplies = [{}];

  await $.session.start({ cwd: "/workspace", surface: "terminal", isInteractive: true });
  await clock.settle();

  const result = await $.classic.PermissionRequest(permissionInput);
  expect(result).toEqual({});
  expect(fellThrough).toBe(true);
});
