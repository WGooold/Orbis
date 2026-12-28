import AppKit
import CoreGraphics
import Foundation

// MARK: - Event-Driven macOS System Cursor Shape Synchronizer (Zero Idle Polling)

func stageClassifyCursorGeometry(
    size: CGSize,
    hotSpot: CGPoint,
    tiffLength: Int,
    referenceFingerprints: [(shape: String, size: CGSize, hotSpot: CGPoint, tiffHash: Int)]
) -> String {
    for ref in referenceFingerprints {
        if abs(ref.size.width - size.width) < 0.5,
           abs(ref.size.height - size.height) < 0.5,
           abs(ref.hotSpot.x - hotSpot.x) < 0.5,
           abs(ref.hotSpot.y - hotSpot.y) < 0.5,
           ref.tiffHash == tiffLength && tiffLength > 0 {
            return ref.shape
        }
    }
    // Geometry fallback for custom WebKit / Electron / AppKit cursor variants:
    if size.width > 0 && size.height > 0 {
        if abs(size.width - 23) <= 2 && abs(size.height - 22) <= 3 && abs(hotSpot.x - size.width * 0.5) <= 2 {
            return "ibeam"
        }
        if size.width >= 28 && size.height <= 26 && abs(hotSpot.x - size.width * 0.5) <= 2 && abs(hotSpot.y - size.height * 0.5) <= 2 {
            return "resize_ew"
        }
        if size.height >= 26 && size.width <= 26 && abs(hotSpot.x - size.width * 0.5) <= 2 && abs(hotSpot.y - size.height * 0.5) <= 2 {
            if abs(size.width - size.height) <= 1.5 {
                return "crosshair"
            }
            return "resize_ns"
        }
        if abs(size.width - 32) <= 2 && abs(size.height - 32) <= 2 && hotSpot.x >= 9 && hotSpot.x <= 15 && hotSpot.y <= 11 {
            return "pointing"
        }
    }
    return "arrow"
}

final class StageCursor: @unchecked Sendable {
    static let shared = StageCursor()

    private struct CursorSignature {
        let shape: String
        let cursor: NSCursor
        let size: CGSize
        let hotSpot: CGPoint
        let tiffData: Data?
    }

    private let lock = NSLock()
    private let sampleQueue = DispatchQueue(label: "com.orbis.desktop.stage.cursor", qos: .userInteractive)
    private var signaturesLoaded = false
    private var signatures: [CursorSignature] = []
    private weak var lastSampledImage: NSImage? = nil
    private var lastSampledHotSpot: CGPoint = .zero
    private var lastSampledShape: String = "arrow"
    private var pendingWork: DispatchWorkItem? = nil
    private var lastEmittedShape: String = ""
    private var lastEmittedDisplayId: String = ""
    private var lastStageNormX: Double = 500.0
    private var lastStageNormY: Double = 500.0

    func reset() {
        lock.lock()
        pendingWork?.cancel()
        pendingWork = nil
        lastEmittedShape = ""
        lastEmittedDisplayId = ""
        lastStageNormX = 500.0
        lastStageNormY = 500.0
        lock.unlock()
    }

    func resetShape() {
        lock.lock()
        pendingWork?.cancel()
        pendingWork = nil
        lastEmittedShape = ""
        lastEmittedDisplayId = ""
        lock.unlock()
    }

    var latestShape: String {
        lock.lock()
        defer { lock.unlock() }
        return lastEmittedShape.isEmpty ? "arrow" : lastEmittedShape
    }

    func sampleLiveShapeSync() -> String {
        runOnMainSync {
            self.currentShapeMain()
        }
    }

    var latestNormPosition: (normX: Double, normY: Double) {
        lock.lock()
        defer { lock.unlock() }
        return (lastStageNormX, lastStageNormY)
    }

    func recordGlobalPoint(_ point: CGPoint, in area: CGRect) {
        guard area.width > 0, area.height > 0 else { return }
        let nx = max(0.0, min(1000.0, ((Double(point.x) - Double(area.minX)) / Double(max(1.0, area.width - 1.0))) * 1000.0))
        let ny = max(0.0, min(1000.0, ((Double(point.y) - Double(area.minY)) / Double(max(1.0, area.height - 1.0))) * 1000.0))
        lock.lock()
        lastStageNormX = nx
        lastStageNormY = ny
        lock.unlock()
    }

    func globalPoint(in area: CGRect) -> CGPoint {
        let (nx, ny) = latestNormPosition
        let gx = Double(area.minX) + (max(0.0, min(1000.0, nx)) / 1000.0) * Double(max(1.0, area.width - 1.0))
        let gy = Double(area.minY) + (max(0.0, min(1000.0, ny)) / 1000.0) * Double(max(1.0, area.height - 1.0))
        return CGPoint(x: gx, y: gy)
    }

    /// Resolves Stage normalized cursor coordinates without ever clamping an out-of-bounds
    /// physical-monitor mouse pointer (`loc.x <= area.minX` seam) to `normX = 0`.
    func resolveNormPosition(livePoint: CGPoint, in area: CGRect) -> (normX: Double, normY: Double) {
        guard area.width > 4, area.height > 4 else {
            return latestNormPosition
        }
        // Inset by 2pt so a physical cursor resting against the right edge of the physical monitor
        // (which touches `area.minX` at the display seam) never snaps Stage's cursor to `normX = 0`.
        if area.insetBy(dx: 2.0, dy: 2.0).contains(livePoint) {
            recordGlobalPoint(livePoint, in: area)
        }
        return latestNormPosition
    }

    /// Schedules a coalesced 42ms cursor-shape sample after pointer activity so the target app
    /// has updated `NSCursor.currentSystem`, with zero background timers while idle.
    func scheduleSampleAfterPointerInput(
        writer: PacketWriter,
        fallbackDisplayId: String?,
        normX: Double?,
        normY: Double?
    ) {
        let work = DispatchWorkItem { [weak self] in
            self?.sampleAndEmitIfChanged(
                writer: writer,
                fallbackDisplayId: fallbackDisplayId,
                normX: normX,
                normY: normY
            )
        }
        lock.lock()
        pendingWork?.cancel()
        pendingWork = work
        lock.unlock()
        sampleQueue.asyncAfter(deadline: .now() + .milliseconds(42), execute: work)
    }

    private func ensureSignaturesMain() {
        if signaturesLoaded { return }
        signaturesLoaded = true
        let candidates: [(String, NSCursor)] = [
            ("arrow", .arrow),
            ("ibeam", .iBeam),
            ("ibeam", .iBeamCursorForVerticalLayout),
            ("pointing", .pointingHand),
            ("pointing", .openHand),
            ("pointing", .closedHand),
            ("crosshair", .crosshair),
            ("resize_ew", .resizeLeftRight),
            ("resize_ew", .resizeLeft),
            ("resize_ew", .resizeRight),
            ("resize_ns", .resizeUpDown),
            ("resize_ns", .resizeUp),
            ("resize_ns", .resizeDown),
        ]
        signatures = candidates.map { (shape, cur) in
            CursorSignature(
                shape: shape,
                cursor: cur,
                size: cur.image.size,
                hotSpot: cur.hotSpot,
                tiffData: cur.image.tiffRepresentation
            )
        }
    }

    private func currentShapeMain() -> String {
        ensureSignaturesMain()
        guard let sys = NSCursor.currentSystem else { return "arrow" }
        for sig in signatures where sys === sig.cursor || sys == sig.cursor {
            return sig.shape
        }
        let sysImage = sys.image
        if lastSampledImage === sysImage && lastSampledHotSpot == sys.hotSpot {
            return lastSampledShape
        }
        let sysTiff = sysImage.tiffRepresentation
        var resolved = "arrow"
        var matchedExact = false
        if let sysTiff, !sysTiff.isEmpty {
            for sig in signatures {
                if let refTiff = sig.tiffData, refTiff == sysTiff {
                    resolved = sig.shape
                    matchedExact = true
                    break
                }
            }
        }
        if !matchedExact {
            let refs = signatures.map { sig in
                (shape: sig.shape, size: sig.size, hotSpot: sig.hotSpot, tiffHash: sig.tiffData?.count ?? 0)
            }
            resolved = stageClassifyCursorGeometry(
                size: sysImage.size,
                hotSpot: sys.hotSpot,
                tiffLength: sysTiff?.count ?? 0,
                referenceFingerprints: refs
            )
        }
        lastSampledImage = sysImage
        lastSampledHotSpot = sys.hotSpot
        lastSampledShape = resolved
        return resolved
    }

    private func sampleAndEmitIfChanged(
        writer: PacketWriter,
        fallbackDisplayId: String?,
        normX: Double?,
        normY: Double?
    ) {
        let resolved: (displayId: String, nx: Double, ny: Double)? = {
            if let target = StageRuntime.shared.currentTarget(),
               target.mode == "stage",
               let vid = target.displayID {
                let area = target.globalShownArea
                let pt = CGEvent(source: nil)?.location ?? StageCursor.shared.globalPoint(in: area)
                let fallback = StageCursor.shared.resolveNormPosition(livePoint: pt, in: area)
                let calcX = max(0.0, min(1000.0, normX ?? fallback.normX))
                let calcY = max(0.0, min(1000.0, normY ?? fallback.normY))
                return (String(vid), calcX, calcY)
            }
            if let did = fallbackDisplayId, !did.isEmpty {
                return (did, max(0.0, min(1000.0, normX ?? 500.0)), max(0.0, min(1000.0, normY ?? 500.0)))
            }
            return nil
        }()
        guard let resolved else { return }

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let shape = self.currentShapeMain()
            self.lock.lock()
            let unchanged = (shape == self.lastEmittedShape && resolved.displayId == self.lastEmittedDisplayId)
            if !unchanged {
                self.lastEmittedShape = shape
                self.lastEmittedDisplayId = resolved.displayId
            }
            self.lock.unlock()

            guard !unchanged else { return }
            writer.sendJsonObject([
                "event": "cursor",
                "cursor": [
                    "displayId": resolved.displayId,
                    "normX": (resolved.nx * 10.0).rounded() / 10.0,
                    "normY": (resolved.ny * 10.0).rounded() / 10.0,
                    "visible": true,
                    "shape": shape,
                ],
            ])
        }
    }
}
