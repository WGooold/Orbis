import { describe, expect, it } from "vitest";
import { DesktopCommandLanes, desktopCommandLane } from "./desktop-command-lanes.js";

/** A task that records when it starts and finishes only when the test releases it. */
function gate(log: string[], name: string): { task: () => Promise<void>; release: () => void; started: () => boolean } {
  let release!: () => void;
  let started = false;
  const done = new Promise<void>(resolve => { release = resolve; });
  return {
    task: async () => { started = true; log.push(`start:${name}`); await done; log.push(`end:${name}`); },
    release: () => release(),
    started: () => started,
  };
}
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

// HOST-LANE-01 (ADR-0081 §5-2): the bridge used to run every command in one queue, so a 25 s Agent
// detection held Connect, Pause and Add phone. These cases pin which commands may now pass which.
describe("desktop command lanes", () => {
  it("classifies only read-only probes as background, Agent installs on their own lane, and connection commands as lifecycle", () => {
    expect(["detect", "state.read", "state.range", "provider.check", "provider.models", "extensions.read", "extensions.mcp.get", "geminiMcp.status"].map(desktopCommandLane)).toEqual(Array(8).fill("background"));
    expect(["geminiMcp.setEnabled", "geminiMcp.setAdminEnabled", "geminiMcp.setAgentOrchestrationEnabled", "geminiMcp.cancelAdminAuthorization", "geminiMcp.regeneratePairingCode", "geminiMcp.revokeGrants", "geminiMcp.revokeClient"].map(desktopCommandLane)).toEqual(Array(7).fill("geminiMcp"));
    expect(["desktopControl.read", "desktopControl.setPolicy", "desktopControl.disconnectAll"].map(desktopCommandLane)).toEqual(Array(3).fill("desktopControl"));
    expect(["updateAgent", "installAll", "activateInstallation", "selectAgentEntry", "selectCodexEntry"].map(desktopCommandLane)).toEqual(Array(5).fill("install"));
    expect(["start", "pair", "cancelPair"].map(desktopCommandLane)).toEqual(Array(3).fill("lifecycle"));
    expect(["stop", "shutdown"].map(desktopCommandLane)).toEqual(["preempt", "preempt"]);
    for (const method of ["initialize", "provider.save", "extensions.mcp.save", "extensions.mcp.toggle", "extensions.skill.install", "extensions.skill.toggle", "extensions.import", "extensions.resync", "rename", "revoke", "restartDshServer", "unknown"]) {
      expect(desktopCommandLane(method)).toBe("exclusive");
    }
  });

  it("starts the Host while a slow Agent detection is still running", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const detect = gate(log, "detect"); const start = gate(log, "start");
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("start", start.task);
    await settle();
    expect(start.started()).toBe(true);
    detect.release(); start.release(); await lanes.drain();
  });

  it("pauses without waiting for an in-flight start, and the next start waits for the pause", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const first = gate(log, "start1"); const stop = gate(log, "stop"); const second = gate(log, "start2");
    void lanes.enqueue("start", first.task);
    void lanes.enqueue("stop", stop.task);
    void lanes.enqueue("start", second.task);
    await settle();
    expect(stop.started()).toBe(true);
    stop.release(); await settle();
    expect(second.started()).toBe(false);
    first.release(); await settle();
    expect(second.started()).toBe(true);
    second.release(); await lanes.drain();
  });

  // HOST-LIVE-01 relies on stop → change → start ordering; an exclusive change must not interleave.
  it("keeps exclusive changes ordered against both lanes", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const detect = gate(log, "detect"); const stop = gate(log, "stop"); const restart = gate(log, "restartDsh"); const start = gate(log, "start");
    const later = gate(log, "laterDetect");
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("stop", stop.task);
    void lanes.enqueue("restartDshServer", restart.task);
    void lanes.enqueue("start", start.task);
    void lanes.enqueue("detect", later.task);
    await settle();
    expect(restart.started()).toBe(false);
    stop.release(); await settle();
    expect(restart.started()).toBe(false);
    detect.release(); await settle();
    expect(restart.started()).toBe(true);
    expect(start.started()).toBe(false);
    expect(later.started()).toBe(false);
    restart.release(); await settle();
    expect(start.started()).toBe(true);
    expect(later.started()).toBe(true);
    start.release(); later.release(); await lanes.drain();
  });

  it("serializes Agent installs without blocking Host lifecycle or exclusive edits, and drains on shutdown", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const firstInstall = gate(log, "install1"); const secondInstall = gate(log, "install2");
    const start = gate(log, "start"); const save = gate(log, "save"); const shutdown = gate(log, "shutdown");
    void lanes.enqueue("updateAgent", firstInstall.task);
    void lanes.enqueue("installAll", secondInstall.task);
    void lanes.enqueue("start", start.task);
    void lanes.enqueue("provider.save", save.task);
    await settle();
    expect(firstInstall.started() && start.started()).toBe(true);
    expect(secondInstall.started()).toBe(false);
    start.release(); await settle();
    expect(save.started()).toBe(true);
    save.release(); await settle();
    void lanes.enqueue("shutdown", shutdown.task);
    await settle();
    expect(shutdown.started()).toBe(false);
    firstInstall.release(); await settle();
    expect(secondInstall.started()).toBe(true);
    expect(shutdown.started()).toBe(false);
    secondInstall.release(); await settle();
    expect(shutdown.started()).toBe(true);
    shutdown.release(); await lanes.drain();
  });

  it("waits for exclusive work before pausing, and for background writes before shutting down", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const save = gate(log, "save"); const stop = gate(log, "stop");
    void lanes.enqueue("provider.save", save.task);
    void lanes.enqueue("stop", stop.task);
    await settle();
    expect(stop.started()).toBe(false);
    save.release(); await settle();
    expect(stop.started()).toBe(true);
    stop.release(); await lanes.drain();

    const detect = gate(log, "detect"); const start = gate(log, "start"); const shutdown = gate(log, "shutdown");
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("start", start.task);
    void lanes.enqueue("shutdown", shutdown.task);
    await settle();
    expect(shutdown.started()).toBe(false);
    detect.release(); await settle();
    expect(shutdown.started()).toBe(true);
    start.release(); shutdown.release(); await lanes.drain();
  });

  // AGY-15: an unreachable Google endpoint must not hold up other sources or pause.
  it("serializes AGY setup separately from Host lifecycle and detection", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const verify = gate(log, "verify"); const apply = gate(log, "apply");
    const detect = gate(log, "detect"); const stop = gate(log, "stop");
    void lanes.enqueue("agy.setup.verify", verify.task);
    void lanes.enqueue("agy.setup.apply", apply.task);
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("stop", stop.task);
    await settle();
    expect(verify.started() && detect.started() && stop.started()).toBe(true);
    expect(apply.started()).toBe(false);
    verify.release(); await settle();
    expect(apply.started()).toBe(true);
    apply.release(); stop.release(); detect.release(); await lanes.drain();
  });

  it("serializes Gemini MCP toggle and pairing mutations without waiting behind 25s detect", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const detect = gate(log, "detect"); const enable = gate(log, "mcpEnable"); const rotate = gate(log, "mcpRotate");
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("geminiMcp.setEnabled", enable.task);
    void lanes.enqueue("geminiMcp.regeneratePairingCode", rotate.task);
    await settle();
    expect(enable.started()).toBe(true);
    expect(rotate.started()).toBe(false);
    enable.release(); await settle();
    expect(rotate.started()).toBe(true);
    rotate.release(); detect.release(); await lanes.drain();
  });

  it("orders Gemini MCP permission changes with disable and shutdown without blocking pause", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const request = gate(log, "request"); const disable = gate(log, "disable");
    const stop = gate(log, "stop"); const shutdown = gate(log, "shutdown");
    const cancel = gate(log, "cancel");
    void lanes.enqueue("geminiMcp.setAdminEnabled", request.task);
    void lanes.enqueue("geminiMcp.cancelAdminAuthorization", cancel.task);
    void lanes.enqueue("geminiMcp.setEnabled", disable.task);
    void lanes.enqueue("stop", stop.task);
    void lanes.enqueue("shutdown", shutdown.task);
    await settle();
    expect(request.started() && stop.started()).toBe(true);
    expect(cancel.started() || disable.started() || shutdown.started()).toBe(false);
    request.release(); await settle();
    expect(cancel.started()).toBe(true);
    expect(disable.started() || shutdown.started()).toBe(false);
    cancel.release(); await settle();
    expect(disable.started()).toBe(true);
    expect(shutdown.started()).toBe(false);
    disable.release(); await settle();
    expect(shutdown.started()).toBe(true);
    stop.release(); shutdown.release(); await lanes.drain();
  });

  it("runs GitHub Star commands immediately without waiting behind detect or blocking start", async () => {
    expect(desktopCommandLane("github.star.check")).toBe("githubStar");
    expect(desktopCommandLane("github.star.put")).toBe("githubStar");
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    const detect = gate(log, "detect"); const star = gate(log, "star"); const start = gate(log, "start");
    void lanes.enqueue("detect", detect.task);
    void lanes.enqueue("github.star.put", star.task);
    void lanes.enqueue("start", start.task);
    await settle();
    expect(star.started() && start.started()).toBe(true);
    star.release(); start.release(); detect.release(); await lanes.drain();
  });

  it("keeps running later commands after one fails", async () => {
    const lanes = new DesktopCommandLanes(); const log: string[] = [];
    void lanes.enqueue("rename", async () => { throw new Error("rejected"); });
    await lanes.enqueue("detect", async () => { log.push("detect"); });
    expect(log).toEqual(["detect"]);
  });
});
