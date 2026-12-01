import Foundation
import Testing
@testable import OrbisCore

@Suite("HostBot (ADR-0102)")
struct HostBotTests {
    @Test("Negotiates host.bot.v1 and parses HostBotSnapshotUi")
    func negotiateAndParse() {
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
            "status": "needs_you",
            "soul": "Rule",
            "memory": "Fact",
            "runningCount": 0,
            "needsYouCount": 1,
            "items": [[
                "id": "item-1", "title": "修复界面", "repoPath": "/repo", "cwd": "/wt/fix",
                "agentKind": "codex", "status": "needs_you", "pendingPrompt": "确认提交",
                "createdAt": 10, "updatedAt": 20,
            ]],
        ])
        #expect(snap?.name == "电脑总管")
        #expect(snap?.needsYouCount == 1)
        #expect(snap?.items.first?.id == "item-1")
    }
}
