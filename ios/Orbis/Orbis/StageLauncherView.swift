#if canImport(UIKit)
import SwiftUI
import UIKit

// MARK: - Cached App Icon Badge

struct StageAppIconBadge: View {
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
                shape.fill(Color.white.opacity(0.12))
                if let first = appName.trimmingCharacters(in: .whitespacesAndNewlines).first {
                    Text(String(first).uppercased())
                        .font(.system(size: max(11, size * 0.44), weight: .semibold, design: .rounded))
                        .foregroundStyle(Color.white.opacity(0.88))
                } else {
                    Image(systemName: "macwindow")
                        .font(.system(size: max(11, size * 0.44), weight: .medium))
                        .foregroundStyle(Color.white.opacity(0.82))
                }
            }
            .frame(width: size, height: size)
            .overlay(shape.strokeBorder(Color.white.opacity(0.14), lineWidth: 0.75))
        }
    }
}

// MARK: - Window Thumbnail Card

private struct StageWindowThumbnailCard: View {
    let window: StageLauncherWindow
    let isActive: Bool
    var isSecondary: Bool = false
    let compact: Bool
    let onSelect: () -> Void
    var onSnapSecondary: (() -> Void)? = nil
    let onClose: () -> Void

    private var cardWidth: CGFloat { compact ? 136 : 164 }
    private var previewHeight: CGFloat { compact ? 84 : 104 }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        VStack(alignment: .leading, spacing: 0) {
            ZStack(alignment: .topTrailing) {
                Button(action: onSelect) {
                    ZStack {
                        Color(hex: 0x111318)
                        if let thumb = StageIconCache.shared.thumbnailImage(
                            windowId: window.windowId,
                            base64: window.thumbnailJpegBase64
                        ) {
                            Image(uiImage: thumb)
                                .resizable()
                                .interpolation(.high)
                                .aspectRatio(contentMode: .fill)
                                .frame(width: cardWidth, height: previewHeight)
                                .clipped()
                        } else {
                            StageAppIconBadge(
                                appId: window.bundleId ?? window.canonicalAppKey,
                                bundleId: window.bundleId,
                                appName: window.appName,
                                iconPngBase64: window.iconPngBase64,
                                size: compact ? 30 : 36
                            )
                            .opacity(0.85)
                        }
                    }
                    .frame(width: cardWidth, height: previewHeight)
                    .clipped()
                }
                .buttonStyle(.plain)

                HStack(spacing: 5) {
                    if let onSnapSecondary, !isActive, !isSecondary {
                        Button(action: onSnapSecondary) {
                            Image(systemName: "rectangle.split.1x2")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(Color.white.opacity(0.94))
                                .frame(width: 24, height: 24)
                                .background(Color.black.opacity(0.62), in: Circle())
                                .overlay(Circle().strokeBorder(Color.white.opacity(0.22), lineWidth: 0.6))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.tr("下半屏贴靠"))
                    }

                    Button(action: onClose) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(Color.white.opacity(0.92))
                            .frame(width: 24, height: 24)
                            .background(Color.black.opacity(0.62), in: Circle())
                            .overlay(Circle().strokeBorder(Color.white.opacity(0.18), lineWidth: 0.6))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("关闭窗口"))
                }
                .padding(6)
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
                        .font(.system(size: 12, weight: isActive ? .semibold : .medium))
                        .foregroundStyle(Color.white.opacity(isActive ? 0.96 : 0.82))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 7)
                .frame(width: cardWidth, alignment: .leading)
                .background(Color(hex: 0x161920))
            }
            .buttonStyle(.plain)
        }
        .frame(width: cardWidth)
        .clipShape(shape)
        .overlay(
            shape.strokeBorder(
                isActive ? Color.white.opacity(0.75) : Color.white.opacity(0.14),
                lineWidth: isActive ? 1.4 : 0.75
            )
        )
        .accessibilityElement(children: .contain)
    }
}

// MARK: - Half-Height Quick Peek Switcher

struct StageQuickPeekView: View {
    @ObservedObject var desktop: RemoteDesktopController
    var dockCustomState: StageDockCustomState = StageDockCustomState()
    var detentHint: String? = nil
    var isStrongDetent: Bool = false
    let onSelectWindow: (StageLauncherWindow) -> Void
    var onSnapSecondaryWindow: ((StageLauncherWindow) -> Void)? = nil
    let onCloseWindow: (StageLauncherWindow) -> Void
    let onSelectApp: (StageLauncherApp) -> Void
    var onToggleDockApp: ((StageLauncherApp) -> Void)? = nil
    var onStartEditDock: (() -> Void)? = nil
    let onExpandFull: () -> Void
    let onDismiss: () -> Void

    @State private var dragDeltaY: CGFloat = 0
    @State private var dragNotch: Int = 0

    var body: some View {
        let windows = desktop.stageLauncherWindows
        let dockApps = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState)
        let showDockSection = !dockApps.isEmpty || !desktop.stageLauncherApps.isEmpty
        let activeWindowId = desktop.stageState?.activeWindowId
        let secondaryWindowId = desktop.stageState?.secondaryWindowId
        let canSnapSplit = desktop.supportsStageSnapSplit && activeWindowId != nil && desktop.controlEnabled
        let liveBanner: String? = detentHint ?? {
            switch dragNotch {
            case 1: return L10n.tr("松手展开 · 全部应用与搜索")
            case -1: return L10n.tr("松手收起")
            default: return nil
            }
        }()
        let highlightStrong = isStrongDetent || dragNotch == 1

        VStack(spacing: 10) {
            VStack(spacing: 6) {
                Capsule()
                    .fill(Color.white.opacity((detentHint != nil || dragNotch != 0) ? 0.90 : 0.34))
                    .frame(width: highlightStrong ? 52 : (dragNotch != 0 ? 44 : 36), height: 4.5)
                    .padding(.top, 8)
                if let banner = liveBanner {
                    Text(banner)
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.94))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 3)
                        .background(
                            highlightStrong ? Color(hex: 0x3B82F6).opacity(0.28) : Color(hex: 0x1E2433),
                            in: Capsule()
                        )
                        .overlay(
                            Capsule().strokeBorder(
                                highlightStrong ? Color(hex: 0x3B82F6).opacity(0.75) : Color.white.opacity(0.16),
                                lineWidth: 0.7
                            )
                        )
                }
            }

            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(L10n.tr("窗口"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.62))
                    Spacer()
                    Button(action: onExpandFull) {
                        HStack(spacing: 4) {
                            Text(L10n.tr("全部应用"))
                                .font(.system(size: 12, weight: .medium))
                            Image(systemName: "chevron.up")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .foregroundStyle(Color.white.opacity(0.78))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)

                if windows.isEmpty {
                    HStack(spacing: 8) {
                        if desktop.stageLauncherLoading {
                            ProgressView()
                                .tint(Color.white.opacity(0.75))
                                .scaleEffect(0.85)
                        }
                        Text(L10n.tr("暂无打开窗口"))
                            .font(.system(size: 13))
                            .foregroundStyle(Color.white.opacity(0.55))
                    }
                    .frame(maxWidth: .infinity, minHeight: 72)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 10) {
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
                                    onClose: { onCloseWindow(window) }
                                )
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                    .frame(height: 118)
                }
            }

            if showDockSection {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.tr("程序坞"))
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.62))
                        .padding(.horizontal, 16)

                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(spacing: 14) {
                            ForEach(dockApps) { app in
                                Button {
                                    onSelectApp(app)
                                } label: {
                                    VStack(spacing: 4) {
                                        StageAppIconBadge(
                                            appId: app.appId,
                                            bundleId: app.bundleId,
                                            appName: app.appName,
                                            iconPngBase64: app.iconPngBase64,
                                            size: 46
                                        )
                                        Circle()
                                            .fill(app.isRunning ? Color.white.opacity(0.88) : Color.clear)
                                            .frame(width: 4, height: 4)
                                    }
                                    .frame(width: 52)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(app.appName)
                                .contextMenu {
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
                            if let onStartEditDock {
                                Button {
                                    OrbisHaptics.commit()
                                    onStartEditDock()
                                } label: {
                                    VStack(spacing: 4) {
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(Color.white.opacity(0.08))
                                            .frame(width: 46, height: 46)
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                    .strokeBorder(Color.white.opacity(0.22), lineWidth: 0.9)
                                            )
                                            .overlay(
                                                Image(systemName: "plus")
                                                    .font(.system(size: 19, weight: .semibold))
                                                    .foregroundStyle(Color.white.opacity(0.86))
                                            )
                                        Color.clear.frame(width: 4, height: 4)
                                    }
                                    .frame(width: 52)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(L10n.tr("添加到程序坞"))
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                    .frame(height: 58)
                }
            }
        }
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity)
        .background(
            UnevenRoundedRectangle(
                topLeadingRadius: 24,
                bottomLeadingRadius: 0,
                bottomTrailingRadius: 0,
                topTrailingRadius: 24,
                style: .continuous
            )
            .fill(Color(hex: 0x101218).opacity(0.95))
        )
        .overlay(
            UnevenRoundedRectangle(
                topLeadingRadius: 24,
                bottomLeadingRadius: 0,
                bottomTrailingRadius: 0,
                topTrailingRadius: 24,
                style: .continuous
            )
            .strokeBorder(Color.white.opacity(0.14), lineWidth: 0.75)
        )
        .offset(y: dragDeltaY >= 0 ? dragDeltaY : max(-72, dragDeltaY * 0.55))
        .gesture(
            DragGesture(minimumDistance: 6)
                .onChanged { value in
                    dragDeltaY = value.translation.height
                    let nextNotch: Int
                    if dragDeltaY <= -56 {
                        nextNotch = 1
                    } else if dragDeltaY >= 52 {
                        nextNotch = -1
                    } else {
                        nextNotch = 0
                    }
                    if nextNotch != dragNotch {
                        dragNotch = nextNotch
                        if nextNotch == 1 {
                            OrbisHaptics.commit()
                        } else {
                            OrbisHaptics.selectionChanged()
                        }
                    }
                }
                .onEnded { value in
                    let dy = value.translation.height
                    let predicted = value.predictedEndTranslation.height
                    let notch = dragNotch
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                        dragDeltaY = 0
                        dragNotch = 0
                    }
                    if notch == 1 || dy <= -56 || predicted <= -100 {
                        onExpandFull()
                    } else if notch == -1 || dy >= 52 || predicted >= 96 {
                        onDismiss()
                    }
                }
        )
    }
}

// MARK: - Full Stage Launcher Overlay

struct StageLauncherView: View {
    @ObservedObject var desktop: RemoteDesktopController
    var dockCustomState: StageDockCustomState = StageDockCustomState()
    var initialEditingDock: Bool = false
    let onSelectWindow: (StageLauncherWindow) -> Void
    var onSnapSecondaryWindow: ((StageLauncherWindow) -> Void)? = nil
    let onCloseWindow: (StageLauncherWindow) -> Void
    let onNewWindow: (StageLauncherWindowGroup) -> Void
    let onSelectApp: (StageLauncherApp) -> Void
    var onToggleDockApp: ((StageLauncherApp) -> Void)? = nil
    var onResetDock: (() -> Void)? = nil
    var onCollapseToQuickPeek: (() -> Void)? = nil
    let onDismiss: () -> Void

    @State private var query = ""
    @State private var editingDock = false
    @State private var pullDownY: CGFloat = 0
    @State private var pullDownNotch: Int = 0
    @FocusState private var searchFocused: Bool

    private let appColumns = Array(repeating: GridItem(.flexible(), spacing: 12), count: 4)

    var body: some View {
        let trimmedQuery = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let filteredWindows = filterStageLauncherWindows(desktop.stageLauncherWindows, query: trimmedQuery)
        let groupedWindows = groupStageLauncherWindows(filteredWindows)
        let filteredApps = filterStageLauncherApps(desktop.stageLauncherApps, query: trimmedQuery)
        let allDockApps = stageDockApps(from: desktop.stageLauncherApps, custom: dockCustomState)
        let showDockSection = (trimmedQuery.isEmpty || editingDock) && (!allDockApps.isEmpty || !desktop.stageLauncherApps.isEmpty)
        let activeWindowId = desktop.stageState?.activeWindowId
        let secondaryWindowId = desktop.stageState?.secondaryWindowId
        let canSnapSplit = desktop.supportsStageSnapSplit && activeWindowId != nil && desktop.controlEnabled

        VStack(spacing: 0) {
            // Pullable handle + Top bar (half pull-down -> QuickPeek, deep pull-down -> Close)
            VStack(spacing: 6) {
                Capsule()
                    .fill(Color.white.opacity(pullDownNotch != 0 ? 0.90 : 0.32))
                    .frame(width: pullDownNotch <= -2 ? 52 : (pullDownNotch == -1 ? 44 : 38), height: 4.5)
                    .padding(.top, 10)
                if pullDownNotch != 0 {
                    Text(pullDownNotch <= -2 ? L10n.tr("松手关闭") : L10n.tr("松手退回半屏 · 窗口与程序坞"))
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Color.white.opacity(0.92))
                        .padding(.horizontal, 11)
                        .padding(.vertical, 3)
                        .background(Color(hex: 0x1E2433), in: Capsule())
                        .overlay(Capsule().strokeBorder(Color.white.opacity(0.16), lineWidth: 0.7))
                }
                HStack(spacing: 12) {
                    Text(L10n.tr("应用与窗口"))
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Color.white)
                    Spacer()
                    if desktop.stageLauncherLoading {
                        ProgressView()
                            .tint(Color.white.opacity(0.75))
                            .scaleEffect(0.85)
                    }
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(Color.white.opacity(0.88))
                            .frame(width: 32, height: 32)
                            .background(Color.white.opacity(0.12), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L10n.tr("关闭"))
                }
                .padding(.horizontal, 18)
                .padding(.top, 4)
                .padding(.bottom, 10)
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 6)
                    .onChanged { value in
                        let down = max(0, value.translation.height)
                        pullDownY = down
                        let nextNotch: Int
                        if down >= 200 {
                            nextNotch = -2
                        } else if down >= 64 {
                            nextNotch = -1
                        } else {
                            nextNotch = 0
                        }
                        if nextNotch != pullDownNotch {
                            pullDownNotch = nextNotch
                            if nextNotch == -2 {
                                OrbisHaptics.commit()
                            } else {
                                OrbisHaptics.selectionChanged()
                            }
                        }
                    }
                    .onEnded { value in
                        let down = max(0, value.translation.height)
                        let predicted = max(0, value.predictedEndTranslation.height)
                        let notch = pullDownNotch
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                            pullDownY = 0
                            pullDownNotch = 0
                        }
                        if notch <= -2 || predicted >= 340 {
                            onDismiss()
                        } else if notch == -1 || down >= 64 || predicted >= 140 {
                            if let onCollapseToQuickPeek {
                                onCollapseToQuickPeek()
                            } else {
                                onDismiss()
                            }
                        }
                    }
            )

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 20) {
                    if !trimmedQuery.isEmpty && groupedWindows.isEmpty && filteredApps.isEmpty {
                        Text(L10n.tr("未找到匹配项"))
                            .font(.system(size: 14))
                            .foregroundStyle(Color.white.opacity(0.56))
                            .frame(maxWidth: .infinity, minHeight: 160)
                    } else {
                        // Windows grouped by app
                        if !groupedWindows.isEmpty || trimmedQuery.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                Text(L10n.tr("窗口"))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(Color.white.opacity(0.58))
                                    .padding(.horizontal, 18)

                                if groupedWindows.isEmpty {
                                    Text(L10n.tr("暂无打开窗口"))
                                        .font(.system(size: 13))
                                        .foregroundStyle(Color.white.opacity(0.45))
                                        .padding(.horizontal, 18)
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
                                                    .font(.system(size: 14, weight: .semibold))
                                                    .foregroundStyle(Color.white.opacity(0.92))
                                                    .lineLimit(1)
                                                Text("\(group.windows.count)")
                                                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                                                    .foregroundStyle(Color.white.opacity(0.55))
                                                Spacer()
                                                Button {
                                                    onNewWindow(group)
                                                } label: {
                                                    Image(systemName: "plus")
                                                        .font(.system(size: 12, weight: .semibold))
                                                        .foregroundStyle(Color.white.opacity(0.84))
                                                        .frame(width: 28, height: 28)
                                                        .background(Color.white.opacity(0.10), in: Circle())
                                                }
                                                .buttonStyle(.plain)
                                                .accessibilityLabel(L10n.tr("新建窗口"))
                                            }
                                            .padding(.horizontal, 18)

                                            ScrollView(.horizontal, showsIndicators: false) {
                                                LazyHStack(spacing: 12) {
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
                                                            onClose: { onCloseWindow(window) }
                                                        )
                                                    }
                                                }
                                                .padding(.horizontal, 18)
                                            }
                                            .frame(height: 140)
                                        }
                                    }
                                }
                            }
                        }

                        // Dock / Running strip
                        if showDockSection {
                            let hasDockOrder = allDockApps.contains { $0.dockIndex != nil } || dockCustomState.isCustomized
                            VStack(alignment: .leading, spacing: 10) {
                                HStack(spacing: 8) {
                                    Text(hasDockOrder ? L10n.tr("程序坞") : L10n.tr("运行中"))
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(Color.white.opacity(0.58))
                                    Spacer()
                                    if onToggleDockApp != nil {
                                        if editingDock && dockCustomState.isCustomized, let onResetDock {
                                            Button {
                                                OrbisHaptics.selectionChanged()
                                                onResetDock()
                                            } label: {
                                                Text(L10n.tr("恢复默认"))
                                                    .font(.system(size: 11.5, weight: .medium))
                                                    .foregroundStyle(Color.white.opacity(0.72))
                                                    .padding(.horizontal, 10)
                                                    .padding(.vertical, 4)
                                                    .background(Color.white.opacity(0.08), in: Capsule())
                                            }
                                            .buttonStyle(.plain)
                                        }
                                        Button {
                                            OrbisHaptics.selectionChanged()
                                            withAnimation(.easeInOut(duration: 0.18)) {
                                                editingDock.toggle()
                                            }
                                        } label: {
                                            Text(editingDock ? L10n.tr("完成") : L10n.tr("编辑"))
                                                .font(.system(size: 11.5, weight: .semibold))
                                                .foregroundStyle(editingDock ? Color.white : Color.white.opacity(0.86))
                                                .padding(.horizontal, 11)
                                                .padding(.vertical, 4)
                                                .background(
                                                    editingDock ? Color(hex: 0x3B82F6) : Color.white.opacity(0.11),
                                                    in: Capsule()
                                                )
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 18)

                                if allDockApps.isEmpty && editingDock {
                                    Text(L10n.tr("点击下方应用添加到程序坞"))
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(Color.white.opacity(0.48))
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
                                                                    .foregroundStyle(Color.white)
                                                                    .frame(width: 18, height: 18)
                                                                    .background(Color(hex: 0xEF4444), in: Circle())
                                                                    .overlay(Circle().strokeBorder(Color(hex: 0x090A0E), lineWidth: 1.2))
                                                                    .offset(x: 4, y: -4)
                                                            }
                                                        }
                                                        Text(app.appName)
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundStyle(Color.white.opacity(0.84))
                                                            .lineLimit(1)
                                                            .frame(width: 60)
                                                        Circle()
                                                            .fill(app.isRunning ? Color.white.opacity(0.88) : Color.clear)
                                                            .frame(width: 4, height: 4)
                                                    }
                                                }
                                                .buttonStyle(.plain)
                                                .contextMenu {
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
                                                    withAnimation(.easeInOut(duration: 0.18)) {
                                                        editingDock = true
                                                    }
                                                } label: {
                                                    VStack(spacing: 5) {
                                                        RoundedRectangle(cornerRadius: 13, style: .continuous)
                                                            .fill(Color.white.opacity(0.08))
                                                            .frame(width: 50, height: 50)
                                                            .overlay(
                                                                RoundedRectangle(cornerRadius: 13, style: .continuous)
                                                                    .strokeBorder(Color.white.opacity(0.22), lineWidth: 0.9)
                                                            )
                                                            .overlay(
                                                                Image(systemName: "plus")
                                                                    .font(.system(size: 20, weight: .semibold))
                                                                    .foregroundStyle(Color.white.opacity(0.86))
                                                            )
                                                        Text(L10n.tr("添加到程序坞"))
                                                            .font(.system(size: 10.5, weight: .medium))
                                                            .foregroundStyle(Color.white.opacity(0.62))
                                                            .lineLimit(1)
                                                            .frame(width: 60)
                                                        Color.clear.frame(width: 4, height: 4)
                                                    }
                                                }
                                                .buttonStyle(.plain)
                                            }
                                        }
                                        .padding(.horizontal, 18)
                                        .padding(.top, 4)
                                    }
                                }
                            }
                        }

                        // All Apps 4-column grid
                        if !filteredApps.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                HStack {
                                    Text(L10n.tr("全部应用"))
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(Color.white.opacity(0.58))
                                    Spacer()
                                    if editingDock {
                                        Text(L10n.tr("点击下方应用添加到程序坞"))
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(Color.white.opacity(0.48))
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
                                                            .foregroundStyle(Color.white)
                                                            .frame(width: 20, height: 20)
                                                            .background(
                                                                inDock ? Color(hex: 0x3B82F6) : Color(hex: 0x1A1D26).opacity(0.92),
                                                                in: Circle()
                                                            )
                                                            .overlay(
                                                                Circle().strokeBorder(
                                                                    inDock ? Color(hex: 0x090A0E) : Color.white.opacity(0.45),
                                                                    lineWidth: 1.1
                                                                )
                                                            )
                                                            .offset(x: 4, y: -4)
                                                    }
                                                }
                                                Text(app.appName)
                                                    .font(.system(size: 11.5, weight: .medium))
                                                    .foregroundStyle(Color.white.opacity(0.88))
                                                    .lineLimit(1)
                                                    .frame(maxWidth: .infinity)
                                                Circle()
                                                    .fill(app.isRunning ? Color.white.opacity(0.86) : Color.clear)
                                                    .frame(width: 4, height: 4)
                                            }
                                        }
                                        .buttonStyle(.plain)
                                        .contextMenu {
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
                                .padding(.horizontal, 16)
                            }
                        }
                    }
                }
                .padding(.top, 6)
                .padding(.bottom, 18)
            }
            .scrollDismissesKeyboard(.interactively)

            // Bottom thumb-zone search bar
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(Color.white.opacity(0.58))
                TextField(
                    "",
                    text: $query,
                    prompt: Text(L10n.tr("搜索应用和窗口")).foregroundStyle(Color.white.opacity(0.45))
                )
                .font(.system(size: 15))
                .foregroundStyle(Color.white)
                .tint(Color.white)
                .autocorrectionDisabled(true)
                .textInputAutocapitalization(.never)
                .focused($searchFocused)
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 16))
                            .foregroundStyle(Color.white.opacity(0.55))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(Color.white.opacity(0.11), in: Capsule())
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.16), lineWidth: 0.75))
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 12)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(hex: 0x090A0E).opacity(0.96).ignoresSafeArea())
        .clipShape(
            UnevenRoundedRectangle(
                topLeadingRadius: pullDownY > 2 ? 24 : 0,
                bottomLeadingRadius: 0,
                bottomTrailingRadius: 0,
                topTrailingRadius: pullDownY > 2 ? 24 : 0,
                style: .continuous
            )
        )
        .offset(y: pullDownY)
        .onAppear {
            if initialEditingDock {
                editingDock = true
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("stage-launcher-view")
    }
}
#endif
