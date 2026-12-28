import SwiftUI
#if canImport(UIKit)
import UIKit
import PhotosUI
import WebKit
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

private struct OpenWorkspacePathKey: EnvironmentKey {
    static let defaultValue: ((String, Bool) -> Void)? = nil
}

/// Context injected when rendering Markdown inside SharedWorkspace preview or Offline Downloads
/// so relative links and local images resolve against the Host or verified local downloads.
struct WorkspaceMarkdownContext {
    let baseFilePath: String
    let reloadToken: UUID
    let transfers: FileTransfers?
    let isOfflineDownloads: Bool
    let fetchResource: (String, @escaping (SharedWorkspaceResourceFetchResult) -> Void) -> Void
    let onOpenLink: (String) -> Void

    init(
        baseFilePath: String,
        reloadToken: UUID,
        transfers: FileTransfers? = nil,
        isOfflineDownloads: Bool = false,
        fetchResource: @escaping (String, @escaping (SharedWorkspaceResourceFetchResult) -> Void) -> Void,
        onOpenLink: @escaping (String) -> Void
    ) {
        self.baseFilePath = baseFilePath
        self.reloadToken = reloadToken
        self.transfers = transfers
        self.isOfflineDownloads = isOfflineDownloads
        self.fetchResource = fetchResource
        self.onOpenLink = onOpenLink
    }

    @MainActor
    init(
        connection: HostConnection,
        baseFilePath: String,
        reloadToken: UUID,
        onOpenLink: @escaping (String) -> Void
    ) {
        self.baseFilePath = baseFilePath
        self.reloadToken = reloadToken
        self.transfers = connection.transfers
        self.isOfflineDownloads = false
        self.fetchResource = { path, completion in
            connection.fetchSharedWorkspaceResource(path: path, completion: completion)
        }
        self.onOpenLink = onOpenLink
    }
}

private struct WorkspaceMarkdownContextKey: EnvironmentKey {
    static let defaultValue: WorkspaceMarkdownContext? = nil
}

extension EnvironmentValues {
    var sharedWorkspacePresentation: SharedWorkspacePresentationState? {
        get { self[SharedWorkspaceStateKey.self] }
        set { self[SharedWorkspaceStateKey.self] = newValue }
    }
    var openWorkspacePath: ((String, Bool) -> Void)? {
        get { self[OpenWorkspacePathKey.self] }
        set { self[OpenWorkspacePathKey.self] = newValue }
    }
    var workspaceMarkdownContext: WorkspaceMarkdownContext? {
        get { self[WorkspaceMarkdownContextKey.self] }
        set { self[WorkspaceMarkdownContextKey.self] = newValue }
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

func sharedWorkspaceDirCacheKey(path: String, sort: String = "name") -> String {
    "\(path)\u{0000}\(sort)"
}

struct SharedWorkspaceLocateResultUi: Equatable {
    let ok: Bool
    let kind: String? // "directory" | "file"
    let resolvedPath: String?
    let directoryPath: String?
    let parentPath: String?
    let entry: SharedWorkspaceEntryUi?
    let entries: [SharedWorkspaceEntryUi]
    let totalEntries: Int?
    let truncated: Bool
    let sort: String?
    let error: String?
}

struct SharedWorkspaceDependencyUi: Identifiable, Equatable {
    var id: String { "\(reference)\u{0000}\(path)" }
    let reference: String
    let path: String
    let name: String
    let kind: String // "image"|"style"|"script"|"font"|"data"|"document"|"media"|"other"
    let mimeType: String?
    let sizeBytes: Int64
    let modifiedAtMs: Int64
    let exists: Bool
    let tooLargeForInline: Bool
}

struct SharedWorkspaceDependenciesResultUi: Equatable {
    let ok: Bool
    let path: String
    let dependencies: [SharedWorkspaceDependencyUi]
    let totalBytes: Int64
    let truncated: Bool
    let error: String?
}

enum SharedWorkspaceResourceFetchResult: Equatable {
    case loaded(data: Data, mimeType: String?)
    case tooLarge(sizeBytes: Int64)
    case failed(String?)
}

struct WorkspaceDirectoryGroup: Identifiable, Equatable {
    var id: String { directoryPath }
    let directoryPath: String
    let displayName: String
    let fileCount: Int
}

func sharedWorkspaceDependencyKindLabel(_ kind: String) -> String {
    switch kind {
    case "image": return L10n.tr("图片")
    case "style": return L10n.tr("样式")
    case "script": return L10n.tr("脚本")
    case "font": return L10n.tr("字体")
    case "data": return L10n.tr("数据")
    case "document": return L10n.tr("文档")
    case "media": return L10n.tr("媒体")
    default: return L10n.tr("其他")
    }
}

func inferredSharedWorkspaceMimeType(for path: String) -> String {
    let ext = ((path as NSString).lastPathComponent as NSString).pathExtension.lowercased()
    switch ext {
    case "html", "htm": return "text/html; charset=utf-8"
    case "css": return "text/css; charset=utf-8"
    case "js", "mjs", "cjs": return "application/javascript; charset=utf-8"
    case "json", "map": return "application/json; charset=utf-8"
    case "svg": return "image/svg+xml"
    case "png": return "image/png"
    case "jpg", "jpeg": return "image/jpeg"
    case "gif": return "image/gif"
    case "webp": return "image/webp"
    case "ico": return "image/x-icon"
    case "avif": return "image/avif"
    case "woff": return "font/woff"
    case "woff2": return "font/woff2"
    case "ttf": return "font/ttf"
    case "otf": return "font/otf"
    case "eot": return "application/vnd.ms-fontobject"
    case "xml": return "application/xml; charset=utf-8"
    case "txt", "md", "markdown", "csv": return "text/plain; charset=utf-8"
    case "pdf": return "application/pdf"
    case "mp4", "m4v": return "video/mp4"
    case "webm": return "video/webm"
    case "mp3": return "audio/mpeg"
    case "wav": return "audio/wav"
    case "ogg": return "audio/ogg"
    case "wasm": return "application/wasm"
    default: return "application/octet-stream"
    }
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
    if parent.count == 2 && parent.hasSuffix(":") {
        return parent + "/"
    }
    return parent.isEmpty ? "/" : parent
}

private func isWindowsDrivePath(_ path: String) -> Bool {
    guard path.count >= 3 else { return false }
    let chars = Array(path.prefix(3))
    return chars[0].isASCII && chars[0].isLetter && chars[1] == ":" && (chars[2] == "/" || chars[2] == "\\")
}

private func isAbsoluteHostPath(_ path: String) -> Bool {
    if path.hasPrefix("/") && !path.hasPrefix("//") { return true }
    if path.hasPrefix("\\\\") { return true }
    return isWindowsDrivePath(path)
}

func sharedWorkspaceResolveRelativePath(baseDir: String, relativePath: String) -> String {
    var rel = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
    if let hashIdx = rel.firstIndex(of: "#") { rel = String(rel[..<hashIdx]) }
    if let queryIdx = rel.firstIndex(of: "?") { rel = String(rel[..<queryIdx]) }
    rel = rel.trimmingCharacters(in: .whitespacesAndNewlines)
    if let decoded = rel.removingPercentEncoding { rel = decoded }
    let base = baseDir.trimmingCharacters(in: .whitespacesAndNewlines)

    // Already absolute Windows drive path
    if isWindowsDrivePath(rel) {
        let drive = String(rel.prefix(2))
        let rest = String(rel.dropFirst(2))
        var stack: [String] = []
        for seg in rest.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
            if seg == "." || seg.isEmpty { continue }
            if seg == ".." {
                if !stack.isEmpty { stack.removeLast() }
            } else {
                stack.append(String(seg))
            }
        }
        let sep = rel.contains("\\") || !rel.contains("/") ? "\\" : "/"
        return stack.isEmpty ? drive + sep : drive + sep + stack.joined(separator: sep)
    }

    // Already absolute Windows UNC path
    if rel.hasPrefix("\\\\") {
        let parts = rel.dropFirst(2).split(whereSeparator: { $0 == "\\" || $0 == "/" }).map(String.init)
        guard parts.count >= 2 else { return rel }
        let root = "\\\\\(parts[0])\\\(parts[1])"
        var stack: [String] = []
        for seg in parts.dropFirst(2) {
            if seg == "." || seg.isEmpty { continue }
            if seg == ".." {
                if !stack.isEmpty { stack.removeLast() }
            } else {
                stack.append(seg)
            }
        }
        return stack.isEmpty ? root : root + "\\" + stack.joined(separator: "\\")
    }

    // Already absolute POSIX path
    if rel.hasPrefix("/") {
        var stack: [String] = []
        for seg in rel.split(separator: "/") {
            if seg == "." || seg.isEmpty { continue }
            if seg == ".." {
                if !stack.isEmpty { stack.removeLast() }
            } else {
                stack.append(String(seg))
            }
        }
        return "/" + stack.joined(separator: "/")
    }

    // Resolve relative against Windows baseDir
    if isWindowsDrivePath(base) || base.hasPrefix("\\\\") || (base.contains("\\") && !base.contains("/")) {
        let sep = base.contains("\\") ? "\\" : "/"
        if base.hasPrefix("\\\\") {
            let baseParts = base.dropFirst(2).split(whereSeparator: { $0 == "\\" || $0 == "/" }).map(String.init)
            guard baseParts.count >= 2 else { return rel }
            let root = "\\\\\(baseParts[0])\\\(baseParts[1])"
            var stack = Array(baseParts.dropFirst(2))
            for seg in rel.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
                if seg == "." || seg.isEmpty { continue }
                if seg == ".." {
                    if !stack.isEmpty { stack.removeLast() }
                } else {
                    stack.append(String(seg))
                }
            }
            return stack.isEmpty ? root : root + "\\" + stack.joined(separator: "\\")
        }
        let drive = String(base.prefix(2))
        var stack = base.dropFirst(2).split(whereSeparator: { $0 == "/" || $0 == "\\" }).map(String.init)
        for seg in rel.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
            if seg == "." || seg.isEmpty { continue }
            if seg == ".." {
                if !stack.isEmpty { stack.removeLast() }
            } else {
                stack.append(String(seg))
            }
        }
        return stack.isEmpty ? drive + sep : drive + sep + stack.joined(separator: sep)
    }

    // Resolve relative against POSIX baseDir
    var stack = base.split(separator: "/").map(String.init)
    for seg in rel.split(whereSeparator: { $0 == "/" || $0 == "\\" }) {
        if seg == "." || seg.isEmpty { continue }
        if seg == ".." {
            if !stack.isEmpty { stack.removeLast() }
        } else {
            stack.append(String(seg))
        }
    }
    if base.hasPrefix("/") {
        return "/" + stack.joined(separator: "/")
    }
    return stack.joined(separator: "/")
}

// MARK: - Unified Markdown File Link Parsing & Normalization

let orbisLocalPathScheme = "orbis-local-path:"

private let rejectedLinkSchemes: Set<String> = [
    "http", "https", "mailto", "tel", "data", "blob", "javascript", "about", "sandbox",
    "ftp", "ftps", "ws", "wss", "sms", "geo", "urn", "magnet", "facetime", "itms", "itms-apps",
    "telprompt", "view-source", "chrome", "chrome-extension", "moz-extension", "safari", "edge",
    "vscode", "cursor", "slack", "discord", "skype", "callto"
]

private let trailingLineSuffixRegex = try! NSRegularExpression(pattern: #":(\d+)(?::\d+|-\d+)?$"#)
private let fragmentLineRegex = try! NSRegularExpression(pattern: #"^[Ll](\d+)(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?$"#)

private func extractLineFromFragment(_ fragment: String) -> Int? {
    let range = NSRange(fragment.startIndex..., in: fragment)
    guard let match = fragmentLineRegex.firstMatch(in: fragment, range: range),
          let numRange = Range(match.range(at: 1), in: fragment) else { return nil }
    return Int(fragment[numRange])
}

private func stripTrailingLineSuffix(_ path: String) -> (path: String, line: Int?) {
    // Protect Windows drive prefix (e.g. C:\ or C:/)
    let searchStartOffset = isWindowsDrivePath(path) ? 2 : 0
    guard path.count > searchStartOffset else { return (path, nil) }
    let startIdx = path.index(path.startIndex, offsetBy: searchStartOffset)
    let tail = String(path[startIdx...])
    let range = NSRange(tail.startIndex..., in: tail)
    guard let match = trailingLineSuffixRegex.firstMatch(in: tail, range: range),
          let fullRange = Range(match.range, in: tail),
          let numRange = Range(match.range(at: 1), in: tail) else {
        return (path, nil)
    }
    let prefix = String(path[..<startIdx]) + String(tail[..<fullRange.lowerBound])
    guard !prefix.isEmpty else { return (path, nil) }
    return (prefix, Int(tail[numRange]))
}

private func stripOptionalMarkdownLinkTitle(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("<"), trimmed.hasSuffix(">"), trimmed.count >= 2 {
        return String(trimmed.dropFirst().dropLast())
    }
    // Handle trailing `"title"` or `'title'` separated by whitespace
    guard let quote = trimmed.last, quote == "\"" || quote == "'" else { return trimmed }
    let withoutLast = trimmed.dropLast()
    var idx = withoutLast.endIndex
    while idx > withoutLast.startIndex {
        let prev = withoutLast.index(before: idx)
        if withoutLast[prev] == quote {
            let escaped = prev > withoutLast.startIndex && withoutLast[withoutLast.index(before: prev)] == "\\"
            if !escaped {
                let beforeQuote = withoutLast[..<prev]
                if let lastBefore = beforeQuote.last, lastBefore == " " || lastBefore == "\t" {
                    let candidate = beforeQuote.trimmingCharacters(in: .whitespaces)
                    if !candidate.isEmpty { return candidate }
                }
                break
            }
        }
        idx = prev
    }
    return trimmed
}

private func parseMarkdownFileLinkTargetInner(_ raw: String, allowLocalSchemeUnwrap: Bool) -> (path: String, line: Int?)? {
    var trimmed = stripOptionalMarkdownLinkTitle(raw)
    if trimmed.isEmpty { return nil }
    if trimmed.contains("\n") || trimmed.contains("\r") || trimmed.contains("\0") { return nil }

    if allowLocalSchemeUnwrap, trimmed.lowercased().hasPrefix(orbisLocalPathScheme) {
        let payload = String(trimmed.dropFirst(orbisLocalPathScheme.count))
        let decoded = payload.removingPercentEncoding ?? payload
        return parseMarkdownFileLinkTargetInner(decoded, allowLocalSchemeUnwrap: false)
    }

    if let ref = messageFileReferenceId(trimmed) {
        return (path: ref, line: nil)
    }

    // Reject pure fragments, query-only, and protocol-relative URLs (//host/...)
    if trimmed.hasPrefix("#") || trimmed.hasPrefix("?") || trimmed.hasPrefix("//") {
        return nil
    }

    // Handle file:// URLs (POSIX file:///... and Windows file:///C:/...)
    if trimmed.lowercased().hasPrefix("file:") {
        var line: Int?
        var body = trimmed
        if let hashIdx = body.firstIndex(of: "#") {
            let fragment = String(body[body.index(after: hashIdx)...])
            line = extractLineFromFragment(fragment)
            body = String(body[..<hashIdx])
        }
        if let queryIdx = body.firstIndex(of: "?") {
            body = String(body[..<queryIdx])
        }
        var rest = String(body.dropFirst(5))
        if rest.hasPrefix("//") {
            rest = String(rest.dropFirst(2))
            if rest.lowercased().hasPrefix("localhost/") {
                rest = String(rest.dropFirst("localhost".count))
            } else if !rest.hasPrefix("/") {
                // Allow file://C:/... but reject remote hosts like file://example.com/foo
                if !isWindowsDrivePath(rest) { return nil }
            }
        }
        var decoded = rest.removingPercentEncoding ?? rest
        // Strip leading slash before Windows drive letter: /C:/Users/... -> C:/Users/...
        if decoded.hasPrefix("/") && isWindowsDrivePath(String(decoded.dropFirst())) {
            decoded = String(decoded.dropFirst())
        }
        let stripped = stripTrailingLineSuffix(decoded)
        let finalPath = stripped.path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !finalPath.isEmpty else { return nil }
        return (path: finalPath, line: line ?? stripped.line)
    }

    // Reject any non-file URL containing "://"
    if trimmed.contains("://") {
        return nil
    }

    // Separate fragment and query first
    var line: Int?
    if let hashIdx = trimmed.firstIndex(of: "#") {
        let fragment = String(trimmed[trimmed.index(after: hashIdx)...])
        line = extractLineFromFragment(fragment)
        trimmed = String(trimmed[..<hashIdx])
    }
    if let queryIdx = trimmed.firstIndex(of: "?") {
        trimmed = String(trimmed[..<queryIdx])
    }
    trimmed = trimmed.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    // Windows drive paths (C:\... or C:/...)
    if isWindowsDrivePath(trimmed) {
        let decoded = trimmed.removingPercentEncoding ?? trimmed
        let stripped = stripTrailingLineSuffix(decoded)
        guard !stripped.path.isEmpty else { return nil }
        return (path: stripped.path, line: line ?? stripped.line)
    }

    // Check for unknown URL schemes (scheme:...)
    if let colonIdx = trimmed.firstIndex(of: ":") {
        let schemeCandidate = String(trimmed[..<colonIdx])
        let afterColon = String(trimmed[trimmed.index(after: colonIdx)...])
        let isValidSchemeSyntax = !schemeCandidate.isEmpty &&
            schemeCandidate.first!.isASCII && schemeCandidate.first!.isLetter &&
            schemeCandidate.allSatisfy { ch in
                ch.isASCII && (ch.isLetter || ch.isNumber || ch == "+" || ch == "." || ch == "-")
            }
        if isValidSchemeSyntax {
            let lowerScheme = schemeCandidate.lowercased()
            if rejectedLinkSchemes.contains(lowerScheme) {
                return nil
            }
            // Allow filename-with-line like `notes.md:10` or `a.swift:12:4` (must contain `.` and numeric line suffix)
            let isLineOnlySuffix = afterColon.range(of: #"^\d+(?::\d+|-\d+)?$"#, options: .regularExpression) != nil
            if !(schemeCandidate.contains(".") && isLineOnlySuffix) {
                return nil
            }
        }
    }

    let decoded = trimmed.removingPercentEncoding ?? trimmed
    let stripped = stripTrailingLineSuffix(decoded)
    let finalPath = stripped.path.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !finalPath.isEmpty else { return nil }
    return (path: finalPath, line: line ?? stripped.line)
}

func parseMarkdownFileLinkTarget(_ raw: String) -> (path: String, line: Int?)? {
    parseMarkdownFileLinkTargetInner(raw, allowLocalSchemeUnwrap: true)
}

private func isASCIIHexDigit(_ byte: UInt8) -> Bool {
    (48...57).contains(byte) || (65...70).contains(byte) || (97...102).contains(byte)
}

private func percentEncodeByte(_ byte: UInt8) -> String {
    let hex = Array("0123456789ABCDEF".utf8)
    let hi = Int((byte >> 4) & 0x0F)
    let lo = Int(byte & 0x0F)
    return String(bytes: [0x25, hex[hi], hex[lo]], encoding: .ascii)!
}

private func percentEncodeFileURLSegment(_ segment: String, extraAllowed: Set<UInt8>) -> String {
    let bytes = Array(segment.utf8)
    var out = ""
    out.reserveCapacity(bytes.count)
    var i = 0
    while i < bytes.count {
        let b = bytes[i]
        if b == 0x25, i + 2 < bytes.count, isASCIIHexDigit(bytes[i + 1]), isASCIIHexDigit(bytes[i + 2]) {
            // Preserve existing valid %XX escape
            out.append(Character(UnicodeScalar(b)))
            out.append(Character(UnicodeScalar(bytes[i + 1])))
            out.append(Character(UnicodeScalar(bytes[i + 2])))
            i += 3
            continue
        }
        let unreserved = (48...57).contains(b) || (65...90).contains(b) || (97...122).contains(b) ||
            b == 0x2D || b == 0x2E || b == 0x5F || b == 0x7E // - . _ ~
        if unreserved || extraAllowed.contains(b) {
            out.append(Character(UnicodeScalar(b)))
        } else {
            out.append(percentEncodeByte(b))
        }
        i += 1
    }
    return out
}

private func percentEncodeFileURLForMarkdown(_ raw: String) -> String {
    var main = raw
    var fragment: String?
    var query: String?
    if let hashIdx = main.firstIndex(of: "#") {
        fragment = String(main[main.index(after: hashIdx)...])
        main = String(main[..<hashIdx])
    }
    if let queryIdx = main.firstIndex(of: "?") {
        query = String(main[main.index(after: queryIdx)...])
        main = String(main[..<queryIdx])
    }
    let pathAllowed: Set<UInt8> = [0x2F, 0x3A, 0x40, 0x21, 0x24, 0x26, 0x2B, 0x2C, 0x3B, 0x3D] // / : @ ! $ & + , ; =
    let prefix = String(main.prefix(5))
    let rest = String(main.dropFirst(5))
    var encoded = prefix + percentEncodeFileURLSegment(rest, extraAllowed: pathAllowed)
    if let query {
        encoded += "?" + percentEncodeFileURLSegment(query, extraAllowed: pathAllowed)
    }
    if let fragment {
        encoded += "#" + percentEncodeFileURLSegment(fragment, extraAllowed: pathAllowed)
    }
    return encoded
}

private func percentEncodeOpaqueLocalPath(_ raw: String) -> String {
    let bytes = Array(raw.utf8)
    var out = ""
    out.reserveCapacity(bytes.count * 2)
    for b in bytes {
        let unreserved = (48...57).contains(b) || (65...90).contains(b) || (97...122).contains(b) ||
            b == 0x2D || b == 0x2E || b == 0x5F || b == 0x7E
        if unreserved {
            out.append(Character(UnicodeScalar(b)))
        } else {
            out.append(percentEncodeByte(b))
        }
    }
    return out
}

/// Rewrites local Markdown links `[label](dest)` outside inline codespans so Foundation's
/// `AttributedString(markdown:)` keeps clickable `.link` attributes even with spaces, Chinese characters,
/// Windows backslashes, or relative paths — without altering visible text.
func normalizeMarkdownLocalLinksForAttributedString(_ line: String) -> String {
    guard line.contains("](") else { return line }
    let chars = Array(line)
    let n = chars.count
    var out = ""
    out.reserveCapacity(n + 32)
    var i = 0

    while i < n {
        // Backslash escape
        if chars[i] == "\\" && i + 1 < n {
            out.append(chars[i])
            out.append(chars[i + 1])
            i += 2
            continue
        }
        // Inline codespan (`...` or ``...``)
        if chars[i] == "`" {
            var tickCount = 0
            let start = i
            while i < n && chars[i] == "`" { tickCount += 1; i += 1 }
            var foundClose = false
            var j = i
            while j < n {
                if chars[j] == "`" {
                    var run = 0
                    while j + run < n && chars[j + run] == "`" { run += 1 }
                    if run == tickCount {
                        let end = j + run
                        out.append(contentsOf: chars[start..<end])
                        i = end
                        foundClose = true
                        break
                    }
                    j += run
                } else {
                    j += 1
                }
            }
            if !foundClose {
                out.append(contentsOf: chars[start..<i])
            }
            continue
        }
        // Do not rewrite image syntax ![alt](dest)
        if chars[i] == "!" && i + 1 < n && chars[i + 1] == "[" {
            out.append(chars[i])
            out.append(chars[i + 1])
            i += 2
            continue
        }
        // Potential Markdown link [label](dest)
        if chars[i] == "[" {
            let labelStart = i
            var j = i + 1
            var bracketDepth = 1
            while j < n && bracketDepth > 0 {
                if chars[j] == "\\" && j + 1 < n {
                    j += 2
                    continue
                }
                if chars[j] == "`" {
                    var ticks = 0
                    while j < n && chars[j] == "`" { ticks += 1; j += 1 }
                    while j < n {
                        if chars[j] == "`" {
                            var run = 0
                            while j + run < n && chars[j + run] == "`" { run += 1 }
                            j += run
                            if run == ticks { break }
                        } else {
                            j += 1
                        }
                    }
                    continue
                }
                if chars[j] == "[" { bracketDepth += 1 }
                else if chars[j] == "]" { bracketDepth -= 1 }
                if bracketDepth > 0 { j += 1 }
            }
            if bracketDepth == 0, j + 1 < n, chars[j + 1] == "(" {
                let labelEnd = j // index of ']'
                let destStart = j + 2
                var k = destStart
                var destEnd: Int?
                if k < n && chars[k] == "<" {
                    k += 1
                    while k < n {
                        if chars[k] == "\\" && k + 1 < n { k += 2; continue }
                        if chars[k] == ">" {
                            if k + 1 < n && chars[k + 1] == ")" {
                                destEnd = k + 1
                            }
                            break
                        }
                        if chars[k] == "\n" || chars[k] == "\r" { break }
                        k += 1
                    }
                } else {
                    var parenDepth = 1
                    while k < n && parenDepth > 0 {
                        if chars[k] == "\\" && k + 1 < n { k += 2; continue }
                        if chars[k] == "\n" || chars[k] == "\r" { break }
                        if chars[k] == "(" { parenDepth += 1 }
                        else if chars[k] == ")" { parenDepth -= 1 }
                        if parenDepth == 0 { destEnd = k }
                        else { k += 1 }
                    }
                }
                if let endParen = destEnd {
                    let rawDest = String(chars[destStart..<endParen])
                    let unwrapped = stripOptionalMarkdownLinkTitle(rawDest)
                    if messageFileReferenceId(unwrapped) == nil, parseMarkdownFileLinkTarget(unwrapped) != nil {
                        let encoded: String
                        if unwrapped.lowercased().hasPrefix("file:") {
                            encoded = percentEncodeFileURLForMarkdown(unwrapped)
                        } else {
                            encoded = orbisLocalPathScheme + percentEncodeOpaqueLocalPath(unwrapped)
                        }
                        out.append(contentsOf: chars[labelStart...labelEnd])
                        out.append("(")
                        out.append(encoded)
                        out.append(")")
                        i = endParen + 1
                        continue
                    } else {
                        out.append(contentsOf: chars[labelStart...endParen])
                        i = endParen + 1
                        continue
                    }
                }
            }
        }
        out.append(chars[i])
        i += 1
    }
    return out
}

private let standaloneImgTagRegex = try! NSRegularExpression(pattern: #"^<img\b([^>]*)/?>$"#, options: [.caseInsensitive])
private let htmlSrcAttrRegex = try! NSRegularExpression(pattern: #"\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')"#, options: [.caseInsensitive])
private let htmlAltAttrRegex = try! NSRegularExpression(pattern: #"\balt\s*=\s*(?:"([^"]*)"|'([^']*)')"#, options: [.caseInsensitive])

func preparedMarkdownLocalImageTarget(_ line: String) -> (alt: String, reference: String)? {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("!["), trimmed.hasSuffix(")"), let close = trimmed.range(of: "](") {
        let alt = String(trimmed[trimmed.index(trimmed.startIndex, offsetBy: 2)..<close.lowerBound])
        let rawDest = String(trimmed[close.upperBound..<trimmed.index(before: trimmed.endIndex)])
        let unwrapped = stripOptionalMarkdownLinkTitle(rawDest)
        if let url = URL(string: unwrapped), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
            return nil
        }
        if let parsed = parseMarkdownFileLinkTarget(unwrapped), messageFileReferenceId(parsed.path) == nil {
            return (alt: alt, reference: parsed.path)
        }
        return nil
    }
    let range = NSRange(trimmed.startIndex..., in: trimmed)
    guard let match = standaloneImgTagRegex.firstMatch(in: trimmed, range: range),
          let attrRange = Range(match.range(at: 1), in: trimmed) else { return nil }
    let attrs = String(trimmed[attrRange])
    let attrsNSRange = NSRange(attrs.startIndex..., in: attrs)
    guard let srcMatch = htmlSrcAttrRegex.firstMatch(in: attrs, range: attrsNSRange) else { return nil }
    let src: String?
    if let r = Range(srcMatch.range(at: 1), in: attrs) { src = String(attrs[r]) }
    else if let r = Range(srcMatch.range(at: 2), in: attrs) { src = String(attrs[r]) }
    else { src = nil }
    guard let src else { return nil }
    if let url = URL(string: src), ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
        return nil
    }
    guard let parsed = parseMarkdownFileLinkTarget(src), messageFileReferenceId(parsed.path) == nil else {
        return nil
    }
    var alt = ""
    if let altMatch = htmlAltAttrRegex.firstMatch(in: attrs, range: attrsNSRange) {
        if let r = Range(altMatch.range(at: 1), in: attrs) { alt = String(attrs[r]) }
        else if let r = Range(altMatch.range(at: 2), in: attrs) { alt = String(attrs[r]) }
    }
    return (alt: alt, reference: parsed.path)
}

private func extractMarkdownLinkDestinations(_ text: String) -> [String] {
    guard text.contains("](") else { return [] }
    let chars = Array(text)
    let n = chars.count
    var results: [String] = []
    var i = 0
    while i < n {
        if chars[i] == "\\" && i + 1 < n {
            i += 2
            continue
        }
        if chars[i] == "`" {
            var ticks = 0
            while i < n && chars[i] == "`" { ticks += 1; i += 1 }
            while i < n {
                if chars[i] == "`" {
                    var run = 0
                    while i + run < n && chars[i + run] == "`" { run += 1 }
                    i += run
                    if run == ticks { break }
                } else {
                    i += 1
                }
            }
            continue
        }
        if chars[i] == "[" {
            var j = i + 1
            var depth = 1
            while j < n && depth > 0 {
                if chars[j] == "\\" && j + 1 < n { j += 2; continue }
                if chars[j] == "`" {
                    var ticks = 0
                    while j < n && chars[j] == "`" { ticks += 1; j += 1 }
                    while j < n {
                        if chars[j] == "`" {
                            var run = 0
                            while j + run < n && chars[j + run] == "`" { run += 1 }
                            j += run
                            if run == ticks { break }
                        } else {
                            j += 1
                        }
                    }
                    continue
                }
                if chars[j] == "[" { depth += 1 }
                else if chars[j] == "]" { depth -= 1 }
                if depth > 0 { j += 1 }
            }
            if depth == 0, j + 1 < n, chars[j + 1] == "(" {
                let destStart = j + 2
                var k = destStart
                var destEnd: Int?
                if k < n && chars[k] == "<" {
                    k += 1
                    while k < n {
                        if chars[k] == "\\" && k + 1 < n { k += 2; continue }
                        if chars[k] == ">" {
                            if k + 1 < n && chars[k + 1] == ")" { destEnd = k + 1 }
                            break
                        }
                        if chars[k] == "\n" || chars[k] == "\r" { break }
                        k += 1
                    }
                } else {
                    var parenDepth = 1
                    while k < n && parenDepth > 0 {
                        if chars[k] == "\\" && k + 1 < n { k += 2; continue }
                        if chars[k] == "\n" || chars[k] == "\r" { break }
                        if chars[k] == "(" { parenDepth += 1 }
                        else if chars[k] == ")" { parenDepth -= 1 }
                        if parenDepth == 0 { destEnd = k }
                        else { k += 1 }
                    }
                }
                if let endParen = destEnd {
                    results.append(String(chars[destStart..<endParen]))
                    i = endParen + 1
                    continue
                }
            }
        }
        i += 1
    }
    return results
}

func extractMessageWorkspaceDirectoryGroups(markdownTexts: [String], cwd: String) -> [WorkspaceDirectoryGroup] {
    let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    var seenFiles = Set<String>()
    var countsByDir: [String: Int] = [:]

    for text in markdownTexts where text.contains("](") {
        for block in markdownBlocks(text) where block.kind == .text {
            for rawDest in extractMarkdownLinkDestinations(block.text) {
                guard let parsed = parseMarkdownFileLinkTarget(rawDest),
                      messageFileReferenceId(parsed.path) == nil else { continue }
                let rawPath = parsed.path
                if rawPath.hasSuffix("/") || rawPath.hasSuffix("\\") { continue }

                let resolved: String
                if isAbsoluteHostPath(rawPath) {
                    resolved = sharedWorkspaceResolveRelativePath(baseDir: "/", relativePath: rawPath)
                } else {
                    guard !trimmedCwd.isEmpty else { continue }
                    resolved = sharedWorkspaceResolveRelativePath(baseDir: trimmedCwd, relativePath: rawPath)
                }
                guard !resolved.isEmpty, seenFiles.insert(resolved).inserted else { continue }
                let dir = sharedWorkspaceParentDirectory(of: resolved)
                guard !dir.isEmpty else { continue }
                countsByDir[dir, default: 0] += 1
            }
        }
    }

    let groups = countsByDir
        .filter { $0.value >= 2 }
        .sorted { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value > rhs.value }
            return lhs.key < rhs.key
        }
        .prefix(3)
        .map { dir, count in
            WorkspaceDirectoryGroup(
                directoryPath: dir,
                displayName: sharedWorkspaceFolderDisplayName(dir),
                fileCount: count
            )
        }
    return Array(groups)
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
    offset: Int = 0,
    sort: String? = nil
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
    if let sort, sort == "name" || sort == "modified" {
        payload["sort"] = sort
    }
    return payload
}

func buildSharedWorkspaceLocateMessage(
    protocolVersion: Int,
    requestId: String,
    path: String,
    cwd: String? = nil,
    sort: String? = nil
) -> [String: Any] {
    var payload: [String: Any] = [
        "type": "host.shared_workspace.locate",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "path": path,
    ]
    if let cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
        payload["cwd"] = cwd
    }
    if let sort, sort == "name" || sort == "modified" {
        payload["sort"] = sort
    }
    return payload
}

func buildSharedWorkspaceDependenciesMessage(
    protocolVersion: Int,
    requestId: String,
    path: String
) -> [String: Any] {
    [
        "type": "host.shared_workspace.dependencies",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "path": path,
    ]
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

func parseSharedWorkspaceEntry(_ item: [String: Any]) -> SharedWorkspaceEntryUi? {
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

func parseSharedWorkspaceEntries(_ raw: [String: Any]) -> [SharedWorkspaceEntryUi] {
    (raw["entries"] as? [[String: Any]] ?? []).compactMap(parseSharedWorkspaceEntry)
}

func parseSharedWorkspaceLocateResult(_ raw: [String: Any]) -> SharedWorkspaceLocateResultUi {
    SharedWorkspaceLocateResultUi(
        ok: raw["ok"] as? Bool ?? false,
        kind: raw["kind"] as? String,
        resolvedPath: raw["resolvedPath"] as? String,
        directoryPath: raw["directoryPath"] as? String,
        parentPath: raw["parentPath"] as? String,
        entry: (raw["entry"] as? [String: Any]).flatMap(parseSharedWorkspaceEntry),
        entries: parseSharedWorkspaceEntries(raw),
        totalEntries: swOptionalInt(raw["totalEntries"]),
        truncated: raw["truncated"] as? Bool ?? false,
        sort: raw["sort"] as? String,
        error: raw["error"] as? String
    )
}

func parseSharedWorkspaceDependenciesResult(_ raw: [String: Any]) -> SharedWorkspaceDependenciesResultUi {
    let items: [SharedWorkspaceDependencyUi] = (raw["dependencies"] as? [[String: Any]] ?? []).compactMap { item in
        guard let reference = item["reference"] as? String,
              let path = item["path"] as? String else { return nil }
        let name = (item["name"] as? String) ?? sharedWorkspaceFolderDisplayName(path)
        return SharedWorkspaceDependencyUi(
            reference: reference,
            path: path,
            name: name,
            kind: item["kind"] as? String ?? "other",
            mimeType: item["mimeType"] as? String,
            sizeBytes: swInt64(item["sizeBytes"]),
            modifiedAtMs: swInt64(item["modifiedAtMs"]),
            exists: item["exists"] as? Bool ?? false,
            tooLargeForInline: item["tooLargeForInline"] as? Bool ?? false
        )
    }
    return SharedWorkspaceDependenciesResultUi(
        ok: raw["ok"] as? Bool ?? false,
        path: raw["path"] as? String ?? "",
        dependencies: items,
        totalBytes: swInt64(raw["totalBytes"]),
        truncated: raw["truncated"] as? Bool ?? false,
        error: raw["error"] as? String
    )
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
func triggerSharedWorkspacePathDownload(
    path rawPath: String,
    name: String,
    transfers: FileTransfers
) -> SharedWorkspaceDownloadTriggerResult {
    let path = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !path.isEmpty else {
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
    if transfers.download(path: path, displayName: name) {
        return .queued
    }
    return .unavailable(transfers.error ?? L10n.tr("连接电脑后可下载文件。"))
}

@MainActor
func triggerSharedWorkspaceEntryDownload(
    entry: SharedWorkspaceEntryUi,
    transfers: FileTransfers
) -> SharedWorkspaceDownloadTriggerResult {
    guard !entry.isDirectory else {
        return .unavailable(L10n.tr("连接电脑后可下载文件。"))
    }
    return triggerSharedWorkspacePathDownload(path: entry.path, name: entry.name, transfers: transfers)
}

@MainActor
func triggerSharedWorkspaceBatchDownload(
    entries: [SharedWorkspaceEntryUi],
    transfers: FileTransfers
) -> (queued: Int, alreadyInProgress: Int, firstError: String?) {
    var queued = 0
    var already = 0
    var firstError: String?
    var seen = Set<String>()
    for entry in entries where !entry.isDirectory {
        let trimmed = entry.path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
        switch triggerSharedWorkspaceEntryDownload(entry: entry, transfers: transfers) {
        case .queued:
            queued += 1
        case .alreadyInProgress:
            already += 1
        case .unavailable(let message):
            if firstError == nil { firstError = message }
        }
    }
    return (queued, already, firstError)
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
    var isLocateTarget: Bool = false
}

/// Zero-config full-disk File Workspace (Phone half/full bottom sheet + iPad right split-pane + immersive preview & quick-chat).
struct SharedWorkspaceSheetView: View {
    @Environment(\.orbisReduceMotion) private var reducedMotion
    @OrbisVisualActive private var visualActive
    @ObservedObject var connection: HostConnection
    @ObservedObject private var transfers: FileTransfers
    let agentKind: String?
    let agentTitleOverride: String?
    let runtimeStatus: String
    let sessionCwd: String
    let sessionCwds: [String]
    let activeStageDocumentPath: String?
    let isStageContext: Bool
    let botRuntimeId: String?
    @Binding var fullScreen: Bool
    var isDockedSplit: Bool
    let onQuickAsk: ((String) -> Void)?
    let onInsertReference: ((String) -> Void)?
    let onClose: () -> Void

    init(
        connection: HostConnection,
        agentKind: String?,
        agentTitleOverride: String? = nil,
        runtimeStatus: String,
        sessionCwd: String = "",
        sessionCwds: [String] = [],
        activeStageDocumentPath: String? = nil,
        isStageContext: Bool = false,
        botRuntimeId: String? = nil,
        fullScreen: Binding<Bool>,
        isDockedSplit: Bool = false,
        onQuickAsk: ((String) -> Void)? = nil,
        onInsertReference: ((String) -> Void)? = nil,
        onClose: @escaping () -> Void
    ) {
        self.connection = connection
        self._transfers = ObservedObject(wrappedValue: connection.transfers)
        self.agentKind = agentKind
        self.agentTitleOverride = agentTitleOverride
        self.runtimeStatus = runtimeStatus
        self.sessionCwd = sessionCwd
        self.sessionCwds = sessionCwds
        self.activeStageDocumentPath = activeStageDocumentPath
        self.isStageContext = isStageContext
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
    @State private var htmlRendered = true
    @State private var htmlReloadToken = UUID()
    @State private var previewHistoryStack: [String] = []
    @State private var isMultiSelecting = false
    @State private var selectedPaths: Set<String> = []
    @State private var dependencySheetOpen = false
    @State private var exportingDepsBundle = false
    @State private var pendingReloadDepPaths: Set<String> = []
    @State private var feedbackMessage: String?
    @StateObject private var fileShare = OrbisFileShareAction()
    @Environment(\.scenePhase) private var scenePhase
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
        if let rawStageDoc = activeStageDocumentPath?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawStageDoc.isEmpty {
            seen.insert(rawStageDoc)
            list.append(WorkspaceQuickPill(
                id: "stage-active-doc",
                title: L10n.tr("当前窗口: {0}", sharedWorkspaceFolderDisplayName(rawStageDoc)),
                symbol: "macwindow",
                path: rawStageDoc,
                isLocateTarget: true
            ))
        }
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

    private var mainContentStack: some View {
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

            if fileShare.preparing {
                OrbisFileShareProgress(cancel: fileShare.cancel)
            } else if let msg = feedbackMessage {
                Text(msg)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .orbisModalSurface(radius: OrbisRadius.control)
                    .padding(.horizontal, 20)
                    .padding(.bottom, (connection.sharedWorkspacePreviewFile != nil || isMultiSelecting) ? 82 : 20)
                    .transition(.move(edge: .bottom).combined(with: .opacity).combined(with: .scale(scale: 0.94)))
            }
        }
    }

    @ViewBuilder
    private var dependencyBottomSheetContent: some View {
        if let file = connection.sharedWorkspacePreviewFile {
            let currentDeps = connection.sharedWorkspaceDependenciesPath == file.path ? connection.sharedWorkspaceDependencies : []
            let totalBytes = connection.sharedWorkspaceDependenciesPath == file.path ? connection.sharedWorkspaceDependenciesTotalBytes : 0
            let onStandaloneHTML: (() -> Void)? = file.previewKind == "html" ? {
                exportWorkspaceBundle(file: file, deps: currentDeps, asStandaloneHTML: true)
            } : nil
            let onZip: (() -> Void)? = (file.previewKind == "html" || file.isMarkdown) ? {
                exportWorkspaceBundle(file: file, deps: currentDeps, asStandaloneHTML: false)
            } : nil
            WorkspaceDependencySheetView(
                file: file,
                dependencies: currentDeps,
                totalBytes: totalBytes,
                loading: connection.sharedWorkspaceDependenciesLoading,
                cachedPaths: connection.sharedWorkspaceCachedPaths,
                exporting: exportingDepsBundle,
                transfers: transfers,
                accent: accent,
                onLoadAll: {
                    dependencySheetOpen = false
                    loadAllDependencies(deps: currentDeps)
                },
                onDownloadFileAndDeps: {
                    dependencySheetOpen = false
                    downloadFileAndDependencies(file: file, deps: currentDeps)
                },
                onExportStandaloneHTML: onStandaloneHTML,
                onExportZip: onZip,
                onOpenDependency: { dep in
                    dependencySheetOpen = false
                    navigateFromPreview(fromPath: file.path, toPath: dep.path)
                },
                onClose: { dependencySheetOpen = false }
            )
            .orbisSheet([.medium, .large])
        }
    }

    private func handleWorkspaceAppear() {
        lastObservedWorking = isAgentWorking
        lastObservedMessageCount = connection.messages.count
        SharedWorkspaceFavoritesStore.resetOnceForPreviewIfNeeded(hostId: hostIdentityKey)
        favoritePaths = SharedWorkspaceFavoritesStore.load(hostId: hostIdentityKey)
        if connection.sharedWorkspaceRoots.isEmpty {
            connection.refreshSharedWorkspaceRoots()
        }
        if connection.sharedWorkspaceCurrentPath.isEmpty && !connection.sharedWorkspaceLoading && connection.sharedWorkspacePreviewFile == nil {
            if isStageContext,
               let stageDoc = activeStageDocumentPath?.trimmingCharacters(in: .whitespacesAndNewlines),
               !stageDoc.isEmpty {
                _ = connection.locateInSharedWorkspace(path: stageDoc, cwd: nil, openPreviewIfFile: false)
            } else {
                let target = sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines)
                connection.listSharedWorkspace(path: target)
            }
        }
        if let notice = connection.sharedWorkspaceNotice {
            showTransientFeedback(notice)
            connection.clearSharedWorkspaceNotice()
        }
    }

    @ViewBuilder
    private var workspaceModalAndFolderStack: some View {
        mainContentStack
            .onAppear(perform: handleWorkspaceAppear)
            .onChange(of: connection.sharedWorkspaceNotice) { _, notice in
                guard let notice else { return }
                showTransientFeedback(notice)
                connection.clearSharedWorkspaceNotice()
            }
            .orbisBottomSheet(isPresented: $dependencySheetOpen) {
                dependencyBottomSheetContent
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
    }

    @ViewBuilder
    private var workspaceLifecycleAndSyncStack: some View {
        workspaceModalAndFolderStack
            // A first assignment changes projectDirs.first, not the user's browsing location.
            .onChange(of: botRuntimeId ?? sessionCwd) { _, _ in
                fileShare.cancel()
                folderToAdd = nil
                submittedFolderId = nil
                let next = sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !next.isEmpty else { return }
                connection.clearSharedWorkspacePreview()
                connection.clearSharedWorkspaceHighlight()
                connection.listSharedWorkspace(path: next)
            }
            .onDisappear { fileShare.cancel() }
            .onChange(of: scenePhase) { _, phase in if phase == .background { fileShare.cancel() } }
            .onChange(of: ObjectIdentifier(connection)) { _, _ in fileShare.cancel() }
            .onChange(of: connection.sharedWorkspacePreviewFile?.path) { _, _ in fileShare.cancel() }
            .onChange(of: currentPath) { _, _ in
                fileShare.cancel()
                folderToAdd = nil
                searchText = ""
                hadRemoteSearch = false
                renamingEntryPath = nil
                exitMultiSelect()
            }
    }

    var body: some View {
        workspaceLifecycleAndSyncStack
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
            if isMultiSelecting {
                let visibleFilePaths = Set(filteredEntries.filter { !$0.isDirectory }.map(\.path))
                let allSelected = !visibleFilePaths.isEmpty && visibleFilePaths.isSubset(of: selectedPaths)
                HStack(spacing: 8) {
                    Text(L10n.tr("已选 {0} 项", selectedPaths.count))
                        .font(.orbisBody(.semibold).monospacedDigit())
                        .foregroundStyle(palette.text)
                    Spacer(minLength: 4)
                    if !visibleFilePaths.isEmpty {
                        OrbisTextButton(
                            title: allSelected ? L10n.tr("取消全选") : L10n.tr("全选"),
                            tint: accent
                        ) {
                            if allSelected {
                                selectedPaths.subtract(visibleFilePaths)
                            } else {
                                selectedPaths.formUnion(visibleFilePaths)
                            }
                        }
                        .accessibilityIdentifier("sw-select-all")
                    }
                    OrbisTextButton(title: L10n.tr("取消"), tint: palette.secondary) {
                        exitMultiSelect()
                    }
                    .accessibilityIdentifier("sw-cancel-multiselect")
                }
                .padding(.horizontal, 16)
                .padding(.top, isDockedSplit ? 10 : 4)
            } else {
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

                    if canWriteCurrentDirectory && filteredEntries.contains(where: { !$0.isDirectory }) {
                        OrbisIconButton(
                            symbol: "checkmark.circle",
                            label: L10n.tr("多选"),
                            compact: true
                        ) {
                            isMultiSelecting = true
                            selectedPaths = []
                        }
                        .accessibilityIdentifier("sw-multiselect-toggle")
                    }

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
            }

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
                                let selected = !currentPath.isEmpty && (
                                    currentPath == pill.path ||
                                        (pill.isLocateTarget && connection.sharedWorkspaceHighlightedPath == pill.path)
                                )
                                let isNewlyPinned = pill.isFavorite && recentlyFavoritedPath == pill.path
                                Button {
                                    connection.clearSharedWorkspaceHighlight()
                                    if pill.isLocateTarget {
                                        _ = connection.locateInSharedWorkspace(
                                            path: pill.path,
                                            cwd: nil,
                                            openPreviewIfFile: true
                                        )
                                    } else {
                                        connection.listSharedWorkspace(path: pill.path)
                                    }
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
                                        .stroke(accent.opacity(isNewlyPinned ? 0.4 : 0), lineWidth: 1.5)
                                        .animation(reducedMotion ? nil : .easeOut(duration: isNewlyPinned ? 0.18 : 0.42), value: isNewlyPinned)
                                }
                                .scaleEffect(isNewlyPinned && !reducedMotion && visualActive ? 1.015 : 1.0)
                                .animation(reducedMotion ? nil : .spring(response: 0.3, dampingFraction: 0.82), value: isNewlyPinned)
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

                    ScrollViewReader { crumbProxy in
                        let crumbs = sharedWorkspacePathSegments(currentPath)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 4) {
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
                                    .id(idx)
                                }
                            }
                        }
                        .defaultScrollAnchor(.trailing)
                        .onAppear {
                            if let lastIdx = crumbs.indices.last {
                                DispatchQueue.main.async {
                                    crumbProxy.scrollTo(lastIdx, anchor: .trailing)
                                }
                            }
                        }
                        .onChange(of: currentPath) { _, newPath in
                            let updated = sharedWorkspacePathSegments(newPath)
                            if let lastIdx = updated.indices.last {
                                DispatchQueue.main.async {
                                    crumbProxy.scrollTo(lastIdx, anchor: .trailing)
                                }
                            }
                        }
                    }

                    let sortByModified = connection.sharedWorkspaceSort == "modified"
                    OrbisIconButton(
                        symbol: sortByModified ? "clock" : "arrow.up.arrow.down",
                        label: sortByModified ? L10n.tr("按名称排序") : L10n.tr("按最新修改排序"),
                        tint: sortByModified ? accent : nil,
                        selected: sortByModified,
                        compact: true
                    ) {
                        connection.toggleSharedWorkspaceSort()
                    }
                    .accessibilityIdentifier("sw-sort-toggle")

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
                ScrollViewReader { scrollProxy in
                    ScrollView {
                        VStack(spacing: 8) {
                            if isGridView {
                                LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                                    ForEach(filteredEntries) { entry in
                                        gridCard(entry: entry)
                                            .id(entry.path)
                                    }
                                }
                                .padding(.horizontal, 16)
                                .padding(.vertical, 6)
                            } else {
                                LazyVStack(spacing: 10) {
                                    ForEach(filteredEntries) { entry in
                                        listRow(entry: entry)
                                            .id(entry.path)
                                    }
                                }
                                .padding(.horizontal, 16)
                                .padding(.vertical, 6)
                            }

                            truncationFooter
                        }
                        .padding(.bottom, isMultiSelecting ? 8 : 20)
                    }
                    .accessibilityIdentifier("sw-entries-scroll")
                    .onAppear {
                        scrollToHighlightedIfNeeded(proxy: scrollProxy)
                    }
                    .onChange(of: connection.sharedWorkspaceHighlightedPath) { _, _ in
                        scrollToHighlightedIfNeeded(proxy: scrollProxy)
                    }
                    .onChange(of: connection.sharedWorkspaceEntries.map(\.path)) { _, _ in
                        scrollToHighlightedIfNeeded(proxy: scrollProxy)
                    }
                }
            }

            if isMultiSelecting {
                HStack(spacing: 10) {
                    OrbisTextButton(
                        title: L10n.tr("下载 ({0})", selectedPaths.count),
                        symbol: "arrow.down.to.line",
                        tint: accent,
                        fill: true
                    ) {
                        performBatchDownload()
                    }
                    .disabled(selectedPaths.isEmpty)
                    .accessibilityIdentifier("sw-batch-download")

                    if onInsertReference != nil {
                        OrbisTextButton(
                            title: L10n.tr("引用 ({0})", selectedPaths.count),
                            symbol: "at",
                            tint: accent,
                            fill: true
                        ) {
                            performBatchReference()
                        }
                        .disabled(selectedPaths.isEmpty)
                        .accessibilityIdentifier("sw-batch-reference")
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 10)
            }
        }
    }

    private func scrollToHighlightedIfNeeded(proxy: ScrollViewProxy) {
        guard let highlighted = connection.sharedWorkspaceHighlightedPath,
              filteredEntries.contains(where: { $0.path == highlighted }) else { return }
        DispatchQueue.main.async {
            withAnimation(.easeInOut(duration: 0.25)) {
                proxy.scrollTo(highlighted, anchor: .center)
            }
        }
    }

    private func exitMultiSelect() {
        isMultiSelecting = false
        selectedPaths = []
    }

    private func performBatchDownload() {
        let selected = connection.sharedWorkspaceEntries.filter { !$0.isDirectory && selectedPaths.contains($0.path) }
        guard !selected.isEmpty else { return }
        let result = triggerSharedWorkspaceBatchDownload(entries: selected, transfers: transfers)
        let activeCount = result.queued + result.alreadyInProgress
        if activeCount > 0 {
            showTransientFeedback(L10n.tr("已将 {0} 个文件加入下载队列", activeCount))
        } else if let err = result.firstError {
            showTransientFeedback(err)
        }
        exitMultiSelect()
    }

    private func performBatchReference() {
        guard let onInsertReference else { return }
        let selected = connection.sharedWorkspaceEntries.filter { !$0.isDirectory && selectedPaths.contains($0.path) }
        guard !selected.isEmpty else { return }
        for entry in selected {
            onInsertReference(entry.path)
        }
        showTransientFeedback(L10n.tr("已引用 {0} 个文件", selected.count))
        exitMultiSelect()
    }

    private func submitPathJump() {
        let trimmed = pathJumpDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        pathJumpEditing = false
        connection.clearSharedWorkspaceHighlight()
        if trimmed.isEmpty {
            connection.listSharedWorkspace(path: "")
        } else {
            let cwd = currentPath.isEmpty ? sessionCwd.trimmingCharacters(in: .whitespacesAndNewlines) : currentPath
            _ = connection.locateInSharedWorkspace(path: trimmed, cwd: cwd.isEmpty ? nil : cwd, openPreviewIfFile: true)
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
            if MobileFileShare.canShare(entry) {
                Button {
                    feedbackMessage = nil
                    fileShare.start(prepare: {
                        try await MobileFileShare.prepareWorkspace(
                            entry, transfers: transfers, cachedBytes: connection.cachedWorkspaceShareBytes(path: entry.path)
                        )
                    }, onFailure: showTransientFeedback)
                } label: {
                    Label(L10n.tr("分享"), systemImage: "square.and.arrow.up")
                }
                .disabled(fileShare.preparing || isMultiSelecting)
                .accessibilityIdentifier("workspace-share-entry")
            }
            Button {
                isMultiSelecting = true
                selectedPaths.insert(entry.path)
            } label: {
                Label(L10n.tr("多选"), systemImage: "checkmark.circle")
            }
        } else {
            botFolderAction(path: entry.path)
            let pinned = favoritePaths.contains(entry.path)
            Button {
                toggleFavorite(path: entry.path, displayName: entry.name)
            } label: {
                Label(pinned ? L10n.tr("取消常用目录") : L10n.tr("收藏当前目录"), systemImage: pinned ? "star.slash" : "star")
            }
        }
        if let onInsertReference {
            Button {
                onInsertReference(entry.path)
                showTransientFeedback(L10n.tr("已引用 {0}", entry.name))
            } label: {
                Label(L10n.tr("引用到输入框"), systemImage: "at")
            }
        } else {
            Button {
                copyHostPathToPasteboard(entry.path)
            } label: {
                Label(L10n.tr("复制电脑路径"), systemImage: "doc.on.doc")
            }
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
        let isSelected = isMultiSelecting && !entry.isDirectory && selectedPaths.contains(entry.path)
        let highlighted = (!isMultiSelecting && connection.sharedWorkspaceHighlightedPath == entry.path) || isSelected

        return Button {
            if isMultiSelecting {
                guard !entry.isDirectory else { return }
                toggleSelection(for: entry.path)
            } else {
                handleEntryTap(entry)
            }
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

                    if isMultiSelecting && !entry.isDirectory {
                        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(isSelected ? accent : palette.secondary)
                            .background(palette.top.opacity(0.9), in: Circle())
                            .padding(6)
                    } else if entry.isRecentlyGenerated() {
                        Text(L10n.tr("新生成"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(palette.top, in: Capsule())
                            .padding(6)
                    }
                }

                if entry.isDirectory {
                    Text(entry.name)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else {
                    FileNameText(name: entry.name)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.text)
                }

                Text(entrySubtitle(entry))
                    .font(.orbisCaption().monospacedDigit())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .opacity(isMultiSelecting && entry.isDirectory ? 0.5 : 1.0)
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
        let isSelected = isMultiSelecting && !entry.isDirectory && selectedPaths.contains(entry.path)
        let highlighted = (!isMultiSelecting && connection.sharedWorkspaceHighlightedPath == entry.path) || isSelected

        return HStack(spacing: 12) {
            Button {
                if isMultiSelecting {
                    guard !entry.isDirectory else { return }
                    toggleSelection(for: entry.path)
                } else {
                    handleEntryTap(entry)
                }
            } label: {
                HStack(spacing: 12) {
                    if isMultiSelecting && !entry.isDirectory {
                        Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(isSelected ? accent : palette.secondary)
                    }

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
                            if entry.isDirectory {
                                Text(entry.name)
                                    .font(.orbisBody(.semibold))
                                    .foregroundStyle(palette.text)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            } else {
                                FileNameText(name: entry.name)
                                    .font(.orbisBody(.semibold))
                                    .foregroundStyle(palette.text)
                            }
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

            if !entry.isDirectory && !isMultiSelecting {
                Button {
                    if let onInsertReference {
                        onInsertReference(entry.path)
                        showTransientFeedback(L10n.tr("已引用 {0}", entry.name))
                    } else {
                        downloadEntry(entry)
                    }
                } label: {
                    Text(onInsertReference != nil ? L10n.tr("引用") : L10n.tr("下载"))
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
        .opacity(isMultiSelecting && entry.isDirectory ? 0.5 : 1.0)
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

    private func toggleSelection(for path: String) {
        if selectedPaths.contains(path) {
            selectedPaths.remove(path)
        } else {
            selectedPaths.insert(path)
        }
    }

    private func handleEntryTap(_ entry: SharedWorkspaceEntryUi) {
        connection.clearSharedWorkspaceHighlight()
        if entry.isDirectory {
            connection.listSharedWorkspace(path: entry.path)
        } else {
            if !isDockedSplit { fullScreen = true }
            previewHistoryStack = []
            resetPreviewLocalState()
            connection.setSharedWorkspaceHighlightedPath(entry.path)
            connection.readSharedWorkspaceFile(path: entry.path)
        }
    }

    private func resetPreviewLocalState() {
        imageZoom = 1.0
        gestureMagnification = 1.0
        markdownRendered = true
        htmlRendered = true
        downloadedPreviewData = nil
        loadedLocalPath = nil
        dependencySheetOpen = false
        exportingDepsBundle = false
        pendingReloadDepPaths = []
    }

    private func navigateFromPreview(fromPath: String, toPath: String) {
        let target = toPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty, target != fromPath else { return }
        if previewHistoryStack.last != fromPath {
            previewHistoryStack.append(fromPath)
        }
        resetPreviewLocalState()
        let baseDir = sharedWorkspaceParentDirectory(of: fromPath)
        _ = connection.locateInSharedWorkspace(path: target, cwd: baseDir.isEmpty ? nil : baseDir, openPreviewIfFile: true)
    }

    private func switchToSibling(_ entry: SharedWorkspaceEntryUi) {
        resetPreviewLocalState()
        connection.setSharedWorkspaceHighlightedPath(entry.path)
        connection.readSharedWorkspaceFile(path: entry.path)
    }

    private func loadAllDependencies(deps: [SharedWorkspaceDependencyUi]) {
        let existing = deps.filter(\.exists)
        guard !existing.isEmpty else { return }
        let completedPaths = Set(
            transfers.currentTasks
                .filter { $0.direction == "download" && $0.status == "completed" }
                .compactMap(\.sourcePath)
        )
        var startedLarge = 0
        for dep in existing {
            if dep.tooLargeForInline && !completedPaths.contains(dep.path) {
                let res = triggerSharedWorkspacePathDownload(path: dep.path, name: dep.name, transfers: transfers)
                switch res {
                case .queued, .alreadyInProgress:
                    pendingReloadDepPaths.insert(dep.path)
                    startedLarge += 1
                case .unavailable(let message):
                    showTransientFeedback(message)
                }
            } else {
                connection.fetchSharedWorkspaceResource(path: dep.path) { _ in }
            }
        }
        if startedLarge > 0 {
            showTransientFeedback(L10n.tr("正在加载依赖…"))
        } else {
            htmlReloadToken = UUID()
            showTransientFeedback(L10n.tr("依赖已加载"))
        }
    }

    private func downloadFileAndDependencies(file: SharedWorkspaceFileContentUi, deps: [SharedWorkspaceDependencyUi]) {
        var seen = Set<String>()
        var targets: [(path: String, name: String)] = []
        if seen.insert(file.path).inserted {
            targets.append((file.path, file.name))
        }
        for dep in deps where dep.exists {
            if seen.insert(dep.path).inserted {
                targets.append((dep.path, dep.name))
            }
        }
        var activeCount = 0
        var firstError: String?
        for target in targets {
            switch triggerSharedWorkspacePathDownload(path: target.path, name: target.name, transfers: transfers) {
            case .queued, .alreadyInProgress:
                activeCount += 1
            case .unavailable(let message):
                if firstError == nil { firstError = message }
            }
        }
        if activeCount > 0 {
            showTransientFeedback(L10n.tr("已将 {0} 个文件加入下载队列", activeCount))
        } else if let firstError {
            showTransientFeedback(firstError)
        }
    }

    private func exportWorkspaceBundle(
        file: SharedWorkspaceFileContentUi,
        deps: [SharedWorkspaceDependencyUi],
        asStandaloneHTML: Bool
    ) {
        guard !exportingDepsBundle else { return }
        let hostKey = transfers.hostKey
        let allRecords = offlineDownloadRecords(for: hostKey, transfers: transfers)
        guard let mainRecord = findMatchingOfflineDownload(
            resolvedPath: file.path,
            hostKey: hostKey,
            records: allRecords
        ) else {
            showTransientFeedback(L10n.tr("导出失败，请重试"))
            return
        }
        var depRecords: [OfflineDownloadRecord] = []
        var seenIds: Set<String> = [mainRecord.id]
        for dep in deps where dep.exists {
            if let matched = findMatchingOfflineDownload(resolvedPath: dep.path, hostKey: hostKey, records: allRecords),
               seenIds.insert(matched.id).inserted {
                depRecords.append(matched)
            }
        }
        exportingDepsBundle = true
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
                exportingDepsBundle = false
                presentOrbisShareSheet(items: [exportURL])
            } catch {
                exportingDepsBundle = false
                showTransientFeedback(L10n.tr("导出失败，请重试"))
            }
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
        let siblingPreviewable = connection.sharedWorkspaceEntries.filter { !$0.isDirectory && $0.previewKind != "none" }
        let currentIdx = siblingPreviewable.firstIndex(where: { $0.path == file.path })
        let relTime = formatSharedWorkspaceRelativeTime(file.modifiedAtMs)
        let metaLine = relTime.isEmpty ? formatSharedFileSize(file.sizeBytes) : "\(formatSharedFileSize(file.sizeBytes))  \(relTime)"
        let fullHostPath = file.path
        let downloadTask = transfers.currentTasks.first(where: { $0.direction == "download" && $0.sourcePath == fullHostPath })
        let effectiveData: Data? = (loadedLocalPath != nil && loadedLocalPath == downloadTask?.localPath ? downloadedPreviewData : nil)
            ?? file.decodedData
        let supportsDependencies = file.previewKind == "html" || file.isMarkdown
        let activeDeps = (supportsDependencies && connection.sharedWorkspaceDependenciesPath == file.path)
            ? connection.sharedWorkspaceDependencies
            : []
        let completedDepPaths: Set<String> = Set(
            transfers.currentTasks
                .filter { $0.direction == "download" && $0.status == "completed" }
                .compactMap(\.sourcePath)
        )
        let unloadedLargeDeps = activeDeps.filter { $0.exists && $0.tooLargeForInline && !completedDepPaths.contains($0.path) }

        return VStack(spacing: 8) {
            // Top bar
            HStack(spacing: 6) {
                OrbisIconButton(
                    symbol: "arrow.left",
                    label: previewHistoryStack.isEmpty ? L10n.tr("返回目录") : L10n.tr("返回上一文件"),
                    compact: true
                ) {
                    feedbackMessage = nil
                    quickAskExpanded = false
                    if let previousPath = previewHistoryStack.popLast() {
                        resetPreviewLocalState()
                        connection.readSharedWorkspaceFile(path: previousPath)
                    } else {
                        resetPreviewLocalState()
                        connection.clearSharedWorkspacePreview()
                    }
                }
                .accessibilityIdentifier("sw-preview-back")

                VStack(alignment: .leading, spacing: 2) {
                    FileNameText(name: file.name)
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    Text(metaLine)
                        .font(.orbisCaption(mono: true).monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)

                if supportsDependencies {
                    if connection.sharedWorkspaceDependenciesLoading {
                        ProgressView()
                            .controlSize(.mini)
                            .accessibilityLabel(L10n.tr("扫描依赖中…"))
                    } else if !activeDeps.isEmpty {
                        Button {
                            dependencySheetOpen = true
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "link")
                                    .font(.system(size: 12, weight: .semibold))
                                Text(L10n.tr("依赖 ({0})", activeDeps.count))
                                    .font(.orbisCaption(.semibold).monospacedDigit())
                                    .lineLimit(1)
                            }
                            .foregroundStyle(accent)
                            .padding(.horizontal, 10)
                            .frame(minHeight: 34)
                        }
                        .buttonStyle(NeuButtonStyle(radius: 12))
                        .accessibilityIdentifier("sw-deps-chip")
                    }
                }

                if file.previewKind == "html" && (file.encoding == "utf8" || effectiveData != nil) {
                    OrbisIconButton(
                        symbol: htmlRendered ? "chevron.left.forwardslash.chevron.right" : "globe",
                        label: htmlRendered ? L10n.tr("查看源码") : L10n.tr("渲染预览"),
                        tint: accent,
                        compact: true
                    ) {
                        htmlRendered.toggle()
                    }
                    .accessibilityIdentifier("sw-html-mode-toggle")
                } else if file.isMarkdown && (file.encoding == "utf8" || effectiveData != nil) {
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
                } else if file.encoding == "utf8" && !(file.previewKind == "html" && htmlRendered) {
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

            // Inline Large-Dependency Bar for HTML / Markdown
            if !unloadedLargeDeps.isEmpty {
                let downloadingLarge = unloadedLargeDeps.contains { dep in
                    transfers.currentTasks.contains {
                        $0.direction == "download" && $0.sourcePath == dep.path &&
                            ["queued", "downloading", "verifying"].contains($0.status)
                    }
                }
                HStack(spacing: 10) {
                    Image(systemName: "tray.and.arrow.down")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(accent)
                    Text(downloadingLarge ? L10n.tr("下载依赖中…") : L10n.tr("含 {0} 个较大依赖", unloadedLargeDeps.count))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if downloadingLarge {
                        ProgressView().controlSize(.mini)
                    } else {
                        Button {
                            loadAllDependencies(deps: activeDeps)
                        } label: {
                            Text(L10n.tr("加载全部依赖"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(accent)
                                .padding(.horizontal, 10)
                                .frame(minHeight: 32)
                        }
                        .buttonStyle(NeuButtonStyle(radius: 10))
                        .accessibilityIdentifier("sw-load-all-deps-inline")
                    }
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 42)
                .neuSurface(inset: true, radius: 12, intensity: 0.45, concentric: false)
                .padding(.horizontal, 16)
            }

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
                    .padding(.horizontal, 16)
                } else if file.previewKind == "pdf", let data = effectiveData {
                    SharedWorkspacePDFView(data: data)
                        .padding(8)
                        .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.65, concentric: false)
                        .padding(.horizontal, 16)
                } else if file.previewKind == "html", htmlRendered, let htmlData = effectiveData {
                    WorkspaceHTMLPreviewView(
                        connection: connection,
                        file: file,
                        htmlData: htmlData,
                        reloadToken: htmlReloadToken
                    )
                    .clipShape(RoundedRectangle(cornerRadius: OrbisRadius.card, style: .continuous))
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
                                    .environment(\.workspaceMarkdownContext, WorkspaceMarkdownContext(
                                        connection: connection,
                                        baseFilePath: file.path,
                                        reloadToken: htmlReloadToken,
                                        onOpenLink: { resolvedPath in
                                            navigateFromPreview(fromPath: file.path, toPath: resolvedPath)
                                        }
                                    ))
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
            .task(id: "\(file.path)\u{0000}\(file.previewKind)\u{0000}\(file.isMarkdown)") {
                if supportsDependencies {
                    connection.scanSharedWorkspaceDependencies(path: file.path)
                } else {
                    connection.clearSharedWorkspaceDependencies()
                }
            }
            .onChange(of: completedDepPaths) { oldCompleted, newCompleted in
                let added = newCompleted.subtracting(oldCompleted)
                guard !added.isEmpty else { return }
                let depPathSet = Set(activeDeps.map(\.path))
                if !added.isDisjoint(with: depPathSet) || !added.isDisjoint(with: pendingReloadDepPaths) {
                    pendingReloadDepPaths.subtract(added)
                    htmlReloadToken = UUID()
                    showTransientFeedback(L10n.tr("依赖已加载"))
                }
            }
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

            // Universal Sibling Switcher for ALL previewable files
            if let idx = currentIdx, siblingPreviewable.count > 1 {
                HStack(spacing: 10) {
                    OrbisTextButton(title: L10n.tr("上一项"), symbol: "chevron.left") {
                        switchToSibling(siblingPreviewable[idx - 1])
                    }
                    .disabled(idx <= 0)
                    .accessibilityIdentifier("sw-sibling-prev")

                    Text("\(idx + 1) / \(siblingPreviewable.count)")
                        .font(.orbisCaption(mono: true).monospacedDigit())
                        .foregroundStyle(palette.secondary)
                        .frame(minWidth: 44)

                    OrbisTextButton(title: L10n.tr("下一项"), symbol: "chevron.right") {
                        switchToSibling(siblingPreviewable[idx + 1])
                    }
                    .disabled(idx >= siblingPreviewable.count - 1)
                    .accessibilityIdentifier("sw-sibling-next")
                }
                .padding(.horizontal, 16)
            }

            // Bottom Lightweight Quick-Chat Dock ("围绕此文件提问")
            VStack(spacing: 10) {
                if quickAskExpanded, onQuickAsk != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            FileNameText(name: "@\(file.name)")
                                .font(.orbisCaption(.semibold, mono: true))
                                .foregroundStyle(accent)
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
                } else if isStageContext {
                    let isDownloading = downloadTask?.status == "running" || downloadTask?.status == "queued"
                    let isDownloaded = downloadTask?.status == "completed" && !(downloadTask?.localPath ?? "").isEmpty
                    let downloadTitle: String = {
                        if isDownloading { return L10n.tr("正在下载") }
                        if isDownloaded { return L10n.tr("已下载") }
                        return L10n.tr("下载到手机")
                    }()
                    HStack(spacing: 8) {
                        OrbisTextButton(
                            title: downloadTitle,
                            symbol: "arrow.down.to.line",
                            tint: accent
                        ) {
                            switch triggerSharedWorkspacePathDownload(
                                path: fullHostPath,
                                name: file.name,
                                transfers: transfers
                            ) {
                            case .queued:
                                showTransientFeedback(L10n.tr("已加入下载队列"))
                            case .alreadyInProgress:
                                showTransientFeedback(L10n.tr("正在下载"))
                            case .unavailable(let message):
                                showTransientFeedback(message)
                            }
                        }
                        .frame(maxWidth: .infinity)
                        .disabled(fullHostPath.isEmpty || isDownloading)
                        .accessibilityIdentifier("sw-stage-preview-download")

                        OrbisTextButton(title: L10n.tr("复制路径")) {
                            copyHostPathToPasteboard(fullHostPath)
                        }
                        .disabled(fullHostPath.isEmpty)
                        .accessibilityIdentifier("sw-stage-preview-copy-path")

                        if !isDockedSplit {
                            OrbisTextButton(
                                title: L10n.tr("回窗口"),
                                tint: accent,
                                fill: true,
                                action: onClose
                            )
                            .accessibilityIdentifier("sw-stage-preview-close")
                        }
                    }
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

                        if let onInsertReference {
                            OrbisTextButton(title: L10n.tr("引用")) {
                                onInsertReference(file.path)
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

    private func copyHostPathToPasteboard(_ path: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = path
        #endif
        showTransientFeedback(L10n.tr("已复制路径"))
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
            if path == currentPath && !reducedMotion && visualActive {
                starPopScale = 1.09
                starPopRotation = -6
                withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) {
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
            if path == currentPath && !reducedMotion && visualActive {
                starPopScale = 0.95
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

private struct WorkspaceHTMLPreviewView: View {
    let connection: HostConnection
    let file: SharedWorkspaceFileContentUi
    let htmlData: Data
    let reloadToken: UUID
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var policy: WKContentRuleList?
    @State private var painted = false
    @State private var failed = false
    @State private var pageId = UUID()

    var body: some View {
        ZStack {
            if let policy, !failed {
                let virtualEntryPath = workspaceVirtualWebPath(for: file.path)
                let entry = ChatFilePreview.WebResource(
                    path: virtualEntryPath,
                    mimeType: file.mimeType ?? "text/html; charset=utf-8",
                    body: htmlData,
                    sha256: file.sha256 ?? ""
                )
                PreviewWebSurface(
                    page: pageId,
                    entry: entry,
                    resources: { resourcePath, done in
                        let rel = resourcePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                        if rel == virtualEntryPath || rel == file.name {
                            done(entry)
                            return
                        }
                        guard !rel.isEmpty else {
                            done(nil)
                            return
                        }
                        let resolved = workspaceHostPath(fromVirtualWebPath: resourcePath, baseHostPath: file.path)
                        connection.fetchSharedWorkspaceResource(path: resolved) { result in
                            switch result {
                            case .loaded(let data, let mime):
                                done(ChatFilePreview.WebResource(
                                    path: rel,
                                    mimeType: mime ?? inferredSharedWorkspaceMimeType(for: resolved),
                                    body: data,
                                    sha256: ""
                                ))
                            case .tooLarge, .failed:
                                // Fallback when WebKit clamps `../` at the scheme origin root: match scanned dependencies.
                                let normRel = normalizeOfflineSourcePath(rel)
                                let suffix = "/" + normRel
                                if let dep = connection.sharedWorkspaceDependencies.first(where: {
                                    $0.exists && ($0.path.hasSuffix("/" + rel) || normalizeOfflineSourcePath($0.path).hasSuffix(suffix)) && $0.path != resolved
                                }) {
                                    connection.fetchSharedWorkspaceResource(path: dep.path) { fallbackResult in
                                        if case .loaded(let data, let mime) = fallbackResult {
                                            done(ChatFilePreview.WebResource(
                                                path: rel,
                                                mimeType: mime ?? inferredSharedWorkspaceMimeType(for: dep.path),
                                                body: data,
                                                sha256: ""
                                            ))
                                        } else {
                                            done(nil)
                                        }
                                    }
                                } else {
                                    done(nil)
                                }
                            }
                        }
                    },
                    policy: policy,
                    interactive: true,
                    admitted: { true },
                    painted: { painted = true },
                    captured: { _ in },
                    failed: { failed = true }
                )
                .id("\(file.path)\u{0000}\(reloadToken)\u{0000}\(pageId)")
                .opacity(painted ? 1 : 0)
            }
            if failed {
                OrbisEmptyState(symbol: "globe", title: L10n.tr("文件暂无法预览"))
            } else if !painted {
                ProgressView()
                    .accessibilityLabel(L10n.tr("正在加载预览"))
            }
        }
        .orbisContentOwnsHorizontalDrag(true)
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: painted)
        .task {
            do {
                policy = try await PreviewWebSurface.compilePolicy()
            } catch {
                failed = true
            }
        }
        .onChange(of: file.path) { _, _ in
            painted = false
            failed = false
            pageId = UUID()
        }
        .onChange(of: reloadToken) { _, _ in
            painted = false
            failed = false
            pageId = UUID()
        }
    }
}

private struct WorkspaceDependencySheetView: View {
    let file: SharedWorkspaceFileContentUi
    let dependencies: [SharedWorkspaceDependencyUi]
    let totalBytes: Int64
    let loading: Bool
    let cachedPaths: Set<String>
    let exporting: Bool
    @ObservedObject var transfers: FileTransfers
    let accent: Color
    let onLoadAll: () -> Void
    let onDownloadFileAndDeps: () -> Void
    let onExportStandaloneHTML: (() -> Void)?
    let onExportZip: (() -> Void)?
    let onOpenDependency: (SharedWorkspaceDependencyUi) -> Void
    let onClose: () -> Void

    @Environment(\.colorScheme) private var scheme
    private var palette: OrbisPalette { OrbisPalette(scheme) }

    var body: some View {
        let existingDeps = dependencies.filter(\.exists)
        let existingCount = existingDeps.count
        let missingCount = dependencies.count - existingCount
        let completedPaths = Set(
            transfers.currentTasks
                .filter { $0.direction == "download" && $0.status == "completed" }
                .compactMap(\.sourcePath)
        )
        let hasUnloadedDeps = existingDeps.contains { dep in
            (dep.tooLargeForInline && !completedPaths.contains(dep.path))
                || (!dep.tooLargeForInline && !completedPaths.contains(dep.path) && !cachedPaths.contains(dep.path))
        }
        let allDownloaded = !existingDeps.isEmpty
            && completedPaths.contains(file.path)
            && existingDeps.allSatisfy { completedPaths.contains($0.path) }

        VStack(spacing: 12) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.tr("本地依赖"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    HStack(spacing: 8) {
                        Text(L10n.tr("共 {0} 项 · {1}", dependencies.count, formatSharedFileSize(totalBytes)))
                            .font(.orbisCaption().monospacedDigit())
                            .foregroundStyle(palette.secondary)
                        if missingCount > 0 {
                            Text(L10n.tr("{0} 个文件缺失", missingCount))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(palette.error)
                        }
                    }
                }
                Spacer(minLength: 4)
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true, action: onClose)
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)

            if existingCount > 0 {
                if allDownloaded {
                    VStack(spacing: 8) {
                        HStack(spacing: 6) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(accent)
                            Text(L10n.tr("已全部下载"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)
                            Spacer(minLength: 0)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("sw-deps-all-downloaded")

                        if exporting {
                            HStack(spacing: 8) {
                                ProgressView().controlSize(.small)
                                Text(L10n.tr("正在打包导出…"))
                                    .font(.orbisLabel(.medium))
                                    .foregroundStyle(palette.secondary)
                            }
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.45, concentric: false)
                        } else if onExportStandaloneHTML != nil || onExportZip != nil {
                            HStack(spacing: 10) {
                                if file.previewKind == "html", let onExportStandaloneHTML {
                                    OrbisTextButton(
                                        title: L10n.tr("导出单文件 HTML"),
                                        symbol: "doc.richtext",
                                        tint: accent,
                                        fill: true,
                                        action: onExportStandaloneHTML
                                    )
                                    .accessibilityIdentifier("sw-deps-export-standalone-html")
                                }
                                if let onExportZip {
                                    OrbisTextButton(
                                        title: L10n.tr("打包分享 (.zip)"),
                                        symbol: "doc.zipper",
                                        tint: accent,
                                        fill: true,
                                        action: onExportZip
                                    )
                                    .accessibilityIdentifier("sw-deps-export-zip")
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                } else {
                    HStack(spacing: 10) {
                        if hasUnloadedDeps {
                            OrbisTextButton(
                                title: L10n.tr("加载全部依赖"),
                                symbol: "arrow.clockwise",
                                tint: accent,
                                fill: true,
                                action: onLoadAll
                            )
                            .accessibilityIdentifier("sw-deps-load-all")
                        }

                        OrbisTextButton(
                            title: L10n.tr("下载文件及依赖"),
                            symbol: "arrow.down.to.line",
                            tint: accent,
                            fill: true,
                            action: onDownloadFileAndDeps
                        )
                        .accessibilityIdentifier("sw-deps-download-all")
                    }
                    .padding(.horizontal, 16)
                }
            }

            if loading {
                VStack(spacing: 10) {
                    ProgressView()
                    Text(L10n.tr("扫描依赖中…"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if dependencies.isEmpty {
                OrbisEmptyState(symbol: "link", title: L10n.tr("无本地依赖"))
            } else {
                ScrollView {
                    LazyVStack(spacing: 8) {
                        ForEach(dependencies) { dep in
                            let isCompleted = completedPaths.contains(dep.path)
                            Button {
                                if dep.exists {
                                    onOpenDependency(dep)
                                }
                            } label: {
                                HStack(spacing: 10) {
                                    Text(sharedWorkspaceDependencyKindLabel(dep.kind))
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(dep.exists ? accent : palette.error)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .background(palette.lift, in: Capsule())

                                    VStack(alignment: .leading, spacing: 2) {
                                        FileNameText(name: dep.name)
                                            .font(.orbisLabel(.semibold))
                                            .foregroundStyle(dep.exists ? palette.text : palette.secondary)
                                        FileNameText(name: dep.reference)
                                            .font(.orbisCaption(mono: true))
                                            .foregroundStyle(palette.secondary)
                                    }

                                    Spacer(minLength: 4)

                                    if !dep.exists {
                                        Text(L10n.tr("文件缺失"))
                                            .font(.orbisCaption(.medium))
                                            .foregroundStyle(palette.error)
                                    } else {
                                        HStack(spacing: 6) {
                                            if isCompleted {
                                                Image(systemName: "checkmark.circle.fill")
                                                    .font(.system(size: 13))
                                                    .foregroundStyle(accent)
                                            }
                                            Text(formatSharedFileSize(dep.sizeBytes))
                                                .font(.orbisCaption(mono: true).monospacedDigit())
                                                .foregroundStyle(palette.secondary)
                                            Image(systemName: "chevron.right")
                                                .font(.system(size: 11, weight: .semibold))
                                                .foregroundStyle(palette.faint)
                                        }
                                    }
                                }
                                .padding(.horizontal, 12)
                                .frame(minHeight: 52)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(!dep.exists)
                            .neuSurface(inset: !dep.exists, radius: 12, intensity: 0.45, concentric: false)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 20)
                }
            }
        }
        .background(palette.base.ignoresSafeArea())
    }
}

#endif
