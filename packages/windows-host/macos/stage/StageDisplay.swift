import AppKit
import CoreGraphics
import Darwin
import Foundation
import ObjectiveC

// MARK: - Dynamic Objective-C Bridge for Private CGVirtualDisplay API

enum StageObjC {
    static let send = dlsym(dlopen(nil, RTLD_LAZY), "objc_msgSend")

    static func method<T>(_ receiver: AnyObject, _ name: String, _: T.Type) -> (T, Selector)? {
        let selector = NSSelectorFromString(name)
        guard let send, class_respondsToSelector(object_getClass(receiver), selector) else {
            return nil
        }
        return (unsafeBitCast(send, to: T.self), selector)
    }

    static func allocate(_ name: String) -> UnsafeMutableRawPointer? {
        guard let cls = NSClassFromString(name),
              let (call, sel) = method(cls as AnyObject, "alloc", (@convention(c) (AnyObject, Selector) -> UnsafeMutableRawPointer?).self) else {
            return nil
        }
        return call(cls as AnyObject, sel)
    }

    static func make(_ name: String, initializer: String = "init", argument: AnyObject? = nil) -> NSObject? {
        guard let ptr = allocate(name) else { return nil }
        let owned = Unmanaged<NSObject>.fromOpaque(ptr)
        let receiver = owned.takeUnretainedValue()
        let result: UnsafeMutableRawPointer?
        if let argument {
            guard let (call, sel) = method(
                receiver,
                initializer,
                (@convention(c) (UnsafeMutableRawPointer, Selector, AnyObject) -> UnsafeMutableRawPointer?).self
            ) else {
                owned.release()
                return nil
            }
            result = call(ptr, sel, argument)
        } else {
            guard let (call, sel) = method(
                receiver,
                initializer,
                (@convention(c) (UnsafeMutableRawPointer, Selector) -> UnsafeMutableRawPointer?).self
            ) else {
                owned.release()
                return nil
            }
            result = call(ptr, sel)
        }
        return result.map { Unmanaged<NSObject>.fromOpaque($0).takeRetainedValue() }
    }

    static func mode(width: UInt, height: UInt, refreshRate: Double) -> NSObject? {
        guard let ptr = allocate("CGVirtualDisplayMode") else { return nil }
        let owned = Unmanaged<NSObject>.fromOpaque(ptr)
        guard let (call, sel) = method(
            owned.takeUnretainedValue(),
            "initWithWidth:height:refreshRate:",
            (@convention(c) (UnsafeMutableRawPointer, Selector, UInt, UInt, Double) -> UnsafeMutableRawPointer?).self
        ) else {
            owned.release()
            return nil
        }
        return call(ptr, sel, width, height, refreshRate).map { Unmanaged<NSObject>.fromOpaque($0).takeRetainedValue() }
    }

    static func set(_ object: NSObject, _ key: String, _ value: UInt32) -> Bool {
        guard let (call, sel) = method(object, key, (@convention(c) (AnyObject, Selector, UInt32) -> Void).self) else {
            return false
        }
        call(object, sel, value)
        return true
    }

    static func set(_ object: NSObject, _ key: String, _ value: AnyObject) -> Bool {
        guard let (call, sel) = method(object, key, (@convention(c) (AnyObject, Selector, AnyObject) -> Void).self) else {
            return false
        }
        call(object, sel, value)
        return true
    }

    static func setCGSize(_ object: NSObject, _ key: String, _ value: CGSize) -> Bool {
        guard let (call, sel) = method(object, key, (@convention(c) (AnyObject, Selector, CGSize) -> Void).self) else {
            return false
        }
        call(object, sel, value)
        return true
    }

    static func setPoint(_ object: NSObject, _ key: String, _ value: CGPoint) -> Bool {
        guard let (call, sel) = method(object, key, (@convention(c) (AnyObject, Selector, CGPoint) -> Void).self) else {
            return false
        }
        call(object, sel, value)
        return true
    }
}

// MARK: - Geometry Helpers & ADR-0139 §4.1 Proportional Fit Formula

func stageValidFrame(_ rect: CGRect) -> Bool {
    rect.origin.x.isFinite &&
        rect.origin.y.isFinite &&
        rect.size.width.isFinite &&
        rect.size.height.isFinite &&
        rect.size.width >= 1.0 &&
        rect.size.height >= 1.0
}

func stageSameFrame(_ a: CGRect, _ b: CGRect, tolerance: CGFloat = 1.0) -> Bool {
    abs(a.minX - b.minX) <= tolerance &&
        abs(a.minY - b.minY) <= tolerance &&
        abs(a.maxX - b.maxX) <= tolerance &&
        abs(a.maxY - b.maxY) <= tolerance
}

struct StageWindowGeometry: Equatable {
    let frame: CGRect
    var panel: CGRect? = nil

    var visible: CGRect {
        panel.map { frame.union($0) } ?? frame
    }

    func matches(_ other: StageWindowGeometry) -> Bool {
        guard stageSameFrame(frame, other.frame) else { return false }
        if let p = panel, let op = other.panel {
            return stageSameFrame(p, op)
        }
        return panel == nil && other.panel == nil
    }
}

/// Global top-left CG coordinates for a Stage virtual display and its usable work area.
struct StageDisplayArea: Equatable {
    let displayID: CGDirectDisplayID?
    let bounds: CGRect
    let usable: CGRect

    init?(bounds: CGRect, local: CGRect, displayID: CGDirectDisplayID? = nil) {
        guard stageValidFrame(bounds),
              stageValidFrame(local),
              CGRect(origin: .zero, size: bounds.size).contains(local) else {
            return nil
        }
        self.displayID = displayID
        self.bounds = bounds
        self.usable = local.offsetBy(dx: bounds.minX, dy: bounds.minY)
    }

    init?(_ display: StageDisplay) {
        self.init(bounds: CGDisplayBounds(display.id), local: display.usableArea, displayID: display.id)
    }

    /// Translates a global rect inside `usable` into display-local coordinates.
    func localCrop(_ global: CGRect) -> CGRect? {
        guard stageValidFrame(global), usable.contains(global) else { return nil }
        return global.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
    }

    /// Intersects a global rect with `bounds` and translates to display-local coordinates.
    func clampedLocalCrop(_ global: CGRect) -> CGRect? {
        let clipped = global.intersection(bounds)
        guard !clipped.isNull, stageValidFrame(clipped) else { return nil }
        return clipped.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
    }
}

/// ADR-0139 §4.1 & ADR-0148 §3.2 proportional fit formula with top-right screen-wall anchor:
/// `kNeed = max(1, Mw/Vw, Mh/Vh)`, `kCap = min(Dw/Vw, Dh/Vh)`, `factor = min(kNeed, kCap)`.
/// Anchors `origin.x = usable.maxX - width` against the real right wall of `NSScreen.visibleFrame`
/// so right-side menus and popovers natively flip inward (`-X`) with zero overhang jitter.
func stageFitFrame(viewport: CGSize, in usable: CGRect, after measured: StageWindowGeometry? = nil) -> CGRect {
    guard viewport.width > 0, viewport.height > 0, usable.width > 0, usable.height > 0 else {
        return usable
    }
    let minimum = measured?.visible.size ?? .zero
    let kNeed = max(1.0, minimum.width / viewport.width, minimum.height / viewport.height)
    let kCap = min(usable.width / viewport.width, usable.height / viewport.height)
    let factor = min(kNeed, kCap)
    let width = max(1.0, (viewport.width * factor).rounded())
    let height = max(1.0, (viewport.height * factor).rounded())
    var originX = usable.maxX - width
    var originY = usable.minY
    if let measured {
        let rawRightOverhang = max(0.0, measured.visible.maxX - measured.frame.maxX)
        let widthGain = max(0.0, width - measured.frame.width)
        let effectiveRightOverhang = max(0.0, rawRightOverhang - widthGain * 0.5)
        originX = max(usable.minX, min(usable.maxX - width, originX - effectiveRightOverhang))
        let overhangY = max(0.0, measured.frame.minY - measured.visible.minY)
        originY += min(max(0.0, usable.height - height), overhangY)
    }
    return CGRect(x: originX, y: originY, width: width, height: height)
}

func stagePrefersWidePortraitCanvas(bundleId: String?, viewport: CGSize, isModal: Bool) -> Bool {
    _ = bundleId
    _ = viewport
    _ = isModal
    return false
}

/// Pure proportional full-screen Stage placement (ADR-0139 §4.1 & ADR-0148 §3.2):
/// Always elongates resizable windows to match the mobile viewport's exact aspect ratio
/// (`Mw × round(Mw * Vh / Vw)` within `usable`, covering up to ~1155pt width on the 2560pt virtual display),
/// right-aligned to `usable.maxX` so every window fills 100% of the phone screen edge-to-edge while right-edge
/// cascading menus hit the real OS right screen boundary.
/// Only clamps height to `usable.height` when a >1155pt ultra-wide window hits the virtual display height ceiling.
func stageFitPortraitWideAwareFrame(
    viewport: CGSize,
    in usable: CGRect,
    after measured: StageWindowGeometry? = nil,
    prefersWideCanvas: Bool = false
) -> CGRect {
    _ = prefersWideCanvas
    let proportional = stageFitFrame(viewport: viewport, in: usable, after: measured)
    let minW = measured?.visible.width ?? 0.0
    guard minW > proportional.width + 1.0, usable.width > 0 else {
        return proportional
    }
    let unclampedW = min(usable.width, minW.rounded())
    return CGRect(
        x: usable.maxX - unclampedW,
        y: proportional.minY,
        width: unclampedW,
        height: proportional.height
    )
}

/// Computes the initial split-column preservation width seed only for narrow portrait viewports (`< 640pt`,
/// such as standard phones `393pt` and iPhone Duo outer portrait `466pt`). Tablet and unfolded inner portrait
/// viewports (`>= 640pt`, e.g. iPhone Duo inner `669pt`, iPad `744..1024pt`) already fit 2-column `NSSplitView`
/// layouts natively at 1:1 point scale without 1.54x inflation.
func stageInitialExpandedSplitSeedWidth(
    viewport: CGSize,
    postActivateWidth: CGFloat,
    trialWidth: CGFloat
) -> CGFloat? {
    guard viewport.width > 0,
          viewport.height > viewport.width * 1.15,
          viewport.width < 640.0,
          postActivateWidth.isFinite,
          postActivateWidth > trialWidth + 16.0 else {
        return nil
    }
    return min(postActivateWidth, max(viewport.width * 1.54, 600.0))
}

/// Pure geometry classifier for `AXSplitGroup` multi-column state across both classic AppKit `NSSplitView`
/// (side-by-side non-overlapping panes) and macOS Tahoe SwiftUI `NavigationSplitView` (Liquid Glass detail
/// `AXHostingView` spanning full width behind a translucent sidebar `AXHostingView` + interior vertical `AXSplitter`).
/// Rejects single-column collapsed sidebars (`AXSplitter` parked near the left/right boundary with <= 1 visible pane)
/// and top/bottom horizontal split views.
func stageSplitGroupHasExpandedColumns(
    splitBounds: CGRect,
    children: [(role: String, bounds: CGRect)]
) -> Bool {
    guard stageValidFrame(splitBounds),
          splitBounds.width >= 320.0,
          splitBounds.height >= 160.0 else {
        return false
    }
    let minInteriorX = splitBounds.minX + 64.0
    let maxInteriorX = splitBounds.maxX - 80.0
    let minVerticalSplitterH = max(64.0, splitBounds.height * 0.35)
    let clipEnvelope = splitBounds.insetBy(dx: -2.0, dy: -2.0)
    let minPaneHeight = max(80.0, splitBounds.height * 0.40)
    var visiblePanes: [CGRect] = []

    for child in children {
        guard child.bounds.origin.x.isFinite,
              child.bounds.origin.y.isFinite,
              child.bounds.size.width.isFinite,
              child.bounds.size.height.isFinite,
              child.bounds.size.width >= 0.0,
              child.bounds.size.height >= 1.0 else {
            continue
        }
        if child.role == "AXSplitter" {
            let isVerticalDivider = child.bounds.height >= minVerticalSplitterH &&
                child.bounds.width <= 28.0 &&
                child.bounds.height > max(1.0, child.bounds.width) * 2.0
            let dividerX = child.bounds.midX
            if isVerticalDivider && dividerX >= minInteriorX && dividerX <= maxInteriorX {
                return true
            }
            continue
        }
        guard stageValidFrame(child.bounds) else { continue }
        let clipped = child.bounds.intersection(clipEnvelope)
        guard !clipped.isNull,
              clipped.width >= 80.0,
              clipped.height >= minPaneHeight else {
            continue
        }
        visiblePanes.append(clipped)
    }

    guard visiblePanes.count >= 2 else { return false }
    let minVerticalOverlap = splitBounds.height * 0.30
    for i in 0..<(visiblePanes.count - 1) {
        for j in (i + 1)..<visiblePanes.count {
            let a = visiblePanes[i]
            let b = visiblePanes[j]
            let overlapY = min(a.maxY, b.maxY) - max(a.minY, b.minY)
            if overlapY >= minVerticalOverlap && min(a.width, b.width) <= splitBounds.width - 80.0 {
                return true
            }
        }
    }
    return false
}

// MARK: - Square HiDPI Virtual Display (`CGVirtualDisplay`)

struct StageDisplay {
    private static let callbackQueue = DispatchQueue(label: "com.orbis.desktop.stage.vdisplay", qos: .userInitiated)
    static let vendor: UInt32 = 0x4F52
    private static let primaryLogicalSide = 2560
    private static let fallbackLogicalSide = 2048
    private static let lastGoodSerialKey = "StageDisplayLastGoodSerial"

    let object: NSObject
    let id: CGDirectDisplayID
    let serial: UInt32
    let hiDPI: Bool
    let logicalSide: Int

    static func active(_ id: CGDirectDisplayID) -> Bool {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        return CGGetActiveDisplayList(32, &ids, &count) == .success && ids.prefix(Int(count)).contains(id)
    }

    var isReady: Bool {
        guard id != CGMainDisplayID(),
              Self.active(id),
              CGDisplayIsInMirrorSet(id) == 0,
              CGDisplayVendorNumber(id) == Self.vendor,
              CGDisplaySerialNumber(id) == serial,
              let mode = CGDisplayCopyDisplayMode(id) else {
            return false
        }
        let pixels = logicalSide * (hiDPI ? 2 : 1)
        return mode.width == logicalSide &&
            mode.height == logicalSide &&
            mode.pixelWidth == pixels &&
            mode.pixelHeight == pixels &&
            CGDisplayBounds(id).size == CGSize(width: logicalSide, height: logicalSide)
    }

    /// Converts AppKit bottom-left screen `frame` & `visibleFrame` into CG top-left local work area,
    /// always reserving at least a 32pt bottom Dock buffer.
    static func workArea(frame: CGRect, visible: CGRect) -> CGRect {
        let available = visible.intersection(frame)
        guard !available.isEmpty else { return .zero }
        let top = (frame.maxY - available.maxY).rounded(.up)
        let bottom = max(32.0, (available.minY - frame.minY).rounded(.up))
        let x = (available.minX - frame.minX).rounded(.up)
        let w = available.width.rounded(.down)
        let h = max(0.0, frame.height - top - bottom)
        return CGRect(x: x, y: top, width: w, height: h)
    }

    var usableArea: CGRect {
        guard isReady else { return .zero }
        return runOnMainSync {
            guard let screen = NSScreen.screens.first(where: {
                ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
            }), screen.frame.size == CGDisplayBounds(id).size else {
                return .zero
            }
            return Self.workArea(frame: screen.frame, visible: screen.visibleFrame)
        }
    }

    var actualRefreshHz: Int {
        if let mode = CGDisplayCopyDisplayMode(id) {
            let hz = Int(mode.refreshRate.rounded())
            if hz >= 30 && hz <= 500 {
                return hz
            }
        }
        return 60
    }

    private func applyMode(width: Int, height: Int, refreshRate: Double) -> Bool {
        runOnMainSync {
            guard let settings = StageObjC.make("CGVirtualDisplaySettings"),
                  let mode = StageObjC.mode(width: UInt(width), height: UInt(height), refreshRate: refreshRate),
                  StageObjC.set(settings, "setHiDPI:", UInt32(hiDPI ? 1 : 0)),
                  StageObjC.set(settings, "setModes:", [mode] as NSArray),
                  let (applyFn, sel) = StageObjC.method(
                      object,
                      "applySettings:",
                      (@convention(c) (AnyObject, Selector, AnyObject) -> Bool).self
                  ) else {
                return false
            }
            return applyFn(object, sel, settings)
        }
    }

    private func apply(width: Int, height: Int, preferredRefreshRate: Double = 120.0) -> Bool {
        let targetHz = preferredRefreshRate >= 90.0 ? 120.0 : 60.0
        let ok: Bool
        if applyMode(width: width, height: height, refreshRate: targetHz) {
            ok = true
        } else if targetHz != 60.0 {
            ok = applyMode(width: width, height: height, refreshRate: 60.0)
        } else {
            ok = false
        }
        if ok {
            DisplayCache.shared.invalidate()
            orbisInvalidateShareableContentCache()
        }
        return ok
    }

    private static func make(logicalSide: Int, hiDPI: Bool, serial: UInt32) -> StageDisplay? {
        runOnMainSync {
            let maxPixels = UInt32(logicalSide * (hiDPI ? 2 : 1))
            let terminated: @convention(block) (AnyObject?, AnyObject?) -> Void = { _, _ in }
            guard let descriptor = StageObjC.make("CGVirtualDisplayDescriptor"),
                  StageObjC.set(descriptor, "setName:", "Orbis Stage" as NSString),
                  StageObjC.set(descriptor, "setQueue:", callbackQueue),
                  StageObjC.set(descriptor, "setTerminationHandler:", terminated as AnyObject),
                  StageObjC.set(descriptor, "setSerialNum:", serial),
                  StageObjC.set(descriptor, "setMaxPixelsWide:", maxPixels),
                  StageObjC.set(descriptor, "setMaxPixelsHigh:", maxPixels),
                  StageObjC.set(descriptor, "setVendorID:", vendor),
                  StageObjC.set(descriptor, "setProductID:", UInt32(1)),
                  StageObjC.setCGSize(descriptor, "setSizeInMillimeters:", CGSize(width: 560, height: 560)),
                  StageObjC.setPoint(descriptor, "setRedPrimary:", CGPoint(x: 0.640, y: 0.330)),
                  StageObjC.setPoint(descriptor, "setGreenPrimary:", CGPoint(x: 0.300, y: 0.600)),
                  StageObjC.setPoint(descriptor, "setBluePrimary:", CGPoint(x: 0.150, y: 0.060)),
                  StageObjC.setPoint(descriptor, "setWhitePoint:", CGPoint(x: 0.3127, y: 0.3290)),
                  let display = StageObjC.make("CGVirtualDisplay", initializer: "initWithDescriptor:", argument: descriptor),
                  let (getID, idSel) = StageObjC.method(
                      display,
                      "displayID",
                      (@convention(c) (AnyObject, Selector) -> UInt32).self
                  ) else {
                return nil
            }
            let did = getID(display, idSel)
            guard did != kCGNullDirectDisplay else { return nil }
            return StageDisplay(object: display, id: did, serial: serial, hiDPI: hiDPI, logicalSide: logicalSide)
        }
    }

    private static func attemptSide(
        logicalSide: Int,
        hiDPI: Bool,
        serial: UInt32,
        preferredRefreshRate: Double,
        deadline: UInt64
    ) -> StageDisplay? {
        guard let candidate = make(logicalSide: logicalSide, hiDPI: hiDPI, serial: serial) else {
            return nil
        }
        // Kickstart WindowServer HiDPI backing scale via a tiny mode nudge when hiDPI is requested.
        if candidate.hiDPI && candidate.apply(width: logicalSide - 2, height: logicalSide, preferredRefreshRate: preferredRefreshRate) {
            let probeEnd = min(deadline, monotonicMillis() + 300)
            while monotonicMillis() < probeEnd {
                if let mode = CGDisplayCopyDisplayMode(candidate.id),
                   mode.width == logicalSide - 2 || mode.width == (logicalSide - 2) * 2 {
                    break
                }
                Thread.sleep(forTimeInterval: 0.02)
            }
        }
        guard candidate.apply(width: logicalSide, height: logicalSide, preferredRefreshRate: preferredRefreshRate) else {
            return nil
        }
        let end = min(deadline, monotonicMillis() + 1_600)
        while monotonicMillis() < end {
            if !candidate.usableArea.isEmpty {
                DisplayCache.shared.invalidate()
                orbisInvalidateShareableContentCache()
                return candidate
            }
            Thread.sleep(forTimeInterval: 0.025)
        }
        return nil
    }

    static func create(scale: Double, preferredRefreshRate: Double = 120.0, excluding used: Set<UInt32> = []) -> StageDisplay? {
        guard !Thread.isMainThread else { return nil }
        guard NSClassFromString("CGVirtualDisplay") != nil else { return nil }

        var taken = used
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(32, &ids, &count) == .success else { return nil }
        for id in ids.prefix(Int(count)) where CGDisplayVendorNumber(id) == vendor {
            taken.insert(CGDisplaySerialNumber(id))
        }

        let hiDPI = scale >= 1.25
        let deadline = monotonicMillis() + 4_500
        let last = UInt32(clamping: UserDefaults.standard.integer(forKey: lastGoodSerialKey))
        let order = (UInt32(1)...4).sorted { ($0 == last ? 0 : $0) < ($1 == last ? 0 : $1) }
        let candidateSides = [primaryLogicalSide, fallbackLogicalSide]

        for serial in order where !taken.contains(serial) {
            if monotonicMillis() >= deadline { break }
            for logicalSide in candidateSides {
                if monotonicMillis() >= deadline { break }
                if let created = attemptSide(
                    logicalSide: logicalSide,
                    hiDPI: hiDPI,
                    serial: serial,
                    preferredRefreshRate: preferredRefreshRate,
                    deadline: deadline
                ) {
                    if serial != last {
                        UserDefaults.standard.set(Int(serial), forKey: lastGoodSerialKey)
                    }
                    return created
                }
            }
        }
        return nil
    }
}
