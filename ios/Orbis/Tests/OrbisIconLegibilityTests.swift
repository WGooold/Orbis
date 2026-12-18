import XCTest
@testable import OrbisCore

final class OrbisIconLegibilityTests: XCTestCase {
    func testSmallLightAvatarsHaveAnInsetEdgeWithoutDoublingTheSelectionOutline() {
        for size: CGFloat in [16, 20, 24] {
            XCTAssertEqual(OrbisBotAvatarTreatment(dark: false, size: size, status: "idle", selected: false).outlineWidth, 1)
            XCTAssertEqual(OrbisBotAvatarTreatment(dark: false, size: size, status: "idle", selected: true).outlineWidth, 0)
            XCTAssertEqual(OrbisBotAvatarTreatment(dark: true, size: size, status: "idle", selected: false).outlineWidth, 0)
        }
        XCTAssertEqual(OrbisBotAvatarTreatment(dark: false, size: 40, status: "idle", selected: false).outlineWidth, 0.75)
    }

    func testOfflineMutesTheArtworkWithoutFadingItsSilhouette() {
        for dark in [false, true] {
            let offline = OrbisBotAvatarTreatment(dark: dark, size: 20, status: "offline", selected: false)
            let online = OrbisBotAvatarTreatment(dark: dark, size: 20, status: "idle", selected: false)
            XCTAssertEqual(online.imageOpacity, 1)
            XCTAssertEqual(online.saturation, 1)
            XCTAssertTrue((0.82...0.90).contains(offline.imageOpacity))
            XCTAssertTrue((0.5...0.7).contains(offline.saturation))
            XCTAssertEqual(offline.outlineWidth, online.outlineWidth)
        }
    }

    func testStatusAndSelectionEdgesAreHeavierWithoutFillingTheSmallRing() {
        XCTAssertGreaterThan(OrbisIconLegibility.statusStroke, 1.5)
        XCTAssertLessThanOrEqual(OrbisIconLegibility.statusStroke, 2)
        XCTAssertGreaterThan(OrbisIconLegibility.selectionStroke, 1.5)
        XCTAssertLessThanOrEqual(OrbisIconLegibility.selectionStroke, 2)
    }
}
