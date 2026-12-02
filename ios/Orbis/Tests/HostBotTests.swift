import Foundation
import Testing
@testable import OrbisCore

@Suite("HostBot (ADR-0102)")
struct HostBotTests {
    @Test("Negotiates host.bot.v1, parses managed IDs, and isolates Bot/Worker runtimes and sessions")
    func negotiateParseAndIsolate() {
        let ready: [String: Any] = [
            "type": "device.ready",
            "protocolVersion": 19,
            "hostFeatures": ["device.features", "host.bot.v1"],
            "deviceFeatures": ["host.bot.v1"],
        ]
        #expect(deviceAgentFeatures(ready).contains("host.bot.v1"))
        #expect(readyAdmitsHostBot(ready))

        let snap = parseHostBotSnapshot([
            "revision": 3,
            "enabled": true,
            "name": "电脑总管",
            "agentKind": "claude",
            "availableAgents": ["claude", "codex"],
            "spawnMode": "auto",
            "homeDir": "/Users/test/.orbis/bot/home",
            "sessionId": "s-bot-active",
            "runtimeId": "rt-bot-active",
            "status": "needs_you",
            "soul": "Rule",
            "memory": "Fact",
            "runningCount": 1,
            "needsYouCount": 1,
            "managedRuntimeIds": ["rt-bot-retired"],
            "managedSessionIds": ["s-bot-retired"],
            "items": [[
                "id": "item-1", "title": "修复界面", "repoPath": "/repo", "cwd": "/wt/fix",
                "agentKind": "codex", "sessionId": "s-worker-1", "runtimeId": "rt-worker-1",
                "status": "needs_you", "pendingPrompt": "确认提交",
                "createdAt": 10, "updatedAt": 20,
            ]],
        ])
        #expect(snap?.name == "电脑总管")
        #expect(snap?.needsYouCount == 1)
        #expect(botTabBadgeTone(snap) == "warning")
        #expect(snap?.managedRuntimeIds.contains("rt-bot-retired") == true)
        #expect(snap?.managedRuntimeIds.contains("rt-worker-1") == true)
        #expect(snap?.managedSessionIds.contains("s-bot-retired") == true)

        let botMain = RuntimeSummary(runtimeId: "rt-bot-active", name: "Bot", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "s-bot-active", agentKind: "claude")
        let workerRt = RuntimeSummary(runtimeId: "rt-worker-1", name: "Worker", cwd: "/wt/fix", status: "running", sessionId: "s-worker-1", agentKind: "codex")
        let retiredRt = RuntimeSummary(runtimeId: "rt-bot-retired", name: "Old Bot", cwd: "/Users/test/.orbis/bot/home", status: "idle", sessionId: "s-bot-retired", agentKind: "codex")
        let normalRt = RuntimeSummary(runtimeId: "rt-user-1", name: "User App", cwd: "/Users/test/app", status: "idle", sessionId: "s-user-1", agentKind: "claude")

        #expect(isBotMainRuntime(botMain, snapshot: snap) == true)
        #expect(isBotMainRuntime(workerRt, snapshot: snap) == false)
        #expect(isBotOwnedRuntime(botMain, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(workerRt, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(retiredRt, snapshot: snap) == true)
        #expect(isBotOwnedRuntime(normalRt, snapshot: snap) == false)

        #expect(isBotOwnedSession(sessionId: "s-bot-active", cwd: "/Users/test/.orbis/bot/home", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "codex-history:s-worker-1", cwd: "/wt/fix", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "s-bot-retired", cwd: "/other", snapshot: snap) == true)
        #expect(isBotOwnedSession(sessionId: "s-user-1", cwd: "/Users/test/app", snapshot: snap) == false)

        let dismissSingle = buildHostBotDismissMessage(protocolVersion: 19, requestId: "r1", itemId: "item-1")
        #expect(dismissSingle["itemId"] as? String == "item-1")
        #expect(dismissSingle["clearCompleted"] == nil)
        let dismissCompleted = buildHostBotDismissMessage(protocolVersion: 19, requestId: "r2", clearCompleted: true)
        #expect(dismissCompleted["clearCompleted"] as? Bool == true)
    }
}
