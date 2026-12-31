import SwiftUI
import UIKit

/// Stores content coordinates, so native scrolling never republishes every card's geometry.
@MainActor
private final class DirectoryViewport: ObservableObject {
    @Published private(set) var scrolling = false
    var directories: [SessionDirectory]?
    private(set) var projection: SessionDirectoryProjection?
    weak var scrollView: UIScrollView?
    private var keys: [String] = []
    private var identity = ""
    private var frames: [String: CGRect] = [:]
    private var activity: [String: Int64] = [:]
    private enum Target { case offset(CGFloat), anchor(String, CGFloat) }
    private var target: Target?
    private var scheduled = false

    func remember(_ projection: SessionDirectoryProjection?, identity: String) {
        guard let projection else { return }
        if self.projection === projection {
            if self.identity != identity { self.identity = identity; target = nil }
            return
        }
        self.projection = projection
        self.directories = projection.directories
        let next = projection.keys
        let activity = projection.activity
        let updated = Set(activity.keys.filter { self.activity[$0] != nil && self.activity[$0] != activity[$0] })
        defer { self.identity = identity; keys = next; self.activity = activity }
        guard self.identity == identity, keys != next, !keys.isEmpty,
              let scroll = scrollView, !scrolling else { target = nil; return }
        let offset = scroll.contentOffset.y
        let top = offset + scroll.adjustedContentInset.top
        if top <= 8 { target = .offset(-scroll.adjustedContentInset.top) }
        else if let anchor = keys.first(where: { key in
            guard let frame = frames[key], frame.height > 0 else { return false }
            return frame.minY >= top && frame.maxY <= offset + scroll.bounds.height - scroll.adjustedContentInset.bottom
        }), let frame = frames[anchor] {
            let moved = catalogAnchorMoved(previous: keys, current: next, anchor: anchor, updated: updated)
            target = moved ? .offset(offset) : .anchor(anchor, frame.minY - offset)
        } else { target = .offset(offset) }
        scheduleRestore()
    }

    func record(_ key: String, frame: CGRect) {
        frames[key] = frame
        if target != nil { scheduleRestore() }
    }

    func interactionChanged(_ active: Bool) {
        if scrolling != active { scrolling = active }
    }

    private func scheduleRestore() {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduled = false
            guard let scroll = self.scrollView, !self.scrolling, let target = self.target else { return }
            self.target = nil
            let y: CGFloat
            switch target {
            case .offset(let value): y = value
            case .anchor(let key, let relativeY): y = (self.frames[key]?.minY ?? scroll.contentOffset.y + relativeY) - relativeY
            }
            let minimum = -scroll.adjustedContentInset.top
            let maximum = max(minimum, scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
            UIView.performWithoutAnimation {
                scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: min(maximum, max(minimum, y))), animated: false)
            }
        }
    }
}

/// Observes the existing native pan; never replaces its delegate or takes the gesture.
private struct DirectoryViewportObserver: UIViewRepresentable {
    let viewport: DirectoryViewport
    var needMore: () -> Void
    func makeUIView(context: Context) -> Observer { Observer(viewport: viewport, needMore: needMore) }
    func updateUIView(_ view: Observer, context: Context) {
        view.needMore = needMore; view.attach()
        DispatchQueue.main.async { [weak view] in view?.checkForMore() }
    }
    static func dismantleUIView(_ view: Observer, coordinator: ()) { view.detach() }

    final class Observer: UIView {
        let viewport: DirectoryViewport
        private weak var scroll: UIScrollView?
        private var displayLink: CADisplayLink?
        var needMore: () -> Void
        init(viewport: DirectoryViewport, needMore: @escaping () -> Void) {
            self.viewport = viewport; self.needMore = needMore; super.init(frame: .zero); isUserInteractionEnabled = false
        }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func didMoveToWindow() { super.didMoveToWindow(); attach() }
        func attach() {
            var parent = superview
            while let view = parent {
                if let found = view as? UIScrollView {
                    if scroll !== found {
                        detach(); scroll = found; viewport.scrollView = found
                        found.panGestureRecognizer.addTarget(self, action: #selector(panChanged))
                    }
                    return
                }
                parent = view.superview
            }
        }
        func detach() {
            scroll?.panGestureRecognizer.removeTarget(self, action: #selector(panChanged))
            displayLink?.invalidate(); displayLink = nil
            scroll = nil
        }
        @objc private func panChanged() {
            guard let scroll else { return }
            if scroll.panGestureRecognizer.state == .began || scroll.panGestureRecognizer.state == .changed {
                viewport.interactionChanged(true)
            }
            if displayLink == nil {
                let link = CADisplayLink(target: self, selector: #selector(checkIdle))
                displayLink = link; link.add(to: .main, forMode: .common)
            }
        }
        @objc private func checkIdle() {
            checkForMore()
            guard let scroll, !scroll.isTracking && !scroll.isDragging && !scroll.isDecelerating else { return }
            displayLink?.invalidate(); displayLink = nil
            viewport.interactionChanged(false)
        }
        func checkForMore() {
            guard let scroll, window != nil, scroll.bounds.height > 0,
                  scroll.contentOffset.y + scroll.bounds.height + 200 >= scroll.contentSize.height else { return }
            needMore()
        }
    }
}

struct SessionDirectoryState: Equatable {
    var query = ""
    var kind: String?
    var archived = false
    var providerKey = "current"
    /// 一次只展开一个目录（与 Android 侧栏一致）；nil 表示用户收起了全部目录。
    var expandedPath: String?
    /// 目录清单换了一批（首次打开、搜索、筛选、切换电脑）时重新挑选默认展开的目录。
    var needsDefaultExpansion = true
    /// 展开目录里是否显示预览之外的较早会话；换目录时复位。
    var showAllSessions = false
    var showAllDirectories = false
    var networkQuery: CatalogQuery {
        CatalogQuery(text: String(query.trimmingCharacters(in: .whitespacesAndNewlines).prefix(256)), agentKind: kind,
            archived: archived, provider: kind == "codex" || kind == "codexDesktop" ? providerKey : "all",
            directory: showAllSessions ? expandedPath.map(catalogDirectoryId) : nil)
    }
}

struct SessionDrawerView: View, Equatable {
    let store: OrbisStore
    @ObservedObject var updates: ScreenPublication
    let renderedState: SessionDirectoryState
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.store === rhs.store && lhs.renderedState == rhs.renderedState
    }

    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @Binding var state: SessionDirectoryState
    @FocusState private var searchFocused: Bool
    @State private var selectedSessionIds: Set<String> = []
    @StateObject private var viewport = DirectoryViewport()
    @State private var directoryWorker = SessionDirectoryWorker()
    @State private var incomingProjection: SessionDirectoryProjection?
    @State private var hostMenuAnchor = OrbisAnchor()
    private var catalog: SessionDirectoryCatalog { store.activeConnection.directoryCatalog }
    private var enabledAgentKinds: Set<String>? { store.activeConnection.directoryEnabledAgentKinds }
    private var unifiedCodex: Bool { store.activeConnection.unifiedCodexHistory }
    private var availableExtFilterKinds: [String] {
        guard store.extAgentsNegotiated else { return [] }
        var seen = Set<String>()
        var result: [String] = []
        let candidates = store.customAgents.map(\.kind)
            + (store.supportedAgents ?? []).filter(AgentCatalog.isExtKind)
            + (store.launchableAgents ?? []).filter(AgentCatalog.isExtKind)
            + catalog.sessions.compactMap(\.agentKind).filter(AgentCatalog.isExtKind)
            + store.runtimes.compactMap(\.agentKind).filter(AgentCatalog.isExtKind)
        for kind in candidates where seen.insert(kind).inserted && enabledAgentKinds?.contains(kind) != false {
            result.append(kind)
        }
        return result
    }
    private var filterKind: String? {
        guard let selected = state.kind else { return nil }
        let kind = unifiedCodex && selected == "codexDesktop" ? "codex" : selected
        if AgentCatalog.isExtKind(kind) {
            guard store.extAgentsNegotiated, availableExtFilterKinds.contains(kind) else { return nil }
            return kind
        }
        guard enabledAgentKinds?.contains(kind) != false,
              supportsKimiCode(kind: kind, web: store.activeConnection.kimiCodeSupported, desktop: store.activeConnection.kimiCodeDesktopSupported),
              kind != "openclaw" || store.openClawNegotiated else { return nil }
        return kind
    }
    private var networkQuery: CatalogQuery {
        var projection = state; projection.kind = filterKind; return projection.networkQuery
    }
    private var request: SessionDirectoryFilter {
        SessionDirectoryFilter(hostId: store.selectedHostId, catalogRevision: catalog.revision, query: state.query,
            kind: filterKind, archived: state.archived, provider: state.providerKey,
            currentProvider: store.currentProvider(for: filterKind ?? "codex"), language: String(describing: AppLocalization.shared.language),
            queryRevision: store.hostState.catalogQueryRevision, enabledAgentKinds: enabledAgentKinds)
    }
    private var projection: SessionDirectoryProjection? {
        incomingProjection?.filter.sameView(as: request) == true ? incomingProjection : nil
    }
    let onClose: () -> Void
    let onOpenSession: (SessionSummary) -> Void
    let onOpenHistory: (SessionSummary) -> Void
    let onNewSession: (String?) -> Void
    let onAddHost: () -> Void
    let onProviders: () -> Void
    let onUnpair: (HostPairing) -> Void
    @EnvironmentObject private var overlay: OrbisOverlay

    private var hasProviderFilter: Bool { filterKind == "codex" || filterKind == "codexDesktop" }
    private var providerOptions: [SessionProviderOption] { projection?.options ?? [] }
    private var effectiveProviderKey: String { projection?.provider ?? state.providerKey }
    private var providerLabel: String { providerOptions.first { $0.key == effectiveProviderKey }?.label ?? L10n.tr("当前 provider") }
    private var displayedProjection: SessionDirectoryProjection? {
        viewport.scrolling && viewport.projection?.filter.sameView(as: request) == true ? viewport.projection : projection
    }
    private var directories: [SessionDirectory] { displayedProjection?.directories ?? [] }

    var body: some View {
        let incoming = self.projection
        let shown = displayedProjection
        let directories = shown?.directories ?? []
        let _ = viewport.scrolling ? () : viewport.remember(incoming, identity: "\(store.selectedHostId ?? "")|\(state.query)|\(state.kind ?? "")|\(state.archived)|\(state.providerKey)|\(state.expandedPath.map(workspaceDirectoryGroupKey) ?? "")|\(state.showAllSessions)|\(state.showAllDirectories)")
        let selectedSessions = (shown?.sessions ?? []).filter { selectedSessionIds.contains($0.sessionId) }
        let selectedIds = selectedSessionIds
        let visibleDirectories = state.showAllDirectories || searching ? directories : Array(directories.prefix(3))
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(OrbisPalette(scheme).secondary)
                    TextField(L10n.tr("搜索目录或会话"), text: $state.query).font(.orbisBody())
                        .lineLimit(1)
                        .focused($searchFocused).submitLabel(.search).onSubmit { searchFocused = false }
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                    if !state.query.isEmpty {
                        OrbisIconButton(symbol: "xmark", label: L10n.tr("清除搜索"), size: 28) { state.query = "" }
                    }
                }.padding(.leading, 14).padding(.trailing, state.query.isEmpty ? 14 : 6).frame(minHeight: 42).orbisField(focused: searchFocused)
                OrbisIconButton(symbol: state.archived ? "archivebox.fill" : "archivebox",
                    label: state.archived ? L10n.tr("查看未归档会话") : L10n.tr("查看已归档会话"),
                    tint: state.archived ? OrbisPalette(scheme).accent : OrbisPalette(scheme).secondary,
                    selected: state.archived) { state.archived.toggle() }
                    .accessibilityIdentifier("drawer-archive-toggle")
                    .accessibilityAddTraits(state.archived ? [.isSelected] : [])
                OrbisMenuIconButton(symbol: "line.3.horizontal.decrease", label: filterAccessibilityLabel,
                    tint: state.kind == nil ? OrbisPalette(scheme).secondary : OrbisPalette(scheme).accent) { filterMenuItems }
            }.padding(.bottom, 8)
            if hasProviderFilter, let kind = state.kind {
                OrbisMotionText(L10n.tr("{0}，{1}", filterTitle(kind), providerLabel))
                    .font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).accent)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 24).padding(.vertical, 4)
            }
            // Selection replaces the summary in one fixed slot, keeping the tree under the finger.
            OrbisSelectionToolbar(selecting: selecting) { _ in
                HStack(spacing: 8) {
                    OrbisMotionText(searching ? L10n.tr("搜索结果") : state.archived ? L10n.tr("已归档") : L10n.tr("工作目录"))
                        .font(.orbisLabel()).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 4)
                    Text(L10n.tr("{0} 个目录", directories.count)).font(.orbisCaption())
                }.foregroundStyle(OrbisPalette(scheme).secondary)
            } selected: {
                HStack(spacing: 8) {
                    OrbisIconButton(symbol: "xmark", label: L10n.tr("退出多选")) { selectedSessionIds = [] }
                    Text(L10n.tr("已选择 {0} 项", selectedSessions.count)).font(.orbisLabel(.semibold))
                        .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    if selectedSessions.count == 1, let session = selectedSessions.first, catalog.runtimeBySession[session.sessionId] == nil {
                        OrbisIconButton(symbol: "clock.arrow.circlepath", label: L10n.tr("查看只读历史")) {
                            onOpenHistory(session); selectedSessionIds = []
                        }
                    }
                    OrbisIconButton(symbol: state.archived ? "tray.and.arrow.up" : "archivebox",
                        label: state.archived ? L10n.tr("恢复选中会话") : L10n.tr("归档选中会话"),
                        tint: OrbisPalette(scheme).accent, action: archiveSelection)
                        .disabled(selectedSessions.isEmpty || selectedSessions.contains { archiveUnavailableReason($0) != nil })
                }
            }.frame(minHeight: 48).padding(.vertical, 8)
            ScrollView {
                // A directory can shrink by several screens while its header is offscreen.
                // Measure every group so the scroll extent never retains an old lazy estimate.
                VStack(spacing: 8) {
                    if directories.isEmpty {
                        if !searching && (store.activeConnection.homeRuntimesLoading || store.hostState.catalogLoading) {
                            OrbisDirectoryLoadingSkeleton()
                                .accessibilityIdentifier("drawer-loading-skeleton")
                        } else {
                            OrbisEmptyState(symbol: searching ? "magnifyingglass" : "folder", title: emptyTitle)
                                .padding(.top, 40)
                        }
                    }
                    ForEach(visibleDirectories) { directory in
                        directoryGroup(directory, selectedIds: selectedIds).transition(.opacity.combined(with: .offset(y: 4)))
                    }
                    if directories.count > 3 && !searching {
                        OrbisMotionButton { state.showAllDirectories.toggle() } label: {
                            HStack(spacing: 8) {
                                Text(state.showAllDirectories ? L10n.tr("收起工作目录") : L10n.tr("查看全部 {0} 个工作目录", directories.count))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Image(systemName: state.showAllDirectories ? "chevron.up" : "chevron.right")
                            }.font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).accent)
                                .padding(.horizontal, 6).frame(minHeight: 48).contentShape(Rectangle())
                        }.buttonStyle(DirectoryRowStyle()).accessibilityIdentifier("drawer-directory-preview-more")
                    }
                }.padding(.top, 4).padding(.bottom, 16)
                    .coordinateSpace(name: "directory-viewport-content")
                    .background(DirectoryViewportObserver(viewport: viewport) {
                        guard let result = store.hostState.catalogQuery else { store.hostState.loadNextCatalogPage(); return }
                        guard result.query == state.networkQuery else { return }
                        if searching || state.showAllSessions || !result.previewsComplete {
                            store.hostState.loadNextCatalogPage()
                        }
                    })
                    .animation(reduceMotion ? nil : InteractionMotion.panel, value: "\(state.kind ?? "")|\(state.archived)|\(state.providerKey)|\(state.query)")
            }
            // As in the transcript, let the scroll view resolve shrinking content itself.
            .defaultScrollAnchor(.top)
            .scrollDismissesKeyboard(.interactively)
            .accessibilityIdentifier("drawer-session-list")
            if !store.pairings.isEmpty { hostSelector }
        }.padding(.horizontal, 16).padding(.vertical, 8)
            .onAppear(perform: resolveExpansion)
            .onChange(of: directories.map(\.path)) { _, _ in resolveExpansion() }
            .onChange(of: store.selectedHostId) { _, _ in state.providerKey = "current"; restartExpansion() }
            .onChange(of: filterKind) { _, _ in restartExpansion() }
            .onChange(of: state.archived) { _, _ in restartExpansion() }
            .onChange(of: state.providerKey) { _, _ in restartExpansion() }
            .onChange(of: request.currentProvider) { _, _ in restartExpansion() }
            .onChange(of: state.query) { _, _ in restartExpansion() }
            .onChange(of: directories.flatMap(\.sessions).map(\.sessionId)) { _, ids in
                selectedSessionIds.formIntersection(ids)
            }
            .task(id: request) {
                let filter = request, source = catalog
                let facets = store.hostState.catalogQuery.flatMap { $0.query.agentKind == filterKind ? $0 : nil }
                let next = await directoryWorker.resolve(catalog: source, filter: filter,
                    knownProviders: facets?.providers ?? [], hasUnknown: facets?.unknownProvider == true)
                guard !Task.isCancelled else { return }
                incomingProjection = next
                if !viewport.scrolling { resolveExpansion() }
            }
            .task(id: networkQuery) {
                do { try await Task.sleep(nanoseconds: 250_000_000) } catch { return }
                store.hostState.setCatalogQuery(networkQuery)
            }
            .onChange(of: store.openClawNegotiated) { _, admitted in
                if !admitted && state.kind == "openclaw" { selectFilter(nil) }
            }
            .onChange(of: viewport.scrolling) { _, active in if !active { resolveExpansion() } }
            .onDisappear { selectedSessionIds = [] }
    }

    private var searching: Bool { !state.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var selectedSessions: [SessionSummary] {
        (displayedProjection?.sessions ?? []).filter { selectedSessionIds.contains($0.sessionId) }
    }
    private var selecting: Bool { !selectedSessionIds.isEmpty }

    private func beginSelection(_ id: String) {
        if !selectedSessionIds.contains(id) { OrbisHaptics.beginSelection() }
        searchFocused = false
        selectedSessionIds.insert(id)
    }

    private func toggleSelection(_ id: String) {
        OrbisHaptics.selectionChanged()
        if selectedSessionIds.contains(id) { selectedSessionIds.remove(id) }
        else { selectedSessionIds.insert(id) }
    }

    private func archiveUnavailableReason(_ session: SessionSummary) -> String? {
        guard store.connection == .secured else { return L10n.tr("连接电脑后可操作") }
        guard let kind = session.agentKind else { return L10n.tr("尚未获取会话类型") }
        if kind == "openclaw", !store.openClawNegotiated { return L10n.tr("连接电脑后可操作") }
        if kind == "agyDesktop" || session.sessionId.hasPrefix("agy-desktop:") {
            if !store.agyDesktopNegotiated { return L10n.tr("连接电脑后可操作") }
            guard store.agyDesktopArchiveNegotiated else { return L10n.tr("不支持归档") }
        }
        if kind == "agy" || session.sessionId.hasPrefix("agy:") {
            guard store.agyNegotiated else { return L10n.tr("不支持归档") }
        }
        guard kind != "hermes", !AgentCatalog.isExtKind(kind) else { return L10n.tr("不支持归档") }
        guard !store.isArchiving(session.sessionId) else { return L10n.tr("处理中…") }
        guard session.archived != true else { return nil }
        let runtimes = store.runtimes.filter { $0.directorySessionId == session.sessionId || $0.sessionId == session.sessionId }
        guard !runtimes.isEmpty else { return nil }
        if kind == "pi" { return L10n.tr("请先退出 Pi 会话") }
        if kind == "claude" { return L10n.tr("请先退出 Claude Code 会话") }
        return runtimes.allSatisfy { $0.status == "idle" } ? nil : L10n.tr("等待任务完成后归档")
    }

    private func archiveSelection() {
        let sessions = selectedSessions
        guard !sessions.isEmpty, sessions.allSatisfy({ archiveUnavailableReason($0) == nil }) else { return }
        for session in sessions { store.archive(session, archived: !state.archived) }
        selectedSessionIds = []
    }

    private var filterAccessibilityLabel: String {
        let agent = filterKind.map(filterTitle) ?? L10n.tr("全部")
        return L10n.tr("筛选会话：{0}", hasProviderFilter ? L10n.tr("{0}，{1}", agent, providerLabel) : agent)
    }

    private var filterMenuItems: [OrbisMenuItem] {
        var visibleKinds = AgentCatalog.drawerFilterOrder.filter { kind in
            guard enabledAgentKinds?.contains(kind) != false, !unifiedCodex || kind != "codexDesktop" else { return false }
            if kind == "opencode", store.activeConnection.openCodeAvailability != nil { return true }
            if kind == kimiCodeKind { return store.activeConnection.kimiCodeSupported }; if kind == kimiCodeDesktopKind { return store.activeConnection.kimiCodeDesktopSupported }; if kind == "openclaw", !store.openClawNegotiated { return false }; if kind == "agyDesktop", !store.agyDesktopNegotiated { return false }; if kind == "geminiWeb", !store.geminiWebNegotiated { return false }
            return !["dshDesktop", "openclaw", "hermes", "opencode", "agy", "agyDesktop", "geminiWeb"].contains(kind) || store.supportedAgents?.contains(kind) == true
                || store.launchableAgents?.contains(kind) == true || catalog.sessions.contains { $0.agentKind == kind }
        }
        for kind in availableExtFilterKinds where !visibleKinds.contains(kind) {
            visibleKinds.append(kind)
        }
        return [OrbisMenuItem(title: L10n.tr("全部"), symbol: "line.3.horizontal.decrease", checked: filterKind == nil) { selectFilter(nil) }]
        + visibleKinds.map { kind in
            let providers = kind == "codex" || kind == "codexDesktop"
                ? sessionProviderOptions(catalog.sessions, kind: kind, current: store.currentProvider(for: kind)) : []
            return OrbisMenuItem(title: unifiedCodex && kind == "codex" ? "Codex" : filterTitle(kind), agentKind: kind, checked: filterKind == kind,
                children: providers.map { option in
                    OrbisMenuItem(title: option.label, checked: state.kind == kind && effectiveProviderKey == option.key) {
                        selectFilter(kind, provider: option.key)
                    }
                }) { selectFilter(kind) }
        }
    }

    private func selectFilter(_ kind: String?, provider: String = "current") {
        state.kind = kind
        state.providerKey = provider
    }

    /// 只在需要时挑选默认目录：保留用户手动展开或收起的选择，直到目录清单换了一批。
    /// 与 Android 一样展开最近使用的目录，搜索时展开第一条结果。
    private func resolveExpansion() {
        let current = directories
        if state.needsDefaultExpansion {
            guard !current.isEmpty else { return }
            state.expandedPath = current.first?.path
            state.needsDefaultExpansion = false
            state.showAllSessions = false
        } else if let path = state.expandedPath {
            let key = workspaceDirectoryGroupKey(path)
            if let matched = current.first(where: { workspaceDirectoryGroupKey($0.path) == key }) {
                if matched.path != path { state.expandedPath = matched.path }
            } else {
                state.expandedPath = current.first?.path
                state.showAllSessions = false
            }
        }
    }

    private func restartExpansion() {
        selectedSessionIds = []
        state.showAllDirectories = false
        state.needsDefaultExpansion = true
        resolveExpansion()
    }

    private func toggle(_ path: String) {
        let same = state.expandedPath.map { workspaceDirectoryGroupKey($0) == workspaceDirectoryGroupKey(path) } ?? false
        state.expandedPath = same ? nil : path
        state.showAllSessions = false
        searchFocused = false
    }

    private var emptyTitle: String {
        if state.kind == "opencode", store.connection == .secured, let message = store.activeConnection.openCodeAvailability?.message { return message }
        if searching { return L10n.tr("没有找到匹配的目录或会话") }
        if state.archived { return L10n.tr("没有已归档的会话") }
        if hasProviderFilter && effectiveProviderKey == "current" && store.currentProvider(for: state.kind ?? "codex") == nil { return L10n.tr("尚未获取当前 provider") }
        return filterKind.map { L10n.tr("没有{0}会话", filterTitle($0)) } ?? L10n.tr("还没有可显示的会话")
    }

    private func directoryGroup(_ directory: SessionDirectory, selectedIds: Set<String>) -> some View {
        let expanded = state.expandedPath.map { workspaceDirectoryGroupKey($0) == workspaceDirectoryGroupKey(directory.path) } ?? false
        let facts = store.hostState.catalogQuery.flatMap { $0.query == state.networkQuery ? $0 : nil }
        let total = max(directory.sessions.count, directoryTotalForPath(facts?.directoryTotals, cwd: directory.path))
        let hidden = total - directorySessionPreviewLimit
        let visible = expanded && (state.showAllSessions || searching || hidden <= 0) ? directory.sessions : Array(directory.sessions.prefix(directorySessionPreviewLimit))
        return VStack(spacing: 0) {
            OrbisMotionButton { toggle(directory.path) } label: {
                HStack(spacing: 8) {
                    Image(systemName: expanded ? "folder.fill" : "folder").font(.system(size: 20)).frame(width: 20)
                        .foregroundStyle(expanded ? OrbisPalette(scheme).text : OrbisPalette(scheme).secondary)
                    Text(directoryTitle(directory.path).isEmpty ? L10n.tr("未记录目录") : directoryTitle(directory.path)).font(.orbisLabel(.semibold)).lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text("\(total)").font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                    Image(systemName: "chevron.right").font(.system(size: 16))
                        .rotationEffect(.degrees(expanded ? 90 : 0)).animation(reduceMotion ? nil : .orbisCollapse, value: expanded)
                }.padding(.horizontal, 8).frame(minHeight: 48).contentShape(Rectangle())
            }.buttonStyle(DirectoryRowStyle())
                .accessibilityLabel(L10n.tr("{0}目录 {1}，{2} 个会话", expanded ? L10n.tr("收起") : L10n.tr("展开"), directory.path, total))
                .accessibilityIdentifier("drawer-directory-" + directory.path)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("directory-viewport-content")) } action: { viewport.record("directory:" + directory.id, frame: $0) }
            OrbisCollapse(expanded: expanded) {
                VStack(spacing: 0) {
                    ForEach(visible) { session in
                        sessionRow(session, selected: selectedIds.contains(session.sessionId), selecting: !selectedIds.isEmpty)
                            .id(session.sessionId + "|" + state.query)
                            .transition(.opacity.combined(with: .offset(y: 4)))
                            .onGeometryChange(for: CGRect.self) { $0.frame(in: .named("directory-viewport-content")) } action: { viewport.record("session:" + session.sessionId, frame: $0) }
                    }
                    if hidden > 0 && !searching {
                        OrbisMotionButton { state.showAllSessions.toggle() } label: {
                            HStack(spacing: 4) {
                                Text(state.showAllSessions ? L10n.tr("收起较早会话") : L10n.tr("查看全部 {0} 条", total))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Image(systemName: state.showAllSessions ? "chevron.up" : "chevron.right")
                            }.font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).accent).frame(minHeight: 48).contentShape(Rectangle())
                        }.buttonStyle(DirectoryRowStyle()).accessibilityIdentifier("drawer-session-preview-more")
                    }
                    if !directory.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        OrbisMotionButton { onNewSession(directory.path) } label: {
                            Label(L10n.tr("新建会话"), systemImage: "plus").font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).accent)
                                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading).contentShape(Rectangle())
                        }.buttonStyle(DirectoryRowStyle()).disabled(store.connection != .secured || store.activatingSessionId != nil)
                            .accessibilityLabel(L10n.tr("在此目录新建会话"))
                    }
                }.padding(.leading, 32).padding(.bottom, 8)
                    .overlay(alignment: .leading) {
                        OrbisPalette(scheme).outline.frame(width: 1).padding(.leading, 16).allowsHitTesting(false)
                    }
            }
        }
    }

    private func sessionRow(_ session: SessionSummary, selected: Bool, selecting: Bool) -> some View {
        let runtime = catalog.runtimeBySession[session.sessionId]
        let unavailable = selecting ? archiveUnavailableReason(session) : nil
        return OrbisMotionButton {
            searchFocused = false
            if selecting { toggleSelection(session.sessionId) }
            else if session.archived == true { onOpenHistory(session) }
            else if runtime != nil, let problem = store.providerMismatch(session) { showMismatch(problem) }
            else { onOpenSession(session) }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    ZStack {
                        AgentEmblem(kind: session.agentKind ?? inferredCatalogAgentKind(session.sessionId), size: 16, recessed: false)
                            .opacity(store.activatingSessionId == session.sessionId ? 0 : 1)
                        if store.activatingSessionId == session.sessionId { ProgressView().controlSize(.mini) }
                    }.frame(width: 16, height: 16)
                    Text(catalog.titles[session.sessionId] ?? session.sessionId).font(.orbisLabel())
                        .foregroundStyle(OrbisPalette(scheme).text)
                        .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    if let unavailable {
                        Text(unavailable).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                            .lineLimit(1).frame(width: 56).accessibilityLabel(unavailable)
                    } else if let runtime, !["idle", "unknown"].contains(runtime.presentationStatus) {
                        RuntimeStatusLabel(status: runtime.presentationStatus, title: runtime.presentationTitle)
                    } else if session.modifiedAt > 0 {
                        Text(sessionTimeTitle(session.modifiedAt)).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary).lineLimit(1)
                    }
                    if selecting { OrbisSelectionIndicator(selected: selected, selecting: true) }
                }
                if let error = store.sessionOperationErrors[session.sessionId] {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error)
                        .lineLimit(2).padding(.leading, 24)
                        .accessibilityIdentifier("drawer-session-error-" + session.sessionId)
                }
            }.padding(.trailing, 4).padding(.vertical, store.sessionOperationErrors[session.sessionId] == nil ? 0 : 6).frame(minHeight: 48).contentShape(Rectangle())
        }.buttonStyle(DirectoryRowStyle(selected: selected))
            .disabled(store.activatingSessionId != nil && !selecting)
            .highPriorityGesture(LongPressGesture().onEnded { _ in beginSelection(session.sessionId) })
            .accessibilityIdentifier("drawer-session-" + session.sessionId)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityHint(sessionOtherProvider(session, current: store.currentProvider(for: session.agentKind ?? "")) ?? "")
            .accessibilityAction(named: L10n.tr("选择会话")) { beginSelection(session.sessionId) }
    }

    private func showMismatch(_ problem: String) {
        overlay.showDialog(L10n.tr("需要切换 provider"), message: problem, actions: [
            OrbisDialogAction(title: L10n.tr("取消"), role: .cancel),
            OrbisDialogAction(title: L10n.tr("设置"), action: onProviders)
        ])
    }

    private var hostSelector: some View {
        VStack(spacing: 8) {
            OrbisPalette(scheme).outline.opacity(0.6).frame(height: 1).padding(.horizontal, 12).padding(.top, 10)
            if let error = store.pairingError {
                Label(error, systemImage: "exclamationmark.circle").font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error).frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 12)
            }
            // The only place to add or unpair a computer (ADR-0046 §5).
            OrbisMotionButton {
                overlay.showMenu(hostSwitchMenuItems(store, onAddHost: onAddHost, onUnpair: onUnpair), from: hostMenuAnchor.frame)
            } label: {
                HStack(spacing: 10) {
                    OrbisActionSymbol(systemName: "desktopcomputer").foregroundStyle(OrbisPalette(scheme).secondary)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(store.selectedHost?.hostName ?? L10n.tr("未连接")).font(.orbisLabel(.semibold)).lineLimit(1)
                        HStack(spacing: 4) {
                            Circle().fill(store.connection == .secured ? OrbisPalette(scheme).success : OrbisPalette(scheme).secondary)
                                .frame(width: 5, height: 5)
                            Text(store.connection == .secured ? L10n.tr("已连接") : L10n.tr("离线")).font(.orbisCaption())
                                .accessibilityIdentifier("drawer-host-status")
                        }.foregroundStyle(OrbisPalette(scheme).secondary)
                    }
                    Spacer()
                    if store.pairings.count > 1 {
                        Text(L10n.tr("{0} 台", store.pairings.count)).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                    }
                    OrbisActionSymbol(systemName: "chevron.right").imageScale(.small).foregroundStyle(OrbisPalette(scheme).secondary)
                }.padding(8).frame(minHeight: 48).contentShape(Rectangle())
            }.buttonStyle(DirectoryRowStyle()).orbisAnchor(hostMenuAnchor)
                .accessibilityLabel(L10n.tr("电脑，当前 {0}", store.selectedHost?.hostName ?? L10n.tr("未选择")))
                .accessibilityIdentifier("drawer-host-switcher")
        }.padding(.bottom, 4)
    }
}

private struct DirectoryRowStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    var selected = false
    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        return configuration.label.environment(\.orbisGlyphPressed, configuration.isPressed)
            .background {
                Color.clear.neuSurface(inset: configuration.isPressed, radius: 12,
                    intensity: configuration.isPressed ? 0.4 : 0, press: configuration.isPressed)
                    .overlay { OrbisSelectionFill(selected: selected, origin: nil, radius: 12, color: OrbisPalette(scheme).accent) }
                    .clipShape(shape).allowsHitTesting(false).accessibilityHidden(true)
            }
            .contentShape(shape)
            .orbisNested(layer: 0, innerRadius: 12)
    }
}

private func filterTitle(_ kind: String) -> String {
    if kind == kimiCodeKind { return L10n.tr("Kimi Code Web") }
    return AgentCatalog.drawerFilterTitle(for: kind) ?? agentTitle(kind)
}

/// Agents with a second native entry: the emblem stays one family, the variant is chosen beside it.
private func agentFamily(_ kind: String) -> String {
    AgentCatalog.family(for: kind)
}
private func agentVariants(_ family: String) -> [String] {
    AgentCatalog.variants(for: family)
}
private func agentVariantTitle(_ kind: String) -> String {
    if kind == kimiCodeKind { return L10n.tr("Kimi Code Web") }
    return AgentCatalog.variantTitle(for: kind) ?? agentTitle(kind)
}

/// A local draft is the first step of creating a session. Nothing is sent to the
/// computer until starting explicitly, with an optional first sentence through the existing ledgers.
private func isBotInternalDraftWorkspacePath(_ rawPath: String?) -> Bool {
    guard let trimmed = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return false
    }
    return trimmed.range(
        of: #"[\\/]\.orbis(?:-[^\\/]+)?[\\/]bots?(?:[\\/]|$)"#,
        options: [.regularExpression, .caseInsensitive]
    ) != nil
}

private func isEligibleUserDraftRuntime(_ runtime: RuntimeSummary) -> Bool {
    !runtime.cwd.isEmpty &&
        runtime.botRole == nil &&
        runtime.runtimeId != "orbis-bot" &&
        !runtime.runtimeId.hasPrefix("orbis-bot:") &&
        runtime.sessionId != "orbis-bot" &&
        !(runtime.sessionId?.hasPrefix("orbis-bot:") ?? false) &&
        !isBotInternalDraftWorkspacePath(runtime.cwd)
}

struct SessionDraftView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @Environment(\.orbisVisible) private var visible
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var overlay: OrbisOverlay
    @Environment(\.orbisAppearance) private var appearance
    @AppStorage("orbis.lastDraftAgent") private var persistedAgent = "codex"
    @State private var agent = "codex"
    @State private var allowUnavailableOpenCode = false
    @State private var text = ""
    @ObservedObject var owner: HostConnection
    let presetCwd: String?
    let closeRequest: Int
    let onSubmitted: (HostConnection.LaunchState, CGRect) -> Void
    let onCancel: (Bool) -> Void
    let onImportSubmit: ((String, String, String) -> Void)?
    @State private var path: String?
    @State private var choosingDirectory = false
    @State private var cancelling = false
    @State private var risen = false
    @State private var frame: CGRect = .zero
    @State private var familyFrames: [String: CGRect] = [:]
    @State private var codexLabelFrame: CGRect = .zero
    @State private var focused = false
    @State private var choosingConfiguration = false
    @State private var configurationPanel = "model"
    @State private var proposedPermissions: [String: String] = [:]
    init(owner: HostConnection, presetCwd: String?, closeRequest: Int, onSubmitted: @escaping (HostConnection.LaunchState, CGRect) -> Void, onCancel: @escaping (Bool) -> Void, onImportSubmit: ((String, String, String) -> Void)? = nil) {
        self.owner = owner; self.presetCwd = presetCwd; self.closeRequest = closeRequest; self.onSubmitted = onSubmitted; self.onCancel = onCancel
        self.onImportSubmit = onImportSubmit
        _path = State(initialValue: presetCwd)
        _agent = State(initialValue: UserDefaults.standard.string(forKey: "orbis.lastDraftAgent") ?? "codex")
    }
    private var draftRuntime: RuntimeSummary { RuntimeSummary(runtimeId: "local-new-session", name: "", cwd: "", status: "idle", sessionId: "local-new-session", agentKind: agent) }
    private var pathRuntime: RuntimeSummary { RuntimeSummary(runtimeId: "local-new-session-path", name: "", cwd: "", status: "idle", sessionId: "local-new-session-path", agentKind: agent) }
    private var allowed: [String] {
        let enabled = owner.enabledAgentKinds
        let choices = owner.launchableAgents ?? owner.supportedAgents ?? (enabled == nil ? ["pi", "codex"] : [])
        return choices.filter {
            enabled?.contains($0) != false &&
                ($0 != "agy" || owner.agyNegotiated) &&
                ($0 != "agyDesktop" || owner.agyDesktopNegotiated) &&
                supportsGeminiWeb(kind: $0, negotiated: owner.geminiWebNegotiated) &&
                (!AgentCatalog.isExtKind($0) || owner.extAgentsNegotiated)
        }.filter { supportsKimiCode(kind: $0, web: owner.kimiCodeSupported, desktop: owner.kimiCodeDesktopSupported) }.filter { $0 != "openclaw" || owner.openClawNegotiated }
    }
    private var family: String { agentFamily(agent) }
    private func launchLabel(_ kind: String) -> String {
        if owner.unifiedCodexHistory && agentFamily(kind) == "codex" { return (kind == "codexDesktop" ? CodexLaunchMode.desktop : .terminal).title }
        return agentVariantTitle(kind)
    }
    private var openCode: OpenCodeAvailability? { owner.connection == .secured && owner.enabledAgentKinds?.contains("opencode") != false ? owner.openCodeAvailability : nil }
    private var showsOpenCode: Bool { openCode != nil || (owner.connection == .secured && allowed.contains("opencode")) }
    private var openClawDiagnostic: String? { owner.openClawDraftDiagnostic() }
    private var agentChoices: [String] {
        var all = AgentCatalog.draftFamilyOrder.filter { kind in
            switch kind {
            case "opencode": return showsOpenCode
            case kimiCodeKind, "agy": return agentVariants(kind).contains(where: allowed.contains)
            case "openclaw": return allowed.contains(kind) || openClawDiagnostic != nil
            case "hermes", "geminiWeb": return allowed.contains(kind)
            default: return true
            }
        }
        if owner.extAgentsNegotiated {
            var seen = Set(all)
            for kind in (owner.customAgents.map(\.kind) + allowed.filter(AgentCatalog.isExtKind)) where allowed.contains(kind) && seen.insert(kind).inserted {
                all.append(kind)
            }
        }
        guard let enabled = owner.enabledAgentKinds else { return all }
        return all.filter { agentVariants($0).contains(where: enabled.contains) }
    }
    private func canChoose(_ kind: String) -> Bool {
        if kind == "openclaw" { return owner.canLaunchOpenClaw }
        return (kind != "opencode" || (owner.connection == .secured && openCode?.canStart != false)) && agentVariants(kind).contains(where: allowed.contains)
    }
    private func canSelect(_ kind: String) -> Bool {
        canChoose(kind) || (kind == "opencode" && showsOpenCode) || (kind == "openclaw" && openClawDiagnostic != nil)
    }
    private var canUseSelectedAgent: Bool {
        owner.enabledAgentKinds?.contains(agent) != false && (!["opencode", "openclaw"].contains(agent) || canChoose(agent))
    }
    /// Both native entries of this family can start here, so the variant is a real choice.
    private var hasVariants: Bool { agentVariants(family).count > 1 && agentVariants(family).filter(allowed.contains).count > 1 }
    private var currentPath: String? { path ?? presetCwd ?? (onImportSubmit == nil ? owner.workDirectoryBrowse?.path : nil) }
    private var hasMessage: Bool { onImportSubmit != nil || !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var configuration: SessionConfigurationSnapshot? {
        owner.sessionConfiguration.flatMap { $0.agentKind == agent && $0.cwd == currentPath ? $0 : nil }
    }
    private var ownsOpenClawConfigurationRead: Bool {
        agent == "openclaw" && owner.supportsSessionConfiguration(for: agent) &&
            owner.openClawConfigurationCwd != nil && owner.openClawConfigurationCwd == currentPath
    }
    private var hasOpenClawConfigurationFeedback: Bool {
        ownsOpenClawConfigurationRead && (owner.sessionConfigurationRequest != nil || owner.sessionConfigurationError != nil)
    }
    private var retainsOpenClawDraft: Bool {
        agent == "openclaw" && !canChoose("openclaw") && (hasOpenClawConfigurationFeedback || openClawDiagnostic != nil)
    }
    private var configurationModel: SessionConfigurationModel? {
        configuration?.catalog.models.first { $0.value == owner.sessionConfigurationValues.model }
    }
    private var agentPresetSetting: PermissionManagement.Setting? {
        configuration?.catalog.permissions.first { $0.id == "agent-preset" && $0.disabledReason == nil }
    }
    private var agentPresetTitle: String {
        guard let setting = agentPresetSetting else { return L10n.tr("电脑端默认") }
        let current = owner.sessionConfigurationValues.permissions?["agent-preset"] ?? setting.currentValue
        return (setting.options.first { $0.value == current }?.label).map { L10n.hostText($0) }
            ?? current ?? L10n.tr("电脑端默认")
    }
    private var geminiWebTaskModeLocksThinking: Bool {
        agent == "geminiWeb" && (owner.sessionConfigurationValues.permissions?["geminiWeb.mode"] ?? "task") != "chat"
    }
    private var thinkingTitle: String {
        if geminiWebTaskModeLocksThinking { return L10n.tr("任务模式不支持") }
        return (configurationModel?.thinking.first { $0.value == owner.sessionConfigurationValues.thinking }?.label)
            .map { L10n.hostText($0) } ?? owner.sessionConfigurationValues.thinking ?? L10n.tr("默认深度")
    }
    private var draftPermissionSettings: [PermissionManagement.Setting] {
        configuration?.catalog.permissions.filter { $0.id != "agent-preset" } ?? []
    }
    private var permissionSummary: String {
        guard configuration != nil else { return L10n.tr("权限") }
        let labels = draftPermissionSettings.compactMap { setting in
            setting.options.first { $0.value == owner.sessionConfigurationValues.permissions?[setting.id] }?.label
        }
        return labels.isEmpty ? L10n.tr("电脑端默认") : labels.map { L10n.hostText($0) }.joined(separator: " · ")
    }

    private var requiresConfirmedConfiguration: Bool {
        owner.supportsSessionConfiguration(for: agent)
    }

    private var canStart: Bool {
        currentPath?.isEmpty == false &&
            owner.connection == .secured && owner.activatingSessionId == nil && allowed.contains(agent) && canChoose(family) &&
            (!requiresConfirmedConfiguration || configuration != nil && owner.sessionConfigurationRequest == nil && owner.sessionConfigurationError == nil) &&
            (agentFamily(agent) != kimiCodeKind || configuration != nil) && (agent != "openclaw" || configuration != nil && owner.sessionConfigurationError == nil) &&
            (onImportSubmit == nil || owner.canLaunchExternalImport && configuration != nil && owner.sessionConfigurationRequest == nil && owner.sessionConfigurationError == nil)
    }
    var body: some View {
        let p = OrbisPalette(scheme)
        VStack(alignment: .leading, spacing: 12) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) {
                    agentButtons(agentChoices)
                    Spacer(minLength: 0)
                    agentLabel
                }
                VStack(alignment: .leading, spacing: 4) {
                    agentButtons(Array(agentChoices.prefix(5)))
                    if agentChoices.count > 5 { agentButtons(Array(agentChoices.dropFirst(5))) }
                    agentLabel.frame(maxWidth: .infinity, alignment: .trailing)
                }
            }
            if owner.enabledAgentKinds?.isEmpty == true {
                Text(L10n.tr("没有已启用的 Agent")).font(.orbisCaption()).foregroundStyle(p.secondary)
                    .accessibilityIdentifier("draft-no-enabled-agents")
            }
            if let message = OpenCodeAvailability.draftNotice(selectedAgent: agent, availability: openCode) {
                Text(message).font(.orbisCaption()).foregroundStyle(p.secondary)
                    .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("draft-opencode-unavailable")
            }
            OrbisMotionButton { focused = false; choosingDirectory = true } label: {
                HStack(spacing: 8) {
                    Image(systemName: "folder").font(.system(size: 16))
                    Text(currentPath ?? L10n.tr("选择工作目录")).font(.orbisCaption(mono: true)).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0); Image(systemName: "chevron.down").font(.orbisCaption())
                }.foregroundStyle(p.secondary).frame(minHeight: 48).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityIdentifier("draft-directory")
            if agent == "openclaw" {
                // A reply to this draft takes precedence over the general backend diagnosis.
                if hasOpenClawConfigurationFeedback, let error = owner.sessionConfigurationError {
                    Text(L10n.hostText(error)).font(.orbisCaption()).foregroundStyle(p.error)
                        .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("draft-openclaw-config-error")
                    OrbisMotionButton { loadConfiguration() } label: { Text(L10n.tr("重试")) }.buttonStyle(.plain)
                        .disabled(owner.connection != .secured || !canChoose(family))
                } else if hasOpenClawConfigurationFeedback {
                    Text(L10n.tr("正在确认配置…")).font(.orbisCaption()).foregroundStyle(p.secondary)
                } else if let message = openClawDiagnostic {
                    Text(message).font(.orbisCaption()).foregroundStyle(p.secondary)
                        .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("draft-openclaw-unavailable")
                }
            } else if !canUseSelectedAgent {
                // Keep the draft without settings belonging to a retired or unavailable source.
            } else if owner.supportsSessionConfiguration(for: agent) {
                if agentFamily(agent) != kimiCodeKind {
                    // S55 / SC79: the model owns a row; permission text cannot resize either value.
                    VStack(spacing: 8) {
                        configurationButton(L10n.tr("模型"), value: configurationModel?.label ?? L10n.tr(configuration == nil ? "模型" : "电脑端默认"),
                            panel: "model", enabled: configuration?.catalog.models.isEmpty == false)
                        if let presetSetting = agentPresetSetting {
                            configurationButton(L10n.tr("会话模式"), value: agentPresetTitle,
                                panel: "mode", enabled: !presetSetting.options.isEmpty)
                        }
                        HStack(spacing: 8) {
                            configurationButton(L10n.tr("思考深度"), value: thinkingTitle, panel: "thinking",
                                enabled: !geminiWebTaskModeLocksThinking && configurationModel?.thinking.isEmpty == false)
                            if agent != "opencode" {
                                configurationButton(L10n.tr("权限"), value: nil, panel: "permissions", enabled: configuration != nil && !draftPermissionSettings.isEmpty)
                            }
                        }
                    }
                }
                if let error = owner.sessionConfigurationError {
                    OrbisStatusWithInfo(title: L10n.tr("设置未确认"), message: L10n.hostText(error), error: true)
                    OrbisMotionButton { loadConfiguration() } label: { Text(L10n.tr("刷新")) }.buttonStyle(.plain)
                } else if owner.sessionConfigurationRequest != nil || (configuration == nil && owner.connection == .secured && currentPath?.isEmpty == false && canUseSelectedAgent) {
                    Text(L10n.tr("正在确认配置…")).font(.orbisCaption()).foregroundStyle(p.secondary)
                }
            } else {
                OrbisStatusWithInfo(title: L10n.tr("电脑端默认"), message: L10n.tr("升级电脑端后可在此选择模型、思考深度和权限"))
            }
            if let error = owner.sessionLaunchError {
                Text(L10n.hostText(error)).font(.orbisCaption()).foregroundStyle(p.error)
            }
            if owner.canReviewPreviousLaunch && onImportSubmit == nil {
                OrbisMotionButton { owner.reviewPreviousLaunch() } label: { Text(L10n.tr("核对原启动")) }.buttonStyle(.plain)
            }
            HStack(alignment: .bottom, spacing: 8) {
                OrbisDraftEditor(text: $text, focused: Binding(get: { focused }, set: { focused = $0 }),
                    placeholder: !canUseSelectedAgent ? L10n.tr("输入消息") : L10n.tr("让 {0} 做什么？", owner.unifiedCodexHistory && family == "codex" ? "Codex" : agent == "codexDesktop" || agent == "dshDesktop" || agent == "agyDesktop" ? agentVariantTitle(agent) : agentTitle(agent)),
                    ink: UIColor(p.text), placeholderInk: UIColor(p.secondary),
                    onEdit: { value, marked, _, _ in
                        text = value
                        owner.clearSessionLaunchValidationError()
                        if onImportSubmit == nil { owner.editDraft(value, for: draftRuntime, persist: !marked) }
                    }, onSubmit: submit, onCancel: cancel)
                    .padding(.horizontal, 12).padding(.vertical, 10)
                    .fixedSize(horizontal: false, vertical: true).frame(minHeight: 56)
                    .orbisField(focused: focused)
                OrbisIconButton(symbol: hasMessage ? "arrow.up" : "play.fill", label: L10n.tr(hasMessage ? "发送" : "启动"), tint: p.agent(agent), action: submit)
                    .disabled(!canStart).accessibilityIdentifier("draft-send").padding(.bottom, 4)
            }
        }.opacity(risen ? 1 : 0).offset(y: risen ? 0 : 4)
            .neuSurface(inset: !risen, radius: 24, intensity: 0.65, padding: 16)
            .environment(\.orbisAccent, p.agent(agent)).tint(p.agent(agent))
            .accessibilityElement(children: .contain).accessibilityIdentifier("session-draft")
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame = $0 }
            .onAppear {
                // The home list is lazy and keeps this card's state under its fixed id, so a card
                // reopened after closing would come back still cancelling and never rise.
                cancelling = false; risen = false; allowUnavailableOpenCode = false
                agent = persistedAgent
                if onImportSubmit == nil {
                    text = owner.draft(for: draftRuntime)
                    let rememberedPath = owner.draft(for: pathRuntime)
                    if presetCwd == nil {
                        if !rememberedPath.isEmpty && !isBotInternalDraftWorkspacePath(rememberedPath) {
                            path = rememberedPath
                        } else if isBotInternalDraftWorkspacePath(path) {
                            path = nil
                        }
                    }
                    let returnedDraft = owner.takeReturnedLaunchDraft()
                    if presetCwd == nil, text.isEmpty, let draft = returnedDraft {
                        if !isBotInternalDraftWorkspacePath(draft.cwd) { path = draft.cwd }
                        if allowed.contains(draft.agentKind) { agent = draft.agentKind }
                        text = draft.text
                        owner.editDraft(text, for: draftRuntime)
                    }
                    if currentPath == nil || (presetCwd == nil && isBotInternalDraftWorkspacePath(currentPath)) {
                        let fallbackRuntimeCwd = owner.selectedRuntime.flatMap { isEligibleUserDraftRuntime($0) ? $0.cwd : nil }
                            ?? owner.runtimes.first(where: isEligibleUserDraftRuntime)?.cwd
                        let fallbackSessionCwd = owner.sessions.first(where: { !$0.cwd.isEmpty && !isBotInternalDraftWorkspacePath($0.cwd) })?.cwd
                        path = fallbackRuntimeCwd ?? fallbackSessionCwd
                    }
                }
                reconcileAgent(preferLaunchable: true)
                if currentPath == nil && onImportSubmit == nil { owner.browseDirectory() }
            }
            .task {
                if !reduced { try? await Task.sleep(for: .milliseconds(CloudFeedback.riseMs)) }
                guard !Task.isCancelled, !cancelling else { return }
                withAnimation(reduced ? nil : InteractionMotion.selection) { risen = true }
                if !reduced { try? await Task.sleep(for: .milliseconds(CloudFeedback.focusMs)) }
                if !Task.isCancelled && onImportSubmit == nil && !cancelling && visible && scenePhase == .active { focused = true }
            }
            // PERF-12: the native editor persists committed text without publishing each IME mark.
            .onChange(of: agent) { _, next in
                if allowed.contains(next) {
                    persistedAgent = next
                    if next == "opencode" { allowUnavailableOpenCode = true }
                } else if next != "opencode" {
                    allowUnavailableOpenCode = false
                }
            }
            .onChange(of: allowed) { _, _ in reconcileAgent(preferLaunchable: false) }
            .onChange(of: agentChoices) { _, _ in reconcileAgent(preferLaunchable: false) }
            .onChange(of: retainsOpenClawDraft) { wasRetained, isRetained in
                if wasRetained && !isRetained && agent == "openclaw" { reconcileAgent(preferLaunchable: false) }
            }
            .onChange(of: presetCwd) { _, value in if let value { path = value } }
            .onChange(of: path) { _, value in if onImportSubmit == nil { owner.editDraft(value ?? "", for: pathRuntime) } }
            .onChange(of: closeRequest) { _, _ in cancel() }
            .onChange(of: visible) { _, active in if !active { focused = false } }
            .onChange(of: scenePhase) { _, phase in if phase != .active { focused = false } }
            .task(id: "\(owner.selectedHostId ?? "")|\(agent)|\(currentPath ?? "")|\(owner.connection == .secured)|\(owner.supportsSessionConfiguration(for: agent))|\(canChoose(family))") { loadConfiguration() }
            .onKeyPress(.escape) { cancel(); return .handled }
            .orbisBottomSheet(isPresented: $choosingDirectory) { directorySheet.orbisSheet([.large]) }
            .orbisBottomSheet(isPresented: $choosingConfiguration) { configurationSheet.orbisSheet(configurationPanel == "permissions" ? [.large] : [.medium, .large]) }
    }
    private func agentButtons(_ kinds: [String]) -> some View {
        HStack(spacing: 4) {
            ForEach(kinds, id: \.self) { kind in
                let variants = agentVariants(kind), chosen = family == kind, available = canChoose(kind)
                OrbisMotionButton {
                    allowUnavailableOpenCode = kind == "opencode" && !available
                    agent = variants.first(where: allowed.contains) ?? kind
                } label: {
                    AgentEmblem(kind: kind, size: 20, recessed: false)
                        .saturation(chosen && available ? 1 : 0)
                        .opacity(chosen ? (available ? 1 : 0.6) : (available ? 0.4 : 0.25))
                        .frame(width: 36, height: 36)
                        .neuSurface(inset: chosen, radius: 18, intensity: chosen ? 0.4 : 0, concentric: false)
                        .frame(width: 48, height: 48).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(!canSelect(kind))
                    .accessibilityLabel(agentTitle(kind))
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { familyFrames[kind] = $0 }
                    .simultaneousGesture(LongPressGesture().onEnded { _ in if variants.count > 1 { showVariantChoices(kind) } })
                    .accessibilityActions {
                        ForEach(variants.dropFirst().filter(allowed.contains), id: \.self) { variant in
                            Button(launchLabel(variant)) { agent = variant }
                        }
                    }
                    .accessibilityIdentifier("draft-agent-" + kind).accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
    }
    private func reconcileAgent(preferLaunchable: Bool) {
        // Retain the selected draft while its read is pending or failed; Start still requires availability.
        if retainsOpenClawDraft { return }
        let next = reconcileDraftAgent(
            current: agent,
            allowed: allowed,
            choices: agentChoices,
            showsOpenCode: showsOpenCode,
            allowUnavailableOpenCode: allowUnavailableOpenCode,
            preferLaunchable: preferLaunchable,
            familyOf: agentFamily
        )
        allowUnavailableOpenCode = next.allowUnavailableOpenCode
        if next.agent != agent { agent = next.agent }
        if next.shouldPersist { persistedAgent = next.agent }
    }
    private func loadConfiguration() {
        if allowed.contains(agent), canChoose(family), let cwd = currentPath { owner.loadSessionConfiguration(agent: agent, cwd: cwd) }
    }
    @ViewBuilder private var agentLabel: some View {
        let p = OrbisPalette(scheme)
        if owner.enabledAgentKinds?.contains(agent) == false {
            EmptyView()
        } else if agentVariants(family).count > 1 {
            OrbisMotionButton { showVariantChoices(family, from: codexLabelFrame) } label: {
                let badge = AgentCatalog.variantBadge(for: agent)
                HStack(spacing: 6) {
                    Text(agentTitle(agent)).font(.orbisLabel(.semibold)).lineLimit(1)
                    Image(systemName: badge == "desktop" ? "desktopcomputer" : badge == "web" ? "globe" : "terminal")
                        .font(.system(size: 18)).accessibilityHidden(true)
                }.foregroundStyle(p.agent(agent)).frame(maxWidth: .infinity, minHeight: 48, alignment: .trailing)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain).disabled(!hasVariants)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { codexLabelFrame = $0 }
                .accessibilityLabel(agentTitle(agent)).accessibilityValue(launchLabel(agent))
                .accessibilityIdentifier(family == "codex" ? "draft-codex-version" : "draft-\(family)-version")
        } else {
            Text(agentTitle(agent)).font(.orbisLabel(.semibold)).foregroundStyle(p.agent(agent)).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private func configurationButton(_ title: String, value: String?, panel: String, enabled: Bool) -> some View {
        OrbisMotionButton {
            focused = false; configurationPanel = panel
            proposedPermissions = owner.sessionConfigurationValues.permissions ?? [:]; choosingConfiguration = true
        } label: {
            HStack(spacing: 8) {
                if let value {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(title).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary).lineLimit(1)
                        Text(value).font(panel == "model" ? .orbisBody(.semibold) : .orbisLabel(.semibold))
                            .foregroundStyle(OrbisPalette(scheme).text).lineLimit(1).truncationMode(.tail)
                    }.frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Image(systemName: "shield").font(.system(size: 16)).accessibilityHidden(true)
                    Text(title).font(.orbisLabel(.semibold)).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                }
                Image(systemName: "chevron.down").font(.system(size: 14)).accessibilityHidden(true)
            }.foregroundStyle(OrbisPalette(scheme).secondary).padding(.horizontal, 12).padding(.vertical, 8)
                .frame(maxWidth: .infinity, minHeight: 56).contentShape(Rectangle())
        }.buttonStyle(NeuButtonStyle(radius: 16)).disabled(!enabled || owner.sessionConfigurationRequest != nil)
            .frame(maxWidth: .infinity)
            .accessibilityLabel(title).accessibilityValue(panel == "permissions" ? permissionSummary : value ?? "")
            .accessibilityIdentifier("draft-config-" + panel)
    }
    private var configurationSheet: some View {
        VStack(spacing: 12) {
            OrbisPageHeader(title: L10n.tr(configurationPanel == "model" ? "模型" : configurationPanel == "thinking" ? "思考深度" : configurationPanel == "mode" ? "会话模式" : "新会话权限"), closes: true,
                            back: { choosingConfiguration = false }) {
                if let notice = configuration?.catalog.notice {
                    OrbisInfoButton(title: L10n.tr("新会话配置"), message: L10n.hostText(notice))
                }
            }
            if configurationPanel == "permissions", configuration != nil {
                OrbisPermissionChoices(settings: draftPermissionSettings, values: proposedPermissions,
                    currentValues: owner.sessionConfigurationValues.permissions ?? [:], enabled: owner.connection == .secured && owner.sessionConfigurationRequest == nil) { id, value in
                        proposedPermissions[id] = value
                        if id == "sandbox" && value == "dangerFullAccess" { proposedPermissions["network"] = "enabled" }
                    }
                if !draftPermissionSettings.isEmpty {
                    OrbisActionButton(title: L10n.tr("应用到新会话")) {
                        var value = owner.sessionConfigurationValues; value.permissions = proposedPermissions
                        choosingConfiguration = false; owner.saveSessionConfiguration(value)
                    }.disabled(owner.connection != .secured || owner.sessionConfigurationRequest != nil || proposedPermissions == (owner.sessionConfigurationValues.permissions ?? [:]))
                        .padding(.horizontal, 16).padding(.bottom, 16).accessibilityIdentifier("draft-permissions-apply")
                }
            } else {
                ScrollView {
                    VStack(spacing: 10) {
                        if configurationPanel == "model", let config = configuration {
                            ForEach(config.catalog.models) { model in
                                OrbisChoiceRow(title: model.label, subtitle: "", selected: owner.sessionConfigurationValues.model == model.value) {
                                    var value = owner.sessionConfigurationValues; value.model = model.value
                                    if !model.thinking.contains(where: { $0.value == value.thinking }) { value.thinking = model.defaultThinking }
                                    choosingConfiguration = false; owner.saveSessionConfiguration(value)
                                }
                            }
                        } else if configurationPanel == "mode", let presetSetting = configuration?.catalog.permissions.first(where: { $0.id == "agent-preset" }) {
                            let currentMode = owner.sessionConfigurationValues.permissions?["agent-preset"] ?? presetSetting.currentValue
                            ForEach(presetSetting.options) { option in
                                OrbisChoiceRow(
                                    title: L10n.hostText(option.label),
                                    subtitle: option.description.map { L10n.hostText($0) } ?? "",
                                    selected: currentMode == option.value
                                ) {
                                    var value = owner.sessionConfigurationValues
                                    var permissions = value.permissions ?? [:]
                                    permissions["agent-preset"] = option.value
                                    value.permissions = permissions
                                    choosingConfiguration = false
                                    owner.saveSessionConfiguration(value)
                                }.accessibilityIdentifier("draft-mode-option-" + option.value)
                            }
                        } else {
                            ForEach(configurationModel?.thinking ?? []) { option in
                                HStack(spacing: 0) {
                                    OrbisChoiceRow(title: L10n.hostText(option.label), subtitle: "", selected: owner.sessionConfigurationValues.thinking == option.value) {
                                        var value = owner.sessionConfigurationValues; value.thinking = option.value
                                        choosingConfiguration = false; owner.saveSessionConfiguration(value)
                                    }
                                    if let description = option.description, !description.isEmpty {
                                        OrbisInfoButton(title: L10n.hostText(option.label), message: L10n.hostText(description))
                                    }
                                }
                            }
                        }
                    }.padding(16)
                }
            }
        }
    }
    private var directorySheet: some View {
        VStack(spacing: 16) {
            OrbisPageHeader(title: L10n.tr("在哪个目录里开始"), closes: true, back: { choosingDirectory = false }) { EmptyView() }
            ScrollView { RemoteDirectoryView(owner: owner) }
            OrbisActionButton(title: L10n.tr("选择这个目录"), symbol: "checkmark") {
                path = owner.workDirectoryBrowse?.path; choosingDirectory = false
            }.disabled(owner.workDirectoryBrowse?.path?.isEmpty != false || owner.workDirectoryBrowse?.loading != false || owner.workDirectoryBrowse?.error != nil)
        }.padding(16).onAppear { owner.browseDirectory(currentPath) }
            .onDisappear { owner.dismissWorkDirectoryBrowser() }
    }
    /// Desktop entries stay variants of their Agent family instead of extra primary Agents.
    private func showVariantChoices(_ family: String, from anchor: CGRect? = nil) {
        focused = false
        let choices = agentVariants(family).filter(allowed.contains).map { variant in
            OrbisMenuItem(title: launchLabel(variant), checked: agent == variant) {
                allowUnavailableOpenCode = false
                agent = variant
            }
        }
        if !choices.isEmpty { overlay.showMenu(choices, from: anchor ?? familyFrames[family] ?? .zero) }
    }
    private func cancel() {
        cancelling = true
        focused = false
        let retained = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        withAnimation(reduced ? nil : InteractionMotion.selection) { risen = false }
        if reduced { onCancel(retained) }
        else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { onCancel(retained) } }
    }
    private func submit() {
        guard canStart, let cwd = currentPath else { return }
        let sentence = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if let onImportSubmit { focused = false; onImportSubmit(agent, cwd, sentence); return }
        guard owner.createSession(agentKind: agent, cwd: cwd, firstMessage: sentence), let launch = owner.launching else { return }
        owner.saveDraft("", for: draftRuntime)
        text = ""; focused = false; OrbisHaptics.commit(); onSubmitted(launch, frame)
    }
}

/// FILE-BROWSER-01: one row for where the browser is and where to go next. The field shows the current folder
/// (empty at the computer's root); its button refreshes that folder, or opens the typed path once the text differs.
struct RemotePathField: View {
    @Binding var text: String
    let current: String?
    let loading: Bool
    let enabled: Bool
    let identifier: String
    let jumpIdentifier: String
    let focus: FocusState<Bool>.Binding
    let go: () -> Void
    let refresh: () -> Void
    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    var body: some View {
        HStack(spacing: 10) {
            TextField(current?.isEmpty == false ? L10n.tr("电脑路径") : L10n.tr("电脑根目录"), text: $text)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .font(.orbisCaption(mono: true)).focused(focus).orbisInput(focused: focus.wrappedValue)
                .submitLabel(.go).onSubmit(go)
                .accessibilityIdentifier(identifier)
            // Spinner and actions share one fixed slot so the field never reflows while loading.
            ZStack {
                if loading { ProgressView().controlSize(.small) }
                else if trimmed != (current ?? "") {
                    OrbisIconButton(symbol: "magnifyingglass", label: L10n.tr("跳转"), action: go)
                        .disabled(!enabled || trimmed.isEmpty).accessibilityIdentifier(jumpIdentifier)
                } else {
                    OrbisIconButton(symbol: "arrow.clockwise", label: L10n.tr("刷新目录"), action: refresh).disabled(!enabled)
                }
            }.frame(width: 48, height: 48)
        }
    }
}

/// FILE-BROWSER-01: directory selection accepts typed paths as well as row navigation.
struct RemoteDirectoryView: View {
    @ObservedObject var owner: HostConnection
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    @State private var pathInput = ""
    @FocusState private var pathFocused: Bool
    private var trimmedPath: String { pathInput.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func jumpToPath() {
        guard !trimmedPath.isEmpty, owner.connection == .secured, owner.workDirectoryBrowse?.loading != true else { return }
        pathFocused = false
        owner.browseDirectory(trimmedPath)
    }
    var body: some View {
        VStack(spacing: 14) {
            RemotePathField(text: $pathInput, current: owner.workDirectoryBrowse?.path,
                            loading: owner.workDirectoryBrowse?.loading == true,
                            enabled: owner.connection == .secured, identifier: "session-directory-path",
                            jumpIdentifier: "session-directory-jump", focus: $pathFocused, go: jumpToPath) {
                owner.browseDirectory(owner.workDirectoryBrowse?.path)
            }
            if owner.workDirectoryBrowse?.path?.isEmpty == false {
                OrbisActionButton(title: L10n.tr("上一级"), symbol: "arrow.up") { owner.browseDirectory(owner.workDirectoryBrowse?.parent) }
                    .disabled(owner.workDirectoryBrowse?.loading == true || owner.connection != .secured)
            }
            if let error = owner.workDirectoryBrowse?.error {
                OrbisNotice(text: error, error: true)
                OrbisActionButton(title: L10n.tr("重新读取"), symbol: "arrow.clockwise") { owner.browseDirectory(owner.workDirectoryBrowse?.path) }
                    .disabled(owner.connection != .secured)
            } else if owner.workDirectoryBrowse?.loading == false {
                let entries = (owner.workDirectoryBrowse?.entries ?? []).filter(\.isDir).sorted { ($0.hasSessions ? 0 : 1, $0.name) < ($1.hasSessions ? 0 : 1, $1.name) }
                if entries.isEmpty { Text(L10n.tr("此目录没有子目录")).font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).secondary).padding(16) }
                ForEach(entries) { entry in
                    OrbisMotionButton { owner.browseDirectory(remoteBrowsePath(parent: owner.workDirectoryBrowse?.path, name: entry.name)) } label: {
                        HStack(spacing: 10) {
                            OrbisActionSymbol(systemName: "folder").foregroundStyle(OrbisPalette(scheme).accent)
                            Text(entry.name).font(.orbisBody()).frame(maxWidth: .infinity, alignment: .leading)
                            if entry.hasSessions { Text(L10n.tr("有历史")).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).accent) }
                            OrbisActionSymbol(systemName: "chevron.right").imageScale(.small)
                        }.padding(14).frame(minHeight: 52)
                    }.buttonStyle(NeuButtonStyle()).disabled(owner.connection != .secured)
                }
            }
        }
        .onChange(of: owner.workDirectoryBrowse?.path, initial: true) { _, path in pathInput = path ?? "" }
    }
}


/// Native marked-text editing keeps IME confirmation distinct from first-sentence
/// submission. Hardware Shift+Return inserts a line break; Return submits once.
struct OrbisDraftEditor: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    let ghostSuggestionText: String?
    let ink: UIColor
    let placeholderInk: UIColor
    let tint: UIColor
    let font: UIFont
    let lineFragmentPadding: CGFloat
    let submitsOnSoftwareReturn: Bool
    let identifier: String
    let programmaticRevision: Int
    let programmaticSelectionUTF16: Int?
    let measuredHeight: Int
    let onEdit: ((String, Bool, Int, Int) -> Void)?
    let onAcceptSuggestion: (() -> Void)?
    let onSubmit: () -> Void
    let onCancel: () -> Void

    init(text: Binding<String>, focused: Binding<Bool>, placeholder: String,
         ghostSuggestionText: String? = nil,
         ink: UIColor = .label, placeholderInk: UIColor = .secondaryLabel,
         tint: UIColor = .tintColor, font: UIFont = .systemFont(ofSize: 15),
         lineFragmentPadding: CGFloat = 4, submitsOnSoftwareReturn: Bool = true,
         identifier: String = "draft-message", programmaticRevision: Int = 0,
         programmaticSelectionUTF16: Int? = nil, measuredHeight: Int = 0,
         onEdit: ((String, Bool, Int, Int) -> Void)? = nil,
         onAcceptSuggestion: (() -> Void)? = nil,
         onSubmit: @escaping () -> Void, onCancel: @escaping () -> Void) {
        _text = text
        _focused = focused
        self.placeholder = placeholder
        self.ghostSuggestionText = ghostSuggestionText
        self.ink = ink
        self.placeholderInk = placeholderInk
        self.tint = tint
        self.font = font
        self.lineFragmentPadding = lineFragmentPadding
        self.submitsOnSoftwareReturn = submitsOnSoftwareReturn
        self.identifier = identifier
        self.programmaticRevision = programmaticRevision
        self.programmaticSelectionUTF16 = programmaticSelectionUTF16
        self.measuredHeight = measuredHeight
        self.onEdit = onEdit
        self.onAcceptSuggestion = onAcceptSuggestion
        self.onSubmit = onSubmit
        self.onCancel = onCancel
    }
    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> Editor {
        let view = Editor()
        view.delegate = context.coordinator
        view.flush = { context.coordinator.flush(view) }
        view.backgroundColor = .clear; view.font = font
        view.textContainerInset = .zero; view.textContainer.lineFragmentPadding = lineFragmentPadding
        view.returnKeyType = submitsOnSoftwareReturn ? .send : .default
        view.tintColor = tint
        view.accessibilityIdentifier = identifier
        view.submitsOnSoftwareReturn = submitsOnSoftwareReturn
        return view
    }
    func updateUIView(_ view: Editor, context: Context) {
        context.coordinator.parent = self
        view.submit = onSubmit; view.cancel = onCancel
        view.acceptSuggestionHandler = onAcceptSuggestion
        view.flush = { context.coordinator.flush(view) }
        view.submitsOnSoftwareReturn = submitsOnSoftwareReturn
        view.returnKeyType = submitsOnSoftwareReturn ? .send : .default
        view.placeholder.font = font
        view.placeholder.lineBreakMode = .byTruncatingTail
        view.placeholder.numberOfLines = 1
        if let ghostSuggestionText, !ghostSuggestionText.isEmpty, text.isEmpty {
            view.placeholder.text = ghostSuggestionText
            view.placeholder.textColor = placeholderInk.withAlphaComponent(0.75)
            view.accessibilityHint = ghostSuggestionText
        } else {
            view.placeholder.text = placeholder
            view.placeholder.textColor = placeholderInk
            view.accessibilityHint = nil
        }
        view.placeholder.isHidden = !text.isEmpty
        view.accessibilityLabel = placeholder
        let programmaticChange = view.lastProgrammaticRevision != programmaticRevision
        if (view.markedTextRange == nil || programmaticChange) && view.text != text {
            let selected = view.selectedRange; view.text = text
            view.selectedRange = NSRange(location: min(selected.location, text.utf16.count), length: 0)
        }
        // Slash selection and other explicit draft replacements append subsequent
        // typing to the new value. Ordinary updates retain the user's selection.
        if programmaticChange {
            let requested = programmaticSelectionUTF16 ?? text.utf16.count
            view.selectedRange = NSRange(location: min(max(0, requested), text.utf16.count), length: 0)
        }
        view.lastProgrammaticRevision = programmaticRevision
        view.textColor = ink
        view.tintColor = tint
        view.font = font
        view.textContainer.lineFragmentPadding = lineFragmentPadding
        view.accessibilityIdentifier = identifier
        context.coordinator.syncingFocus = true
        if focused && !view.isFirstResponder { view.becomeFirstResponder() }
        else if !focused && view.isFirstResponder { view.resignFirstResponder() }
        context.coordinator.syncingFocus = false
    }
    func sizeThatFits(_ proposal: ProposedViewSize, uiView: Editor, context: Context) -> CGSize? {
        let width = proposal.width ?? 240
        let height = uiView.measuredEditorHeight(width: width)
        return CGSize(width: width, height: height)
    }
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: OrbisDraftEditor
        var syncingFocus = false
        init(_ parent: OrbisDraftEditor) { self.parent = parent }
        func textViewDidChange(_ textView: UITextView) {
            let marked = textView.markedTextRange != nil
            let editor = textView as? Editor
            let width = max(1, textView.bounds.width)
            let height = Int(ceil(editor?.measuredEditorHeight(width: width) ?? textView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
            if let onEdit = parent.onEdit { onEdit(textView.text, marked, height, textView.selectedRange.location) }
            else { parent.text = textView.text }
            editor?.placeholder.isHidden = !textView.text.isEmpty
            if editor?.lastReportedHeight != height { editor?.lastReportedHeight = height; textView.invalidateIntrinsicContentSize() }
        }
        func flush(_ textView: UITextView) {
            guard let onEdit = parent.onEdit else { parent.text = textView.text; return }
            let editor = textView as? Editor
            let width = max(1, textView.bounds.width)
            let height = Int(ceil(editor?.measuredEditorHeight(width: width) ?? textView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height))
            onEdit(textView.text, false, height, textView.selectedRange.location)
        }
        func textViewDidBeginEditing(_ textView: UITextView) {
            guard !parent.focused else { return }
            if syncingFocus {
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.parent.focused else { return }
                    self.parent.focused = true
                }
            } else { parent.focused = true }
        }
        func textViewDidEndEditing(_ textView: UITextView) {
            if syncingFocus {
                DispatchQueue.main.async { [weak self, weak textView] in
                    guard let self, let textView else { return }
                    self.flush(textView)
                    if self.parent.focused { self.parent.focused = false }
                }
                return
            }
            flush(textView)
            if parent.focused { parent.focused = false }
        }
        func textView(_ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            if text == "\n", textView.markedTextRange == nil,
               (textView as? Editor)?.insertingLineBreak != true,
               (textView as? Editor)?.submitsOnSoftwareReturn == true {
                parent.onSubmit(); return false
            }
            return true
        }
    }
    final class Editor: UITextView, UIGestureRecognizerDelegate {
        var submit: () -> Void = {}
        var cancel: () -> Void = {}
        var flush: () -> Void = {}
        var acceptSuggestionHandler: (() -> Void)?
        var submitsOnSoftwareReturn = true
        var lastProgrammaticRevision = 0
        var lastReportedHeight = 0
        private var measuredWidth: CGFloat = -1
        private var measuredText = ""
        private var measuredHeight: CGFloat = 0
        private lazy var suggestionSwipeRecognizer = UIPanGestureRecognizer(
            target: self,
            action: #selector(handleSuggestionSwipe(_:))
        )
        private var suggestionSwipeTriggered = false
        let placeholder = UILabel()
        var insertingLineBreak = false
        override init(frame: CGRect, textContainer: NSTextContainer?) {
            super.init(frame: frame, textContainer: textContainer)
            self.textContainer.widthTracksTextView = true
            self.textContainer.heightTracksTextView = false
            self.textContainer.size = CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude)
            placeholder.font = .systemFont(ofSize: 15); placeholder.isUserInteractionEnabled = false; addSubview(placeholder)
            suggestionSwipeRecognizer.delegate = self
            suggestionSwipeRecognizer.cancelsTouchesInView = false
            addGestureRecognizer(suggestionSwipeRecognizer)
        }
        func measuredEditorHeight(width: CGFloat) -> CGFloat {
            let width = max(1, width)
            if abs(measuredWidth - width) < 0.5, measuredText == text { return measuredHeight }
            textContainer.size = CGSize(width: width, height: .greatestFiniteMagnitude)
            layoutManager.ensureLayout(for: textContainer)
            let line = font?.lineHeight ?? 18
            let used = layoutManager.usedRect(for: textContainer).height + textContainerInset.top + textContainerInset.bottom
            measuredWidth = width; measuredText = text; measuredHeight = min(line * 6, max(line, ceil(used)))
            return measuredHeight
        }
        override var accessibilityValue: String? { get { text ?? "" } set {} }
        required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
        override func layoutSubviews() {
            super.layoutSubviews()
            let inset = textContainerInset
            let padding = textContainer.lineFragmentPadding
            placeholder.frame = CGRect(x: inset.left + padding, y: inset.top,
                                       width: max(0, bounds.width - inset.left - inset.right - padding * 2), height: 22)
        }
        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            if gestureRecognizer === suggestionSwipeRecognizer {
                guard acceptSuggestionHandler != nil,
                      (text ?? "").isEmpty,
                      markedTextRange == nil else {
                    return false
                }
                if let window {
                    let screenX = gestureRecognizer.location(in: window).x
                    if screenX < 24 { return false }
                }
                let velocity = suggestionSwipeRecognizer.velocity(in: self)
                return velocity.x > 0 && velocity.x > abs(velocity.y) * 1.2
            }
            return super.gestureRecognizerShouldBegin(gestureRecognizer)
        }
        @objc private func handleSuggestionSwipe(_ pan: UIPanGestureRecognizer) {
            switch pan.state {
            case .began:
                suggestionSwipeTriggered = false
            case .changed:
                guard !suggestionSwipeTriggered else { return }
                let translation = pan.translation(in: self)
                if translation.x >= 48 && abs(translation.y) <= 32 {
                    suggestionSwipeTriggered = true
                    acceptSuggestion()
                }
            default:
                suggestionSwipeTriggered = false
            }
        }
        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard markedTextRange == nil else { super.pressesBegan(presses, with: event); return }
            if acceptSuggestionHandler != nil,
               (text ?? "").isEmpty,
               let tabKey = presses.compactMap(\.key).first(where: { $0.keyCode == .keyboardTab }),
               tabKey.modifierFlags.isEmpty {
                acceptSuggestion()
                return
            }
            if let key = presses.compactMap(\.key).first(where: { $0.keyCode == .keyboardReturnOrEnter }) {
                let shift = key.modifierFlags.contains(.shift) || presses.compactMap(\.key).contains { [.keyboardLeftShift, .keyboardRightShift].contains($0.keyCode) }
                if shift { lineBreak() } else { send() }
                return
            }
            super.pressesBegan(presses, with: event)
        }
        override var keyCommands: [UIKeyCommand]? {
            guard markedTextRange == nil else { return super.keyCommands }
            var commands = [
                UIKeyCommand(input: "\r", modifierFlags: .shift, action: #selector(lineBreak)),
                UIKeyCommand(input: "\r", modifierFlags: [], action: #selector(send)),
                UIKeyCommand(input: UIKeyCommand.inputEscape, modifierFlags: [], action: #selector(close)),
            ]
            if acceptSuggestionHandler != nil && (text ?? "").isEmpty {
                commands.append(UIKeyCommand(input: "\t", modifierFlags: [], action: #selector(acceptSuggestion)))
            }
            return commands.map { command in
                command.wantsPriorityOverSystemBehavior = true
                return command
            }
        }
        @objc private func lineBreak() {
            guard markedTextRange == nil else { return }
            insertingLineBreak = true; insertText("\n"); insertingLineBreak = false
        }
        @objc private func acceptSuggestion() {
            guard markedTextRange == nil, (text ?? "").isEmpty else { return }
            acceptSuggestionHandler?()
        }
        @objc private func send() { if markedTextRange == nil { flush(); submit() } }
        @objc private func close() { if markedTextRange == nil { flush(); cancel() } }
    }
}
