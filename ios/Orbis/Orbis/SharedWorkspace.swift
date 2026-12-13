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

let hostSharedWorkspaceFeature = "host.workspace.v1"
let sharedWorkspaceDrivesPath = ":drives:"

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
    var id: String { "\(kind):\(path)" }
    let kind: String // "home" | "desktop" | "downloads" | "documents" | "root" | "drive"
    let name: String
    let path: String
}

struct SharedWorkspaceEntryUi: Identifiable, Equatable {
    var id: String { path }
    let name: String
    let path: String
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
    let path: String
    let parentPath: String?
    let entries: [SharedWorkspaceEntryUi]
    let truncated: Bool
    let totalEntries: Int?
}

struct SharedWorkspaceFileContentUi: Equatable {
    let path: String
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

enum SharedWorkspaceFavoritesStore {
    private static func storageKey(hostId: String) -> String {
        "orbis.workspace.favorites.\(hostId.isEmpty ? "default" : hostId)"
    }

    static func load(hostId: String) -> [String] {
        (UserDefaults.standard.stringArray(forKey: storageKey(hostId: hostId)) ?? [])
            .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    @discardableResult
    static func toggle(hostId: String, path: String) -> [String] {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != sharedWorkspaceDrivesPath else { return load(hostId: hostId) }
        var current = load(hostId: hostId)
        if let idx = current.firstIndex(of: trimmed) {
            current.remove(at: idx)
        } else {
            current.insert(trimmed, at: 0)
            if current.count > 16 {
                current = Array(current.prefix(16))
            }
        }
        UserDefaults.standard.set(current, forKey: storageKey(hostId: hostId))
        return current
    }

    private static var didResetPreview = false

    static func resetOnceForPreviewIfNeeded(hostId: String) {
        guard ProcessInfo.processInfo.arguments.contains("--preview-shared-workspace"), !didResetPreview else { return }
        didResetPreview = true
        UserDefaults.standard.removeObject(forKey: storageKey(hostId: hostId))
    }
}

func sharedWorkspaceThumbnailKey(path: String, modifiedAtMs: Int64) -> String {
    "\(path):\(modifiedAtMs)"
}

func sharedWorkspaceDirCacheKey(path: String) -> String {
    path
}

func sharedWorkspacePathSegments(_ path: String) -> [(label: String, targetPath: String)] {
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return [] }
    if trimmed == sharedWorkspaceDrivesPath {
        return [(L10n.tr("全部磁盘"), sharedWorkspaceDrivesPath)]
    }
    // Windows drive path (e.g. C:\Users\demo)
    if trimmed.count >= 2, trimmed[trimmed.index(trimmed.startIndex, offsetBy: 1)] == ":" {
        let normalized = trimmed.replacingOccurrences(of: "/", with: "\\")
        let parts = normalized.split(separator: "\\").map(String.init)
        guard let drive = parts.first else { return [(trimmed, trimmed)] }
        let driveRoot = drive + "\\"
        var result: [(String, String)] = [(driveRoot, driveRoot)]
        var acc = drive
        for seg in parts.dropFirst() {
            acc += "\\" + seg
            result.append((seg, acc))
        }
        return result
    }
    // POSIX path (e.g. /Volumes/WD1TB/Orbis)
    let parts = trimmed.split(separator: "/").map(String.init)
    var result: [(String, String)] = [("/", "/")]
    var acc = ""
    for seg in parts {
        acc += "/" + seg
        result.append((seg, acc))
    }
    return result
}

func sharedWorkspaceFolderDisplayName(_ path: String) -> String {
    let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty || trimmed == "/" { return "/" }
    if trimmed == sharedWorkspaceDrivesPath { return L10n.tr("全部磁盘") }
    let normalized = trimmed.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    if normalized.isEmpty { return trimmed }
    return normalized.split(separator: "/").last.map(String.init) ?? trimmed
}

func sharedWorkspaceParentDirectory(of hostPath: String) -> String {
    let trimmed = hostPath.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return "" }
    if trimmed.contains("\\") && !trimmed.contains("/") {
        let cleaned = trimmed.hasSuffix("\\") && trimmed.count > 3 ? String(trimmed.dropLast()) : trimmed
        if let idx = cleaned.lastIndex(of: "\\") {
            let prefix = String(cleaned[..<idx])
            if prefix.count == 2 && prefix.hasSuffix(":") { return prefix + "\\" }
            return prefix.isEmpty ? cleaned : prefix
        }
        return cleaned
    }
    let cleaned = trimmed.count > 1 && trimmed.hasSuffix("/") ? String(trimmed.dropLast()) : trimmed
    let parent = (cleaned as NSString).deletingLastPathComponent
    return parent.isEmpty ? "/" : parent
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
    path: String,
    query: String = "",
    offset: Int = 0
) -> [String: Any] {
    var payload: [String: Any] = [
        "type": "host.shared_workspace.list",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "path": path,
    ]
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
        payload["query"] = String(trimmed.prefix(256))
    }
    if offset > 0 {
        payload["offset"] = offset
    }
    return payload
}

func buildSharedWorkspaceReadFileMessage(
    protocolVersion: Int,
    requestId: String,
    path: String,
    maxBytes: Int? = nil,
    thumbnailMaxPx: Int? = nil
) -> [String: Any] {
    var payload: [String: Any] = [
        "type": "host.shared_workspace.read_file",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "path": path,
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
    directoryPath: String,
    fileName: String,
    encoding: String,
    content: String,
    overwrite: Bool = true
) -> [String: Any] {
    [
        "type": "host.shared_workspace.write_file",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "directoryPath": directoryPath,
        "fileName": fileName,
        "encoding": encoding,
        "content": content,
        "overwrite": overwrite,
    ]
}

func buildSharedWorkspaceRenameMessage(
    protocolVersion: Int,
    requestId: String,
    path: String,
    newName: String
) -> [String: Any] {
    [
        "type": "host.shared_workspace.rename",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "path": path,
        "newName": newName,
    ]
}

func parseSharedWorkspaceRoots(_ raw: [String: Any]) -> [SharedWorkspaceRootUi] {
    (raw["roots"] as? [[String: Any]] ?? []).compactMap { item in
        guard let kind = item["kind"] as? String,
              let name = item["name"] as? String,
              let path = item["path"] as? String else { return nil }
        return SharedWorkspaceRootUi(kind: kind, name: name, path: path)
    }
}

func parseSharedWorkspaceEntries(_ raw: [String: Any]) -> [SharedWorkspaceEntryUi] {
    (raw["entries"] as? [[String: Any]] ?? []).compactMap { item in
        guard let name = item["name"] as? String,
              let path = item["path"] as? String else { return nil }
        return SharedWorkspaceEntryUi(
            name: name,
            path: path,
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
    guard let path = raw["path"] as? String, !path.isEmpty else { return nil }
    let name = (raw["name"] as? String) ?? sharedWorkspaceFolderDisplayName(path)

    if !ok {
        guard tooLarge else { return nil }
        return SharedWorkspaceFileContentUi(
            path: path,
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
        path: path,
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

enum SharedWorkspaceDownloadTriggerResult: Equatable {
    case queued
    case alreadyInProgress
    case unavailable(String)
}

@MainActor
func triggerSharedWorkspaceEntryDownload(
    entry: SharedWorkspaceEntryUi,
    transfers: FileTransfers
) -> SharedWorkspaceDownloadTriggerResult {
    let path = entry.path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !entry.isDirectory, !path.isEmpty else {
        return .unavailable(L10n.tr("连接电脑后可下载文件。"))
    }
    if let existing = transfers.currentTasks.first(where: { $0.direction == "download" && $0.sourcePath == path }) {
        if ["queued", "downloading", "verifying"].contains(existing.status) {
            return .alreadyInProgress
        }
        if ["failed", "paused", "cancelled"].contains(existing.status) {
            guard transfers.isConnected else {
                return .unavailable(L10n.tr("连接电脑后可下载文件。"))
            }
            transfers.restart(existing.id)
            return .queued
        }
    }
    if transfers.download(path: path, displayName: entry.name) {
        return .queued
    }
    return .unavailable(transfers.error ?? L10n.tr("连接电脑后可下载文件。"))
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

private struct WorkspaceQuickPill: Identifiable, Equatable {
    let id: String
    let title: String
    let symbol: String
    let path: String
    var isFavorite: Bool = false
}

/// Zero-config full-disk File Workspace (Phone half/full bottom sheet + iPad right split-pane + immersive preview & quick-chat).
struct SharedWorkspaceSheetView: View {
    @ObservedObject var connection: HostConnection
    @ObservedObject private var transfers: FileTransfers
    let agentKind: String?
    let agentTitleOverride: String?
    let runtimeStatus: String
    let sessionCwd: String
    let sessionCwds: [String]
    let botRuntimeId: String?
    @Binding var fullScreen: Bool
    var isDockedSplit: Bool
    let onQuickAsk: ((String) -> Void)?
    let onInsertReference: (String) -> Void
    let onClose: () -> Void

    init(
        connection: HostConnection,
        agentKind: String?,
        agentTitleOverride: String? = nil,
        runtimeStatus: String,
        sessionCwd: String = "",
        sessionCwds: [String] = [],
        botRuntimeId: String? = nil,
        fullScreen: Binding<Bool>,
        isDockedSplit: Bool = false,
        onQuickAsk: ((String) -> Void)?,
        onInsertReference: @escaping (String) -> Void,
        onClose: @escaping () -> Void
    ) {
        self.connection = connection
        self._transfers = ObservedObject(wrappedValue: connection.transfers)
        self.agentKind = agentKind
        self.agentTitleOverride = agentTitleOverride
        self.runtimeStatus = runtimeStatus
        self.sessionCwd = sessionCwd
        self.sessionCwds = sessionCwds
        self.botRuntimeId = botRuntimeId
        self._fullScreen = fullScreen
        self.isDockedSplit = isDockedSplit
        self.onQuickAsk = onQuickAsk
        self.onInsertReference = onInsertReference
        self.onClose = onClose
    }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAccent) private var envAccent
    @Environment(\.orbisSheetSelectedDetent) private var sheetSelectedDetent
    @State private var searchText = ""
    @State private var favoriteScrollTrigger = 0
    @State private var recentlyFavoritedPath: String? = nil
    @State private var starPopScale: CGFloat = 1.0
    @State private var starPopRotation: Double = 0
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

    // Path Jump, Favorites, Upload & Rename states
    @State private var folderToAdd: BotFolderSave?
    @State private var submittedFolderId: String?
    @State private var favoritePaths: [String] = []
    @State private var pathJumpEditing = false
    @State private var pathJumpDraft = ""
    @FocusState private var pathJumpFocused: Bool
    @State private var uploadPhotoOpen = false
    @State private var uploadPhotoItem: PhotosPickerItem?
    @State private var uploadFileOpen = false
    @State private var renamingEntryPath: String?
    @State private var renameDraft = ""
    @FocusState private var renameFocused: Bool

    private var palette: OrbisPalette { OrbisPalette(scheme) }
    private var accent: Color { envAccent ?? (agentKind == nil ? palette.accent : palette.agent(agentKind)) }
    private var agentDisplayTitle: String { agentTitleOverride ?? agentTitle(agentKind) }
    private var hostIdentityKey: String { connection.selectedHost?.hostId ?? "default" }
    private var currentPath: String { connection.sharedWorkspaceCurrentPath }
    private var canWriteCurrentDirectory: Bool {
        !currentPath.isEmpty && currentPath != sharedWorkspaceDrivesPath
    }
    private var isCurrentPathFavorited: Bool {
        favoritePaths.contains(currentPath)
    }
    private var isAgentWorking: Bool {
        ["running", "compacting", "starting", "background"].contains(runtimeStatus)
    }

    private var isRemoteSearchPending: Bool {
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed == connection.sharedWorkspaceSearchQuery { return false }
        return connection.sharedWorkspaceTruncated || hadRemoteSearch || !connection.sharedWorkspaceSearchQuery.isEmpty
    }

    private var filteredEntries: [SharedWorkspaceEntryUi] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return connection.sharedWorkspaceEntries }
        return connection.sharedWorkspaceEntries.filter { $0.name.lowercased().contains(q) }
    }

    private var quickPills: [WorkspaceQuickPill] {
        var list: [WorkspaceQuickPill] = []
        var seen = Set<String>()
        // This sheet observes the connection directly, including while its presenting chat is idle.
        let visibleDirs = botRuntimeId == nil ? sessionCwds : (connection.botSnapshot?.projectDirs ?? [])
        let cleanedCwds = visibleDirs
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        if !cleanedCwds.isEmpty {
            for (idx, dir) in cleanedCwds.enumerated() where !seen.contains(dir) {
                seen.insert(dir)
                list.append(WorkspaceQuickPill(
                    id: "bot-dir-\(idx)",
                    title: sharedWorkspaceFolderDisplayName(dir),
                    symbol: "folder.fill",
                    path: dir
                ))
            }
        } else {
            let trimmedCwd = sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedCwd.isEmpty {
                seen.insert(trimmedCwd)
                list.append(WorkspaceQuickPill(id: "session-cwd", title: L10n.tr("当前会话"), symbol: "terminal", path: trimmedCwd))
            }
        }
        for fav in favoritePaths where !seen.contains(fav) {
            seen.insert(fav)
            list.append(WorkspaceQuickPill(id: "fav:\(fav)", title: sharedWorkspaceFolderDisplayName(fav), symbol: "star.fill", path: fav, isFavorite: true))
        }
        for root in connection.sharedWorkspaceRoots {
            guard !seen.contains(root.path) else { continue }
            seen.insert(root.path)
            let symbol: String
            switch root.kind {
            case "home": symbol = "house"
            case "desktop": symbol = "desktopcomputer"
            case "downloads": symbol = "arrow.down.circle"
            case "documents": symbol = "doc.text"
            default: symbol = "internaldrive"
            }
            list.append(WorkspaceQuickPill(id: root.id, title: L10n.tr(root.name), symbol: symbol, path: root.path))
        }
        return list
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            palette.base.ignoresSafeArea()
            if !isDockedSplit {
                SharedWorkspaceDetentDriver(fullScreen: fullScreen)
                    .frame(width: 0, height: 0)
                    .allowsHitTesting(false)
                    .onChange(of: sheetSelectedDetent) { _, detent in
                        let isLarge = (detent == .large)
                        if fullScreen != isLarge {
                            fullScreen = isLarge
                        }
                    }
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
                    .transition(.move(edge: .bottom).combined(with: .opacity).combined(with: .scale(scale: 0.94)))
            }
        }
        .onAppear {
            lastObservedWorking = isAgentWorking
            lastObservedMessageCount = connection.messages.count
            SharedWorkspaceFavoritesStore.resetOnceForPreviewIfNeeded(hostId: hostIdentityKey)
            favoritePaths = SharedWorkspaceFavoritesStore.load(hostId: hostIdentityKey)
            if connection.sharedWorkspaceRoots.isEmpty {
                connection.refreshSharedWorkspaceRoots()
            }
            if connection.sharedWorkspaceCurrentPath.isEmpty {
                let target = sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines)
                connection.listSharedWorkspace(path: target)
            }
        }
        .alert(item: $folderToAdd) { save in
            Alert(title: Text(L10n.tr("添加到此 Bot 的负责目录")), message: Text(verbatim: save.confirmation),
                  primaryButton: .default(Text(L10n.tr("确认添加"))) {
                      guard botRuntimeId == save.target.runtimeId, connection.addBotFolder(save) else {
                          showTransientFeedback(L10n.tr("Bot 或目录已变化，请重新确认"))
                          return
                      }
                      submittedFolderId = save.id
                      showTransientFeedback(connection.botFolderSave?.feedback ?? L10n.tr("正在保存负责目录…"))
                  }, secondaryButton: .cancel(Text(L10n.tr("取消"))))
        }
        .onChange(of: connection.botFolderSave) { _, receipt in
            guard let receipt, receipt.id == submittedFolderId, let feedback = receipt.feedback,
                  receipt.target.runtimeId == botRuntimeId, receipt.target.botId == connection.selectedBotId else { return }
            submittedFolderId = nil
            showTransientFeedback(feedback)
        }
        // A first assignment changes projectDirs.first, not the user's browsing location.
        .onChange(of: botRuntimeId ?? sessionCwd) { _, _ in
            folderToAdd = nil
            submittedFolderId = nil
            let next = sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !next.isEmpty else { return }
            connection.clearSharedWorkspacePreview()
            connection.clearSharedWorkspaceHighlight()
            connection.listSharedWorkspace(path: next)
        }
        .onChange(of: currentPath) { _, _ in
            folderToAdd = nil
            searchText = ""
            hadRemoteSearch = false
            renamingEntryPath = nil
        }
        .task(id: "\(currentPath)\u{0000}\(searchText)") {
            guard !currentPath.isEmpty else { return }
            let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                do { try await Task.sleep(for: .milliseconds(240)) } catch { return }
                guard !Task.isCancelled else { return }
                hadRemoteSearch = true
                connection.listSharedWorkspace(path: currentPath, query: trimmed)
            } else if hadRemoteSearch {
                hadRemoteSearch = false
                connection.listSharedWorkspace(path: currentPath, query: "")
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
            guard let item, canWriteCurrentDirectory else { return }
            let targetDir = currentPath
            uploadPhotoItem = nil
            Task {
                if let loaded = try? await item.loadTransferable(type: SharedWorkspacePhotoUpload.self) {
                    await MainActor.run {
                        connection.writeSharedWorkspaceFile(directoryPath: targetDir, fileName: loaded.fileName, data: loaded.data, overwrite: true)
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
            guard canWriteCurrentDirectory else { return }
            let targetDir = currentPath
            if case .success(let urls) = result, let url = urls.first {
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                if let data = try? Data(contentsOf: url) {
                    let fileName = url.lastPathComponent.isEmpty ? "upload.dat" : url.lastPathComponent
                    connection.writeSharedWorkspaceFile(directoryPath: targetDir, fileName: fileName, data: data, overwrite: true)
                    showTransientFeedback(L10n.tr("正在上传 {0}", fileName))
                } else {
                    showTransientFeedback(L10n.tr("无法读取所选文件"))
                }
            }
        }
    }

    private func refreshCurrentFolderSilently() {
        let target = currentPath.isEmpty ? sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines) : currentPath
        let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        connection.listSharedWorkspace(path: target, query: trimmed)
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
        if connection.sharedWorkspaceTruncated && !isRemoteSearchPending {
            let count = connection.sharedWorkspaceEntries.count
            let text: String = {
                if let total = connection.sharedWorkspaceTotalEntries, total > count {
                    return L10n.tr("已显示 {0} / {1} 项", count, total)
                }
                return L10n.tr("已显示 {0} 项", count)
            }()
            VStack(spacing: 8) {
                Text(text)
                    .font(.orbisCaption().monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .multilineTextAlignment(.center)
                OrbisTextButton(
                    title: connection.sharedWorkspaceLoadingMore ? L10n.tr("加载中…") : L10n.tr("加载更多文件"),
                    symbol: "arrow.down.circle"
                ) {
                    connection.loadMoreSharedWorkspace()
                }
                .frame(minHeight: 48)
                .disabled(connection.sharedWorkspaceLoadingMore || connection.sharedWorkspaceLoading)
                .accessibilityIdentifier("sw-load-more")
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    // MARK: - Browser View

    private var browserView: some View {
        VStack(spacing: 8) {
            // Header
            HStack(spacing: 6) {
                HStack(spacing: 8) {
                    Text(L10n.tr("工作区"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    if connection.sharedWorkspaceLoading && !connection.sharedWorkspaceEntries.isEmpty {
                        ProgressView()
                            .controlSize(.mini)
                    }
                }
                Spacer(minLength: 4)

                if canWriteCurrentDirectory {
                    OrbisIconButton(
                        symbol: isCurrentPathFavorited ? "star.fill" : "star",
                        label: isCurrentPathFavorited ? L10n.tr("取消常用目录") : L10n.tr("收藏当前目录"),
                        tint: isCurrentPathFavorited ? accent : nil,
                        compact: true
                    ) {
                        toggleFavorite(path: currentPath)
                    }
                    .scaleEffect(starPopScale)
                    .rotationEffect(.degrees(starPopRotation))
                }

                OrbisIconButton(
                    symbol: "character.cursor.ibeam",
                    label: L10n.tr("输入路径跳转"),
                    tint: pathJumpEditing ? accent : nil,
                    compact: true
                ) {
                    withAnimation(.spring(response: 0.32, dampingFraction: 0.84)) {
                        if pathJumpEditing {
                            pathJumpEditing = false
                        } else {
                            pathJumpDraft = currentPath == sharedWorkspaceDrivesPath ? "" : currentPath
                            pathJumpEditing = true
                            pathJumpFocused = true
                        }
                    }
                }

                if canWriteCurrentDirectory {
                    Menu {
                        botFolderAction(path: currentPath)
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
                        Image(systemName: botRuntimeId == nil ? "square.and.arrow.up" : "ellipsis")
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(accent)
                            .frame(width: 36, height: 36)
                            .neuSurface(radius: 18, intensity: 0.4, concentric: false)
                            .frame(width: 48, height: 48)
                    }
                    .disabled(connection.sharedWorkspaceMutating)
                    .accessibilityLabel(botRuntimeId == nil ? L10n.tr("上传到当前目录") : L10n.tr("目录操作"))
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

            // Direct Path Jump Bar
            if pathJumpEditing {
                HStack(spacing: 8) {
                    TextField(L10n.tr("输入电脑目录路径"), text: $pathJumpDraft)
                        .font(.orbisLabel(mono: true))
                        .foregroundStyle(palette.text)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .focused($pathJumpFocused)
                        .onSubmit { submitPathJump() }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .orbisField(focused: pathJumpFocused, radius: 12)
                    OrbisTextButton(title: L10n.tr("前往")) {
                        submitPathJump()
                    }
                    OrbisTextButton(title: L10n.tr("取消"), tint: palette.secondary) {
                        pathJumpEditing = false
                    }
                }
                .padding(.horizontal, 16)
            }

            // Quick-Access Shortcuts & Pinned Favorites
            let pills = quickPills
            if !pills.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(pills) { pill in
                                let selected = !currentPath.isEmpty && currentPath == pill.path
                                let isNewlyPinned = pill.isFavorite && recentlyFavoritedPath == pill.path
                                Button {
                                    connection.clearSharedWorkspaceHighlight()
                                    connection.listSharedWorkspace(path: pill.path)
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: pill.symbol)
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundStyle(selected || pill.isFavorite ? accent : palette.secondary)
                                        Text(pill.title)
                                            .font(.orbisLabel(selected ? .semibold : .regular))
                                            .foregroundStyle(selected ? accent : palette.secondary)
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 38)
                                }
                                .buttonStyle(NeuButtonStyle(selected: selected, radius: 12))
                                .overlay {
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(accent.opacity(isNewlyPinned ? 0.65 : 0), lineWidth: 1.5)
                                        .animation(.easeOut(duration: isNewlyPinned ? 0.18 : 0.42), value: isNewlyPinned)
                                }
                                .scaleEffect(isNewlyPinned ? 1.05 : 1.0)
                                .animation(.spring(response: 0.34, dampingFraction: 0.56), value: isNewlyPinned)
                                .frame(minHeight: 48)
                                .id(pill.id)
                                .transition(.asymmetric(insertion: .scale(scale: 0.82).combined(with: .opacity), removal: .scale(scale: 0.82).combined(with: .opacity)))
                                .contextMenu {
                                    if pill.isFavorite {
                                        Button(role: .destructive) {
                                            toggleFavorite(path: pill.path, displayName: pill.title)
                                        } label: {
                                            Label(L10n.tr("取消收藏"), systemImage: "star.slash")
                                        }
                                    }
                                }
                            }
                        }
                        .animation(.spring(response: 0.38, dampingFraction: 0.76), value: pills.map(\.id))
                        .padding(.horizontal, 16)
                    }
                    .accessibilityIdentifier("sw-shortcuts")
                    .onChange(of: favoriteScrollTrigger) { _, _ in
                        let targetId = recentlyFavoritedPath.map { "fav:\($0)" } ?? pills.first?.id
                        if let targetId {
                            withAnimation(.spring(response: 0.38, dampingFraction: 0.8)) {
                                // 只滚动到能看见新收藏的位置，避免把左侧的当前会话推到屏外。
                                proxy.scrollTo(targetId)
                            }
                        }
                    }
                }
            }

            // Full-Disk Breadcrumb + Parent Up + View Mode Toggle
            if !currentPath.isEmpty {
                HStack(spacing: 6) {
                    if let parent = connection.sharedWorkspaceParentPath {
                        OrbisIconButton(
                            symbol: "arrow.up.left",
                            label: L10n.tr("上一级目录"),
                            compact: true
                        ) {
                            connection.clearSharedWorkspaceHighlight()
                            connection.listSharedWorkspace(path: parent)
                        }
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            let crumbs = sharedWorkspacePathSegments(currentPath)
                            ForEach(Array(crumbs.enumerated()), id: \.offset) { idx, crumb in
                                if idx > 0 && crumbs.first?.label != "/" || idx > 1 {
                                    Text("/")
                                        .font(.orbisCaption(mono: true))
                                        .foregroundStyle(palette.faint)
                                }
                                let isLast = idx == crumbs.count - 1
                                Button {
                                    connection.clearSharedWorkspaceHighlight()
                                    connection.listSharedWorkspace(path: crumb.targetPath)
                                } label: {
                                    Text(crumb.label)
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
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                            isGridView.toggle()
                        }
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
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("清除搜索"))
                    } else if connection.sharedWorkspaceTruncated {
                        let count = connection.sharedWorkspaceEntries.count
                        let badge = (connection.sharedWorkspaceTotalEntries ?? 0) > count
                            ? "\(count) / \(connection.sharedWorkspaceTotalEntries!)"
                            : "\(count)+"
                        Text(badge)
                            .font(.orbisCaption(mono: true).monospacedDigit())
                            .foregroundStyle(palette.secondary)
                            .accessibilityIdentifier("sw-truncated-badge")
                    }
                }
                .padding(.leading, 12)
                .padding(.trailing, searchText.isEmpty ? 12 : 0)
                .frame(minHeight: 44)
                .orbisField(focused: searchFocused, radius: 14)
                .padding(.horizontal, 16)
            }

            // Inline Rename Bar
            if let renamingTarget = renamingEntryPath {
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
                            connection.renameSharedWorkspaceEntry(path: renamingTarget, newName: trimmed)
                        }
                        renamingEntryPath = nil
                    }
                    OrbisTextButton(title: L10n.tr("取消"), tint: palette.secondary) {
                        renamingEntryPath = nil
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
                    HStack(spacing: 12) {
                        OrbisTextButton(title: L10n.tr("重试"), symbol: "arrow.clockwise") {
                            let target = currentPath.isEmpty ? sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines) : currentPath
                            let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                            connection.listSharedWorkspace(path: target, query: trimmed)
                        }
                        if !currentPath.isEmpty {
                            OrbisTextButton(title: L10n.tr("主目录"), symbol: "house", tint: palette.secondary) {
                                connection.listSharedWorkspace(path: "")
                            }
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
            } else if filteredEntries.isEmpty {
                let trimmed = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
                if connection.sharedWorkspaceLoading || isRemoteSearchPending {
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
                .accessibilityIdentifier("sw-entries-scroll")
            }
        }
    }

    private func submitPathJump() {
        let trimmed = pathJumpDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        pathJumpEditing = false
        connection.clearSharedWorkspaceHighlight()
        connection.listSharedWorkspace(path: trimmed)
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
    private func botFolderAction(path: String) -> some View {
        if let target = connection.botFolderTarget(runtimeId: botRuntimeId) {
            let reason = target.disabledReason(path)
            Button {
                folderToAdd = BotFolderSave(target: target, path: path)
            } label: {
                Label(reason ?? L10n.tr("添加到此 Bot 的负责目录"), systemImage: "folder.badge.plus")
            }
            .disabled(reason != nil)
            .accessibilityIdentifier("workspace-assign-bot-folder")
        }
    }

    @ViewBuilder
    private func entryContextMenu(entry: SharedWorkspaceEntryUi) -> some View {
        if !entry.isDirectory {
            Button {
                handleEntryTap(entry)
            } label: {
                Label(L10n.tr("直接预览"), systemImage: "eye")
            }
            Button {
                downloadEntry(entry)
            } label: {
                Label(L10n.tr("下载到手机"), systemImage: "arrow.down.to.line")
            }
            .accessibilityIdentifier("workspace-download-entry")
        } else {
            botFolderAction(path: entry.path)
            let pinned = favoritePaths.contains(entry.path)
            Button {
                toggleFavorite(path: entry.path, displayName: entry.name)
            } label: {
                Label(pinned ? L10n.tr("取消常用目录") : L10n.tr("收藏当前目录"), systemImage: pinned ? "star.slash" : "star")
            }
        }
        Button {
            onInsertReference(entry.path)
            showTransientFeedback(L10n.tr("已引用 {0}", entry.name))
        } label: {
            Label(L10n.tr("引用到输入框"), systemImage: "at")
        }
        if currentPath != sharedWorkspaceDrivesPath {
            Button {
                renamingEntryPath = entry.path
                renameDraft = entry.name
                renameFocused = true
            } label: {
                Label(L10n.tr("重命名"), systemImage: "pencil")
            }
        }
    }

    private func downloadEntry(_ entry: SharedWorkspaceEntryUi) {
        switch triggerSharedWorkspaceEntryDownload(entry: entry, transfers: transfers) {
        case .queued:
            showTransientFeedback(L10n.tr("已加入下载队列"))
        case .alreadyInProgress:
            showTransientFeedback(L10n.tr("正在下载"))
        case .unavailable(let message):
            showTransientFeedback(message)
        }
    }

    private func gridCard(entry: SharedWorkspaceEntryUi) -> some View {
        let thumbKey = sharedWorkspaceThumbnailKey(path: entry.path, modifiedAtMs: entry.modifiedAtMs)
        let thumbnail = connection.sharedWorkspaceThumbnails[thumbKey]
        let highlighted = connection.sharedWorkspaceHighlightedPath == entry.path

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
            if entry.previewKind == "image" {
                connection.requestSharedWorkspaceThumbnail(entry: entry)
            }
        }
    }

    private func listRow(entry: SharedWorkspaceEntryUi) -> some View {
        let thumbKey = sharedWorkspaceThumbnailKey(path: entry.path, modifiedAtMs: entry.modifiedAtMs)
        let thumbnail = connection.sharedWorkspaceThumbnails[thumbKey]
        let highlighted = connection.sharedWorkspaceHighlightedPath == entry.path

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

            if !entry.isDirectory {
                Button {
                    onInsertReference(entry.path)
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
            if entry.previewKind == "image" {
                connection.requestSharedWorkspaceThumbnail(entry: entry)
            }
        }
    }

    private func handleEntryTap(_ entry: SharedWorkspaceEntryUi) {
        connection.clearSharedWorkspaceHighlight()
        if entry.isDirectory {
            connection.listSharedWorkspace(path: entry.path)
        } else {
            if !isDockedSplit { fullScreen = true }
            imageZoom = 1.0
            gestureMagnification = 1.0
            markdownRendered = true
            downloadedPreviewData = nil
            loadedLocalPath = nil
            connection.readSharedWorkspaceFile(path: entry.path)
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
        let currentIdx = siblingImages.firstIndex(where: { $0.path == file.path })
        let relTime = formatSharedWorkspaceRelativeTime(file.modifiedAtMs)
        let metaLine = relTime.isEmpty ? formatSharedFileSize(file.sizeBytes) : "\(formatSharedFileSize(file.sizeBytes))  \(relTime)"
        let fullHostPath = file.path
        let downloadTask = transfers.currentTasks.first(where: { $0.direction == "download" && $0.sourcePath == fullHostPath })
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
                    if file.truncated {
                        OrbisIconButton(symbol: "arrow.down.circle", label: L10n.tr("下载完整文件"), tint: accent, compact: true) {
                            if transfers.download(path: fullHostPath, displayName: file.name) {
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
                            let buttonTitle = ["image", "pdf", "text", "html"].contains(file.previewKind)
                                ? L10n.tr("分片加载预览")
                                : L10n.tr("下载到手机")
                            OrbisTextButton(title: buttonTitle, symbol: "arrow.down.circle", tint: accent) {
                                if let failedTask = downloadTask, ["failed", "paused", "cancelled"].contains(failedTask.status) {
                                    transfers.restart(failedTask.id)
                                } else if transfers.download(path: fullHostPath, displayName: file.name), file.previewKind == "none" {
                                    showTransientFeedback(L10n.tr("已加入下载队列"))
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
                                    connection.readSharedWorkspaceFile(path: prev.path)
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
                                    connection.readSharedWorkspaceFile(path: next.path)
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
                                Button(L10n.tr("下载完整文件")) {
                                    if transfers.download(path: fullHostPath, displayName: file.name) {
                                        showTransientFeedback(L10n.tr("已加入下载队列"))
                                    }
                                }
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(accent)
                                .buttonStyle(.plain)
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
            .task(id: "\(file.path):\(downloadTask?.status ?? ""):\(downloadTask?.localPath ?? "")") {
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
                if quickAskExpanded, onQuickAsk != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("@\(file.name)")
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
                        .disabled(onQuickAsk == nil)

                        OrbisTextButton(title: L10n.tr("引用")) {
                            onInsertReference(file.path)
                            showTransientFeedback(L10n.tr("已引用 {0}", file.name))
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
        guard let onQuickAsk, !trimmed.isEmpty else { return }
        let mention = ComputerPathMention.referenceText(file.path)
        onQuickAsk("\(mention) \(trimmed)")
        quickAskText = ""
        quickAskFocused = false
        quickAskExpanded = false
        showTransientFeedback(L10n.tr("已发给 {0}，可继续浏览文件", agentDisplayTitle))
    }

    private func toggleFavorite(path: String, displayName: String? = nil) {
        let folderName = displayName ?? sharedWorkspaceFolderDisplayName(path)
        let wasFavorited = favoritePaths.contains(path)
        let generator = UIImpactFeedbackGenerator(style: wasFavorited ? .light : .medium)
        generator.impactOccurred()
        withAnimation(.spring(response: 0.38, dampingFraction: 0.76)) {
            favoritePaths = SharedWorkspaceFavoritesStore.toggle(hostId: hostIdentityKey, path: path)
        }
        if !wasFavorited {
            recentlyFavoritedPath = path
            favoriteScrollTrigger += 1
            showTransientFeedback(L10n.tr("已收藏「{0}」到快捷栏", folderName))
            if path == currentPath {
                starPopScale = 1.32
                starPopRotation = -22
                withAnimation(.spring(response: 0.36, dampingFraction: 0.52)) {
                    starPopScale = 1.0
                    starPopRotation = 0
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.15) {
                if recentlyFavoritedPath == path {
                    withAnimation(.easeOut(duration: 0.35)) {
                        recentlyFavoritedPath = nil
                    }
                }
            }
        } else {
            if recentlyFavoritedPath == path {
                recentlyFavoritedPath = nil
            }
            showTransientFeedback(L10n.tr("已取消收藏「{0}」", folderName))
            if path == currentPath {
                starPopScale = 0.84
                withAnimation(.spring(response: 0.32, dampingFraction: 0.62)) {
                    starPopScale = 1.0
                }
            }
        }
    }

    private func showTransientFeedback(_ text: String) {
        withAnimation(.spring(response: 0.34, dampingFraction: 0.78)) { feedbackMessage = text }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.4) {
            withAnimation(.easeInOut(duration: 0.2)) {
                if feedbackMessage == text { feedbackMessage = nil }
            }
        }
    }
}

#endif
