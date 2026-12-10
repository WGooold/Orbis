import SwiftUI

struct DownloadsView: View {
    @EnvironmentObject private var store: OrbisStore
    @EnvironmentObject private var transfers: FileTransfers
    @EnvironmentObject private var overlay: OrbisOverlay
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    let onBack: () -> Void
    let onOpen: (String) -> Void
    @State private var browserOpen = false
    @State private var browserOwner: HostConnection?
    @State private var selected: Set<String> = []
    @State private var path = ""
    @FocusState private var pathFocused: Bool
    private var downloads: [FileTransfer] { transfers.currentTasks.filter { $0.direction == "download" } }
    var body: some View {
        VStack(spacing: 0) {
            OrbisPageHeader(title: selected.isEmpty ? L10n.tr("下载") : L10n.tr("已选择 {0} 项", selected.count), closes: !selected.isEmpty, backLabel: selected.isEmpty ? L10n.tr("返回") : L10n.tr("退出多选"), back: { if selected.isEmpty { onBack() } else { selected = [] } }) {
                OrbisSelectionToolbar(selecting: !selected.isEmpty) { _ in
                    Color.clear.frame(width: 48, height: 48)
                } selected: {
                    OrbisIconButton(symbol: "trash", label: L10n.tr("删除所选下载"), tint: OrbisPalette(scheme).error, action: confirmDelete)
                }
            }
            HStack(spacing: 10) {
                TextField(L10n.tr("电脑文件的完整路径"), text: $path).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .font(.orbisBody()).focused($pathFocused).orbisInput(focused: pathFocused).accessibilityIdentifier("download-path")
                OrbisIconButton(symbol: "arrow.down.to.line", label: L10n.tr("按路径下载")) { transfers.download(path: path.trimmingCharacters(in: .whitespacesAndNewlines)); path = "" }
                    .disabled(store.connection != .secured || path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }.padding(.horizontal, 24).padding(.top, 8)
            if let error = transfers.error { Label(error, systemImage: "exclamationmark.circle").font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 24).padding(.top, 8) }
            OrbisActionButton(title: L10n.tr("浏览电脑文件"), symbol: "folder") {
                browserOwner = store.activeConnection
                browserOpen = true
            }
                .disabled(store.connection != .secured).padding(.horizontal, 24).padding(.vertical, 12)
            if downloads.isEmpty { OrbisEmptyState(symbol: "arrow.down.to.line", title: L10n.tr("暂无下载")) }
            else {
                ScrollView {
                    LazyVStack(spacing: 18) {
                        ForEach(downloads) { task in
                            transferCard(task)
                        }
                    }.padding(24)
                }
            }
        }.background(OrbisPalette(scheme).base.ignoresSafeArea())
            .orbisBackPriority("download-selection", active: !selected.isEmpty) { selected = [] }
            .onChange(of: ObjectIdentifier(store.activeConnection)) { _, _ in
                selected = []
                browserOpen = false
            }
            .onChange(of: downloads.map(\.id)) { _, ids in selected.formIntersection(ids) }
            .orbisBottomSheet(isPresented: $browserOpen, onDismiss: {
                browserOwner?.dismissDownloadBrowser()
                browserOwner = nil
            }) {
                if let browserOwner { DownloadBrowserView(owner: browserOwner, onDismiss: { browserOpen = false }).orbisSheet([.large]) }
            }
    }

    private func beginSelection(_ id: String) {
        if !selected.contains(id) { OrbisHaptics.beginSelection() }
        selected.insert(id)
    }

    private func confirmDelete() {
        let ids = selected
        overlay.showDialog(L10n.tr("删除下载记录与本机文件？"), actions: [
            OrbisDialogAction(title: L10n.tr("取消"), role: .cancel),
            OrbisDialogAction(title: L10n.tr("删除 {0} 项", ids.count), role: .destructive) { transfers.remove(ids); selected = [] }
        ])
    }

    @ViewBuilder
    private func transferCard(_ task: FileTransfer) -> some View {
        OrbisMotionButton {
            if !selected.isEmpty {
                OrbisHaptics.selectionChanged()
                if !selected.insert(task.id).inserted { selected.remove(task.id) }
            } else if task.status == "completed" {
                if transfers.completedLocalDownload(task.id) != nil { onOpen(task.id) }
            } else if ["queued", "downloading", "verifying"].contains(task.status) {
                // Cancellation preserves the partial file and prevents automatic resumption.
                transfers.cancel(task.id)
            } else if store.connection == .secured {
                transfers.restart(task.id)
            }
        } label: { transferCardContent(task) }
        .buttonStyle(OrbisSelectionButtonStyle(selected: selected.contains(task.id), selecting: !selected.isEmpty))
        .highPriorityGesture(LongPressGesture().onEnded { _ in beginSelection(task.id) })
        .accessibilityIdentifier("download-card-\(task.id)")
        .accessibilityHint(selected.isEmpty ? L10n.tr("长按进入多选") : L10n.tr("轻点切换选择"))
        .accessibilityAddTraits(selected.contains(task.id) ? .isSelected : [])
        .accessibilityAction(named: L10n.tr("选择下载")) { beginSelection(task.id) }
    }

    private func transferCardContent(_ task: FileTransfer) -> some View {
        let p = OrbisPalette(scheme)
        let failed = task.status == "failed"
        let active = ["queued", "downloading", "verifying"].contains(task.status)
        let stopped = ["paused", "cancelled"].contains(task.status)
        let actionHint: String = {
            if !selected.isEmpty { return selected.contains(task.id) ? L10n.tr("已选择") : L10n.tr("选择") }
            if active { return L10n.tr("暂停") }
            if task.status == "completed" { return task.localPath == nil ? "" : L10n.tr("打开") }
            if store.connection != .secured { return L10n.tr("连接电脑后继续") }
            return failed ? L10n.tr("重试") : L10n.tr("继续")
        }()
        return VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                OrbisActionSymbol(systemName: "doc")
                    .font(.system(size: 22)).foregroundStyle(p.accent)
                    .frame(width: 44, height: 44).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    FileNameText(name: task.name).font(.orbisBody(.semibold)).foregroundStyle(p.text)
                    Text(task.status == "cancelled" ? L10n.tr("已暂停") : task.error ?? transferStatusTitle(task.status))
                        .font(.orbisCaption()).foregroundStyle(failed ? p.error : p.secondary).lineLimit(2)
                }.frame(maxWidth: .infinity, alignment: .leading)
                OrbisSelectionIndicator(selected: selected.contains(task.id), selecting: !selected.isEmpty)
            }
            VStack(spacing: 8) {
                ProgressView(value: min(Double(max(task.size, 1)), Double(task.received)), total: Double(max(task.size, 1)))
                    .tint(failed ? p.error : task.status == "completed" ? p.success : stopped ? p.secondary : p.accent)
                    .accessibilityHidden(true)
                HStack(spacing: 8) {
                    Text("\(byteCount(task.received)) / \(byteCount(task.size))")
                    Spacer(minLength: 0)
                    Text(actionHint).lineLimit(1)
                }
                .font(.orbisCaption()).foregroundStyle(p.secondary)
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// FILE-BROWSER-01: direct path navigation and multi-file downloads share one browser state.
struct DownloadBrowserView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @ObservedObject var owner: HostConnection
    let initialPath: String?
    let onDismiss: () -> Void
    let onSelectPath: ((String) -> Void)?
    let directoriesOnly: Bool
    @State private var selected: Set<String> = []
    @State private var pathInput = ""
    @FocusState private var pathFocused: Bool

    init(owner: HostConnection, initialPath: String? = nil, onDismiss: @escaping () -> Void, onSelectPath: ((String) -> Void)? = nil, directoriesOnly: Bool = false) {
        self.owner = owner
        self.initialPath = initialPath
        self.onDismiss = onDismiss
        self.onSelectPath = onSelectPath
        self.directoriesOnly = directoriesOnly
    }

    private var remembersPath: Bool { onSelectPath == nil }
    private var directory: DirectoryBrowse? { owner.browse?.forDownload == true ? owner.browse : nil }
    private var selectedFiles: [BrowseEntry] {
        (directory?.entries ?? []).filter { !$0.isDir && selected.contains($0.id) }
    }
    private var selectedReference: BrowseEntry? {
        guard onSelectPath != nil else { return selectedFiles.first }
        return directory?.entries.first { selected.contains($0.id) }
    }
    private var trimmedPath: String { pathInput.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var sortedEntries: [BrowseEntry] {
        (directory?.entries ?? []).filter { !directoriesOnly || $0.isDir }.sorted {
            ($0.isDir ? 0 : 1, $0.name) < ($1.isDir ? 0 : 1, $1.name)
        }
    }

    private func jumpToPath() {
        guard !trimmedPath.isEmpty, owner.connection == .secured, directory?.loading != true else { return }
        pathFocused = false
        owner.browseDownloadDirectory(trimmedPath, rememberPath: remembersPath)
    }

    private func downloadSelected() {
        guard owner.connection == .secured, directory?.loading == false, directory?.error == nil else { return }
        if let onSelectPath {
            if let entry = selectedReference {
                onSelectPath(remoteBrowsePath(parent: directory?.path, name: entry.name))
                onDismiss()
                return
            }
            if directoriesOnly, let curPath = directory?.path, !curPath.isEmpty {
                onSelectPath(curPath)
                onDismiss()
                return
            }
            return
        }
        guard !selectedFiles.isEmpty else { return }
        for entry in selectedFiles {
            owner.transfers.download(path: remoteBrowsePath(parent: directory?.path, name: entry.name))
        }
        onDismiss()
    }

    @ViewBuilder
    private func browserEntry(_ entry: BrowseEntry) -> some View {
        let isSelected = selected.contains(entry.id)
        HStack(spacing: 8) {
            OrbisMotionButton {
                if entry.isDir {
                    selected.removeAll()
                    owner.browseDownloadDirectory(remoteBrowsePath(parent: directory?.path, name: entry.name), rememberPath: remembersPath)
                } else if onSelectPath != nil {
                    selected = selected.contains(entry.id) ? [] : [entry.id]
                } else if !selected.insert(entry.id).inserted {
                    selected.remove(entry.id)
                }
            } label: {
                HStack(spacing: 10) {
                    OrbisActionSymbol(systemName: entry.isDir ? "folder" : "doc")
                        .foregroundStyle(OrbisPalette(scheme).accent)
                    Group {
                        if entry.isDir { Text(entry.name).lineLimit(1) }
                        else { FileNameText(name: entry.name) }
                    }
                    .font(.orbisBody())
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if entry.isDir { OrbisActionSymbol(systemName: "chevron.right").imageScale(.small) }
                    else { OrbisActionSymbol(systemName: "checkmark.circle.fill").opacity(isSelected ? 1 : 0) }
                }
                .padding(14)
                .frame(minHeight: 52)
            }
            .buttonStyle(NeuButtonStyle(selected: isSelected))

            if entry.isDir, onSelectPath != nil {
                // CHAT-PATH-02: the trailing action references this folder; the main row still navigates into it.
                OrbisMotionButton {
                    selected = isSelected ? [] : [entry.id]
                } label: {
                    OrbisActionSymbol(systemName: isSelected ? "checkmark.circle.fill" : "plus.circle")
                        .frame(width: 44, height: 52)
                        .contentShape(Rectangle())
                }
                .buttonStyle(NeuButtonStyle(selected: isSelected))
                .accessibilityIdentifier("reference-directory-\(entry.name)")
                .accessibilityLabel(L10n.tr("引用目录 {0}", entry.name))
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
    }

    private var pathEntry: some View {
        RemotePathField(text: $pathInput, current: directory?.path, loading: directory?.loading == true,
                        enabled: owner.connection == .secured, identifier: "download-browser-path",
                        jumpIdentifier: "download-browser-jump", focus: $pathFocused, go: jumpToPath) {
            owner.browseDownloadDirectory(directory?.path, rememberPath: remembersPath)
        }
        .padding(.horizontal, 24)
    }

    private var browserContents: some View {
        ScrollView {
            VStack(spacing: 14) {
                if directory?.path?.isEmpty == false {
                    OrbisActionButton(title: L10n.tr("上一级"), symbol: "arrow.up") {
                        selected.removeAll()
                        owner.browseDownloadDirectory(directory?.parent, rememberPath: remembersPath)
                    }
                    .disabled(directory?.loading == true)
                }
                if let error = directory?.error {
                    OrbisNotice(text: error, error: true)
                    OrbisActionButton(title: L10n.tr("重新读取"), symbol: "arrow.clockwise") {
                        owner.browseDownloadDirectory(directory?.path, rememberPath: remembersPath)
                    }
                } else if directory?.loading == false {
                    ForEach(sortedEntries) { browserEntry($0) }
                    if directory?.entries.isEmpty == true {
                        Text(L10n.tr("此目录没有可浏览的文件或子目录"))
                            .font(.orbisLabel())
                            .foregroundStyle(OrbisPalette(scheme).secondary)
                            .padding(24)
                    }
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 10)
        }
        .disabled(owner.connection != .secured)
    }

    private var downloadFooter: some View {
        OrbisActionButton(
            title: directoriesOnly ? (selectedReference != nil ? L10n.tr("添加所选目录") : L10n.tr("添加当前目录")) : (onSelectPath != nil ? L10n.tr("引用到输入框") : selectedFiles.count > 1 ? L10n.tr("下载所选 {0} 个文件", selectedFiles.count) : L10n.tr("下载到手机")),
            symbol: onSelectPath != nil ? "checkmark" : "arrow.down.to.line",
            action: downloadSelected
        )
        .disabled((directoriesOnly ? (selectedReference == nil && (directory?.path?.isEmpty ?? true)) : (onSelectPath != nil ? selectedReference == nil : selectedFiles.isEmpty)) || directory?.loading != false || directory?.error != nil || owner.connection != .secured)
        .accessibilityIdentifier("download-browser-confirm")
        .padding(.horizontal, 24)
        .padding(.bottom, 24)
    }

    var body: some View {
        VStack(spacing: 16) {
            OrbisPageHeader(title: L10n.tr(onSelectPath != nil ? "选择电脑上的文件或目录" : "浏览电脑文件"),
                            closes: true, back: onDismiss) { EmptyView() }
            pathEntry
            browserContents
            downloadFooter
        }
        .background(OrbisPalette(scheme).base.ignoresSafeArea())
        .onChange(of: owner.connection, initial: true) { _, connection in
            guard connection == .secured else { return }
            if let initialPath, !initialPath.isEmpty {
                owner.browseDownloadDirectory(initialPath, rememberPath: remembersPath)
            } else if remembersPath {
                owner.openDownloadBrowser()
            } else {
                owner.browseDownloadDirectory(nil, rememberPath: false)
            }
        }
        .onChange(of: directory?.path, initial: true) { _, path in pathInput = path ?? "" }
        .onChange(of: directory?.requestId) { _, _ in selected.removeAll() }
    }
}

struct AttachmentStrip: View {
    let actions: ChatSessionActions
    let tasks: [FileTransfer]
    let preparing: Bool
    var body: some View {
        if preparing { ProgressView(L10n.tr("正在准备附件…")).font(.orbisCaption()).padding(.top, 10) }
        if !tasks.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(tasks) { task in
                        HStack(spacing: 10) {
                            OrbisActionSymbol(systemName: "doc")
                            VStack(alignment: .leading, spacing: 3) {
                                FileNameText(name: task.name).font(.orbisCaption(.medium))
                                HStack(spacing: 6) {
                                    Text(task.error ?? (task.status == "completed" ? L10n.tr("已上传") : transferStatusTitle(task.status))).lineLimit(1)
                                    if task.error == nil && task.status != "completed" { Text(byteCount(task.received)).fixedSize() }
                                }.font(.orbisCaption())
                            }.frame(maxWidth: 180, alignment: .leading)
                            if ["paused", "failed"].contains(task.status) {
                                OrbisIconButton(symbol: "arrow.clockwise", label: L10n.tr("重试上传"), size: 28) { actions.restartUpload(task.id) }
                            }
                            OrbisIconButton(symbol: "xmark", label: L10n.tr("移除附件 {0}", task.name), size: 28) { actions.detachUploads([task.id]) }
                        }.padding(.horizontal, 12).padding(.vertical, 6).neuSurface(inset: true, radius: 14, intensity: 0.45)
                    }
                }.padding(.horizontal, 16).padding(.vertical, 6).padding(.top, 4)
            }
        }
    }
}

func byteCount(_ count: Int64) -> String { ByteCountFormatter.string(fromByteCount: count, countStyle: .file) }
func transferStatusTitle(_ status: String) -> String {
    switch status {
    case "queued": return L10n.tr("等待传输")
    case "downloading": return L10n.tr("下载中")
    case "uploading": return L10n.tr("上传中")
    case "verifying": return L10n.tr("正在校验")
    case "completed": return L10n.tr("已完成")
    case "paused": return L10n.tr("已暂停")
    case "cancelled": return L10n.tr("已取消")
    default: return L10n.tr("失败")
    }
}
