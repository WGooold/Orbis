import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { ORBIS_DEFAULT_BOT_ID, type AgentKind } from "@orbis/protocol";
import type { BotFleetManager } from "../bot-fleet.js";
import type { SubscriptionQuotaAgentKind } from "../bot-quota-awareness.js";
import type { PermissionChoice, WorkerSettings } from "../bot-worker-controls.js";
import type { WorkerSelection } from "../bot-worker-selection.js";
import type { BotHistorySearchQuery, BotSessionTarget } from "../bot-history.js";
import type { McpToolResult } from "./mcp-tools.js";

const execFileAsync = promisify(execFile);

export interface McpToolDefinitionEntry {
  readonly name: string;
  readonly description: string;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly inputSchema: {
    readonly type: "object";
    readonly properties: Record<string, unknown>;
    readonly required?: readonly string[];
  };
}

export interface GeminiMcpAgentOrchestrator {
  setEnabled?(enabled: boolean): void;
  notifyClientInitialized?(): void;
  executeTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult>;
}

const AGENT_KIND_ENUM: readonly AgentKind[] = [
  "claude",
  "codex",
  "codexDesktop",
  "pi",
  "dsh",
  "dshDesktop",
  "kimiCode",
  "kimiCodeDesktop",
  "opencode",
  "hermes",
  "openclaw",
  "agy",
  "agyDesktop",
  "geminiWeb",
];

const SUBSCRIPTION_QUOTA_AGENT_ENUM: readonly SubscriptionQuotaAgentKind[] = [
  "codex",
  "claude",
  "agy",
  "pi",
  "opencode",
  "hermes",
  "openclaw",
];

const OPTIONAL_BOT_ID_PROP = {
  type: "string",
  description: "Optional target Orbis Bot workbench ID (defaults to 'default'; inspect available bots via agent_radar)",
} as const;

const WORKER_SELECTION_PROPS = {
  model: {
    type: "string",
    description:
      "Optional confirmed native model ID from agent_radar launchOptions (choose explicitly by task tier L1-L4 when catalog models are listed; never guess unlisted IDs)",
  },
  thinking: {
    type: "string",
    description:
      "Optional thinking effort level supported by the model ('low', 'medium', 'high', or 'highest' which maps to max/xhigh)",
  },
} as const;

const LAUNCH_PERMISSIONS_PROP = {
  type: "array",
  description:
    "Optional native launch permissions from agent_radar launchOptions (omit or pass [] for readOnly=true tasks; codex readOnly automatically enables sandbox='readOnly')",
  items: {
    type: "object",
    properties: {
      settingId: { type: "string" },
      value: { type: "string" },
    },
    required: ["settingId", "value"],
  },
} as const;

/**
 * ADR-0116 / ADR-0129 concise `When X -> Do Y` Foreman SOP.
 * Delivered both in MCP `initialize.instructions` (for clients that read server instructions)
 * AND once per enabled session inside the first `agent_radar` / `agent_dispatch` response
 * (for deferred-tool MCP hosts such as Gemini App that do not inject dynamic `instructions` into the system prompt).
 */
export const GEMINI_MCP_ORCHESTRATION_PLAYBOOK_LINES: readonly string[] = [
  "1. Direct vs Delegated Work: Handle quick read-only checks, single-file tweaks, or user Q&A directly; delegate multi-file edits, isolated experiments, long builds/tests, cross-model reviews, or parallel bake-offs via agent_dispatch (isolated Git worktrees synced live to Orbis Desktop & Mobile Workbench).",
  "2. One-Shot Preflight: Call agent_radar({ repoPath, agentKind }) first to inspect active tasks, pending approvals, real-time subscription quotas, native model/permission catalogs, and root AGENTS/CLAUDE project guides in one round-trip.",
  "3. Engine & Tier Routing (when user did not specify): Frontend/UIUX prefers claude (Sonnet/Opus); backend/concurrency/protocol/sandbox review prefers codex flagship or claude Opus; scale thinking effort by complexity (L1 low -> L2 medium -> L3 high -> L4 highest) using only confirmed catalog model IDs.",
  "4. 3-Part Worker Prompts & Formations: Every worker prompt must specify (a) concrete goal, (b) allowed/forbidden file scope, and (c) exact verification commands; for high-stakes changes, launch implementer + independent cross-family reviewer in one call via agent_dispatch({ repoPath, workers: [impl, { ...review, relation: 'review', dependsOnNodes: ['impl'] }] }).",
  "5. Gemini Web Guardrail: geminiWeb runs through the logged-in Chrome Gemini Web bridge and Gemini MCP, not a headless local code worker. Explicitly target it only when attached; independently inspect changed files and Git diff/status before accepting completion, and never rely on prose claims alone.",
  "6. Zero-Polling Wait Loop: After agent_dispatch or agent_interact, ALWAYS call agent_wait (<=45s event-driven window) instead of run_command sleep; if status='still_running', call agent_wait again; if status='needs_attention', present pendingAction to the user (or answer scoped technical questions) and call agent_interact({ action: 'resolve_approval', ... }).",
  "7. Quota Guardrail: On code='QUOTA_EXHAUSTED', never blindly retry the exhausted engine or silently switch accounts; present availableAlternatives and reset times to the user, and call agent_manage({ action: 'switch_account', ... }) only after explicit user confirmation.",
  "8. Verify Before Claiming Done & Clean Up: Audit real code changes and test evidence via agent_inspect({ targetId: itemId, includeDiff: true }) before reporting completion, and clean up finished isolated worktrees via agent_manage({ action: 'cleanup_worktree', itemId }) once merged or discarded.",
];

export const GEMINI_MCP_AGENT_ORCHESTRATION_INSTRUCTIONS = [
  "Local Coding Agent Orchestration is ENABLED on this computer (Orbis Foreman mode, 7 consolidated agent_* tools):",
  ...GEMINI_MCP_ORCHESTRATION_PLAYBOOK_LINES.map((line) => `- ${line}`),
].join("\n");

const SINGLE_WORKER_ITEM_PROPERTIES: Record<string, unknown> = {
  title: { type: "string", description: "Short human-readable task title shown on the Orbis Workbench" },
  prompt: {
    type: "string",
    description: "Focused 3-part worker task prompt (goal + allowed/forbidden file scope + verification command/criteria)",
  },
  repoPath: {
    type: "string",
    description: "Absolute path to the target Git repository or project directory",
  },
  agentKind: {
    type: "string",
    enum: AGENT_KIND_ENUM,
    description: "Target coding agent ('claude', 'codex', 'pi', 'dsh', 'opencode', 'agy', 'hermes', etc.)",
  },
  ...WORKER_SELECTION_PROPS,
  launchPermissions: LAUNCH_PERMISSIONS_PROP,
  worktree: {
    type: "boolean",
    description: "Create an isolated Git worktree (defaults to true for non-readOnly tasks in a Git repo when cwd is omitted)",
  },
  branch: {
    type: "string",
    description: "Semantic Git branch name for the isolated worktree (for example 'feat/auth-token-refresh')",
  },
  cwd: {
    type: "string",
    description:
      "Explicit working directory ONLY when reusing an existing directory or an upstream worker's isolated worktree without creating a new worktree",
  },
  readOnly: {
    type: "boolean",
    description: "Run as a read-only investigation, architecture compare, or independent code review worker",
  },
  attachments: {
    type: "array",
    items: { type: "string" },
    description: "Optional absolute file paths to attach as references for the worker",
  },
  relatedItemIds: {
    type: "array",
    items: { type: "string" },
    description: "Optional existing upstream or peer itemIds (injects git diff --stat handoff and groups topology on Workbench)",
  },
  dependsOn: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional existing upstream itemIds that must complete first; queues this worker and auto-launches it as soon as all dependencies succeed",
  },
  relation: {
    type: "string",
    enum: ["review", "followup", "compare"],
    description: "Collaboration topology with related tasks: 'review', 'followup', or 'compare'",
  },
};

/**
 * 7 consolidated `agent_*` MCP tools (replacing 25 scattered micro-tools).
 * IMPORTANT: Sentence #1 of every `description` (up to the first `.`) contains zero inner periods
 * so deferred-tool indexers that split on the first `.` always surface a complete summary line.
 */
export const AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS: readonly McpToolDefinitionEntry[] = [
  {
    name: "agent_radar",
    description:
      "Call first before orchestrating local coding agents to inspect live workbench tasks, available agents, model launch options, subscription quotas, active workspaces, pending approvals, and optional repo AGENTS or CLAUDE guides in one preflight snapshot. Automatically returns the concise Orbis orchestration playbook on the first call of a session.",
    annotations: {
      title: "Preflight Radar for Local Agents, Quotas & Repo Guide",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        repoPath: {
          type: "string",
          description:
            "Optional target repository path; when provided, bundles root AGENTS.md / CLAUDE.md project guides (and scopes launchOptions when agentKind is also set)",
        },
        agentKind: {
          type: "string",
          enum: AGENT_KIND_ENUM,
          description:
            "Optional target coding agent kind; when provided, bundles native models, thinking levels, launch permissions, and quota for that agent",
        },
        includeStandbyQuotas: {
          type: "boolean",
          description: "When true, also probes real-time remaining quotas across all logged-in standby subscription accounts",
        },
        includeWorkspaces: {
          type: "boolean",
          description: "Include active Git workspaces and configured specialist Orbis Bots (defaults to true)",
        },
        refreshGit: {
          type: "boolean",
          description: "Refresh live Git branch and dirty file counts when listing workspaces",
        },
        workbenchStatus: {
          type: "string",
          enum: ["all", "active", "finished", "hidden"],
          description: "Optional filter to also list full Workbench task cards (including finished or hidden items)",
        },
        includePlaybook: {
          type: "boolean",
          description:
            "Include the concise Orbis orchestration SOP playbook (defaults to true on agent_radar so every new conversation gets the SOP; pass false on mid-task radar refreshes to omit)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "agent_dispatch",
    description:
      "Launch a single local coding agent worker or a multi-worker collaboration formation (implement + cross-model review, parallel compare, or dependsOn DAG) in isolated Git worktrees synced live to the Orbis Desktop and Mobile Workbench. Returns itemIds immediately with nextStep guidance; call agent_wait next to await completion or approval requests without sleep polling.",
    annotations: {
      title: "Dispatch Worker or Multi-Agent Collaboration Formation",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        ...SINGLE_WORKER_ITEM_PROPERTIES,
        workers: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          description:
            "Optional multi-worker batch formation (for example implementer + readOnly reviewer with dependsOnNodes=['impl'] and relation='review', or parallel compare nodes); topologically ordered and auto-wired to upstream isolated worktrees",
          items: {
            type: "object",
            properties: {
              nodeId: {
                type: "string",
                description: "Symbolic node ID within this batch (for example 'impl' or 'review') referenced by dependsOnNodes / relatedNodes",
              },
              ...SINGLE_WORKER_ITEM_PROPERTIES,
              dependsOnNodes: {
                type: "array",
                items: { type: "string" },
                description:
                  "Symbolic nodeIds within this workers array that must complete first; automatically resolves to real itemIds and forwards upstream worktree cwd to read-only review nodes",
              },
              relatedNodes: {
                type: "array",
                items: { type: "string" },
                description: "Symbolic peer nodeIds within this workers array (for example parallel compare peers)",
              },
            },
            required: ["title", "prompt"],
          },
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "agent_wait",
    description:
      "Block event-driven (zero polling, safe <=45s window) until dispatched or watched coding agent workers complete, fail, or enter needs_you for approval or questions, returning live output summaries, git diff stats, pending actions, and next-step guidance. If status is still_running when the window elapses, call agent_wait again with the same itemIds.",
    annotations: {
      title: "Wait Event-Driven for Agent Workers",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Specific workbench itemIds to wait on; omit to wait on all currently active workers",
        },
        waitMode: {
          type: "string",
          enum: ["any", "all"],
          description:
            "'any' (default) returns as soon as any target worker finishes or needs attention; 'all' waits until all target workers finish (or returns early if any enters needs_you)",
        },
        timeoutMs: {
          type: "number",
          description: "Max inline wait duration in milliseconds (default 18000, clamped to 100..20000 for MCP gateway safety)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "agent_inspect",
    description:
      "Read worker or historical session transcripts, inspect a worker worktree's git status and unified diff, or search coding session history across all local agents. Defaults to reading both recent transcript messages and live git diff when given a workbench worker itemId.",
    annotations: {
      title: "Inspect Worker Transcript, Git Diff, or Session History",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["session", "diff", "search"],
          description:
            "Inspection mode: 'session' reads transcript (plus optional git diff), 'diff' reads only git status/diff for a worker, 'search' searches cross-agent session history (auto-inferred when omitted)",
        },
        targetId: {
          type: "string",
          description: "Target workbench itemId, live runtimeId, or historical sessionId (required for 'session' and 'diff' modes)",
        },
        sessionId: {
          type: "string",
          description: "Alias for targetId when reading a session by sessionId or itemId",
        },
        includeDiff: {
          type: "boolean",
          description:
            "Include live git status and unified git diff from the worker's worktree (defaults to true when targetId resolves to a dispatched Workbench worker)",
        },
        agentKind: {
          type: "string",
          enum: AGENT_KIND_ENUM,
          description: "Optional coding agent kind filter (for history search or raw sessionId lookup)",
        },
        maxMessages: { type: "number", description: "Maximum tail transcript messages to return (1-50, default 12)" },
        maxBytes: { type: "number", description: "Maximum transcript byte budget (1024-65536, default 24576)" },
        maxDiffBytes: { type: "number", description: "Maximum unified git diff byte budget (1024-65536, default 16384)" },
        query: { type: "string", description: "Keyword filter matching title, first prompt, cwd, or ID in 'search' mode" },
        repoPath: { type: "string", description: "Repository/directory path filter in 'search' mode" },
        archived: {
          type: "boolean",
          description: "Archive filter in 'search' mode: true = archived only, false = unarchived only, omit = all",
        },
        offset: { type: "number", description: "Pagination offset in 'search' mode (default 0)" },
        limit: { type: "number", description: "Maximum history results in 'search' mode (1-50, default 20)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "agent_interact",
    description:
      "Send follow-up instructions or rework feedback to an existing worker, or resolve a pending worker question or permission approval request. Automatically resumes session continuity in the same isolated worktree if an idle worker is addressed.",
    annotations: {
      title: "Send Follow-Up or Resolve Worker Approval",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["send", "resolve_approval"],
          description:
            "Interaction type: 'send' sends a follow-up message or rework guidance; 'resolve_approval' answers a pending approval/question (auto-inferred when omitted)",
        },
        itemId: { type: "string", description: "Target workbench worker itemId" },
        message: { type: "string", description: "Follow-up instruction, answer, or rework feedback when action='send'" },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Optional absolute file paths to attach when action='send'",
        },
        actionRequestId: {
          type: "string",
          description: "Pending action requestId from agent_wait / agent_radar when action='resolve_approval'",
        },
        decision: {
          type: "string",
          enum: ["approve_once", "reject", "select"],
          description: "Approval decision when action='resolve_approval'",
        },
        optionId: { type: "string", description: "Selected native optionId when decision='select'" },
        note: { type: "string", description: "Optional freeform answer or note when action='resolve_approval'" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId"],
    },
  },
  {
    name: "agent_manage",
    description:
      "Manage worker and session lifecycle: stop workers, clean up finished Git worktrees, update live model or permission settings, retry blocked config, watch or resume external sessions, archive history, organize Workbench cards, or switch confirmed subscription accounts.",
    annotations: {
      title: "Manage Workers, Worktrees, Sessions & Quotas",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "stop",
            "cleanup_worktree",
            "settings",
            "retry_config",
            "watch_session",
            "unwatch_session",
            "resume_session",
            "archive_sessions",
            "unarchive_sessions",
            "organize_workbench",
            "switch_account",
          ],
          description: "Lifecycle management operation to execute",
        },
        itemId: {
          type: "string",
          description: "Target worker itemId (for stop, cleanup_worktree, settings, retry_config)",
        },
        cwd: {
          type: "string",
          description: "Optional explicit isolated worktree path for cleanup_worktree",
        },
        force: {
          type: "boolean",
          description: "Force worktree removal even if uncommitted changes remain (default false)",
        },
        hideFromWorkbench: {
          type: "boolean",
          description: "Also hide the finished card from the Orbis Workbench during cleanup_worktree (default false)",
        },
        ...WORKER_SELECTION_PROPS,
        permission: {
          type: "object",
          description: "Optional native permission update { settingId, value } when action='settings'",
          properties: {
            settingId: { type: "string" },
            value: { type: "string" },
          },
          required: ["settingId", "value"],
        },
        timing: {
          type: "string",
          enum: ["normal", "immediate"],
          description: "'normal' applies settings on next turn; 'immediate' interrupts current turn if required",
        },
        runtimeId: {
          type: "string",
          description: "Live external runtimeId when action='watch_session' or 'unwatch_session'",
        },
        sessionId: {
          type: "string",
          description: "Historical sessionId when action='resume_session'",
        },
        agentKind: {
          type: "string",
          enum: AGENT_KIND_ENUM,
          description: "Target coding agent kind (for retry_config, resume_session, or switch_account)",
        },
        watch: {
          type: "boolean",
          description: "Track the resumed session on the Orbis Workbench when action='resume_session' (default true)",
        },
        sessions: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          description: "Target sessions [{ agentKind, sessionId }] when action='archive_sessions' or 'unarchive_sessions'",
          items: {
            type: "object",
            properties: {
              agentKind: { type: "string", enum: AGENT_KIND_ENUM },
              sessionId: { type: "string" },
            },
            required: ["agentKind", "sessionId"],
          },
        },
        workbenchAction: {
          type: "string",
          enum: ["clear_finished", "hide", "restore", "restore_all"],
          description: "Card visibility action when action='organize_workbench'",
        },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Target itemIds when action='organize_workbench' and workbenchAction is 'hide' or 'restore'",
        },
        includeSettled: {
          type: "boolean",
          description: "Also hide/restore settled receipt cards when action='organize_workbench' (default false)",
        },
        accountId: {
          type: "string",
          description: "Confirmed standby accountId when action='switch_account' (never switch silently without user approval)",
        },
        defaultModel: {
          type: "string",
          description: "Optional default model ID when switching cross-upstream subscription slots",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "agent_ask_bot",
    description:
      "Consult or delegate a domain sub-task to an enabled specialist Orbis Bot configured on this computer (discoverable via agent_radar).",
    annotations: {
      title: "Consult Local Specialist Orbis Bot",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        targetBot: { type: "string", description: "Target Bot ID or display name from agent_radar.bots" },
        prompt: { type: "string", description: "Question or delegated task instructions for the specialist Bot" },
      },
      required: ["targetBot", "prompt"],
    },
  },
] as const;

export const AGENT_ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set(
  AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS.map((tool) => tool.name),
);

export function isAgentOrchestrationMcpToolName(name: string): boolean {
  return AGENT_ORCHESTRATION_TOOL_NAMES.has(name);
}

function toJsonMcpResult(payload: unknown): McpToolResult {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: "text", text }],
  };
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePermissionList(raw: unknown): PermissionChoice[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((p) => {
      const row = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
      const settingId = asOptionalString(row.settingId);
      const value = asOptionalString(row.value);
      return settingId && value ? { settingId, value } : null;
    })
    .filter((p): p is PermissionChoice => p !== null);
}

interface BatchWorkerNodeSpec {
  readonly nodeId: string;
  readonly raw: Record<string, unknown>;
  readonly dependsOnNodes: string[];
  readonly relatedNodes: string[];
}

function orderBatchWorkerNodes(rawWorkers: unknown[]): BatchWorkerNodeSpec[] {
  if (rawWorkers.length === 0 || rawWorkers.length > 8) {
    throw new Error("agent_dispatch workers array must contain between 1 and 8 worker specifications");
  }
  const specs: BatchWorkerNodeSpec[] = [];
  const byNodeId = new Map<string, BatchWorkerNodeSpec>();

  for (let idx = 0; idx < rawWorkers.length; idx++) {
    const raw = rawWorkers[idx];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`agent_dispatch workers[${idx}] must be an object`);
    }
    const row = raw as Record<string, unknown>;
    const title = asOptionalString(row.title);
    const prompt = asOptionalString(row.prompt);
    if (!title || !prompt) {
      throw new Error(`agent_dispatch workers[${idx}] requires non-empty title and prompt`);
    }
    const nodeId = asOptionalString(row.nodeId) ?? `node-${idx}`;
    if (byNodeId.has(nodeId)) {
      throw new Error(`Duplicate nodeId '${nodeId}' in agent_dispatch workers`);
    }
    const dependsOnNodes = [...new Set(asStringArray(row.dependsOnNodes) ?? [])];
    const relatedNodes = [...new Set(asStringArray(row.relatedNodes) ?? [])];
    const spec: BatchWorkerNodeSpec = { nodeId, raw: row, dependsOnNodes, relatedNodes };
    specs.push(spec);
    byNodeId.set(nodeId, spec);
  }

  for (const spec of specs) {
    for (const dep of spec.dependsOnNodes) {
      if (dep === spec.nodeId) {
        throw new Error(`Worker node '${spec.nodeId}' cannot depend on itself`);
      }
      if (!byNodeId.has(dep)) {
        throw new Error(`Worker node '${spec.nodeId}' references unknown dependsOnNodes '${dep}'`);
      }
    }
    for (const rel of spec.relatedNodes) {
      if (rel !== spec.nodeId && !byNodeId.has(rel)) {
        throw new Error(`Worker node '${spec.nodeId}' references unknown relatedNodes '${rel}'`);
      }
    }
  }

  // Kahn's algorithm preserving declaration order among ready nodes
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const spec of specs) {
    inDegree.set(spec.nodeId, spec.dependsOnNodes.length);
    for (const dep of spec.dependsOnNodes) {
      const list = dependents.get(dep) ?? [];
      list.push(spec.nodeId);
      dependents.set(dep, list);
    }
  }

  const queue: BatchWorkerNodeSpec[] = specs.filter((s) => (inDegree.get(s.nodeId) ?? 0) === 0);
  const ordered: BatchWorkerNodeSpec[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    ordered.push(current);
    for (const childId of dependents.get(current.nodeId) ?? []) {
      const nextDeg = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, nextDeg);
      if (nextDeg === 0) {
        queue.push(byNodeId.get(childId)!);
      }
    }
  }

  if (ordered.length !== specs.length) {
    throw new Error("Cyclic dependsOnNodes detected in agent_dispatch workers");
  }
  return ordered;
}

async function readUntrackedFilePatch(cwd: string, relPath: string): Promise<string> {
  try {
    const res = await execFileAsync("git", ["diff", "--no-color", "--no-index", "--", "/dev/null", relPath], {
      cwd,
      timeout: 3_000,
      maxBuffer: 512 * 1024,
    });
    return res.stdout;
  } catch (err) {
    // `git diff --no-index` exits with code 1 whenever differences exist
    const out = (err as { stdout?: unknown })?.stdout;
    return typeof out === "string" ? out : "";
  }
}

async function readWorktreeGitDiffSnapshot(
  cwd: string,
  maxDiffBytes: number,
  repoPath?: string,
): Promise<{
  cwd: string;
  statusShort: string;
  committedLog?: string;
  diff: string;
  truncated: boolean;
} | null> {
  if (!cwd || !existsSync(cwd)) return null;
  const budget = Math.min(Math.max(Math.floor(maxDiffBytes), 1024), 65_536);
  try {
    const statusRes = await execFileAsync("git", ["status", "--short", "--branch"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 512 * 1024,
    });
    const sections: string[] = [];
    let trackedDiff = "";
    try {
      const diffRes = await execFileAsync("git", ["diff", "--no-color", "HEAD"], {
        cwd,
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      trackedDiff = diffRes.stdout.trimEnd();
    } catch {
      const fallbackRes = await execFileAsync("git", ["diff", "--no-color"], {
        cwd,
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      trackedDiff = fallbackRes.stdout.trimEnd();
    }
    if (trackedDiff) sections.push(trackedDiff);

    // Pure read-only unified patches for untracked new files (coding agents rarely run `git add` unless committing)
    try {
      const untrackedRes = await execFileAsync("git", ["ls-files", "--others", "--exclude-standard"], {
        cwd,
        timeout: 4_000,
        maxBuffer: 256 * 1024,
      });
      const untrackedFiles = untrackedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 8);
      for (const rel of untrackedFiles) {
        const patch = (await readUntrackedFilePatch(cwd, rel)).trimEnd();
        if (patch) sections.push(patch);
      }
    } catch {
      // Ignore untracked probe failures
    }

    // If working tree is clean because the worker committed on its isolated branch, diff against main repo HEAD
    let committedLog: string | undefined;
    if (repoPath && repoPath !== cwd && existsSync(repoPath)) {
      try {
        const [baseRev, wtRev] = await Promise.all([
          execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoPath, timeout: 3_000 }),
          execFileAsync("git", ["rev-parse", "HEAD"], { cwd, timeout: 3_000 }),
        ]);
        const baseHead = baseRev.stdout.trim();
        const wtHead = wtRev.stdout.trim();
        if (baseHead && wtHead && baseHead !== wtHead) {
          const logRes = await execFileAsync("git", ["log", "--oneline", `${baseHead}..${wtHead}`], {
            cwd,
            timeout: 4_000,
            maxBuffer: 128 * 1024,
          });
          if (logRes.stdout.trim()) {
            committedLog = logRes.stdout.trim();
          }
          if (sections.length === 0) {
            const branchDiff = await execFileAsync("git", ["diff", "--no-color", `${baseHead}...${wtHead}`], {
              cwd,
              timeout: 8_000,
              maxBuffer: 4 * 1024 * 1024,
            });
            if (branchDiff.stdout.trim()) {
              sections.push(branchDiff.stdout.trimEnd());
            }
          }
        }
      } catch {
        // Ignore base-vs-worktree commit comparison errors
      }
    }

    const diffRaw = sections.join("\n\n");
    const buf = Buffer.from(diffRaw, "utf8");
    const truncated = buf.byteLength > budget;
    const diff = truncated ? `${buf.subarray(0, budget).toString("utf8")}\n... [diff truncated at ${budget} bytes]` : diffRaw;
    return {
      cwd,
      statusShort: statusRes.stdout.trimEnd(),
      ...(committedLog ? { committedLog } : {}),
      diff: diff.trimEnd(),
      truncated,
    };
  } catch {
    return null;
  }
}

const PLAYBOOK_IDLE_RESET_MS = 10 * 60_000;

/**
 * Bridges a live `BotFleetManager` into Gemini MCP's consolidated 7-tool `agent_*` surface
 * with multi-conversation SOP playbook injection and response-driven state-machine hints.
 */
export function createBotFleetGeminiMcpOrchestrator(fleet: BotFleetManager): GeminiMcpAgentOrchestrator {
  let lastPlaybookDeliveredAt = 0;

  const resolvePlaybookInjection = (options: {
    isRadar?: boolean;
    explicitFlag?: boolean;
  }): { playbook?: readonly string[]; playbookInjected: boolean } => {
    const now = Date.now();
    const idleExpired = lastPlaybookDeliveredAt === 0 || now - lastPlaybookDeliveredAt >= PLAYBOOK_IDLE_RESET_MS;
    const shouldInclude =
      options.explicitFlag !== undefined
        ? options.explicitFlag
        : options.isRadar
          ? true
          : idleExpired;
    lastPlaybookDeliveredAt = now;
    if (shouldInclude) {
      return {
        playbook: GEMINI_MCP_ORCHESTRATION_PLAYBOOK_LINES,
        playbookInjected: true,
      };
    }
    return { playbookInjected: true };
  };

  return {
    setEnabled(enabled: boolean): void {
      if (!enabled) {
        lastPlaybookDeliveredAt = 0;
      }
      fleet.setExternalOrchestrationEnabled(enabled);
    },

    notifyClientInitialized(): void {
      lastPlaybookDeliveredAt = 0;
    },

    async executeTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
      try {
        signal?.throwIfAborted();
        if (!fleet.externalOrchestrationEnabled) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Agent orchestration tools are currently disabled on this computer. Enable 'Agent 编排调度' in Orbis Desktop → Gemini MCP to allow organizing and dispatching local coding agents.",
              },
            ],
          };
        }

        if (name === "agent_ask_bot") {
          const targetBot = asOptionalString(args.targetBot);
          const prompt = asOptionalString(args.prompt);
          if (!targetBot || !prompt) {
            throw new Error("agent_ask_bot requires non-empty targetBot and prompt");
          }
          const playbookMeta = resolvePlaybookInjection({ isRadar: false });
          const result = await fleet.askPeerBot("gemini-mcp", targetBot, prompt);
          return toJsonMcpResult({
            ...playbookMeta,
            ...(result && typeof result === "object" ? (result as Record<string, unknown>) : { result }),
          });
        }

        const requestedBotId = asOptionalString(args.botId) ?? ORBIS_DEFAULT_BOT_ID;
        const manager = await fleet.getManager(requestedBotId);

        if (name === "agent_wait") {
          const playbookMeta = resolvePlaybookInjection({ isRadar: false });
          const itemIds = asStringArray(args.itemIds);
          const waitMode = args.waitMode === "all" ? "all" : "any";
          // Default to 18s and clamp <=20s so Gemini Web Custom MCP (~25-30s HTTP RPC timeout) never hits DEADLINE_EXCEEDED.
          const rawTimeoutMs = asOptionalNumber(args.timeoutMs);
          const timeoutMs = Math.min(Math.max(rawTimeoutMs ?? 18_000, 100), 20_000);
          const result = await manager.waitWorkers(
            {
              ...(itemIds ? { itemIds } : {}),
              waitMode,
              timeoutMs,
            },
            signal,
          );

          const hasBlockedConfig = result.items.some((item) => Boolean(item.blockedConfig));
          let status: "needs_attention" | "still_running" | "settled" | "idle";
          let nextStep: string;

          if (result.reason === "needs_attention" || result.attentionIds.length > 0) {
            status = "needs_attention";
            nextStep =
              "One or more workers entered needs_you (inspect items[].pendingAction). Present permission/decision choices to the user (or answer factual in-scope technical questions) and call agent_interact({ action: 'resolve_approval', itemId, actionRequestId, decision }).";
          } else if (result.timedOut || result.reason === "timeout") {
            status = "still_running";
            nextStep =
              "Workers are still actively running within the safe <=45s MCP window; call agent_wait again with the same itemIds to continue waiting.";
          } else if (result.reason === "no_active_workers") {
            status = "idle";
            nextStep = "No active workers are running; call agent_dispatch to launch a task or agent_radar to inspect the board.";
          } else if (hasBlockedConfig) {
            status = "settled";
            nextStep =
              "A worker's model/thinking binding was blocked before execution (see items[].blockedConfig); call agent_manage({ action: 'retry_config', itemId, model, thinking }) with a confirmed model from agent_radar.";
          } else if (result.failedIds.length > 0) {
            status = "settled";
            nextStep =
              "One or more workers failed; call agent_inspect({ targetId: itemId, includeDiff: true }) to inspect error logs and diff, then either send targeted rework via agent_interact({ action: 'send', itemId, message }) or clean up via agent_manage({ action: 'cleanup_worktree', itemId }).";
          } else {
            status = "settled";
            nextStep =
              "Workers finished their turn. Call agent_inspect({ targetId: itemId, includeDiff: true }) to verify the unified git diff and test evidence before claiming completion, then call agent_manage({ action: 'cleanup_worktree', itemId }) once merged or discarded.";
          }

          // Backfill final assistant reply for any completed/failed worker whose backend didn't populate turnId-scoped summary
          const missingSummaryItems = result.items.filter(
            (item) =>
              (item.status === "completed" || item.status === "failed") &&
              !item.summary &&
              !item.lastTurnOutput &&
              typeof item.itemId === "string",
          );
          if (missingSummaryItems.length > 0 && fleet.externalOrchestrationEnabled) {
            await manager
              .runAsExternalOrchestrator(async (cb) => {
                await Promise.all(
                  missingSummaryItems.map(async (item) => {
                    const snap = (await cb
                      .readSession({ sessionId: String(item.itemId), maxMessages: 4, maxBytes: 4096 })
                      .catch(() => null)) as { messages?: Array<{ role?: string; text?: string }> } | null;
                    const tailAssistant = (snap?.messages ?? [])
                      .filter((m) => m.role === "assistant" && typeof m.text === "string" && m.text.trim().length > 0)
                      .slice(-1)[0];
                    if (tailAssistant?.text) {
                      const trimmed = tailAssistant.text.trim();
                      item.summary = trimmed.slice(0, 1024);
                      item.lastTurnOutput = trimmed.slice(0, 4096);
                    }
                  }),
                );
              })
              .catch(() => undefined);
          }

          return toJsonMcpResult({
            ...playbookMeta,
            ...result,
            status,
            nextStep,
          });
        }

        const payload = await manager.runAsExternalOrchestrator(async (cb) => {
          switch (name) {
            case "agent_radar": {
              const repoPath = asOptionalString(args.repoPath);
              const agentKind = asOptionalString(args.agentKind) as AgentKind | undefined;
              const includeStandbyQuotas = asOptionalBoolean(args.includeStandbyQuotas) === true;
              const includeWorkspaces = asOptionalBoolean(args.includeWorkspaces) !== false;
              const refreshGit = asOptionalBoolean(args.refreshGit);
              const workbenchStatus =
                args.workbenchStatus === "all" ||
                args.workbenchStatus === "active" ||
                args.workbenchStatus === "finished" ||
                args.workbenchStatus === "hidden"
                  ? args.workbenchStatus
                  : undefined;
              const explicitIncludePlaybook = asOptionalBoolean(args.includePlaybook);

              const safeProbe = async <T>(fn: () => Promise<T>): Promise<T | { ok: false; error: string }> => {
                try {
                  return await fn();
                } catch (probeErr) {
                  return {
                    ok: false,
                    error: probeErr instanceof Error ? probeErr.message : String(probeErr),
                  };
                }
              };

              const [
                boardSnap,
                overview,
                approvals,
                summaries,
                workspaces,
                projectGuide,
                launchOptions,
                standbyQuotas,
                workbench,
              ] = await Promise.all([
                fleet.read(requestedBotId),
                cb.lookAround(),
                cb.listApprovals(),
                includeWorkspaces ? fleet.listSummaries() : Promise.resolve(undefined),
                includeWorkspaces
                  ? safeProbe(() =>
                      cb.listWorkspaces({
                        ...(refreshGit !== undefined ? { refreshGit } : {}),
                      }),
                    )
                  : Promise.resolve(undefined),
                repoPath && cb.readProjectGuide
                  ? safeProbe(() => cb.readProjectGuide!({ repoPath }))
                  : Promise.resolve(undefined),
                agentKind && cb.workerLaunchOptions
                  ? safeProbe(() =>
                      cb.workerLaunchOptions!({
                        agentKind,
                        ...(repoPath ? { repoPath } : {}),
                      }),
                    )
                  : Promise.resolve(undefined),
                includeStandbyQuotas && cb.querySubscriptionQuota
                  ? safeProbe(() =>
                      cb.querySubscriptionQuota!({
                        ...(agentKind && (SUBSCRIPTION_QUOTA_AGENT_ENUM as readonly string[]).includes(agentKind)
                          ? { agentKind: agentKind as SubscriptionQuotaAgentKind }
                          : {}),
                        includeStandby: true,
                      }),
                    )
                  : Promise.resolve(undefined),
                workbenchStatus && cb.listWorkbench
                  ? safeProbe(() =>
                      cb.listWorkbench!({
                        status: workbenchStatus,
                        includeHidden: workbenchStatus === "all" || workbenchStatus === "hidden",
                      }),
                    )
                  : Promise.resolve(undefined),
              ]);

              const playbookMeta = resolvePlaybookInjection({
                isRadar: true,
                ...(explicitIncludePlaybook !== undefined ? { explicitFlag: explicitIncludePlaybook } : {}),
              });
              const overviewObj = (overview && typeof overview === "object" ? overview : {}) as Record<string, unknown>;
              const approvalsObj = (approvals && typeof approvals === "object" ? approvals : {}) as Record<string, unknown>;
              const pendingActions = Array.isArray(approvalsObj.workbenchActions) ? approvalsObj.workbenchActions : [];
              const runningItems = Array.isArray(overviewObj.runningItems) ? overviewObj.runningItems : [];

              const nextStep =
                pendingActions.length > 0
                  ? "Pending worker approvals/questions exist in approvals.workbenchActions; confirm with the user and call agent_interact({ action: 'resolve_approval', ... })."
                  : runningItems.length > 0
                    ? "Active workers are currently running; call agent_wait to await completion or dispatch parallel isolated tasks via agent_dispatch."
                    : `Ready to dispatch (availableAgents: ${JSON.stringify(boardSnap.availableAgents)}): call agent_dispatch({ title, prompt, repoPath, agentKind, branch }) for a single worker or pass workers=[...] for an implement + cross-model review formation.`;

              return {
                ok: true,
                botId: requestedBotId,
                availableAgents: boardSnap.availableAgents,
                ...playbookMeta,
                overview,
                approvals,
                ...(workspaces !== undefined ? { workspaces } : {}),
                ...(summaries !== undefined
                  ? {
                      bots: summaries.map((b) => ({
                        id: b.id,
                        name: b.name,
                        isDefault: b.isDefault,
                        enabled: b.enabled,
                        status: b.status,
                        specialty: b.specialty ?? null,
                        projectDirs: b.projectDirs ?? [],
                        runningCount: b.runningCount,
                        needsYouCount: b.needsYouCount,
                      })),
                    }
                  : {}),
                ...(projectGuide !== undefined ? { projectGuide } : {}),
                ...(launchOptions !== undefined ? { launchOptions } : {}),
                ...(standbyQuotas !== undefined ? { standbyQuotas } : {}),
                ...(workbench !== undefined ? { workbench } : {}),
                nextStep,
              };
            }

            case "agent_dispatch": {
              const dispatchSingleSpec = async (
                row: Record<string, unknown>,
                fallbackRepoPath?: string,
                extraDependsOn: readonly string[] = [],
                extraRelatedIds: readonly string[] = [],
                inferredUpstreamCwd?: string,
              ): Promise<Record<string, unknown>> => {
                const title = asOptionalString(row.title);
                const prompt = asOptionalString(row.prompt);
                if (!title || !prompt) {
                  throw new Error("agent_dispatch requires non-empty title and prompt");
                }
                const launchPermissions = parsePermissionList(row.launchPermissions);
                const selection: WorkerSelection = {
                  ...(asOptionalString(row.model) ? { model: asOptionalString(row.model)! } : {}),
                  ...(asOptionalString(row.thinking) ? { thinking: asOptionalString(row.thinking)! } : {}),
                };
                const attachments = asStringArray(row.attachments);
                const relation =
                  row.relation === "review" || row.relation === "followup" || row.relation === "compare"
                    ? row.relation
                    : undefined;
                const explicitReadOnly = asOptionalBoolean(row.readOnly);
                const effectiveReadOnly =
                  explicitReadOnly !== undefined ? explicitReadOnly : relation === "review" ? true : undefined;
                const explicitCwd = asOptionalString(row.cwd) ?? inferredUpstreamCwd;
                const explicitWorktree = asOptionalBoolean(row.worktree);
                const effectiveWorktree =
                  explicitWorktree !== undefined
                    ? explicitWorktree
                    : inferredUpstreamCwd
                      ? false
                      : undefined;
                const dependsOn = [...new Set([...(asStringArray(row.dependsOn) ?? []), ...extraDependsOn])];
                const relatedItemIds = [
                  ...new Set([...(asStringArray(row.relatedItemIds) ?? []), ...extraRelatedIds, ...dependsOn]),
                ];
                const repoPath = asOptionalString(row.repoPath) ?? fallbackRepoPath;

                const res = await cb.dispatchWorker({
                  ...selection,
                  title,
                  prompt,
                  ...(repoPath ? { repoPath } : {}),
                  ...(asOptionalString(row.agentKind) ? { agentKind: asOptionalString(row.agentKind) as AgentKind } : {}),
                  ...(launchPermissions !== undefined ? { launchPermissions } : {}),
                  ...(effectiveWorktree !== undefined ? { worktree: effectiveWorktree } : {}),
                  ...(asOptionalString(row.branch) ? { branch: asOptionalString(row.branch)! } : {}),
                  ...(explicitCwd ? { cwd: explicitCwd } : {}),
                  ...(effectiveReadOnly !== undefined ? { readOnly: effectiveReadOnly } : {}),
                  ...(attachments ? { attachments } : {}),
                  ...(relatedItemIds.length > 0 ? { relatedItemIds } : {}),
                  ...(dependsOn.length > 0 ? { dependsOn } : {}),
                  ...(relation ? { relation } : {}),
                });
                return (res && typeof res === "object" ? res : { ok: true, result: res }) as Record<string, unknown>;
              };

              const playbookMeta = resolvePlaybookInjection({ isRadar: false });

              if (Array.isArray(args.workers)) {
                const fallbackRepoPath = asOptionalString(args.repoPath);
                const orderedSpecs = orderBatchWorkerNodes(args.workers);
                const launchedByNode = new Map<string, { itemId: string; cwd?: string; repoPath?: string; status?: string }>();
                const results: Array<Record<string, unknown>> = [];
                const itemIds: string[] = [];

                for (const spec of orderedSpecs) {
                  const resolvedDeps = spec.dependsOnNodes
                    .map((n) => launchedByNode.get(n)?.itemId)
                    .filter((id): id is string => Boolean(id));
                  const resolvedRelated = spec.relatedNodes
                    .map((n) => launchedByNode.get(n)?.itemId)
                    .filter((id): id is string => Boolean(id));

                  const relation = spec.raw.relation;
                  const nodeRepoPath = asOptionalString(spec.raw.repoPath) ?? fallbackRepoPath;
                  let inferredCwd: string | undefined;
                  if (
                    !asOptionalString(spec.raw.cwd) &&
                    (relation === "review" || (relation === "followup" && spec.raw.worktree === false))
                  ) {
                    const upstreamNodeId = spec.dependsOnNodes[0] ?? spec.relatedNodes[0];
                    const upstream = upstreamNodeId ? launchedByNode.get(upstreamNodeId) : undefined;
                    if (upstream?.cwd && upstream.status !== "queued" && upstream.cwd !== nodeRepoPath) {
                      inferredCwd = upstream.cwd;
                    }
                  }

                  const res = await dispatchSingleSpec(
                    spec.raw,
                    fallbackRepoPath,
                    resolvedDeps,
                    resolvedRelated,
                    inferredCwd,
                  );
                  const entry = { nodeId: spec.nodeId, ...res };
                  results.push(entry);

                  if (res.ok === false || typeof res.itemId !== "string") {
                    return {
                      ok: false,
                      ...playbookMeta,
                      failedNodeId: spec.nodeId,
                      itemIds,
                      workers: results,
                      nextStep:
                        res.code === "QUOTA_EXHAUSTED"
                          ? "Present availableAlternatives and reset times to the user; never retry the exhausted engine blindly or switch accounts without explicit user confirmation."
                          : "Inspect workers[last].error (and any already-launched itemIds) before retrying or cleaning up.",
                    };
                  }

                  itemIds.push(res.itemId);
                  launchedByNode.set(spec.nodeId, {
                    itemId: res.itemId,
                    ...(typeof res.cwd === "string" ? { cwd: res.cwd } : {}),
                    ...(typeof res.status === "string" ? { status: res.status } : {}),
                    ...(nodeRepoPath ? { repoPath: nodeRepoPath } : {}),
                  });
                }

                return {
                  ok: true,
                  ...playbookMeta,
                  formationSize: results.length,
                  itemIds,
                  workers: results,
                  nextStep: `Call agent_wait({ itemIds: ${JSON.stringify(itemIds)}, waitMode: "all" }) to await the collaboration pipeline without sleep polling.`,
                };
              }

              const single = await dispatchSingleSpec(args);
              const singleItemId = typeof single.itemId === "string" ? single.itemId : undefined;
              const nextStep =
                single.ok === false
                  ? single.code === "QUOTA_EXHAUSTED"
                    ? "Present availableAlternatives and reset times to the user; only call agent_manage({ action: 'switch_account', ... }) if the user explicitly approves switching."
                    : single.retry === "retry_worker_configuration" && singleItemId
                      ? `Call agent_manage({ action: "retry_config", itemId: "${singleItemId}", model, thinking }) with a confirmed model from agent_radar.`
                      : "Inspect error details or call agent_radar({ repoPath, agentKind }) to verify repository and model configuration."
                  : singleItemId
                    ? `Call agent_wait({ itemIds: ["${singleItemId}"] }) next to await completion or approval requests without sleep polling.`
                    : "Call agent_wait next to monitor active workers.";

              return {
                ...playbookMeta,
                ...single,
                ...(singleItemId ? { itemIds: [singleItemId] } : {}),
                nextStep,
              };
            }

            case "agent_inspect": {
              const playbookMeta = resolvePlaybookInjection({ isRadar: false });
              const targetId = asOptionalString(args.targetId) ?? asOptionalString(args.sessionId);
              const rawMode = asOptionalString(args.mode);
              const mode: "session" | "diff" | "search" =
                rawMode === "session" || rawMode === "diff" || rawMode === "search"
                  ? rawMode
                  : targetId
                    ? "session"
                    : "search";

              if (mode === "search") {
                const query: BotHistorySearchQuery = {
                  ...(asOptionalString(args.query) ? { query: asOptionalString(args.query)! } : {}),
                  ...(asOptionalString(args.repoPath) ? { repoPath: asOptionalString(args.repoPath)! } : {}),
                  ...(asOptionalString(args.agentKind) ? { agentKind: asOptionalString(args.agentKind) as AgentKind } : {}),
                  ...(asOptionalBoolean(args.archived) !== undefined
                    ? { archived: asOptionalBoolean(args.archived)! }
                    : {}),
                  ...(asOptionalNumber(args.offset) !== undefined
                    ? { offset: Math.max(0, Math.floor(asOptionalNumber(args.offset)!)) }
                    : {}),
                  ...(asOptionalNumber(args.limit) !== undefined
                    ? { limit: Math.floor(asOptionalNumber(args.limit)!) }
                    : {}),
                };
                const searchRes = await cb.searchHistory(query);
                return {
                  ...playbookMeta,
                  mode: "search",
                  ...(searchRes && typeof searchRes === "object" ? (searchRes as Record<string, unknown>) : { results: searchRes }),
                };
              }

              if (!targetId) {
                throw new Error(`agent_inspect mode='${mode}' requires targetId (itemId, runtimeId, or sessionId)`);
              }

              const wb = cb.listWorkbench
                ? ((await cb.listWorkbench({ includeHidden: true, status: "all" })) as {
                    items?: Array<Record<string, unknown>>;
                  })
                : undefined;
              const matchedItem = wb?.items?.find(
                (item) => item.id === targetId || item.runtimeId === targetId || item.sessionId === targetId,
              );

              const sessionPayload =
                mode === "diff"
                  ? undefined
                  : await cb.readSession({
                      sessionId: targetId,
                      ...(asOptionalString(args.agentKind)
                        ? { agentKind: asOptionalString(args.agentKind) as AgentKind }
                        : {}),
                      ...(asOptionalNumber(args.maxMessages) !== undefined
                        ? { maxMessages: Math.floor(asOptionalNumber(args.maxMessages)!) }
                        : {}),
                      ...(asOptionalNumber(args.maxBytes) !== undefined
                        ? { maxBytes: Math.floor(asOptionalNumber(args.maxBytes)!) }
                        : {}),
                    });

              const explicitIncludeDiff = asOptionalBoolean(args.includeDiff);
              const shouldIncludeDiff =
                mode === "diff" ||
                explicitIncludeDiff === true ||
                (explicitIncludeDiff !== false && Boolean(matchedItem && typeof matchedItem.cwd === "string"));

              const maxDiffBytes = asOptionalNumber(args.maxDiffBytes) ?? 16_384;
              const matchedRepoPath = typeof matchedItem?.repoPath === "string" ? matchedItem.repoPath : undefined;
              const gitDiff =
                shouldIncludeDiff && matchedItem && typeof matchedItem.cwd === "string"
                  ? await readWorktreeGitDiffSnapshot(matchedItem.cwd, maxDiffBytes, matchedRepoPath)
                  : null;

              const itemStatus = typeof matchedItem?.status === "string" ? matchedItem.status : undefined;
              const itemId = typeof matchedItem?.id === "string" ? matchedItem.id : undefined;

              return {
                ...playbookMeta,
                mode,
                targetId,
                ...(matchedItem ? { workerItem: matchedItem } : {}),
                ...(sessionPayload && typeof sessionPayload === "object"
                  ? (sessionPayload as Record<string, unknown>)
                  : {}),
                ...(gitDiff ? { gitDiff } : {}),
                ...(itemId && (itemStatus === "completed" || itemStatus === "failed")
                  ? {
                      nextStep: `If rework is needed, call agent_interact({ action: "send", itemId: "${itemId}", message: "..." }); once changes are merged or no longer needed, call agent_manage({ action: "cleanup_worktree", itemId: "${itemId}" }).`,
                    }
                  : {}),
              };
            }

            case "agent_interact": {
              const playbookMeta = resolvePlaybookInjection({ isRadar: false });
              const itemId = asOptionalString(args.itemId);
              if (!itemId) throw new Error("agent_interact requires non-empty itemId");

              const rawAction = asOptionalString(args.action);
              const action: "send" | "resolve_approval" =
                rawAction === "send" || rawAction === "resolve_approval"
                  ? rawAction
                  : asOptionalString(args.actionRequestId) || asOptionalString(args.decision)
                    ? "resolve_approval"
                    : "send";

              if (action === "resolve_approval") {
                const actionRequestId = asOptionalString(args.actionRequestId);
                const decision = args.decision;
                if (
                  !actionRequestId ||
                  (decision !== "approve_once" && decision !== "reject" && decision !== "select")
                ) {
                  throw new Error(
                    "agent_interact action='resolve_approval' requires actionRequestId and decision ('approve_once' | 'reject' | 'select')",
                  );
                }
                const res = await cb.resolveApproval({
                  itemId,
                  actionRequestId,
                  decision,
                  ...(asOptionalString(args.optionId) ? { optionId: asOptionalString(args.optionId)! } : {}),
                  ...(asOptionalString(args.note) ? { note: asOptionalString(args.note)! } : {}),
                });
                return {
                  ...playbookMeta,
                  ...(res && typeof res === "object" ? (res as Record<string, unknown>) : { result: res }),
                  nextStep: `Call agent_wait({ itemIds: ["${itemId}"] }) to continue waiting on the worker.`,
                };
              }

              const message = asOptionalString(args.message);
              if (!message) {
                throw new Error("agent_interact action='send' requires non-empty message");
              }
              const attachments = asStringArray(args.attachments);
              const res = await cb.sendToWorker({
                itemId,
                message,
                ...(attachments ? { attachments } : {}),
              });
              return {
                ...playbookMeta,
                ...(res && typeof res === "object" ? (res as Record<string, unknown>) : { result: res }),
                nextStep: `Call agent_wait({ itemIds: ["${itemId}"] }) to await the worker's follow-up turn.`,
              };
            }

            case "agent_manage": {
              const playbookMeta = resolvePlaybookInjection({ isRadar: false });
              const withPlaybook = (res: unknown) => ({
                ...playbookMeta,
                ...(res && typeof res === "object" ? (res as Record<string, unknown>) : { result: res }),
              });
              const action = asOptionalString(args.action);
              switch (action) {
                case "stop": {
                  const itemId = asOptionalString(args.itemId);
                  if (!itemId) throw new Error("agent_manage action='stop' requires itemId");
                  return withPlaybook(await cb.stopWorker({ itemId }));
                }

                case "cleanup_worktree": {
                  if (!cb.cleanupWorktree) throw new Error("cleanup_worktree is unavailable");
                  return withPlaybook(
                    await cb.cleanupWorktree({
                      ...(asOptionalString(args.itemId) ? { itemId: asOptionalString(args.itemId)! } : {}),
                      ...(asOptionalString(args.cwd) ? { cwd: asOptionalString(args.cwd)! } : {}),
                      ...(asOptionalBoolean(args.force) !== undefined ? { force: asOptionalBoolean(args.force)! } : {}),
                      ...(asOptionalBoolean(args.hideFromWorkbench) !== undefined
                        ? { hideFromWorkbench: asOptionalBoolean(args.hideFromWorkbench)! }
                        : {}),
                    }),
                  );
                }

                case "settings": {
                  if (!cb.workerSettings) throw new Error("worker_settings is unavailable");
                  const itemId = asOptionalString(args.itemId);
                  if (!itemId) throw new Error("agent_manage action='settings' requires itemId");
                  const rawPerm =
                    args.permission && typeof args.permission === "object" && !Array.isArray(args.permission)
                      ? (args.permission as Record<string, unknown>)
                      : undefined;
                  const permission: PermissionChoice | undefined =
                    rawPerm && asOptionalString(rawPerm.settingId) && asOptionalString(rawPerm.value)
                      ? { settingId: asOptionalString(rawPerm.settingId)!, value: asOptionalString(rawPerm.value)! }
                      : undefined;
                  const req: WorkerSettings = {
                    itemId,
                    ...(asOptionalString(args.model) ? { model: asOptionalString(args.model)! } : {}),
                    ...(asOptionalString(args.thinking) ? { thinking: asOptionalString(args.thinking)! } : {}),
                    ...(permission ? { permission } : {}),
                    ...(args.timing === "immediate" || args.timing === "normal" ? { timing: args.timing } : {}),
                  };
                  return withPlaybook(await cb.workerSettings(req));
                }

                case "retry_config": {
                  if (!cb.retryWorkerConfiguration) throw new Error("retry_worker_configuration is unavailable");
                  const itemId = asOptionalString(args.itemId);
                  if (!itemId) throw new Error("agent_manage action='retry_config' requires itemId");
                  const res = await cb.retryWorkerConfiguration({
                    itemId,
                    ...(asOptionalString(args.agentKind) ? { agentKind: asOptionalString(args.agentKind) as AgentKind } : {}),
                    ...(asOptionalString(args.model) ? { model: asOptionalString(args.model)! } : {}),
                    ...(asOptionalString(args.thinking) ? { thinking: asOptionalString(args.thinking)! } : {}),
                  });
                  return {
                    ...playbookMeta,
                    ...(res && typeof res === "object" ? (res as Record<string, unknown>) : { result: res }),
                    nextStep: `Call agent_wait({ itemIds: ["${itemId}"] }) to await the retried worker turn.`,
                  };
                }

                case "watch_session": {
                  const runtimeId = asOptionalString(args.runtimeId);
                  if (!runtimeId) throw new Error("agent_manage action='watch_session' requires runtimeId");
                  return withPlaybook(await cb.watchSession({ runtimeId }));
                }

                case "unwatch_session": {
                  const runtimeId = asOptionalString(args.runtimeId);
                  if (!runtimeId) throw new Error("agent_manage action='unwatch_session' requires runtimeId");
                  return withPlaybook(await cb.unwatchSession({ runtimeId }));
                }

                case "resume_session": {
                  const sessionId = asOptionalString(args.sessionId);
                  const agentKind = asOptionalString(args.agentKind) as AgentKind | undefined;
                  if (!sessionId || !agentKind) {
                    throw new Error("agent_manage action='resume_session' requires sessionId and agentKind");
                  }
                  return withPlaybook(
                    await cb.resumeSession({
                      sessionId,
                      agentKind,
                      ...(asOptionalBoolean(args.watch) !== undefined ? { watch: asOptionalBoolean(args.watch)! } : {}),
                    }),
                  );
                }

                case "archive_sessions":
                case "unarchive_sessions": {
                  if (!Array.isArray(args.sessions) || args.sessions.length === 0) {
                    throw new Error(`agent_manage action='${action}' requires non-empty sessions array`);
                  }
                  const sessions: BotSessionTarget[] = args.sessions.map((raw) => {
                    const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                    return {
                      agentKind: String(row.agentKind ?? "") as AgentKind,
                      sessionId: String(row.sessionId ?? ""),
                    };
                  });
                  return withPlaybook(
                    await cb.setSessionsArchived({
                      archived: action === "archive_sessions",
                      sessions,
                    }),
                  );
                }

                case "organize_workbench": {
                  if (!cb.manageWorkbench) throw new Error("manage_workbench is unavailable");
                  const wbAction = args.workbenchAction;
                  if (
                    wbAction !== "clear_finished" &&
                    wbAction !== "hide" &&
                    wbAction !== "restore" &&
                    wbAction !== "restore_all"
                  ) {
                    throw new Error(
                      "agent_manage action='organize_workbench' requires workbenchAction ('clear_finished' | 'hide' | 'restore' | 'restore_all')",
                    );
                  }
                  const itemIds = asStringArray(args.itemIds);
                  return withPlaybook(
                    await cb.manageWorkbench({
                      action: wbAction,
                      ...(itemIds ? { itemIds } : {}),
                      ...(asOptionalBoolean(args.includeSettled) !== undefined
                        ? { includeSettled: asOptionalBoolean(args.includeSettled)! }
                        : {}),
                    }),
                  );
                }

                case "switch_account": {
                  if (!cb.switchSubscriptionAccount) throw new Error("switch_subscription_account is unavailable");
                  const agentKind = asOptionalString(args.agentKind) as SubscriptionQuotaAgentKind | undefined;
                  const accountId = asOptionalString(args.accountId);
                  if (!agentKind || !accountId) {
                    throw new Error("agent_manage action='switch_account' requires agentKind and accountId");
                  }
                  return withPlaybook(
                    await cb.switchSubscriptionAccount({
                      agentKind,
                      accountId,
                      ...(asOptionalString(args.defaultModel)
                        ? { defaultModel: asOptionalString(args.defaultModel)! }
                        : {}),
                    }),
                  );
                }

                default:
                  throw new Error(`Unsupported agent_manage action: ${String(args.action ?? "")}`);
              }
            }

            default:
              throw new Error(`Unknown agent orchestration tool: ${name}`);
          }
        });

        return toJsonMcpResult(payload);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  };
}
