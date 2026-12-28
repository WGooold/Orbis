import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
#if canImport(SwiftUI)
import SwiftUI
#endif
#if canImport(UIKit)
import UIKit
#endif
#if canImport(UserNotifications)
import UserNotifications
#endif

/// Cloud color palette, finish craft, and background pattern choices shared across mobile clients
/// and system extensions (Live Activity Widget, Dynamic Island, and Notification Service).
enum CloudPalette: String, CaseIterable, Codable, Hashable, Sendable {
    case gold, china, cinnabar
}

enum CloudFinish: String, CaseIterable, Codable, Hashable, Sendable {
    case paint, line, relief
}

enum CloudPattern: String, CaseIterable, Codable, Hashable, Sendable {
    case breeze, seal, weave, plain
}

struct CloudStyleSettings: Equatable, Hashable, Codable, Sendable {
    var ink: CloudPalette = .china
    var finish: CloudFinish = .paint
    var pattern: CloudPattern = .breeze
    var enabled: Bool = true
    var corners: Bool = true
    var animated: Bool = true
    var density: Int = 62
    var depth: Int = 38
    var speed: Double = 1.0

    static let defaults = CloudStyleSettings()

    var showsForeground: Bool { enabled && density > 0 }
    var showsGround: Bool { enabled && depth > 0 && pattern != .plain }
    var showsCorners: Bool { showsForeground && corners }
    var foregroundOpacity: Double { Double(density) / 100.0 }
    var depthScale: Double { Double(depth) / 38.0 }
    var glazeMultiplier: Double { finish == .relief ? 0.69 : 1.0 }

    func normalized() -> CloudStyleSettings {
        var copy = self
        copy.density = min(100, max(0, copy.density))
        copy.depth = min(100, max(0, copy.depth))
        let clampedSpeed = copy.speed.isFinite ? min(2.0, max(0.2, copy.speed)) : 1.0
        copy.speed = (clampedSpeed * 10).rounded() / 10
        return copy
    }

    func selectingInk(_ next: CloudPalette) -> CloudStyleSettings {
        var copy = self
        copy.ink = next
        copy.enabled = true
        if copy.density == 0 && (copy.depth == 0 || copy.pattern == .plain) {
            copy.density = Self.defaults.density
        }
        return copy.normalized()
    }

    func selectingFinish(_ next: CloudFinish) -> CloudStyleSettings {
        var copy = self
        copy.finish = next
        return copy.normalized()
    }

    func selectingPattern(_ next: CloudPattern) -> CloudStyleSettings {
        var copy = self
        copy.pattern = next
        if next != .plain {
            copy.enabled = true
            if copy.depth == 0 { copy.depth = Self.defaults.depth }
        }
        return copy.normalized()
    }

    func settingDensity(_ next: Int) -> CloudStyleSettings {
        var copy = self
        copy.density = next
        if next > 0 { copy.enabled = true }
        return copy.normalized()
    }

    func settingDepth(_ next: Int) -> CloudStyleSettings {
        var copy = self
        copy.depth = next
        if next > 0 { copy.enabled = true }
        return copy.normalized()
    }

    func settingSpeed(_ next: Double) -> CloudStyleSettings {
        var copy = self
        copy.speed = next
        copy.animated = true
        return copy.normalized()
    }

    private enum Keys {
        static let ink = "orbis.cloud.ink"
        static let finish = "orbis.cloud.finish"
        static let pattern = "orbis.cloud.pattern"
        static let enabled = "orbis.cloud.enabled"
        static let corners = "orbis.cloud.corners"
        static let animated = "orbis.cloud.animated"
        static let density = "orbis.cloud.density"
        static let depth = "orbis.cloud.depth"
        static let speed = "orbis.cloud.speed"
    }

    static func load(from store: UserDefaults = .standard) -> CloudStyleSettings {
        var value = defaults
        if let raw = store.string(forKey: Keys.ink), let ink = CloudPalette(rawValue: raw) { value.ink = ink }
        if let raw = store.string(forKey: Keys.finish), let finish = CloudFinish(rawValue: raw) { value.finish = finish }
        if let raw = store.string(forKey: Keys.pattern), let pattern = CloudPattern(rawValue: raw) { value.pattern = pattern }
        if store.object(forKey: Keys.enabled) != nil { value.enabled = store.bool(forKey: Keys.enabled) }
        if store.object(forKey: Keys.corners) != nil { value.corners = store.bool(forKey: Keys.corners) }
        if store.object(forKey: Keys.animated) != nil { value.animated = store.bool(forKey: Keys.animated) }
        if store.object(forKey: Keys.density) != nil { value.density = store.integer(forKey: Keys.density) }
        if store.object(forKey: Keys.depth) != nil { value.depth = store.integer(forKey: Keys.depth) }
        if store.object(forKey: Keys.speed) != nil { value.speed = store.double(forKey: Keys.speed) }
        return value.normalized()
    }

    func save(to store: UserDefaults = .standard) {
        let clean = normalized()
        store.set(clean.ink.rawValue, forKey: Keys.ink)
        store.set(clean.finish.rawValue, forKey: Keys.finish)
        store.set(clean.pattern.rawValue, forKey: Keys.pattern)
        store.set(clean.enabled, forKey: Keys.enabled)
        store.set(clean.corners, forKey: Keys.corners)
        store.set(clean.animated, forKey: Keys.animated)
        store.set(clean.density, forKey: Keys.density)
        store.set(clean.depth, forKey: Keys.depth)
        store.set(clean.speed, forKey: Keys.speed)
    }
}

/// Visual tokens synced from the main app to Live Activity, Dynamic Island, and Notification extensions.
/// Carries zero user content, session IDs, or pairing credentials.
struct OrbisSystemSurfaceStyle: Codable, Equatable, Hashable, Sendable {
    var appearance: String = "mist"
    var colorMode: String = "system"
    var systemDarkHint: Bool = false
    var cloudStyle: CloudStyleSettings = .defaults

    static let defaults = OrbisSystemSurfaceStyle()

    var isSage: Bool { appearance == "sage" }

    func resolvedDark(environmentDark: Bool? = nil) -> Bool {
        switch colorMode {
        case "dark": return true
        case "light": return false
        default: return environmentDark ?? systemDarkHint
        }
    }

    static func currentFromDefaults(store: UserDefaults = .standard, systemDark: Bool = false) -> Self {
        let appearance = store.string(forKey: "orbis.appearance") ?? "mist"
        let colorMode = store.string(forKey: "orbis.colorMode") ?? "system"
        return OrbisSystemSurfaceStyle(
            appearance: appearance == "sage" ? "sage" : "mist",
            colorMode: ["light", "dark"].contains(colorMode) ? colorMode : "system",
            systemDarkHint: systemDark,
            cloudStyle: CloudStyleSettings.load(from: store)
        )
    }

    static func notificationStyleURL(bundle: Bundle = .main) -> URL? {
        #if os(iOS)
        guard let group = bundle.object(forInfoDictionaryKey: "OrbisNotificationAppGroup") as? String,
              !group.isEmpty, !group.contains("$("),
              let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            return nil
        }
        return folder.appendingPathComponent("surface-style.json")
        #else
        return nil
        #endif
    }

    static func read(from url: URL?) -> Self? {
        guard let url, let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: 8192), data.count <= 8192 else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }

    func write(to url: URL) throws {
        let data = try JSONEncoder().encode(self)
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
    }
}

enum PorcelainPlaqueKind: String, Codable, Hashable, Sendable {
    case running, attention, completed, failed, resting
}

struct OrbisSurfacePalette: Sendable {
    let dark: Bool
    let sage: Bool

    init(dark: Bool, sage: Bool) {
        self.dark = dark
        self.sage = sage
    }

    private func pick(_ mistLight: UInt32, _ mistDark: UInt32, _ sageLight: UInt32, _ sageDark: UInt32) -> UInt32 {
        sage ? (dark ? sageDark : sageLight) : (dark ? mistDark : mistLight)
    }

    var baseHex: UInt32 { pick(0xE6EBF4, 0x23262E, 0xE0E7DF, 0x33393D) }
    var liftHex: UInt32 { pick(0xEDF1F8, 0x292D36, 0xE8EEE5, 0x3A4246) }
    var topHex: UInt32 { pick(0xF3F6FB, 0x2F333D, 0xF0F5ED, 0x424B50) }
    var lightHex: UInt32 { pick(0xFFFFFF, 0x363C4A, 0xF8FBF5, 0x4C585D) }
    var shadowHex: UInt32 { pick(0xA6B2C6, 0x0A0C11, 0xB2C0B0, 0x1A2225) }
    var textHex: UInt32 { pick(0x232A36, 0xDDE1E9, 0x2F4235, 0xEFF3F0) }
    var secondaryHex: UInt32 { pick(0x4A5364, 0xB8C0CE, 0x4F6153, 0xBAC7C2) }
    var faintHex: UInt32 { pick(0x737D90, 0x858D9C, 0x6E7F6F, 0x8E9C97) }
    var accentHex: UInt32 { pick(0x2F5287, 0xAFC6E6, 0x41603F, 0xA9DDC1) }
    var outlineHex: UInt32 { pick(0xC9D1DE, 0x3A4150, 0xC7D1C5, 0x4A5653) }
    var errorHex: UInt32 { dark ? 0xFFB4AB : 0xAD241C }
    var successHex: UInt32 { pick(0x1A6A4D, 0x84D6B3, 0x1A6A4D, 0x8FDDB8) }
    var warningHex: UInt32 { dark ? 0xF2C26B : 0x845000 }
    var shadeOpacity: CGFloat { dark ? 0.70 : (sage ? 0.65 : 0.55) }
    var highlightOpacity: CGFloat { dark || sage ? (sage && dark ? 0.72 : 0.82) : 0.92 }

    // Obsidian Glazed Porcelain tokens tailored for Dynamic Island's hardware-black shell.
    static let islandWellHex: UInt32 = 0x131720
    static let islandLiftHex: UInt32 = 0x1C212D
    static let islandTopHex: UInt32 = 0x232A38
    static let islandLightHex: UInt32 = 0x444F68
    static let islandShadowHex: UInt32 = 0x040508
    static let islandTextHex: UInt32 = 0xEEF2F9
    static let islandSecondaryHex: UInt32 = 0xA6B0C2

    static func cloudColors(palette: CloudPalette, finish: CloudFinish, dark: Bool) -> (
        wash: UInt32, ink: UInt32, foil: UInt32, gilt: UInt32, glint: UInt32, keyline: UInt32
    ) {
        if finish == .relief {
            let tone: UInt32 = dark ? 0xBACDD2 : (palette == .china ? 0x52647A : (palette == .cinnabar ? 0x745F54 : 0x5C7074))
            return (tone, tone, tone, tone, dark ? 0xE6F0F3 : 0xFFFFFF, 0xBACDD2)
        }
        switch palette {
        case .gold:
            return dark
                ? (0x6599A1, 0xC4DFDD, 0xFFDF99, 0xEFCB8B, 0xFFFFDD, 0xEFCB8B)
                : (0x5C8B92, 0x275C69, 0xEFCB8B, 0xB18950, 0xFFF4C9, 0xD9B372)
        case .china:
            return dark
                ? (0x7FACDF, 0xD8EFFF, 0xD1E4FA, 0x99C4F5, 0xFFFFFF, 0x9CC6F7)
                : (0x739CCB, 0x3B6CAB, 0xD1E4FA, 0x547FB3, 0xFFFFFF, 0x6B99CF)
        case .cinnabar:
            return dark
                ? (0xE4856E, 0xFFD4B6, 0xFFD591, 0xFFEAA0, 0xFFFFD3, 0xF3B89A)
                : (0xCF7964, 0xB94A32, 0xFFD591, 0xB37A42, 0xFFF2C0, 0xD4785C)
        }
    }

    func statusHex(for kind: PorcelainPlaqueKind, cloud: CloudStyleSettings) -> UInt32 {
        switch kind {
        case .attention: return warningHex
        case .failed: return errorHex
        case .completed: return successHex
        case .resting: return secondaryHex
        case .running:
            if !cloud.enabled { return accentHex }
            let inks = Self.cloudColors(palette: cloud.ink, finish: cloud.finish, dark: dark)
            return cloud.finish == .relief ? accentHex : inks.gilt
        }
    }
}

/// Pure CoreGraphics renderer for Tactile Porcelain & Cloud Rhythm Live Activity cards,
/// Dynamic Island obsidian-porcelain wells, and iOS Notification hero/seal attachments.
enum PorcelainCloudPlaqueRenderer {
    private static let rgbSpace = CGColorSpaceCreateDeviceRGB()

    static func cgColor(_ hex: UInt32, alpha: CGFloat = 1.0) -> CGColor {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        return CGColor(colorSpace: rgbSpace, components: [r, g, b, max(0, min(1, alpha))])
            ?? CGColor(gray: 0.5, alpha: alpha)
    }

    // Authentic Ruyi-Cloud & Flowing-Mist cubic contours from shared/cloud-rhythm.json.
    private static let plumeSilhouette: [CGFloat] = [
        -3, 115, 48, 108, 46, 74, 100, 85, 127, 91, 136, 82, 142, 73, 118, 84, 94, 68, 77, 80,
        93, 58, 112, 70, 122, 57, 116, 39, 134, 22, 155, 27, 166, 2, 205, -4, 224, 14, 248, 6,
        271, 17, 276, 37, 300, 32, 318, 51, 313, 70, 341, 77, 345, 106, 326, 118, 311, 128,
        302, 119, 286, 128, 274, 144, 245, 143, 231, 131, 203, 149, 168, 139, 166, 118,
        134, 127, 115, 97, 81, 110, 71, 114, 63, 120, 48, 119, 65, 116, 62, 106, 80, 102,
        50, 102, 39, 122, -3, 115
    ]

    private static let plumePrimaryScrolls: [[CGFloat]] = [
        [29, 110, 65, 99, 62, 82, 113, 91, 150, 98, 166, 64, 185, 54, 211, 39, 239, 49, 242, 72,
         245, 99, 213, 112, 198, 97, 188, 88, 192, 72, 205, 70, 214, 68, 221, 78, 214, 83],
        [125, 53, 125, 42, 133, 34, 143, 37, 143, 43, 147, 46, 154, 46, 171, 46, 173, 11, 210, 25],
        [264, 60, 277, 39, 302, 42, 305, 63, 310, 91, 275, 100, 267, 82, 261, 70, 274, 61,
         281, 68, 284, 71, 281, 76, 278, 74]
    ]

    private static let plumeInnerScrolls: [[CGFloat]] = [
        [32, 112, 61, 105, 73, 88, 108, 96, 156, 108, 166, 70, 188, 59, 209, 47, 233, 55,
         236, 72, 241, 93, 216, 106, 202, 94, 194, 87, 198, 76, 205, 75, 211, 74, 211, 79, 208, 80],
        [190, 78, 180, 89, 193, 110, 212, 111, 244, 114, 257, 75, 239, 57, 226, 43, 236, 28,
         253, 34, 261, 37, 261, 46, 256, 48, 249, 50, 246, 43, 251, 42],
        [136, 58, 153, 68, 178, 38, 185, 33, 202, 20, 216, 39, 233, 23, 244, 13, 263, 23, 268, 36]
    ]

    private static let wispSilhouette: [CGFloat] = [
        0, 60, 42, 59, 49, 36, 87, 45, 104, 50, 126, 47, 135, 32, 127, 14, 145, 4, 158, 12,
        167, -2, 194, -3, 200, 14, 221, 9, 230, 28, 218, 41, 230, 53, 213, 69, 196, 60,
        187, 73, 168, 74, 156, 64, 145, 68, 137, 65, 130, 61, 101, 59, 96, 76, 68, 72,
        94, 69, 91, 57, 105, 58, 62, 48, 42, 74, 0, 60
    ]

    private static let wispScrolls: [[CGFloat]] = [
        [7, 61, 54, 61, 46, 39, 99, 51, 134, 58, 143, 22, 162, 25, 185, 28, 171, 53, 160, 46,
         156, 43, 159, 38, 162, 41],
        [200, 14, 186, 14, 179, 32, 188, 43, 195, 52, 205, 44, 203, 36, 202, 32, 196, 33, 198, 36]
    ]

    private static let tracerRibbon: [CGFloat] = [
        -3, 117, 54, 110, 50, 79, 97, 86, 129, 91, 138, 47, 164, 46, 181, 45, 187, 63, 178, 71,
        167, 81, 158, 70, 166, 65
    ]

    private static let riverSweepWash: [CGFloat] = [
        -60, 25, 69, 92, 82, 22, 169, 54, 226, 75, 256, 14, 358, 39, 274, 35, 221, 107,
        158, 67, 100, 30, 53, 107, -60, 25
    ]

    private static let riverSweepRibbon: [CGFloat] = [
        -24, 61, 79, 9, 182, 103, 260, 54, 301, 28, 351, 29, 382, 48
    ]

    private static let sparkDiamonds: [(CGFloat, CGFloat, CGFloat)] = [
        (115.4, 38.1, 1.8), (141.4, 21.9, 1.3), (167.9, 100.2, 1.5),
        (129.5, 73.5, 1.4), (158.8, 93.0, 1.7), (81.0, 95.8, 1.6),
        (172.0, 57.9, 1.5), (123.0, 47.4, 1.4)
    ]

    private static func makeCubicPath(_ coords: [CGFloat]) -> CGPath {
        let path = CGMutablePath()
        guard coords.count >= 8 else { return path }
        path.move(to: CGPoint(x: coords[0], y: coords[1]))
        var i = 2
        while i + 5 < coords.count {
            path.addCurve(
                to: CGPoint(x: coords[i + 4], y: coords[i + 5]),
                control1: CGPoint(x: coords[i], y: coords[i + 1]),
                control2: CGPoint(x: coords[i + 2], y: coords[i + 3])
            )
            i += 6
        }
        return path
    }

    private static func makeContinuousRoundedPath(_ rect: CGRect, radius: CGFloat) -> CGPath {
        let r = min(radius, min(rect.width, rect.height) * 0.5)
        return CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil)
    }

    /// Renders a Tactile Porcelain + Cloud Rhythm surface image for Lock Screen Live Activities
    /// or Dynamic Island's expanded obsidian-porcelain tray.
    static func renderLiveActivityCardCGImage(
        widthPt: CGFloat,
        heightPt: CGFloat,
        scale: CGFloat = 3.0,
        cornerRadius: CGFloat = 22.0,
        style: OrbisSystemSurfaceStyle = .defaults,
        dark: Bool,
        obsidianIsland: Bool = false,
        kind: PorcelainPlaqueKind = .running,
        includeCornerCloud: Bool = true,
        calmTrailingText: Bool? = nil
    ) -> CGImage? {
        let safeW = max(48, min(900, widthPt))
        let safeH = max(32, min(420, heightPt))
        let safeScale = max(1.0, min(3.0, scale))
        let pxW = max(1, Int(ceil(safeW * safeScale)))
        let pxH = max(1, Int(ceil(safeH * safeScale)))
        guard let ctx = CGContext(
            data: nil,
            width: pxW,
            height: pxH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: rgbSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        // Flip to top-left UIKit/SwiftUI coordinate space.
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: safeScale, y: -safeScale)

        let bounds = CGRect(x: 0, y: 0, width: safeW, height: safeH)
        let cardPath = makeContinuousRoundedPath(bounds, radius: cornerRadius)
        ctx.addPath(cardPath)
        ctx.clip()

        let palette = OrbisSurfacePalette(dark: dark, sage: style.isSage)
        let cloud = style.cloudStyle
        let inks = OrbisSurfacePalette.cloudColors(palette: cloud.ink, finish: cloud.finish, dark: obsidianIsland || dark)

        // 1. Base Porcelain or Obsidian Well Fill + subtle 135° ceramic glaze gradient.
        if obsidianIsland {
            drawLinearGradient(
                in: ctx,
                rect: bounds,
                colors: [
                    cgColor(OrbisSurfacePalette.islandWellHex, alpha: 0.96),
                    cgColor(OrbisSurfacePalette.islandLiftHex, alpha: 0.92)
                ],
                locations: [0.0, 1.0],
                start: CGPoint(x: 0, y: 0),
                end: CGPoint(x: safeW, y: safeH)
            )
        } else {
            drawLinearGradient(
                in: ctx,
                rect: bounds,
                colors: [
                    cgColor(palette.liftHex, alpha: 1.0),
                    cgColor(palette.baseHex, alpha: 1.0)
                ],
                locations: [0.0, 0.72],
                start: CGPoint(x: 0, y: 0),
                end: CGPoint(x: safeW * 0.85, y: safeH)
            )
        }

        // 2. Underglaze Background Cloud Pattern (流岚 Breeze / 团云 Seal / 暗锦 Weave).
        if includeCornerCloud, cloud.showsGround {
            let groundGain = min(1.0, CGFloat(cloud.depthScale * cloud.glazeMultiplier) * (obsidianIsland ? 0.24 : (dark ? 0.28 : 0.30)))
            if groundGain > 0.01 {
                drawUnderglazeGround(
                    in: ctx,
                    bounds: bounds,
                    pattern: cloud.pattern,
                    finish: cloud.finish,
                    washHex: inks.wash,
                    inkHex: inks.ink,
                    giltHex: inks.gilt,
                    alpha: groundGain
                )
            }
        }

        // 3. Trailing-Bottom Ruyi Cloud Rhythm Corner Engraving + Tapered Gilt Tracer.
        if includeCornerCloud, cloud.showsCorners {
            let shouldCalmTrailing = calmTrailingText ?? obsidianIsland
            let baseFactor: CGFloat = obsidianIsland ? 0.56 : (shouldCalmTrailing ? (dark ? 0.70 : 0.74) : (dark ? 0.78 : 0.84))
            let cornerGain = min(1.0, CGFloat(cloud.foregroundOpacity) * baseFactor)
            if cornerGain > 0.01 {
                drawCornerCloudEngraving(
                    in: ctx,
                    bounds: bounds,
                    finish: cloud.finish,
                    kind: kind,
                    inks: inks,
                    dark: obsidianIsland || dark,
                    alpha: cornerGain,
                    insetTrailing: (obsidianIsland || shouldCalmTrailing) ? 8.0 : 7.0,
                    insetBottom: (obsidianIsland || shouldCalmTrailing) ? 2.0 : 3.5,
                    calmTrailingTextZone: shouldCalmTrailing
                )
            }
        }

        // 4. Tactile Porcelain Rim Bevel (VITALITY-01 135° Specular Rim) or Obsidian Recessed Lip (ADR-0138 PW04).
        if obsidianIsland {
            // Top-left recessed inner shadow + bottom-lip specular gilt/porcelain glaze highlight.
            let insetRect = bounds.insetBy(dx: 0.6, dy: 0.6)
            let insetPath = makeContinuousRoundedPath(insetRect, radius: max(4, cornerRadius - 0.6))
            ctx.saveGState()
            ctx.addPath(insetPath)
            ctx.replacePathWithStrokedPath()
            ctx.clip()
            drawLinearGradient(
                in: ctx,
                rect: bounds,
                colors: [
                    cgColor(OrbisSurfacePalette.islandShadowHex, alpha: 0.85),
                    cgColor(OrbisSurfacePalette.islandLightHex, alpha: 0.18),
                    cgColor(kind == .running || kind == .attention ? inks.keyline : OrbisSurfacePalette.islandLightHex,
                            alpha: kind == .running || kind == .attention ? 0.52 : 0.30)
                ],
                locations: [0.0, 0.55, 1.0],
                start: CGPoint(x: safeW * 0.2, y: 0),
                end: CGPoint(x: safeW * 0.75, y: safeH)
            )
            ctx.restoreGState()
        } else {
            let rimRect = bounds.insetBy(dx: 0.65, dy: 0.65)
            let rimPath = makeContinuousRoundedPath(rimRect, radius: max(4, cornerRadius - 0.65))
            ctx.saveGState()
            ctx.addPath(rimPath)
            ctx.replacePathWithStrokedPath()
            ctx.clip()
            drawLinearGradient(
                in: ctx,
                rect: bounds,
                colors: [
                    cgColor(palette.lightHex, alpha: 0.86 * palette.highlightOpacity),
                    cgColor(palette.lightHex, alpha: 0.22 * palette.highlightOpacity),
                    cgColor(palette.outlineHex, alpha: 0.18),
                    cgColor(palette.shadowHex, alpha: 0.34 * palette.shadeOpacity)
                ],
                locations: [0.0, 0.38, 0.62, 1.0],
                start: CGPoint(x: 0, y: 0),
                end: CGPoint(x: safeW, y: safeH)
            )
            ctx.restoreGState()
        }

        return ctx.makeImage()
    }

    /// Renders a 3:1 wide Tactile Porcelain + Cloud Rhythm Notification Hero Plaque (e.g. 720x240 px).
    /// The rightmost 1:1 square (`x: 0.6667..1.0`) houses a centered Tactile Porcelain Seal Medallion
    /// so iOS collapsed banners display a crisp square porcelain-cloud seal while long-press expansion
    /// reveals the full flowing Cloud Rhythm porcelain plaque.
    static func renderNotificationPlaqueCGImage(
        style: OrbisSystemSurfaceStyle = .defaults,
        dark: Bool,
        kind: PorcelainPlaqueKind = .completed,
        scale: CGFloat = 2.0
    ) -> CGImage? {
        let widthPt: CGFloat = 360
        let heightPt: CGFloat = 120
        let safeScale = max(1.0, min(3.0, scale))
        let pxW = Int(widthPt * safeScale)
        let pxH = Int(heightPt * safeScale)
        guard let ctx = CGContext(
            data: nil,
            width: pxW,
            height: pxH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: rgbSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }

        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: safeScale, y: -safeScale)

        let bounds = CGRect(x: 0, y: 0, width: widthPt, height: heightPt)
        let palette = OrbisSurfacePalette(dark: dark, sage: style.isSage)
        let cloud = style.cloudStyle
        let inks = OrbisSurfacePalette.cloudColors(palette: cloud.ink, finish: cloud.finish, dark: dark)
        let statusColorHex = palette.statusHex(for: kind, cloud: cloud)

        // 1. Porcelain Base Plate
        drawLinearGradient(
            in: ctx,
            rect: bounds,
            colors: [
                cgColor(palette.liftHex, alpha: 1.0),
                cgColor(palette.baseHex, alpha: 1.0)
            ],
            locations: [0.0, 0.78],
            start: CGPoint(x: 0, y: 0),
            end: CGPoint(x: widthPt, y: heightPt)
        )

        // 2. Recessed Tactile Inner Plaque Tray (inset-sm frame across full banner)
        let trayRect = bounds.insetBy(dx: 10, dy: 10)
        let trayPath = makeContinuousRoundedPath(trayRect, radius: 18)
        ctx.saveGState()
        ctx.addPath(trayPath)
        ctx.clip()

        if cloud.showsGround {
            drawUnderglazeGround(
                in: ctx,
                bounds: trayRect,
                pattern: cloud.pattern,
                finish: cloud.finish,
                washHex: inks.wash,
                inkHex: inks.ink,
                giltHex: inks.gilt,
                alpha: min(0.45, CGFloat(cloud.depthScale * cloud.glazeMultiplier) * 0.34)
            )
        }

        // Flowing Cloud River across left -> center leading into the right seal.
        if cloud.showsForeground {
            let fgGain = min(1.0, CGFloat(cloud.foregroundOpacity) * 0.88)
            ctx.saveGState()
            ctx.translateBy(x: 14, y: 18)
            ctx.scaleBy(x: 0.76, y: 0.78)
            let washPath = makeCubicPath(riverSweepWash)
            if cloud.finish == .paint {
                ctx.addPath(washPath)
                ctx.setFillColor(cgColor(inks.wash, alpha: 0.24 * fgGain))
                ctx.fillPath()
            }
            ctx.addPath(washPath)
            ctx.setStrokeColor(cgColor(inks.ink, alpha: 0.42 * fgGain))
            ctx.setLineWidth(1.3)
            ctx.strokePath()

            let ribbonPath = makeCubicPath(riverSweepRibbon)
            if cloud.finish != .relief {
                ctx.addPath(ribbonPath)
                ctx.setStrokeColor(cgColor(inks.foil, alpha: 0.28 * fgGain))
                ctx.setLineWidth(4.2)
                ctx.setLineCap(.round)
                ctx.strokePath()
            }
            ctx.addPath(ribbonPath)
            ctx.setStrokeColor(cgColor(inks.gilt, alpha: 0.78 * fgGain))
            ctx.setLineWidth(1.85)
            ctx.setLineCap(.round)
            ctx.strokePath()
            ctx.restoreGState()

            // Corner Ruyi Plume embracing the seal on the right third.
            drawCornerCloudEngraving(
                in: ctx,
                bounds: bounds,
                finish: cloud.finish,
                kind: kind == .completed ? .running : kind,
                inks: inks,
                dark: dark,
                alpha: fgGain,
                fadeLeftFraction: 0.18
            )
        }

        // Inner shadow of recessed tray (top-left dark shade, bottom-right bright highlight).
        ctx.addPath(trayPath)
        ctx.setStrokeColor(cgColor(palette.outlineHex, alpha: dark ? 0.45 : 0.65))
        ctx.setLineWidth(1.0)
        ctx.strokePath()
        ctx.restoreGState()

        // 3. Left Porcelain Brand Cartouche (visible on long-press expanded plaque)
        drawLeftPorcelainCartouche(in: ctx, palette: palette, inks: inks, kind: kind, statusHex: statusColorHex)

        // 4. Right 1:1 Square Zone (x: 240..360, center = (300, 60)): Raised Tactile Porcelain & Cloud Seal!
        let sealCenter = CGPoint(x: 300, y: 60)
        let sealRadius: CGFloat = 37
        drawRaisedPorcelainSeal(
            in: ctx,
            center: sealCenter,
            radius: sealRadius,
            palette: palette,
            inks: inks,
            statusHex: statusColorHex,
            kind: kind,
            showCloudHalo: cloud.showsForeground
        )

        // 5. Outer 1px Specular Glaze Rim
        let outerRim = makeContinuousRoundedPath(bounds.insetBy(dx: 0.75, dy: 0.75), radius: 16)
        ctx.saveGState()
        ctx.addPath(outerRim)
        ctx.replacePathWithStrokedPath()
        ctx.clip()
        drawLinearGradient(
            in: ctx,
            rect: bounds,
            colors: [
                cgColor(palette.lightHex, alpha: 0.85 * palette.highlightOpacity),
                cgColor(palette.outlineHex, alpha: 0.22),
                cgColor(palette.shadowHex, alpha: 0.35 * palette.shadeOpacity)
            ],
            locations: [0.0, 0.52, 1.0],
            start: CGPoint(x: 0, y: 0),
            end: CGPoint(x: widthPt, y: heightPt)
        )
        ctx.restoreGState()

        return ctx.makeImage()
    }

    #if canImport(UIKit)
    static func renderLiveActivityCardUIImage(
        widthPt: CGFloat,
        heightPt: CGFloat,
        scale: CGFloat = 3.0,
        cornerRadius: CGFloat = 22.0,
        style: OrbisSystemSurfaceStyle = .defaults,
        dark: Bool,
        obsidianIsland: Bool = false,
        kind: PorcelainPlaqueKind = .running,
        includeCornerCloud: Bool = true,
        calmTrailingText: Bool? = nil
    ) -> UIImage? {
        guard let cg = renderLiveActivityCardCGImage(
            widthPt: widthPt,
            heightPt: heightPt,
            scale: scale,
            cornerRadius: cornerRadius,
            style: style,
            dark: dark,
            obsidianIsland: obsidianIsland,
            kind: kind,
            includeCornerCloud: includeCornerCloud,
            calmTrailingText: calmTrailingText
        ) else { return nil }
        return UIImage(cgImage: cg, scale: max(1.0, min(3.0, scale)), orientation: .up)
    }
    #endif

    #if canImport(UserNotifications)
    ///Normalized clipping rect selecting the right 1:1 square (240x240 of 720x240) for collapsed banners.
    static let sealThumbnailClippingRect = CGRect(x: 2.0 / 3.0, y: 0.0, width: 1.0 / 3.0, height: 1.0)

    static func makeNotificationAttachment(
        identifier: String = "orbis-porcelain-seal",
        style: OrbisSystemSurfaceStyle,
        dark: Bool? = nil,
        kind: PorcelainPlaqueKind
    ) -> UNNotificationAttachment? {
        let resolvedDark = style.resolvedDark(environmentDark: dark)
        guard let cg = renderNotificationPlaqueCGImage(style: style, dark: resolvedDark, kind: kind, scale: 2.0) else {
            return nil
        }
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orbis-notif-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
            let fileURL = tempDir.appendingPathComponent("\(identifier).png")
            guard let dest = CGImageDestinationCreateWithURL(
                fileURL as CFURL,
                UTType.png.identifier as CFString,
                1,
                nil
            ) else {
                try? FileManager.default.removeItem(at: tempDir)
                return nil
            }
            CGImageDestinationAddImage(dest, cg, nil)
            guard CGImageDestinationFinalize(dest) else {
                try? FileManager.default.removeItem(at: tempDir)
                return nil
            }
            let options: [AnyHashable: Any] = [
                UNNotificationAttachmentOptionsThumbnailClippingRectKey: sealThumbnailClippingRect.dictionaryRepresentation
            ]
            let attachment = try UNNotificationAttachment(identifier: identifier, url: fileURL, options: options)
            try? FileManager.default.removeItem(at: tempDir)
            return attachment
        } catch {
            try? FileManager.default.removeItem(at: tempDir)
            return nil
        }
    }
    #endif

    // MARK: - Private Vector & Lighting Helpers

    private static func drawLinearGradient(
        in ctx: CGContext,
        rect: CGRect,
        colors: [CGColor],
        locations: [CGFloat],
        start: CGPoint,
        end: CGPoint
    ) {
        guard let gradient = CGGradient(
            colorsSpace: rgbSpace,
            colors: colors as CFArray,
            locations: locations
        ) else { return }
        ctx.saveGState()
        ctx.clip(to: rect)
        ctx.drawLinearGradient(
            gradient,
            start: start,
            end: end,
            options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
        ctx.restoreGState()
    }

    private static func drawUnderglazeGround(
        in ctx: CGContext,
        bounds: CGRect,
        pattern: CloudPattern,
        finish: CloudFinish,
        washHex: UInt32,
        inkHex: UInt32,
        giltHex: UInt32,
        alpha: CGFloat
    ) {
        guard pattern != .plain, alpha > 0.005 else { return }
        ctx.saveGState()
        ctx.clip(to: bounds)
        switch pattern {
        case .breeze:
            ctx.saveGState()
            ctx.beginTransparencyLayer(in: bounds, auxiliaryInfo: nil)
            ctx.saveGState()
            ctx.translateBy(x: bounds.minX - 18, y: bounds.minY + bounds.height * 0.12)
            let sx = max(0.55, bounds.width / 340.0)
            let sy = max(0.45, bounds.height / 118.0)
            ctx.scaleBy(x: sx, y: sy)
            let wash = makeCubicPath(riverSweepWash)
            if finish == .paint {
                ctx.addPath(wash)
                ctx.setFillColor(cgColor(washHex, alpha: alpha * 0.44))
                ctx.fillPath()
            }
            ctx.addPath(wash)
            ctx.setStrokeColor(cgColor(inkHex, alpha: alpha * 0.48))
            ctx.setLineWidth(0.95)
            ctx.strokePath()
            ctx.restoreGState()
            // Gentle left-to-right text-zone clearance so left-aligned labels stay crisp.
            if let fade = CGGradient(
                colorsSpace: rgbSpace,
                colors: [
                    cgColor(0x000000, alpha: 0.22),
                    cgColor(0x000000, alpha: 0.55),
                    cgColor(0x000000, alpha: 1.0)
                ] as CFArray,
                locations: [0.0, 0.48, 0.85]
            ) {
                ctx.setBlendMode(.destinationIn)
                ctx.drawLinearGradient(
                    fade,
                    start: CGPoint(x: bounds.minX, y: bounds.midY),
                    end: CGPoint(x: bounds.maxX, y: bounds.midY),
                    options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
                )
            }
            ctx.endTransparencyLayer()
            ctx.restoreGState()

        case .seal:
            // Concentric Cloud Roundel Medallion (团云纹) framed cleanly inside card bounds.
            let r = min(bounds.width * 0.22, bounds.height * 0.41, 46.0)
            let center = CGPoint(x: bounds.maxX - r * 1.65, y: bounds.midY)
            ctx.setStrokeColor(cgColor(inkHex, alpha: alpha * 0.68))
            ctx.setLineWidth(1.0)
            ctx.strokeEllipse(in: CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2))
            ctx.strokeEllipse(in: CGRect(x: center.x - r * 0.72, y: center.y - r * 0.72, width: r * 1.44, height: r * 1.44))
            for idx in 0..<4 {
                ctx.saveGState()
                ctx.translateBy(x: center.x, y: center.y)
                ctx.rotate(by: CGFloat(idx) * (.pi * 0.5) + 0.28)
                let petal = CGMutablePath()
                petal.move(to: CGPoint(x: r * 0.22, y: 0))
                petal.addCurve(
                    to: CGPoint(x: r * 0.64, y: 0),
                    control1: CGPoint(x: r * 0.30, y: -r * 0.34),
                    control2: CGPoint(x: r * 0.62, y: -r * 0.26)
                )
                petal.addCurve(
                    to: CGPoint(x: r * 0.42, y: r * 0.12),
                    control1: CGPoint(x: r * 0.66, y: r * 0.16),
                    control2: CGPoint(x: r * 0.48, y: r * 0.22)
                )
                ctx.addPath(petal)
                ctx.setStrokeColor(cgColor(idx % 2 == 0 ? inkHex : giltHex, alpha: alpha * 0.80))
                ctx.setLineWidth(1.1)
                ctx.setLineCap(.round)
                ctx.strokePath()
                ctx.restoreGState()
            }

        case .weave:
            // Diagonal Cloud-Knot Brocade Lattice (暗锦纹) with soft left-side text clearance.
            let stepX: CGFloat = 38
            let stepY: CGFloat = 28
            var row = 0
            var y = bounds.minY + 10
            while y < bounds.maxY + stepY * 0.5 {
                var x = bounds.minX + (row % 2 == 0 ? 14 : 14 + stepX * 0.5)
                while x < bounds.maxX + stepX * 0.5 {
                    let horizontalWeight = max(0.14, min(1.0, (x - bounds.minX) / max(1, bounds.width)))
                    let localAlpha = alpha * 0.66 * horizontalWeight
                    ctx.saveGState()
                    ctx.translateBy(x: x, y: y)
                    let knot = CGMutablePath()
                    knot.move(to: CGPoint(x: -8.5, y: 0))
                    knot.addCurve(to: CGPoint(x: 0, y: -5.5), control1: CGPoint(x: -8.5, y: -4.5), control2: CGPoint(x: -3.8, y: -5.5))
                    knot.addCurve(to: CGPoint(x: 8.5, y: 0), control1: CGPoint(x: 3.8, y: -5.5), control2: CGPoint(x: 8.5, y: -4.5))
                    knot.addCurve(to: CGPoint(x: 0, y: 5.5), control1: CGPoint(x: 8.5, y: 4.5), control2: CGPoint(x: 3.8, y: 5.5))
                    knot.addCurve(to: CGPoint(x: -8.5, y: 0), control1: CGPoint(x: -3.8, y: 5.5), control2: CGPoint(x: -8.5, y: 4.5))
                    ctx.addPath(knot)
                    ctx.setStrokeColor(cgColor(inkHex, alpha: localAlpha))
                    ctx.setLineWidth(0.9)
                    ctx.strokePath()
                    ctx.setFillColor(cgColor(giltHex, alpha: localAlpha * 0.88))
                    ctx.fillEllipse(in: CGRect(x: -1.15, y: -1.15, width: 2.3, height: 2.3))
                    ctx.restoreGState()
                    x += stepX
                }
                y += stepY
                row += 1
            }

        case .plain:
            break
        }
        ctx.restoreGState()
    }

    private static func drawCornerCloudEngraving(
        in ctx: CGContext,
        bounds: CGRect,
        finish: CloudFinish,
        kind: PorcelainPlaqueKind,
        inks: (wash: UInt32, ink: UInt32, foil: UInt32, gilt: UInt32, glint: UInt32, keyline: UInt32),
        dark: Bool,
        alpha: CGFloat,
        fadeLeftFraction: CGFloat = 0.36,
        insetTrailing: CGFloat = 4.0,
        insetBottom: CGFloat = 2.0,
        calmTrailingTextZone: Bool = false
    ) {
        let artW: CGFloat = 188
        let artH: CGFloat = 134
        let boxW = min(bounds.width * 0.46, bounds.height * 1.82, 196)
        let boxH = min(bounds.height * 0.84, boxW * (artH / artW))
        guard boxW > 16, boxH > 12 else { return }

        let originX = bounds.maxX - boxW - insetTrailing
        let originY = bounds.maxY - boxH - insetBottom

        ctx.saveGState()
        ctx.beginTransparencyLayer(in: CGRect(x: originX, y: originY, width: boxW, height: boxH), auxiliaryInfo: nil)

        ctx.saveGState()
        ctx.translateBy(x: originX, y: originY)
        ctx.scaleBy(x: boxW / artW, y: boxH / artH)

        // Upper floating wisp cloud
        ctx.saveGState()
        ctx.translateBy(x: 42, y: 8)
        ctx.scaleBy(x: 0.62, y: 0.62)
        let wispPath = makeCubicPath(wispSilhouette)
        if finish == .paint {
            ctx.addPath(wispPath)
            ctx.setFillColor(cgColor(inks.wash, alpha: (dark ? 0.24 : 0.20) * alpha))
            ctx.fillPath()
        } else if finish == .relief {
            ctx.saveGState()
            ctx.translateBy(x: 1.1, y: 1.1)
            ctx.addPath(wispPath)
            ctx.setStrokeColor(cgColor(0xFFFFFF, alpha: (dark ? 0.20 : 0.55) * alpha))
            ctx.setLineWidth(1.8)
            ctx.strokePath()
            ctx.restoreGState()
        }
        ctx.addPath(wispPath)
        ctx.setStrokeColor(cgColor(inks.ink, alpha: (dark ? 0.52 : 0.46) * alpha))
        ctx.setLineWidth(finish == .line ? 1.55 : 1.25)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()
        for scroll in wispScrolls {
            ctx.addPath(makeCubicPath(scroll))
            ctx.setStrokeColor(cgColor(inks.ink, alpha: (dark ? 0.62 : 0.56) * alpha))
            ctx.setLineWidth(1.35)
            ctx.setLineCap(.round)
            ctx.strokePath()
        }
        ctx.restoreGState()

        // Lower-right main Ruyi Cloud Plume
        ctx.saveGState()
        ctx.translateBy(x: 16, y: 28)
        ctx.scaleBy(x: 0.52, y: 0.52)
        let plumePath = makeCubicPath(plumeSilhouette)
        if finish == .paint {
            ctx.addPath(plumePath)
            ctx.setFillColor(cgColor(inks.wash, alpha: (dark ? 0.30 : 0.25) * alpha))
            ctx.fillPath()
        } else if finish == .relief {
            ctx.saveGState()
            ctx.translateBy(x: 1.4, y: 1.4)
            ctx.addPath(plumePath)
            ctx.setStrokeColor(cgColor(0xFFFFFF, alpha: (dark ? 0.22 : 0.62) * alpha))
            ctx.setLineWidth(2.2)
            ctx.strokePath()
            ctx.restoreGState()
        }
        ctx.addPath(plumePath)
        ctx.setStrokeColor(cgColor(inks.ink, alpha: (dark ? 0.72 : 0.66) * alpha))
        ctx.setLineWidth(finish == .line ? 1.9 : 1.55)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()

        for scroll in plumePrimaryScrolls {
            ctx.addPath(makeCubicPath(scroll))
            ctx.setStrokeColor(cgColor(inks.ink, alpha: (dark ? 0.78 : 0.70) * alpha))
            ctx.setLineWidth(1.7)
            ctx.setLineCap(.round)
            ctx.strokePath()
        }
        for scroll in plumeInnerScrolls {
            ctx.addPath(makeCubicPath(scroll))
            ctx.setStrokeColor(cgColor(inks.wash, alpha: (dark ? 0.60 : 0.54) * alpha))
            ctx.setLineWidth(1.15)
            ctx.setLineCap(.round)
            ctx.strokePath()
        }
        ctx.restoreGState()

        // Three-stroke Tapered Gold / Cobalt / Cinnabar Tracer & Stardust Sparks for active states.
        if finish != .relief && (kind == .running || kind == .attention || kind == .completed) {
            let tracerPath = makeCubicPath(tracerRibbon)
            let tracerBoost: CGFloat = kind == .running ? 1.0 : 0.74
            // Layer 1: Wide foil wake
            ctx.addPath(tracerPath)
            ctx.setStrokeColor(cgColor(inks.foil, alpha: 0.28 * alpha * tracerBoost))
            ctx.setLineWidth(4.0)
            ctx.setLineCap(.round)
            ctx.strokePath()
            // Layer 2: Rich metallic gilt body
            ctx.addPath(tracerPath)
            ctx.setStrokeColor(cgColor(inks.gilt, alpha: 0.90 * alpha * tracerBoost))
            ctx.setLineWidth(2.1)
            ctx.setLineCap(.round)
            ctx.strokePath()
            // Layer 3: Bright porcelain glint highlight along crest
            ctx.addPath(tracerPath)
            ctx.setStrokeColor(cgColor(inks.glint, alpha: 0.72 * alpha * tracerBoost))
            ctx.setLineWidth(0.95)
            ctx.setLineCap(.round)
            ctx.strokePath()

            if kind == .running {
                for (sx, sy, sr) in sparkDiamonds {
                    let diamond = CGMutablePath()
                    diamond.move(to: CGPoint(x: sx, y: sy - sr))
                    diamond.addLine(to: CGPoint(x: sx + sr, y: sy))
                    diamond.addLine(to: CGPoint(x: sx, y: sy + sr))
                    diamond.addLine(to: CGPoint(x: sx - sr, y: sy))
                    diamond.closeSubpath()
                    ctx.addPath(diamond)
                    ctx.setFillColor(cgColor(inks.glint, alpha: 0.82 * alpha))
                    ctx.fillPath()
                }
            }
        }
        ctx.restoreGState()

        // Destination-In diagonal alpha mask so left/top text zone remains crystal-clear.
        if let maskGrad = CGGradient(
            colorsSpace: rgbSpace,
            colors: [
                cgColor(0x000000, alpha: 0.0),
                cgColor(0x000000, alpha: 0.42),
                cgColor(0x000000, alpha: 1.0)
            ] as CFArray,
            locations: [0.08, 0.44, 0.78]
        ) {
            ctx.saveGState()
            ctx.setBlendMode(.destinationIn)
            ctx.drawLinearGradient(
                maskGrad,
                start: CGPoint(x: originX + boxW * fadeLeftFraction * 0.35, y: originY + boxH * 0.14),
                end: CGPoint(x: originX + boxW * 0.92, y: originY + boxH * 0.92),
                options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
            )
            if calmTrailingTextZone, let trailingCalm = CGGradient(
                colorsSpace: rgbSpace,
                colors: [
                    cgColor(0x000000, alpha: 1.0),
                    cgColor(0x000000, alpha: 0.42)
                ] as CFArray,
                locations: [0.0, 1.0]
            ) {
                ctx.drawLinearGradient(
                    trailingCalm,
                    start: CGPoint(x: originX + boxW * 0.56, y: originY + boxH * 0.5),
                    end: CGPoint(x: originX + boxW, y: originY + boxH * 0.5),
                    options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
                )
            }
            ctx.restoreGState()
        }

        ctx.endTransparencyLayer()
        ctx.restoreGState()
    }

    private static func drawLeftPorcelainCartouche(
        in ctx: CGContext,
        palette: OrbisSurfacePalette,
        inks: (wash: UInt32, ink: UInt32, foil: UInt32, gilt: UInt32, glint: UInt32, keyline: UInt32),
        kind: PorcelainPlaqueKind,
        statusHex: UInt32
    ) {
        // Subtle tactile capsule accent bar & concentric Orbis crest on the left of the expanded hero plaque.
        let pillRect = CGRect(x: 24, y: 46, width: 4.5, height: 28)
        let pillPath = makeContinuousRoundedPath(pillRect, radius: 2.25)
        ctx.addPath(pillPath)
        ctx.setFillColor(cgColor(statusHex, alpha: 0.88))
        ctx.fillPath()

        // Concentric engraved porcelain watermark rings beside the accent bar.
        let cx: CGFloat = 54
        let cy: CGFloat = 60
        ctx.setStrokeColor(cgColor(inks.ink, alpha: palette.dark ? 0.32 : 0.26))
        ctx.setLineWidth(1.2)
        ctx.strokeEllipse(in: CGRect(x: cx - 15, y: cy - 15, width: 30, height: 30))
        ctx.setStrokeColor(cgColor(inks.gilt, alpha: palette.dark ? 0.52 : 0.44))
        ctx.setLineWidth(1.5)
        ctx.strokeEllipse(in: CGRect(x: cx - 8.5, y: cy - 8.5, width: 17, height: 17))
        ctx.setFillColor(cgColor(statusHex, alpha: 0.85))
        ctx.fillEllipse(in: CGRect(x: cx - 3, y: cy - 3, width: 6, height: 6))
    }

    private static func drawRaisedPorcelainSeal(
        in ctx: CGContext,
        center: CGPoint,
        radius: CGFloat,
        palette: OrbisSurfacePalette,
        inks: (wash: UInt32, ink: UInt32, foil: UInt32, gilt: UInt32, glint: UInt32, keyline: UInt32),
        statusHex: UInt32,
        kind: PorcelainPlaqueKind,
        showCloudHalo: Bool
    ) {
        let discRect = CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)

        // Outer gilt cloud halo ring inside the 1:1 thumbnail zone.
        if showCloudHalo {
            let haloR = radius + 8
            ctx.setStrokeColor(cgColor(inks.gilt, alpha: palette.dark ? 0.34 : 0.28))
            ctx.setLineWidth(1.1)
            ctx.strokeEllipse(in: CGRect(x: center.x - haloR, y: center.y - haloR, width: haloR * 2, height: haloR * 2))
        }

        // Paired Neumorphic Soft Shadows (Top-Left Highlight + Bottom-Right Dark Shade).
        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: -3.5, height: -3.5),
            blur: 6.5,
            color: cgColor(palette.lightHex, alpha: palette.highlightOpacity * 0.92)
        )
        ctx.setFillColor(cgColor(palette.topHex, alpha: 1.0))
        ctx.fillEllipse(in: discRect)
        ctx.restoreGState()

        ctx.saveGState()
        ctx.setShadow(
            offset: CGSize(width: 4.0, height: 4.0),
            blur: 7.5,
            color: cgColor(palette.shadowHex, alpha: palette.shadeOpacity * 0.88)
        )
        ctx.setFillColor(cgColor(palette.topHex, alpha: 1.0))
        ctx.fillEllipse(in: discRect)
        ctx.restoreGState()

        // Raised Porcelain Disc Face + 135° Glaze Rim
        ctx.saveGState()
        ctx.addEllipse(in: discRect)
        ctx.clip()
        drawLinearGradient(
            in: ctx,
            rect: discRect,
            colors: [
                cgColor(palette.topHex, alpha: 1.0),
                cgColor(palette.baseHex, alpha: 1.0)
            ],
            locations: [0.0, 1.0],
            start: CGPoint(x: discRect.minX, y: discRect.minY),
            end: CGPoint(x: discRect.maxX, y: discRect.maxY)
        )
        ctx.restoreGState()

        ctx.setStrokeColor(cgColor(palette.lightHex, alpha: 0.78 * palette.highlightOpacity))
        ctx.setLineWidth(1.1)
        ctx.strokeEllipse(in: discRect.insetBy(dx: 0.6, dy: 0.6))

        // Inner Recessed Well inside the Seal Medallion
        let innerR = radius * 0.66
        let innerRect = CGRect(x: center.x - innerR, y: center.y - innerR, width: innerR * 2, height: innerR * 2)
        ctx.setFillColor(cgColor(palette.baseHex, alpha: 1.0))
        ctx.fillEllipse(in: innerRect)
        ctx.setStrokeColor(cgColor(inks.gilt, alpha: palette.dark ? 0.68 : 0.58))
        ctx.setLineWidth(1.35)
        ctx.strokeEllipse(in: innerRect)

        // Orbis Orbital Arc & Status Core Jewel inside the Seal
        let orbitR = innerR * 0.62
        let arc = CGMutablePath()
        arc.addArc(center: center, radius: orbitR, startAngle: -0.65 * .pi, endAngle: 0.82 * .pi, clockwise: false)
        ctx.addPath(arc)
        ctx.setStrokeColor(cgColor(inks.ink, alpha: 0.90))
        ctx.setLineWidth(2.2)
        ctx.setLineCap(.round)
        ctx.strokePath()

        // Secondary cloud curl accent inside seal
        let curl = CGMutablePath()
        curl.addArc(center: center, radius: orbitR, startAngle: 0.98 * .pi, endAngle: 1.24 * .pi, clockwise: false)
        ctx.addPath(curl)
        ctx.setStrokeColor(cgColor(inks.gilt, alpha: 0.92))
        ctx.setLineWidth(2.2)
        ctx.setLineCap(.round)
        ctx.strokePath()

        // Center Status Jewel
        let jewelR: CGFloat = 5.2
        ctx.setFillColor(cgColor(statusHex, alpha: 1.0))
        ctx.fillEllipse(in: CGRect(x: center.x - jewelR, y: center.y - jewelR, width: jewelR * 2, height: jewelR * 2))
        ctx.setFillColor(cgColor(0xFFFFFF, alpha: 0.65))
        ctx.fillEllipse(in: CGRect(x: center.x - jewelR * 0.45, y: center.y - jewelR * 0.45, width: jewelR * 0.7, height: jewelR * 0.7))
    }
}

#if canImport(SwiftUI)
extension Color {
    static func orbisSurfaceHex(_ hex: UInt32, opacity: Double = 1.0) -> Color {
        Color(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: opacity
        )
    }
}
#endif
