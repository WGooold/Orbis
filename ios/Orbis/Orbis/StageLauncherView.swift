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
    let compact: Bool
    let onSelect: () -> Void
    var onSnapSecondary: (() -> Void)? = nil
    var onQuit: (() -> Void)? = nil
    let onClose: () -> Void

    private var cardWidth: CGFloat { compact ? 140 : 168 }
    private var previewHeight: CGFloat { compact ? 84 : 104 }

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
                                size: compact ? 30 : 36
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

// MARK: - Unified 3-Detent Continuous Interactive Porcelain Stage Launcher Overlay (iOS)

/// Single-surface continuous Porcelain Stage Launcher sheet (`closed` <-> `quickPeek` <-> `full`).
/// Follows thumb 1:1 with C¹-continuous height kinematics, smooth cross-stage morphing, and
/// velocity-preserving spring settle across bottom-bar pull-up, QuickPeek drag, and Full Launcher drag.
struct StageInteractiveLauncherSheetView: View {
    @ObservedObject var desktop: RemoteDesktopController
    let presentation: StageLauncherPresentation
    let liveHeightPt: CGFloat
    let peekTargetPt: CGFloat
    let fullTargetPt: CGFloat
    let isDraggingExternal: Bool
    let externalDetentStage: Int
    var dockCustomState: StageDockCustomState = StageDockCustomState()
    var initialEditingDock: Bool = false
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
    @State private var localDragOrigin: StageLauncherPresentation? = nil
    @FocusState private var searchFocused: Bool

    private let appColumns = Array(repeating: GridItem(.flexible(), spacing: 12), count: 4)

    var body: some View {
        let p = stagePorcelainPalette(scheme)
        let morph = computeStageLauncherMorphProgress(
            heightPt: liveHeightPt,
            peekPt: peekTargetPt,
            fullPt: fullTargetPt
        )
        let fullLayerActive = morph.fullLayerInteractive
        let morphParallaxPt: CGFloat = 22

        let windows = desktop.stageLauncherWindows
        let dockAppsQuick = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState)
        let backgroundAppsQuick = stageBackgroundRunningApps(from: desktop.stageLauncherApps, windows: windows)
        let showQuickDockSection = !dockAppsQuick.isEmpty || !desktop.stageLauncherApps.isEmpty

        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let filteredWindows = filterStageLauncherWindows(windows, query: trimmedQuery)
        let groupedWindows = groupStageLauncherWindows(filteredWindows)
        let filteredApps = filterStageLauncherApps(desktop.stageLauncherApps, query: trimmedQuery)
        let backgroundAppsFull = stageBackgroundRunningApps(
            from: desktop.stageLauncherApps,
            windows: windows,
            query: trimmedQuery
        )
        let allDockApps = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState)
        let showFullDockSection = (trimmedQuery.isEmpty || editingDock)
            && (!allDockApps.isEmpty || !desktop.stageLauncherApps.isEmpty)

        let activeWindowId = desktop.stageState?.activeWindowId
        let secondaryWindowId = desktop.stageState?.secondaryWindowId
        let canSnapSplit = desktop.supportsStageSnapSplit && activeWindowId != nil && desktop.controlEnabled

        let strongDetent = externalDetentStage >= 2 || externalDetentStage <= -2
        let draggingAny = isDraggingExternal || localDragOrigin != nil
        let handleWidth: CGFloat = {
            if draggingAny && strongDetent { return 54 }
            if draggingAny && externalDetentStage != 0 { return 44 }
            return 36
        }()

        let sheetShape = UnevenRoundedRectangle(
            topLeadingRadius: OrbisRadius.sheet,
            bottomLeadingRadius: 0,
            bottomTrailingRadius: 0,
            topTrailingRadius: OrbisRadius.sheet,
            style: .continuous
        )
        let quickDockTrayShape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        let fullDockTrayShape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        let searchShape = RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous)

        let sheetDragGesture = DragGesture(minimumDistance: 6, coordinateSpace: .global)
            .onChanged { value in
                let origin: StageLauncherPresentation
                if let existing = localDragOrigin {
                    origin = existing
                } else {
                    let resolved = presentation == .closed
                        ? (fullLayerActive ? StageLauncherPresentation.full : .quickPeek)
                        : presentation
                    localDragOrigin = resolved
                    origin = resolved
                    if searchFocused {
                        searchFocused = false
                    }
                }
                onSheetDragChanged(value.translation.height, origin)
            }
            .onEnded { value in
                let origin = localDragOrigin
                    ?? (presentation == .closed
                        ? (fullLayerActive ? StageLauncherPresentation.full : .quickPeek)
                        : presentation)
                localDragOrigin = nil
                onSheetDragEnded(
                    value.translation.height,
                    value.predictedEndTranslation.height,
                    origin
                )
            }

        ZStack(alignment: .bottom) {
            p.scrim
                .opacity(Double(morph.scrimAlpha))
                .ignoresSafeArea()
                .onTapGesture {
                    searchFocused = false
                    onPresentationChange(.closed)
                }

            VStack(spacing: 0) {
                // Shared recessed tactile drag grip (tappable to toggle QuickPeek <-> Full)
                HStack {
                    Spacer()
                    StageRecessedGrip(
                        palette: p,
                        width: handleWidth,
                        height: 5,
                        emphasized: draggingAny && strongDetent
                    )
                    Spacer()
                }
                .padding(.top, 10)
                .padding(.bottom, 6)
                .contentShape(Rectangle())
                .onTapGesture {
                    let next: StageLauncherPresentation = fullLayerActive ? .quickPeek : .full
                    if next == .full {
                        OrbisHaptics.commit()
                    } else {
                        OrbisHaptics.selectionChanged()
                    }
                    searchFocused = false
                    onPresentationChange(next)
                }
                .gesture(sheetDragGesture)
                .animation(reduced ? nil : .spring(response: 0.24, dampingFraction: 0.84), value: handleWidth)

                ZStack(alignment: .top) {
                    if morph.showQuickPeekLayer {
                        quickPeekContentLayer(
                            p: p,
                            windows: windows,
                            dockApps: dockAppsQuick,
                            backgroundApps: backgroundAppsQuick,
                            showDockSection: showQuickDockSection,
                            activeWindowId: activeWindowId,
                            secondaryWindowId: secondaryWindowId,
                            canSnapSplit: canSnapSplit,
                            dockTrayShape: quickDockTrayShape
                        )
                        .opacity(Double(morph.peekContentAlpha))
                        .offset(y: morph.peekTranslateYFactor * morphParallaxPt)
                        .allowsHitTesting(!fullLayerActive && !isDraggingExternal)
                        .contentShape(Rectangle())
                        .simultaneousGesture(sheetDragGesture)
                    }

                    if morph.showFullLayer {
                        fullLauncherContentLayer(
                            p: p,
                            trimmedQuery: trimmedQuery,
                            groupedWindows: groupedWindows,
                            filteredApps: filteredApps,
                            backgroundApps: backgroundAppsFull,
                            allDockApps: allDockApps,
                            showDockSection: showFullDockSection,
                            activeWindowId: activeWindowId,
                            secondaryWindowId: secondaryWindowId,
                            canSnapSplit: canSnapSplit,
                            dockTrayShape: fullDockTrayShape,
                            searchShape: searchShape,
                            headerDragGesture: sheetDragGesture
                        )
                        .opacity(Double(morph.fullContentAlpha))
                        .offset(y: morph.fullTranslateYFactor * morphParallaxPt)
                        .allowsHitTesting(fullLayerActive && !isDraggingExternal)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            }
            .frame(maxWidth: .infinity)
            .frame(height: max(1, liveHeightPt), alignment: .top)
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
                color: p.scrim.opacity((p.dark ? 0.50 : 0.22) * Double(morph.peekProgress)),
                radius: 18,
                x: 0,
                y: -4
            )
        }
        .ignoresSafeArea(.container, edges: .bottom)
        .onChange(of: initialEditingDock) { _, next in
            if next {
                editingDock = true
            }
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
            if initialEditingDock {
                editingDock = true
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier(fullLayerActive ? "stage-launcher-view" : "stage-quick-switcher")
    }

    @ViewBuilder
    private func quickPeekContentLayer(
        p: OrbisPalette,
        windows: [StageLauncherWindow],
        dockApps: [StageLauncherApp],
        backgroundApps: [StageLauncherApp],
        showDockSection: Bool,
        activeWindowId: String?,
        secondaryWindowId: String?,
        canSnapSplit: Bool,
        dockTrayShape: RoundedRectangle
    ) -> some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Text(L10n.tr("窗口"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(p.secondary)
                        Spacer()
                        Button {
                            OrbisHaptics.commit()
                            onPresentationChange(.full)
                        } label: {
                            HStack(spacing: 4) {
                                Text(L10n.tr("全部应用"))
                                    .font(.orbisLabel(.semibold))
                                Image(systemName: "chevron.up")
                                    .font(.system(size: 10, weight: .bold))
                            }
                            .foregroundStyle(p.accent)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                        }
                        .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.35))
                    }
                    .padding(.horizontal, 18)

                    if windows.isEmpty {
                        HStack(spacing: 8) {
                            if desktop.stageLauncherLoading {
                                OrbisStatusDot(tone: p.accent, working: true)
                            }
                            Text(L10n.tr("暂无打开窗口"))
                                .font(.orbisLabel())
                                .foregroundStyle(p.secondary)
                        }
                        .frame(maxWidth: .infinity, minHeight: 74)
                    } else {
                        ScrollView(.horizontal, showsIndicators: false) {
                            LazyHStack(spacing: 12) {
                                ForEach(windows) { window in
                                    StageWindowThumbnailCard(
                                        window: window,
                                        isActive: window.windowId == activeWindowId || window.isFocused,
                                        isSecondary: window.windowId == secondaryWindowId,
                                        compact: true,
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
                            .padding(.vertical, 6)
                        }
                        .frame(height: 134)
                    }
                }

                if !backgroundApps.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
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
                    }
                }

                if showDockSection {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.tr("程序坞"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(p.secondary)
                            .padding(.horizontal, 18)

                        ScrollView(.horizontal, showsIndicators: false) {
                            LazyHStack(spacing: 14) {
                                ForEach(dockApps) { app in
                                    Button {
                                        onSelectApp(app)
                                    } label: {
                                        VStack(spacing: 5) {
                                            StageAppIconBadge(
                                                appId: app.appId,
                                                bundleId: app.bundleId,
                                                appName: app.appName,
                                                iconPngBase64: app.iconPngBase64,
                                                size: 46
                                            )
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
                                if onToggleDockApp != nil {
                                    Button {
                                        OrbisHaptics.commit()
                                        editingDock = true
                                        onPresentationChange(.full)
                                    } label: {
                                        VStack(spacing: 5) {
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
                        .stagePorcelainSurface(dockTrayShape, palette: p, inset: true, intensity: 0.45)
                        .padding(.horizontal, 16)
                    }
                }
            }
            .padding(.top, 4)
            .padding(.bottom, 24)
        }
    }

    @ViewBuilder
    private func fullLauncherContentLayer<G: Gesture>(
        p: OrbisPalette,
        trimmedQuery: String,
        groupedWindows: [StageLauncherWindowGroup],
        filteredApps: [StageLauncherApp],
        backgroundApps: [StageLauncherApp],
        allDockApps: [StageLauncherApp],
        showDockSection: Bool,
        activeWindowId: String?,
        secondaryWindowId: String?,
        canSnapSplit: Bool,
        dockTrayShape: RoundedRectangle,
        searchShape: RoundedRectangle,
        headerDragGesture: G
    ) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Text(L10n.tr("应用与窗口"))
                    .font(.orbisTitle())
                    .foregroundStyle(p.text)
                Spacer()
                if desktop.stageLauncherLoading {
                    OrbisStatusDot(tone: p.accent, working: true)
                }
                Button {
                    searchFocused = false
                    onPresentationChange(.closed)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13.5, weight: .bold))
                        .foregroundStyle(p.secondary)
                        .frame(width: 36, height: 36)
                }
                .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: false, intensity: 0.42))
                .accessibilityLabel(L10n.tr("关闭"))
            }
            .padding(.horizontal, 20)
            .padding(.top, 2)
            .padding(.bottom, 10)
            .contentShape(Rectangle())
            .gesture(headerDragGesture)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 22) {
                    if !trimmedQuery.isEmpty && groupedWindows.isEmpty && backgroundApps.isEmpty && filteredApps.isEmpty {
                        Text(L10n.tr("未找到匹配项"))
                            .font(.orbisBody())
                            .foregroundStyle(p.secondary)
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else {
                        if !groupedWindows.isEmpty || trimmedQuery.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                Text(L10n.tr("窗口"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(p.secondary)
                                    .padding(.horizontal, 20)

                                if groupedWindows.isEmpty {
                                    Text(L10n.tr("暂无打开窗口"))
                                        .font(.orbisLabel())
                                        .foregroundStyle(p.secondary)
                                        .padding(.horizontal, 20)
                                        .padding(.vertical, 8)
                                } else {
                                    ForEach(groupedWindows) { group in
                                        VStack(alignment: .leading, spacing: 8) {
                                            HStack(spacing: 8) {
                                                StageAppIconBadge(
                                                    appId: group.bundleId ?? group.appKey,
                                                    bundleId: group.bundleId,
                                                    appName: group.appName,
                                                    iconPngBase64: group.iconPngBase64,
                                                    size: 20,
                                                    cornerRadius: 5
                                                )
                                                Text(group.appName)
                                                    .font(.orbisBody(.semibold))
                                                    .foregroundStyle(p.text)
                                                    .lineLimit(1)
                                                Text("\(group.windows.count)")
                                                    .font(.orbisCaption(.medium, mono: true))
                                                    .foregroundStyle(p.secondary)
                                                Spacer()
                                                Button {
                                                    onNewWindow(group)
                                                } label: {
                                                    Image(systemName: "plus")
                                                        .font(.system(size: 12, weight: .semibold))
                                                        .foregroundStyle(p.secondary)
                                                        .frame(width: 30, height: 30)
                                                }
                                                .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: false, intensity: 0.4))
                                                .accessibilityLabel(L10n.tr("新建窗口"))

                                                if desktop.controlEnabled,
                                                   let onQuitApp,
                                                   !isStageProtectedShellApp(bundleId: group.bundleId, appId: group.appKey, appName: group.appName) {
                                                    Button {
                                                        onQuitApp(
                                                            group.windows.first?.windowId,
                                                            group.pid,
                                                            group.bundleId,
                                                            group.bundleId ?? group.appKey,
                                                            group.appName
                                                        )
                                                    } label: {
                                                        Image(systemName: "power")
                                                            .font(.system(size: 12, weight: .semibold))
                                                            .foregroundStyle(p.error)
                                                            .frame(width: 30, height: 30)
                                                    }
                                                    .buttonStyle(StagePorcelainButtonStyle(shape: Circle(), palette: p, selected: false, intensity: 0.4))
                                                    .accessibilityLabel(L10n.tr("退出并结束后台"))
                                                }
                                            }
                                            .padding(.horizontal, 20)

                                            ScrollView(.horizontal, showsIndicators: false) {
                                                LazyHStack(spacing: 14) {
                                                    ForEach(group.windows) { window in
                                                        StageWindowThumbnailCard(
                                                            window: window,
                                                            isActive: window.windowId == activeWindowId || window.isFocused,
                                                            isSecondary: window.windowId == secondaryWindowId,
                                                            compact: false,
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
                                                .padding(.horizontal, 20)
                                                .padding(.vertical, 6)
                                            }
                                            .frame(height: 156)
                                        }
                                    }
                                }
                            }
                        }

                        if !backgroundApps.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 6) {
                                    Text(L10n.tr("后台运行"))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(p.secondary)
                                    Text("\(backgroundApps.count)")
                                        .font(.orbisCaption(.medium, mono: true))
                                        .foregroundStyle(p.secondary)
                                }
                                .padding(.horizontal, 20)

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
                                    .padding(.horizontal, 20)
                                    .padding(.vertical, 2)
                                }
                            }
                        }

                        if showDockSection {
                            let hasDockOrder = allDockApps.contains { $0.dockIndex != nil } || dockCustomState.isCustomized
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 8) {
                                    Text(hasDockOrder ? L10n.tr("程序坞") : L10n.tr("运行中"))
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
                                                    .padding(.vertical, 5)
                                            }
                                            .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: false, intensity: 0.38))
                                        }
                                        Button {
                                            OrbisHaptics.selectionChanged()
                                            withAnimation(reduced ? nil : .easeInOut(duration: 0.18)) {
                                                editingDock.toggle()
                                            }
                                        } label: {
                                            Text(editingDock ? L10n.tr("完成") : L10n.tr("编辑"))
                                                .font(.orbisCaption(.semibold))
                                                .foregroundStyle(editingDock ? p.accent : p.text)
                                                .padding(.horizontal, 12)
                                                .padding(.vertical, 5)
                                        }
                                        .buttonStyle(StagePorcelainButtonStyle(shape: Capsule(), palette: p, selected: editingDock, intensity: 0.4))
                                    }
                                }
                                .padding(.horizontal, 20)

                                if allDockApps.isEmpty && editingDock {
                                    Text(L10n.tr("点击下方应用添加到程序坞"))
                                        .font(.orbisLabel())
                                        .foregroundStyle(p.secondary)
                                        .padding(.horizontal, 20)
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
                                                    VStack(spacing: 5) {
                                                        ZStack(alignment: .topTrailing) {
                                                            StageAppIconBadge(
                                                                appId: app.appId,
                                                                bundleId: app.bundleId,
                                                                appName: app.appName,
                                                                iconPngBase64: app.iconPngBase64,
                                                                size: 50
                                                            )
                                                            if editingDock && onToggleDockApp != nil {
                                                                Image(systemName: "xmark")
                                                                    .font(.system(size: 9, weight: .bold))
                                                                    .foregroundStyle(p.onAccent)
                                                                    .frame(width: 19, height: 19)
                                                                    .background(p.error, in: Circle())
                                                                    .overlay(Circle().strokeBorder(p.base, lineWidth: 1.5))
                                                                    .offset(x: 4, y: -4)
                                                            }
                                                        }
                                                        Text(app.appName)
                                                            .font(.orbisCaption(.medium))
                                                            .foregroundStyle(p.text)
                                                            .lineLimit(1)
                                                            .frame(width: 60)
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
                                                    withAnimation(reduced ? nil : .easeInOut(duration: 0.18)) {
                                                        editingDock = true
                                                    }
                                                } label: {
                                                    VStack(spacing: 5) {
                                                        Image(systemName: "plus")
                                                            .font(.system(size: 19, weight: .semibold))
                                                            .foregroundStyle(p.secondary)
                                                            .frame(width: 50, height: 50)
                                                            .stagePorcelainSurface(
                                                                RoundedRectangle(cornerRadius: 13, style: .continuous),
                                                                palette: p,
                                                                inset: false,
                                                                intensity: 0.42
                                                            )
                                                        Text(L10n.tr("添加到程序坞"))
                                                            .font(.orbisCaption(.medium))
                                                            .foregroundStyle(p.secondary)
                                                            .lineLimit(1)
                                                            .frame(width: 60)
                                                        Color.clear.frame(width: 4.5, height: 4.5)
                                                    }
                                                }
                                                .buttonStyle(.plain)
                                            }
                                        }
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 12)
                                    }
                                    .stagePorcelainSurface(dockTrayShape, palette: p, inset: true, intensity: 0.48)
                                    .padding(.horizontal, 18)
                                }
                            }
                        }

                        if !filteredApps.isEmpty {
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
                                .padding(.horizontal, 20)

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
                                                            .background(
                                                                inDock ? p.accent : p.lift,
                                                                in: Circle()
                                                            )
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
                    }
                }
                .padding(.top, 6)
                .padding(.bottom, 18)
            }
            .scrollDismissesKeyboard(.interactively)

            // Bottom thumb-zone recessed porcelain search well (inset-md + focus-halo)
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
            .frame(minHeight: 48)
            .stagePorcelainSurface(searchShape, palette: p, inset: true, intensity: 0.65)
            .background {
                searchShape.stroke(p.accent.opacity(searchFocused ? 0.12 : 0), lineWidth: 8)
            }
            .overlay {
                searchShape.stroke(p.accent.opacity(searchFocused ? 0.30 : 0), lineWidth: 1.1)
            }
            .padding(.horizontal, 18)
            .padding(.top, 8)
            .padding(.bottom, 22)
        }
    }
}
#endif
