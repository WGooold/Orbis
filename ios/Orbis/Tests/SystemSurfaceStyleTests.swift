import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest
@testable import OrbisCore

final class SystemSurfaceStyleTests: XCTestCase {
    private let reference = String(repeating: "c", count: 64)
    private let focus = String(repeating: "a", count: 64)

    func testSurfaceStyleSyncInLiveActivityDisplayCacheAndDarkResolution() throws {
        let customCloud = CloudStyleSettings(
            ink: .cinnabar,
            finish: .paint,
            pattern: .seal,
            enabled: true,
            corners: true,
            animated: true,
            density: 74,
            depth: 48,
            speed: 1.2
        )
        let style = OrbisSystemSurfaceStyle(
            appearance: "sage",
            colorMode: "system",
            systemDarkHint: true,
            cloudStyle: customCloud
        )
        XCTAssertTrue(style.isSage)
        XCTAssertTrue(style.resolvedDark(environmentDark: nil))
        XCTAssertFalse(style.resolvedDark(environmentDark: false))

        let forcedLight = OrbisSystemSurfaceStyle(appearance: "mist", colorMode: "light", systemDarkHint: true)
        XCTAssertFalse(forcedLight.resolvedDark(environmentDark: true))
        let forcedDark = OrbisSystemSurfaceStyle(appearance: "mist", colorMode: "dark", systemDarkHint: false)
        XCTAssertTrue(forcedDark.resolvedDark(environmentDark: false))

        var cache = LiveActivityDisplayCache()
        cache.reconcile([.init(hostId: "host", name: "Orbis Workstation", pairingKey: "k1", pairingRef: reference)], language: "zh-Hans")
        cache.setSurfaceStyle(style)

        let tempFile = FileManager.default.temporaryDirectory.appendingPathComponent("surface-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tempFile) }
        try cache.write(to: tempFile, prioritizing: "host")
        let loaded = try XCTUnwrap(LiveActivityDisplayCache.read(from: tempFile))
        XCTAssertEqual(loaded.surfaceStyle, style)

        let state = OrbisLiveActivityState(
            phase: "running",
            runningCount: 1,
            pendingCount: 0,
            focusKey: focus,
            agentKind: "claude",
            startedAt: 1_000,
            updatedAt: 9_000
        )
        let presentation = loaded.presentation(
            attributes: OrbisLiveActivityAttributes(hostId: "host", pairingRef: reference),
            state: state,
            isStale: false,
            fallbackLanguage: "zh-Hans"
        )
        XCTAssertEqual(presentation.surfaceStyle, style)
        XCTAssertEqual(presentation.plaqueKind, .running)
    }

    func testPorcelainCloudPlaqueRendererProducesValidImagesAcrossPalettesAndSurfaces() throws {
        for palette in CloudPalette.allCases {
            for finish in CloudFinish.allCases {
                let style = OrbisSystemSurfaceStyle(
                    appearance: palette == .china ? "sage" : "mist",
                    colorMode: "system",
                    systemDarkHint: false,
                    cloudStyle: CloudStyleSettings(ink: palette, finish: finish, pattern: .breeze)
                )
                let lightCard = try XCTUnwrap(PorcelainCloudPlaqueRenderer.renderLiveActivityCardCGImage(
                    widthPt: 368,
                    heightPt: 92,
                    scale: 2.0,
                    cornerRadius: 22,
                    style: style,
                    dark: false,
                    obsidianIsland: false,
                    kind: .running
                ))
                XCTAssertEqual(lightCard.width, 736)
                XCTAssertEqual(lightCard.height, 184)

                let islandWell = try XCTUnwrap(PorcelainCloudPlaqueRenderer.renderLiveActivityCardCGImage(
                    widthPt: 344,
                    heightPt: 46,
                    scale: 2.0,
                    cornerRadius: 15,
                    style: style,
                    dark: true,
                    obsidianIsland: true,
                    kind: .running
                ))
                XCTAssertEqual(islandWell.width, 688)
                XCTAssertEqual(islandWell.height, 92)

                let notifPlaque = try XCTUnwrap(PorcelainCloudPlaqueRenderer.renderNotificationPlaqueCGImage(
                    style: style,
                    dark: palette == .cinnabar,
                    kind: palette == .china ? .attention : .completed,
                    scale: 2.0
                ))
                XCTAssertEqual(notifPlaque.width, 720)
                XCTAssertEqual(notifPlaque.height, 240)
            }
        }
    }
}
