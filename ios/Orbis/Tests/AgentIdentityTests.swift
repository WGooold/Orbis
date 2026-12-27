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

}
