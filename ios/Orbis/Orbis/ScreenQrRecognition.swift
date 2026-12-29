import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision
#if canImport(UIKit)
import Photos
import SwiftUI
import UIKit
#endif

// MARK: - Cross-Platform On-Screen QR Geometry, Detection & Quiet-Zone Cropping (ADR-0152)

struct ScreenQrNormalizedRect: Equatable, Sendable {
    let minX: Double
    let minY: Double
    let maxX: Double
    let maxY: Double

    static let full = ScreenQrNormalizedRect(minX: 0.0, minY: 0.0, maxX: 1.0, maxY: 1.0)

    var width: Double {
        max(0.0, maxX - minX)
    }

    var height: Double {
        max(0.0, maxY - minY)
    }

    var midX: Double {
        (minX + maxX) * 0.5
    }

    var midY: Double {
        (minY + maxY) * 0.5
    }
}

struct ScreenQrDetectedItem: Identifiable, Sendable {
    let id: UUID
    let payload: String
    let normalizedBox: ScreenQrNormalizedRect
    let paddedImage: CGImage
    let openableUrl: URL?

    init(
        id: UUID = UUID(),
        payload: String,
        normalizedBox: ScreenQrNormalizedRect,
        paddedImage: CGImage,
        openableUrl: URL? = nil
    ) {
        self.id = id
        self.payload = payload
        self.normalizedBox = normalizedBox
        self.paddedImage = paddedImage
        self.openableUrl = openableUrl ?? ScreenQrRecognizer.parseOpenableUrl(payload)
    }
}

enum ScreenQrScanOutcome: Sendable {
    case single(ScreenQrDetectedItem)
    case multiple(viewportImage: CGImage, items: [ScreenQrDetectedItem])
    case fallback(viewportImage: CGImage, paddedImage: CGImage)
}

enum ScreenQrRecognizer {
    private static let nonOpenableSchemes: Set<String> = [
        "javascript",
        "data",
        "file",
        "vbscript",
        "about",
        "blob",
        "wifi",
    ]

    /// Inverse-maps the currently visible mobile canvas `[0..containerW] × [0..containerH]` into
    /// top-left origin `[0..1]` normalized coordinates of the fitted remote desktop video frame.
    static func computeVisibleNormalizedRect(
        containerSize: CGSize,
        videoRect: CGRect,
        scale: CGFloat,
        translation: CGPoint,
        extraPanY: CGFloat = 0
    ) -> ScreenQrNormalizedRect {
        guard containerSize.width.isFinite,
              containerSize.height.isFinite,
              containerSize.width > 1.0,
              containerSize.height > 1.0,
              videoRect.width.isFinite,
              videoRect.height.isFinite,
              videoRect.width > 1.0,
              videoRect.height > 1.0 else {
            return .full
        }
        let safeScale = (scale.isFinite && scale > 0.05) ? scale : 1.0
        let tx = translation.x.isFinite ? translation.x : 0.0
        let ty = (translation.y.isFinite ? translation.y : 0.0)
            + (extraPanY.isFinite ? extraPanY : 0.0)
        let cx = containerSize.width * 0.5
        let cy = containerSize.height * 0.5

        let minContentX = cx + (0.0 - cx - tx) / safeScale
        let maxContentX = cx + (containerSize.width - cx - tx) / safeScale
        let minContentY = cy + (0.0 - cy - ty) / safeScale
        let maxContentY = cy + (containerSize.height - cy - ty) / safeScale

        let uMin = clamp01(Double((minContentX - videoRect.minX) / videoRect.width))
        let uMax = clamp01(Double((maxContentX - videoRect.minX) / videoRect.width))
        let vMin = clamp01(Double((minContentY - videoRect.minY) / videoRect.height))
        let vMax = clamp01(Double((maxContentY - videoRect.minY) / videoRect.height))

        guard uMax - uMin >= 0.01, vMax - vMin >= 0.01 else {
            return .full
        }
        return ScreenQrNormalizedRect(minX: uMin, minY: vMin, maxX: uMax, maxY: vMax)
    }

    /// Converts Vision / CoreImage bottom-left normalized bounding box into top-left `[0..1]`.
    static func convertBottomLeftToTopLeft(_ bottomLeftBox: CGRect) -> ScreenQrNormalizedRect {
        let minX = clamp01(Double(bottomLeftBox.minX))
        let maxX = clamp01(Double(bottomLeftBox.maxX))
        let minY = clamp01(1.0 - Double(bottomLeftBox.maxY))
        let maxY = clamp01(1.0 - Double(bottomLeftBox.minY))
        return ScreenQrNormalizedRect(
            minX: min(minX, maxX),
            minY: min(minY, maxY),
            maxX: max(minX, maxX),
            maxY: max(minY, maxY)
        )
    }

    static func cropNormalized(_ image: CGImage, rect: ScreenQrNormalizedRect) -> CGImage {
        let imgW = Double(image.width)
        let imgH = Double(image.height)
        guard imgW >= 2.0, imgH >= 2.0 else {
            return image
        }
        let x0 = max(0, min(image.width - 1, Int((rect.minX * imgW).rounded(.down))))
        let y0 = max(0, min(image.height - 1, Int((rect.minY * imgH).rounded(.down))))
        let x1 = max(x0 + 1, min(image.width, Int((rect.maxX * imgW).rounded(.up))))
        let y1 = max(y0 + 1, min(image.height, Int((rect.maxY * imgH).rounded(.up))))
        if x0 == 0 && y0 == 0 && x1 == image.width && y1 == image.height {
            return image
        }
        let cropRect = CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)
        return image.cropping(to: cropRect) ?? image
    }

    /// Crops the detected QR code preserving original center logos/colors, upscales small regions,
    /// and surrounds it with a clean white Quiet Zone border for reliable third-party album scans.
    static func buildQuietZonePaddedImage(
        from source: CGImage,
        box: ScreenQrNormalizedRect?,
        marginFraction: Double = 0.04,
        quietZoneFraction: Double = 0.12,
        minContentPixels: Int = 640,
        maxContentPixels: Int = 1440
    ) -> CGImage {
        let cropped: CGImage
        let effectiveQuietFraction: Double
        if let box, box.width > 0.002, box.height > 0.002 {
            let span = max(box.width, box.height)
            let pad = max(0.0, marginFraction) * span
            let expanded = ScreenQrNormalizedRect(
                minX: clamp01(box.minX - pad),
                minY: clamp01(box.minY - pad),
                maxX: clamp01(box.maxX + pad),
                maxY: clamp01(box.maxY + pad)
            )
            cropped = cropNormalized(source, rect: expanded)
            effectiveQuietFraction = max(0.04, quietZoneFraction)
        } else {
            cropped = source
            effectiveQuietFraction = 0.06
        }

        let rawW = max(1, cropped.width)
        let rawH = max(1, cropped.height)
        let maxSide = max(rawW, rawH)
        let scaleFactor: Double
        if box != nil && maxSide < minContentPixels {
            scaleFactor = Double(minContentPixels) / Double(maxSide)
        } else if maxSide > maxContentPixels {
            scaleFactor = Double(maxContentPixels) / Double(maxSide)
        } else {
            scaleFactor = 1.0
        }

        let contentW = max(1, Int((Double(rawW) * scaleFactor).rounded()))
        let contentH = max(1, Int((Double(rawH) * scaleFactor).rounded()))
        let border = max(16, Int((Double(max(contentW, contentH)) * effectiveQuietFraction).rounded()))
        let canvasW = contentW + border * 2
        let canvasH = contentH + border * 2

        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: canvasW,
            height: canvasH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return cropped
        }

        ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: canvasW, height: canvasH))
        ctx.interpolationQuality = maxSide < 220 ? .none : .medium
        ctx.draw(
            cropped,
            in: CGRect(x: border, y: border, width: contentW, height: contentH)
        )
        return ctx.makeImage() ?? cropped
    }

    static func encodePngData(_ image: CGImage) -> Data? {
        let mutableData = CFDataCreateMutable(nil, 0)!
        guard let destination = CGImageDestinationCreateWithData(
            mutableData,
            UTType.png.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return mutableData as Data
    }

    /// Classifies whether a decoded QR payload carries an explicit, safe, system-openable URI scheme.
    static func parseOpenableUrl(_ rawPayload: String) -> URL? {
        let trimmed = rawPayload.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              !trimmed.contains(where: { $0.isNewline }) else {
            return nil
        }
        guard let colonIdx = trimmed.firstIndex(of: ":") else {
            return nil
        }
        let scheme = String(trimmed[..<colonIdx]).lowercased()
        // Reject single-letter Windows drive paths ("C:\...") and non-ASCII / invalid schemes.
        guard scheme.count >= 2, scheme.count <= 32 else {
            return nil
        }
        var chars = scheme.unicodeScalars.makeIterator()
        guard let first = chars.next(),
              (first.value >= 0x61 && first.value <= 0x7A) else {
            return nil
        }
        while let scalar = chars.next() {
            let v = scalar.value
            let ok = (v >= 0x61 && v <= 0x7A)
                || (v >= 0x30 && v <= 0x39)
                || v == 0x2B || v == 0x2D || v == 0x2E
            if !ok {
                return nil
            }
        }
        if nonOpenableSchemes.contains(scheme) {
            return nil
        }
        let afterColon = trimmed[trimmed.index(after: colonIdx)...]
        if (scheme == "http" || scheme == "https") && !afterColon.hasPrefix("//") {
            return nil
        }
        guard let url = URL(string: trimmed), url.scheme != nil else {
            return nil
        }
        if scheme == "http" || scheme == "https" {
            guard let host = url.host, !host.isEmpty else {
                return nil
            }
        }
        return url
    }

    static func scan(viewportImage: CGImage) -> ScreenQrScanOutcome {
        let detected = detectQrCodes(in: viewportImage)
        switch detected.count {
        case 0:
            let padded = buildQuietZonePaddedImage(from: viewportImage, box: nil)
            return .fallback(viewportImage: viewportImage, paddedImage: padded)
        case 1:
            return .single(detected[0])
        default:
            return .multiple(viewportImage: viewportImage, items: detected)
        }
    }

    static func detectQrCodes(in viewportImage: CGImage) -> [ScreenQrDetectedItem] {
        var rawCandidates = detectViaVision(in: viewportImage)
        if rawCandidates.isEmpty {
            rawCandidates = detectViaCoreImage(in: viewportImage)
        }
        guard !rawCandidates.isEmpty else {
            return []
        }

        // Deduplicate identical overlapping observations and sort top-to-bottom, left-to-right.
        var deduped: [(payload: String, box: ScreenQrNormalizedRect)] = []
        for candidate in rawCandidates {
            let duplicate = deduped.contains { existing in
                existing.payload == candidate.payload
                    && hypot(existing.box.midX - candidate.box.midX, existing.box.midY - candidate.box.midY) < 0.06
            }
            if !duplicate {
                deduped.append(candidate)
            }
        }
        deduped.sort { a, b in
            if abs(a.box.minY - b.box.minY) > 0.05 {
                return a.box.minY < b.box.minY
            }
            return a.box.minX < b.box.minX
        }

        return deduped.map { entry in
            let padded = buildQuietZonePaddedImage(from: viewportImage, box: entry.box)
            return ScreenQrDetectedItem(
                payload: entry.payload,
                normalizedBox: entry.box,
                paddedImage: padded
            )
        }
    }

    private static func detectViaVision(
        in image: CGImage
    ) -> [(payload: String, box: ScreenQrNormalizedRect)] {
        let request = VNDetectBarcodesRequest()
        request.symbologies = [.qr]
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }
        guard let results = request.results, !results.isEmpty else {
            return []
        }
        return results.compactMap { obs in
            guard let raw = obs.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else {
                return nil
            }
            let box = convertBottomLeftToTopLeft(obs.boundingBox)
            guard box.width > 0.002, box.height > 0.002 else {
                return nil
            }
            return (raw, box)
        }
    }

    private static func detectViaCoreImage(
        in image: CGImage
    ) -> [(payload: String, box: ScreenQrNormalizedRect)] {
        let w = Double(image.width)
        let h = Double(image.height)
        guard w > 1.0, h > 1.0,
              let detector = CIDetector(
                  ofType: CIDetectorTypeQRCode,
                  context: nil,
                  options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]
              ) else {
            return []
        }
        let ciImage = CIImage(cgImage: image)
        let features = detector.features(in: ciImage)
        return features.compactMap { feature in
            guard let qr = feature as? CIQRCodeFeature,
                  let raw = qr.messageString?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !raw.isEmpty else {
                return nil
            }
            let normBottomLeft = CGRect(
                x: Double(qr.bounds.minX) / w,
                y: Double(qr.bounds.minY) / h,
                width: Double(qr.bounds.width) / w,
                height: Double(qr.bounds.height) / h
            )
            let box = convertBottomLeftToTopLeft(normBottomLeft)
            guard box.width > 0.002, box.height > 0.002 else {
                return nil
            }
            return (raw, box)
        }
    }

    private static func clamp01(_ value: Double) -> Double {
        if !value.isFinite {
            return 0.0
        }
        return min(1.0, max(0.0, value))
    }
}

// MARK: - iOS Multi-QR Overlay, Unified 3-Action Result Sheet & OS Actions

#if canImport(UIKit)

struct ScreenQrResultSheetPresentation: Identifiable {
    let id = UUID()
    let selectedItem: ScreenQrDetectedItem?
    let fallbackPaddedImage: CGImage?
    let viewportImage: CGImage
    let allItems: [ScreenQrDetectedItem]
}

struct ScreenQrMultiSelectPresentation: Identifiable {
    let id = UUID()
    let viewportImage: CGImage
    let items: [ScreenQrDetectedItem]
}

@MainActor
func openScreenQrUrl(_ url: URL, onFailure: @escaping () -> Void) {
    let scheme = url.scheme?.lowercased() ?? ""
    if scheme == "http" || scheme == "https" {
        UIApplication.shared.open(url, options: [.universalLinksOnly: true]) { handledByApp in
            if handledByApp {
                return
            }
            UIApplication.shared.open(url, options: [:]) { opened in
                if !opened {
                    onFailure()
                }
            }
        }
    } else {
        UIApplication.shared.open(url, options: [:]) { opened in
            if !opened {
                onFailure()
            }
        }
    }
}

func saveScreenQrImageToPhotoLibrary(
    _ cgImage: CGImage,
    completion: @escaping @MainActor (Bool) -> Void
) {
    guard let pngData = ScreenQrRecognizer.encodePngData(cgImage) else {
        Task { @MainActor in completion(false) }
        return
    }
    PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        guard status == .authorized || status == .limited else {
            Task { @MainActor in completion(false) }
            return
        }
        PHPhotoLibrary.shared().performChanges({
            let req = PHAssetCreationRequest.forAsset()
            req.addResource(with: .photo, data: pngData, options: nil)
        }) { success, _ in
            Task { @MainActor in completion(success) }
        }
    }
}

struct ScreenQrMultiSelectOverlay: View {
    let presentation: ScreenQrMultiSelectPresentation
    let onSelect: (ScreenQrDetectedItem) -> Void
    let onDismiss: () -> Void

    var body: some View {
        ZStack {
            Color.black.opacity(0.84)
                .ignoresSafeArea()
                .onTapGesture { onDismiss() }

            VStack(spacing: 14) {
                HStack(spacing: 10) {
                    HStack(spacing: 6) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 14, weight: .semibold))
                        Text(L10n.tr("点选要识别的二维码"))
                            .font(.orbisLabel(.semibold))
                    }
                    .foregroundStyle(Color.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(Color.white.opacity(0.14), in: Capsule())
                    .overlay(Capsule().strokeBorder(Color.white.opacity(0.22), lineWidth: 0.8))

                    Spacer()

                    Button {
                        OrbisHaptics.selectionChanged()
                        onDismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(Color.white)
                            .frame(width: 36, height: 36)
                            .background(Color.white.opacity(0.16), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("关闭"))
                    .accessibilityIdentifier("screen-qr-multiselect-close")
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                GeometryReader { geo in
                    let fitted = computeScreenQrFittedRect(
                        containerSize: geo.size,
                        imageWidth: CGFloat(presentation.viewportImage.width),
                        imageHeight: CGFloat(presentation.viewportImage.height)
                    )
                    ZStack(alignment: .topLeading) {
                        Image(decorative: presentation.viewportImage, scale: 1.0)
                            .resizable()
                            .interpolation(.high)
                            .frame(width: fitted.width, height: fitted.height)
                            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14, style: .continuous)
                                    .strokeBorder(Color.white.opacity(0.18), lineWidth: 0.8)
                            )
                            .position(x: fitted.midX, y: fitted.midY)

                        ForEach(Array(presentation.items.enumerated()), id: \.element.id) { idx, item in
                            let box = item.normalizedBox
                            let rawW = max(44.0, CGFloat(box.width) * fitted.width + 12.0)
                            let rawH = max(44.0, CGFloat(box.height) * fitted.height + 12.0)
                            let centerX = fitted.minX + CGFloat(box.midX) * fitted.width
                            let centerY = fitted.minY + CGFloat(box.midY) * fitted.height

                            Button {
                                OrbisHaptics.selectionChanged()
                                onSelect(item)
                            } label: {
                                ZStack(alignment: .topLeading) {
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .fill(Color(red: 0.16, green: 0.56, blue: 1.0).opacity(0.18))
                                        .overlay(
                                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                                .strokeBorder(
                                                    Color(red: 0.25, green: 0.68, blue: 1.0),
                                                    lineWidth: 2.4
                                                )
                                        )
                                        .shadow(color: .black.opacity(0.45), radius: 6, y: 2)

                                    Text("\(idx + 1)")
                                        .font(.orbisCaption(.bold, mono: true))
                                        .foregroundStyle(Color.white)
                                        .frame(width: 22, height: 22)
                                        .background(Color(red: 0.15, green: 0.52, blue: 0.96), in: Circle())
                                        .offset(x: -8, y: -8)
                                }
                                .frame(width: rawW, height: rawH)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .position(x: centerX, y: centerY)
                            .accessibilityIdentifier("screen-qr-candidate-\(idx)")
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 16)
            }
        }
        .zIndex(90)
    }
}

struct ScreenQrResultSheet: View {
    let presentation: ScreenQrResultSheetPresentation
    let onReselect: (() -> Void)?
    let onFeedback: (String) -> Void
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var showFallbackHint = false
    @State private var savingPhoto = false
    @State private var inlineNotice: String? = nil

    private var displayImage: CGImage {
        presentation.selectedItem?.paddedImage
            ?? presentation.fallbackPaddedImage
            ?? presentation.viewportImage
    }

    private func emitNotice(_ text: String) {
        inlineNotice = text
        onFeedback(text)
    }

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        NavigationStack {
            VStack(spacing: 14) {
                Image(decorative: displayImage, scale: 1.0)
                    .resizable()
                    .interpolation(.none)
                    .scaledToFit()
                    .frame(maxHeight: 236)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(p.outline.opacity(0.55), lineWidth: 0.75)
                    )
                    .shadow(color: p.shadow.opacity(p.dark ? 0.32 : 0.12), radius: 8, y: 3)
                    .padding(.top, 4)

                if let item = presentation.selectedItem {
                    ScrollView {
                        Text(item.payload)
                            .font(.orbisBody(.medium))
                            .foregroundStyle(p.text)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    .frame(maxHeight: 84)
                    .padding(12)
                    .background(p.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(p.outline.opacity(0.55), lineWidth: 0.7)
                    )
                } else {
                    VStack(spacing: 6) {
                        HStack(spacing: 6) {
                            Text(L10n.tr("未检出标准二维码"))
                                .font(.orbisLabel(.medium))
                                .foregroundStyle(p.secondary)
                            Button {
                                OrbisHaptics.selectionChanged()
                                withAnimation(.easeOut(duration: 0.16)) {
                                    showFallbackHint.toggle()
                                }
                            } label: {
                                Image(systemName: "info.circle")
                                    .font(.system(size: 14, weight: .medium))
                                    .foregroundStyle(p.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.tr("说明"))
                        }
                        if showFallbackHint {
                            Text(L10n.tr("若为小程序码或异形码，可双指放大对准后存相册或分享识别。"))
                                .font(.orbisCaption(.regular))
                                .foregroundStyle(p.secondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 8)
                        }
                    }
                    .padding(.vertical, 4)
                }

                HStack(spacing: 10) {
                    if let url = presentation.selectedItem?.openableUrl {
                        actionButton(
                            title: L10n.tr("打开"),
                            symbol: "arrow.up.right.square",
                            emphasized: true,
                            palette: p,
                            identifier: "screen-qr-action-open"
                        ) {
                            OrbisHaptics.selectionChanged()
                            openScreenQrUrl(url) {
                                emitNotice(L10n.tr("无法打开该链接"))
                            }
                        }
                    }

                    actionButton(
                        title: L10n.tr("存相册"),
                        symbol: "square.and.arrow.down",
                        emphasized: presentation.selectedItem?.openableUrl == nil,
                        palette: p,
                        disabled: savingPhoto,
                        identifier: "screen-qr-action-save"
                    ) {
                        guard !savingPhoto else { return }
                        OrbisHaptics.selectionChanged()
                        savingPhoto = true
                        saveScreenQrImageToPhotoLibrary(displayImage) { ok in
                            savingPhoto = false
                            if ok {
                                OrbisHaptics.commit()
                                emitNotice(L10n.tr("已保存到相册"))
                            } else {
                                emitNotice(L10n.tr("保存到相册失败"))
                            }
                        }
                    }

                    actionButton(
                        title: L10n.tr("分享"),
                        symbol: "square.and.arrow.up",
                        emphasized: false,
                        palette: p,
                        identifier: "screen-qr-action-share"
                    ) {
                        OrbisHaptics.selectionChanged()
                        let uiImage = UIImage(cgImage: displayImage)
                        _ = presentOrbisShareSheet(items: [uiImage])
                    }

                    if let payload = presentation.selectedItem?.payload {
                        actionButton(
                            title: L10n.tr("复制"),
                            symbol: "doc.on.doc",
                            emphasized: false,
                            palette: p,
                            identifier: "screen-qr-action-copy"
                        ) {
                            UIPasteboard.general.string = payload
                            OrbisHaptics.commit()
                            emitNotice(L10n.tr("已复制"))
                        }
                    }
                }

                if let notice = inlineNotice, !notice.isEmpty {
                    Text(notice)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(p.accent)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(p.lift, in: Capsule())
                        .overlay(Capsule().strokeBorder(p.outline.opacity(0.45), lineWidth: 0.6))
                }

                Spacer(minLength: 0)
            }
            .padding(16)
            .background(p.base.ignoresSafeArea())
            .navigationTitle(L10n.tr("识别屏幕码"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if presentation.allItems.count > 1, let onReselect {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(L10n.tr("重选")) {
                            OrbisHaptics.selectionChanged()
                            onReselect()
                        }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button(L10n.tr("关闭")) {
                        onDismiss()
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func actionButton(
        title: String,
        symbol: String,
        emphasized: Bool,
        palette p: OrbisPalette,
        disabled: Bool = false,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .semibold))
                Text(title)
                    .font(.orbisCaption(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(emphasized ? p.onAccent : p.text)
            .frame(maxWidth: .infinity, minHeight: 54)
            .background(
                emphasized ? p.accent : p.lift,
                in: RoundedRectangle(cornerRadius: 13, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 13, style: .continuous)
                    .strokeBorder(
                        emphasized ? p.accent.opacity(0.25) : p.outline.opacity(0.55),
                        lineWidth: 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled ? 0.55 : 1.0)
        .accessibilityIdentifier(identifier)
    }
}

private func computeScreenQrFittedRect(
    containerSize: CGSize,
    imageWidth: CGFloat,
    imageHeight: CGFloat
) -> CGRect {
    let vw = max(1.0, containerSize.width)
    let vh = max(1.0, containerSize.height)
    let iw = max(1.0, imageWidth)
    let ih = max(1.0, imageHeight)
    let scale = min(vw / iw, vh / ih)
    let w = max(1.0, iw * scale)
    let h = max(1.0, ih * scale)
    return CGRect(x: (vw - w) * 0.5, y: (vh - h) * 0.5, width: w, height: h)
}

#endif
