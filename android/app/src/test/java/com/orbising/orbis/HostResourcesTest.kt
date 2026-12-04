package com.orbising.orbis

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HostResourcesTest {
    @Test
    fun parsesSnapshotAndNegotiatesFeature() {
        val ready = Json.parseToJsonElement(
            """{"type":"device.ready","protocolVersion":19,"hostFeatures":["device.features","host.resources.v1"],"deviceFeatures":["host.resources.v1"],"dshDesktop":null}"""
        ).jsonObject
        assertTrue(readyAdmitsHostResources(ready))
        assertTrue(HOST_FEATURE_RESOURCES in deviceAgentFeatures(ready))

        val raw = Json.parseToJsonElement(
            """
            {
              "timestamp": 1700000000000,
              "platform": "darwin",
              "summary": {
                "metricKind": "footprint",
                "trackedBytes": 536870912,
                "totalBytes": 17179869184,
                "availableBytes": 8589934592,
                "usedBytes": 8589934592,
                "usedRatio": 0.5,
                "cpuCores": 8,
                "totalCpuPercent": 14.5,
                "loadAvg1m": 1.6,
                "ownerSplit": { "hostBytes": 134217728, "agentBytes": 268435456, "terminalBytes": 134217728 }
              },
              "hostSelf": {
                "total": { "pidCount": 2, "cpuPercent": 2.0, "memoryBytes": 134217728 },
                "history": [120000000, 134217728],
                "core": { "pid": 200, "pidCount": 1, "cpuPercent": 1.5, "memoryBytes": 100000000 },
                "helpers": { "pidCount": 1, "cpuPercent": 0.5, "memoryBytes": 34217728 }
              },
              "workspaces": [
                {
                  "id": "/Users/dev/Orbis",
                  "cwd": "/Users/dev/Orbis",
                  "name": "Orbis",
                  "isUnattributed": false,
                  "cpuPercent": 12.5,
                  "memoryBytes": 268435456,
                  "history": [250000000, 268435456],
                  "sessions": [
                    {
                      "id": "session:pi-1",
                      "runtimeId": "pi-1",
                      "sessionId": "s-1",
                      "agentKind": "pi",
                      "title": "Build Resource Manager",
                      "cwd": "/Users/dev/Orbis",
                      "status": "running",
                      "pid": 301,
                      "pidCount": 2,
                      "cpuPercent": 12.5,
                      "memoryBytes": 268435456,
                      "canTerminate": true,
                      "terminateMode": "process"
                    }
                  ],
                  "processes": []
                }
              ],
              "sharedServices": [],
              "processes": [
                {
                  "id": "proc:401:abcd",
                  "pid": 401,
                  "ppid": 1,
                  "label": "pi",
                  "command": "pi --headless",
                  "cwd": "/Users/dev/Old",
                  "agentKind": "pi",
                  "sessionId": null,
                  "sessionTitle": null,
                  "kind": "orphan",
                  "isOrphan": true,
                  "pidCount": 1,
                  "cpuPercent": 0.2,
                  "memoryBytes": 134217728,
                  "canTerminate": true
                }
              ],
              "orphanCount": 1
            }
            """.trimIndent()
        ).jsonObject

        val snap = parseHostResourceSnapshot(raw)
        assertEquals("darwin", snap.platform)
        assertEquals("footprint", snap.summary.metricKind)
        assertEquals(1, snap.orphanCount)
        assertEquals("Orbis", snap.workspaces.single().name)
        assertEquals("pi", snap.resolvedAgentGroups().single().agentKind)
        assertEquals(268435456L, snap.resolvedAgentGroups().single().memoryBytes)
        assertEquals("512 MB", formatResourceBytes(snap.summary.trackedBytes))
        assertEquals("16.0 GB", formatResourceBytes(snap.summary.totalBytes))
        assertEquals("14.5%", formatResourceCpu(snap.summary.totalCpuPercent))

        // Verify legacy fallback merges Codex Desktop service + its session into one Agent group
        val codexRaw = Json.parseToJsonElement(
            """
            {
              "timestamp": 1700000000000,
              "platform": "darwin",
              "summary": {
                "metricKind": "footprint",
                "trackedBytes": 400000000,
                "totalBytes": 17179869184,
                "availableBytes": 8589934592,
                "usedBytes": 8589934592,
                "usedRatio": 0.5,
                "cpuCores": 8,
                "totalCpuPercent": 4.2,
                "loadAvg1m": 1.0,
                "ownerSplit": { "hostBytes": 0, "agentBytes": 400000000, "terminalBytes": 0 }
              },
              "hostSelf": {
                "total": { "pidCount": 1, "cpuPercent": 0.0, "memoryBytes": 0 },
                "history": [],
                "core": { "pid": 200, "pidCount": 1, "cpuPercent": 0.0, "memoryBytes": 0 },
                "helpers": { "pidCount": 0, "cpuPercent": 0.0, "memoryBytes": 0 }
              },
              "workspaces": [
                {
                  "id": "/Users/dev/Orbis",
                  "cwd": "/Users/dev/Orbis",
                  "name": "Orbis",
                  "isUnattributed": false,
                  "cpuPercent": 0.0,
                  "memoryBytes": 0,
                  "history": [],
                  "sessions": [
                    {
                      "id": "session:codex-desktop:1",
                      "runtimeId": "codex-desktop:1",
                      "sessionId": "t-1",
                      "agentKind": "codexDesktop",
                      "title": "Fix Layout",
                      "cwd": "/Users/dev/Orbis",
                      "status": "running",
                      "pid": null,
                      "pidCount": 0,
                      "cpuPercent": 0.0,
                      "memoryBytes": 0,
                      "canTerminate": false,
                      "terminateMode": "none"
                    }
                  ],
                  "processes": []
                }
              ],
              "sharedServices": [
                {
                  "id": "service:codexDesktop",
                  "agentKind": "codexDesktop",
                  "label": "Codex Desktop",
                  "pid": 9001,
                  "pidCount": 3,
                  "status": "attached",
                  "cpuPercent": 4.2,
                  "memoryBytes": 400000000,
                  "canTerminate": false,
                  "canRestart": false
                }
              ],
              "processes": [],
              "orphanCount": 0
            }
            """.trimIndent()
        ).jsonObject
        val mergedGroups = parseHostResourceSnapshot(codexRaw).resolvedAgentGroups()
        assertEquals(1, mergedGroups.size)
        assertEquals("codexDesktop", mergedGroups.single().agentKind)
        assertEquals(400000000L, mergedGroups.single().memoryBytes)
        assertEquals(1, mergedGroups.single().sessions.size)
        assertEquals(1, mergedGroups.single().services.size)

        val actMsg = buildHostResourcesActionPayload(19, buildJsonObject { put("kind", "cleanup_orphans") }, "conn:test")
        assertEquals("host.resources.action", actMsg["type"]?.toString()?.trim('"'))
    }

    @Test
    fun fallbackBadgeDistinguishesStartingDesktopLocalAndRemote() {
        val raw = Json.parseToJsonElement(
            """
            {
              "timestamp": 1700000000000,
              "platform": "darwin",
              "summary": {
                "metricKind": "footprint",
                "trackedBytes": 0,
                "totalBytes": 17179869184,
                "availableBytes": 8589934592,
                "usedBytes": 8589934592,
                "usedRatio": 0.5,
                "cpuCores": 8,
                "totalCpuPercent": 0.0,
                "loadAvg1m": 1.0,
                "ownerSplit": { "hostBytes": 0, "agentBytes": 0, "terminalBytes": 0 }
              },
              "hostSelf": {
                "total": { "pidCount": 1, "cpuPercent": 0.0, "memoryBytes": 0 },
                "history": [],
                "core": { "pid": 200, "pidCount": 1, "cpuPercent": 0.0, "memoryBytes": 0 },
                "helpers": { "pidCount": 0, "cpuPercent": 0.0, "memoryBytes": 0 }
              },
              "agents": [
                {
                  "id": "agent:openclaw",
                  "agentKind": "openclaw",
                  "label": "OpenClaw",
                  "isTerminalGroup": false,
                  "locality": "local",
                  "cpuPercent": 0.0,
                  "memoryBytes": 0,
                  "history": [],
                  "services": [{
                    "id": "service:openclaw",
                    "agentKind": "openclaw",
                    "label": "OpenClaw Gateway",
                    "pid": null,
                    "pidCount": 0,
                    "status": "running",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": 0,
                    "canTerminate": false,
                    "canRestart": false
                  }],
                  "sessions": [],
                  "processes": []
                },
                {
                  "id": "agent:opencode",
                  "agentKind": "opencode",
                  "label": "OpenCode",
                  "isTerminalGroup": false,
                  "locality": "local",
                  "cpuPercent": 0.0,
                  "memoryBytes": 0,
                  "history": [],
                  "services": [{
                    "id": "service:opencode",
                    "agentKind": "opencode",
                    "label": "OpenCode 服务",
                    "pid": null,
                    "pidCount": 0,
                    "status": "starting",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": 0,
                    "canTerminate": false,
                    "canRestart": false
                  }],
                  "sessions": [],
                  "processes": []
                },
                {
                  "id": "agent:codexDesktop",
                  "agentKind": "codexDesktop",
                  "label": "Codex Desktop",
                  "isTerminalGroup": false,
                  "locality": "local",
                  "cpuPercent": 0.0,
                  "memoryBytes": 0,
                  "history": [],
                  "services": [{
                    "id": "service:codexDesktop",
                    "agentKind": "codexDesktop",
                    "label": "Codex Desktop",
                    "pid": null,
                    "pidCount": 0,
                    "status": "attached",
                    "locality": "local",
                    "cpuPercent": 0.0,
                    "memoryBytes": 0,
                    "canTerminate": false,
                    "canRestart": false
                  }],
                  "sessions": [],
                  "processes": []
                },
                {
                  "id": "agent:hermes",
                  "agentKind": "hermes",
                  "label": "Hermes Agent",
                  "isTerminalGroup": false,
                  "locality": "remote",
                  "cpuPercent": 0.0,
                  "memoryBytes": 0,
                  "history": [],
                  "services": [],
                  "sessions": [{
                    "id": "session:hermes:1",
                    "runtimeId": "hermes:1",
                    "sessionId": "hermes:1",
                    "agentKind": "hermes",
                    "locality": "remote",
                    "title": "SSH Session",
                    "cwd": "/srv/work",
                    "status": "running",
                    "pid": null,
                    "pidCount": 0,
                    "cpuPercent": 0.0,
                    "memoryBytes": 0,
                    "canTerminate": false,
                    "terminateMode": "none"
                  }],
                  "processes": []
                }
              ],
              "workspaces": [],
              "sharedServices": [],
              "processes": [],
              "orphanCount": 0
            }
            """.trimIndent()
        ).jsonObject
        val groups = parseHostResourceSnapshot(raw).resolvedAgentGroups()
        assertEquals(4, groups.size)
        assertEquals(L10n.tr("本机"), groups.single { it.agentKind == "openclaw" }.fallbackBadgeText())
        assertEquals(L10n.tr("启动中"), groups.single { it.agentKind == "opencode" }.fallbackBadgeText())
        assertEquals(L10n.tr("桌面托管"), groups.single { it.agentKind == "codexDesktop" }.fallbackBadgeText())
        assertEquals(L10n.tr("远程"), groups.single { it.agentKind == "hermes" }.fallbackBadgeText())
    }
}
