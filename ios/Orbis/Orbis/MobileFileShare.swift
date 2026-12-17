import Foundation

// FILE-SHARE-01: only whole original files leave the app. The on-demand cap does not
// apply to files the user has already downloaded. No share-only copy becomes a download record.
enum MobileFileShareError: LocalizedError {
    case unavailable, missingDownload, tooLarge, offline, preparationFailed

    var errorDescription: String? {
        switch self {
        case .unavailable, .preparationFailed: L10n.tr("无法分享此文件")
        case .missingDownload: L10n.tr("本机文件已不存在，请重新下载")
        case .tooLarge: L10n.tr("文件过大，请先下载到手机再分享")
        case .offline: L10n.tr("连接电脑后可下载文件。")
        }
    }
}

enum MobileFileShare {
    static let maximumDownloadBytes: Int64 = 128 * 1024 * 1024
    static let commandPrefix = "workspace-share:"
    static var cacheRoot: URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("file-shares", isDirectory: true)
    }

    static func canShare(_ entry: SharedWorkspaceEntryUi) -> Bool {
        entry.kind == "file" && !entry.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    static func safeName(_ raw: String) -> String {
        let cleaned = String(raw.unicodeScalars.map {
            CharacterSet.controlCharacters.contains($0) || $0 == "/" || $0 == "\\" ? "_" : Character($0)
        })
        guard !cleaned.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              cleaned != ".", cleaned != ".." else { return "file" }
        // Leave room for multibyte names while retaining the final extension.
        guard cleaned.utf8.count > 240 else { return cleaned }
        let ext = (cleaned as NSString).pathExtension
        let suffix = !ext.isEmpty && ext.utf8.count <= 40 ? "." + ext : ""
        var stem = String(cleaned.prefix(240))
        while stem.utf8.count + suffix.utf8.count > 240 { stem.removeLast() }
        return stem + suffix
    }

    @MainActor
    static func prepareWorkspace(
        _ entry: SharedWorkspaceEntryUi,
        transfers: FileTransfers,
        cachedBytes: Data?,
        root: URL = cacheRoot
    ) async throws -> URL {
        guard canShare(entry) else { throw MobileFileShareError.unavailable }
        let path = entry.path.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = targetURL(name: entry.name, root: root)
        let owner = transfers.hostKey
        do {
            await MobileFileShareDisk.shared.prune(root)
            guard transfers.hostKey == owner else { throw CancellationError() }
            for task in transfers.currentTasks where task.sourcePath == path && task.size == entry.sizeBytes {
                guard let localPath = transfers.completedLocalDownload(task.id)?.localPath else { continue }
                if try await MobileFileShareDisk.shared.stageDownload(localPath, size: task.size, at: target) {
                    try Task.checkCancellation()
                    guard transfers.hostKey == owner else { throw CancellationError() }
                    return target
                }
            }
            if let cachedBytes, Int64(cachedBytes.count) == entry.sizeBytes {
                try await MobileFileShareDisk.shared.write(cachedBytes, to: target)
            } else {
                guard entry.sizeBytes <= maximumDownloadBytes else { throw MobileFileShareError.tooLarge }
                try await transfers.downloadForSharing(path: path, destination: target)
            }
            try Task.checkCancellation()
            guard transfers.hostKey == owner else { throw CancellationError() }
            return target
        } catch {
            await discard(target)
            throw error
        }
    }

    static func prepareDownload(_ task: FileTransfer?, root: URL = cacheRoot) async throws -> URL {
        guard let task, task.direction == "download", task.status == "completed", let path = task.localPath else {
            throw MobileFileShareError.missingDownload
        }
        let target = targetURL(name: task.name, root: root)
        do {
            await MobileFileShareDisk.shared.prune(root)
            guard try await MobileFileShareDisk.shared.stageDownload(path, size: task.size, at: target) else {
                throw MobileFileShareError.missingDownload
            }
            try Task.checkCancellation()
            return target
        } catch {
            await discard(target)
            throw error
        }
    }

    private static func targetURL(name: String, root: URL) -> URL {
        root.appendingPathComponent(UUID().uuidString, isDirectory: true)
            .appendingPathComponent("payload", isDirectory: true).appendingPathComponent(safeName(name))
    }

    static func discard(_ file: URL) async {
        await MobileFileShareDisk.shared.remove(file.deletingLastPathComponent().deletingLastPathComponent())
    }
}

private actor MobileFileShareDisk {
    static let shared = MobileFileShareDisk()
    private let fm = FileManager.default

    func stageDownload(_ source: String, size: Int64, at target: URL) throws -> Bool {
        try Task.checkCancellation()
        let url = URL(fileURLWithPath: source)
        guard let info = try? fm.attributesOfItem(atPath: source),
              info[.type] as? FileAttributeType == .typeRegular,
              (info[.size] as? NSNumber)?.int64Value == size else { return false }
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        // Use the already-downloaded inode when possible, but preserve the original display name
        // (ordinary downloads have a transfer prefix) and survive deletion of the download row.
        do { try fm.linkItem(at: url, to: target) }
        catch { try fm.copyItem(at: url, to: target) }
        return true
    }

    func write(_ data: Data, to target: URL) throws {
        try Task.checkCancellation()
        try fm.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: target, options: .atomic)
    }

    func remove(_ directory: URL) { try? fm.removeItem(at: directory) }

    func prune(_ root: URL) {
        // Share extensions may open the file asynchronously, so do not remove it on chooser dismissal.
        let cutoff = Date().addingTimeInterval(-24 * 60 * 60)
        let directories = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for directory in directories where UUID(uuidString: directory.lastPathComponent) != nil {
            if let date = (try? directory.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
               date < cutoff { remove(directory) }
        }
    }
}
