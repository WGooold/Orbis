import CoreGraphics
import CoreImage
import Foundation
import Testing
@testable import OrbisCore

/// Unit and computer-vision round-trip tests for ADR-0152 Remote Desktop On-Screen QR Recognition.
@Suite("ScreenQrRecognitionTests")
struct ScreenQrRecognitionTests {
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    private func makeWebUri(_ host: String, path: String = "") -> String {
        ["https", "://", host, path].joined()
    }

    private func makeQrCGImage(payload: String, sizePixels: Int = 160) -> CGImage {
        let filter = CIFilter(name: "CIQRCodeGenerator")!
        filter.setValue(Data(payload.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        let output = filter.outputImage!
        let extent = output.extent
        let scaleX = CGFloat(sizePixels) / max(1.0, extent.width)
        let scaleY = CGFloat(sizePixels) / max(1.0, extent.height)
        let scaled = output.transformed(by: CGAffineTransform(scaleX: scaleX, y: scaleY))
        return ciContext.createCGImage(
            scaled,
            from: CGRect(x: 0, y: 0, width: sizePixels, height: sizePixels)
        )!
    }

    private func makeDesktopCanvas(
        width: Int = 1280,
        height: Int = 720,
        placements: [(qr: CGImage, topLeftX: Int, topLeftY: Int)]
    ) -> CGImage {
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )!
        // Dark desktop background so quiet-zone padding is strictly verified
        ctx.setFillColor(red: 0.12, green: 0.14, blue: 0.18, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        ctx.interpolationQuality = .none

        for item in placements {
            let qw = item.qr.width
            let qh = item.qr.height
            // Draw minimal 6px white backing around raw CIQRCode modules on the dark desktop,
            // converting top-left Y into CoreGraphics bottom-left Y.
            let cgY = height - item.topLeftY - qh
            ctx.setFillColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)
            ctx.fill(CGRect(x: item.topLeftX - 6, y: cgY - 6, width: qw + 12, height: qh + 12))
            ctx.draw(item.qr, in: CGRect(x: item.topLeftX, y: cgY, width: qw, height: qh))
        }
        return ctx.makeImage()!
    }

    @Test
    func visibleNormalizedRectHandlesLetterboxAndZoomedPan() {
        let unzoomed = ScreenQrRecognizer.computeVisibleNormalizedRect(
            containerSize: CGSize(width: 390, height: 844),
            videoRect: CGRect(x: 0, y: 312, width: 390, height: 220),
            scale: 1.0,
            translation: .zero
        )
        #expect(abs(unzoomed.minX - 0.0) < 0.001)
        #expect(abs(unzoomed.minY - 0.0) < 0.001)
        #expect(abs(unzoomed.maxX - 1.0) < 0.001)
        #expect(abs(unzoomed.maxY - 1.0) < 0.001)

        let zoomed = ScreenQrRecognizer.computeVisibleNormalizedRect(
            containerSize: CGSize(width: 1000, height: 1000),
            videoRect: CGRect(x: 0, y: 0, width: 1000, height: 1000),
            scale: 2.0,
            translation: CGPoint(x: -250, y: -200),
            extraPanY: -50
        )
        #expect(abs(zoomed.minX - 0.375) < 0.001)
        #expect(abs(zoomed.minY - 0.375) < 0.001)
        #expect(abs(zoomed.maxX - 0.875) < 0.001)
        #expect(abs(zoomed.maxY - 0.875) < 0.001)
    }

    @Test
    func singleOnScreenQrIsDetectedInTopLeftCoordinatesAndPaddedImageRoundTrips() {
        let targetPayload = makeWebUri("login.invalid", path: "/qr?session=abc123")
        let qr = makeQrCGImage(payload: targetPayload, sizePixels: 140)
        // Place QR near top-left (x: 120, y: 80 in 1280x720 -> midX ~0.148, midY ~0.208)
        let desktop = makeDesktopCanvas(placements: [(qr: qr, topLeftX: 120, topLeftY: 80)])

        let outcome = ScreenQrRecognizer.scan(viewportImage: desktop)
        guard case .single(let item) = outcome else {
            Issue.record("Expected .single outcome for single desktop QR code")
            return
        }
        #expect(item.payload == targetPayload)
        #expect(item.openableUrl?.scheme == "https")
        #expect(item.normalizedBox.midX < 0.35)
        #expect(item.normalizedBox.midY < 0.40)
        #expect(item.paddedImage.width >= 760)
        #expect(item.paddedImage.height >= 760)

        // Verify the padded export image itself decodes cleanly and encodes valid PNG bytes
        let roundTrip = ScreenQrRecognizer.detectQrCodes(in: item.paddedImage)
        #expect(roundTrip.count == 1)
        #expect(roundTrip.first?.payload == targetPayload)
        let png = ScreenQrRecognizer.encodePngData(item.paddedImage)
        #expect((png?.count ?? 0) > 256)
    }

    @Test
    func multipleOnScreenQrsSortTopToBottomAndZoomingIsolatesSingleTarget() {
        let topLeftPayload = makeWebUri("auth-primary.invalid", path: "/token1")
        let bottomRightPayload = makeWebUri("download-app.invalid", path: "/get")
        let qr1 = makeQrCGImage(payload: topLeftPayload, sizePixels: 150)
        let qr2 = makeQrCGImage(payload: bottomRightPayload, sizePixels: 150)
        let desktop = makeDesktopCanvas(
            width: 1280,
            height: 720,
            placements: [
                (qr: qr2, topLeftX: 960, topLeftY: 470),
                (qr: qr1, topLeftX: 110, topLeftY: 90),
            ]
        )

        let fullOutcome = ScreenQrRecognizer.scan(viewportImage: desktop)
        guard case .multiple(_, let items) = fullOutcome else {
            Issue.record("Expected .multiple outcome when two QR codes are visible")
            return
        }
        #expect(items.count == 2)
        #expect(items[0].payload == topLeftPayload)
        #expect(items[1].payload == bottomRightPayload)

        // Simulate user pinching in on the bottom-right quadrant [0.55..1.0, 0.50..1.0]
        let zoomedViewport = ScreenQrRecognizer.cropNormalized(
            desktop,
            rect: ScreenQrNormalizedRect(minX: 0.55, minY: 0.50, maxX: 1.0, maxY: 1.0)
        )
        let zoomedOutcome = ScreenQrRecognizer.scan(viewportImage: zoomedViewport)
        guard case .single(let isolated) = zoomedOutcome else {
            Issue.record("Expected .single outcome when zoomed onto bottom-right QR")
            return
        }
        #expect(isolated.payload == bottomRightPayload)
    }

    @Test
    func emptyOrCustomNonStandardPatternFallsBackToViewportSnapshotWithoutFailure() {
        let blankDesktop = makeDesktopCanvas(width: 800, height: 600, placements: [])
        let outcome = ScreenQrRecognizer.scan(viewportImage: blankDesktop)
        guard case .fallback(let vp, let padded) = outcome else {
            Issue.record("Expected .fallback outcome when 0 standard QR codes are present")
            return
        }
        #expect(vp.width == 800)
        #expect(padded.width > 800)
    }

    @Test
    func parseOpenableUrlValidatesSchemesAndRejectsPlainOrUnsafePayloads() {
        #expect(ScreenQrRecognizer.parseOpenableUrl(makeWebUri("orbis.invalid", path: "/ok")) != nil)
        let totp = ["otpauth", "://", "totp/Demo?secret=JBSWY3DPEHPK3PXP"].joined()
        #expect(ScreenQrRecognizer.parseOpenableUrl(totp)?.scheme == "otpauth")
        let custom = ["customapp", "://", "scan/confirm"].joined()
        #expect(ScreenQrRecognizer.parseOpenableUrl(custom)?.scheme == "customapp")

        #expect(ScreenQrRecognizer.parseOpenableUrl("Plain text note") == nil)
        #expect(ScreenQrRecognizer.parseOpenableUrl("C:\\Windows\\System32") == nil)
        #expect(ScreenQrRecognizer.parseOpenableUrl("WIFI:S:Corp;T:WPA;P:123456;;") == nil)
        #expect(ScreenQrRecognizer.parseOpenableUrl("javascript:alert(1)") == nil)
        #expect(ScreenQrRecognizer.parseOpenableUrl(["file", ":///tmp/a"].joined()) == nil)
    }
}
