import SwiftUI
import UIKit

let hostSharedWorkspaceFeature = "host.shared-workspace.v1"

func readyAdmitsSharedWorkspace(_ ready: [String: Any]) -> Bool {
    (ready["hostFeatures"] as? [String] ?? []).contains(hostSharedWorkspaceFeature)
}

struct SharedWorkspaceRootUi: Identifiable, Equatable {
    let id: String
    let name: String
    let path: String
    let readOnly: Bool
    let available: Bool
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
}

struct SharedWorkspaceFileContentUi: Equatable {
    let rootId: String
    let relPath: String
    let name: String
    let mimeType: String?
    let previewKind: String
    let sizeBytes: Int64
    let modifiedAtMs: Int64
    let encoding: String // "utf8" | "base64"
    let content: String
    let sha256: String?

    var decodedData: Data? {
        if encoding == "base64" {
            return Data(base64Encoded: content)
        }
        return content.data(using: .utf8)
    }
}

private func swInt64(_ any: Any?, default def: Int64 = 0) -> Int64 {
    if let v = any as? Int64 { return v }
    if let v = any as? Int { return Int64(v) }
    if let v = any as? NSNumber { return v.int64Value }
    if let v = any as? Double, v.isFinite { return Int64(v) }
    return def
}

private func swInt(_ any: Any?) -> Int? {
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

func buildSharedWorkspaceListMessage(protocolVersion: Int, requestId: String, rootId: String, relPath: String) -> [String: Any] {
    [
        "type": "host.shared_workspace.list",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
    ]
}

func buildSharedWorkspaceReadFileMessage(protocolVersion: Int, requestId: String, rootId: String, relPath: String) -> [String: Any] {
    [
        "type": "host.shared_workspace.read_file",
        "protocolVersion": protocolVersion,
        "requestId": requestId,
        "rootId": rootId,
        "relPath": relPath,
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
            itemCount: swInt(item["itemCount"])
        )
    }
}

func parseSharedWorkspaceFileContent(_ raw: [String: Any]) -> SharedWorkspaceFileContentUi? {
    guard let ok = raw["ok"] as? Bool, ok,
          let rootId = raw["rootId"] as? String,
          let relPath = raw["relPath"] as? String,
          let encoding = raw["encoding"] as? String,
          let content = raw["content"] as? String else { return nil }
    let name = (raw["name"] as? String) ?? (relPath.split(separator: "/").last.map(String.init) ?? relPath)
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
        sha256: raw["sha256"] as? String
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

/// Three-state Shared File Workspace Sheet (medium half-screen <-> large full-screen + immersive preview & quick-chat).
struct SharedWorkspaceSheetView: View {
    @ObservedObject var store: OrbisStore
    @Binding var selectedDetent: PresentationDetent
    let onQuickAsk: (String) -> Void
    let onClose: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAccent) private var envAccent
    @State private var searchText = ""
    @State private var isGridView = true
    @State private var quickAskExpanded = false
    @State private var quickAskText = ""
    @State private var imageZoom: CGFloat = 1.0
    @State private var feedbackMessage: String?

    private var palette: OrbisPalette { OrbisPalette(scheme) }
    private var accent: Color { envAccent ?? palette.accent }

    private var filteredEntries: [SharedWorkspaceEntryUi] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return store.sharedWorkspaceEntries }
        return store.sharedWorkspaceEntries.filter { $0.name.lowercased().contains(q) }
    }

    private var activeRoot: SharedWorkspaceRootUi? {
        store.sharedWorkspaceRoots.first(where: { $0.id == store.sharedWorkspaceCurrentRootId })
            ?? store.sharedWorkspaceRoots.first
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            palette.base.ignoresSafeArea()

            if let file = store.sharedWorkspacePreviewFile {
                previewView(file: file)
            } else {
                browserView
            }

            if let msg = feedbackMessage {
                Text(msg)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.text)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(palette.lift, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .padding(.bottom, 24)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .onAppear {
            store.refreshSharedWorkspaceRoots()
        }
    }

    private var browserView: some View {
        VStack(spacing: 12) {
            // Header
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.tr("共享工作区"))
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(palette.text)
                    Text(L10n.tr("电脑已授权的共享文件夹"))
                        .font(.system(size: 12))
                        .foregroundStyle(palette.secondary)
                }
                Spacer()
                Button {
                    withAnimation(.easeInOut(duration: 0.22)) {
                        selectedDetent = selectedDetent == .large ? .medium : .large
                    }
                } label: {
                    Image(systemName: selectedDetent == .large ? "chevron.down" : "chevron.up")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(palette.text)
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel(selectedDetent == .large ? L10n.tr("收起为半屏") : L10n.tr("展开全屏"))

                Button(action: onClose) {
                    Image(systemName: "xmark")
                        .font(.system(size: 16, weight: .medium))
                        .foregroundStyle(palette.text)
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel(L10n.tr("关闭"))
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)

            // Root Switcher
            if !store.sharedWorkspaceRoots.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(store.sharedWorkspaceRoots) { root in
                            let selected = root.id == activeRoot?.id
                            Button {
                                store.listSharedWorkspace(rootId: root.id, relPath: "")
                            } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "folder")
                                        .font(.system(size: 14))
                                    Text(root.name)
                                        .font(.system(size: 13, weight: selected ? .semibold : .regular))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(selected ? accent : palette.secondary)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 36)
                                .background(selected ? palette.base : palette.lift, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(selected ? accent.opacity(0.35) : .clear, lineWidth: 1)
                                )
                            }
                            .frame(minHeight: 48)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            // Breadcrumb + View Mode Toggle
            if let root = activeRoot {
                HStack(spacing: 8) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            Button(root.name) {
                                store.listSharedWorkspace(rootId: root.id, relPath: "")
                            }
                            .font(.system(size: 12, weight: store.sharedWorkspaceCurrentRelPath.isEmpty ? .semibold : .regular, design: .monospaced))
                            .foregroundStyle(store.sharedWorkspaceCurrentRelPath.isEmpty ? palette.text : palette.secondary)

                            let segments = store.sharedWorkspaceCurrentRelPath.split(separator: "/").map(String.init)
                            ForEach(Array(segments.enumerated()), id: \.offset) { idx, seg in
                                Text("/")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(palette.faint)
                                let isLast = idx == segments.count - 1
                                let targetRel = segments.prefix(idx + 1).joined(separator: "/")
                                Button(seg) {
                                    store.listSharedWorkspace(rootId: root.id, relPath: targetRel)
                                }
                                .font(.system(size: 12, weight: isLast ? .semibold : .regular, design: .monospaced))
                                .foregroundStyle(isLast ? palette.text : palette.secondary)
                            }
                        }
                    }

                    Button {
                        isGridView.toggle()
                    } label: {
                        Image(systemName: isGridView ? "list.bullet" : "square.grid.2x2")
                            .font(.system(size: 16))
                            .foregroundStyle(palette.secondary)
                            .frame(width: 48, height: 48)
                    }
                    .accessibilityLabel(isGridView ? L10n.tr("切换为列表") : L10n.tr("切换为网格"))
                }
                .padding(.horizontal, 16)
            }

            if selectedDetent == .large {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(palette.secondary)
                    TextField(L10n.tr("搜索当前目录文件"), text: $searchText)
                        .font(.system(size: 14))
                        .foregroundStyle(palette.text)
                }
                .padding(.horizontal, 12)
                .frame(height: 44)
                .background(palette.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .padding(.horizontal, 16)
            }

            // Content Area
            if let err = store.sharedWorkspaceError, !err.isEmpty {
                VStack(spacing: 8) {
                    Text(err)
                        .font(.system(size: 13))
                        .foregroundStyle(palette.error)
                    Button(L10n.tr("重试")) {
                        store.refreshSharedWorkspaceRoots()
                    }
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(accent)
                    .frame(minHeight: 48)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.sharedWorkspaceLoading && store.sharedWorkspaceEntries.isEmpty {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.sharedWorkspaceRoots.isEmpty {
                VStack(spacing: 8) {
                    Text(L10n.tr("电脑尚未添加共享文件夹"))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.text)
                    Text(L10n.tr("请在电脑端 Orbis 的「工作区」页面添加要共享的文件夹"))
                        .font(.system(size: 13))
                        .foregroundStyle(palette.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if filteredEntries.isEmpty {
                Text(L10n.tr("当前目录没有文件"))
                    .font(.system(size: 13))
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    if isGridView {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 12), GridItem(.flexible(), spacing: 12)], spacing: 12) {
                            ForEach(filteredEntries) { entry in
                                gridCard(entry: entry)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 20)
                    } else {
                        LazyVStack(spacing: 8) {
                            ForEach(filteredEntries) { entry in
                                listRow(entry: entry)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 20)
                    }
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
        case "text": return "doc.text"
        default: return "doc"
        }
    }

    private func gridCard(entry: SharedWorkspaceEntryUi) -> some View {
        Button {
            handleEntryTap(entry)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                ZStack {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(palette.base)
                        .frame(height: 76)
                    Image(systemName: entryIconName(entry))
                        .font(.system(size: 26))
                        .foregroundStyle(entry.isDirectory ? accent : palette.secondary)
                }
                Text(entry.name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Text(entry.isDirectory ? L10n.tr("文件夹") : formatSharedFileSize(entry.sizeBytes))
                    .font(.system(size: 12))
                    .monospacedDigit()
                    .foregroundStyle(palette.secondary)
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(palette.lift, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func listRow(entry: SharedWorkspaceEntryUi) -> some View {
        Button {
            handleEntryTap(entry)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: entryIconName(entry))
                    .font(.system(size: 18))
                    .foregroundStyle(entry.isDirectory ? accent : palette.secondary)
                    .frame(width: 36, height: 36)
                    .background(palette.base, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.name)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(entry.isDirectory ? L10n.tr("文件夹") : formatSharedFileSize(entry.sizeBytes))
                        .font(.system(size: 12))
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
                Spacer()
                if entry.isDirectory {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 13))
                        .foregroundStyle(palette.secondary)
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 56)
            .background(palette.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func handleEntryTap(_ entry: SharedWorkspaceEntryUi) {
        guard let root = activeRoot else { return }
        if entry.isDirectory {
            store.listSharedWorkspace(rootId: root.id, relPath: entry.relPath)
        } else {
            selectedDetent = .large
            imageZoom = 1.0
            store.readSharedWorkspaceFile(rootId: root.id, relPath: entry.relPath)
        }
    }

    private func previewView(file: SharedWorkspaceFileContentUi) -> some View {
        let siblingImages = store.sharedWorkspaceEntries.filter { !$0.isDirectory && $0.previewKind == "image" }
        let currentIdx = siblingImages.firstIndex(where: { $0.relPath == file.relPath })

        return VStack(spacing: 0) {
            // Top bar
            HStack(spacing: 8) {
                Button {
                    store.clearSharedWorkspacePreview()
                    quickAskExpanded = false
                } label: {
                    Image(systemName: "arrow.left")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(palette.text)
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel(L10n.tr("返回目录"))

                VStack(alignment: .leading, spacing: 2) {
                    Text(file.name)
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(formatSharedFileSize(file.sizeBytes))
                        .font(.system(size: 12, design: .monospaced))
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
                Spacer()

                if file.previewKind == "image", let data = file.decodedData, let uiImg = UIImage(data: data) {
                    Button {
                        UIImageWriteToSavedPhotosAlbum(uiImg, nil, nil, nil)
                        showTransientFeedback(L10n.tr("已保存到相册"))
                    } label: {
                        Image(systemName: "arrow.down.to.line")
                            .font(.system(size: 17))
                            .foregroundStyle(accent)
                            .frame(width: 48, height: 48)
                    }
                    .accessibilityLabel(L10n.tr("保存到相册"))
                } else if file.encoding == "utf8" {
                    Button {
                        UIPasteboard.general.string = file.content
                        showTransientFeedback(L10n.tr("已复制内容"))
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 16))
                            .foregroundStyle(accent)
                            .frame(width: 48, height: 48)
                    }
                    .accessibilityLabel(L10n.tr("复制"))
                }
            }
            .padding(.horizontal, 8)
            .padding(.top, 8)

            // Preview Body
            Group {
                if store.sharedWorkspacePreviewLoading {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if file.previewKind == "image", let data = file.decodedData, let uiImg = UIImage(data: data) {
                    VStack(spacing: 12) {
                        ScrollView([.horizontal, .vertical]) {
                            Image(uiImage: uiImg)
                                .resizable()
                                .scaledToFit()
                                .scaleEffect(imageZoom)
                                .frame(maxWidth: .infinity)
                                .onTapGesture {
                                    withAnimation(.easeInOut(duration: 0.2)) {
                                        imageZoom = imageZoom > 1.0 ? 1.0 : 1.75
                                    }
                                }
                        }
                        .padding(12)
                        .background(palette.lift, in: RoundedRectangle(cornerRadius: 20, style: .continuous))

                        if let idx = currentIdx, siblingImages.count > 1 {
                            HStack(spacing: 12) {
                                Button(L10n.tr("上一张")) {
                                    let prev = siblingImages[idx - 1]
                                    imageZoom = 1.0
                                    store.readSharedWorkspaceFile(rootId: file.rootId, relPath: prev.relPath)
                                }
                                .disabled(idx <= 0)
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(idx > 0 ? palette.text : palette.faint)
                                .frame(minHeight: 44)

                                Text("\(idx + 1) / \(siblingImages.count)")
                                    .font(.system(size: 12, design: .monospaced))
                                    .monospacedDigit()
                                    .foregroundStyle(palette.secondary)

                                Button(L10n.tr("下一张")) {
                                    let next = siblingImages[idx + 1]
                                    imageZoom = 1.0
                                    store.readSharedWorkspaceFile(rootId: file.rootId, relPath: next.relPath)
                                }
                                .disabled(idx >= siblingImages.count - 1)
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(idx < siblingImages.count - 1 ? palette.text : palette.faint)
                                .frame(minHeight: 44)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                } else if file.encoding == "utf8" {
                    ScrollView {
                        Text(file.content)
                            .font(.system(size: 13, design: .monospaced))
                            .foregroundStyle(palette.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                    }
                    .background(palette.lift, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                } else {
                    VStack(spacing: 8) {
                        Image(systemName: "doc")
                            .font(.system(size: 32))
                            .foregroundStyle(palette.secondary)
                        Text(L10n.tr("暂不支持直接预览此文件类型"))
                            .font(.system(size: 14))
                            .foregroundStyle(palette.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }

            // Bottom Lightweight Quick-Chat Bar ("围绕此文件提问")
            VStack(spacing: 10) {
                if quickAskExpanded {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("@\(file.relPath)")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                .foregroundStyle(accent)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            Button(L10n.tr("收起")) {
                                withAnimation(.easeOut(duration: 0.18)) { quickAskExpanded = false }
                            }
                            .font(.system(size: 12))
                            .foregroundStyle(palette.secondary)
                        }

                        HStack(spacing: 8) {
                            TextField(L10n.tr("围绕此文件提问，直接发回当前对话"), text: $quickAskText)
                                .font(.system(size: 14))
                                .foregroundStyle(palette.text)
                                .padding(.horizontal, 12)
                                .frame(height: 46)
                                .background(palette.base, in: RoundedRectangle(cornerRadius: 14, style: .continuous))

                            Button {
                                let trimmed = quickAskText.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !trimmed.isEmpty else { return }
                                let rootName = activeRoot?.name ?? ""
                                let fullRef = rootName.isEmpty ? file.relPath : "\(rootName)/\(file.relPath)"
                                onQuickAsk("[\(fullRef)] \(trimmed)")
                                quickAskText = ""
                                quickAskExpanded = false
                                showTransientFeedback(L10n.tr("已发送到当前对话"))
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(accent)
                                    .frame(width: 48, height: 48)
                            }
                            .accessibilityLabel(L10n.tr("发送"))
                        }
                    }
                    .padding(14)
                    .background(palette.lift, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                } else {
                    HStack(spacing: 10) {
                        Button {
                            withAnimation(.easeOut(duration: 0.2)) { quickAskExpanded = true }
                        } label: {
                            HStack(spacing: 8) {
                                Text("@\(file.name)")
                                    .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                    .foregroundStyle(accent)
                                    .lineLimit(1)
                                Text(L10n.tr("围绕此文件提问"))
                                    .font(.system(size: 13))
                                    .foregroundStyle(palette.secondary)
                                Spacer()
                            }
                            .padding(.horizontal, 14)
                            .frame(height: 48)
                            .background(palette.lift, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                        }
                        .buttonStyle(.plain)

                        Button(L10n.tr("回对话"), action: onClose)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(accent)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 48)
                            .background(palette.lift, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 16)
        }
    }

    private func showTransientFeedback(_ text: String) {
        withAnimation(.easeOut(duration: 0.2)) { feedbackMessage = text }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) {
            withAnimation(.easeIn(duration: 0.16)) {
                if feedbackMessage == text { feedbackMessage = nil }
            }
        }
    }
}
