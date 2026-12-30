#if canImport(UIKit)
import SwiftUI
import UIKit

// MARK: - Cached App Icon Badge

struct StageAppIconBadge: View {
    @Environment(\.colorScheme) private var scheme
    let appId: String?
    let bundleId: String?
    let appName: String
    let iconPngBase64: String?
    let size: CGFloat
    var cornerRadius: CGFloat? = nil

    private var resolvedCornerRadius: CGFloat {
        cornerRadius ?? max(6, size * 0.24)
    }

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let shape = RoundedRectangle(cornerRadius: resolvedCornerRadius, style: .continuous)
        if let uiImage = StageIconCache.shared.iconImage(base64: iconPngBase64) {
            Image(uiImage: uiImage)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fit)
                .frame(width: size, height: size)
                .clipShape(shape)
        } else {
            ZStack {
                shape.fill(p.lift)
                if let first = appName.trimmingCharacters(in: .whitespacesAndNewlines).first {
                    Text(String(first).uppercased())
                        .font(.system(size: max(11, size * 0.44), weight: .semibold, design: .rounded))
                        .foregroundStyle(p.text)
                } else {
                    Image(systemName: "macwindow")
                        .font(.system(size: max(11, size * 0.44), weight: .medium))
                        .foregroundStyle(p.secondary)
                }
            }
            .frame(width: size, height: size)
            .overlay(shape.strokeBorder(p.outline.opacity(0.65), lineWidth: 0.75))
        }
    }
}

// MARK: - Tactile Porcelain Window Thumbnail Card

private struct StageWindowThumbnailCard: View {
    @Environment(\.colorScheme) private var scheme
    let window: StageLauncherWindow
    let isActive: Bool
    var isSecondary: Bool = false
    var cardWidth: CGFloat = 156
    var previewHeight: CGFloat = 92
    let onSelect: () -> Void
    let onNewWindow: () -> Void
    var onSnapSecondary: (() -> Void)? = nil
    var onQuit: (() -> Void)? = nil
    let onClose: () -> Void

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let outerShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let innerShape = RoundedRectangle(cornerRadius: 10, style: .continuous)

        let cardBody = ZStack(alignment: .topTrailing) {
            Button(action: onSelect) {
                VStack(alignment: .leading, spacing: 6) {
                    ZStack {
                        isActive ? p.lift : p.base
                        if let thumb = StageIconCache.shared.thumbnailImage(
                            windowId: window.windowId,
                            base64: window.thumbnailJpegBase64
                        ) {
                            Image(uiImage: thumb)
                                .resizable()
                                .interpolation(.high)
                                .aspectRatio(contentMode: .fill)
                                .frame(width: cardWidth - 12, height: previewHeight)
                                .clipped()
                        } else {
                            StageAppIconBadge(
                                appId: window.bundleId ?? window.canonicalAppKey,
                                bundleId: window.bundleId,
                                appName: window.appName,
                                iconPngBase64: window.iconPngBase64,
                                size: 32
                            )
                            .opacity(0.9)
                        }
                    }
                    .frame(width: cardWidth - 12, height: previewHeight)
                    .clipShape(innerShape)
                    .overlay(innerShape.strokeBorder(p.outline.opacity(0.35), lineWidth: 0.5))

                    HStack(spacing: 6) {
                        StageAppIconBadge(
                            appId: window.bundleId ?? window.canonicalAppKey,
                            bundleId: window.bundleId,
                            appName: window.appName,
                            iconPngBase64: window.iconPngBase64,
                            size: 16,
                            cornerRadius: 4
                        )
                        Text(window.title.isEmpty ? window.appName : window.title)
                            .font(.orbisCaption(isActive ? .semibold : .medium))
                            .foregroundStyle(isActive ? p.accent : p.text)
                            .lineLimit(1)
                        Spacer(minLength: 2)
                        if isActive {
                            Circle()
                                .fill(p.success)
                                .frame(width: 6, height: 6)
                        } else if isSecondary {
                            Circle()
                                .fill(p.accent)
                                .frame(width: 6, height: 6)
                        }
                    }
                    .padding(.horizontal, 3)
                    .frame(width: cardWidth - 12, alignment: .leading)
                }
            }
            .buttonStyle(.plain)

            // Single quiet corner close button; secondary actions (split / new window / quit) live in contextMenu
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(p.text)
                    .frame(width: 22, height: 22)
                    .background(p.top.opacity(p.dark ? 0.78 : 0.86), in: Circle())
                    .overlay(Circle().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.5))
            }
            .buttonStyle(.plain)
            .padding(5)
            .accessibilityLabel(L10n.tr("关闭窗口"))
        }
        .padding(6)
        .frame(width: cardWidth)

        Group {
            if isActive {
                cardBody
                    .stagePorcelainSurface(outerShape, palette: p, inset: true, intensity: 0.40)
            } else {
                cardBody
                    .background(outerShape.fill(p.lift))
                    .overlay(outerShape.strokeBorder(p.outline.opacity(0.30), lineWidth: 0.5))
                    .clipShape(outerShape)
            }
        }
        .contextMenu {
            Button {
                onNewWindow()
            } label: {
                Label(L10n.tr("新建窗口"), systemImage: "plus")
            }
            if let onSnapSecondary, !isActive, !isSecondary {
                Button {
                    onSnapSecondary()
                } label: {
                    Label(L10n.tr("下半屏贴靠"), systemImage: "rectangle.split.1x2")
                }
            }
            Button {
                onClose()
            } label: {
                Label(L10n.tr("关闭窗口"), systemImage: "xmark")
            }
            if let onQuit {
                Button(role: .destructive) {
                    onQuit()
                } label: {
                    Label(L10n.tr("退出应用"), systemImage: "power")
                }
            }
        }
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Single-Surface 3-Detent Stage Launcher Sheet (iOS)

/// One physical Porcelain sheet card of height `fullTargetPt` shifted vertically 1:1 (`offsetY = fullTargetPt - liveHeightPt`).
/// Zero dual-layer crossfade, zero double-exposure, and immediate hit-testing release when closing.
struct StageInteractiveLauncherSheetView: View {
    @ObservedObject var desktop: RemoteDesktopController
    let presentation: StageLauncherPresentation
    let liveHeightPt: CGFloat
    let peekTargetPt: CGFloat
    let fullTargetPt: CGFloat
    let isDraggingExternal: Bool
    let externalDetentZone: StageLauncherPresentation
    var keyboardBottomInset: CGFloat = 0
    var dockCustomState: StageDockCustomState = StageDockCustomState()
    var initialEditingDock: Bool = false
    var cardMaxWidthPt: CGFloat? = nil
    var horizontalAlignment: StageLauncherHorizontalAlignment = .fill
    var horizontalMarginPt: CGFloat = 0
    var gridColumnCount: Int = 4
    var windowCardWidthPt: CGFloat = 156
    var windowPreviewHeightPt: CGFloat = 92
    var bottomSafeInsetPt: CGFloat = 0
    let onSheetDragChanged: (CGFloat, StageLauncherPresentation) -> Void
    let onSheetDragEnded: (CGFloat, CGFloat, StageLauncherPresentation) -> Void
    let onPresentationChange: (StageLauncherPresentation) -> Void
    let onSelectWindow: (StageLauncherWindow) -> Void
    var onSnapSecondaryWindow: ((StageLauncherWindow) -> Void)? = nil
    let onCloseWindow: (StageLauncherWindow) -> Void
    var onQuitApp: ((String?, Int?, String?, String?, String?) -> Void)? = nil
    let onNewWindow: (StageLauncherWindowGroup) -> Void
    let onSelectApp: (StageLauncherApp) -> Void
    var onToggleDockApp: ((StageLauncherApp) -> Void)? = nil
    var onResetDock: (() -> Void)? = nil

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduced
    @State private var query = ""
    @State private var editingDock = false
    @State private var pendingSearchFocus = false
    @State private var headerDragOrigin: StageLauncherPresentation? = nil
    @State private var bodyDragOrigin: StageLauncherPresentation? = nil
    @FocusState private var searchFocused: Bool

    private var appColumns: [GridItem] {
        let count = max(3, min(8, gridColumnCount))
        return Array(repeating: GridItem(.flexible(), spacing: 10), count: count)
    }

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let scrimAlpha = computeStageLauncherScrimAlpha(
            heightPt: liveHeightPt,
            peekPt: peekTargetPt,
            fullPt: fullTargetPt
        )
        let isFullMode = liveHeightPt >= (peekTargetPt + fullTargetPt) * 0.5
        let isOpen = presentation != .closed
        let expandToFullFraction = min(1, max(0, (liveHeightPt - peekTargetPt) / max(1, fullTargetPt - peekTargetPt)))

        let windows = desktop.stageLauncherWindows
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let activeWindowId = desktop.stageState?.activeWindowId
        let secondaryWindowId = desktop.stageState?.secondaryWindowId
        let canSnapSplit = desktop.supportsStageSnapSplit && activeWindowId != nil && desktop.controlEnabled

        let filteredWindows = filterStageLauncherWindows(windows, query: trimmedQuery).sorted { lhs, rhs in
            let lActive = lhs.windowId == activeWindowId
            let rActive = rhs.windowId == activeWindowId
            if lActive != rActive { return lActive }
            if lhs.isFocused != rhs.isFocused { return lhs.isFocused }
            return !lhs.isMinimized && rhs.isMinimized
        }

        let displayApps = stageAllAppsForDisplay(
            from: desktop.stageLauncherApps,
            windows: windows,
            query: trimmedQuery
        )
        let allDockApps = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState)
        let showDockSection = (trimmedQuery.isEmpty || editingDock)
            && (!allDockApps.isEmpty || !desktop.stageLauncherApps.isEmpty)

        let draggingAny = isDraggingExternal || headerDragOrigin != nil || bodyDragOrigin != nil
        let handleWidth: CGFloat = {
            if draggingAny && externalDetentZone == .full { return 52 }
            if draggingAny { return 44 }
            return 36
        }()

        let sheetShape = UnevenRoundedRectangle(
            topLeadingRadius: OrbisRadius.sheet,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: OrbisRadius.sheet,
            style: .continuous
        )
        let cardHeightPt = max(1, max(fullTargetPt, liveHeightPt))
        let cardOffsetYPt = max(0, fullTargetPt - liveHeightPt)
        let peekFraction = peekTargetPt > 1 ? min(1, max(0, liveHeightPt / peekTargetPt)) : 0

        let headerDragGesture = DragGesture(minimumDistance: 5, coordinateSpace: .global)
            .onChanged { value in
                let origin: StageLauncherPresentation
                if let existing = headerDragOrigin {
                    origin = existing
                } else {
                    let resolved = presentation == .closed
                        ? (isFullMode ? StageLauncherPresentation.full : .quickPeek)
                        : presentation
                    headerDragOrigin = resolved
                    origin = resolved
                    if searchFocused { searchFocused = false }
                }
                onSheetDragChanged(value.translation.height, origin)
            }
            .onEnded { value in
                let origin = headerDragOrigin
                    ?? (presentation == .closed
                        ? (isFullMode ? StageLauncherPresentation.full : .quickPeek)
                        : presentation)
                headerDragOrigin = nil
                onSheetDragEnded(value.translation.height, -value.velocity.height, origin)
            }

        let bodyDragGesture = DragGesture(minimumDistance: 8, coordinateSpace: .global)
            .onChanged { value in
                if bodyDragOrigin == nil {
                    guard presentation != .full else { return }
                    guard abs(value.translation.height) > abs(value.translation.width) else { return }
                    bodyDragOrigin = .quickPeek
                    if searchFocused { searchFocused = false }
                }
                guard let origin = bodyDragOrigin else { return }
                onSheetDragChanged(value.translation.height, origin)
            }
            .onEnded { value in
                guard let origin = bodyDragOrigin else { return }
                bodyDragOrigin = nil
                onSheetDragEnded(value.translation.height, -value.velocity.height, origin)
            }

        let zAlignment: Alignment = {
            switch horizontalAlignment {
            case .trailingLeaf: return .bottomTrailing
            case .center, .fill: return .bottom
            }
        }()

        ZStack(alignment: zAlignment) {
            p.scrim
                .opacity(Double(scrimAlpha))
                .ignoresSafeArea()
                .allowsHitTesting(isOpen)
                .onTapGesture {
                    searchFocused = false
                    onPresentationChange(.closed)
                }

            VStack(spacing: 0) {
                topGripSection(
                    p: p,
                    isFullMode: isFullMode,
                    expandToFullFraction: expandToFullFraction,
                    handleWidth: handleWidth,
                    draggingAny: draggingAny
                )
                .contentShape(Rectangle())
                .gesture(headerDragGesture)
                .animation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.84), value: handleWidth)

                if editingDock && onToggleDockApp != nil {
                    dockEditBar(p: p)
                }

                ScrollViewReader { scrollProxy in
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVStack(alignment: .leading, spacing: 16) {
                            Color.clear
                                .frame(height: 0)
                                .id("stage-launcher-top")

                            if !filteredWindows.isEmpty {
                                windowsSection(
                                    p: p,
                                    filteredWindows: filteredWindows,
                                    activeWindowId: activeWindowId,
                                    secondaryWindowId: secondaryWindowId,
                                    canSnapSplit: canSnapSplit
                                )
                            }

                            if showDockSection {
                                dockSection(p: p, allDockApps: allDockApps)
                            }

                            if !displayApps.isEmpty {
                                allAppsSection(
                                    p: p,
                                    displayApps: displayApps,
                                    needsQuickZoneBreather: !filteredWindows.isEmpty || showDockSection
                                )
                            }

                            if !trimmedQuery.isEmpty && filteredWindows.isEmpty && displayApps.isEmpty {
                                Text(L10n.tr("未找到匹配项"))
                                    .font(.orbisLabel())
                                    .foregroundStyle(p.secondary)
                                    .frame(maxWidth: .infinity, minHeight: 120)
                            }
                        }
                        .padding(.top, 2)
                        .padding(.bottom, 16)
                    }
                    .scrollDisabled(presentation != .full)
                    .scrollDismissesKeyboard(.interactively)
                    .contentShape(Rectangle())
                    .simultaneousGesture(bodyDragGesture)
                    .onChange(of: presentation) { _, next in
                        if next != .full {
                            withAnimation(reduced ? nil : .easeOut(duration: 0.2)) {
                                scrollProxy.scrollTo("stage-launcher-top", anchor: .top)
                            }
                        }
                    }
                }

                searchWellSection(p: p)
            }
            .frame(maxWidth: cardMaxWidthPt ?? .infinity)
            .frame(height: cardHeightPt, alignment: .top)
            .background(sheetShape.fill(p.base))
            .clipShape(sheetShape)
            .overlay(
                sheetShape.strokeBorder(
                    LinearGradient(
                        colors: [p.light.opacity(p.dark ? 0.34 : 0.76), p.outline.opacity(0.35)],
                        startPoint: .top,
                        endPoint: .bottom
                    ),
                    lineWidth: 0.85
                )
            )
            .shadow(
                color: p.scrim.opacity((p.dark ? 0.50 : 0.22) * Double(peekFraction)),
                radius: 18,
                x: 0,
                y: -4
            )
            .padding(.trailing, horizontalAlignment == .trailingLeaf ? horizontalMarginPt : 0)
            .padding(.horizontal, horizontalAlignment == .center ? horizontalMarginPt : 0)
            .offset(y: cardOffsetYPt)
            .allowsHitTesting(isOpen)
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .onChange(of: initialEditingDock) { _, next in
            if next { editingDock = true }
        }
        .onChange(of: presentation) { _, next in
            if next == .closed {
                editingDock = false
                pendingSearchFocus = false
                query = ""
                searchFocused = false
            } else if next == .quickPeek {
                pendingSearchFocus = false
                if !query.isEmpty {
                    query = ""
                }
                searchFocused = false
            } else if next == .full {
                if initialEditingDock {
                    editingDock = true
                }
                if pendingSearchFocus {
                    pendingSearchFocus = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                        if presentation == .full {
                            searchFocused = true
                        }
                    }
                }
            }
        }
        .onAppear {
            if initialEditingDock { editingDock = true }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(isFullMode ? "stage-launcher-view" : "stage-quick-switcher")
    }

    @ViewBuilder
    private func topGripSection(
        p: OrbisPalette,
        isFullMode: Bool,
        expandToFullFraction: CGFloat,
        handleWidth: CGFloat,
        draggingAny: Bool
    ) -> some View {
        ZStack {
            StageRecessedGrip(
                palette: p,
                width: handleWidth,
                height: 4.0,
                emphasized: draggingAny && externalDetentZone == .full
            )

            HStack {
                Spacer()
                if desktop.stageLauncherLoading {
                    OrbisStatusDot(tone: p.accent, working: true)
                        .padding(.trailing, 18)
                } else if !editingDock && expandToFullFraction < 0.85 {
                    let searchAlpha = Double(min(1, max(0, 1 - expandToFullFraction * 1.4)))
                    Button {
                        OrbisHaptics.selectionChanged()
                        pendingSearchFocus = true
                        onPresentationChange(.full)
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(p.secondary)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .opacity(searchAlpha)
                    .padding(.trailing, 12)
                    .accessibilityLabel(L10n.tr("搜索"))
                    .accessibilityIdentifier("stage-launcher-expand-search")
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 28)
        .contentShape(Rectangle())
        .onTapGesture {
            let next: StageLauncherPresentation = isFullMode ? .quickPeek : .full
            if next == .full {
                OrbisHaptics.commit()
            } else {
                OrbisHaptics.selectionChanged()
            }
            searchFocused = false
            onPresentationChange(next)
        }
    }

    @ViewBuilder
    private func dockEditBar(p: OrbisPalette) -> some View {
        HStack(spacing: 14) {
            Text(L10n.tr("程序坞"))
                .font(.orbisCaption(.medium))
                .foregroundStyle(p.secondary)
            Spacer()
            if dockCustomState.isCustomized, let onResetDock {
                Button {
                    OrbisHaptics.selectionChanged()
                    onResetDock()
                } label: {
                    Text(L10n.tr("恢复默认"))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(p.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.plain)
            }
            Button {
                OrbisHaptics.selectionChanged()
                withAnimation(reduced ? nil : .easeInOut(duration: 0.18)) {
                    editingDock = false
                }
            } label: {
                Text(L10n.tr("完成"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 4)
            }
            .buttonStyle(.plain)
        }
        .frame(height: 32)
        .padding(.horizontal, 20)
    }

    @ViewBuilder
    private func windowsSection(
        p: OrbisPalette,
        filteredWindows: [StageLauncherWindow],
        activeWindowId: String?,
        secondaryWindowId: String?,
        canSnapSplit: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n.tr("窗口"))
                .font(.orbisCaption(.medium))
                .foregroundStyle(p.secondary)
                .padding(.horizontal, 20)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 10) {
                    ForEach(filteredWindows) { window in
                        StageWindowThumbnailCard(
                            window: window,
                            isActive: window.windowId == activeWindowId || window.isFocused,
                            isSecondary: window.windowId == secondaryWindowId,
                            cardWidth: windowCardWidthPt,
                            previewHeight: windowPreviewHeightPt,
                            onSelect: { onSelectWindow(window) },
                            onNewWindow: {
                                onNewWindow(
                                    StageLauncherWindowGroup(
                                        appKey: window.canonicalAppKey,
                                        appName: window.appName,
                                        bundleId: window.bundleId,
                                        pid: window.pid,
                                        iconPngBase64: window.iconPngBase64,
                                        windows: [window]
                                    )
                                )
                            },
                            onSnapSecondary: (canSnapSplit && onSnapSecondaryWindow != nil)
                                ? { onSnapSecondaryWindow?(window) }
                                : nil,
                            onQuit: (desktop.controlEnabled && onQuitApp != nil &&
                                !isStageProtectedShellApp(bundleId: window.bundleId, appId: nil, appName: window.appName))
                                ? { onQuitApp?(window.windowId, window.pid, window.bundleId, window.bundleId, window.appName) }
                                : nil,
                            onClose: { onCloseWindow(window) }
                        )
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
            }
            .scrollDisabled(false)
            .frame(height: windowPreviewHeightPt + 44)
        }
    }

    @ViewBuilder
    private func dockSection(
        p: OrbisPalette,
        allDockApps: [StageLauncherApp]
    ) -> some View {
        let dockTrayShape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        let addCellShape = RoundedRectangle(cornerRadius: 11, style: .continuous)

        Group {
            if allDockApps.isEmpty && editingDock {
                Image(systemName: "plus")
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(p.secondary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 74)
                    .stagePorcelainSurface(dockTrayShape, palette: p, inset: true, intensity: 0.40)
                    .padding(.horizontal, 16)
                    .accessibilityLabel(L10n.tr("添加到程序坞"))
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 14) {
                        ForEach(allDockApps) { app in
                            Button {
                                if editingDock, let onToggleDockApp {
                                    OrbisHaptics.selectionChanged()
                                    onToggleDockApp(app)
                                } else {
                                    onSelectApp(app)
                                }
                            } label: {
                                VStack(spacing: 5) {
                                    ZStack(alignment: .topTrailing) {
                                        StageAppIconBadge(
                                            appId: app.appId,
                                            bundleId: app.bundleId,
                                            appName: app.appName,
                                            iconPngBase64: app.iconPngBase64,
                                            size: 46
                                        )
                                        if editingDock && onToggleDockApp != nil {
                                            Image(systemName: "xmark")
                                                .font(.system(size: 9, weight: .bold))
                                                .foregroundStyle(p.onAccent)
                                                .frame(width: 18, height: 18)
                                                .background(p.error, in: Circle())
                                                .overlay(Circle().strokeBorder(p.base, lineWidth: 1.5))
                                                .offset(x: 4, y: -4)
                                        }
                                    }
                                    Circle()
                                        .fill(app.isRunning ? p.accent : Color.clear)
                                        .frame(width: 4, height: 4)
                                }
                                .frame(width: 52)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(app.appName)
                            .contextMenu {
                                if app.isRunning {
                                    Button {
                                        onNewWindow(
                                            StageLauncherWindowGroup(
                                                appKey: app.appId,
                                                appName: app.appName,
                                                bundleId: app.bundleId,
                                                pid: app.pid ?? 0,
                                                iconPngBase64: app.iconPngBase64,
                                                windows: []
                                            )
                                        )
                                    } label: {
                                        Label(L10n.tr("新建窗口"), systemImage: "plus")
                                    }
                                }
                                if onToggleDockApp != nil {
                                    Button {
                                        OrbisHaptics.commit()
                                        editingDock = true
                                        if presentation != .full {
                                            onPresentationChange(.full)
                                        }
                                    } label: {
                                        Label(L10n.tr("编辑"), systemImage: "pencil")
                                    }
                                }
                                if let onToggleDockApp {
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        onToggleDockApp(app)
                                    } label: {
                                        Label(L10n.tr("从程序坞移除"), systemImage: "minus.circle")
                                    }
                                }
                                if app.isRunning,
                                   desktop.controlEnabled,
                                   let onQuitApp,
                                   !isStageProtectedShellApp(bundleId: app.bundleId, appId: app.appId, appName: app.appName) {
                                    Button(role: .destructive) {
                                        OrbisHaptics.commit()
                                        onQuitApp(nil, app.pid, app.bundleId, app.appId, app.appName)
                                    } label: {
                                        Label(L10n.tr("退出应用"), systemImage: "power")
                                    }
                                }
                            }
                        }
                        if !editingDock && onToggleDockApp != nil {
                            Button {
                                OrbisHaptics.commit()
                                editingDock = true
                                if presentation != .full {
                                    onPresentationChange(.full)
                                }
                            } label: {
                                VStack(spacing: 5) {
                                    Image(systemName: "plus")
                                        .font(.system(size: 17, weight: .medium))
                                        .foregroundStyle(p.secondary)
                                        .frame(width: 46, height: 46)
                                        .background(addCellShape.fill(p.lift))
                                        .overlay(addCellShape.strokeBorder(p.outline.opacity(0.40), lineWidth: 0.5))
                                    Color.clear.frame(width: 4, height: 4)
                                }
                                .frame(width: 52)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.tr("添加到程序坞"))
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                }
                .scrollDisabled(false)
                .stagePorcelainSurface(dockTrayShape, palette: p, inset: true, intensity: 0.40)
                .padding(.horizontal, 16)
            }
        }
    }

    @ViewBuilder
    private func allAppsSection(
        p: OrbisPalette,
        displayApps: [StageLauncherApp],
        needsQuickZoneBreather: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n.tr("全部应用"))
                .font(.orbisCaption(.medium))
                .foregroundStyle(p.secondary)
                .padding(.horizontal, 20)
                .padding(.top, needsQuickZoneBreather ? 12 : 0)

            LazyVGrid(columns: appColumns, spacing: 14) {
                ForEach(displayApps) { app in
                    let inDock = isAppInStageDock(app, custom: dockCustomState)
                    Button {
                        if editingDock, let onToggleDockApp {
                            if inDock {
                                OrbisHaptics.selectionChanged()
                            } else {
                                OrbisHaptics.commit()
                            }
                            onToggleDockApp(app)
                        } else {
                            onSelectApp(app)
                        }
                    } label: {
                        VStack(spacing: 5) {
                            ZStack(alignment: .topTrailing) {
                                StageAppIconBadge(
                                    appId: app.appId,
                                    bundleId: app.bundleId,
                                    appName: app.appName,
                                    iconPngBase64: app.iconPngBase64,
                                    size: 52
                                )
                                if editingDock && onToggleDockApp != nil {
                                    Image(systemName: inDock ? "checkmark" : "plus")
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(inDock ? p.onAccent : p.secondary)
                                        .frame(width: 19, height: 19)
                                        .background(inDock ? p.accent : p.lift, in: Circle())
                                        .overlay(
                                            Circle().strokeBorder(
                                                inDock ? p.base : p.outline,
                                                lineWidth: 1.2
                                            )
                                        )
                                        .offset(x: 4, y: -4)
                                }
                            }
                            Text(app.appName)
                                .font(.orbisCaption(.regular))
                                .foregroundStyle(p.text)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity)
                            Circle()
                                .fill(app.isRunning ? p.accent : Color.clear)
                                .frame(width: 4, height: 4)
                        }
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        if app.isRunning {
                            Button {
                                onNewWindow(
                                    StageLauncherWindowGroup(
                                        appKey: app.appId,
                                        appName: app.appName,
                                        bundleId: app.bundleId,
                                        pid: app.pid ?? 0,
                                        iconPngBase64: app.iconPngBase64,
                                        windows: []
                                    )
                                )
                            } label: {
                                Label(L10n.tr("新建窗口"), systemImage: "plus")
                            }
                        }
                        if let onToggleDockApp {
                            Button {
                                OrbisHaptics.selectionChanged()
                                onToggleDockApp(app)
                            } label: {
                                Label(
                                    inDock ? L10n.tr("从程序坞移除") : L10n.tr("添加到程序坞"),
                                    systemImage: inDock ? "minus.circle" : "plus.circle"
                                )
                            }
                        }
                        if app.isRunning,
                           desktop.controlEnabled,
                           let onQuitApp,
                           !isStageProtectedShellApp(bundleId: app.bundleId, appId: app.appId, appName: app.appName) {
                            Button(role: .destructive) {
                                OrbisHaptics.commit()
                                onQuitApp(nil, app.pid, app.bundleId, app.appId, app.appName)
                            } label: {
                                Label(L10n.tr("退出应用"), systemImage: "power")
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
        }
    }

    @ViewBuilder
    private func searchWellSection(p: OrbisPalette) -> some View {
        let searchShape = RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous)
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(p.secondary)
            TextField(
                "",
                text: $query,
                prompt: Text(L10n.tr("搜索")).foregroundStyle(p.secondary.opacity(0.78))
            )
            .font(.orbisBody())
            .foregroundStyle(p.text)
            .tint(p.accent)
            .autocorrectionDisabled(true)
            .textInputAutocapitalization(.never)
            .focused($searchFocused)
            if !query.isEmpty {
                Button {
                    query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(p.secondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 44)
        .stagePorcelainSurface(searchShape, palette: p, inset: true, intensity: 0.52)
        .background {
            searchShape.stroke(p.accent.opacity(searchFocused ? 0.12 : 0), lineWidth: 8)
        }
        .overlay {
            searchShape.stroke(p.accent.opacity(searchFocused ? 0.30 : 0), lineWidth: 1.1)
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, max(max(16, bottomSafeInsetPt + 6), keyboardBottomInset > 1 ? keyboardBottomInset + 10 : max(18, bottomSafeInsetPt + 6)))
    }
}
#endif
