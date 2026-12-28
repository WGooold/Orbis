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
    @StateObject private var fileShare = OrbisFileShareAction()
    @State private var shareFailure: String?
    @State private var downloadMenuOwner = UUID().uuidString
    @Environment(\.scenePhase) private var scenePhase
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
            .overlay(alignment: .bottom) {
                if fileShare.preparing {
                    OrbisFileShareProgress(cancel: fileShare.cancel)
                } else if let shareFailure {
                    Text(shareFailure)
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(OrbisPalette(scheme).text)
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .orbisModalSurface(radius: OrbisRadius.control)
                        .padding(20)
                }
            }
            .task(id: shareFailure) {
                guard shareFailure != nil else { return }
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                shareFailure = nil
            }
            .onDisappear(perform: dismissFileShare)
            .onChange(of: scenePhase) { _, phase in if phase == .background { dismissFileShare() } }
            .onChange(of: ObjectIdentifier(store.activeConnection)) { _, _ in
                dismissFileShare()
                shareFailure = nil
                selected = []
                browserOpen = false
            }
            .onChange(of: downloads.map(\.id)) { _, ids in
                selected.formIntersection(ids)
                overlay.dismissMenu(owner: downloadMenuOwner)
            }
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

    private func dismissFileShare() {
        overlay.dismissMenu(owner: downloadMenuOwner)
        fileShare.cancel()
    }

    private func shareDownload(_ id: String) {
        shareFailure = nil
        fileShare.start(prepare: {
            try await MobileFileShare.prepareDownload(transfers.completedLocalDownload(id))
        }, onFailure: { shareFailure = $0 })
    }

    private func showDownloadMenu(_ id: String, anchor: CGRect) {
        guard !anchor.isEmpty, selected.isEmpty,
              downloads.contains(where: { $0.id == id && $0.status == "completed" }) else { return }
        // The app's anchored menu owns its hit testing on full-page routes. A system
        // context menu attached to a pushed Downloads card may display but miss its actions.
        overlay.showMenu([
            OrbisMenuItem(title: L10n.tr("分享"), symbol: "square.and.arrow.up",
                          disabled: fileShare.preparing, identifier: "download-list-share") { shareDownload(id) },
            OrbisMenuItem(title: L10n.tr("多选"), symbol: "checkmark.circle",
                          identifier: "download-list-select") { beginSelection(id) },
        ], from: anchor, owner: downloadMenuOwner)
    }

    @ViewBuilder
    private func transferCard(_ task: FileTransfer) -> some View {
        let hasMenu = task.status == "completed" && selected.isEmpty
        let card = OrbisMotionButton {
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
        .accessibilityIdentifier("download-card-\(task.id)")
        .accessibilityHint(selected.isEmpty ? (hasMenu ? "" : L10n.tr("长按进入多选")) : L10n.tr("轻点切换选择"))
        .accessibilityAddTraits(selected.contains(task.id) ? .isSelected : [])
        .accessibilityAction(named: L10n.tr("选择下载")) { beginSelection(task.id) }
        if hasMenu {
            card.modifier(DownloadCardMenuAnchor { showDownloadMenu(task.id, anchor: $0) })
                .accessibilityAction(named: L10n.tr("分享")) { shareDownload(task.id) }
        } else {
            card.highPriorityGesture(LongPressGesture().onEnded { _ in beginSelection(task.id) })
        }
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

private struct DownloadCardMenuAnchor: ViewModifier {
    @State private var anchor = OrbisAnchor()
    let open: (CGRect) -> Void

    func body(content: Content) -> some View {
        content.orbisAnchor(anchor)
            .highPriorityGesture(LongPressGesture().onEnded { _ in open(anchor.frame) })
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
    let onSelectPaths: (([String]) -> Void)?
    let directoriesOnly: Bool
    @State private var selected: Set<String> = []
    @State private var pickedDirs: [String]
    @State private var hasToggledDirs = false
    @State private var pathInput = ""
    @FocusState private var pathFocused: Bool

    init(
        owner: HostConnection,
        initialPath: String? = nil,
        onDismiss: @escaping () -> Void,
        onSelectPath: ((String) -> Void)? = nil,
        initialSelectedPaths: [String] = [],
        onSelectPaths: (([String]) -> Void)? = nil,
        directoriesOnly: Bool = false
    ) {
        self.owner = owner
        self.initialPath = initialPath
        self.onDismiss = onDismiss
        self.onSelectPath = onSelectPath
        self.onSelectPaths = onSelectPaths
        self.directoriesOnly = directoriesOnly
        var dedup: [String] = []
        for raw in initialSelectedPaths {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, !dedup.contains(trimmed) {
                dedup.append(trimmed)
            }
        }
        self._pickedDirs = State(initialValue: dedup)
    }

    private var isMultiDirectoryPicker: Bool { directoriesOnly && onSelectPaths != nil }
    private var isPickerMode: Bool { onSelectPath != nil || onSelectPaths != nil }
    private var remembersPath: Bool { !isPickerMode }
    private var directory: DirectoryBrowse? { owner.browse?.forDownload == true ? owner.browse : nil }
    private var currentDirPath: String? {
        guard let p = directory?.path?.trimmingCharacters(in: .whitespacesAndNewlines), !p.isEmpty else { return nil }
        return p
    }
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

    private func folderBasename(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: #"[/\\]+$"#, with: "", options: .regularExpression)
        guard !trimmed.isEmpty else { return path }
        let parts = trimmed.split(whereSeparator: { $0 == "/" || $0 == "\\" })
        return parts.last.map(String.init) ?? trimmed
    }

    private func togglePickedDir(_ rawPath: String) {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        hasToggledDirs = true
        if let idx = pickedDirs.firstIndex(of: trimmed) {
            pickedDirs.remove(at: idx)
        } else if pickedDirs.count < 16 {
            pickedDirs.append(trimmed)
        }
    }

    private func jumpToPath() {
        guard !trimmedPath.isEmpty, owner.connection == .secured, directory?.loading != true else { return }
        pathFocused = false
        owner.browseDownloadDirectory(trimmedPath, rememberPath: remembersPath)
    }

    private func downloadSelected() {
        guard owner.connection == .secured, directory?.loading == false, directory?.error == nil else { return }
        if isMultiDirectoryPicker, let onSelectPaths {
            if !hasToggledDirs, let curPath = currentDirPath, !pickedDirs.contains(curPath) {
                var next = pickedDirs
                if next.count < 16 { next.append(curPath) }
                onSelectPaths(next)
                onDismiss()
                return
            }
            onSelectPaths(pickedDirs)
            onDismiss()
            return
        }
        if let onSelectPath {
            if let entry = selectedReference {
                onSelectPath(remoteBrowsePath(parent: directory?.path, name: entry.name))
                onDismiss()
                return
            }
            if directoriesOnly, let curPath = currentDirPath {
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
        let fullEntryPath = remoteBrowsePath(parent: directory?.path, name: entry.name)
        let isSelected = isMultiDirectoryPicker ? pickedDirs.contains(fullEntryPath) : selected.contains(entry.id)
        HStack(spacing: 8) {
            OrbisMotionButton {
                if entry.isDir {
                    if !isMultiDirectoryPicker { selected.removeAll() }
                    owner.browseDownloadDirectory(fullEntryPath, rememberPath: remembersPath)
                } else if onSelectPath != nil {
                    selected = selected.contains(entry.id) ? [] : [entry.id]
                } else if !selected.insert(entry.id).inserted {
                    selected.remove(entry.id)
                }
            } label: {
                HStack(spacing: 10) {
                    OrbisActionSymbol(systemName: entry.isDir ? (isSelected ? "folder.fill" : "folder") : "doc")
                        .foregroundStyle(OrbisPalette(scheme).accent)
                    Group {
                        if entry.isDir { Text(entry.name).lineLimit(1).truncationMode(.middle) }
                        else { FileNameText(name: entry.name) }
                    }
                    .font(.orbisBody(isSelected && entry.isDir ? .semibold : .regular))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if entry.isDir { OrbisActionSymbol(systemName: "chevron.right").imageScale(.small) }
                    else { OrbisActionSymbol(systemName: "checkmark.circle.fill").opacity(isSelected ? 1 : 0) }
                }
                .padding(14)
                .frame(minHeight: 52)
            }
            .buttonStyle(NeuButtonStyle(selected: isSelected))

            if entry.isDir, isPickerMode {
                // CHAT-PATH-02 / Multi-Dir Picker: trailing button toggles folder selection while main row navigates into it.
                OrbisMotionButton {
                    if isMultiDirectoryPicker {
                        togglePickedDir(fullEntryPath)
                    } else {
                        selected = isSelected ? [] : [entry.id]
                    }
                } label: {
                    OrbisActionSymbol(systemName: isSelected ? "checkmark.circle.fill" : "plus.circle")
                        .frame(width: 48, height: 52)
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

    @ViewBuilder
    private var multiDirSelectionTray: some View {
        if isMultiDirectoryPicker, !pickedDirs.isEmpty {
            let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: visualStyle) ?? .mist)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Array(pickedDirs.enumerated()), id: \.element) { idx, dir in
                        let base = folderBasename(dir)
                        Button {
                            togglePickedDir(dir)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "folder.fill")
                                    .font(.system(size: 13, weight: .semibold))
                                Text(base)
                                    .font(.orbisCaption(.semibold))
                                    .lineLimit(1)
                                Image(systemName: "xmark")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(palette.secondary)
                            }
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 48)
                            .neuSurface(inset: false, radius: 14, intensity: 0.34)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("移除目录 {0}", base))
                        .accessibilityIdentifier("browser-picked-dir-\(idx)")
                    }
                }
                .padding(.vertical, 2)
            }
            .padding(.horizontal, 24)
        }
    }

    private var browserContents: some View {
        ScrollView {
            VStack(spacing: 14) {
                if directory?.path?.isEmpty == false {
                    OrbisActionButton(title: L10n.tr("上一级"), symbol: "arrow.up") {
                        if !isMultiDirectoryPicker { selected.removeAll() }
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
                        Text(L10n.tr(directoriesOnly ? "此目录没有子目录" : "此目录没有可浏览的文件或子目录"))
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

    private var footerTitle: String {
        if isMultiDirectoryPicker {
            if !hasToggledDirs, let curPath = currentDirPath, !pickedDirs.contains(curPath) {
                return L10n.tr("添加当前目录")
            }
            return pickedDirs.isEmpty
                ? L10n.tr("确认清空目录")
                : L10n.tr("确认负责目录（{0}）", "\(pickedDirs.count)")
        }
        if directoriesOnly {
            return selectedReference != nil ? L10n.tr("添加所选目录") : L10n.tr("添加当前目录")
        }
        if onSelectPath != nil {
            return L10n.tr("引用到输入框")
        }
        return selectedFiles.count > 1
            ? L10n.tr("下载所选 {0} 个文件", selectedFiles.count)
            : L10n.tr("下载到手机")
    }

    private var footerDisabled: Bool {
        if owner.connection != .secured || directory?.loading != false || directory?.error != nil {
            return true
        }
        if isMultiDirectoryPicker {
            return !hasToggledDirs && pickedDirs.isEmpty && currentDirPath == nil
        }
        if directoriesOnly {
            return selectedReference == nil && currentDirPath == nil
        }
        return onSelectPath != nil ? selectedReference == nil : selectedFiles.isEmpty
    }

    private var headerTitle: String {
        if isMultiDirectoryPicker { return L10n.tr("选择负责目录") }
        if directoriesOnly { return L10n.tr("浏览电脑目录") }
        if onSelectPath != nil { return L10n.tr("选择电脑上的文件或目录") }
        return L10n.tr("浏览电脑文件")
    }

    private var downloadFooter: some View {
        OrbisActionButton(
            title: footerTitle,
            symbol: isPickerMode ? "checkmark" : "arrow.down.to.line",
            action: downloadSelected
        )
        .disabled(footerDisabled)
        .accessibilityIdentifier("download-browser-confirm")
        .padding(.horizontal, 24)
        .padding(.bottom, 24)
    }

    var body: some View {
        VStack(spacing: 14) {
            OrbisPageHeader(title: headerTitle,
                            closes: true, back: onDismiss) { EmptyView() }
            pathEntry
            multiDirSelectionTray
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
    @State private var preview: FileTransfer?

    private func attachment(_ id: String) -> FileTransfer? {
        guard actions.isCurrent else { return nil }
        return actions.connection.transfers.stagedAttachment(id, runtimeId: actions.runtimeId, sessionId: actions.sessionId)
    }

    var body: some View {
        if preparing { ProgressView(L10n.tr("正在准备附件…")).font(.orbisCaption()).padding(.top, 10) }
        if !tasks.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(tasks) { task in
                        HStack(spacing: 10) {
                            if DownloadedFilePage.supportsPreview(task), attachment(task.id) != nil {
                                Button { preview = attachment(task.id) } label: { attachmentLabel(task) }
                                    .buttonStyle(.plain).accessibilityHint(L10n.tr("预览"))
                                    .accessibilityIdentifier("chat-attachment-preview-\(task.id)")
                            } else { attachmentLabel(task) }
                            if ["paused", "failed"].contains(task.status) {
                                OrbisIconButton(symbol: "arrow.clockwise", label: L10n.tr("重试上传"), size: 28) { actions.restartUpload(task.id) }
                            }
                            OrbisIconButton(symbol: "xmark", label: L10n.tr("移除附件 {0}", task.name), size: 28) { actions.detachUploads([task.id]) }
                        }.padding(.horizontal, 12).padding(.vertical, 6).neuSurface(inset: true, radius: 14, intensity: 0.45)
                    }
                }.padding(.horizontal, 16).padding(.vertical, 6).padding(.top, 4)
            }.sheet(item: $preview) { task in
                DownloadedFilePage(task: attachment(task.id), back: { preview = nil })
            }
        }
    }

    private func attachmentLabel(_ task: FileTransfer) -> some View {
        HStack(spacing: 10) {
            OrbisActionSymbol(systemName: "doc")
            VStack(alignment: .leading, spacing: 3) {
                FileNameText(name: task.name).font(.orbisCaption(.medium))
                HStack(spacing: 6) {
                    Text(task.error ?? (task.status == "completed" ? L10n.tr("已上传") : transferStatusTitle(task.status))).lineLimit(1)
                    if task.error == nil && task.status != "completed" { Text(byteCount(task.received)).fixedSize() }
                }.font(.orbisCaption())
            }.frame(maxWidth: 180, alignment: .leading)
        }.contentShape(Rectangle())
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
