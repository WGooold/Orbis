import { homedir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { CODEX_STARTUP_ARGS, CLAUDE_STARTUP_ENV, PI_STARTUP_ENV, codexWorkspaceApprovalArgs, codexWorkspaceTrustConfig, codexWorkspaceTrustKey, prepareCodexWorkspace } from "./agent-startup.js";

describe("Agent startup workspace authorization", () => {
  it("keeps update checks disabled only for Orbis-launched processes", () => {
    expect(CODEX_STARTUP_ARGS).toEqual(["-c", "check_for_update_on_startup=false"]);
    expect(CLAUDE_STARTUP_ENV).toEqual({ DISABLE_AUTOUPDATER: "1" });
    expect(PI_STARTUP_ENV).toEqual({ PI_SKIP_VERSION_CHECK: "1" });
  });
  it("quotes Codex paths safely for RPC keys, thread/start nested config, and CLI -c inline tables (including dot-directories like ~/.orbis/bot/home)", () => {
    for (const cwd of [
      "/work/a.b",
      "/Users/alice/.orbis/bot/home",
      '/work/a"quote',
      "/work/a=b{c}.d",
      "C:\\work\\a b",
      "\\\\server\\share\\repo.v2",
      "D:/project",
    ]) {
      expect(codexWorkspaceTrustKey(cwd)).toBe(`projects.${JSON.stringify(cwd)}.trust_level`);
      expect(codexWorkspaceTrustConfig(cwd)).toEqual({ projects: { [cwd]: { trust_level: "trusted" } } });
      expect(codexWorkspaceApprovalArgs(cwd)).toEqual(["-c", `projects={${JSON.stringify(cwd)}={trust_level="trusted"}}`]);
    }
  });
  it.each([
    "relative/path",
    "/",
    "C:\\",
    "D:/",
    "/work/\nrepo",
    "/work/\x7fdel",
    `/work/${String.fromCharCode(0xd800)}surrogate`,
    homedir(),
  ])("rejects ambiguous, control-char, or overly broad paths: %s", cwd => {
    expect(() => codexWorkspaceTrustKey(cwd)).toThrow();
    expect(() => codexWorkspaceTrustConfig(cwd)).toThrow();
    expect(() => codexWorkspaceApprovalArgs(cwd)).toThrow();
  });
  it("writes only one selected project through the actual backend config service", async () => {
    const request = vi.fn().mockResolvedValueOnce({ config: { projects: { "/other": { trust_level: "trusted" } } } })
      .mockResolvedValueOnce({ status: "ok", version: "2" });
    await prepareCodexWorkspace({ request }, "/work/a.b");
    expect(request.mock.calls).toEqual([
      ["config/read", { cwd: "/work/a.b", includeLayers: false }, 5000],
      ["config/batchWrite", { edits: [{ keyPath: 'projects."/work/a.b".trust_level', value: "trusted", mergeStrategy: "replace" }], reloadUserConfig: true }, 5000],
    ]);
  });
  it("does not rewrite an already trusted project", async () => {
    const request = vi.fn().mockResolvedValue({ config: { projects: { "/work": { trust_level: "trusted" } } } });
    await prepareCodexWorkspace({ request }, "/work");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each(["okOverridden", undefined])("does not mistake a blocked or malformed reply for readiness: %s", status => {
    const request = vi.fn().mockResolvedValueOnce({ config: {} }).mockResolvedValueOnce({ status });
    return expect(prepareCodexWorkspace({ request }, "/work")).rejects.toThrow("未生效");
  });
  it("does not proceed after native configuration errors", async () => {
    const request = vi.fn().mockRejectedValue(new Error("native configuration rejected"));
    await expect(prepareCodexWorkspace({ request }, "/work")).rejects.toThrow("native configuration rejected");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
