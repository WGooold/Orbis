import AVKit
import CryptoKit
import ImageIO
import QuickLook
import SwiftUI
import WebKit

/// FILE-PREVIEW-02. Live chat supplies the verified snapshot; Downloads supplies an owned local file.
enum NativeFileReaderSource: Equatable, Sendable {
    case snapshot(Data)
    case download(URL, sha256: String?)
}

enum FileReaderContent: Sendable {
    case image(CGImage)
    case pdf(Data, pageCount: Int, first: CGImage)
    case text(String, truncated: Bool)
    case video(ReaderTemporaryFile)
}

final class ReaderTemporaryFile: Sendable {
    let url: URL
    init(suffix: String) { url = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-preview-\(UUID()).\(suffix)") }
    deinit { let file = url; Task.detached(priority: .utility) { try? FileManager.default.removeItem(at: file) } }

}

private func localVideoAsset(_ file: ReaderTemporaryFile) -> AVURLAsset {
    AVURLAsset(url: file.url, options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
}

private let officeExtensions: Set<String> = ["doc", "docx", "xls", "xlsx", "ppt", "pptx"]

/// One decoder at a time, including during fast replacement of a preview. No file work in body/updateUIView.
actor FileReaderWorker {
    static let shared = FileReaderWorker()
    private let unsupported = CocoaError(.fileReadCorruptFile)
    private var sweptTemporaryFiles = false

    /// FILE-PREVIEW-03: a saved page opens in the offline reader from a digest-checked copy of the local file.
    func webPage(_ url: URL, name: String, sha256: String?, virtualPath: String? = nil) throws -> ChatFilePreview.WebResource {
        guard let format = ChatFilePreview.Format(fileName: name), format.isWeb else { throw unsupported }
        let bytes = try snapshot(url, limit: format.budget, sha256: sha256)
        guard !bytes.isEmpty else { throw unsupported }
        let text = format == .svg ? "image/svg+xml" : "text/html"
        let mime = String(data: bytes, encoding: .utf8) != nil ? text + "; charset=utf-8" : text
        let trimmedVirtual = virtualPath?.trimmingCharacters(in: .whitespacesAndNewlines)
        let entryPath = (trimmedVirtual?.isEmpty == false ? trimmedVirtual! : "page." + (format == .svg ? "svg" : "html"))
        return .init(path: entryPath, mimeType: mime, body: bytes,
                     sha256: SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
    }

    /// FILE-PREVIEW-03: read and SHA-256 verify a local downloaded dependency asset off the main thread.
    func readVerifiedAsset(url: URL, sha256: String?, maxBytes: Int = 16 * 1024 * 1024) throws -> Data {
        try Task.checkCancellation()
        return try Self.readVerifiedDataSync(url: url, sha256: sha256, maxBytes: maxBytes)
    }

    nonisolated static func readVerifiedDataSync(url: URL, sha256: String?, maxBytes: Int) throws -> Data {
        try checkFile(url, maxBytes: maxBytes)
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        // Snapshot, rather than mmap or hand a writable Downloads path to a reader.
        let bytes = try handle.read(upToCount: maxBytes + 1) ?? Data()
        guard bytes.count > 0, bytes.count <= maxBytes else { throw CocoaError(.fileReadCorruptFile) }
        if let sha256 {
            guard SHA256.hash(data: bytes).map({ String(format: "%02x", $0) }).joined() == sha256.lowercased() else {
                throw CocoaError(.fileReadCorruptFile)
            }
        }
        return bytes
    }

    func read(_ source: NativeFileReaderSource, format: ChatFilePreview.Format, fullScreen: Bool) async throws -> FileReaderContent {
        try Task.checkCancellation()
        let bytes: Data
        switch source {
        case .snapshot(let data): bytes = data
        case .download(let url, let sha256): bytes = try snapshot(url, limit: format.budget, sha256: sha256)
        }
        try Task.checkCancellation()
        guard !bytes.isEmpty, bytes.count <= format.budget, !format.isWeb, format.matchesBytes(bytes) else { throw unsupported }
        let edge = fullScreen ? 2_048 : 640
        switch format {
        case .jpeg, .png:
            guard let source = CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
                  CGImageSourceGetCount(source) == 1,
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
                  (1...8192).contains(width), (1...8192).contains(height), width * height <= 16_000_000,
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceShouldCacheImmediately: true,
                    kCGImageSourceThumbnailMaxPixelSize: edge] as CFDictionary) else { throw unsupported }
            return .image(image)
        case .pdf:
            let doc = try pdfDocument(bytes)
            return .pdf(bytes, pageCount: doc.numberOfPages, first: try drawPDF(doc, page: 1, edge: edge))
        case .text, .markdown:
            guard let text = String(data: bytes, encoding: .utf8) else { throw unsupported }
            let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            let prefix = String(normalized.unicodeScalars.prefix(fullScreen ? 16_384 : 4_096))
            let rendered = prefix.split(separator: "\n", maxSplits: 250, omittingEmptySubsequences: false).prefix(250).joined(separator: "\n")
            return .text(rendered, truncated: rendered.utf8.count < normalized.utf8.count)
        case .mp4:
            guard fullScreen else { throw unsupported }
            let file = try stage(bytes, suffix: "mp4")
            let asset = localVideoAsset(file)
            let (playable, duration) = try await asset.load(.isPlayable, .duration)
            let tracks = try await asset.loadTracks(withMediaType: .video)
            guard playable, duration.seconds.isFinite, duration.seconds > 0, duration.seconds <= 180,
                  !tracks.isEmpty, tracks.count <= 16 else { throw unsupported }
            for track in tracks {
                let size = try await track.load(.naturalSize)
                guard (1...1920).contains(size.width), (1...1920).contains(size.height), size.width * size.height <= 1920 * 1080 else { throw unsupported }
            }
            try Task.checkCancellation()
            return .video(file)
        case .html, .svg: throw unsupported
        }
    }

    func office(_ url: URL, name: String, sha256: String?) throws -> ReaderTemporaryFile {
        try Task.checkCancellation()
        let suffix = (name as NSString).pathExtension.lowercased()
        guard officeExtensions.contains(suffix) else { throw unsupported }
        let bytes = try snapshot(url, limit: 32 * 1024 * 1024, sha256: sha256)
        try Task.checkCancellation()
        return try stage(bytes, suffix: suffix)
    }

    private func snapshot(_ url: URL, limit: Int, sha256: String?) throws -> Data {
        try Self.readVerifiedDataSync(url: url, sha256: sha256, maxBytes: limit)
    }

    private func stage(_ bytes: Data, suffix: String) throws -> ReaderTemporaryFile {
        if !sweptTemporaryFiles {
            sweptTemporaryFiles = true
            let fm = FileManager.default
            let entries = (try? fm.contentsOfDirectory(at: fm.temporaryDirectory, includingPropertiesForKeys: nil)) ?? []
            for stale in entries where stale.lastPathComponent.hasPrefix("orbis-preview-") &&
                (officeExtensions.contains(stale.pathExtension) || stale.pathExtension == "mp4") {
                try? fm.removeItem(at: stale)
            }
        }
        let file = ReaderTemporaryFile(suffix: suffix)
        try bytes.write(to: file.url, options: .atomic)
        return file
    }

    func pdfPage(_ data: Data, page: Int) throws -> CGImage {
        try Task.checkCancellation()
        return try drawPDF(pdfDocument(data), page: page, edge: 2048)
    }

    private func pdfDocument(_ data: Data) throws -> CGPDFDocument {
        guard let provider = CGDataProvider(data: data as CFData), let doc = CGPDFDocument(provider),
              !doc.isEncrypted, (1...100).contains(doc.numberOfPages) else { throw unsupported }
        return doc
    }

    private func drawPDF(_ doc: CGPDFDocument, page: Int, edge: Int) throws -> CGImage {
        guard let page = doc.page(at: page) else { throw unsupported }
        let box = page.getBoxRect(.cropBox)
        let rotated = page.rotationAngle % 180 != 0
        let width = rotated ? box.height : box.width, height = rotated ? box.width : box.height
        guard [box.minX, box.minY, width, height].allSatisfy(\.isFinite), width > 0, height > 0 else { throw unsupported }
        let scale = CGFloat(edge) / max(width, height)
        let w = max(1, Int((width * scale).rounded())), h = max(1, Int((height * scale).rounded()))
        guard let context = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw unsupported }
        let canvas = CGRect(x: 0, y: 0, width: w, height: h)
        context.setFillColor(gray: 1, alpha: 1); context.fill(canvas)
        context.concatenate(page.getDrawingTransform(.cropBox, rect: canvas, rotate: 0, preserveAspectRatio: true))
        context.drawPDFPage(page)
        guard let result = context.makeImage() else { throw unsupported }
        return result
    }

    static func checkFile(_ url: URL, maxBytes: Int? = nil) throws {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true, let size = values.fileSize,
              size >= 0, maxBytes.map({ size <= $0 }) ?? true else { throw CocoaError(.fileReadNoSuchFile) }
    }
}

struct NativeFileReader: View {
    let source: NativeFileReaderSource
    let format: ChatFilePreview.Format
    let fullScreen: Bool
    var onFailure: () -> Void = {}
    @State private var content: FileReaderContent?
    @State private var failed = false

    var body: some View {
        Group {
            switch content {
            case .image(let image):
                if fullScreen { PreviewZoomImage(image: image) }
                else { thumbnail(image) }
            case .pdf(let bytes, let pageCount, let first):
                if fullScreen { PDFPreviewPages(bytes: bytes, pageCount: pageCount, first: first) }
                else { thumbnail(first) }
            case .text(let text, let truncated):
                if fullScreen { ScrollView { documentView(text, truncated: truncated).textSelection(.enabled) } }
                else { documentView(text, truncated: false).clipped() }
            case .video(let file): LocalVideoPreview(file: file, failed: fail)
            case nil:
                if failed { Text(L10n.tr("此文件无法预览")).font(.orbisLabel()) }
                else { ProgressView().accessibilityLabel(L10n.tr("正在加载预览")) }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
            .task(id: source) {
                content = nil
                failed = false
                do {
                    let value = try await FileReaderWorker.shared.read(source, format: format, fullScreen: fullScreen)
                    if !Task.isCancelled { content = value }
                } catch { if !Task.isCancelled { fail() } }
            }
    }

    private func fail() { content = nil; failed = true; onFailure() }

    private func thumbnail(_ image: CGImage) -> some View {
        Image(decorative: image, scale: 1).resizable().scaledToFit().padding(8)
    }

    private func textView(_ text: String, truncated: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: text).font(.system(.footnote, design: .monospaced)).lineLimit(fullScreen ? nil : 14)
            if truncated { Text(L10n.tr("内容已截断")).font(.orbisCaption()) }
        }.padding(12).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    @ViewBuilder private func documentView(_ text: String, truncated: Bool) -> some View {
        if format == .markdown {
            VStack(alignment: .leading, spacing: 8) {
                MarkdownMessage(text: text)
                if truncated { Text(L10n.tr("内容已截断")).font(.orbisCaption()) }
            }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
        } else {
            textView(text, truncated: truncated)
        }
    }
}

private struct PDFPreviewPages: View {
    let bytes: Data
    let pageCount: Int
    let first: CGImage
    @State private var page = 1
    @State private var raster: (page: Int, image: CGImage)?
    @State private var failedPage: Int?
    var body: some View {
        VStack(spacing: 8) {
            Group {
                if page == 1 { PreviewZoomImage(image: first).id(page) }
                else if let raster, raster.page == page { PreviewZoomImage(image: raster.image).id(page) }
                else if failedPage == page { Text(L10n.tr("此文件无法预览")).font(.orbisLabel()) }
                else { ProgressView().accessibilityLabel(L10n.tr("正在加载预览")) }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            HStack {
                OrbisIconButton(symbol: "chevron.left", label: L10n.tr("上一页")) { page -= 1 }.disabled(page <= 1)
                Text("\(page) / \(pageCount)").font(.orbisCaption()).monospacedDigit()
                OrbisIconButton(symbol: "chevron.right", label: L10n.tr("下一页")) { page += 1 }.disabled(page >= pageCount)
            }.padding(.bottom, 8)
        }.task(id: page) {
            let target = page
            raster = nil; failedPage = nil
            guard target > 1 else { return }
            do {
                let image = try await FileReaderWorker.shared.pdfPage(bytes, page: target)
                if !Task.isCancelled, page == target { raster = (target, image) }
            } catch { if !Task.isCancelled, page == target { failedPage = target } }
        }
    }
}

struct PreviewZoomImage: UIViewRepresentable {
    let image: CGImage
    func makeUIView(context: Context) -> PreviewZoomScroll {
        PreviewZoomScroll(frame: .zero)
    }
    func updateUIView(_ view: PreviewZoomScroll, context: Context) { view.setImage(image) }
}

/// FILE-PREVIEW-05: fits the reader, pinches up to 4x, and double-tap toggles 2.5x at the tapped point.
final class PreviewZoomScroll: UIScrollView, UIScrollViewDelegate {
    private let artwork = UIImageView()
    private var current: CGImage?
    private var fitted: CGSize = .zero
    override init(frame: CGRect) {
        super.init(frame: frame)
        delegate = self; maximumZoomScale = 4; bouncesZoom = true
        contentInsetAdjustmentBehavior = .never
        showsHorizontalScrollIndicator = false; showsVerticalScrollIndicator = false
        artwork.contentMode = .scaleAspectFit
        addSubview(artwork)
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
    }
    @objc private func toggleZoom(_ gesture: UITapGestureRecognizer) {
        guard artwork.image != nil else { return }
        if zoomScale > minimumZoomScale + 0.01 { setZoomScale(minimumZoomScale, animated: !UIAccessibility.isReduceMotionEnabled); return }
        let scale: CGFloat = 2.5
        let point = gesture.location(in: artwork)
        let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height),
             animated: !UIAccessibility.isReduceMotionEnabled)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
    func setImage(_ image: CGImage) {
        guard current !== image else { return }
        current = image; artwork.image = UIImage(cgImage: image); fitted = .zero
        setNeedsLayout()
    }
    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != fitted, bounds.width > 0, bounds.height > 0, let image = artwork.image {
            fitted = bounds.size; zoomScale = 1
            let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
            artwork.frame = CGRect(origin: .zero, size: CGSize(width: image.size.width * scale, height: image.size.height * scale))
            contentSize = artwork.bounds.size
        }
        centerArtwork()
    }
    func viewForZooming(in scrollView: UIScrollView) -> UIView? { artwork }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { centerArtwork() }
    private func centerArtwork() {
        artwork.center = CGPoint(x: max(bounds.width, contentSize.width) / 2, y: max(bounds.height, contentSize.height) / 2)
    }
}

private struct LocalVideoPreview: UIViewControllerRepresentable {
    let file: ReaderTemporaryFile
    let failed: () -> Void
    final class Coordinator { var status: NSKeyValueObservation? }
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let item = AVPlayerItem(asset: localVideoAsset(file))
        let controller = AVPlayerViewController()
        controller.allowsPictureInPicturePlayback = false
        let player = AVPlayer(playerItem: item)
        player.allowsExternalPlayback = false
        controller.player = player
        context.coordinator.status = item.observe(\.status, options: [.initial, .new]) { item, _ in
            if item.status == .failed { Task { @MainActor in failed() } }
        }
        return controller // Neither opening nor preparing the player calls play().
    }
    func updateUIViewController(_ controller: AVPlayerViewController, context: Context) {}
    static func dismantleUIViewController(_ controller: AVPlayerViewController, coordinator: Coordinator) {
        coordinator.status = nil; controller.player?.pause(); controller.player = nil
    }
}

/// Builds a snapshot of verified, completed same-host downloads owned by `transfers`.
@MainActor
func offlineDownloadRecords(for hostKey: String, transfers: FileTransfers) -> [OfflineDownloadRecord] {
    transfers.currentTasks.compactMap { item -> OfflineDownloadRecord? in
        guard item.direction == "download",
              item.status == "completed",
              item.hostKey == hostKey,
              let verified = transfers.completedLocalDownload(item.id),
              let localPath = verified.localPath,
              !localPath.isEmpty else {
            return nil
        }
        return OfflineDownloadRecord(
            id: verified.id,
            hostKey: verified.hostKey,
            sourcePath: verified.sourcePath ?? verified.name,
            name: verified.name,
            localPath: localPath,
            sha256: verified.sha256,
            size: verified.size
        )
    }
}

/// Off-main-thread exporter for standalone HTML and relative-path-preserving ZIP bundles.
/// Enforces FILE-PREVIEW-03 file validation and SHA-256 integrity on every read file.
enum OfflineBundleExportWorker {
    static func exportStandaloneHTML(
        mainRecord: OfflineDownloadRecord,
        allRecords: [OfflineDownloadRecord],
        maxTotalBytes: Int = 32 * 1024 * 1024
    ) async throws -> URL {
        try await Task.detached(priority: .userInitiated) {
            sweepStaleExports()
            let mainData = try FileReaderWorker.readVerifiedDataSync(
                url: URL(fileURLWithPath: mainRecord.localPath),
                sha256: mainRecord.sha256,
                maxBytes: maxTotalBytes
            )
            let bundled = OfflineHTMLBundler.buildStandaloneHTML(
                mainSourcePath: mainRecord.sourcePath,
                mainHTMLData: mainData,
                resolveAsset: { resolvedPath in
                    guard let matched = findMatchingOfflineDownload(
                        resolvedPath: resolvedPath,
                        hostKey: mainRecord.hostKey,
                        records: allRecords
                    ) else { return nil }
                    guard let assetData = try? FileReaderWorker.readVerifiedDataSync(
                        url: URL(fileURLWithPath: matched.localPath),
                        sha256: matched.sha256,
                        maxBytes: 16 * 1024 * 1024
                    ) else { return nil }
                    return (assetData, inferredSharedWorkspaceMimeType(for: resolvedPath))
                },
                maxTotalBytes: maxTotalBytes
            )
            let stem = sanitizedExportStem(from: mainRecord.name, fallback: "page")
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("orbis-export-\(stem).html")
            try bundled.write(to: url, options: .atomic)
            return url
        }.value
    }

    static func exportZipBundle(
        mainRecord: OfflineDownloadRecord,
        dependencies: [OfflineDownloadRecord],
        maxEntryBytes: Int = 32 * 1024 * 1024,
        maxTotalBytes: Int = 64 * 1024 * 1024
    ) async throws -> URL {
        try await Task.detached(priority: .userInitiated) {
            sweepStaleExports()
            let mainData = try FileReaderWorker.readVerifiedDataSync(
                url: URL(fileURLWithPath: mainRecord.localPath),
                sha256: mainRecord.sha256,
                maxBytes: maxEntryBytes
            )
            var totalBytes = mainData.count
            var loadedDeps: [(record: OfflineDownloadRecord, data: Data)] = []
            for dep in dependencies {
                guard dep.id != mainRecord.id else { continue }
                guard let depData = try? FileReaderWorker.readVerifiedDataSync(
                    url: URL(fileURLWithPath: dep.localPath),
                    sha256: dep.sha256,
                    maxBytes: maxEntryBytes
                ) else { continue }
                guard totalBytes + depData.count <= maxTotalBytes else { continue }
                totalBytes += depData.count
                loadedDeps.append((dep, depData))
            }
            let relativeMap = OfflineZipBundler.computeRelativeBundlePaths(
                mainSourcePath: mainRecord.sourcePath,
                dependencySourcePaths: loadedDeps.map(\.record.sourcePath)
            )
            var zipEntries: [(relativePath: String, data: Data)] = []
            zipEntries.append((relativeMap[mainRecord.sourcePath] ?? mainRecord.name, mainData))
            for item in loadedDeps {
                let rel = relativeMap[item.record.sourcePath] ?? item.record.name
                zipEntries.append((rel, item.data))
            }
            let zipData = OfflineZipBundler.buildZip(entries: zipEntries)
            let stem = sanitizedExportStem(from: mainRecord.name, fallback: "bundle")
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(stem)-bundle.zip")
            try zipData.write(to: url, options: .atomic)
            return url
        }.value
    }

    private static func sanitizedExportStem(from fileName: String, fallback: String) -> String {
        let base = ((fileName as NSString).lastPathComponent as NSString).deletingPathExtension
        let cleaned = base
            .replacingOccurrences(of: #"[/\\:*?"<>|\n\r\t]+"#, with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: " .-"))
        if cleaned.isEmpty { return fallback }
        return String(cleaned.prefix(80))
    }

    private static func sweepStaleExports() {
        let fm = FileManager.default
        let cutoff = Date().addingTimeInterval(-600)
        let entries = (try? fm.contentsOfDirectory(
            at: fm.temporaryDirectory,
            includingPropertiesForKeys: [.contentModificationDateKey]
        )) ?? []
        for entry in entries {
            let name = entry.lastPathComponent
            guard name.hasPrefix("orbis-export-") || name.hasSuffix("-bundle.zip") else { continue }
            if let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
               modified < cutoff {
                try? fm.removeItem(at: entry)
            }
        }
    }
}

/// Presents a UIKit share sheet cleanly on top of the topmost presented controller (including
/// inside nested `OrbisSheetViewController` bottom sheets) with iPad popover anchoring.
@MainActor @discardableResult
func presentOrbisShareSheet(items: [Any]) -> Bool {
    guard !items.isEmpty else { return false }
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        .filter { $0.activationState == .foregroundActive }
    guard var presenter = scenes.compactMap(\.keyWindow).first?.rootViewController else { return false }
    while let next = presenter.presentedViewController {
        guard !next.isBeingDismissed else { return false }
        presenter = next
    }
    guard !(presenter is UIActivityViewController), presenter.viewIfLoaded?.window != nil else { return false }
    let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
    if let popover = controller.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
            x: presenter.view.bounds.midX,
            y: min(presenter.view.bounds.maxY - 24, presenter.view.bounds.minY + 64),
            width: 1,
            height: 1
        )
        popover.permittedArrowDirections = [.up]
    }
    presenter.present(controller, animated: !UIAccessibility.isReduceMotionEnabled)
    return true
}

/// A view owns preparation, not the chooser. Losing the page or tapping Cancel
/// invalidates the task before a late file can present over another screen.
@MainActor
final class OrbisFileShareAction: ObservableObject {
    @Published private(set) var preparing = false
    private var task: Task<Void, Never>?

    func start(prepare: @escaping @MainActor () async throws -> URL, onFailure: @escaping (String) -> Void) {
        guard task == nil else { return }
        preparing = true
        task = Task { [weak self] in
            defer { if !Task.isCancelled { self?.cancel() } }
            do {
                let url = try await prepare()
                if Task.isCancelled || self == nil {
                    await MobileFileShare.discard(url)
                } else if !presentOrbisShareSheet(items: [url]) {
                    await MobileFileShare.discard(url)
                    if !Task.isCancelled { onFailure(L10n.tr("无法分享此文件")) }
                }
            } catch is CancellationError {
                // An explicit cancel or a view/owner change is not an error.
            } catch {
                if !Task.isCancelled {
                    onFailure((error as? MobileFileShareError)?.errorDescription ?? L10n.tr("无法分享此文件"))
                }
            }
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        preparing = false
    }
}

struct OrbisFileShareProgress: View {
    let cancel: () -> Void
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let palette = OrbisPalette(scheme)
        HStack(spacing: 12) {
            ProgressView().tint(palette.accent)
            Text(L10n.tr("正在准备文件…")).font(.orbisLabel(.semibold)).foregroundStyle(palette.text)
            Button(L10n.tr("取消"), action: cancel)
                .font(.orbisLabel(.semibold))
                .frame(minHeight: 44)
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
        .orbisModalSurface(radius: OrbisRadius.control)
        .padding(20)
    }
}

struct DownloadedFilePage: View {
    static func supportsPreview(_ task: FileTransfer) -> Bool {
        guard task.size > 0 else { return false }
        if let format = ChatFilePreview.Format(fileName: task.name) { return task.size <= format.budget }
        return officeExtensions.contains((task.name as NSString).pathExtension.lowercased()) && task.size <= 32 * 1024 * 1024
    }

    let task: FileTransfer?
    var transfers: FileTransfers? = nil
    let back: () -> Void
    @Environment(\.orbisPageActivity) private var activity
    @Environment(\.scenePhase) private var phase
    @Environment(\.colorScheme) private var scheme
    @State private var currentTask: FileTransfer?
    @State private var historyStack: [FileTransfer] = []
    @State private var markdownReloadToken = UUID()
    @State private var file: URL?
    @State private var unreadable = false
    @State private var officeCopy: ReaderTemporaryFile?
    @State private var preparingOffice = false
    @State private var downloadedDeps: [FileTransfer] = []
    @State private var exporting = false
    @State private var feedbackMessage: String?

    private var activeTask: FileTransfer? { currentTask ?? task }
    private var palette: OrbisPalette { OrbisPalette(scheme) }

    var body: some View {
        let current = activeTask
        let currentFormat = current.flatMap { ChatFilePreview.Format(fileName: $0.name) }
        VStack(spacing: 0) {
            OrbisPageHeader(
                title: current?.name ?? L10n.tr("预览"),
                backLabel: historyStack.isEmpty ? L10n.tr("返回") : L10n.tr("返回上一文件"),
                back: handleBack
            ) {
                if exporting {
                    ProgressView()
                        .controlSize(.small)
                        .frame(width: 48, height: 48)
                        .accessibilityLabel(L10n.tr("正在打包导出…"))
                } else if let file, let current, current.direction == "download" {
                    if downloadedDeps.isEmpty {
                        ShareLink(item: file) { OrbisActionSymbol(systemName: "square.and.arrow.up").frame(width: 48, height: 48) }
                            .accessibilityLabel(L10n.tr("分享"))
                    } else {
                        Menu {
                            if currentFormat == .html {
                                Button {
                                    exportDownloadedBundle(task: current, deps: downloadedDeps, asStandaloneHTML: true)
                                } label: {
                                    Label(L10n.tr("导出单文件 HTML"), systemImage: "doc.richtext")
                                }
                                .accessibilityIdentifier("download-export-standalone-html")
                            }
                            Button {
                                exportDownloadedBundle(task: current, deps: downloadedDeps, asStandaloneHTML: false)
                            } label: {
                                Label(L10n.tr("打包分享 (.zip)"), systemImage: "doc.zipper")
                            }
                            .accessibilityIdentifier("download-export-zip")
                            Button {
                                presentOrbisShareSheet(items: [file])
                            } label: {
                                Label(L10n.tr("仅分享原文件"), systemImage: "square.and.arrow.up")
                            }
                            .accessibilityIdentifier("download-share-original")
                        } label: {
                            OrbisActionSymbol(systemName: "square.and.arrow.up")
                                .frame(width: 48, height: 48)
                        }
                        .accessibilityLabel(L10n.tr("分享与导出"))
                        .accessibilityIdentifier("download-share-export-menu")
                    }
                }
            }
            ZStack(alignment: .bottom) {
                Group {
                    if let file, let current, activity.isTop, phase == .active {
                        if let format = currentFormat, !format.isWeb {
                            if format == .markdown {
                                NativeFileReader(source: .download(file, sha256: current.sha256), format: format, fullScreen: true)
                                    .id(current.id)
                                    .environment(\.workspaceMarkdownContext, offlineMarkdownContext(for: current))
                            } else {
                                NativeFileReader(source: .download(file, sha256: current.sha256), format: format, fullScreen: true)
                                    .id(current.id)
                            }
                        } else if currentFormat?.isWeb == true {
                            DownloadedWebPage(file: file, task: current, transfers: transfers)
                                .id(current.id)
                        } else if let officeCopy, QLPreviewController.canPreview(officeCopy.url as NSURL) {
                            OfficeQuickLook(file: officeCopy)
                        } else if preparingOffice {
                            ProgressView().accessibilityLabel(L10n.tr("正在加载预览"))
                        } else {
                            Text(L10n.tr("此文件无法预览")).font(.orbisLabel())
                        }
                    } else if unreadable || current == nil { Text(L10n.tr("此文件无法预览")).font(.orbisLabel()) }
                    else if file == nil { ProgressView().accessibilityLabel(L10n.tr("正在加载预览")) }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)

                if exporting {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(L10n.tr("正在打包导出…"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.text)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .orbisModalSurface(radius: OrbisRadius.control)
                    .padding(.horizontal, 20)
                    .padding(.bottom, 20)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                } else if let msg = feedbackMessage {
                    Text(msg)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.text)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .orbisModalSurface(radius: OrbisRadius.control)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 20)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear { transfers?.openedDownload(current?.id) }
        .onChange(of: current?.id) { _, id in transfers?.openedDownload(id) }
        .onDisappear { transfers?.openedDownload(nil) }
        .orbisBackPriority("downloaded-file-history", active: !historyStack.isEmpty) {
            handleBack()
        }
        .onChange(of: task?.id) { _, _ in
            currentTask = nil
            historyStack = []
            markdownReloadToken = UUID()
        }
        .task(id: activeTask?.id) {
            file = nil
            officeCopy = nil
            unreadable = false
            preparingOffice = false
            downloadedDeps = []
            exporting = false
            guard let active = activeTask, let path = active.localPath else { return }
            let url = URL(fileURLWithPath: path)
            let valid = await Task.detached(priority: .utility) { (try? FileReaderWorker.checkFile(url)) != nil }.value
            guard !Task.isCancelled else { return }
            guard valid else { unreadable = true; return }
            preparingOffice = officeExtensions.contains((active.name as NSString).pathExtension.lowercased())
            file = url
            if preparingOffice {
                let copy = try? await FileReaderWorker.shared.office(url, name: active.name, sha256: active.sha256)
                if !Task.isCancelled { officeCopy = copy; preparingOffice = false }
                return
            }
            // Off-main scan of same-host downloaded dependencies for HTML / Markdown Share/Export menu.
            let format = ChatFilePreview.Format(fileName: active.name)
            if active.direction == "download",
               let transfers,
               (format == .html || format == .markdown) {
                let allRecords = offlineDownloadRecords(for: active.hostKey, transfers: transfers)
                let taskById = Dictionary(uniqueKeysWithValues: transfers.currentTasks.map { ($0.id, $0) })
                let mainRecord = OfflineDownloadRecord(
                    id: active.id,
                    hostKey: active.hostKey,
                    sourcePath: active.sourcePath ?? active.name,
                    name: active.name,
                    localPath: path,
                    sha256: active.sha256,
                    size: active.size
                )
                let isMarkdown = format == .markdown
                let budget = format?.budget ?? (8 * 1024 * 1024)
                let matchedIds: [String] = await Task.detached(priority: .utility) {
                    guard let bytes = try? FileReaderWorker.readVerifiedDataSync(
                        url: url,
                        sha256: mainRecord.sha256,
                        maxBytes: budget
                    ),
                    let mainText = String(data: bytes, encoding: .utf8) ?? String(data: bytes, encoding: .isoLatin1) else {
                        return []
                    }
                    let deps = collectOfflineDownloadedDependencies(
                        mainRecord: mainRecord,
                        mainText: mainText,
                        isMarkdown: isMarkdown,
                        allRecords: allRecords,
                        readText: { record in
                            guard let data = try? FileReaderWorker.readVerifiedDataSync(
                                url: URL(fileURLWithPath: record.localPath),
                                sha256: record.sha256,
                                maxBytes: 4 * 1024 * 1024
                            ) else { return nil }
                            return String(data: data, encoding: .utf8)
                        }
                    )
                    return deps.map(\.id)
                }.value
                guard !Task.isCancelled else { return }
                downloadedDeps = matchedIds.compactMap { id in
                    guard let verified = transfers.completedLocalDownload(id) else { return nil }
                    return taskById[verified.id] ?? verified
                }
            }
        }
    }

    private func handleBack() {
        feedbackMessage = nil
        if let previous = historyStack.popLast() {
            currentTask = previous
            markdownReloadToken = UUID()
        } else {
            back()
        }
    }

    private func offlineMarkdownContext(for active: FileTransfer) -> WorkspaceMarkdownContext {
        let basePath = active.sourcePath ?? active.name
        let hostKey = active.hostKey
        let transfersRef = transfers
        return WorkspaceMarkdownContext(
            baseFilePath: basePath,
            reloadToken: markdownReloadToken,
            transfers: nil,
            isOfflineDownloads: true,
            fetchResource: { resolvedPath, completion in
                Task { @MainActor in
                    guard let transfersRef else {
                        completion(.failed(nil))
                        return
                    }
                    let records = offlineDownloadRecords(for: hostKey, transfers: transfersRef)
                    guard let matched = findMatchingOfflineDownload(
                        resolvedPath: resolvedPath,
                        hostKey: hostKey,
                        records: records
                    ),
                    let verified = transfersRef.completedLocalDownload(matched.id),
                    let localPath = verified.localPath else {
                        completion(.failed(nil))
                        return
                    }
                    let url = URL(fileURLWithPath: localPath)
                    let sha256 = verified.sha256
                    let mime = inferredSharedWorkspaceMimeType(for: resolvedPath)
                    do {
                        let data = try await FileReaderWorker.shared.readVerifiedAsset(
                            url: url,
                            sha256: sha256,
                            maxBytes: 16 * 1024 * 1024
                        )
                        completion(.loaded(data: data, mimeType: mime))
                    } catch {
                        completion(.failed(nil))
                    }
                }
            },
            onOpenLink: { resolvedPath in
                guard let transfersRef else {
                    showTransientFeedback(L10n.tr("未下载此关联文件"))
                    return
                }
                let records = offlineDownloadRecords(for: hostKey, transfers: transfersRef)
                guard let matched = findMatchingOfflineDownload(
                    resolvedPath: resolvedPath,
                    hostKey: hostKey,
                    records: records
                ),
                let verified = transfersRef.completedLocalDownload(matched.id) else {
                    showTransientFeedback(L10n.tr("未下载此关联文件"))
                    return
                }
                guard verified.id != active.id else { return }
                historyStack.append(active)
                currentTask = verified
                markdownReloadToken = UUID()
            }
        )
    }

    private func exportDownloadedBundle(task active: FileTransfer, deps: [FileTransfer], asStandaloneHTML: Bool) {
        guard !exporting, let localPath = active.localPath else { return }
        exporting = true
        feedbackMessage = nil
        let mainRecord = OfflineDownloadRecord(
            id: active.id,
            hostKey: active.hostKey,
            sourcePath: active.sourcePath ?? active.name,
            name: active.name,
            localPath: localPath,
            sha256: active.sha256,
            size: active.size
        )
        let allRecords = transfers.map { offlineDownloadRecords(for: active.hostKey, transfers: $0) } ?? []
        let depRecords: [OfflineDownloadRecord] = deps.compactMap { item in
            guard let depPath = item.localPath else { return nil }
            return OfflineDownloadRecord(
                id: item.id,
                hostKey: item.hostKey,
                sourcePath: item.sourcePath ?? item.name,
                name: item.name,
                localPath: depPath,
                sha256: item.sha256,
                size: item.size
            )
        }
        Task { @MainActor in
            do {
                let exportURL: URL
                if asStandaloneHTML {
                    exportURL = try await OfflineBundleExportWorker.exportStandaloneHTML(
                        mainRecord: mainRecord,
                        allRecords: allRecords
                    )
                } else {
                    exportURL = try await OfflineBundleExportWorker.exportZipBundle(
                        mainRecord: mainRecord,
                        dependencies: depRecords
                    )
                }
                exporting = false
                presentOrbisShareSheet(items: [exportURL])
            } catch {
                exporting = false
                showTransientFeedback(L10n.tr("导出失败，请重试"))
            }
        }
    }

    private func showTransientFeedback(_ text: String) {
        withAnimation(.easeInOut(duration: 0.2)) { feedbackMessage = text }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.4) {
            withAnimation(.easeInOut(duration: 0.2)) {
                if feedbackMessage == text { feedbackMessage = nil }
            }
        }
    }
}

/// A saved page in the same offline reader as chat previews. Resolves relative resources strictly
/// from verified, completed same-host local downloads (zero Host requests).
private struct DownloadedWebPage: View {
    let file: URL
    let task: FileTransfer
    let transfers: FileTransfers?
    @State private var page: ChatFilePreview.WebResource?
    @State private var policy: WKContentRuleList?
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var painted = false
    @State private var failed = false
    @State private var id = UUID()
    var body: some View {
        let baseHostPath = task.sourcePath ?? task.name
        ZStack {
            if failed { Text(L10n.tr("此文件无法预览")).font(.orbisLabel()) }
            else if let page, let policy {
                PreviewWebSurface(page: id, entry: page, resources: { path, done in
                    let trimmed = path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    if trimmed == page.path {
                        done(page)
                        return
                    }
                    guard !trimmed.isEmpty, let transfers else {
                        done(nil)
                        return
                    }
                    let resolvedHostPath = workspaceHostPath(fromVirtualWebPath: path, baseHostPath: baseHostPath)
                    let records = offlineDownloadRecords(for: task.hostKey, transfers: transfers)
                    guard let matched = findMatchingOfflineDownload(
                        resolvedPath: resolvedHostPath,
                        hostKey: task.hostKey,
                        records: records
                    ),
                    let verified = transfers.completedLocalDownload(matched.id),
                    let localPath = verified.localPath else {
                        done(nil)
                        return
                    }
                    let assetURL = URL(fileURLWithPath: localPath)
                    let sha256 = verified.sha256
                    let mime = inferredSharedWorkspaceMimeType(for: resolvedHostPath)
                    Task { @MainActor in
                        do {
                            let data = try await FileReaderWorker.shared.readVerifiedAsset(
                                url: assetURL,
                                sha256: sha256,
                                maxBytes: 16 * 1024 * 1024
                            )
                            done(ChatFilePreview.WebResource(
                                path: trimmed,
                                mimeType: mime,
                                body: data,
                                sha256: sha256 ?? ""
                            ))
                        } catch {
                            done(nil)
                        }
                    }
                }, policy: policy, interactive: true, admitted: { true }, painted: { painted = true }, captured: { _ in },
                    failed: { failed = true })
                .opacity(painted ? 1 : 0)
                .accessibilityIdentifier("downloaded-web-page")
            }
            if !painted && !failed { ProgressView().accessibilityLabel(L10n.tr("正在加载预览")) }
        }
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: painted)
        .orbisContentOwnsHorizontalDrag()
        .task(id: task.id) {
            painted = false
            failed = false
            page = nil
            id = UUID()
            do {
                let virtualPath = workspaceVirtualWebPath(for: baseHostPath)
                let verified = try await FileReaderWorker.shared.webPage(
                    file,
                    name: task.name,
                    sha256: task.sha256,
                    virtualPath: virtualPath
                )
                let compiled = try await PreviewWebSurface.compilePolicy()
                if !Task.isCancelled { page = verified; policy = compiled }
            } catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct OfficeQuickLook: UIViewControllerRepresentable {
    let file: ReaderTemporaryFile
    final class Coordinator: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
        // Keep the verified copy alive until Quick Look releases its controller.
        let file: ReaderTemporaryFile
        init(_ file: ReaderTemporaryFile) { self.file = file }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { file.url as NSURL }
        func previewController(_ controller: QLPreviewController, editingModeFor previewItem: QLPreviewItem) -> QLPreviewItemEditingMode { .disabled }
    }
    func makeCoordinator() -> Coordinator { Coordinator(file) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController(); controller.dataSource = context.coordinator; controller.delegate = context.coordinator
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}
}
