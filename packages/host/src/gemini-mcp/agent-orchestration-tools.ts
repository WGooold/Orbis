import { ORBIS_DEFAULT_BOT_ID, type AgentKind } from "@orbis/protocol";
import type { BotFleetManager } from "../bot-fleet.js";
import type { SubscriptionQuotaAgentKind } from "../bot-quota-awareness.js";
import type { PermissionChoice, WorkerSettings } from "../bot-worker-controls.js";
import type { WorkerSelection } from "../bot-worker-selection.js";
import type { BotHistorySearchQuery, BotSessionTarget } from "../bot-history.js";
import type { McpToolResult } from "./mcp-tools.js";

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
  description: "Optional target Orbis Bot workbench ID (defaults to 'default'; inspect available bots via list_bots)",
} as const;

const WORKER_SELECTION_PROPS = {
  model: {
    type: "string",
    description:
      "Optional native model ID from worker_launch_options (choose explicitly by task tier L1-L4 when catalog models are listed; never guess unlisted IDs)",
  },
  thinking: {
    type: "string",
    description:
      "Optional thinking effort level supported by the model (e.g. 'low', 'medium', 'high', or 'highest' which maps to max/xhigh)",
  },
} as const;

export const GEMINI_MCP_AGENT_ORCHESTRATION_INSTRUCTIONS = [
  "Local Coding Agent Orchestration is ENABLED on this computer (Orbis Foreman mode):",
  "- When inspecting repositories, project conventions, running sessions, or subscription quotas -> call list_workspaces, read_project_guide, look_around, query_subscription_quota, search_history, or read_session.",
  "- When delegating multi-file edits, isolated experiments, cross-model code reviews (readOnly=true, relation='review'), or parallel bake-offs (readOnly=true, relation='compare') to local coding agents (claude, codex, pi, dsh, opencode, agy, hermes) -> query worker_launch_options first if model/permission options are unknown, then call dispatch_worker (defaults to an isolated Git worktree; progress syncs live to the user's Orbis Desktop & Mobile Workbench).",
  "- When waiting for one or more dispatched workers to finish or request approval/answers -> ALWAYS call wait_workers (event-driven, instant wakeup on completion or needs_you) instead of polling with run_command sleep.",
  "- When steering, answering, or verifying a worker -> inspect real git diff / test results and transcript via read_session, follow up via send_to_worker or resolve_approval, and clean up finished isolated worktrees via cleanup_worktree.",
  "- When dispatch_worker returns code='QUOTA_EXHAUSTED' -> do not blindly retry the exhausted engine or silently switch accounts; present availableAlternatives and reset times to the user and call switch_subscription_account only after explicit user confirmation.",
].join("\n");

export const AGENT_ORCHESTRATION_MCP_TOOL_DEFINITIONS: readonly McpToolDefinitionEntry[] = [
  {
    name: "list_workspaces",
    description:
      "List Git repositories and project workspaces recently active across local coding agents on this computer, including current branch and dirty status.",
    annotations: {
      title: "List Local Agent Workspaces",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        refreshGit: { type: "boolean", description: "Refresh live Git branch and dirty file counts" },
        limit: { type: "number", description: "Maximum number of workspaces to return (1-32, default 16)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "read_project_guide",
    description:
      "Read root-level project development guides (AGENTS.md, CLAUDE.md, AGENTS.override.md, CLAUDE.local.md, deduplicated across symlinks) for a target repository before planning, reviewing, or dispatching workers.",
    annotations: {
      title: "Read Repository AGENTS/CLAUDE Guide",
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
          description: "Absolute path to the target project repository (or bound directory basename)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "look_around",
    description:
      "Inspect the live local Agent workbench in one call: running/needs_you/failed dispatched workers, confirmed model/thinking bindings, untracked live external coding agent sessions, pending approvals, discovered repositories, and official subscription quota snapshots.",
    annotations: {
      title: "Inspect Live Agent Workbench & Quotas",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "search_history",
    description:
      "Search historical and active coding sessions across all local coding agents (claude, codex, pi, dsh, opencode, agy, hermes, etc.) by keyword, repository path, agentKind, and archived state.",
    annotations: {
      title: "Search Cross-Agent Session History",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search keyword matching title, first prompt, cwd, or ID" },
        repoPath: { type: "string", description: "Optional repository/directory path filter" },
        agentKind: { type: "string", enum: AGENT_KIND_ENUM, description: "Optional coding agent kind filter" },
        archived: {
          type: "boolean",
          description: "true = archived only, false = unarchived only, omit = all sessions",
        },
        offset: { type: "number", description: "Pagination offset (default 0)" },
        limit: { type: "number", description: "Max results (1-50)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "read_session",
    description:
      "Read recent authentic user and assistant transcript messages from a dispatched worker (itemId), active runtime (runtimeId), or saved historical coding session (sessionId).",
    annotations: {
      title: "Read Agent Session Transcript",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        sessionId: {
          type: "string",
          description: "Workbench itemId, live runtimeId, or historical sessionId",
        },
        agentKind: {
          type: "string",
          enum: AGENT_KIND_ENUM,
          description: "Optional coding agent kind when reading by raw sessionId",
        },
        maxMessages: { type: "number", description: "Maximum tail messages to return (1-50)" },
        maxBytes: { type: "number", description: "Maximum transcript byte budget (1024-65536)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["sessionId"],
    },
  },
  {
    name: "set_sessions_archived",
    description:
      "Archive (archived=true) or unarchive/restore without launching (archived=false) up to 20 ordinary local coding agent sessions after verifying via search_history / read_session.",
    annotations: {
      title: "Archive or Restore Agent Sessions",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        archived: { type: "boolean", description: "true to archive, false to restore from archive" },
        sessions: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          description: "Target sessions identified by exact agentKind and sessionId",
          items: {
            type: "object",
            properties: {
              agentKind: { type: "string", enum: AGENT_KIND_ENUM },
              sessionId: { type: "string" },
            },
            required: ["agentKind", "sessionId"],
          },
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["archived", "sessions"],
    },
  },
  {
    name: "query_subscription_quota",
    description:
      "Query remaining 5-hour and weekly official subscription quotas, per-model pool percentages, reset timestamps, and standby accounts across local coding agents (codex, claude, agy, pi, opencode, hermes, openclaw).",
    annotations: {
      title: "Query Agent Subscription Quotas",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agentKind: {
          type: "string",
          enum: SUBSCRIPTION_QUOTA_AGENT_ENUM,
          description: "Optional specific agent kind; omit to query all supported subscription agents",
        },
        includeStandby: {
          type: "boolean",
          description: "When true, also probes real-time remaining quota across all logged-in standby accounts",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "switch_subscription_account",
    description:
      "Switch the active official subscription account or cross-upstream subscription slot for a local coding agent (codex, claude, agy, pi, opencode, hermes, openclaw) and refresh quota cache. Never switch accounts silently without explicit user confirmation; refuses safely if workers for that agent are currently running.",
    annotations: {
      title: "Switch Agent Subscription Account",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agentKind: {
          type: "string",
          enum: SUBSCRIPTION_QUOTA_AGENT_ENUM,
          description: "Target coding agent kind",
        },
        accountId: {
          type: "string",
          description: "Target standby accountId from query_subscription_quota / QUOTA_EXHAUSTED standbyAccounts",
        },
        defaultModel: {
          type: "string",
          description: "Optional default model ID when switching cross-upstream subscription slots on pi/opencode/hermes/openclaw",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["agentKind", "accountId"],
    },
  },
  {
    name: "list_workbench",
    description:
      "List active, finished, hidden, and settled worker cards on the Orbis Workbench (synced with Orbis Desktop and Mobile App).",
    annotations: {
      title: "List Orbis Workbench Tasks",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        includeHidden: { type: "boolean", description: "Include hidden items removed from the live board (default true)" },
        status: {
          type: "string",
          enum: ["all", "active", "finished", "hidden"],
          description: "Filter workbench items by lifecycle state (default 'all')",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "manage_workbench",
    description:
      "Organize visible task cards on the user's Orbis Workbench: clear_finished hides all finished cards, hide hides specific itemIds, and restore / restore_all brings hidden cards back. Adjusts display only without deleting code, branches, worktrees, or session history.",
    annotations: {
      title: "Organize Workbench Display Cards",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["clear_finished", "hide", "restore", "restore_all"],
          description: "Workbench visibility operation",
        },
        itemIds: {
          type: "array",
          items: { type: "string" },
          description: "Target itemIds when action is 'hide' or 'restore'",
        },
        includeSettled: {
          type: "boolean",
          description: "Also hide/restore settled receipt cards (default false)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "watch_session",
    description:
      "Adopt a live external coding agent session running on this computer (by runtimeId from look_around.untrackedSessions) onto the Orbis Workbench for live mobile/desktop tracking and approval handling.",
    annotations: {
      title: "Watch External Agent Session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        runtimeId: { type: "string", description: "Live runtimeId of the external coding session" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["runtimeId"],
    },
  },
  {
    name: "unwatch_session",
    description:
      "Remove a watched external coding session from the Orbis Workbench without stopping the underlying local agent process.",
    annotations: {
      title: "Unwatch External Agent Session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        runtimeId: { type: "string", description: "Live runtimeId to stop watching" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["runtimeId"],
    },
  },
  {
    name: "resume_session",
    description:
      "Resume a historical local coding agent session by sessionId and agentKind, optionally adding it directly to Orbis Workbench tracking.",
    annotations: {
      title: "Resume Historical Agent Session",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "Historical sessionId to resume" },
        agentKind: { type: "string", enum: AGENT_KIND_ENUM, description: "Coding agent kind owning sessionId" },
        watch: { type: "boolean", description: "Track the resumed session on the Workbench (default true)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["sessionId", "agentKind"],
    },
  },
  {
    name: "worker_launch_options",
    description:
      "Query available native models, thinking levels (filtered by dispatch pool), launch permission settings, and real-time subscription quota for a target coding agent and repository without launching a session.",
    annotations: {
      title: "Query Worker Models & Launch Options",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        agentKind: { type: "string", enum: AGENT_KIND_ENUM, description: "Target coding agent kind" },
        repoPath: { type: "string", description: "Target repository path (required when workbench has no default bound repo)" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["agentKind"],
    },
  },
  {
    name: "worker_settings",
    description:
      "Inspect (when only itemId is provided) or update model, thinking level, or native permission settings on a live dispatched or watched worker session.",
    annotations: {
      title: "Inspect or Update Live Worker Settings",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Target workbench itemId" },
        ...WORKER_SELECTION_PROPS,
        permission: {
          type: "object",
          description: "Optional native permission setting { settingId, value }",
          properties: {
            settingId: { type: "string" },
            value: { type: "string" },
          },
          required: ["settingId", "value"],
        },
        timing: {
          type: "string",
          enum: ["normal", "immediate"],
          description: "'normal' applies on next turn; 'immediate' interrupts current turn if required",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId"],
    },
  },
  {
    name: "dispatch_worker",
    description:
      "Launch a local coding agent worker (claude, codex, pi, dsh, opencode, agy, hermes, etc.) in an isolated Git worktree (or specified cwd / readOnly sandbox) and sync its live progress to the user's Orbis Desktop & Mobile Workbench. Returns itemId immediately; call wait_workers next to await completion or approval requests without sleep polling. Supports cross-family independent code review (cwd=<worker worktree>, readOnly=true, relation='review'), parallel bake-off comparison (readOnly=true, relation='compare'), and zero-token dependency chaining (dependsOn=[upstreamItemId], relation='followup'). Write concise 3-part worker prompts: (1) concrete goal, (2) allowed/forbidden file scope, and (3) exact verification commands/criteria. Model routing defaults when user has not specified an engine: frontend/UIUX prefers claude (Sonnet/Opus) or Gemini Pro; backend/concurrency/protocol/readOnly sandbox review prefers codex flagship or claude Opus; scale thinking effort by difficulty (L1 low -> L2 medium -> L3 high -> L4 highest). On code='QUOTA_EXHAUSTED', report availableAlternatives to the user instead of retrying the exhausted engine.",
    annotations: {
      title: "Dispatch Local Coding Agent Worker",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short human-readable task title shown on the Orbis Workbench" },
        prompt: {
          type: "string",
          description: "Focused worker task prompt (goal + allowed/forbidden file scope + verification command/criteria)",
        },
        repoPath: {
          type: "string",
          description: "Absolute path to the target Git repository or project directory",
        },
        agentKind: {
          type: "string",
          enum: AGENT_KIND_ENUM,
          description: "Target coding agent (e.g. 'claude', 'codex', 'pi', 'dsh', 'opencode', 'agy', 'hermes')",
        },
        ...WORKER_SELECTION_PROPS,
        launchPermissions: {
          type: "array",
          description:
            "Optional native launch permissions from worker_launch_options (omit or pass [] for readOnly=true tasks; codex readOnly automatically enables sandbox='readOnly')",
          items: {
            type: "object",
            properties: {
              settingId: { type: "string" },
              value: { type: "string" },
            },
            required: ["settingId", "value"],
          },
        },
        worktree: {
          type: "boolean",
          description: "Create an isolated Git worktree (defaults to true for non-readOnly tasks in a Git repo when cwd is omitted)",
        },
        branch: {
          type: "string",
          description: "Semantic Git branch name for the isolated worktree (e.g. 'feat/auth-token-refresh')",
        },
        cwd: {
          type: "string",
          description:
            "Explicit working directory ONLY when reusing an existing directory/worktree without creating a new worktree (e.g. passing an implementation worker's worktree to a readOnly=true reviewer)",
        },
        readOnly: {
          type: "boolean",
          description: "Run as a read-only investigation, architecture compare, or code review worker",
        },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Optional absolute file paths to attach as references for the worker",
        },
        relatedItemIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional upstream or peer itemIds (injects git diff --stat handoff summary and groups topology on Workbench)",
        },
        dependsOn: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional upstream itemIds that must complete first; queues this worker and auto-launches it with fresh diff handoff as soon as all dependencies succeed",
        },
        relation: {
          type: "string",
          enum: ["review", "followup", "compare"],
          description: "Collaboration topology with relatedItemIds: 'review', 'followup', or 'compare'",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["title", "prompt"],
    },
  },
  {
    name: "wait_workers",
    description:
      "Wait event-driven (zero polling) for one or more dispatched/watched coding agent workers to finish their turn ('completed' / 'failed') or enter 'needs_you' (pending approval or worker question). Resolves immediately on state transition and returns each worker's status, output summary, git diff stats, and pendingAction. If timedOut=true while workers are still running, call wait_workers again to continue waiting.",
    annotations: {
      title: "Wait for Agent Workers",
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
          description: "Max inline wait duration in milliseconds (default 25000, range 100-45000)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "retry_worker_configuration",
    description:
      "Recover a worker whose initial model/thinking configuration was blocked before its first prompt was sent, retrying in place or recreating a clean session in the same worktree without duplicate execution.",
    annotations: {
      title: "Retry Blocked Worker Configuration",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Target blocked worker itemId" },
        agentKind: { type: "string", enum: AGENT_KIND_ENUM, description: "Optional replacement agentKind" },
        ...WORKER_SELECTION_PROPS,
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId"],
    },
  },
  {
    name: "send_to_worker",
    description:
      "Send follow-up instructions, answers, or targeted rework feedback (with concrete test errors or git diff observations) to an existing worker itemId. Automatically resumes or rebuilds session continuity in the same worktree if the worker went idle/offline.",
    annotations: {
      title: "Send Follow-Up Instruction to Worker",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Target worker itemId" },
        message: { type: "string", description: "Follow-up instruction, answer, or rework guidance" },
        attachments: {
          type: "array",
          items: { type: "string" },
          description: "Optional absolute file paths to attach",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId", "message"],
    },
  },
  {
    name: "stop_worker",
    description:
      "Immediately interrupt and stop a running coding agent worker session while preserving its Git worktree and session transcript.",
    annotations: {
      title: "Stop Running Agent Worker",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Target worker itemId to stop" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId"],
    },
  },
  {
    name: "cleanup_worktree",
    description:
      "Remove a finished worker's isolated Git worktree (by itemId or worktree cwd) without touching the main repository or any active worker. Optionally hides the card from the Workbench.",
    annotations: {
      title: "Clean Up Finished Worker Worktree",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Finished worker itemId" },
        cwd: { type: "string", description: "Or explicit isolated worktree absolute path" },
        force: { type: "boolean", description: "Force remove even if uncommitted changes remain (default false)" },
        hideFromWorkbench: {
          type: "boolean",
          description: "Also hide the finished task card from the Orbis Workbench (default false)",
        },
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "list_approvals",
    description:
      "List all pending permission approval requests and interactive worker questions across the Workbench.",
    annotations: {
      title: "List Pending Worker Approvals & Questions",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        botId: OPTIONAL_BOT_ID_PROP,
      },
    },
  },
  {
    name: "resolve_approval",
    description:
      "Reply to an interactive worker question, or (when approval delegation is enabled on the target Bot workbench) approve, reject, or select an option for a pending worker permission request.",
    annotations: {
      title: "Resolve Worker Question or Approval",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string", description: "Target worker itemId" },
        actionRequestId: { type: "string", description: "Pending action requestId from list_approvals / wait_workers" },
        decision: {
          type: "string",
          enum: ["approve_once", "reject", "select"],
          description: "Decision action",
        },
        optionId: { type: "string", description: "Selected native optionId when decision='select'" },
        note: { type: "string", description: "Optional freeform answer or note for the worker" },
        botId: OPTIONAL_BOT_ID_PROP,
      },
      required: ["itemId", "actionRequestId", "decision"],
    },
  },
  {
    name: "list_bots",
    description:
      "List all configured Orbis Bots on this computer, including their botId, name, project directory scope, specialty, enabled state, and active worker counts.",
    annotations: {
      title: "List Local Orbis Bots",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "ask_bot",
    description:
      "Consult or delegate a sub-task to an enabled specialist Orbis Bot on this computer by botId or name and return its response.",
    annotations: {
      title: "Ask or Delegate to Local Specialist Bot",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      properties: {
        targetBot: { type: "string", description: "Target Bot ID or display name from list_bots" },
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
  const out = value
    .filter((item): item is string => typeof item === "string")
    .map((s) => s.trim())
    .filter(Boolean);
  return out;
}

/**
 * Bridges a live `BotFleetManager` into Gemini MCP's optional Agent Orchestration tool surface.
 */
export function createBotFleetGeminiMcpOrchestrator(fleet: BotFleetManager): GeminiMcpAgentOrchestrator {
  return {
    setEnabled(enabled: boolean): void {
      fleet.setExternalOrchestrationEnabled(enabled);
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

        if (name === "list_bots") {
          const summaries = await fleet.listSummaries();
          return toJsonMcpResult({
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
          });
        }

        if (name === "ask_bot") {
          const targetBot = asOptionalString(args.targetBot);
          const prompt = asOptionalString(args.prompt);
          if (!targetBot || !prompt) {
            throw new Error("ask_bot requires non-empty targetBot and prompt");
          }
          const result = await fleet.askPeerBot("gemini-mcp", targetBot, prompt);
          return toJsonMcpResult(result);
        }

        const requestedBotId = asOptionalString(args.botId) ?? ORBIS_DEFAULT_BOT_ID;
        const manager = await fleet.getManager(requestedBotId);

        if (name === "wait_workers") {
          const itemIds = asStringArray(args.itemIds);
          const waitMode = args.waitMode === "all" ? "all" : "any";
          const timeoutMs = asOptionalNumber(args.timeoutMs);
          const result = await manager.waitWorkers(
            {
              ...(itemIds ? { itemIds } : {}),
              waitMode,
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            },
            signal,
          );
          return toJsonMcpResult(result);
        }

        const payload = await manager.runAsExternalOrchestrator(async (cb) => {
          switch (name) {
            case "list_workspaces":
              return cb.listWorkspaces({
                ...(asOptionalBoolean(args.refreshGit) !== undefined
                  ? { refreshGit: asOptionalBoolean(args.refreshGit)! }
                  : {}),
                ...(asOptionalNumber(args.limit) !== undefined
                  ? { limit: Math.floor(asOptionalNumber(args.limit)!) }
                  : {}),
              });

            case "read_project_guide":
              if (!cb.readProjectGuide) throw new Error("read_project_guide is unavailable");
              return cb.readProjectGuide({
                ...(asOptionalString(args.repoPath) ? { repoPath: asOptionalString(args.repoPath)! } : {}),
              });

            case "look_around":
              return cb.lookAround();

            case "search_history": {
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
              return cb.searchHistory(query);
            }

            case "read_session": {
              const sessionId = asOptionalString(args.sessionId);
              if (!sessionId) throw new Error("sessionId is required");
              return cb.readSession({
                sessionId,
                ...(asOptionalString(args.agentKind) ? { agentKind: asOptionalString(args.agentKind) as AgentKind } : {}),
                ...(asOptionalNumber(args.maxMessages) !== undefined
                  ? { maxMessages: Math.floor(asOptionalNumber(args.maxMessages)!) }
                  : {}),
                ...(asOptionalNumber(args.maxBytes) !== undefined
                  ? { maxBytes: Math.floor(asOptionalNumber(args.maxBytes)!) }
                  : {}),
              });
            }

            case "set_sessions_archived": {
              if (typeof args.archived !== "boolean" || !Array.isArray(args.sessions)) {
                throw new Error("set_sessions_archived requires boolean archived and array sessions");
              }
              const sessions: BotSessionTarget[] = args.sessions.map((raw) => {
                const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
                return {
                  agentKind: String(row.agentKind ?? "") as AgentKind,
                  sessionId: String(row.sessionId ?? ""),
                };
              });
              return cb.setSessionsArchived({ archived: args.archived, sessions });
            }

            case "query_subscription_quota":
              if (!cb.querySubscriptionQuota) throw new Error("query_subscription_quota is unavailable");
              return cb.querySubscriptionQuota({
                ...(asOptionalString(args.agentKind)
                  ? { agentKind: asOptionalString(args.agentKind) as SubscriptionQuotaAgentKind }
                  : {}),
                ...(asOptionalBoolean(args.includeStandby) !== undefined
                  ? { includeStandby: asOptionalBoolean(args.includeStandby)! }
                  : {}),
              });

            case "switch_subscription_account": {
              if (!cb.switchSubscriptionAccount) throw new Error("switch_subscription_account is unavailable");
              const agentKind = asOptionalString(args.agentKind) as SubscriptionQuotaAgentKind | undefined;
              const accountId = asOptionalString(args.accountId);
              if (!agentKind || !accountId) {
                throw new Error("switch_subscription_account requires agentKind and accountId");
              }
              return cb.switchSubscriptionAccount({
                agentKind,
                accountId,
                ...(asOptionalString(args.defaultModel)
                  ? { defaultModel: asOptionalString(args.defaultModel)! }
                  : {}),
              });
            }

            case "list_workbench":
              if (!cb.listWorkbench) throw new Error("list_workbench is unavailable");
              return cb.listWorkbench({
                ...(asOptionalBoolean(args.includeHidden) !== undefined
                  ? { includeHidden: asOptionalBoolean(args.includeHidden)! }
                  : {}),
                ...(args.status === "all" ||
                args.status === "active" ||
                args.status === "finished" ||
                args.status === "hidden"
                  ? { status: args.status }
                  : {}),
              });

            case "manage_workbench": {
              if (!cb.manageWorkbench) throw new Error("manage_workbench is unavailable");
              const action = args.action;
              if (
                action !== "clear_finished" &&
                action !== "hide" &&
                action !== "restore" &&
                action !== "restore_all"
              ) {
                throw new Error("manage_workbench requires valid action");
              }
              const itemIds = asStringArray(args.itemIds);
              return cb.manageWorkbench({
                action,
                ...(itemIds ? { itemIds } : {}),
                ...(asOptionalBoolean(args.includeSettled) !== undefined
                  ? { includeSettled: asOptionalBoolean(args.includeSettled)! }
                  : {}),
              });
            }

            case "watch_session": {
              const runtimeId = asOptionalString(args.runtimeId);
              if (!runtimeId) throw new Error("runtimeId is required");
              return cb.watchSession({ runtimeId });
            }

            case "unwatch_session": {
              const runtimeId = asOptionalString(args.runtimeId);
              if (!runtimeId) throw new Error("runtimeId is required");
              return cb.unwatchSession({ runtimeId });
            }

            case "resume_session": {
              const sessionId = asOptionalString(args.sessionId);
              const agentKind = asOptionalString(args.agentKind) as AgentKind | undefined;
              if (!sessionId || !agentKind) throw new Error("resume_session requires sessionId and agentKind");
              return cb.resumeSession({
                sessionId,
                agentKind,
                ...(asOptionalBoolean(args.watch) !== undefined ? { watch: asOptionalBoolean(args.watch)! } : {}),
              });
            }

            case "worker_launch_options": {
              if (!cb.workerLaunchOptions) throw new Error("worker_launch_options is unavailable");
              const agentKind = asOptionalString(args.agentKind) as AgentKind | undefined;
              if (!agentKind) throw new Error("agentKind is required");
              return cb.workerLaunchOptions({
                agentKind,
                ...(asOptionalString(args.repoPath) ? { repoPath: asOptionalString(args.repoPath)! } : {}),
              });
            }

            case "worker_settings": {
              if (!cb.workerSettings) throw new Error("worker_settings is unavailable");
              const itemId = asOptionalString(args.itemId);
              if (!itemId) throw new Error("itemId is required");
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
              return cb.workerSettings(req);
            }

            case "dispatch_worker": {
              const title = asOptionalString(args.title);
              const prompt = asOptionalString(args.prompt);
              if (!title || !prompt) throw new Error("dispatch_worker requires non-empty title and prompt");
              const launchPermissions: PermissionChoice[] | undefined = Array.isArray(args.launchPermissions)
                ? args.launchPermissions
                    .map((p) => {
                      const row = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
                      const settingId = asOptionalString(row.settingId);
                      const value = asOptionalString(row.value);
                      return settingId && value ? { settingId, value } : null;
                    })
                    .filter((p): p is PermissionChoice => p !== null)
                : undefined;
              const selection: WorkerSelection = {
                ...(asOptionalString(args.model) ? { model: asOptionalString(args.model)! } : {}),
                ...(asOptionalString(args.thinking) ? { thinking: asOptionalString(args.thinking)! } : {}),
              };
              const attachments = asStringArray(args.attachments);
              const relatedItemIds = asStringArray(args.relatedItemIds);
              const dependsOn = asStringArray(args.dependsOn);
              const relation =
                args.relation === "review" || args.relation === "followup" || args.relation === "compare"
                  ? args.relation
                  : undefined;
              return cb.dispatchWorker({
                ...selection,
                title,
                prompt,
                ...(asOptionalString(args.repoPath) ? { repoPath: asOptionalString(args.repoPath)! } : {}),
                ...(asOptionalString(args.agentKind) ? { agentKind: asOptionalString(args.agentKind) as AgentKind } : {}),
                ...(launchPermissions !== undefined ? { launchPermissions } : {}),
                ...(asOptionalBoolean(args.worktree) !== undefined ? { worktree: asOptionalBoolean(args.worktree)! } : {}),
                ...(asOptionalString(args.branch) ? { branch: asOptionalString(args.branch)! } : {}),
                ...(asOptionalString(args.cwd) ? { cwd: asOptionalString(args.cwd)! } : {}),
                ...(asOptionalBoolean(args.readOnly) !== undefined ? { readOnly: asOptionalBoolean(args.readOnly)! } : {}),
                ...(attachments ? { attachments } : {}),
                ...(relatedItemIds ? { relatedItemIds } : {}),
                ...(dependsOn ? { dependsOn } : {}),
                ...(relation ? { relation } : {}),
              });
            }

            case "retry_worker_configuration": {
              if (!cb.retryWorkerConfiguration) throw new Error("retry_worker_configuration is unavailable");
              const itemId = asOptionalString(args.itemId);
              if (!itemId) throw new Error("itemId is required");
              return cb.retryWorkerConfiguration({
                itemId,
                ...(asOptionalString(args.agentKind) ? { agentKind: asOptionalString(args.agentKind) as AgentKind } : {}),
                ...(asOptionalString(args.model) ? { model: asOptionalString(args.model)! } : {}),
                ...(asOptionalString(args.thinking) ? { thinking: asOptionalString(args.thinking)! } : {}),
              });
            }

            case "send_to_worker": {
              const itemId = asOptionalString(args.itemId);
              const message = asOptionalString(args.message);
              if (!itemId || !message) throw new Error("send_to_worker requires itemId and message");
              const attachments = asStringArray(args.attachments);
              return cb.sendToWorker({
                itemId,
                message,
                ...(attachments ? { attachments } : {}),
              });
            }

            case "stop_worker": {
              const itemId = asOptionalString(args.itemId);
              if (!itemId) throw new Error("itemId is required");
              return cb.stopWorker({ itemId });
            }

            case "cleanup_worktree":
              if (!cb.cleanupWorktree) throw new Error("cleanup_worktree is unavailable");
              return cb.cleanupWorktree({
                ...(asOptionalString(args.itemId) ? { itemId: asOptionalString(args.itemId)! } : {}),
                ...(asOptionalString(args.cwd) ? { cwd: asOptionalString(args.cwd)! } : {}),
                ...(asOptionalBoolean(args.force) !== undefined ? { force: asOptionalBoolean(args.force)! } : {}),
                ...(asOptionalBoolean(args.hideFromWorkbench) !== undefined
                  ? { hideFromWorkbench: asOptionalBoolean(args.hideFromWorkbench)! }
                  : {}),
              });

            case "list_approvals":
              return cb.listApprovals();

            case "resolve_approval": {
              const itemId = asOptionalString(args.itemId);
              const actionRequestId = asOptionalString(args.actionRequestId);
              const decision = args.decision;
              if (
                !itemId ||
                !actionRequestId ||
                (decision !== "approve_once" && decision !== "reject" && decision !== "select")
              ) {
                throw new Error("resolve_approval requires itemId, actionRequestId, and valid decision");
              }
              return cb.resolveApproval({
                itemId,
                actionRequestId,
                decision,
                ...(asOptionalString(args.optionId) ? { optionId: asOptionalString(args.optionId)! } : {}),
                ...(asOptionalString(args.note) ? { note: asOptionalString(args.note)! } : {}),
              });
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
