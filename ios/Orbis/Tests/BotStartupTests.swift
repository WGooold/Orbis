import XCTest
@testable import OrbisCore

final class BotStartupTests: XCTestCase {
    private func snapshot(enabled: Bool = true, session: String? = "main") -> HostBotSnapshotUi {
        HostBotSnapshotUi(revision: 1, enabled: enabled, name: "Bot", availableAgents: ["pi"],
                          homeDir: "/tmp", worktreeRoot: nil, sessionId: session, runtimeId: session,
                          status: "idle", soul: "", memory: "", runningCount: 0, needsYouCount: 0, items: [])
    }

    // A complete cold launch, including a secured transport with no authenticated
    // directory and a source checkpoint one publication ahead of the rendered rows.
    func testOnlyOneRevealThroughHandshakeWakeSelectionAndProjection() {
        let snap = snapshot()
        var frames: [AppStartupDestination] = []
        func frame(_ paired: Bool?, known: Bool = false, support: Bool = false,
                   bot: HostBotSnapshotUi? = nil, busy: Bool = false, bound: Bool = false,
                   baseline: Bool = false, pending: Bool = false, rows: Bool = false) {
            let phase = resolveBotChatPresentationPhase(hasReadyChat: bound, hasActiveRuntime: bound,
                connected: true, supportsHostBot: support, botSnapshot: bot, botBusy: busy, botError: nil)
            XCTAssertNotEqual(phase, .coldEmpty)
            let page = botFirstPageReady(hasRows: rows, hasUnprojectedContent: pending, confirmed: baseline, failed: false)
            frames.append(resolveAppStartupDestination(paired: paired, mode: .bot, capabilitiesKnown: known,
                supportsHostBot: support, botSnapshot: bot, botContentReady: phase == .activeChat && !busy && page))
        }
        frame(nil)
        frame(true)
        frame(true, known: true, support: true)
        frame(true, known: true, support: true, bot: snap)
        frame(true, known: true, support: true, bot: snap, busy: true)
        frame(true, known: true, support: true, bot: snap, bound: true)
        frame(true, known: true, support: true, bot: snap, bound: true, baseline: true, pending: true)
        frame(true, known: true, support: true, bot: snap, bound: true, baseline: true, rows: true)
        XCTAssertEqual(frames, Array(repeating: .loading, count: 7) + [.bot])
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
        XCTAssertEqual(route(true, known: true), .classic)
        XCTAssertEqual(route(true, known: true, supports: true, snapshot: snapshot(enabled: false)), .classic)
        XCTAssertEqual(resolveBotChatPresentationPhase(hasReadyChat: false, hasActiveRuntime: false,
            connected: true, supportsHostBot: true, botSnapshot: snapshot(session: nil), botBusy: false, botError: nil), .coldEmpty)
        XCTAssertFalse(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: false, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: true, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: true, hasUnprojectedContent: false, confirmed: false, failed: false))
        XCTAssertTrue(botFirstPageReady(hasRows: false, hasUnprojectedContent: false, confirmed: false, failed: true))
    }
}
