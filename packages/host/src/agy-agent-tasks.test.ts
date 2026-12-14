import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentTaskInventorySchema, PROTOCOL_VERSION, type AgentTaskInventory } from "@orbis/protocol";
import { encodeDeviceResponse } from "./device-protocol.js";
import {
  AgyAgentTasks,
  agyChildIdFromToolCallId,
  deriveAgyChildStatus,
  isAgyConversationId,
  parseAgyTranscriptText,
} from "./agy-agent-tasks.js";

function jsonl(rows: readonly Record<string, unknown>[]): string {
  return rows.map(row => JSON.stringify(row)).join("\n") + "\n";
}

async function writeTranscript(
  brainDir: string,
  conversationId: string,
  rows: readonly Record<string, unknown>[],
  filename: "transcript.jsonl" | "transcript_full.jsonl" = "transcript.jsonl",
): Promise<string> {
  const dir = join(brainDir, conversationId, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, filename);
  await writeFile(filePath, jsonl(rows), "utf8");
  return filePath;
}

describe("AGY-22 transcript subagent parser", () => {
  // Validates conversation IDs and ACP child-prefixed toolCallIds while rejecting traversal.
  it("validates conversation IDs and extracts child IDs from ACP toolCallIds", () => {
    expect(isAgyConversationId("1fc73863-b19d-43d4-9ed6-da9e7ab54b70")).toBe(true);
    expect(isAgyConversationId(".")).toBe(false);
    expect(isAgyConversationId("..")).toBe(false);
    expect(isAgyConversationId("../escape")).toBe(false);
    expect(isAgyConversationId("a/b")).toBe(false);
    expect(agyChildIdFromToolCallId("child-123:step-7")).toBe("child-123");
    expect(agyChildIdFromToolCallId("regular-tool-id")).toBeUndefined();
    expect(agyChildIdFromToolCallId("../bad:step-1")).toBeUndefined();
  });

  // Compact transcripts JSON-quote args strings, while full transcripts store raw JSON values.
  // Also verifies parallel multi-tool pairing, kill/kill_all ordering, and false-positive immunity.
  it("parses compact and full transcripts, pairs parallel calls, applies kills in order, and ignores command text spoofing", () => {
    const longRole = `Role-${"x".repeat(120)}`;
    const longType = `type-${"y".repeat(80)}`;
    const compact = parseAgyTranscriptText(jsonl([
      {
        step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T21:00:00Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "\"echo spoof\"" } },
          { name: "invoke_subagent", args: { Role: JSON.stringify(longRole), TypeName: JSON.stringify(longType), Prompt: "\"SECRET_PROMPT_NEVER_LEAK\"" } },
          { name: "invoke_subagent", args: { Role: "\"Shell Helper\"", TypeName: "\"shell\"", Prompt: "\"SECRET_TWO\"" } },
        ],
      },
      // Tool 0 (run_command) contains literal spawn text; must NOT create a phantom subagent.
      {
        step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:00:01Z",
        content: "Command output:\nCreated the following subagent:\n{\"conversationId\":\"phantom-from-command\"}",
      },
      // Tool 1 result
      {
        step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:00:02Z",
        content: "Created At: 2026-12-14T05:00:01+08:00\nCreated the following subagent:\n{\n  \"conversationId\": \"child-a\",\n  \"logAbsoluteUri\": \"file:///tmp/a\"\n}\nThe subagent will send you a message.",
      },
      // Tool 2 result
      {
        step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:00:03Z",
        content: "Created the following subagent:\n{\"conversationId\":\"child-b\"}\n",
      },
      // Kill all earlier children
      {
        step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T21:01:00Z",
        tool_calls: [{ name: "manage_subagents", args: { Action: "\"kill_all\"" } }],
      },
      {
        step_index: 5, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:01:01Z",
        content: "Successfully killed 2 subagent(s) and their descendants.",
      },
      // Spawn a new child AFTER kill_all (using full-transcript raw args style)
      {
        step_index: 6, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T21:02:00Z",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "After Kill", TypeName: "research" } }],
      },
      {
        step_index: 7, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:02:01Z",
        content: "Created the following subagent:\n{\"conversationId\":\"child-c\"}",
      },
    ]));

    expect(compact.children.map(c => c.id)).toEqual(["child-a", "child-b", "child-c"]);
    expect(compact.children[0]).toMatchObject({
      id: "child-a", title: longRole.slice(0, 80), kind: longType.slice(0, 48), killed: true,
    });
    // TypeName "shell" is normalized to "subagent" so Apps never render a subagent as a shell command.
    expect(compact.children[1]).toMatchObject({ id: "child-b", title: "Shell Helper", kind: "subagent", killed: true });
    expect(compact.children[2]).toMatchObject({ id: "child-c", title: "After Kill", kind: "research", killed: false });
    expect(JSON.stringify(compact)).not.toContain("SECRET_PROMPT");
    expect(JSON.stringify(compact)).not.toContain("phantom-from-command");
  });

  // Recovers metadata from CHECKPOINT summaries and manage_subagents(list), and flags untracked swarm/workflow spawns.
  it("recovers subagents from checkpoints/list and flags untracked workflow spawns honestly", () => {
    const parsed = parseAgyTranscriptText(jsonl([
      {
        step_index: 0, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: "2026-12-13T21:00:00Z",
        content: "# Summary\n\n# Subagents\n{\n  \"spec\": { \"typeName\": \"research\", \"role\": \"Recovered Auditor\" },\n  \"result\": { \"conversationId\": \"child-cp\" }\n}\n\n# Conversation Logs\n",
      },
      {
        step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T21:01:00Z",
        tool_calls: [{ name: "run_workflow", args: { Description: "\"fan out\"" } }],
      },
      {
        step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-13T21:01:05Z",
        content: "Workflow completed.",
      },
    ]));
    expect(parsed.children).toEqual([expect.objectContaining({ id: "child-cp", title: "Recovered Auditor", kind: "research", killed: false })]);
    expect(parsed.hasUntrackedSpawns).toBe(true);
  });

  // Derives accurate protocol statuses across live execution, interruption, errors, and pre-connect abandoned runs.
  it("derives child status accurately for live turns vs pre-connect abandoned transcripts", () => {
    const connectedAtMs = Date.parse("2026-12-13T21:05:00Z");
    const liveStep = parseAgyTranscriptText(jsonl([
      { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-13T21:05:10Z", content: "start" },
    ]));
    const idleStep = parseAgyTranscriptText(jsonl([
      { step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-13T20:00:00Z", content: "done" },
    ]));
    const staleRunningStep = parseAgyTranscriptText(jsonl([
      { step_index: 0, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: "2026-12-13T20:00:00Z", content: "abandoned" },
    ]));
    const errorStep = parseAgyTranscriptText(jsonl([
      { step_index: 0, source: "SYSTEM", type: "ERROR_MESSAGE", status: "ERROR", created_at: "2026-12-13T21:05:20Z", content: "boom" },
    ]));

    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: "missing", spawnTimeMs: connectedAtMs + 1000, liveDiscovered: true, connectedAtMs })).toBe("pending");
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: "missing", spawnTimeMs: connectedAtMs - 60_000, liveDiscovered: false, connectedAtMs })).toBe("unknown");
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: liveStep, spawnTimeMs: connectedAtMs + 1000, liveDiscovered: true, connectedAtMs })).toBe("running");
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: true, transcript: liveStep, spawnTimeMs: connectedAtMs + 1000, liveDiscovered: true, connectedAtMs })).toBe("waiting");
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: idleStep, spawnTimeMs: connectedAtMs - 60_000, liveDiscovered: false, connectedAtMs })).toBe("idle");
    // Abandoned pre-connect running step must NOT falsely claim "running" after CLI restart.
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: staleRunningStep, spawnTimeMs: connectedAtMs - 60_000, liveDiscovered: false, connectedAtMs })).toBe("unknown");
    expect(deriveAgyChildStatus({ killed: false, waitingApproval: false, transcript: errorStep, spawnTimeMs: connectedAtMs + 1000, liveDiscovered: true, connectedAtMs })).toBe("failed");
    expect(deriveAgyChildStatus({ killed: true, waitingApproval: true, transcript: liveStep, spawnTimeMs: connectedAtMs + 1000, liveDiscovered: true, connectedAtMs })).toBe("killed");
  });
});

describe("AGY-22 AgyAgentTasks filesystem tracker", () => {
  // A second scan of unchanged history must not turn abandoned children into
  // polling work. Children first observed after attachment still count as live.
  it("keeps pre-connection children historical across rescans", async () => {
    const brainDir = await mkdtemp(join(tmpdir(), "orbis-agy-rescan-"));
    const now = Date.now();
    const old = new Date(now - 86_400_000);
    const tracker = new AgyAgentTasks("root-session", { brainDir, connectedAtMs: now, pollMs: 0 });
    const step = { source: "MODEL", status: "DONE", created_at: old.toISOString() };
    const spawn = (index: number, id: string) => [
      { ...step, step_index: index, type: "PLANNER_RESPONSE", tool_calls: [{ name: "invoke_subagent", args: {} }] },
      { ...step, step_index: index + 1, type: "GENERIC", content: `Created the following subagent:\n{"conversationId":"${id}"}\n` },
    ];
    try {
      const root = await writeTranscript(brainDir, "root-session", [...spawn(0, "abandoned"), ...spawn(2, "missing")]);
      const child = await writeTranscript(brainDir, "abandoned", [{ ...step, step_index: 0, type: "GENERIC", status: "RUNNING" }]);
      await utimes(child, old, old);
      const statuses = () => Object.fromEntries(tracker.snapshot().items.map(item => [item.id, item.status]));
      await tracker.refresh();
      expect(statuses()).toEqual({ abandoned: "unknown", missing: "unknown" });
      await tracker.refresh();
      expect(statuses()).toEqual({ abandoned: "unknown", missing: "unknown" });
      await appendFile(root, jsonl(spawn(4, "new-child")));
      await tracker.refresh();
      expect(statuses()).toEqual({ abandoned: "unknown", missing: "unknown", "new-child": "pending" });
    } finally {
      tracker.dispose();
      await rm(brainDir, { recursive: true, force: true });
    }
  });

  // End-to-end lifecycle: spawn -> running -> nested grandchild -> waiting -> idle -> resumed -> failed -> ancestor kill propagation -> stale.
  it("tracks nested subagents across incremental updates, full-transcript fallback, waiting overlay, and kill propagation", async () => {
    const brainDir = await mkdtemp(join(tmpdir(), "orbis-agy-tasks-"));
    const now = Date.now();
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();
    const observed: AgentTaskInventory[] = [];
    const tracker = new AgyAgentTasks("root-session", {
      brainDir,
      connectedAtMs: now,
      pollMs: 0,
      onChange: inv => {
        AgentTaskInventorySchema.parse(inv);
        observed.push(inv);
      },
    });

    try {
      // 1. Root spawns child-1, child-1 transcript not created yet -> pending.
      await writeTranscript(brainDir, "root-session", [
        {
          step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(100),
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Researcher\"", TypeName: "\"research\"", Prompt: "\"PRIVATE_PROMPT\"" } }],
        },
        {
          step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(200),
          content: "Created the following subagent:\n{\"conversationId\":\"child-1\"}\n",
        },
      ]);
      await tracker.refresh();
      expect(tracker.snapshot()).toEqual({
        availability: "ready",
        truncated: false,
        items: [{ id: "child-1", title: "Researcher", kind: "research", status: "pending" }],
      });

      // 2. child-1 starts working and spawns nested grandchild-1 (via truncated compact transcript -> falls back to transcript_full.jsonl).
      await writeTranscript(brainDir, "child-1", [
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(300), content: "sender=root-session" },
        {
          step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(400),
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Helper\"", TypeName: "\"self\"" } }],
          truncated_fields: ["tool_calls"],
        },
        {
          step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(500),
          content: "Created the following subagent:\n<truncated>",
          truncated_fields: ["content"],
        },
      ], "transcript.jsonl");
      await writeTranscript(brainDir, "child-1", [
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(300), content: "sender=root-session" },
        {
          step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(400),
          tool_calls: [{ name: "invoke_subagent", args: { Role: "Deep Helper", TypeName: "self" } }],
        },
        {
          step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(500),
          content: "Created the following subagent:\n{\"conversationId\":\"grandchild-1\"}\n",
        },
      ], "transcript_full.jsonl");
      await writeTranscript(brainDir, "grandchild-1", [
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(600), content: "sender=child-1" },
      ]);
      await tracker.refresh();
      expect(tracker.snapshot()).toEqual({
        availability: "ready",
        truncated: false,
        items: [
          { id: "child-1", title: "Researcher", kind: "research", status: "running" },
          { id: "grandchild-1", parentId: "child-1", title: "Deep Helper", kind: "self", status: "running" },
        ],
      });

      // 3. Synchronous waiting overlay from ACP approval on grandchild-1, then cleared.
      tracker.setWaitingChildren(new Set(["grandchild-1"]));
      expect(tracker.snapshot().items.find(i => i.id === "grandchild-1")?.status).toBe("waiting");
      tracker.setWaitingChildren(new Set());
      expect(tracker.snapshot().items.find(i => i.id === "grandchild-1")?.status).toBe("running");

      // 4. Incremental append on grandchild-1 finishing its turn (PLANNER_RESPONSE without tool_calls -> idle).
      const gcPath = join(brainDir, "grandchild-1", ".system_generated", "logs", "transcript.jsonl");
      await writeFile(gcPath, jsonl([
        { step_index: 0, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: iso(600), content: "sender=child-1" },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(700), content: "All done" },
      ]), "utf8");
      await tracker.refresh();
      expect(tracker.snapshot().items.find(i => i.id === "grandchild-1")?.status).toBe("idle");

      // 5. Root kills child-1 -> both child-1 and its descendant grandchild-1 become killed.
      const rootPath = join(brainDir, "root-session", ".system_generated", "logs", "transcript.jsonl");
      await writeFile(rootPath, jsonl([
        {
          step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(100),
          tool_calls: [{ name: "invoke_subagent", args: { Role: "\"Researcher\"", TypeName: "\"research\"" } }],
        },
        {
          step_index: 1, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(200),
          content: "Created the following subagent:\n{\"conversationId\":\"child-1\"}\n",
        },
        {
          step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(800),
          tool_calls: [{ name: "manage_subagents", args: { Action: "\"kill\"", ConversationIds: "[\"child-1\"]" } }],
        },
        {
          step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: iso(900),
          content: "Successfully killed 1 subagent(s) and their descendants.",
        },
      ]), "utf8");
      await tracker.refresh();
      expect(tracker.snapshot()).toEqual({
        availability: "ready",
        truncated: false,
        items: [
          { id: "child-1", title: "Researcher", kind: "research", status: "killed" },
          { id: "grandchild-1", parentId: "child-1", title: "Deep Helper", kind: "self", status: "killed" },
        ],
      });

      // 6. Stale retains last known items with availability: "unknown", truncated: false.
      expect(tracker.stale()).toEqual({
        availability: "unknown",
        truncated: false,
        items: [
          { id: "child-1", title: "Researcher", kind: "research", status: "killed" },
          { id: "grandchild-1", parentId: "child-1", title: "Deep Helper", kind: "self", status: "killed" },
        ],
      });
      expect(observed.length).toBeGreaterThanOrEqual(5);
      expect(JSON.stringify(observed)).not.toContain("PRIVATE_PROMPT");

      // Protocol 19 preserves AGY execution.tasks while protocol 18 strips both the event and execution.value.tasks.
      const tasksEvent = Buffer.from(JSON.stringify({
        type: "runtime.event", protocolVersion: PROTOCOL_VERSION, runtimeId: "agy:root-session",
        event: { type: "execution.tasks", tasks: tracker.snapshot() },
      }));
      expect(encodeDeviceResponse(tasksEvent, 19)).toBe(tasksEvent);
      expect(encodeDeviceResponse(tasksEvent, 18)).toBeUndefined();
      const snapshotPayload = Buffer.from(JSON.stringify({
        type: "agent.state.snapshot", protocolVersion: PROTOCOL_VERSION, requestId: "r1",
        scope: "agent", agentKind: "agy", sessionId: "agy:root-session",
        domains: [{ domain: "execution", availability: "ready", value: { phase: "idle", tasks: tracker.snapshot() } }],
      }));
      const downgraded = JSON.parse(Buffer.from(encodeDeviceResponse(snapshotPayload, 18)!).toString("utf8"));
      expect(downgraded.protocolVersion).toBe(18);
      expect(downgraded.domains[0].value).not.toHaveProperty("tasks");
    } finally {
      tracker.dispose();
      await rm(brainDir, { recursive: true, force: true });
    }
  });
});
