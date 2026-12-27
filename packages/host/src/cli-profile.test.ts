import { describe, expect, it } from "vitest";
import { cliExposesAgent, hostCliProfile } from "./cli-profile.js";

describe("Host CLI platform policy", () => {
  // LINUX-HOST-CLI-01 & LINUX-CLAUDE-HEADLESS-03: Linux CLI runs headless, exposes Claude PTY, and disables desktop-only agents.
  it("selects a headless profile, exposes Claude Code, and disables desktop-only agents on Linux", () => {
    expect(hostCliProfile("linux")).toEqual({ headless: true, launchDesktopAgents: false });
    expect(cliExposesAgent("linux", "claude", false)).toBe(true);
    expect(cliExposesAgent("linux", "codexDesktop", false)).toBe(false);
    expect(cliExposesAgent("linux", "agyDesktop", false)).toBe(false);
    expect(cliExposesAgent("linux", "geminiWeb", false)).toBe(false);
  });

  it.each(["darwin", "win32"] as const)("preserves existing desktop launch behavior on %s", platform => {
    expect(hostCliProfile(platform)).toEqual({ headless: false, launchDesktopAgents: true });
  });
});
