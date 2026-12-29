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
        if let uiImage = StageIconCache.shared.iconImage(appId: appId, bundleId: bundleId, base64: iconPngBase64) {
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
    var cardWidth: CGFloat = 148
    var previewHeight: CGFloat = 86
    let onSelect: () -> Void
    var onSnapSecondary: (() -> Void)? = nil
    var onQuit: (() -> Void)? = nil
    let onClose: () -> Void

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let outerShape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        let innerShape = RoundedRectangle(cornerRadius: 11, style: .continuous)

        VStack(alignment: .leading, spacing: 6) {
            ZStack(alignment: .topTrailing) {
                Button(action: onSelect) {
                    ZStack {
                        p.lift
                        if let thumb = StageIconCache.shared.thumbnailImage(
                            windowId: window.windowId,
                            base64: window.thumbnailJpegBase64
                        ) {
                            Image(uiImage: thumb)
                                .resizable()
                                .interpolation(.high)
                                .aspectRatio(contentMode: .fill)
                                .frame(width: cardWidth - 10, height: previewHeight)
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
                    .frame(width: cardWidth - 10, height: previewHeight)
                    .clipShape(innerShape)
                    .overlay(innerShape.strokeBorder(p.outline.opacity(0.35), lineWidth: 0.6))
                }
                .buttonStyle(.plain)

                HStack(spacing: 5) {
                    if let onSnapSecondary, !isActive, !isSecondary {
                        Button(action: onSnapSecondary) {
                            Image(systemName: "rectangle.split.1x2")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(p.text)
                                .frame(width: 24, height: 24)
                                .stageFrostedCapsule(palette: p, shadowScale: 0.35)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("下半屏贴靠"))
                    }

                    if let onQuit {
                        Button(action: onQuit) {
                            Image(systemName: "power")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(p.error)
                                .frame(width: 24, height: 24)
                                .stageFrostedCapsule(palette: p, shadowScale: 0.35)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("退出并结束后台"))
                    }

                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(p.text)
                            .frame(width: 24, height: 24)
                            .stageFrostedCapsule(palette: p, shadowScale: 0.35)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("关闭窗口"))
                }
                .padding(5)
            }

            Button(action: onSelect) {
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
                .padding(.horizontal, 4)
                .padding(.bottom, 2)
                .frame(width: cardWidth - 10, alignment: .leading)
            }
            .buttonStyle(.plain)
        }
        .padding(5)
        .frame(width: cardWidth)
        .stagePorcelainSurface(outerShape, palette: p, inset: isActive, intensity: 0.58)
        .overlay {
            if isActive {
                outerShape.strokeBorder(p.accent.opacity(0.42), lineWidth: 1.0)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Tactile Porcelain Background-Running App Chip

private struct StageBackgroundAppChip: View {
    @Environment(\.colorScheme) private var scheme
    let app: StageLauncherApp
    let onOpen: () -> Void
    let onQuit: (() -> Void)?

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let chipShape = RoundedRectangle(cornerRadius: 14, style: .continuous)

        HStack(spacing: 7) {
            Button(action: onOpen) {
                HStack(spacing: 6) {
                    StageAppIconBadge(
                        appId: app.appId,
                        bundleId: app.bundleId,
                        appName: app.appName,
                        iconPngBase64: app.iconPngBase64,
                        size: 21,
                        cornerRadius: 5
                    )
                    Text(app.appName)
                        .font(.orbisLabel(.medium))
                        .foregroundStyle(p.text)
                        .lineLimit(1)
                    Circle()
                        .fill(p.accent)
                        .frame(width: 5, height: 5)
                }
                .padding(.vertical, 4)
            }
            .buttonStyle(.plain)

            if let onQuit {
                Button(action: onQuit) {
                    Image(systemName: "power")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(p.error)
                        .frame(width: 26, height: 26)
                        .background(p.lift, in: Circle())
                        .overlay(Circle().strokeBorder(p.outline.opacity(0.55), lineWidth: 0.6))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("结束后台进程"))
            }
        }
        .padding(.leading, 9)
        .padding(.trailing, onQuit != nil ? 5 : 11)
        .frame(height: 38)
        .stagePorcelainSurface(chipShape, palette: p, inset: false, intensity: 0.44)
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
    var windowCardWidthPt: CGFloat = 148
    var windowPreviewHeightPt: CGFloat = 86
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
    @State private var headerDragOrigin: StageLauncherPresentation? = nil
    @State private var bodyDragOrigin: StageLauncherPresentation? = nil
    @FocusState private var searchFocused: Bool

    private var appColumns: [GridItem] {
        let count = max(3, min(8, gridColumnCount))
        return Array(repeating: GridItem(.flexible(), spacing: 12), count: count)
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
        let groupedWindows = groupStageLauncherWindows(windows)
        let activeGroupForNew = groupedWindows.first { g in
            g.windows.contains { $0.windowId == activeWindowId || $0.isFocused }
        } ?? groupedWindows.first

        let filteredApps = filterStageLauncherApps(desktop.stageLauncherApps, query: trimmedQuery)
        let backgroundApps = stageBackgroundRunningApps(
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
                headerSection(
                    p: p,
                    isFullMode: isFullMode,
                    handleWidth: handleWidth,
                    draggingAny: draggingAny
                )
                .contentShape(Rectangle())
                .gesture(headerDragGesture)
                .animation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.84), value: handleWidth)

                ScrollViewReader { scrollProxy in
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            Color.clear
                                .frame(height: 0)
                                .id("stage-launcher-top")

                            windowsSection(
                                p: p,
                                filteredWindows: filteredWindows,
                                trimmedQuery: trimmedQuery,
                                activeGroupForNew: activeGroupForNew,
                                activeWindowId: activeWindowId,
                                secondaryWindowId: secondaryWindowId,
                                canSnapSplit: canSnapSplit
                            )

                            if showDockSection {
                                dockSection(p: p, allDockApps: allDockApps)
                            }

                            if !backgroundApps.isEmpty {
                                backgroundAppsSection(p: p, backgroundApps: backgroundApps)
                            }

                            if !filteredApps.isEmpty {
                                allAppsSection(p: p, filteredApps: filteredApps)
                            }
                        }
                        .padding(.top, 4)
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
                query = ""
                searchFocused = false
            } else if next == .quickPeek && !query.isEmpty {
                query = ""
                searchFocused = false
            } else if next == .full && initialEditingDock {
                editingDock = true
            }
        }
        .onAppear {
            if initialEditingDock { editingDock = true }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(isFullMode ? "stage-launcher-view" : "stage-quick-switcher")
    }

    @ViewBuilder
    private func headerSection(
        p: OrbisPalette,
        isFullMode: Bool,
        handleWidth: CGFloat,
        draggingAny: Bool
    ) -> some View {
        VStack(spacing: 0) {
            HStack {
                Spacer()
                StageRecessedGrip(
                    palette: p,
                    width: handleWidth,
                    height: 4.5,
                    emphasized: draggingAny && externalDetentZone == .full
                )
                Spacer()
            }
            .frame(height: 22)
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

            HStack(spacing: 8) {
                Text(L10n.tr("应用与窗口"))
                    .font(.orbisBody(.semibold))
                    .foregroundStyle(p.text)
                    .lineLimit(1)
                Spacer()
                if desktop.stageLauncherLoading {
                    OrbisStatusDot(tone: p.accent, working: true)
                }
                Button {
                    let next: StageLauncherPresentation = isFullMode ? .quickPeek : .full
                    if next == .full {
                        OrbisHaptics.commit()
                    } else {
                        OrbisHaptics.selectionChanged()
                    }
                    searchFocused = false
                    onPresentationChange(next)
                } label: {
                    HStack(spacing: 4) {
                        Text(isFullMode ? L10n.tr("收起") : L10n.tr("全部应用"))
                            .font(.orbisCaption(.semibold))
                        Image(systemName: isFullMode ? "chevron.down" : "chevron.up")
                            .font(.system(size: 10, weight: .bold))
                    }
                    .foregroundStyle(isFullMode ? p.secondary : p.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                }
                .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.35))

                Button {
                    searchFocused = false
                    onPresentationChange(.closed)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 30, height: 30)
                }
                .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: false, intensity: 0.40))
                .accessibilityLabel(L10n.tr("关闭"))
            }
            .frame(height: 36)
            .padding(.horizontal, 18)
        }
    }

    @ViewBuilder
    private func windowsSection(
        p: OrbisPalette,
        filteredWindows: [StageLauncherWindow],
        trimmedQuery: String,
        activeGroupForNew: StageLauncherWindowGroup?,
        activeWindowId: String?,
        secondaryWindowId: String?,
        canSnapSplit: Bool
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(L10n.tr("窗口"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.secondary)
                if !filteredWindows.isEmpty {
                    Text("\(filteredWindows.count)")
                        .font(.orbisCaption(.medium, mono: true))
                        .foregroundStyle(p.secondary)
                }
                Spacer()
                if let activeGroupForNew, trimmedQuery.isEmpty {
                    Button {
                        onNewWindow(activeGroupForNew)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "plus")
                                .font(.system(size: 10, weight: .bold))
                            Text(L10n.tr("新建窗口"))
                                .font(.orbisCaption(.medium))
                        }
                        .foregroundStyle(p.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.34))
                }
            }
            .padding(.horizontal, 18)

            if filteredWindows.isEmpty {
                Text(trimmedQuery.isEmpty ? L10n.tr("暂无打开窗口") : L10n.tr("未找到匹配项"))
                    .font(.orbisLabel())
                    .foregroundStyle(p.secondary)
                    .frame(maxWidth: .infinity, minHeight: 76)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 12) {
                        ForEach(filteredWindows) { window in
                            StageWindowThumbnailCard(
                                window: window,
                                isActive: window.windowId == activeWindowId || window.isFocused,
                                isSecondary: window.windowId == secondaryWindowId,
                                cardWidth: windowCardWidthPt,
                                previewHeight: windowPreviewHeightPt,
                                onSelect: { onSelectWindow(window) },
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
                    .padding(.horizontal, 18)
                    .padding(.vertical, 4)
                }
                .scrollDisabled(false)
                .frame(height: windowPreviewHeightPt + 42)
            }
        }
    }

    @ViewBuilder
    private func dockSection(
        p: OrbisPalette,
        allDockApps: [StageLauncherApp]
    ) -> some View {
        let dockTrayShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(L10n.tr("程序坞"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.secondary)
                Spacer()
                if onToggleDockApp != nil {
                    if editingDock && dockCustomState.isCustomized, let onResetDock {
                        Button {
                            OrbisHaptics.selectionChanged()
                            onResetDock()
                        } label: {
                            Text(L10n.tr("恢复默认"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(p.secondary)
                                .padding(.horizontal, 11)
                                .padding(.vertical, 4)
                        }
                        .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.36))
                    }
                    Button {
                        let nextEditing = !editingDock
                        if nextEditing {
                            OrbisHaptics.commit()
                        } else {
                            OrbisHaptics.selectionChanged()
                        }
                        withAnimation(reduced ? nil : .easeInOut(duration: 0.18)) {
                            editingDock = nextEditing
                        }
                        if nextEditing && presentation != .full {
                            onPresentationChange(.full)
                        }
                    } label: {
                        Text(editingDock ? L10n.tr("完成") : L10n.tr("编辑"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(editingDock ? p.accent : p.text)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: editingDock, intensity: 0.38))
                }
            }
            .padding(.horizontal, 18)

            if allDockApps.isEmpty && editingDock {
                Text(L10n.tr("点击下方应用添加到程序坞"))
                    .font(.orbisLabel())
                    .foregroundStyle(p.secondary)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 6)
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
                                VStack(spacing: 4) {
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
                                        .frame(width: 4.5, height: 4.5)
                                }
                                .frame(width: 52)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(app.appName)
                            .contextMenu {
                                if app.isRunning,
                                   desktop.controlEnabled,
                                   let onQuitApp,
                                   !isStageProtectedShellApp(bundleId: app.bundleId, appId: app.appId, appName: app.appName) {
                                    Button(role: .destructive) {
                                        OrbisHaptics.commit()
                                        onQuitApp(nil, app.pid, app.bundleId, app.appId, app.appName)
                                    } label: {
                                        Label(L10n.tr("退出并结束后台"), systemImage: "power")
                                    }
                                }
                                if let onToggleDockApp {
                                    Button(role: .destructive) {
                                        OrbisHaptics.selectionChanged()
                                        onToggleDockApp(app)
                                    } label: {
                                        Label(L10n.tr("从程序坞移除"), systemImage: "minus.circle")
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
                                VStack(spacing: 4) {
                                    Image(systemName: "plus")
                                        .font(.system(size: 18, weight: .semibold))
                                        .foregroundStyle(p.secondary)
                                        .frame(width: 46, height: 46)
                                        .stagePorcelainSurface(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous),
                                            palette: p,
                                            inset: false,
                                            intensity: 0.4
                                        )
                                    Color.clear.frame(width: 4.5, height: 4.5)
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
                .stagePorcelainSurface(dockTrayShape, palette: p, inset: true, intensity: 0.45)
                .padding(.horizontal, 16)
            }
        }
    }

    @ViewBuilder
    private func backgroundAppsSection(
        p: OrbisPalette,
        backgroundApps: [StageLauncherApp]
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(L10n.tr("后台运行"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.secondary)
                Text("\(backgroundApps.count)")
                    .font(.orbisCaption(.medium, mono: true))
                    .foregroundStyle(p.secondary)
            }
            .padding(.horizontal, 18)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(spacing: 10) {
                    ForEach(backgroundApps) { bgApp in
                        StageBackgroundAppChip(
                            app: bgApp,
                            onOpen: { onSelectApp(bgApp) },
                            onQuit: (desktop.controlEnabled && onQuitApp != nil)
                                ? { onQuitApp?(nil, bgApp.pid, bgApp.bundleId, bgApp.appId, bgApp.appName) }
                                : nil
                        )
                    }
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 2)
            }
            .scrollDisabled(false)
        }
    }

    @ViewBuilder
    private func allAppsSection(
        p: OrbisPalette,
        filteredApps: [StageLauncherApp]
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(L10n.tr("全部应用"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(p.secondary)
                Spacer()
                if editingDock {
                    Text(L10n.tr("点击下方应用添加到程序坞"))
                        .font(.orbisCaption())
                        .foregroundStyle(p.secondary)
                }
            }
            .padding(.horizontal, 18)

            LazyVGrid(columns: appColumns, spacing: 16) {
                ForEach(filteredApps) { app in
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
                        VStack(spacing: 6) {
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
                                        .frame(width: 20, height: 20)
                                        .background(inDock ? p.accent : p.lift, in: Circle())
                                        .overlay(
                                            Circle().strokeBorder(
                                                inDock ? p.base : p.outline,
                                                lineWidth: 1.3
                                            )
                                        )
                                        .offset(x: 4, y: -4)
                                }
                            }
                            Text(app.appName)
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(p.text)
                                .lineLimit(1)
                                .frame(maxWidth: .infinity)
                            Circle()
                                .fill(app.isRunning ? p.accent : Color.clear)
                                .frame(width: 4.5, height: 4.5)
                        }
                    }
                    .buttonStyle(.plain)
                    .contextMenu {
                        if app.isRunning,
                           desktop.controlEnabled,
                           let onQuitApp,
                           !isStageProtectedShellApp(bundleId: app.bundleId, appId: app.appId, appName: app.appName) {
                            Button(role: .destructive) {
                                OrbisHaptics.commit()
                                onQuitApp(nil, app.pid, app.bundleId, app.appId, app.appName)
                            } label: {
                                Label(L10n.tr("退出并结束后台"), systemImage: "power")
                            }
                        }
                        if let onToggleDockApp {
                            Button(role: inDock ? .destructive : nil) {
                                OrbisHaptics.selectionChanged()
                                onToggleDockApp(app)
                            } label: {
                                Label(
                                    inDock ? L10n.tr("从程序坞移除") : L10n.tr("添加到程序坞"),
                                    systemImage: inDock ? "minus.circle" : "plus.circle"
                                )
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 18)
        }
    }

    @ViewBuilder
    private func searchWellSection(p: OrbisPalette) -> some View {
        let searchShape = RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous)
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(p.secondary)
            TextField(
                "",
                text: $query,
                prompt: Text(L10n.tr("搜索应用和窗口")).foregroundStyle(p.secondary.opacity(0.78))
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
        .frame(minHeight: 46)
        .stagePorcelainSurface(searchShape, palette: p, inset: true, intensity: 0.65)
        .background {
            searchShape.stroke(p.accent.opacity(searchFocused ? 0.12 : 0), lineWidth: 8)
        }
        .overlay {
            searchShape.stroke(p.accent.opacity(searchFocused ? 0.30 : 0), lineWidth: 1.1)
        }
        .padding(.horizontal, 18)
        .padding(.top, 8)
        .padding(.bottom, max(max(18, bottomSafeInsetPt + 6), keyboardBottomInset > 1 ? keyboardBottomInset + 10 : max(20, bottomSafeInsetPt + 6)))
    }
}
#endif
