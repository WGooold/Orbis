import { describe, expect, it } from "vitest";
import {
  DeviceE2ePayloadSchema,
  HOST_FEATURE_RESOURCES,
  PROTOCOL_VERSION,
  RelayToDeviceMessageSchema,
} from "@orbis/protocol";
import { DesktopCommandLanes, desktopCommandLane } from "./desktop-command-lanes.js";
import { deviceAgentView, projectAgentMessage } from "./device-agent-visibility.js";
import { encodeDeviceResponse, normalizeDeviceRequest } from "./device-protocol.js";
import {
  isLoopbackEndpoint,
  loopbackEndpointPort,
  LoopbackPidCache,
  parseLsofListeningPid,
  parseNetstatListeningPid,
  parseSsListeningPid,
} from "./loopback-listener-pid.js";
import {
  parseWindowsNativeProcessTableJson,
  sameProcess,
  type ProcessIdentity,
} from "./owned-processes.js";
import {
  HostResourceCollector,
  parseDarwinMemoryPressure,
  parseDarwinTopFootprintOutput,
  parseLinuxMeminfoAvailable,
  parsePosixPsOutput,
  parseWindowsProcessJson,
} from "./resource-collector.js";
import {
  buildProcessTargetId,
  HostResourceManager,
  type ResourceRuntimeSource,
  type ResourceSharedServiceSource,
} from "./resource-manager.js";

describe("resource-collector parsers", () => {
  it("parses macOS top phys_footprint tokens and memory_pressure free ratio", () => {
    const top = [
      "Processes: 412 total, 3 running, 409 sleeping, 2104 threads",
      "PID    MEM",
      "100    256M+",
      "101    1.5G-",
      "102    512K",
    ].join("\n");
    const footprints = parseDarwinTopFootprintOutput(top);
    expect(footprints.get(100)).toBe(256 * 1024 * 1024);
    expect(footprints.get(101)).toBe(Math.round(1.5 * 1024 * 1024 * 1024));
    expect(footprints.get(102)).toBe(512 * 1024);

    const total = 16 * 1024 ** 3;
    const free = parseDarwinMemoryPressure("System-wide memory free percentage: 35%\n", total);
    expect(free).toBe(Math.round(total * 0.35));
  });

  it("parses POSIX ps output with uid filtering, footprint override, and zombie exclusion", () => {
    const ps = [
      "  100     1   501  12.4  80000 Mon Nov 29 10:00:00 2026 S    /Applications/Orbis.app/Contents/MacOS/Orbis",
      "  101   100   501   4.2  40000 Mon Nov 29 10:00:01 2026 S    /usr/local/bin/node",
      "  102   101   501   0.0      0 Mon Nov 29 10:00:02 2026 Z    defunct",
      "  103     1     0   1.0  10000 Mon Nov 29 10:00:00 2026 S    /sbin/launchd",
    ].join("\n");
    const footprints = new Map<number, number>([[100, 120 * 1024 * 1024]]);
    const rows = parsePosixPsOutput(ps, 501, footprints);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ pid: 100, parent: 1, cpuPercent: 12.4, memoryBytes: 120 * 1024 * 1024, label: "Orbis" });
    expect(rows[1]).toMatchObject({ pid: 101, parent: 100, cpuPercent: 4.2, memoryBytes: 40000 * 1024, label: "node" });
  });

  it("parses Linux MemAvailable and Windows CIM delta CPU metrics", () => {
    const meminfo = "MemTotal:       16384000 kB\nMemFree:         2048000 kB\nMemAvailable:    6144000 kB\n";
    expect(parseLinuxMeminfoAvailable(meminfo, 16384000 * 1024)).toBe(6144000 * 1024);

    const cpuState = new Map<string, { cpuMs: number; at: number }>();
    const payload1 = JSON.stringify([
      { pid: 400, parent: 10, started: "639000000000000000", executable: "C:\\Program Files\\Orbis\\node.exe", name: "node", workingSet: 104857600, privateBytes: 83886080, cpuMs: 1000 },
    ]);
    const first = parseWindowsProcessJson(payload1, cpuState, 10_000);
    expect(first[0]).toMatchObject({ pid: 400, cpuPercent: 0, memoryBytes: 104857600, privateBytes: 83886080 });

    const payload2 = JSON.stringify([
      { pid: 400, parent: 10, started: "639000000000000000", executable: "C:\\Program Files\\Orbis\\node.exe", name: "node", workingSet: 125829120, privateBytes: 94371840, cpuMs: 1500 },
    ]);
    const second = parseWindowsProcessJson(payload2, cpuState, 12_000);
    // 500ms CPU over 2000ms wall time = 25%
    expect(second[0]?.cpuPercent).toBe(25);
  });
});

describe("HostResourceManager attribution, orphan detection & safe termination", () => {
  const T0 = "1000";
  const T1 = "1001";
  const T2 = "1002";
  const T3 = "1003";

  it("attributes Desktop UI, Host Core, Helpers, Sessions, Shared Services, and Orphans without double counting", async () => {
    let now = 50_000;
    let liveRows = [
      { pid: 10, parent: 1, started: T0, executable: "/Applications/Orbis", label: "Orbis", cpuPercent: 2.5, memoryBytes: 100_000_000 },
      { pid: 20, parent: 10, started: T1, executable: "/usr/local/bin/node", label: "node", cpuPercent: 3.0, memoryBytes: 80_000_000 },
      { pid: 21, parent: 20, started: T2, executable: "/usr/local/bin/esbuild", label: "esbuild", cpuPercent: 0.5, memoryBytes: 20_000_000 },
      { pid: 30, parent: 20, started: T2, executable: "/usr/local/bin/codex", label: "codex", cpuPercent: 4.0, memoryBytes: 150_000_000 },
      { pid: 40, parent: 1, started: T2, executable: "/usr/local/bin/claude", label: "claude", cpuPercent: 8.0, memoryBytes: 220_000_000 },
      { pid: 41, parent: 40, started: T3, executable: "/bin/zsh", label: "zsh", cpuPercent: 1.5, memoryBytes: 30_000_000 },
      { pid: 50, parent: 1, started: T2, executable: "/usr/local/bin/pi", label: "pi", cpuPercent: 0.2, memoryBytes: 60_000_000 },
    ];

    const collector = new HostResourceCollector({
      platform: "darwin",
      uid: 501,
      now: () => now,
      totalMem: () => 16_000_000_000,
      freeMem: () => 6_000_000_000,
      cpuCount: () => 8,
      loadAvg1m: () => 1.75,
      exec: async (file) => {
        if (file.endsWith("memory_pressure")) return "System-wide memory free percentage: 40%\n";
        if (file.endsWith("top")) {
          return ["PID MEM", ...liveRows.map(r => `${r.pid} ${Math.round(r.memoryBytes / (1024 * 1024))}M`)].join("\n");
        }
        return liveRows.map(r => {
          const lstart = r.started.padEnd(24, " ");
          return `${r.pid} ${r.parent} 501 ${r.cpuPercent} ${Math.round(r.memoryBytes / 1024)} ${lstart} S ${r.executable}`;
        }).join("\n");
      },
    });

    let activeRuntimes: ResourceRuntimeSource[] = [
      {
        runtimeId: "claude:sess-1",
        sessionId: "sess-1",
        agentKind: "claude",
        title: "重构资源管理器",
        cwd: "/Users/test/Orbis",
        status: "running",
        pid: 40,
        ownedProcess: true,
        canCloseSession: true,
      },
      {
        runtimeId: "codex:thread-1",
        sessionId: "thread-1",
        agentKind: "codex",
        title: "Codex 共享会话",
        cwd: "/Users/test/Orbis",
        status: "running",
        pid: 30,
        ownedProcess: false,
        canCloseSession: true,
      },
    ];

    const services: ResourceSharedServiceSource[] = [
      {
        id: "service:codex",
        agentKind: "codex",
        label: "Codex App Server",
        pid: 30,
        status: "running",
        ownedProcess: true,
        canTerminate: true,
        canRestart: true,
      },
    ];

    const stoppedPids: number[] = [];
    const manager = new HostResourceManager({
      collector,
      hostCorePid: 20,
      desktopUiPid: 10,
      runtimes: () => activeRuntimes,
      sharedServices: () => services,
      readProcessCommand: async pid => `cmd-${pid}`,
      liveProcessTable: async (): Promise<ProcessIdentity[]> =>
        liveRows.map(r => ({ pid: r.pid, parent: r.parent, started: r.started.padEnd(24, " "), executable: r.executable })),
      stopProcesses: async owned => {
        for (const row of owned) {
          stoppedPids.push(row.pid);
          liveRows = liveRows.filter(item => item.pid !== row.pid && item.parent !== row.pid);
        }
      },
    });

    // Register orphan Pi process (previously spawned, session disconnected).
    manager.registerOwnedProcess({
      identity: { pid: 50, parent: 1, started: T2.padEnd(24, " "), executable: "/usr/local/bin/pi" },
      label: "pi",
      cwd: "/Users/test/LegacyRepo",
      agentKind: "pi",
      sessionId: "old-session",
    });

    const snap = await manager.readSnapshot(true);

    // Host UI (10) = 100MB, Host Core (20) = 80MB, Helpers (21) = 20MB; Codex (30) excluded from Host Core!
    const mb = 1024 * 1024;
    expect(snap.hostSelf.ui?.memoryBytes).toBe(95 * mb);
    expect(snap.hostSelf.core.memoryBytes).toBe(76 * mb);
    expect(snap.hostSelf.helpers.memoryBytes).toBe(19 * mb);
    expect(snap.hostSelf.total.memoryBytes).toBe((95 + 76 + 19) * mb);

    // Shared service Codex (30)
    expect(snap.sharedServices).toHaveLength(1);
    expect(snap.sharedServices[0]).toMatchObject({ id: "service:codex", pid: 30, memoryBytes: 143 * mb });

    // Claude session includes child zsh (40 + 41 = 210M + 29M = 239M)
    const orbisWs = snap.workspaces.find(ws => ws.name === "Orbis");
    expect(orbisWs).toBeDefined();
    expect(orbisWs?.sessions.find(s => s.agentKind === "claude")).toMatchObject({ pid: 40, pidCount: 2, memoryBytes: (210 + 29) * mb });

    // Per-Agent grouping merges Codex App Server (143M) + its shared session into one group without double counting
    const codexGroup = snap.agents?.find(g => g.agentKind === "codex");
    expect(codexGroup).toMatchObject({ id: "agent:codex", label: "Codex CLI", memoryBytes: 143 * mb });
    expect(codexGroup?.services).toHaveLength(1);
    expect(codexGroup?.sessions).toHaveLength(1);
    expect(codexGroup?.sessions[0]).toMatchObject({ pid: null, serviceId: "service:codex", memoryBytes: 0 });

    const claudeGroup = snap.agents?.find(g => g.agentKind === "claude");
    expect(claudeGroup).toMatchObject({ id: "agent:claude", label: "Claude Code", memoryBytes: (210 + 29) * mb });
    expect(claudeGroup?.sessions).toHaveLength(1);

    const terminalGroup = snap.agents?.find(g => g.isTerminalGroup);
    expect(terminalGroup).toMatchObject({ id: "__terminals__", memoryBytes: 57 * mb });
    expect(terminalGroup?.processes).toHaveLength(1);

    // Orphan Pi process in LegacyRepo
    expect(snap.orphanCount).toBe(1);
    const orphanProc = snap.processes.find(p => p.pid === 50);
    expect(orphanProc?.isOrphan).toBe(true);

    // Owner split matches exact sum!
    expect(snap.summary.ownerSplit).toEqual({
      hostBytes: (95 + 76 + 19) * mb,
      agentBytes: (143 + 210 + 29) * mb,
      terminalBytes: 57 * mb,
    });
    expect(snap.summary.trackedBytes).toBe((95 + 76 + 19 + 143 + 210 + 29 + 57) * mb);

    // Clean up orphans kills PID 50, leaving Claude (40) and Codex (30) untouched!
    now += 2_000;
    const cleanupResult = await manager.executeAction("req-1", { kind: "cleanup_orphans" });
    expect(cleanupResult.ok).toBe(true);
    expect(cleanupResult.terminatedCount).toBe(1);
    expect(stoppedPids).toEqual([50]);
    expect(cleanupResult.snapshot?.orphanCount).toBe(0);

    // Simulate PID recycling on PID 40: if PID 40 now has a new start timestamp, terminate_process MUST refuse!
    activeRuntimes = [];
    const oldTargetId = buildProcessTargetId({ pid: 40, started: T2.padEnd(24, " "), executable: "/usr/local/bin/claude" });
    liveRows = liveRows.map(r => r.pid === 40 ? { ...r, started: "9999" } : r);
    now += 2_000;
    const recycledResult = await manager.executeAction("req-2", {
      kind: "terminate_process",
      targetId: oldTargetId,
      pid: 40,
    });
    expect(recycledResult.ok).toBe(true);
    expect(recycledResult.terminatedCount).toBe(0);
    expect(stoppedPids).toEqual([50]);
  });
});

describe("ADR-0064 protocol & lane compatibility for Resource Manager", () => {
  it("validates 18/19 protocol normalization and filters gated AgentKind rows for legacy views", () => {
    const readV18 = Buffer.from(JSON.stringify({
      type: "host.resources.read",
      protocolVersion: 18,
      requestId: "r-18",
    }));
    const normalized = normalizeDeviceRequest(readV18);
    expect(normalized?.version).toBe(18);
    const parsedRead = DeviceE2ePayloadSchema.parse(JSON.parse(normalized!.payload.toString("utf8")));
    expect(parsedRead.type).toBe("host.resources.read");

    const canonicalReply = {
      type: "host.resources.snapshot" as const,
      protocolVersion: PROTOCOL_VERSION,
      requestId: "r-18",
      snapshot: {
        timestamp: 1_700_000_000_000,
        platform: "darwin" as const,
        summary: {
          metricKind: "footprint" as const,
          trackedBytes: 200_000_000,
          totalBytes: 16_000_000_000,
          availableBytes: 8_000_000_000,
          usedBytes: 8_000_000_000,
          usedRatio: 0.5,
          cpuCores: 8,
          totalCpuPercent: 5.5,
          loadAvg1m: 1.2,
          ownerSplit: { hostBytes: 100_000_000, agentBytes: 100_000_000, terminalBytes: 0 },
        },
        hostSelf: {
          total: { pidCount: 1, cpuPercent: 1.0, memoryBytes: 100_000_000 },
          history: [100_000_000],
          core: { pid: 100, pidCount: 1, cpuPercent: 1.0, memoryBytes: 100_000_000 },
          helpers: { pidCount: 0, cpuPercent: 0, memoryBytes: 0 },
        },
        workspaces: [
          {
            id: "/work/kimi",
            cwd: "/work/kimi",
            name: "kimi",
            isUnattributed: false,
            cpuPercent: 2.0,
            memoryBytes: 50_000_000,
            history: [50_000_000],
            sessions: [{
              id: "session:kimi-desktop:1",
              runtimeId: "kimi-desktop:1",
              sessionId: "kimi-desktop:1",
              agentKind: "kimiCodeDesktop" as const,
              title: "Kimi Desktop Session",
              cwd: "/work/kimi",
              status: "running" as const,
              pid: null,
              pidCount: 0,
              cpuPercent: 2.0,
              memoryBytes: 50_000_000,
              canTerminate: false,
              terminateMode: "none" as const,
            }],
            processes: [],
          },
          {
            id: "/work/pi",
            cwd: "/work/pi",
            name: "pi",
            isUnattributed: false,
            cpuPercent: 2.5,
            memoryBytes: 50_000_000,
            history: [50_000_000],
            sessions: [{
              id: "session:pi-1",
              runtimeId: "pi-1",
              sessionId: "sess-pi-1",
              agentKind: "pi" as const,
              title: "Pi Session",
              cwd: "/work/pi",
              status: "idle" as const,
              pid: 501,
              pidCount: 1,
              cpuPercent: 2.5,
              memoryBytes: 50_000_000,
              canTerminate: true,
              terminateMode: "process" as const,
            }],
            processes: [],
          },
        ],
        sharedServices: [],
        processes: [],
        orphanCount: 0,
      },
    };

    expect(RelayToDeviceMessageSchema.parse(canonicalReply).type).toBe("host.resources.snapshot");
    expect(HOST_FEATURE_RESOURCES).toBe("host.resources.v1");

    // Unnegotiated client view must strip `kimiCodeDesktop` workspace while retaining `pi`!
    const legacyView = deviceAgentView(new Set());
    const projectedForView = projectAgentMessage(legacyView, canonicalReply) as typeof canonicalReply;
    expect(projectedForView.snapshot.workspaces.map(ws => ws.name)).toEqual(["pi"]);

    // Encode back to protocol 18 client
    const wire18 = encodeDeviceResponse(Buffer.from(JSON.stringify(projectedForView)), 18);
    expect(wire18).toBeDefined();
    expect(JSON.parse(Buffer.from(wire18!).toString("utf8")).protocolVersion).toBe(18);
  });

  it("isolates resources.read and resources.action in their own DesktopCommandLane", async () => {
    expect(desktopCommandLane("resources.read")).toBe("resources");
    expect(desktopCommandLane("resources.action")).toBe("resources");

    const lanes = new DesktopCommandLanes();
    const order: string[] = [];
    let releaseDetect!: () => void;
    const detectGate = new Promise<void>(resolve => { releaseDetect = resolve; });

    const bgTask = lanes.enqueue("detect", async () => {
      order.push("detect:start");
      await detectGate;
      order.push("detect:end");
    });

    const resTask = lanes.enqueue("resources.read", async () => {
      order.push("resources:done");
    });

    await resTask;
    expect(order).toEqual(["detect:start", "resources:done"]);
    releaseDetect();
    await bgTask;
    expect(order).toEqual(["detect:start", "resources:done", "detect:end"]);
  });

  it("attributes local OpenClaw, Codex Desktop, user-terminal Pi, Kimi, and Hermes while keeping remote endpoints remote", async () => {
    const T0 = "1000";
    const T1 = "1001";
    const liveRows = [
      { pid: 20, parent: 1, started: T0, executable: "/usr/local/bin/node", label: "node", cpuPercent: 1.0, memoryBytes: 64 * 1024 * 1024 },
      { pid: 61, parent: 1, started: T1, executable: "/usr/local/bin/openclaw", label: "openclaw", cpuPercent: 2.0, memoryBytes: 128 * 1024 * 1024 },
      { pid: 62, parent: 1, started: T1, executable: "/Applications/Codex.app/Contents/Resources/codex", label: "codex", cpuPercent: 3.5, memoryBytes: 256 * 1024 * 1024 },
      { pid: 63, parent: 1, started: T1, executable: "/usr/local/bin/pi", label: "pi", cpuPercent: 1.5, memoryBytes: 96 * 1024 * 1024 },
      { pid: 64, parent: 1, started: T1, executable: "/Applications/Kimi Code.app/Contents/MacOS/Kimi Code", label: "Kimi Code", cpuPercent: 1.0, memoryBytes: 180 * 1024 * 1024 },
    ];

    const collector = new HostResourceCollector({
      platform: "darwin",
      uid: 501,
      now: () => 80_000,
      totalMem: () => 16 * 1024 ** 3,
      freeMem: () => 8 * 1024 ** 3,
      cpuCount: () => 8,
      loadAvg1m: () => 1.0,
      exec: async file => {
        if (file.endsWith("memory_pressure")) return "System-wide memory free percentage: 50%\n";
        if (file.endsWith("top")) {
          return ["PID MEM", ...liveRows.map(r => `${r.pid} ${Math.round(r.memoryBytes / (1024 * 1024))}M`)].join("\n");
        }
        return liveRows.map(r => `${r.pid} ${r.parent} 501 ${r.cpuPercent} ${Math.round(r.memoryBytes / 1024)} ${r.started.padEnd(24, " ")} S ${r.executable}`).join("\n");
      },
    });

    const manager = new HostResourceManager({
      collector,
      hostCorePid: 20,
      closeSession: async () => true,
      runtimes: () => [
        {
          runtimeId: "openclaw:s1",
          sessionId: "openclaw:s1",
          agentKind: "openclaw",
          title: "Local OpenClaw Chat",
          cwd: "/Users/test/Orbis",
          status: "running",
          locality: "local",
        },
        {
          runtimeId: "codex-desktop:t1",
          sessionId: "codex-desktop:t1",
          agentKind: "codexDesktop",
          title: "Desktop Refactor",
          cwd: "/Users/test/Orbis",
          status: "running",
          locality: "local",
        },
        {
          runtimeId: "pi-user-term",
          sessionId: "pi-user-1",
          agentKind: "pi",
          title: "User Terminal Pi",
          cwd: "/Users/test/Orbis",
          status: "idle",
          locality: "local",
          pid: 63,
          ownedProcess: false,
          canCloseSession: true,
        },
        {
          runtimeId: "hermes:remote-1",
          sessionId: "hermes:remote-1",
          agentKind: "hermes",
          title: "SSH Remote Hermes",
          cwd: "/srv/project",
          status: "running",
          locality: "remote",
        },
      ],
      sharedServices: () => [
        {
          id: "service:openclaw",
          agentKind: "openclaw",
          label: "OpenClaw Gateway",
          pid: 61,
          status: "running",
          locality: "local",
          ownedProcess: true,
          canTerminate: false,
          canRestart: false,
        },
        {
          id: "service:codexDesktop",
          agentKind: "codexDesktop",
          label: "Codex Desktop",
          pid: 62,
          status: "attached",
          locality: "local",
          ownedProcess: false,
          canTerminate: false,
          canRestart: false,
        },
        {
          id: "service:kimiCodeDesktop",
          agentKind: "kimiCodeDesktop",
          label: "Kimi Code Desktop",
          pid: 64,
          status: "attached",
          locality: "local",
          ownedProcess: false,
          canTerminate: false,
          canRestart: false,
        },
        {
          id: "service:opencode",
          agentKind: "opencode",
          label: "OpenCode 服务",
          pid: null,
          status: "starting",
          locality: "local",
          ownedProcess: false,
          canTerminate: false,
          canRestart: false,
        },
      ],
    });

    const snap = await manager.readSnapshot(true);
    const mb = 1024 * 1024;

    const clawGroup = snap.agents?.find(g => g.agentKind === "openclaw");
    expect(clawGroup).toMatchObject({ locality: "local", memoryBytes: 128 * mb });
    expect(clawGroup?.sessions[0]).toMatchObject({ serviceId: "service:openclaw", locality: "local", pid: null });

    const codexDesktopGroup = snap.agents?.find(g => g.agentKind === "codexDesktop");
    expect(codexDesktopGroup).toMatchObject({ locality: "local", memoryBytes: 256 * mb });
    expect(codexDesktopGroup?.services[0]).toMatchObject({ status: "attached", pid: 62, locality: "local" });
    expect(codexDesktopGroup?.sessions[0]).toMatchObject({ serviceId: "service:codexDesktop", locality: "local" });

    const kimiDesktopGroup = snap.agents?.find(g => g.agentKind === "kimiCodeDesktop");
    expect(kimiDesktopGroup).toMatchObject({ locality: "local", memoryBytes: 180 * mb });
    expect(kimiDesktopGroup?.services[0]).toMatchObject({ status: "attached", pid: 64 });

    // User-opened terminal Pi reports live memory but uses session close instead of killing user shell
    const piGroup = snap.agents?.find(g => g.agentKind === "pi");
    expect(piGroup).toMatchObject({ locality: "local", memoryBytes: 96 * mb });
    expect(piGroup?.sessions[0]).toMatchObject({ pid: 63, memoryBytes: 96 * mb, terminateMode: "session", canTerminate: true });

    // Starting local service keeps locality="local" and status="starting"
    const opencodeGroup = snap.agents?.find(g => g.agentKind === "opencode");
    expect(opencodeGroup).toMatchObject({ locality: "local", memoryBytes: 0 });
    expect(opencodeGroup?.services[0]).toMatchObject({ status: "starting", locality: "local" });

    // Genuinely remote SSH Hermes stays locality="remote"
    const hermesGroup = snap.agents?.find(g => g.agentKind === "hermes");
    expect(hermesGroup).toMatchObject({ locality: "remote", memoryBytes: 0 });
    expect(hermesGroup?.sessions[0]).toMatchObject({ locality: "remote", pid: null });
  });

  it("keeps spawner wrapper root PID, full subtree memory, and process termination when child Pi reports X-Orbis-Client-Pid", async () => {
    const T0 = "1000";
    const T1 = "1001";
    const T2 = "1002";
    const liveRows = [
      { pid: 20, parent: 1, started: T0, executable: "/usr/local/bin/node", label: "node", cpuPercent: 0.5, memoryBytes: 48 * 1024 * 1024 },
      { pid: 70, parent: 20, started: T1, executable: "powershell.exe", label: "powershell", cpuPercent: 0.5, memoryBytes: 32 * 1024 * 1024 },
      { pid: 71, parent: 70, started: T2, executable: "node.exe", label: "pi", cpuPercent: 2.0, memoryBytes: 96 * 1024 * 1024 },
    ];

    const collector = new HostResourceCollector({
      platform: "win32",
      now: () => 90_000,
      totalMem: () => 16 * 1024 ** 3,
      freeMem: () => 8 * 1024 ** 3,
      cpuCount: () => 8,
      loadAvg1m: () => 0,
      exec: async () => JSON.stringify(liveRows.map(r => ({
        pid: r.pid,
        parent: r.parent,
        started: r.started,
        executable: r.executable,
        name: r.label,
        workingSet: r.memoryBytes,
        privateBytes: r.memoryBytes,
        cpuMs: 500,
      }))),
    });

    const fakeSpawner = {
      running: [{
        pid: 70,
        agentKind: "pi" as const,
        cwd: "C:\\Work\\Orbis",
        sessionId: "pi-spawned-1",
        spawnMode: "tui" as const,
        startedAt: 85_000,
      }],
      forget: () => {},
    } as unknown as import("./spawner.js").SessionSpawner;

    const manager = new HostResourceManager({
      collector,
      hostCorePid: 20,
      spawner: fakeSpawner,
      closeSession: async () => true,
      readProcessCommand: async () => "powershell.exe -EncodedCommand ...",
      runtimes: () => [{
        runtimeId: "rt-spawned-1",
        sessionId: "pi-spawned-1",
        agentKind: "pi",
        title: "Spawned TUI Pi",
        cwd: "C:\\Work\\Orbis",
        status: "running",
        locality: "local",
        pid: 71,
        canCloseSession: true,
      }],
    });

    const snap = await manager.readSnapshot(true);
    const mb = 1024 * 1024;
    const piGroup = snap.agents?.find(g => g.agentKind === "pi");
    expect(piGroup).toMatchObject({ locality: "local", memoryBytes: 128 * mb });
    expect(piGroup?.sessions[0]).toMatchObject({
      pid: 70,
      pidCount: 2,
      memoryBytes: 128 * mb,
      terminateMode: "process",
      canTerminate: true,
    });
    expect(snap.agents?.find(g => g.isTerminalGroup)).toBeUndefined();
    expect(snap.orphanCount).toBe(0);
  });
  it("enables individual termination for non-Orbis-spawned local services and processes while keeping remote services non-terminable and avoiding false orphans", async () => {
    const T0 = "1000";
    const T1 = "1001";
    let now = 100_000;
    let liveRows = [
      { pid: 20, parent: 1, started: T0, executable: "/usr/local/bin/node", label: "node", cpuPercent: 1.0, memoryBytes: 64 * 1024 * 1024 },
      { pid: 81, parent: 1, started: T1, executable: "/opt/homebrew/bin/opencode", label: "opencode", cpuPercent: 2.5, memoryBytes: 140 * 1024 * 1024 },
      { pid: 82, parent: 20, started: T1, executable: "/usr/local/bin/agy", label: "agy", cpuPercent: 1.5, memoryBytes: 110 * 1024 * 1024 },
      { pid: 83, parent: 1, started: T1, executable: "/Applications/DeepSeek.app/Contents/MacOS/DeepSeek", label: "DeepSeek", cpuPercent: 3.0, memoryBytes: 220 * 1024 * 1024 },
      { pid: 84, parent: 1, started: T1, executable: "/usr/local/bin/pi", label: "pi", cpuPercent: 1.0, memoryBytes: 90 * 1024 * 1024 },
    ];

    const collector = new HostResourceCollector({
      platform: "darwin",
      uid: 501,
      now: () => now,
      totalMem: () => 16 * 1024 ** 3,
      freeMem: () => 8 * 1024 ** 3,
      cpuCount: () => 8,
      loadAvg1m: () => 1.0,
      exec: async file => {
        if (file.endsWith("memory_pressure")) return "System-wide memory free percentage: 50%\n";
        if (file.endsWith("top")) {
          return ["PID MEM", ...liveRows.map(r => `${r.pid} ${Math.round(r.memoryBytes / (1024 * 1024))}M`)].join("\n");
        }
        return liveRows.map(r => `${r.pid} ${r.parent} 501 ${r.cpuPercent} ${Math.round(r.memoryBytes / 1024)} ${r.started.padEnd(24, " ")} S ${r.executable}`).join("\n");
      },
    });

    let activeRuntimes: ResourceRuntimeSource[] = [
      {
        runtimeId: "pi-ext-1",
        sessionId: "sess-pi-ext-1",
        agentKind: "pi",
        title: "External Terminal Pi",
        cwd: "/Users/test/Orbis",
        status: "running",
        locality: "local",
        pid: 84,
        ownedProcess: false,
        canCloseSession: true,
      },
    ];

    let activeServices: ResourceSharedServiceSource[] = [
      {
        id: "service:opencode",
        agentKind: "opencode",
        label: "OpenCode 服务",
        pid: 81,
        status: "running",
        locality: "local",
        ownedProcess: false,
        canTerminate: true,
        canRestart: false,
      },
      {
        id: "service:agy",
        agentKind: "agy",
        label: "Antigravity ACP 服务",
        pid: 82,
        status: "running",
        locality: "local",
        ownedProcess: true,
        canTerminate: true,
        canRestart: true,
      },
      {
        id: "service:dshDesktop",
        agentKind: "dshDesktop",
        label: "DeepSeek Desktop",
        pid: 83,
        status: "attached",
        locality: "local",
        ownedProcess: false,
        canTerminate: true,
        canRestart: false,
      },
      {
        id: "service:dsh",
        agentKind: "dsh",
        label: "DeepSeek Web 服务",
        pid: null,
        status: "running",
        locality: "remote",
        ownedProcess: false,
        canTerminate: false,
        canRestart: false,
      },
    ];

    const stoppedCalls: { pids: number[]; hasPreserve: boolean }[] = [];
    const hookCalls: string[] = [];
    const afterHookCalls: string[] = [];

    const manager = new HostResourceManager({
      collector,
      hostCorePid: 20,
      stateDir: "/tmp/orbis-test-state",
      runtimes: () => activeRuntimes,
      sharedServices: () => activeServices,
      closeSession: async () => false,
      readProcessCommand: async pid => `cmd-${pid}`,
      liveProcessTable: async (): Promise<ProcessIdentity[]> =>
        liveRows.map(r => ({ pid: r.pid, parent: r.parent, started: r.started.padEnd(24, " "), executable: r.executable })),
      stopProcesses: async (owned, preserve) => {
        stoppedCalls.push({ pids: owned.map(item => item.pid), hasPreserve: preserve !== undefined });
        const killed = new Set(owned.map(item => item.pid));
        liveRows = liveRows.filter(item => !killed.has(item.pid));
      },
      terminateService: async serviceId => {
        hookCalls.push(serviceId);
        if (serviceId === "service:agy") {
          liveRows = liveRows.filter(item => item.pid !== 82);
          activeServices = activeServices.filter(item => item.id !== "service:agy");
          return true;
        }
        return false;
      },
      afterTerminateService: async serviceId => {
        afterHookCalls.push(serviceId);
        if (serviceId === "service:opencode") {
          activeServices = activeServices.filter(item => item.id !== "service:opencode");
        }
        if (serviceId === "service:dshDesktop") {
          activeServices = activeServices.filter(item => item.id !== "service:dshDesktop");
        }
      },
    });

    const snap = await manager.readSnapshot(true);
    expect(snap.sharedServices.find(s => s.id === "service:opencode")?.canTerminate).toBe(true);
    expect(snap.sharedServices.find(s => s.id === "service:agy")?.canTerminate).toBe(true);
    expect(snap.sharedServices.find(s => s.id === "service:dshDesktop")?.canTerminate).toBe(true);
    expect(snap.sharedServices.find(s => s.id === "service:dsh")?.canTerminate).toBe(false);

    // Remote service must reject termination cleanly
    const remoteRes = await manager.executeAction("req-remote", { kind: "terminate_service", serviceId: "service:dsh" });
    expect(remoteRes.ok).toBe(false);
    expect(remoteRes.error).toContain("不在当前电脑上");

    // Non-owned local OpenCode service terminates OS PID cleanly and refreshes service state
    now += 2_000;
    const ocRes = await manager.executeAction("req-oc", { kind: "terminate_service", serviceId: "service:opencode" });
    expect(ocRes.ok).toBe(true);
    expect(ocRes.terminatedCount).toBe(1);
    expect(hookCalls).toContain("service:opencode");
    expect(afterHookCalls).toContain("service:opencode");
    expect(stoppedCalls.at(-1)).toEqual({ pids: [81], hasPreserve: false });
    expect(ocRes.snapshot?.sharedServices.find(s => s.id === "service:opencode")).toBeUndefined();

    // Antigravity ACP service terminates via hook without double-failing when hook already stopped child PID
    now += 2_000;
    const agyRes = await manager.executeAction("req-agy", { kind: "terminate_service", serviceId: "service:agy" });
    expect(agyRes.ok).toBe(true);
    expect(agyRes.terminatedCount).toBe(1);
    expect(agyRes.snapshot?.sharedServices.find(s => s.id === "service:agy")).toBeUndefined();

    // Terminating DeepSeek Desktop from the `进程` tab (terminate_process) routes through service lifecycle and bypasses preserveDshDesktop
    const dshDesktopProc = agyRes.snapshot?.processes.find(p => p.pid === 83);
    expect(dshDesktopProc?.canTerminate).toBe(true);
    now += 2_000;
    const dshProcRes = await manager.executeAction("req-dsh-proc", {
      kind: "terminate_process",
      targetId: dshDesktopProc!.id,
      pid: 83,
    });
    expect(dshProcRes.ok).toBe(true);
    expect(dshProcRes.terminatedCount).toBe(1);
    expect(stoppedCalls.at(-1)).toEqual({ pids: [83], hasPreserve: false });
    expect(afterHookCalls).toContain("service:dshDesktop");

    // If external terminal Pi detaches from Orbis while still running, it must NOT become a false Orbis orphan
    activeRuntimes = [];
    now += 2_000;
    const afterDetach = await manager.readSnapshot(true);
    expect(afterDetach.orphanCount).toBe(0);
    expect(afterDetach.processes.find(p => p.pid === 84)).toBeUndefined();
  });
});

describe("loopback-listener-pid helpers", () => {
  it("classifies loopback endpoints, extracts ports, parses listener PIDs, and memoizes lookups", async () => {
    expect(isLoopbackEndpoint("ws://127.0.0.1:18789")).toBe(true);
    expect(isLoopbackEndpoint("http://localhost:8642/v1")).toBe(true);
    expect(isLoopbackEndpoint("ws://[::1]:9200/ws")).toBe(true);
    expect(isLoopbackEndpoint("wss://gateway.example.test:18789")).toBe(false);
    expect(loopbackEndpointPort("ws://127.0.0.1:18789")).toBe(18789);
    expect(loopbackEndpointPort("wss://gateway.example.test:18789")).toBeUndefined();

    expect(parseLsofListeningPid("p200\np4812\n", 200)).toBe(4812);
    expect(parseSsListeningPid("pid=200 pid=7711\n", 200)).toBe(7711);
    expect(parseNetstatListeningPid("TCP 127.0.0.1:18789 0.0.0.0:0 LISTENING 5002", 18789, 200)).toBe(5002);

    let calls = 0;
    let alive = true;
    const cache = new LoopbackPidCache({
      resolve: async port => {
        calls += 1;
        return port === 18789 ? 6100 : null;
      },
      alive: () => alive,
    });
    const [a, b] = await Promise.all([
      cache.resolveUrl("ws://127.0.0.1:18789"),
      cache.resolveUrl("ws://127.0.0.1:18789"),
    ]);
    expect([a, b, calls]).toEqual([6100, 6100, 1]);
    expect(await cache.resolveUrl("ws://127.0.0.1:18789")).toBe(6100);
    expect(calls).toBe(1);
    alive = false;
    await cache.resolveUrl("ws://127.0.0.1:18789");
    expect(calls).toBe(2);
  });
});

describe("native helper process sampling fast path & fallback", () => {
  it("uses orbis-desktop-helper --sample-footprints on macOS and falls back to /usr/bin/top on failure", async () => {
    const calls: string[] = [];
    let helperFails = false;
    let now = 1_000;
    const collector = new HostResourceCollector({
      platform: "darwin",
      uid: 501,
      now: () => now,
      totalMem: () => 16 * 1024 ** 3,
      freeMem: () => 8 * 1024 ** 3,
      cpuCount: () => 8,
      loadAvg1m: () => 1.25,
      resolveHelperExecutable: () => "/opt/orbis/orbis-desktop-helper",
      exec: async (file, args) => {
        calls.push(`${file} ${args.join(" ")}`);
        if (file === "/bin/ps") {
          return "  500     1   501   3.5  40960 Tue Dec 22 10:00:00 2026 S    /usr/local/bin/node\n";
        }
        if (file === "/usr/bin/memory_pressure") {
          return "System-wide memory free percentage: 60%\n";
        }
        if (file === "/opt/orbis/orbis-desktop-helper") {
          if (helperFails) throw new Error("helper missing");
          return "PID MEM\n500 52428800B\n";
        }
        if (file === "/usr/bin/top") {
          return "PID MEM\n500 48M\n";
        }
        return "";
      },
    });

    const first = await collector.sample(0);
    expect(first.metricKind).toBe("footprint");
    expect(first.processes[0]?.memoryBytes).toBe(52_428_800);
    expect(calls.some(c => c.includes("--sample-footprints"))).toBe(true);
    expect(calls.some(c => c.startsWith("/usr/bin/top"))).toBe(false);

    helperFails = true;
    now += 5_000;
    calls.length = 0;
    const second = await collector.sample(0);
    expect(second.metricKind).toBe("footprint");
    expect(second.processes[0]?.memoryBytes).toBe(48 * 1024 * 1024);
    expect(calls.some(c => c.startsWith("/usr/bin/top"))).toBe(true);
  });

  it("uses orbis-desktop-helper.exe --sample-processes on Windows with exact .NET Ticks parity and falls back cleanly", async () => {
    const calls: string[] = [];
    let helperFails = false;
    let now = 10_000;
    const nativeJson = JSON.stringify([
      {
        pid: 4200,
        parent: 1000,
        started: "639337248000000000",
        executable: "C:\\Program Files\\nodejs\\node.exe",
        hasFullPath: true,
        name: "node",
        workingSet: 104_857_600,
        privateBytes: 83_886_080,
        cpuMs: 250.5,
      },
      {
        pid: 4,
        parent: 0,
        started: "639337200000000000",
        executable: "System",
        hasFullPath: false,
        name: "System",
        workingSet: 262_144,
        privateBytes: 65_536,
        cpuMs: 1200.0,
      },
    ]);

    const tableRows = parseWindowsNativeProcessTableJson(nativeJson);
    expect(tableRows).toEqual([
      {
        pid: 4200,
        parent: 1000,
        started: "639337248000000000",
        executable: "C:\\Program Files\\nodejs\\node.exe",
      },
    ]);

    const collector = new HostResourceCollector({
      platform: "win32",
      now: () => now,
      totalMem: () => 32 * 1024 ** 3,
      freeMem: () => 16 * 1024 ** 3,
      cpuCount: () => 16,
      resolveHelperExecutable: () => "C:\\Orbis\\orbis-desktop-helper.exe",
      exec: async (file, args) => {
        calls.push(file);
        if (file.endsWith("orbis-desktop-helper.exe")) {
          if (helperFails) throw new Error("spawn ENOENT");
          expect(args).toEqual(["--sample-processes"]);
          return nativeJson;
        }
        return JSON.stringify([
          {
            pid: 4200,
            parent: 1000,
            started: "639337248000000000",
            executable: "C:\\Program Files\\nodejs\\node.exe",
            name: "node",
            workingSet: 110_000_000,
            privateBytes: 90_000_000,
            cpuMs: 450.5,
          },
        ]);
      },
    });

    const first = await collector.sample(0);
    expect(calls).toEqual(["C:\\Orbis\\orbis-desktop-helper.exe"]);
    const sampledNode = first.processes.find(p => p.pid === 4200)!;
    expect(sameProcess(sampledNode, tableRows[0]!)).toBe(true);
    expect(sampledNode.memoryBytes).toBe(104_857_600);

    helperFails = true;
    now += 1_000;
    const second = await collector.sample(0);
    expect(calls.at(-1)).toBe("powershell.exe");
    const fallbackNode = second.processes.find(p => p.pid === 4200)!;
    expect(fallbackNode.cpuPercent).toBe(20);
  });
});
