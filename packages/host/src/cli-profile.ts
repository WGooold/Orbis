import { isExtAgentKind, type AgentKind, type BuiltInAgentKind } from "@orbis/protocol";

/** Platform policy for the standalone CLI, kept pure so server defaults are testable off Linux. */
export type HostCliProfile = {
  headless: boolean;
  launchDesktopAgents: boolean;
};

export function hostCliProfile(platform: NodeJS.Platform): HostCliProfile {
  const linuxHeadless = platform === "linux";
  return {
    headless: linuxHeadless,
    launchDesktopAgents: !linuxHeadless,
  };
}

// An eligible kind can be configured; availability still depends on its own installation,
// credentials and connection. Linux Claude runs its official TUI inside a Host-owned tmux PTY.
export const linuxCliEligible = {
  pi: true, codex: true, claude: true, dsh: true, hermes: true, kimiCode: true, openclaw: true, opencode: true, agy: true,
  codexDesktop: false, dshDesktop: false, kimiCodeDesktop: false, agyDesktop: false, geminiWeb: false,
} as const satisfies Record<BuiltInAgentKind, boolean>;

export function cliExposesAgent(platform: NodeJS.Platform, kind: AgentKind, agyAllowed: boolean): boolean {
  const linuxAllowed = isExtAgentKind(kind) ? true : linuxCliEligible[kind];
  return (platform !== "linux" || linuxAllowed) && (kind !== "agy" || agyAllowed);
}
