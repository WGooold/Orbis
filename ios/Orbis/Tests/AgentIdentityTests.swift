import XCTest
@testable import OrbisCore

final class AgentIdentityTests: XCTestCase {
    // AGENT-MARK-01: verify every known identity, including desktop aliases, has a
    // dedicated asset instead of inheriting legacy Pi or a generic terminal icon.
    func testKnownKindsUseTheirAgentAsset() {
        for (kind, asset) in [
            "pi": "AgentPi", "codex": "AgentCodex", "codexDesktop": "AgentCodex",
            "dsh": "AgentDeepSeek", "dshDesktop": "AgentDeepSeek", "claude": "AgentClaude",
            "kimiCode": "AgentKimi", "openclaw": "AgentOpenClaw", "hermes": "AgentHermes",
            "opencode": "AgentOpenCode", "geminiWeb": "AgentGemini",
        ] {
            XCTAssertEqual(AgentIdentity(kind: kind)?.assetName(dark: false), asset, kind)
        }
        XCTAssertEqual(AgentIdentity(kind: "opencode")?.assetName(dark: true), "AgentOpenCodeDark")
        XCTAssertEqual(AgentIdentity(kind: "kimiCode")?.original, true)
        XCTAssertEqual(AgentIdentity(kind: "opencode")?.original, true)
        XCTAssertNil(AgentIdentity(kind: "future-agent"))
    }
    func testGeminiWebIdentityNegotiationAndViewClose() throws {
        let legacy: [String: Any] = ["hostFeatures": ["device.features"]]
        let offer: [String: Any] = ["hostFeatures": ["device.features", geminiWebFeature]]
        let ack: [String: Any] = ["hostFeatures": ["device.features", geminiWebFeature], "deviceFeatures": [geminiWebFeature]]

        XCTAssertFalse(deviceAgentFeatures(legacy).contains(geminiWebFeature))
        XCTAssertTrue(deviceAgentFeatures(offer).contains(geminiWebFeature))
        XCTAssertFalse(readyAdmitsGeminiWeb(offer))
        XCTAssertTrue(readyAdmitsGeminiWeb(ack))
        XCTAssertEqual(runtimeAgentKind("gemini-web:conv-1"), "geminiWeb")
        XCTAssertEqual(AgentIdentity(kind: "geminiWeb")?.title, "Gemini Web")

        let runtime = try JSONDecoder().decode(RuntimeSummary.self, from: JSONSerialization.data(withJSONObject: [
            "runtimeId": "gemini-web:conv-1", "name": "Gemini Web", "cwd": "/repo", "status": "idle",
            "sessionId": "gemini-web:conv-1", "agentKind": "geminiWeb",
        ]))
        XCTAssertTrue(runtime.viewOnlyClose)

        XCTAssertEqual(geminiWebDialStatus("attached")?.label, "已连接")
        XCTAssertEqual(geminiWebDialStatus("attached", reason: "已连接 Chrome Gemini 网页（扩展 v1.5.1 可更新至 v1.6.4）")?.label, "扩展可更新")
        XCTAssertEqual(geminiWebDialStatus("attached", reason: "已连接 Chrome Gemini 网页（扩展 v1.5.1 可更新至 v1.6.4）")?.tone, "warning")
        XCTAssertEqual(geminiWebDialStatus("waitingExtension", reason: "检测到 Chrome 扩展可更新（v1.5.1 → v1.6.4）")?.label, "扩展可更新")
        XCTAssertEqual(geminiWebDialStatus("noGeminiTab")?.label, "桥已就绪")
        XCTAssertEqual(geminiWebDialStatus("waitingExtension")?.tone, "warning")
        XCTAssertEqual(geminiWebDialStatus("blocked")?.label, "需网页登录/验证")
        XCTAssertEqual(geminiWebDialStatus("error")?.tone, "error")
        XCTAssertNil(geminiWebDialStatus("disabled"))

        let viewCloseOffer: [String: Any] = ["hostFeatures": ["device.features", runtimeCloseFeature, runtimeViewCloseFeature]]
        XCTAssertTrue(deviceAgentFeatures(viewCloseOffer).contains(runtimeViewCloseFeature))
        XCTAssertEqual(SlashCommand.viewCloseCapability, "orbis-exit-view")
    }

    func testCustomExtAgentsHydrateMonogramBrandAndCloseSemantics() {
        defer { AgentCatalog.updateCustomAgents([]) }
        XCTAssertEqual(AgentIdentity(kind: "ext.cursor-agent")?.monogram, "CA")
        XCTAssertEqual(AgentIdentity(kind: "ext.cursor-agent")?.title, "Cursor Agent")
        XCTAssertEqual(AgentCatalog.runtimeAgentKind("ext.cursor-agent:sess-1"), "ext.cursor-agent")
        XCTAssertNil(AgentCatalog.runtimeAgentKind("ext.cursor-agent"))
        XCTAssertNil(AgentCatalog.runtimeAgentKind("ext.cursor-agent:"))

        let specs = parseCustomAgentSpecs([
            [
                "kind": "ext.cursor-agent",
                "slug": "cursor-agent",
                "title": "Cursor Agent",
                "shortTitle": "Cursor",
                "lightHex": "#2B5B84",
                "darkHex": "#8CC4F7",
                "monogram": "CR",
                "variantBadge": "desktop",
                "transport": "acp-ws",
                "viewOnlyClose": false,
            ],
            [
                "kind": "ext.aider-tui",
                "slug": "aider-tui",
                "title": "Aider TUI",
                "shortTitle": "Aider",
                "lightHex": "#2E6B5E",
                "darkHex": "#84D9C5",
                "monogram": "AI",
                "transport": "loopback",
                "viewOnlyClose": true,
            ],
        ])
        AgentCatalog.updateCustomAgents(specs)
        XCTAssertEqual(AgentIdentity(kind: "ext.cursor-agent")?.monogram, "CR")
        XCTAssertEqual(AgentCatalog.drawerFilterTitle(for: "ext.cursor-agent"), "Cursor Agent")
        XCTAssertEqual(AgentCatalog.botDisplayName(for: "ext.cursor-agent"), "Cursor")
        XCTAssertEqual(AgentCatalog.accentHex(for: "ext.cursor-agent", dark: false), 0x2B5B84)
        XCTAssertEqual(AgentCatalog.accentHex(for: "ext.cursor-agent", dark: true), 0x8CC4F7)
        XCTAssertFalse(AgentCatalog.isViewOnlyClose("ext.cursor-agent"))
        XCTAssertTrue(AgentCatalog.isViewOnlyClose("ext.aider-tui"))

        let readyOffer: [String: Any] = ["hostFeatures": ["device.features", "agent.ext.v1"]]
        XCTAssertTrue(deviceAgentFeatures(readyOffer).contains("agent.ext.v1"))

        let closeCmd = SlashCommand(name: SlashCommand.closeCapability, description: "close", source: "builtin", closeGeneration: "gen-1")
        let viewCloseCmd = SlashCommand(name: SlashCommand.viewCloseCapability, description: "view-close", source: "builtin", closeGeneration: "gen-2")
        let acpRuntime = RuntimeSummary(runtimeId: "ext.cursor-agent:s1", name: "S1", cwd: "/tmp", status: "idle", sessionId: "ext.cursor-agent:s1", agentKind: "ext.cursor-agent")
        let tuiRuntime = RuntimeSummary(runtimeId: "ext.aider-tui:s2", name: "S2", cwd: "/tmp", status: "idle", sessionId: "ext.aider-tui:s2", agentKind: "ext.aider-tui")
        XCTAssertEqual(acpRuntime.remoteCloseCommand([closeCmd, viewCloseCmd], negotiated: true)?.name, SlashCommand.closeCapability)
        XCTAssertEqual(tuiRuntime.remoteCloseCommand([closeCmd, viewCloseCmd], negotiated: true)?.name, SlashCommand.viewCloseCapability)
    }
}
