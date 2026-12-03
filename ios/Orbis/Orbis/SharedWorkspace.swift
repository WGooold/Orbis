import SwiftUI
#if canImport(UIKit)
import UIKit
import PhotosUI
#elseif canImport(AppKit)
import AppKit
typealias SharedWorkspacePlatformImage = NSImage
#endif
#if canImport(UIKit)
typealias SharedWorkspacePlatformImage = UIImage
#endif
import ImageIO
import PDFKit
import UniformTypeIdentifiers

let hostSharedWorkspaceFeature = "host.shared-workspace.v1"

func readyAdmitsSharedWorkspace(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostSharedWorkspaceFeature)
}

@MainActor
final class SharedWorkspacePresentationState: ObservableObject {
    @Published var isOpen = false
    @Published var fullScreen = false
    @Published var hasUnreadTurnBadge = false

    func openHalf() {
        fullScreen = false
        hasUnreadTurnBadge = false
        isOpen = true
    }

    func openFull() {
        fullScreen = true
        hasUnreadTurnBadge = false
        isOpen = true
    }

    func toggle() {
        if isOpen {
            isOpen = false
        } else {
            openHalf()
        }
    }
}

private struct SharedWorkspaceStateKey: EnvironmentKey {
    static let defaultValue: SharedWorkspacePresentationState? = nil
}

extension EnvironmentValues {
    var sharedWorkspacePresentation: SharedWorkspacePresentationState? {
        get { self[SharedWorkspaceStateKey.self] }
        set { self[SharedWorkspaceStateKey.self] = newValue }
    }
}

struct SharedWorkspaceRootUi: Identifiable, Equatable {
    let id: String
    let name: String
    let path: String
    let enabled: Bool
    let readOnly: Bool
    let available: Bool

    func fullHostPath(for relPath: String) -> String {
        let trimmedRel = relPath.trimmingCharacters(in: CharacterSet(charactersIn: "/\\"))
        guard !trimmedRel.isEmpty else { return path }
        let sep = path.contains("\\") && !path.contains("/") ? "\\" : "/"
        let cleanRoot = path.hasSuffix(sep) ? String(path.dropLast(sep.count)) : path
        let adaptedRel = sep == "\\" ? trimmedRel.replacingOccurrences(of: "/", with: "\\") : trimmedRel
        return cleanRoot + sep + adaptedRel
    }
}

struct SharedWorkspaceEntryUi: Identifiable, Equatable {
    var id: String { relPath }
    let name: String
    let relPath: String
    let kind: String // "directory" | "file"
    let sizeBytes: Int64
    let modifiedAtMs: Int64
    let mimeType: String?
    let previewKind: String // "image" | "text" | "pdf" | "html" | "none"
    let itemCount: Int?

    var isDirectory: Bool { kind == "directory" }

    func isRecentlyGenerated(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        !isDirectory && modifiedAtMs > 0 && nowMs >= modifiedAtMs && (nowMs - modifiedAtMs) <= 5 * 60 * 1000
    }
}

struct SharedWorkspaceDirectorySnapshot: Equatable {
    let entries: [SharedWorkspaceEntryUi]
    let truncated: Bool
    let totalEntries: Int?
}

struct SharedWorkspaceFileContentUi: Equatable {
    let rootId: String
    let relPath: String
    let name: String
    let mimeType: String?
    let previewKind: String
    let sizeBytes: Int64
    let modifiedAtMs: Int64
    let encoding: String // "utf8" | "base64" | "none"
    let content: String
    let sha256: String?
    var truncated: Bool = false
    var tooLarge: Bool = false

    var decodedData: Data? {
        switch encoding {
        case "base64":
            return Data(base64Encoded: content)
        case "utf8":
            return content.data(using: .utf8)
        default:
            return nil
        }
    }

    var isMarkdown: Bool {
        let lower = name.lowercased()
        return lower.hasSuffix(".md") || lower.hasSuffix(".markdown")
    }
}

func sharedWorkspaceThumbnailKey(rootId: String, relPath: String, modifiedAtMs: Int64) -> String {
    "\(rootId):\(relPath):\(modifiedAtMs)"
}

func sharedWorkspaceDirCacheKey(rootId: String, relPath: String) -> String {
    "\(rootId)\u{0000}\(relPath)"
}

func downsampleSharedWorkspaceThumbnail(data: Data, maxPixelSize: Int) -> SharedWorkspacePlatformImage? {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
        return SharedWorkspacePlatformImage(data: data)
    }
    let thumbOptions: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceShouldCacheImmediately: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary) else {
        return SharedWorkspacePlatformImage(data: data)
    }
    #if canImport(UIKit)
    return UIImage(cgImage: cgImage)
    #else
    return NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height))
    #endif
}

func isTextLikeSharedFileName(_ path: String) -> Bool {
    let lower = (path as NSString).lastPathComponent.lowercased()
    if lower == "dockerfile" || lower == "makefile" || lower == ".gitignore" || lower == ".env" { return true }
    let ext = (lower as NSString).pathExtension
    let textExts: Set<String> = [
        "txt", "md", "markdown", "json", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf",
        "ts", "tsx", "js", "jsx", "mjs", "cjs", "swift", "kt", "kts", "java", "cpp", "cc", "c", "h", "hpp",
        "py", "rb", "go", "rs", "sh", "bash", "zsh", "css", "scss", "less", "xml", "sql", "csv", "log",
        "qml", "gradle", "properties", "html", "htm"
    ]
    return textExts.contains(ext)
}

private func swInt64(_ any: Any?, default def: Int64 = 0) -> Int64 {
    if let v = any as? Int64 { return v }
    if let v = any as? Int { return Int64(v) }
    if let v = any as? NSNumber { return v.int64Value }
    if let v = any as? Double, v.isFinite { return Int64(v) }
    return def
}

func swOptionalInt(_ any: Any?) -> Int? {
    if let v = any as? Int { return v }
    if let v = any as? NSNumber { return v.intValue }
    return nil
}

func buildSharedWorkspaceRootsReadMessage(protocolVersion: Int, requestId: String) -> [String: Any] {
    [
        "type": "host.shared_workspace.roots.read",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
    ]
}

func buildSharedWorkspaceListMessage(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    query: String = ""
) -> [String: Any] {
    var payload: [String: Any] = [
        "type": "host.shared_workspace.list",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
    ]
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
        payload["query"] = String(trimmed.prefix(256))
    }
    return payload
}

func buildSharedWorkspaceReadFileMessage(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    maxBytes: Int? = nil,
    thumbnailMaxPx: Int? = nil
) -> [String: Any] {
    var payload: [String: Any] = [
        "type": "host.shared_workspace.read_file",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
    ]
    if let maxBytes {
        payload["maxBytes"] = maxBytes
    }
    if let thumbnailMaxPx {
        payload["thumbnailMaxPx"] = thumbnailMaxPx
    }
    return payload
}

func buildSharedWorkspaceWriteFileMessage(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    encoding: String,
    content: String,
    overwrite: Bool = true
) -> [String: Any] {
    [
        "type": "host.shared_workspace.write_file",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
        "encoding": encoding,
        "content": content,
        "overwrite": overwrite,
    ]
}

func buildSharedWorkspaceRenameMessage(
    protocolVersion: Int,
    requestId: String,
    rootId: String,
    relPath: String,
    newName: String
) -> [String: Any] {
    [
        "type": "host.shared_workspace.rename",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
        "newName": newName,
    ]
}

func parseSharedWorkspaceRoots(_ raw: [String: Any]) -> [SharedWorkspaceRootUi] {
    (raw["roots"] as? [[String: Any]] ?? []).compactMap { item in
        guard let id = item["id"] as? String,
              let name = item["name"] as? String,
              let path = item["path"] as? String else { return nil }
        return SharedWorkspaceRootUi(
            id: id,
            name: name,
            path: path,
            enabled: item["enabled"] as? Bool ?? true,
            readOnly: item["readOnly"] as? Bool ?? true,
            available: item["available"] as? Bool ?? false
        )
    }
}

func parseSharedWorkspaceEntries(_ raw: [String: Any]) -> [SharedWorkspaceEntryUi] {
    (raw["entries"] as? [[String: Any]] ?? []).compactMap { item in
        guard let name = item["name"] as? String,
              let relPath = item["relPath"] as? String else { return nil }
        return SharedWorkspaceEntryUi(
            name: name,
            relPath: relPath,
            kind: item["kind"] as? String ?? "file",
            sizeBytes: swInt64(item["sizeBytes"]),
            modifiedAtMs: swInt64(item["modifiedAtMs"]),
            mimeType: item["mimeType"] as? String,
            previewKind: item["previewKind"] as? String ?? "none",
            itemCount: swOptionalInt(item["itemCount"])
        )
    }
}

func parseSharedWorkspaceFileContent(_ raw: [String: Any]) -> SharedWorkspaceFileContentUi? {
    let ok = raw["ok"] as? Bool ?? false
    let tooLarge = raw["tooLarge"] as? Bool ?? false
    guard let rootId = raw["rootId"] as? String,
          let relPath = raw["relPath"] as? String else { return nil }
    let name = (raw["name"] as? String) ?? (relPath.split(separator: "/").last.map(String.init) ?? relPath)

    if !ok {
        guard tooLarge else { return nil }
        return SharedWorkspaceFileContentUi(
            rootId: rootId,
            relPath: relPath,
            name: name,
            mimeType: raw["mimeType"] as? String,
            previewKind: raw["previewKind"] as? String ?? "none",
            sizeBytes: swInt64(raw["sizeBytes"]),
            modifiedAtMs: swInt64(raw["modifiedAtMs"]),
            encoding: "none",
            content: "",
            sha256: nil,
            truncated: false,
            tooLarge: true
        )
    }

    guard let encoding = raw["encoding"] as? String,
          let content = raw["content"] as? String else { return nil }
    return SharedWorkspaceFileContentUi(
        rootId: rootId,
        relPath: relPath,
        name: name,
        mimeType: raw["mimeType"] as? String,
        previewKind: raw["previewKind"] as? String ?? "none",
        sizeBytes: swInt64(raw["sizeBytes"]),
        modifiedAtMs: swInt64(raw["modifiedAtMs"]),
        encoding: encoding,
        content: content,
        sha256: raw["sha256"] as? String,
        truncated: raw["truncated"] as? Bool ?? false,
        tooLarge: false
    )
}

func formatSharedFileSize(_ bytes: Int64) -> String {
    if bytes <= 0 { return "0 B" }
    let kb = 1024.0
    let mb = kb * 1024.0
    let value = Double(bytes)
    if value >= mb {
        return String(format: "%.1f MB", locale: Locale(identifier: "en_US_POSIX"), value / mb)
    }
    if value >= kb {
        return "\(max(1, Int((value / kb).rounded()))) KB"
    }
    return "\(bytes) B"
}

func formatSharedWorkspaceRelativeTime(_ modifiedAtMs: Int64, now: Date = Date()) -> String {
    guard modifiedAtMs > 0 else { return "" }
    let nowMs = Int64(now.timeIntervalSince1970 * 1000)
    let diffSec = max(0, (nowMs - modifiedAtMs) / 1000)
    if diffSec < 60 { return L10n.tr("刚刚") }
    if diffSec < 3600 { return L10n.tr("{0} 分钟前", Int(diffSec / 60)) }
    return sessionTimeTitle(modifiedAtMs, now: now)
}

#if canImport(UIKit)
private struct SharedWorkspacePDFView: UIViewRepresentable {
    let data: Data

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = .clear
        view.document = PDFDocument(data: data)
        return view
    }

    func updateUIView(_ uiView: PDFView, context: Context) {
        if uiView.document == nil {
            uiView.document = PDFDocument(data: data)
        }
    }
}

private struct SharedWorkspacePhotoUpload: Transferable {
    let fileName: String
    let data: Data

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            let name = received.file.lastPathComponent.isEmpty ? "photo-\(Int(Date().timeIntervalSince1970)).jpg" : received.file.lastPathComponent
            let data = try Data(contentsOf: received.file)
            return SharedWorkspacePhotoUpload(fileName: name, data: data)
        }
    }
}

private struct SharedWorkspaceDetentDriver: UIViewControllerRepresentable {
    let fullScreen: Bool

    final class HostVC: UIViewController {
        var lastAppliedFullScreen: Bool?
    }

    func makeUIViewController(context: Context) -> HostVC {
        let vc = HostVC()
        vc.view.backgroundColor = .clear
        vc.view.isUserInteractionEnabled = false
        return vc
    }

    func updateUIViewController(_ uiViewController: HostVC, context: Context) {
        guard uiViewController.lastAppliedFullScreen != fullScreen else { return }
        DispatchQueue.main.async {
            guard let sheet = sequence(first: uiViewController as UIViewController, next: \.parent)
                .compactMap({ $0.sheetPresentationController })
                .first else { return }
            let target: UISheetPresentationController.Detent.Identifier = fullScreen ? .large : .medium
            uiViewController.lastAppliedFullScreen = fullScreen
            if sheet.selectedDetentIdentifier != target {
                sheet.animateChanges {
                    sheet.selectedDetentIdentifier = target
                }
            }
        }
    }
}

/// Three-state Shared File Workspace (Phone half/full bottom sheet + iPad right split-pane + immersive preview & quick-chat).
struct SharedWorkspaceSheetView: View {
    @ObservedObject var connection: HostConnection
    @ObservedObject private var transfers: FileTransfers
    let agentKind: String?
    let runtimeStatus: String
    @Binding var fullScreen: Bool
    var isDockedSplit: Bool
    let onQuickAsk: (String) -> Void
    let onInsertReference: (String) -> Void
    let onClose: () -> Void

    init(
        connection: HostConnection,
        agentKind: String?,
        runtimeStatus: String,
        fullScreen: Binding<Bool>,
        isDockedSplit: Bool = false,
        onQuickAsk: @escaping (String) -> Void,
        onInsertReference: @escaping (String) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.connection = connection
        self._transfers = ObservedObject(wrappedValue: connection.transfers)
        self.agentKind = agentKind
        self.runtimeStatus = runtimeStatus
        self._fullScreen = fullScreen
        self.isDockedSplit = isDockedSplit
        self.onQuickAsk = onQuickAsk
        self.onInsertReference = onInsertReference
        self.onClose = onClose
    }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAccent) private var envAccent
    @State private var searchText = ""
    @State private var hadRemoteSearch = false
    @FocusState private var searchFocused: Bool
    @State private var isGridView = true
    @State private var quickAskExpanded = false
    @State private var quickAskText = ""
    @FocusState private var quickAskFocused: Bool
    @State private var imageZoom: CGFloat = 1.0
    @State private var gestureMagnification: CGFloat = 1.0
    @State private var markdownRendered = true
    @State private var feedbackMessage: String?
    @State private var hasUnreadReply = false
    @State private var lastObservedWorking = false
    @State private var lastObservedMessageCount = 0
    @State private var downloadedPreviewData: Data?
    @State private var loadedLocalPath: String?

    // Upload & Rename states
    @State private var uploadPhotoOpen = false
    @State private var uploadPhotoItem: PhotosPickerItem?
    @State private var uploadFileOpen = false
    @State private var renamingEntryRelPath: String?
    @State private var renameDraft = ""
    @FocusState private var renameFocused: Bool

    private var palette: OrbisPalette { OrbisPalette(scheme) }
    private var accent: Color { envAccent ?? palette.agent(agentKind) }
    private var agentDisplayTitle: String { agentTitle(agentKind) }
    private var isAgentWorking: Bool {
        ["running", "compacting", "starting", "background"].contains(runtimeStatus)
    }

    private var folderIdentity: String {
        "\(connection.sharedWorkspaceCurrentRootId ?? "")\u{0000}\(connection.sharedWorkspaceCurrentRelPath)"
    }

    private var filteredEntries: [SharedWorkspaceEntryUi] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return connection.sharedWorkspaceEntries }
        return connection.sharedWorkspaceEntries.filter { $0.name.lowercased().contains(q) }
    }

    private var activeRoot: SharedWorkspaceRootUi? {
        connection.sharedWorkspaceRoots.first(where: { $0.id == connection.sharedWorkspaceCurrentRootId })
            ?? connection.sharedWorkspaceRoots.first
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            palette.base.ignoresSafeArea()
            if !isDockedSplit {
                SharedWorkspaceDetentDriver(fullScreen: fullScreen)
                    .frame(width: 0, height: 0)
                    .allowsHitTesting(false)
            }

            if let file = connection.sharedWorkspacePreviewFile {
                previewView(file: file)
            } else {
                browserView
            }

            if let msg = feedbackMessage {
                Text(msg)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .orbisModalSurface(radius: OrbisRadius.control)
                    .padding(.horizontal, 20)
                    .padding(.bottom, connection.sharedWorkspacePreviewFile != nil ? 82 : 20)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .onAppear {
            lastObservedWorking = isAgentWorking
            lastObservedMessageCount = connection.messages.count
            connection.refreshSharedWorkspaceRoots()
        }
        .onChange(of: folderIdentity) { _, _ in
            searchText = ""
            hadRemoteSearch = false
        }
        .task(id: "\(folderIdentity)\u{0000}\(searchText)") {
            guard let root = activeRoot else { return }
            let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                do { try await Task.sleep(for: .milliseconds(240)) } catch { return }
                guard !Task.isCancelled else { return }
                hadRemoteSearch = true
                connection.listSharedWorkspace(rootId: root.id, relPath: connection.sharedWorkspaceCurrentRelPath, query: trimmed)
            } else if hadRemoteSearch {
                hadRemoteSearch = false
                connection.listSharedWorkspace(rootId: root.id, relPath: connection.sharedWorkspaceCurrentRelPath, query: "")
            }
        }
        .onChange(of: isAgentWorking) { wasWorking, nowWorking in
            if nowWorking {
                hasUnreadReply = false
            } else if wasWorking && !nowWorking {
                if !isDockedSplit { hasUnreadReply = true }
                refreshCurrentFolderSilently()
            }
            lastObservedWorking = nowWorking
        }
        .onChange(of: connection.messages.count) { oldCount, newCount in
            if newCount > oldCount, let last = connection.messages.last, last.role == "assistant" {
                if !isDockedSplit && !isAgentWorking {
                    hasUnreadReply = true
                    feedbackMessage = nil
                }
                refreshCurrentFolderSilently()
            }
            lastObservedMessageCount = newCount
        }
        .photosPicker(isPresented: $uploadPhotoOpen, selection: $uploadPhotoItem, matching: .images)
        .onChange(of: uploadPhotoItem) { _, item in
            guard let item, let root = activeRoot, !root.readOnly else { return }
            uploadPhotoItem = nil
            Task {
                if let loaded = try? await item.loadTransferable(type: SharedWorkspacePhotoUpload.self) {
                    await MainActor.run {
                        let rel = joinedRelPath(connection.sharedWorkspaceCurrentRelPath, loaded.fileName)
                        connection.writeSharedWorkspaceFile(rootId: root.id, relPath: rel, data: loaded.data, overwrite: true)
                        showTransientFeedback(L10n.tr("正在上传 {0}", loaded.fileName))
                    }
                } else {
                    await MainActor.run {
                        showTransientFeedback(L10n.tr("无法读取所选照片"))
                    }
                }
            }
        }
        .fileImporter(isPresented: $uploadFileOpen, allowedContentTypes: [.item], allowsMultipleSelection: false) { result in
            guard let root = activeRoot, !root.readOnly else { return }
            if case .success(let urls) = result, let url = urls.first {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                if let data = try? Data(contentsOf: url) {
                    let fileName = url.lastPathComponent.isEmpty ? "upload.dat" : url.lastPathComponent
                    let rel = joinedRelPath(connection.sharedWorkspaceCurrentRelPath, fileName)
                    connection.writeSharedWorkspaceFile(rootId: root.id, relPath: rel, data: data, overwrite: true)
                    showTransientFeedback(L10n.tr("正在上传 {0}", fileName))
                } else {
                    showTransientFeedback(L10n.tr("无法读取所选文件"))
                }
            }
        }
    }

    private func refreshCurrentFolderSilently() {
        guard let root = activeRoot else { return }
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        connection.listSharedWorkspace(rootId: root.id, relPath: connection.sharedWorkspaceCurrentRelPath, query: trimmed)
    }

    private func joinedRelPath(_ dirRel: String, _ name: String) -> String {
        let cleanDir = dirRel.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return cleanDir.isEmpty ? name : "\(cleanDir)/\(name)"
    }

    // MARK: - Live Chat Status Banner

    @ViewBuilder
    private var liveChatStatusBanner: some View {
        if !isDockedSplit && (isAgentWorking || hasUnreadReply) {
            Button {
                hasUnreadReply = false
                onClose()
            } label: {
                HStack(spacing: 10) {
                    OrbisStatusDot(tone: palette.success, working: isAgentWorking, hollow: false)
                    Text(isAgentWorking
                         ? L10n.tr("{0} 正在回复…", agentDisplayTitle)
                         : L10n.tr("{0} 已回复", agentDisplayTitle))
                        .font(.orbisLabel(.medium))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(L10n.tr("回对话查看"))
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(accent)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
            }
            .buttonStyle(NeuButtonStyle(radius: OrbisRadius.control))
            .padding(.horizontal, 16)
        }
    }

    @ViewBuilder
    private var truncationFooter: some View {
        if connection.sharedWorkspaceTruncated && searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let count = connection.sharedWorkspaceEntries.count
            let text: String = {
                if let total = connection.sharedWorkspaceTotalEntries, total > count {
                    return L10n.tr("目录共 {0} 项，当前展示前 {1} 项，可通过搜索查找全部文件", total, count)
                }
                return L10n.tr("当前展示前 {0} 项，可通过搜索查找全部文件", count)
            }()
            Text(text)
                .font(.orbisCaption().monospacedDigit())
                .foregroundStyle(palette.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
        }
    }

    // MARK: - Browser View

    private var browserView: some View {
        VStack(spacing: 8) {
            // Header
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Text(L10n.tr("共享工作区"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    if let root = activeRoot {
                        Text(L10n.tr(root.readOnly ? "仅查看" : "可读写"))
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(root.readOnly ? palette.secondary : accent)
                    }
                    if connection.sharedWorkspaceLoading && !connection.sharedWorkspaceEntries.isEmpty {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
                Spacer(minLength: 4)

                if let root = activeRoot, !root.readOnly {
                    Menu {
                        Button {
                            uploadPhotoOpen = true
                        } label: {
                            Label(L10n.tr("上传照片"), systemImage: "photo")
                        }
                        Button {
                            uploadFileOpen = true
                        } label: {
                            Label(L10n.tr("上传文件"), systemImage: "doc.badge.plus")
                        }
                    } label: {
                        Image(systemName: "square.and.arrow.up")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(accent)
                            .frame(width: 36, height: 36)
                            .neuSurface(radius: 18, intensity: 0.4, concentric: false)
                            .frame(width: 48, height: 48)
                    }
                    .disabled(connection.sharedWorkspaceMutating)
                    .accessibilityLabel(L10n.tr("上传到当前目录"))
                }

                if !isDockedSplit {
                    OrbisIconButton(
                        symbol: fullScreen ? "chevron.down" : "chevron.up",
                        label: fullScreen ? L10n.tr("收起为半屏") : L10n.tr("展开全屏"),
                        compact: true
                    ) {
                        withAnimation(.orbisCollapse) {
                            fullScreen.toggle()
                        }
                    }
                }

                OrbisIconButton(
                    symbol: "xmark",
                    label: L10n.tr("关闭"),
                    compact: true,
                    action: onClose
                )
            }
            .padding(.horizontal, 16)
            .padding(.top, isDockedSplit ? 10 : 4)

            liveChatStatusBanner

            // Authorized Root Switcher
            if !connection.sharedWorkspaceRoots.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(connection.sharedWorkspaceRoots) { root in
                            let selected = root.id == activeRoot?.id
                            Button {
                                connection.clearSharedWorkspaceHighlight()
                                connection.listSharedWorkspace(rootId: root.id, relPath: "")
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 13, weight: .medium))
                                    Text(root.name)
                                        .font(.orbisLabel(selected ? .semibold : .regular))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(selected ? accent : palette.secondary)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 38)
                            }
                            .buttonStyle(NeuButtonStyle(selected: selected, radius: 12))
                            .frame(minHeight: 48)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            // Breadcrumb + View Mode Toggle
            if let root = activeRoot {
                HStack(spacing: 6) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            Button {
                                connection.clearSharedWorkspaceHighlight()
                                connection.listSharedWorkspace(rootId: root.id, relPath: "")
                            } label: {
                                Text(root.name)
                                    .font(.orbisCaption(connection.sharedWorkspaceCurrentRelPath.isEmpty ? .semibold : .regular, mono: true))
                                    .foregroundStyle(connection.sharedWorkspaceCurrentRelPath.isEmpty ? palette.text : palette.secondary)
                                    .padding(.horizontal, 6)
                                    .frame(minHeight: 36)
                            }
                            .buttonStyle(.plain)

                            let segments = connection.sharedWorkspaceCurrentRelPath.split(separator: "/").map(String.init)
                            ForEach(Array(segments.enumerated()), id: \.offset) { idx, seg in
                                Text("/")
                                    .font(.orbisCaption(mono: true))
                                    .foregroundStyle(palette.faint)
                                let isLast = idx == segments.count - 1
                                let targetRel = segments.prefix(idx + 1).joined(separator: "/")
                                Button {
                                    connection.clearSharedWorkspaceHighlight()
                                    connection.listSharedWorkspace(rootId: root.id, relPath: targetRel)
                                } label: {
                                    Text(seg)
                                        .font(.orbisCaption(isLast ? .semibold : .regular, mono: true))
                                        .foregroundStyle(isLast ? palette.text : palette.secondary)
                                        .padding(.horizontal, 6)
                                        .frame(minHeight: 36)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    OrbisIconButton(
                        symbol: isGridView ? "list.bullet" : "square.grid.2x2",
                        label: isGridView ? L10n.tr("切换为列表") : L10n.tr("切换为网格"),
                        compact: true
                    ) {
                        isGridView.toggle()
                    }
                }
                .padding(.horizontal, 16)
            }

            // Search Bar (visible in full-screen, iPad docked split, or truncated directories)
            if fullScreen || isDockedSplit || connection.sharedWorkspaceTruncated || !searchText.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 14))
                        .foregroundStyle(palette.secondary)
                    TextField(
                        connection.sharedWorkspaceTruncated ? L10n.tr("搜索当前目录全部文件") : L10n.tr("搜索当前目录文件"),
                        text: $searchText
                    )
                    .font(.orbisLabel())
                    .foregroundStyle(palette.text)
                    .focused($searchFocused)
                    if !searchText.isEmpty {
                        Button {
                            searchText = ""
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .foregroundStyle(palette.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .orbisField(focused: searchFocused, radius: 14)
                .padding(.horizontal, 16)
            }

            // Inline Rename Bar (when renaming an entry in a writable root)
            if let renamingRel = renamingEntryRelPath, let root = activeRoot, !root.readOnly {
                HStack(spacing: 8) {
                    TextField(L10n.tr("输入新名称"), text: $renameDraft)
                        .font(.orbisLabel(mono: true))
                        .foregroundStyle(palette.text)
                        .focused($renameFocused)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .orbisField(focused: renameFocused, radius: 12)
                    OrbisTextButton(title: L10n.tr("保存")) {
                        let trimmed = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !trimmed.isEmpty {
                            connection.renameSharedWorkspaceEntry(rootId: root.id, relPath: renamingRel, newName: trimmed)
                        }
                        renamingEntryRelPath = nil
                    }
                    OrbisTextButton(title: L10n.tr("取消"), tint: palette.secondary) {
                        renamingEntryRelPath = nil
                    }
                }
                .padding(.horizontal, 16)
            }

            // Main File Area
            if let err = connection.sharedWorkspaceError, !err.isEmpty, connection.sharedWorkspaceEntries.isEmpty {
                VStack(spacing: 12) {
                    Text(err)
                        .font(.orbisLabel())
                        .foregroundStyle(palette.error)
                        .multilineTextAlignment(.center)
                    OrbisTextButton(title: L10n.tr("重试"), symbol: "arrow.clockwise") {
                        if let root = activeRoot {
                            let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                            connection.listSharedWorkspace(rootId: root.id, relPath: connection.sharedWorkspaceCurrentRelPath, query: trimmed)
                        } else {
                            connection.refreshSharedWorkspaceRoots()
                        }
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if connection.sharedWorkspaceLoading && connection.sharedWorkspaceEntries.isEmpty {
                VStack(spacing: 12) {
                    OrbisSkeleton(height: 88, radius: 16)
                    OrbisSkeleton(height: 88, radius: 16)
                }
                .padding(.horizontal, 16)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            } else if connection.sharedWorkspaceRoots.isEmpty {
                VStack(spacing: 10) {
                    OrbisEmptyState(symbol: "folder", title: L10n.tr("电脑尚未添加共享文件夹"))
                    Text(L10n.tr("请在电脑端 Orbis 的「工作区」页面添加要共享的文件夹"))
                        .font(.orbisLabel())
                        .foregroundStyle(palette.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                        .padding(.bottom, 24)
                }
            } else if filteredEntries.isEmpty {
                let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                if connection.sharedWorkspaceLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    OrbisEmptyState(
                        symbol: "doc.text.magnifyingglass",
                        title: trimmed.isEmpty ? L10n.tr("当前目录没有文件") : L10n.tr("没有匹配「{0}」的文件", trimmed)
                    )
                }
            } else {
                ScrollView {
                    VStack(spacing: 8) {
                        if isGridView {
                            LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                                ForEach(filteredEntries) { entry in
                                    gridCard(entry: entry)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 6)
                        } else {
                            LazyVStack(spacing: 10) {
                                ForEach(filteredEntries) { entry in
                                    listRow(entry: entry)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 6)
                        }

                        truncationFooter
                    }
                    .padding(.bottom, 20)
                }
            }
        }
    }

    private func entryIconName(_ entry: SharedWorkspaceEntryUi) -> String {
        if entry.isDirectory { return "folder.fill" }
        switch entry.previewKind {
        case "image": return "photo"
        case "pdf": return "doc.richtext"
        case "html": return "globe"
        case "text": return "chevron.left.forwardslash.chevron.right"
        default: return "doc"
        }
    }

    private func previewIconName(_ kind: String) -> String {
        switch kind {
        case "image": return "photo"
        case "pdf": return "doc.richtext"
        case "html": return "globe"
        case "text": return "chevron.left.forwardslash.chevron.right"
        default: return "doc"
        }
    }

    private func entrySubtitle(_ entry: SharedWorkspaceEntryUi) -> String {
        let relTime = formatSharedWorkspaceRelativeTime(entry.modifiedAtMs)
        if entry.isDirectory {
            let countPart = entry.itemCount.map { L10n.tr("{0} 项", $0) } ?? L10n.tr("文件夹")
            return relTime.isEmpty ? countPart : "\(countPart)  \(relTime)"
        }
        let sizePart = formatSharedFileSize(entry.sizeBytes)
        return relTime.isEmpty ? sizePart : "\(sizePart)  \(relTime)"
    }

    @ViewBuilder
    private func entryContextMenu(entry: SharedWorkspaceEntryUi) -> some View {
        if let root = activeRoot {
            if !entry.isDirectory {
                Button {
                    handleEntryTap(entry)
                } label: {
                    Label(L10n.tr("直接预览"), systemImage: "eye")
                }
            }
            Button {
                let hostPath = root.fullHostPath(for: entry.relPath)
                onInsertReference(hostPath)
                showTransientFeedback(L10n.tr("已引用 {0}", entry.name))
            } label: {
                Label(L10n.tr("引用到输入框"), systemImage: "at")
            }
            if !root.readOnly {
                Button {
                    renamingEntryRelPath = entry.relPath
                    renameDraft = entry.name
                    renameFocused = true
                } label: {
                    Label(L10n.tr("重命名"), systemImage: "pencil")
                }
            }
        }
    }

    private func gridCard(entry: SharedWorkspaceEntryUi) -> some View {
        let rootId = activeRoot?.id ?? ""
        let thumbKey = sharedWorkspaceThumbnailKey(rootId: rootId, relPath: entry.relPath, modifiedAtMs: entry.modifiedAtMs)
        let thumbnail = connection.sharedWorkspaceThumbnails[thumbKey]
        let highlighted = connection.sharedWorkspaceHighlightedRelPath == entry.relPath

        return Button {
            handleEntryTap(entry)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                ZStack(alignment: .topTrailing) {
                    ZStack {
                        if let thumbnail {
                            Image(uiImage: thumbnail)
                                .resizable()
                                .scaledToFill()
                                .frame(height: 92)
                                .frame(maxWidth: .infinity)
                                .clipped()
                        } else {
                            Image(systemName: entryIconName(entry))
                                .font(.system(size: 26))
                                .foregroundStyle(entry.isDirectory ? accent : palette.secondary)
                                .frame(height: 92)
                                .frame(maxWidth: .infinity)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .neuSurface(inset: true, radius: 10, intensity: 0.4, concentric: false)

                    if entry.isRecentlyGenerated() {
                        Text(L10n.tr("新生成"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(palette.top, in: Capsule())
                            .padding(6)
                    }
                }

                Text(entry.name)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Text(entrySubtitle(entry))
                    .font(.orbisCaption().monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(NeuButtonStyle(selected: highlighted, radius: OrbisRadius.control))
        .overlay {
            if highlighted {
                RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous)
                    .strokeBorder(accent, lineWidth: 1.5)
            }
        }
        .contextMenu { entryContextMenu(entry: entry) }
        .onAppear {
            if !rootId.isEmpty && entry.previewKind == "image" {
                connection.requestSharedWorkspaceThumbnail(rootId: rootId, entry: entry)
            }
        }
    }

    private func listRow(entry: SharedWorkspaceEntryUi) -> some View {
        let rootId = activeRoot?.id ?? ""
        let thumbKey = sharedWorkspaceThumbnailKey(rootId: rootId, relPath: entry.relPath, modifiedAtMs: entry.modifiedAtMs)
        let thumbnail = connection.sharedWorkspaceThumbnails[thumbKey]
        let highlighted = connection.sharedWorkspaceHighlightedRelPath == entry.relPath

        return HStack(spacing: 12) {
            Button {
                handleEntryTap(entry)
            } label: {
                HStack(spacing: 12) {
                    ZStack {
                        if let thumbnail {
                            Image(uiImage: thumbnail)
                                .resizable()
                                .scaledToFill()
                                .frame(width: 40, height: 40)
                                .clipped()
                        } else {
                            Image(systemName: entryIconName(entry))
                                .font(.system(size: 18))
                                .foregroundStyle(entry.isDirectory ? accent : palette.secondary)
                                .frame(width: 40, height: 40)
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .neuSurface(inset: true, radius: 10, intensity: 0.4, concentric: false)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(entry.name)
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if entry.isRecentlyGenerated() {
                                Text(L10n.tr("新生成"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(accent)
                            }
                        }
                        Text(entrySubtitle(entry))
                            .font(.orbisCaption().monospacedDigit())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    if entry.isDirectory {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(palette.secondary)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if !entry.isDirectory, let root = activeRoot {
                Button {
                    let hostPath = root.fullHostPath(for: entry.relPath)
                    onInsertReference(hostPath)
                    showTransientFeedback(L10n.tr("已引用 {0}", entry.name))
                } label: {
                    Text(L10n.tr("引用"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(accent)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 34)
                }
                .buttonStyle(NeuButtonStyle(radius: 10))
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 56)
        .neuSurface(inset: highlighted, radius: OrbisRadius.control, intensity: 0.5, concentric: false)
        .overlay {
            if highlighted {
                RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous)
                    .strokeBorder(accent, lineWidth: 1.5)
            }
        }
        .contextMenu { entryContextMenu(entry: entry) }
        .onAppear {
            if !rootId.isEmpty && entry.previewKind == "image" {
                connection.requestSharedWorkspaceThumbnail(rootId: rootId, entry: entry)
            }
        }
    }

    private func handleEntryTap(_ entry: SharedWorkspaceEntryUi) {
        guard let root = activeRoot else { return }
        connection.clearSharedWorkspaceHighlight()
        if entry.isDirectory {
            connection.listSharedWorkspace(rootId: root.id, relPath: entry.relPath)
        } else {
            if !isDockedSplit { fullScreen = true }
            imageZoom = 1.0
            gestureMagnification = 1.0
            markdownRendered = true
            downloadedPreviewData = nil
            loadedLocalPath = nil
            connection.readSharedWorkspaceFile(rootId: root.id, relPath: entry.relPath)
        }
    }

    // MARK: - Immersive Preview + Quick-Chat Dock

    private func quickPrompts(for file: SharedWorkspaceFileContentUi) -> [(label: String, prompt: String)] {
        if file.previewKind == "image" {
            return [
                (L10n.tr("检查圆角与阴影"), L10n.tr("检查这张图的圆角、留白与阴影细节是否符合设计规范")),
                (L10n.tr("生成深色版对比"), L10n.tr("基于这张图的效果生成对应的深色模式版本")),
                (L10n.tr("总结画面要点"), L10n.tr("总结这张图片展示的核心界面结构与要点")),
            ]
        }
        return [
            (L10n.tr("总结核心改动"), L10n.tr("总结这份文件的核心职责与近期改动")),
            (L10n.tr("检查边界问题"), L10n.tr("检查这份文件是否存在边界条件或并发隐患")),
            (L10n.tr("解释实现逻辑"), L10n.tr("简明解释这份文件的关键实现逻辑")),
        ]
    }

    private func previewView(file: SharedWorkspaceFileContentUi) -> some View {
        let siblingImages = connection.sharedWorkspaceEntries.filter { !$0.isDirectory && $0.previewKind == "image" }
        let currentIdx = siblingImages.firstIndex(where: { $0.relPath == file.relPath })
        let relTime = formatSharedWorkspaceRelativeTime(file.modifiedAtMs)
        let metaLine = relTime.isEmpty ? formatSharedFileSize(file.sizeBytes) : "\(formatSharedFileSize(file.sizeBytes))  \(relTime)"
        let fullHostPath = activeRoot?.fullHostPath(for: file.relPath)
        let downloadTask = fullHostPath.flatMap { path in
            transfers.currentTasks.first(where: { $0.direction == "download" && $0.sourcePath == path })
        }
        let effectiveData: Data? = (loadedLocalPath != nil && loadedLocalPath == downloadTask?.localPath ? downloadedPreviewData : nil)
            ?? file.decodedData

        return VStack(spacing: 8) {
            // Top bar
            HStack(spacing: 6) {
                OrbisIconButton(symbol: "arrow.left", label: L10n.tr("返回目录"), compact: true) {
                    feedbackMessage = nil
                    downloadedPreviewData = nil
                    loadedLocalPath = nil
                    connection.clearSharedWorkspacePreview()
                    quickAskExpanded = false
                }

                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name)
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(metaLine)
                        .font(.orbisCaption(mono: true).monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)

                if file.isMarkdown && (file.encoding == "utf8" || effectiveData != nil) {
                    OrbisIconButton(
                        symbol: markdownRendered ? "chevron.left.forwardslash.chevron.right" : "doc.richtext",
                        label: markdownRendered ? L10n.tr("查看源码") : L10n.tr("渲染预览"),
                        tint: accent,
                        compact: true
                    ) {
                        markdownRendered.toggle()
                    }
                }

                if file.previewKind == "image", let data = effectiveData, let uiImg = UIImage(data: data) {
                    OrbisIconButton(symbol: "arrow.down.to.line", label: L10n.tr("保存到相册"), tint: accent, compact: true) {
                        UIImageWriteToSavedPhotosAlbum(uiImg, nil, nil, nil)
                        showTransientFeedback(L10n.tr("已保存到相册"))
                    }
                } else if file.encoding == "utf8" {
                    if file.truncated, let hostPath = fullHostPath {
                        OrbisIconButton(symbol: "arrow.down.circle", label: L10n.tr("下载完整文件"), tint: accent, compact: true) {
                            if transfers.download(path: hostPath, displayName: file.name) {
                                showTransientFeedback(L10n.tr("已加入下载队列"))
                            }
                        }
                    }
                    OrbisCopyButton(label: L10n.tr("复制"), size: 36) {
                        file.content
                    }
                }
            }
            .padding(.horizontal, 12)
            .padding(.top, isDockedSplit ? 10 : 4)

            liveChatStatusBanner

            // Preview Stage
            Group {
                if connection.sharedWorkspacePreviewLoading {
                    VStack(spacing: 12) {
                        OrbisSkeleton(height: 220, radius: 20)
                    }
                    .padding(.horizontal, 16)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if file.tooLarge && effectiveData == nil {
                    let status = downloadTask?.status ?? ""
                    let isTransferring = ["queued", "downloading", "verifying"].contains(status)
                    let totalBytes = max(downloadTask?.size ?? 0, file.sizeBytes)
                    let receivedBytes = downloadTask?.received ?? 0

                    VStack(spacing: 14) {
                        Image(systemName: previewIconName(file.previewKind))
                            .font(.system(size: 34))
                            .foregroundStyle(accent)

                        Text(L10n.tr("文件较大（{0}），为保持对话流畅，请通过分片通道加载", formatSharedFileSize(file.sizeBytes)))
                            .font(.orbisLabel())
                            .foregroundStyle(palette.text)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 12)

                        if isTransferring {
                            VStack(spacing: 8) {
                                if totalBytes > 0 && receivedBytes > 0 {
                                    ProgressView(value: Double(min(receivedBytes, totalBytes)), total: Double(totalBytes))
                                        .tint(accent)
                                    Text(L10n.tr("正在分片加载 {0} / {1}", formatSharedFileSize(receivedBytes), formatSharedFileSize(totalBytes)))
                                        .font(.orbisCaption(mono: true).monospacedDigit())
                                        .foregroundStyle(palette.secondary)
                                } else {
                                    ProgressView()
                                    Text(L10n.tr("正在准备分片传输…"))
                                        .font(.orbisCaption())
                                        .foregroundStyle(palette.secondary)
                                }
                            }
                            .frame(maxWidth: 240)

                            if let task = downloadTask {
                                OrbisTextButton(title: L10n.tr("取消加载"), tint: palette.secondary) {
                                    transfers.cancel(task.id)
                                }
                            }
                        } else if status == "completed", let localPath = downloadTask?.localPath, file.previewKind == "none" {
                            ShareLink(item: URL(fileURLWithPath: localPath)) {
                                Text(L10n.tr("下载到手机"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(accent)
                                    .padding(.horizontal, 16)
                                    .frame(minHeight: 44)
                                    .neuSurface(radius: OrbisRadius.control, intensity: 0.45, concentric: false)
                            }
                        } else {
                            if status == "failed" {
                                Text(downloadTask?.error ?? L10n.tr("分片加载未完成，点击重试"))
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.error)
                                    .multilineTextAlignment(.center)
                            }
                            if let hostPath = fullHostPath {
                                let buttonTitle = ["image", "pdf", "text", "html"].contains(file.previewKind)
                                    ? L10n.tr("分片加载预览")
                                    : L10n.tr("下载到手机")
                                OrbisTextButton(title: buttonTitle, symbol: "arrow.down.circle", tint: accent) {
                                    if let failedTask = downloadTask, ["failed", "paused", "cancelled"].contains(failedTask.status) {
                                        transfers.restart(failedTask.id)
                                    } else if transfers.download(path: hostPath, displayName: file.name), file.previewKind == "none" {
                                        showTransientFeedback(L10n.tr("已加入下载队列"))
                                    }
                                }
                            }
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.65, concentric: false)
                    .padding(.horizontal, 16)
                } else if file.previewKind == "image", let data = effectiveData, let uiImg = downsampleSharedWorkspaceThumbnail(data: data, maxPixelSize: 2048) ?? UIImage(data: data) {
                    VStack(spacing: 10) {
                        GeometryReader { proxy in
                            let effectiveZoom = max(1.0, min(4.0, imageZoom * gestureMagnification))
                            ScrollView([.horizontal, .vertical], showsIndicators: effectiveZoom > 1.05) {
                                Image(uiImage: uiImg)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(
                                        width: max(1, proxy.size.width * effectiveZoom),
                                        height: max(1, proxy.size.height * effectiveZoom)
                                    )
                                    .gesture(
                                        MagnificationGesture()
                                            .onChanged { value in
                                                gestureMagnification = value
                                            }
                                            .onEnded { value in
                                                imageZoom = max(1.0, min(4.0, imageZoom * value))
                                                gestureMagnification = 1.0
                                            }
                                    )
                                    .onTapGesture {
                                        withAnimation(.easeInOut(duration: 0.2)) {
                                            imageZoom = imageZoom > 1.05 ? 1.0 : 1.75
                                        }
                                    }
                            }
                        }
                        .padding(12)
                        .overlay(alignment: .bottomTrailing) {
                            Button {
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    imageZoom = imageZoom > 1.05 ? 1.0 : 1.75
                                }
                            } label: {
                                Text(imageZoom > 1.05 ? "1x" : "1.75x")
                                    .font(.orbisCaption(.semibold, mono: true).monospacedDigit())
                                    .foregroundStyle(imageZoom > 1.05 ? accent : palette.secondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                            }
                            .buttonStyle(NeuButtonStyle(radius: 999))
                            .accessibilityLabel(imageZoom > 1.05 ? L10n.tr("还原 1x") : L10n.tr("放大 1.75x"))
                            .padding(14)
                        }
                        .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.65, concentric: false)

                        if let idx = currentIdx, siblingImages.count > 1 {
                            HStack(spacing: 10) {
                                OrbisTextButton(title: L10n.tr("上一张")) {
                                    let prev = siblingImages[idx - 1]
                                    imageZoom = 1.0
                                    downloadedPreviewData = nil
                                    loadedLocalPath = nil
                                    connection.readSharedWorkspaceFile(rootId: file.rootId, relPath: prev.relPath)
                                }
                                .disabled(idx <= 0)

                                Text("\(idx + 1) / \(siblingImages.count)")
                                    .font(.orbisCaption(mono: true).monospacedDigit())
                                    .foregroundStyle(palette.secondary)

                                OrbisTextButton(title: L10n.tr("下一张")) {
                                    let next = siblingImages[idx + 1]
                                    imageZoom = 1.0
                                    downloadedPreviewData = nil
                                    loadedLocalPath = nil
                                    connection.readSharedWorkspaceFile(rootId: file.rootId, relPath: next.relPath)
                                }
                                .disabled(idx >= siblingImages.count - 1)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                } else if file.previewKind == "pdf", let data = effectiveData {
                    SharedWorkspacePDFView(data: data)
                        .padding(8)
                        .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.65, concentric: false)
                        .padding(.horizontal, 16)
                } else if file.encoding == "utf8" || (["text", "html"].contains(file.previewKind) && effectiveData != nil) {
                    let displayText = (loadedLocalPath != nil ? effectiveData.flatMap { String(data: $0, encoding: .utf8) } : nil) ?? file.content
                    VStack(spacing: 8) {
                        if file.truncated && loadedLocalPath == nil {
                            HStack {
                                Text(L10n.tr("文件较大，当前仅展示首尾片段"))
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                Spacer()
                                if let hostPath = fullHostPath {
                                    Button(L10n.tr("下载完整文件")) {
                                        if transfers.download(path: hostPath, displayName: file.name) {
                                            showTransientFeedback(L10n.tr("已加入下载队列"))
                                        }
                                    }
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(accent)
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 20)
                        }

                        ScrollView {
                            if file.isMarkdown && markdownRendered {
                                MarkdownMessage(text: displayText, streaming: false)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(16)
                            } else {
                                Text(displayText)
                                    .font(.orbisLabel(mono: true))
                                    .foregroundStyle(palette.text)
                                    .textSelection(.enabled)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(14)
                            }
                        }
                        .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.65, concentric: false)
                        .padding(.horizontal, 16)
                    }
                } else {
                    OrbisEmptyState(symbol: "doc", title: L10n.tr("暂不支持直接预览此文件类型"))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .task(id: "\(file.rootId):\(file.relPath):\(downloadTask?.status ?? ""):\(downloadTask?.localPath ?? "")") {
                guard file.tooLarge,
                      ["image", "pdf", "text", "html"].contains(file.previewKind),
                      downloadTask?.status == "completed",
                      let localPath = downloadTask?.localPath,
                      loadedLocalPath != localPath else { return }
                let loaded: Data? = await Task.detached(priority: .userInitiated) {
                    let url = URL(fileURLWithPath: localPath)
                    guard let attrs = try? FileManager.default.attributesOfItem(atPath: localPath),
                          let fileSize = (attrs[.size] as? NSNumber)?.int64Value,
                          fileSize <= 32 * 1024 * 1024 else { return nil }
                    return try? Data(contentsOf: url)
                }.value
                if let loaded {
                    downloadedPreviewData = loaded
                    loadedLocalPath = localPath
                }
            }

            // Bottom Lightweight Quick-Chat Dock ("围绕此文件提问")
            VStack(spacing: 10) {
                if quickAskExpanded {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("@\(file.relPath)")
                                .font(.orbisCaption(.semibold, mono: true))
                                .foregroundStyle(accent)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Button(L10n.tr("收起")) {
                                withAnimation(.orbisFade) {
                                    quickAskFocused = false
                                    quickAskExpanded = false
                                }
                            }
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(palette.secondary)
                        }

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(Array(quickPrompts(for: file).enumerated()), id: \.offset) { _, item in
                                    Button {
                                        quickAskText = item.prompt
                                        quickAskFocused = true
                                    } label: {
                                        Text(item.label)
                                            .font(.orbisCaption(.medium))
                                            .foregroundStyle(palette.secondary)
                                            .padding(.horizontal, 10)
                                            .frame(minHeight: 30)
                                            .background(palette.lift, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        HStack(alignment: .bottom, spacing: 8) {
                            TextField(L10n.tr("直接发给 {0}，无需切回聊天", agentDisplayTitle), text: $quickAskText, axis: .vertical)
                                .lineLimit(1...4)
                                .font(.orbisLabel())
                                .foregroundStyle(palette.text)
                                .focused($quickAskFocused)
                                .onSubmit { submitQuickAsk(file: file) }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .frame(minHeight: 46)
                                .orbisField(focused: quickAskFocused, radius: 14)

                            OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送"), tint: accent, compact: true) {
                                submitQuickAsk(file: file)
                            }
                            .disabled(quickAskText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    .padding(14)
                    .neuSurface(radius: OrbisRadius.card, intensity: 0.65, concentric: false)
                } else {
                    HStack(spacing: 8) {
                        Button {
                            withAnimation(.orbisFade) {
                                quickAskExpanded = true
                                quickAskFocused = true
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Text("@")
                                    .font(.orbisLabel(.semibold, mono: true))
                                    .foregroundStyle(accent)
                                Text(L10n.tr("围绕此文件提问"))
                                    .font(.orbisLabel())
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                Spacer(minLength: 0)
                            }
                            .padding(.horizontal, 14)
                            .frame(minHeight: 48)
                        }
                        .buttonStyle(NeuButtonStyle(selected: true, radius: OrbisRadius.control))

                        if let root = activeRoot {
                            OrbisTextButton(title: L10n.tr("引用")) {
                                onInsertReference(root.fullHostPath(for: file.relPath))
                                showTransientFeedback(L10n.tr("已引用 {0}", file.name))
                            }
                        }

                        if !isDockedSplit {
                            OrbisTextButton(title: L10n.tr("回对话"), tint: accent, action: onClose)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    private func submitQuickAsk(file: SharedWorkspaceFileContentUi) {
        let trimmed = quickAskText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let fullHostPath = activeRoot?.fullHostPath(for: file.relPath) ?? file.relPath
        let mention = ComputerPathMention.referenceText(fullHostPath)
        onQuickAsk("\(mention) \(trimmed)")
        quickAskText = ""
        quickAskFocused = false
        quickAskExpanded = false
        showTransientFeedback(L10n.tr("已发给 {0}，可继续浏览文件", agentDisplayTitle))
    }

    private func showTransientFeedback(_ text: String) {
        withAnimation(.orbisFade) { feedbackMessage = text }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.4) {
            withAnimation(.orbisFade) {
                if feedbackMessage == text { feedbackMessage = nil }
            }
        }
    }
}

#endif
