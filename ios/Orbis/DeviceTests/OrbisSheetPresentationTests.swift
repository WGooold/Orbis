import CoreMedia
import SwiftUI
import UIKit
import VideoToolbox
import XCTest
@testable import Orbis

/// Native `UISheetPresentationController` backing `.orbisBottomSheet`:
/// verifies detents, corner radius, `OrbisDismiss`, `retireIndependently`
/// replacement, stacked child sheets, and per-sheet `OrbisOverlay` dialogs.
@MainActor final class OrbisSheetPresentationTests: XCTestCase {
    private func until(_ label: String, _ predicate: () -> Bool) async throws {
        for _ in 0..<250 {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        XCTFail("Timed out: \(label)")
        throw URLError(.timedOut)
    }

    private func mount<V: View>(_ rootView: V, overlay: OrbisOverlay) -> (UIWindow, UIViewController) {
        let host = UIHostingController(rootView: AnyView(
            rootView
                .orbisOverlayHost(overlay)
                .modifier(OrbisDisplayPreferences())
        ))
        let window: UIWindow
        if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
            window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        } else {
            window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        }
        window.rootViewController = host
        window.makeKeyAndVisible()
        host.view.layoutIfNeeded()
        return (window, host)
    }

    private func teardown(_ window: UIWindow) {
        window.rootViewController?.dismiss(animated: false)
        window.isHidden = true
        window.rootViewController = nil
    }

    func testMediumAndLargeDetentsConfigureNativeSheetPresentationController() async throws {
        @MainActor final class Model: ObservableObject {
            @Published var open = true
            @Published var detents: Set<PresentationDetent> = [.medium, .large]
        }
        struct Host: View {
            @ObservedObject var model: Model
            var body: some View {
                Color.clear
                    .orbisBottomSheet(isPresented: $model.open) {
                        VStack { Text("Picker") }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .orbisSheet(model.detents)
                    }
            }
        }

        let overlay = OrbisOverlay()
        let model = Model()
        let (window, root) = mount(Host(model: model), overlay: overlay)
        defer { teardown(window) }

        try await until("native sheet presented") { root.presentedViewController != nil }
        let presented = try XCTUnwrap(root.presentedViewController)
        let sheet = try XCTUnwrap(presented.sheetPresentationController)
        XCTAssertEqual(sheet.detents.count, 2)
        XCTAssertEqual(sheet.selectedDetentIdentifier, .medium)
        XCTAssertEqual(sheet.preferredCornerRadius, OrbisRadius.sheet)
        XCTAssertFalse(sheet.prefersGrabberVisible)
        XCTAssertNil(sheet.largestUndimmedDetentIdentifier)
        XCTAssertTrue(overlay.isPresenting)

        model.detents = [.large]
        try await until("detents updated to large") {
            sheet.detents.count == 1 && sheet.selectedDetentIdentifier == .large
        }

        model.open = false
        try await until("native sheet dismissed") {
            root.presentedViewController == nil && !overlay.isPresenting
        }
    }

    func testRetireIndependentlyReplacementKeepsSheetPresentedAndTearsDownOldContent() async throws {
        @MainActor final class Tracker: ObservableObject {
            @Published var token = "A"
            var disappeared: [String] = []
            var dismissed: [String] = []
            var appeared: [String] = []
            var activeDismiss: (() -> Void)?
        }
        struct InnerContent: View {
            let token: String
            let tracker: Tracker
            @OrbisDismiss private var dismiss
            var body: some View {
                VStack {
                    Text("Token \(token)")
                }
                .onAppear {
                    tracker.appeared.append(token)
                    tracker.activeDismiss = dismiss
                }
                .onDisappear {
                    tracker.disappeared.append(token)
                }
            }
        }
        struct ChildSheet: View {
            let token: String
            let tracker: Tracker
            @State private var open = true
            var body: some View {
                Color.clear.frame(width: 0, height: 0)
                    .orbisBottomSheet(isPresented: $open, onDismiss: {
                        tracker.dismissed.append(token)
                    }, retireIndependently: true) {
                        InnerContent(token: token, tracker: tracker)
                            .orbisSheet([.large])
                    }
            }
        }
        struct Host: View {
            @ObservedObject var tracker: Tracker
            var body: some View {
                ZStack {
                    ChildSheet(token: tracker.token, tracker: tracker).id(tracker.token)
                }
            }
        }

        let overlay = OrbisOverlay()
        let tracker = Tracker()
        let (window, root) = mount(Host(tracker: tracker), overlay: overlay)
        defer { teardown(window) }

        try await until("token A appeared") {
            root.presentedViewController != nil && tracker.appeared == ["A"]
        }
        let initialVC = root.presentedViewController

        // Simulate IOS-CHAT-05 replaceTool: remove A and mount B in the same state update.
        tracker.token = "B"
        try await until("token B appeared and A retired") {
            tracker.appeared == ["A", "B"] &&
            tracker.disappeared.contains("A") &&
            tracker.dismissed.contains("A")
        }
        XCTAssertTrue(root.presentedViewController === initialVC,
                      "In-place replacement should keep the native sheet container open")
        XCTAssertEqual(overlay.sheets.count, 1)

        tracker.activeDismiss?()
        try await until("token B dismissed") {
            root.presentedViewController == nil && tracker.dismissed == ["A", "B"]
        }
    }

    func testPerSheetOverlayDialogAndNestedSheetStackAndCascadeDismiss() async throws {
        @MainActor final class StateModel: ObservableObject {
            @Published var openFirst = true
            @Published var openSecond = false
            var firstDismissed = false
            var secondDismissed = false
            var infoTrigger: (() -> Void)?
            var childOverlay: OrbisOverlay?
        }
        struct SecondSheet: View {
            var body: some View {
                Text("Nested").orbisSheet([.large])
            }
        }
        struct FirstSheet: View {
            @ObservedObject var state: StateModel
            @EnvironmentObject private var overlay: OrbisOverlay
            var body: some View {
                VStack {
                    OrbisInfoButton(title: "Info", message: "Details")
                }
                .onAppear {
                    state.childOverlay = overlay
                    state.infoTrigger = {
                        overlay.showDialog("Info", message: "Details", actions: [])
                    }
                }
                .orbisBottomSheet(isPresented: $state.openSecond, onDismiss: {
                    state.secondDismissed = true
                }) {
                    SecondSheet()
                }
                .orbisSheet([.medium, .large])
            }
        }
        struct Host: View {
            @ObservedObject var state: StateModel
            var body: some View {
                Color.clear.orbisBottomSheet(isPresented: $state.openFirst, onDismiss: {
                    state.firstDismissed = true
                }) {
                    FirstSheet(state: state)
                }
            }
        }

        let rootOverlay = OrbisOverlay()
        let state = StateModel()
        let (window, root) = mount(Host(state: state), overlay: rootOverlay)
        defer { teardown(window) }

        try await until("first sheet mounted") {
            root.presentedViewController != nil && state.childOverlay != nil
        }
        let vc1 = try XCTUnwrap(root.presentedViewController)
        XCTAssertFalse(vc1.isModalInPresentation)

        state.infoTrigger?()
        try await until("dialog locks interactive sheet dismissal") {
            state.childOverlay?.dialog != nil && vc1.isModalInPresentation
        }
        state.childOverlay?.dismissDialog()
        try await until("dialog dismissed unlocks sheet") {
            state.childOverlay?.dialog == nil && !vc1.isModalInPresentation
        }

        state.openSecond = true
        try await until("second sheet stacked on first") {
            vc1.presentedViewController != nil
        }
        XCTAssertTrue(state.childOverlay?.isPresenting == true)

        state.openFirst = false
        try await until("dismissing first cascades cleanup to second") {
            root.presentedViewController == nil && state.firstDismissed && state.secondDismissed
        }
    }

    func testRemoteDesktopCanvasUIViewPreservesLosslessTilesAcrossPreLayoutAndImmersiveFullscreenRemount() async throws {
        // Encode a real 128x72 H.264 IDR + P-frame via VideoToolbox so UIKit AVSampleBufferDisplayLayer + CALayer tiles run end-to-end!
        var sessionOpt: VTCompressionSession?
        XCTAssertEqual(
            VTCompressionSessionCreate(
                allocator: kCFAllocatorDefault,
                width: 128,
                height: 72,
                codecType: kCMVideoCodecType_H264,
                encoderSpecification: nil,
                imageBufferAttributes: nil,
                compressedDataAllocator: nil,
                outputCallback: nil,
                refcon: nil,
                compressionSessionOut: &sessionOpt
            ),
            noErr
        )
        let vt = try XCTUnwrap(sessionOpt)
        defer { VTCompressionSessionInvalidate(vt) }
        VTSessionSetProperty(vt, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(vt, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTCompressionSessionPrepareToEncodeFrames(vt)

        var annexBFrames: [Data] = []
        for idx in 0..<2 {
            var pbOpt: CVPixelBuffer?
            CVPixelBufferCreate(kCFAllocatorDefault, 128, 72, kCVPixelFormatType_32BGRA, nil, &pbOpt)
            let pb = try XCTUnwrap(pbOpt)
            CVPixelBufferLockBaseAddress(pb, [])
            if let base = CVPixelBufferGetBaseAddress(pb) {
                memset(base, Int32(32 + idx * 80), CVPixelBufferGetBytesPerRow(pb) * 72)
            }
            CVPixelBufferUnlockBaseAddress(pb, [])
            let props: [CFString: Any]? = idx == 0 ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] : nil
            let pts = CMTime(value: Int64(idx), timescale: 30)
            VTCompressionSessionEncodeFrame(vt, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid, frameProperties: props as CFDictionary?, infoFlagsOut: nil) { st, _, sb in
                guard st == noErr, let sb, CMSampleBufferDataIsReady(sb) else { return }
                var out = Data()
                let sc: [UInt8] = [0, 0, 0, 1]
                if let fmt = CMSampleBufferGetFormatDescription(sb) {
                    var sps: UnsafePointer<UInt8>?; var spsLen = 0
                    if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 0, parameterSetPointerOut: &sps, parameterSetSizeOut: &spsLen, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let sps {
                        out.append(contentsOf: sc); out.append(sps, count: spsLen)
                    }
                    var pps: UnsafePointer<UInt8>?; var ppsLen = 0
                    if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, parameterSetIndex: 1, parameterSetPointerOut: &pps, parameterSetSizeOut: &ppsLen, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let pps {
                        out.append(contentsOf: sc); out.append(pps, count: ppsLen)
                    }
                }
                if let bb = CMSampleBufferGetDataBuffer(sb) {
                    var total = 0; var rawPtr: UnsafeMutablePointer<Int8>?
                    if CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total, dataPointerOut: &rawPtr) == kCMBlockBufferNoErr, let rawPtr {
                        let bytes = UnsafeRawPointer(rawPtr).assumingMemoryBound(to: UInt8.self)
                        var off = 0
                        while off + 4 <= total {
                            let len = (Int(bytes[off]) << 24) | (Int(bytes[off + 1]) << 16) | (Int(bytes[off + 2]) << 8) | Int(bytes[off + 3])
                            off += 4
                            guard len > 0, off + len <= total else { break }
                            out.append(contentsOf: sc); out.append(bytes.advanced(by: off), count: len)
                            off += len
                        }
                    }
                }
                if !out.isEmpty { annexBFrames.append(out) }
            }
            VTCompressionSessionCompleteFrames(vt, untilPresentationTimeStamp: pts)
        }
        XCTAssertEqual(annexBFrames.count, 2)

        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16))
        let pngData = try XCTUnwrap(renderer.image { ctx in
            UIColor.systemGreen.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 16, height: 16))
        }.pngData())

        let controller = RemoteDesktopController()
        controller.updateNegotiatedHostFeatures([hostRemoteDesktopFeature, hostRemoteDesktopLosslessFeature, hostUdpDplpmtudFeature])
        controller.isReady = { true }
        controller.send = { _ in true }
        XCTAssertTrue(controller.startSession(displayId: "disp-sim"))
        let sid = try XCTUnwrap(controller.activeSessionId)
        defer { controller.stopSession(sendStop: false) }

        // 1. Mount Portrait RemoteDesktopCanvasUIView BEFORE layout (`frame == .zero`, `bounds == .zero`)!
        let portraitCanvas = RemoteDesktopCanvasUIView(frame: .zero)
        portraitCanvas.bind(controller: controller) { _ in }

        let idrBytes = try RemoteDesktopMediaFrame(codec: .h264, keyframe: true, width: 128, height: 72, scalePercent: 100, seq: 21, timestampMs: 100, data: annexBFrames[0]).encode()
        controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: 21, bytes: idrBytes))
        try await until("decoded H.264 IDR seq=21") { controller.latestDecodedFrame?.seq == 21 }

        for (idx, xOff) in [0, 64].enumerated() {
            let tileSeq = UInt32(idx + 1)
            let tilePayload = try RemoteDesktopLosslessTilePayload(baseVideoSeq: 21, tileX: xOff, tileY: 0, tileW: 64, tileH: 36, pngData: pngData).encode()
            let tileMedia = try RemoteDesktopMediaFrame(codec: .h264, isLosslessTile: true, keyframe: false, width: 128, height: 72, scalePercent: 100, seq: remoteDesktopTileSeqFlag | tileSeq, timestampMs: 280, data: tilePayload).encode()
            controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: Int64(remoteDesktopTileSeqFlag | tileSeq), bytes: tileMedia))
        }
        try await until("2 lossless tiles retained even while portraitCanvas.bounds == .zero") {
            portraitCanvas.activeLosslessTileLayerFrames.count == 2
        }

        // Now complete Portrait UIKit layout (384x216 -> 3x scale of 128x72) and verify non-zero positioned CALayers!
        portraitCanvas.frame = CGRect(x: 0, y: 0, width: 384, height: 216)
        portraitCanvas.layoutIfNeeded()
        let portraitFrames = portraitCanvas.activeLosslessTileLayerFrames
        XCTAssertEqual(portraitFrames.count, 2)
        XCTAssertEqual(portraitFrames[0], CGRect(x: 0, y: 0, width: 192, height: 108))
        XCTAssertEqual(portraitFrames[1], CGRect(x: 192, y: 0, width: 192, height: 108))

        // 2. Simulate Fullscreen (`isImmersive = true`) SwiftUI branch switch: dismantle portrait UIView -> mount fresh immersive UIView!
        portraitCanvas.unbind()
        XCTAssertTrue(portraitCanvas.activeLosslessTileLayerFrames.isEmpty)

        let immersiveCanvas = RemoteDesktopCanvasUIView(frame: .zero)
        immersiveCanvas.bind(controller: controller) { _ in }
        XCTAssertEqual(immersiveCanvas.activeLosslessTileLayerFrames.count, 2)
        immersiveCanvas.frame = CGRect(x: 0, y: 0, width: 768, height: 432) // 6x scale of 128x72 in Fullscreen landscape!
        immersiveCanvas.layoutIfNeeded()
        let immersiveFrames = immersiveCanvas.activeLosslessTileLayerFrames
        XCTAssertEqual(immersiveFrames.count, 2)
        XCTAssertEqual(immersiveFrames[0], CGRect(x: 0, y: 0, width: 384, height: 216))
        XCTAssertEqual(immersiveFrames[1], CGRect(x: 384, y: 0, width: 384, height: 216))

        // 3. Deliver next H.264 delta P-frame `seq = 22` -> immersiveCanvas & controller clear stale lossless tiles atomically!
        let deltaBytes = try RemoteDesktopMediaFrame(codec: .h264, keyframe: false, width: 128, height: 72, scalePercent: 100, seq: 22, timestampMs: 320, data: annexBFrames[1]).encode()
        controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: 22, bytes: deltaBytes))
        try await until("delta frame seq=22 clears lossless tile layers") {
            controller.latestDecodedFrame?.seq == 22 && immersiveCanvas.activeLosslessTileLayerFrames.isEmpty
        }
        XCTAssertEqual(immersiveCanvas.renderedVideoSeq, 22)

        // 4. Attach lossless tile on delta P-frame `seq = 22`, then simulate foreground display-layer flush recovery:
        //    both delta `CVPixelBuffer` (`renderedVideoSeq == 22`) AND its lossless tile must be atomically restored!
        let tile22Payload = try RemoteDesktopLosslessTilePayload(baseVideoSeq: 22, tileX: 0, tileY: 0, tileW: 64, tileH: 36, pngData: pngData).encode()
        let tile22Media = try RemoteDesktopMediaFrame(codec: .h264, isLosslessTile: true, keyframe: false, width: 128, height: 72, scalePercent: 100, seq: remoteDesktopTileSeqFlag | 9, timestampMs: 360, data: tile22Payload).encode()
        controller.consumeArtifactChunk(ArtifactChunk(runtimeId: remoteDesktopBinaryRuntimeId, transferId: sid, offset: Int64(remoteDesktopTileSeqFlag | 9), bytes: tile22Media))
        try await until("lossless tile attached on delta seq=22") {
            immersiveCanvas.activeLosslessTileLayerFrames.count == 1
        }

        immersiveCanvas.simulateDisplayLayerFlushRecoveryForTesting()
        XCTAssertEqual(immersiveCanvas.renderedVideoSeq, 22)
        XCTAssertEqual(immersiveCanvas.activeLosslessTileLayerFrames.count, 1)

        // 5. Unenqueued H.264 frame (`displaySampleBuffer == nil`) MUST reset `renderedVideoSeq = nil`,
        //    clear stale tiles, and reject follow-up `png_tile` overlays for `seq = 23` so tiles never tear over an older video frame!
        let unenqueuedFrame = RemoteDesktopVideoDecoder.DecodedDesktopFrame(
            sessionId: sid,
            seq: 23,
            codec: .h264,
            keyframe: false,
            width: 128,
            height: 72,
            scalePercent: 100,
            decodeMs: 0.5,
            cgImage: nil,
            displaySampleBuffer: nil
        )
        immersiveCanvas.renderDecodedFrameForTesting(unenqueuedFrame)
        XCTAssertNil(immersiveCanvas.renderedVideoSeq)
        XCTAssertTrue(immersiveCanvas.activeLosslessTileLayerFrames.isEmpty)

        let cgImg = try XCTUnwrap(UIImage(data: pngData)?.cgImage)
        immersiveCanvas.renderLosslessTileForTesting(
            RemoteDesktopVideoDecoder.DecodedLosslessTile(
                sessionId: sid,
                tileSeq: remoteDesktopTileSeqFlag | 10,
                baseVideoSeq: 23,
                canvasWidth: 128,
                canvasHeight: 72,
                tileX: 0,
                tileY: 0,
                tileW: 64,
                tileH: 36,
                cgImage: cgImg
            )
        )
        XCTAssertTrue(immersiveCanvas.activeLosslessTileLayerFrames.isEmpty)
        immersiveCanvas.unbind()
    }
}
