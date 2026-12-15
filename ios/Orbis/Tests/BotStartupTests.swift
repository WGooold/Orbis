import XCTest
@testable import OrbisCore

final class BotStartupTests: XCTestCase {
    private func snapshot(enabled: Bool = true, session: String? = "main") -> HostBotSnapshotUi {
        HostBotSnapshotUi(revision: 1, enabled: enabled, name: "Bot", availableAgents: ["pi"],
                          homeDir: "/tmp", worktreeRoot: nil, sessionId: session, runtimeId: session,
                          status: "idle", soul: "", memory: "", runningCount: 0, needsYouCount: 0, items: [])
    }

    // Launch routing depends only on local persisted state: never block the
    // shell on network handshakes, while keeping phase != .coldEmpty until
    // connected + confirmed so the welcome screen never flashes before active chat.
    func testLocalFirstLaunchNeverBlocksOnNetworkAndNeverFlashesColdEmpty() {
        let snap = snapshot()
        var destinations: [AppStartupDestination] = []
        func step(_ paired: Bool?, known: Bool = false, support: Bool = false,
                  bot: HostBotSnapshotUi? = nil, busy: Bool = false, bound: Bool = false,
                  connected: Bool = true, disconnected: Bool = false) -> BotChatPresentationPhase {
            destinations.append(resolveAppStartupDestination(paired: paired, mode: .bot,
                capabilitiesKnown: known, supportsHostBot: support, botSnapshot: bot))
            return resolveBotChatPresentationPhase(hasReadyChat: bound, hasActiveRuntime: bound,
                connected: connected, supportsHostBot: support, botSnapshot: bot, botBusy: busy,
                botError: nil, disconnected: disconnected)
        }
        XCTAssertEqual(step(nil, connected: false, disconnected: true), .disconnected)
        XCTAssertEqual(step(true, connected: false, disconnected: true), .disconnected)
        XCTAssertEqual(step(true, connected: false, disconnected: false), .loading)
        XCTAssertEqual(step(true, known: true, support: true), .loading)
        XCTAssertEqual(step(true, known: true, support: true, bot: snap), .loading)
        XCTAssertEqual(step(true, known: true, support: true, bot: snap, busy: true), .loading)
        XCTAssertEqual(step(true, known: true, support: true, bot: snap, bound: true), .activeChat)
        XCTAssertEqual(destinations, [.loading, .bot, .bot, .bot, .bot, .bot, .bot])
    }

    func testConfirmedFallbacksAndEmptyPage() {
        func route(_ paired: Bool?, mode: OrbisAppMode = .bot, known: Bool = false,
                   supports: Bool = false, snapshot: HostBotSnapshotUi? = nil) -> AppStartupDestination {
            resolveAppStartupDestination(paired: paired, mode: mode, capabilitiesKnown: known,
                supportsHostBot: supports, botSnapshot: snapshot, botContentReady: false)
        }
        XCTAssertEqual(route(nil, mode: .classic), .loading)
        XCTAssertEqual(route(false), .pairing)
        XCTAssertEqual(route(true, mode: .classic), .classic)
        XCTAssertEqual(route(true, mode: .bot), .bot)
        XCTAssertEqual(route(true, known: true), .classic)
        XCTAssertEqual(route(true, known: true, supports: true, snapshot: snapshot(enabled: false)), .classic)
        XCTAssertEqual(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false,
            connected: false, supportsHostBot: false, botSnapshot: nil, botBusy: false, botError: nil, disconnected: true), .disconnected)
        XCTAssertEqual(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false,
            connected: true, supportsHostBot: true, botSnapshot: snapshot(session: nil), botBusy: false, botError: nil), .coldEmpty)
        XCTAssertFalse(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: false, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: true, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: true, hasUnprojectedContent: false, confirmed: false, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: false, failed: true))
    }
}
