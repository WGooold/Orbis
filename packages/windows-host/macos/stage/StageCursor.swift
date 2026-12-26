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
        let size: CGSize
        let hotSpot: CGPoint
        let tiffData: Data?
    }

    private let lock = NSLock()
    private let sampleQueue = DispatchQueue(label: "com.orbis.desktop.stage.cursor", qos: .userInteractive)
    private var signaturesLoaded = false
    private var signatures: [CursorSignature] = []
    private var pendingWork: DispatchWorkItem? = nil
    private var lastEmittedShape: String = ""
    private var lastEmittedDisplayId: String = ""

    func reset() {
        lock.lock()
        pendingWork?.cancel()
        pendingWork = nil
        lastEmittedShape = ""
        lastEmittedDisplayId = ""
        lock.unlock()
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
                size: cur.image.size,
                hotSpot: cur.hotSpot,
                tiffData: cur.image.tiffRepresentation
            )
        }
    }

    private func currentShapeMain() -> String {
        ensureSignaturesMain()
        guard let sys = NSCursor.currentSystem else { return "arrow" }
        let sysImage = sys.image
        let sysTiff = sysImage.tiffRepresentation
        if let sysTiff, !sysTiff.isEmpty {
            for sig in signatures {
                if let refTiff = sig.tiffData, refTiff == sysTiff {
                    return sig.shape
                }
            }
        }
        let refs = signatures.map { sig in
            (shape: sig.shape, size: sig.size, hotSpot: sig.hotSpot, tiffHash: sig.tiffData?.count ?? 0)
        }
        return stageClassifyCursorGeometry(
            size: sysImage.size,
            hotSpot: sys.hotSpot,
            tiffLength: sysTiff?.count ?? 0,
            referenceFingerprints: refs
        )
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
                let pt = CGEvent(source: nil)?.location ?? CGPoint(x: area.midX, y: area.midY)
                let calcX = normX ?? max(0.0, min(1000.0, ((Double(pt.x - area.minX)) / Double(max(1.0, area.width))) * 1000.0))
                let calcY = normY ?? max(0.0, min(1000.0, ((Double(pt.y - area.minY)) / Double(max(1.0, area.height))) * 1000.0))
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
