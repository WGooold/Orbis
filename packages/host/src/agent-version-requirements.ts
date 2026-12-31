import type { BuiltInAgentKind } from "@orbis/protocol";
import { AGY_HUB_MIN_VERSION } from "./agy-client.js";
import { CLAUDE_MIN_VERSION } from "./claude-version.js";
import { KIMI_DESKTOP_MIN_VERSION, KIMI_WEB_MIN_VERSION } from "./kimi-web-client.js";
import { OPENCLAW_LAUNCH_VERSION } from "./openclaw-local-launch.js";
import { OPENCODE_MIN_VERSION } from "./opencode-service-connection.js";

type AgentVersionRequirement =
  | { kind: "minimum" | "embeddedServiceMinimum" | "localLaunchMinimum" | "baseline" | "reference"; version: string }
  | { kind: "unknown" };

// HOST-AGENT-VERSION-DSH-01: shared known-good Web and Desktop protocol baseline, not a semver range.
const DSH_BASELINE_VERSION = "0.4.0-rc.1";

/** HOST-AGENT-VERSION-01: desktop metadata, not a launch gate or a paired-protocol field. */
export const agentVersionRequirements = {
  codex: { kind: "reference", version: "0.167.0" }, // ADR-0032: real CLI; further compatibility is capability-based.
  codexDesktop: { kind: "unknown" }, // ADR-0022 / ADR-0096: platform-dependent app and bundled server.
  claude: { kind: "minimum", version: CLAUDE_MIN_VERSION },
  dsh: { kind: "baseline", version: DSH_BASELINE_VERSION },
  dshDesktop: { kind: "baseline", version: DSH_BASELINE_VERSION },
  pi: { kind: "reference", version: "0.84.4" }, // ADR-0052: integration baseline, not an extension peer minimum.
  kimiCode: { kind: "minimum", version: KIMI_WEB_MIN_VERSION },
  kimiCodeDesktop: { kind: "embeddedServiceMinimum", version: KIMI_DESKTOP_MIN_VERSION },
  opencode: { kind: "minimum", version: OPENCODE_MIN_VERSION },
  hermes: { kind: "reference", version: "0.22.5" }, // ADR-0087: local Gateway command baseline.
  openclaw: { kind: "localLaunchMinimum", version: OPENCLAW_LAUNCH_VERSION }, // Existing Gateways negotiate protocol and capabilities.
  agy: { kind: "minimum", version: AGY_HUB_MIN_VERSION }, // Shared cli-server + Terminal TUI real-time sync minimum.
  agyDesktop: { kind: "unknown" }, // ADR-0121: platform-dependent Antigravity Desktop app and Sidecar/Hooks plugin.
  geminiWeb: { kind: "unknown" }, // ADR-0135: logged-in Chrome Gemini Web bridge; service version is not a CLI baseline.
} as const satisfies Record<BuiltInAgentKind, AgentVersionRequirement>;
