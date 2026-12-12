import SwiftUI
#if canImport(UIKit)
import UIKit
#endif
#if canImport(ImageIO)
import ImageIO
#endif

func orbisBotAccent(_ palette: OrbisPalette) -> Color {
    palette.accent
}


struct OrbisBotGlyph: View {
    var filled: Bool = false
    var size: CGFloat = 22

    var body: some View {
        Canvas { ctx, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 24.0
            let ox = (canvasSize.width - 24.0 * s) / 2.0
            let oy = (canvasSize.height - 24.0 * s) / 2.0
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat) -> Path {
                Path(roundedRect: CGRect(x: ox + x * s, y: oy + y * s, width: w * s, height: h * s), cornerRadius: r * s)
            }
            ctx.fill(rect(11.25, 4.25, 1.5, 3.0, 0.75), with: .foreground)
            ctx.fill(Path(ellipseIn: CGRect(x: ox + 10.65 * s, y: oy + 2.0 * s, width: 2.7 * s, height: 2.7 * s)), with: .foreground)
            ctx.fill(rect(2.4, 11.5, 1.8, 3.5, 0.8), with: .foreground)
            ctx.fill(rect(19.8, 11.5, 1.8, 3.5, 0.8), with: .foreground)
            let head = rect(4.0, 7.0, 16.0, 12.5, 3.75)
            let leftEye = rect(8.3, 11.6, 1.7, 3.1, 0.85)
            let rightEye = rect(14.0, 11.6, 1.7, 3.1, 0.85)
            if filled {
                var mask = head
                mask.addPath(leftEye)
                mask.addPath(rightEye)
                ctx.fill(mask, with: .foreground, style: FillStyle(eoFill: true))
            } else {
                var frame = head
                frame.addPath(rect(5.5, 8.5, 13.0, 9.5, 2.35))
                ctx.fill(frame, with: .foreground, style: FillStyle(eoFill: true))
                ctx.fill(leftEye, with: .foreground)
                ctx.fill(rightEye, with: .foreground)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}


#if canImport(UIKit) && canImport(ImageIO)
private final class OrbisDecodedGifFrames: NSObject {
    let frames: [UIImage]
    let cumulativeTimes: [Double]
    let totalDuration: Double

    init(frames: [UIImage], durations: [Double]) {
        self.frames = frames
        var acc = 0.0
        var times: [Double] = []
        times.reserveCapacity(durations.count)
        for d in durations {
            acc += d
            times.append(acc)
        }
        self.cumulativeTimes = times
        self.totalDuration = max(acc, 0.1)
    }

    func frame(at time: TimeInterval) -> UIImage? {
        guard !frames.isEmpty else { return nil }
        let t = time.truncatingRemainder(dividingBy: totalDuration)
        for (idx, end) in cumulativeTimes.enumerated() where t < end {
            return frames[idx]
        }
        return frames.last
    }
}

private enum OrbisGifFrameCache {
    static let cache: NSCache<NSString, OrbisDecodedGifFrames> = {
        let c = NSCache<NSString, OrbisDecodedGifFrames>()
        c.countLimit = 12
        return c
    }()

    static func load(assetName: String) -> OrbisDecodedGifFrames? {
        let key = assetName as NSString
        if let hit = cache.object(forKey: key) { return hit }
        guard let data = NSDataAsset(name: assetName)?.data,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return nil
        }
        let count = CGImageSourceGetCount(source)
        guard count > 0 else { return nil }
        var images: [UIImage] = []
        var durations: [Double] = []
        images.reserveCapacity(count)
        durations.reserveCapacity(count)
        for i in 0..<count {
            guard let cg = CGImageSourceCreateImageAtIndex(source, i, nil) else { continue }
            images.append(UIImage(cgImage: cg))
            var delay = 0.1
            if let props = CGImageSourceCopyPropertiesAtIndex(source, i, nil) as? [CFString: Any],
               let gifProps = props[kCGImagePropertyGIFDictionary] as? [CFString: Any] {
                if let unclamped = gifProps[kCGImagePropertyGIFUnclampedDelayTime] as? Double, unclamped > 0.01 {
                    delay = unclamped
                } else if let clamped = gifProps[kCGImagePropertyGIFDelayTime] as? Double, clamped > 0.01 {
                    delay = clamped
                }
            }
            durations.append(delay)
        }
        guard !images.isEmpty else { return nil }
        let decoded = OrbisDecodedGifFrames(frames: images, durations: durations)
        cache.setObject(decoded, forKey: key)
        return decoded
    }
}

private struct OrbisAnimatedBotAvatarImage: View {
    let animatedAssetName: String
    let fallbackAssetName: String
    @State private var decoded: OrbisDecodedGifFrames?

    var body: some View {
        Group {
            if let decoded {
                TimelineView(.animation(minimumInterval: 1.0 / 15.0)) { timeline in
                    if let uiImage = decoded.frame(at: timeline.date.timeIntervalSinceReferenceDate) {
                        Image(uiImage: uiImage)
                            .resizable()
                            .interpolation(.high)
                            .aspectRatio(contentMode: .fit)
                    } else {
                        Image(fallbackAssetName)
                            .resizable()
                            .interpolation(.high)
                            .aspectRatio(contentMode: .fit)
                    }
                }
            } else {
                Image(fallbackAssetName)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
            }
        }
        .task(id: animatedAssetName) {
            if let cached = OrbisGifFrameCache.cache.object(forKey: animatedAssetName as NSString) {
                decoded = cached
                return
            }
            let name = animatedAssetName
            let loaded = await Task.detached(priority: .utility) {
                OrbisGifFrameCache.load(assetName: name)
            }.value
            if !Task.isCancelled {
                decoded = loaded
            }
        }
    }
}
#endif

struct OrbisBotCharacterAvatar: View {
    let avatarId: String?
    var status: String = "idle"
    var size: CGFloat = 40
    var showStatusDot: Bool = false
    var ringColor: Color = .clear
    var selected: Bool = false
    var animated: Bool = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let dotColor: Color = status == "needs_you"
            ? palette.warning
            : status == "running"
                ? palette.success
                : status == "failed"
                    ? palette.error
                    : palette.faint
        let shouldAnimate = animated && !reduceMotion && status != "offline"
        ZStack(alignment: .bottomTrailing) {
            Group {
                #if canImport(UIKit) && canImport(ImageIO)
                if shouldAnimate {
                    OrbisAnimatedBotAvatarImage(
                        animatedAssetName: botAvatarAnimatedAssetName(avatarId),
                        fallbackAssetName: botAvatarAssetName(avatarId)
                    )
                } else {
                    Image(botAvatarAssetName(avatarId))
                        .resizable()
                        .interpolation(.high)
                        .aspectRatio(contentMode: .fit)
                }
                #else
                Image(botAvatarAssetName(avatarId))
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                #endif
            }
            .frame(width: size, height: size)
            .opacity(status == "offline" ? 0.52 : 1.0)
            .overlay {
                if selected {
                    RoundedRectangle(cornerRadius: size * 0.25, style: .continuous)
                        .stroke(palette.accent, lineWidth: 2.5)
                        .padding(-3)
                }
            }
            if showStatusDot && status != "idle" {
                let dotSize = max(9, size * 0.27)
                Circle()
                    .fill(dotColor)
                    .frame(width: dotSize, height: dotSize)
                    .overlay(Circle().stroke(ringColor == .clear ? palette.base : ringColor, lineWidth: 2))
                    .offset(x: 2, y: 2)
            }
        }
        .frame(width: size, height: size)
    }
}

/// M28 StatusDot: hollow circle on idle/offline, orbiting arc when active/running.
struct OrbisBotStatusDot: View {
    let status: String
    let palette: OrbisPalette
    @Environment(\.orbisReduceMotion) private var reduceMotion

    var body: some View {
        let color = status == "needs_you"
            ? palette.warning
            : (status == "running" || status == "completed")
                ? palette.success
                : status == "failed"
                    ? palette.error
                    : palette.faint
        ZStack {
            if status == "idle" || status == "offline" {
                Circle().stroke(color, lineWidth: 1.5).frame(width: 8, height: 8)
            } else if status == "running" && !reduceMotion {
                Circle().fill(color).frame(width: 6, height: 6)
                TimelineView(.animation) { timeline in
                    let angle = (timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.2) / 1.2) * 360
                    Circle()
                        .trim(from: 0, to: 0.35)
                        .stroke(color.opacity(0.65), style: StrokeStyle(lineWidth: 1.4, lineCap: .round))
                        .frame(width: 12, height: 12)
                        .rotationEffect(.degrees(angle))
                }
            } else {
                Circle().fill(color).frame(width: 8, height: 8)
            }
        }
        .frame(width: 16, height: 16)
    }
}

func orbisBotStatusSummary(_ snap: HostBotSnapshotUi?) -> String {
    guard let snap else { return L10n.tr("空闲") }
    if !snap.enabled { return L10n.tr("未启用") }
    if snap.needsYouCount > 0 { return L10n.tr("{0} 项待确认", "\(snap.needsYouCount)") }
    if snap.runningCount > 0 { return L10n.tr("进行中 {0} 项", "\(snap.runningCount)") }
    if snap.status == "running" { return L10n.tr("正在思考") }
    if !snap.modelReady { return L10n.tr("等待配置模型") }
    if let extCount = snap.deskDigest?.externalSessions.count, extCount > 0 {
        return L10n.tr("电脑运行会话 {0} 个", "\(extCount)")
    }
    return L10n.tr("空闲")
}

struct OrbisBotTopBar: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    @State private var switcherSheetOpen = false
    @State private var createSheetOpen = false
    @State private var modelConfigOpen = false
    let runtime: RuntimeSummary?
    let onOpenSettings: () -> Void
    var onOpenDrawer: (() -> Void)? = nil
    var showDrawerButton: Bool = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.sharedWorkspacePresentation) private var sharedWorkspaceState

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let effectiveStatus: String = {
            if snap?.enabled == false { return "offline" }
            if (snap?.needsYouCount ?? 0) > 0 || snap?.status == "needs_you" { return "needs_you" }
            if (snap?.runningCount ?? 0) > 0 || snap?.status == "running" || runtime?.status == "running" { return "running" }
            return runtime?.status ?? snap?.status ?? "idle"
        }()
        let canSwitchBots = snap != nil && !(snap?.bots.isEmpty ?? true)
        let useInlineSwitcher = onOpenDrawer == nil && canSwitchBots
        let otherBotNeedsAttention = snap?.bots.contains(where: { $0.id != snap?.botId && $0.needsYouCount > 0 }) == true
        let normalRunningCount = store.runtimes.filter { !isBotOwnedRuntime($0, snapshot: snap) && $0.status == "running" }.count
        let drawerWarningBadge = otherBotNeedsAttention || updates.availableUpdate != nil
        let drawerActiveBadge = !drawerWarningBadge && normalRunningCount > 0
        let modelPresentation = runtime != nil ? store.chatScreens.header.modelPresentation : nil
        let subtitleModel: String? = {
            let m = modelPresentation?.model ?? (snap?.modelReady != false ? snap?.modelLabel : nil)
            let parts = [m, modelPresentation?.thinking].compactMap { $0 }.filter { !$0.isEmpty }
            return parts.isEmpty ? nil : parts.joined(separator: " · ")
        }()

        VStack(spacing: 0) {
            OrbisHeader {
                if showDrawerButton, let onOpenDrawer {
                    OrbisIconButton(symbol: "line.3.horizontal", label: L10n.tr("打开菜单"), action: onOpenDrawer)
                        .overlay(alignment: .topTrailing) {
                            if drawerWarningBadge || drawerActiveBadge {
                                Circle()
                                    .fill(drawerWarningBadge ? palette.warning : palette.accent)
                                    .frame(width: 8, height: 8)
                                    .overlay(Circle().stroke(palette.base, lineWidth: 1.5))
                                    .offset(x: -4, y: 4)
                                    .allowsHitTesting(false)
                            }
                        }
                        .accessibilityIdentifier("orbis-bot-drawer-btn")
                } else {
                    EmptyView()
                }
            } title: {
                HStack(spacing: 8) {
                    if useInlineSwitcher {
                        Button {
                            switcherSheetOpen = true
                        } label: {
                            ZStack {
                                OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: effectiveStatus, size: 34, showStatusDot: false, ringColor: palette.lift)
                                    .frame(width: 42, height: 42)
                                    .neuSurface(inset: false, radius: 14, intensity: 0.45)
                            }
                            .frame(width: 46, height: 46)
                            .overlay(alignment: .topTrailing) {
                                if otherBotNeedsAttention {
                                    Circle()
                                        .fill(palette.warning)
                                        .frame(width: 9, height: 9)
                                        .overlay(Circle().stroke(palette.base, lineWidth: 1.5))
                                        .allowsHitTesting(false)
                                }
                            }
                            .frame(minWidth: 46, minHeight: 48)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connection != .secured)
                        .accessibilityLabel(L10n.tr("切换 Bot"))
                        .accessibilityIdentifier("orbis-bot-switcher-btn")
                    } else {
                        OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: effectiveStatus, size: 36, showStatusDot: true, ringColor: palette.base)
                    }

                    Button {
                        if runtime != nil {
                            modelConfigOpen = true
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(snap?.name ?? "Orbis Bot")
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            Text({
                                let statusText = orbisBotStatusSummary(snap)
                                let base: String
                                if let scope = formatBotProjectScope(snap?.projectDirs ?? []), !scope.isEmpty {
                                    base = "\(scope) · \(statusText)"
                                } else {
                                    base = statusText
                                }
                                if let label = subtitleModel, !label.isEmpty {
                                    return "\(base)  \(label)"
                                }
                                return base
                            }())
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle(((snap?.needsYouCount ?? 0) > 0 || snap?.status == "needs_you" || snap?.modelReady == false) ? palette.warning : palette.secondary)
                                .lineLimit(1)
                        }
                        .frame(minHeight: 48, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(runtime == nil)
                    .accessibilityHint(L10n.tr("模型与深度"))
                    .accessibilityIdentifier("orbis-bot-topbar-title")
                }
            } trailing: {
                if store.activeConnection.supportsSharedWorkspace, let wsState = sharedWorkspaceState {
                    SharedWorkspaceHeaderButton(state: wsState, accent: palette.accent) {
                        wsState.toggle()
                    }
                    .disabled(store.connection != .secured)
                    .accessibilityIdentifier("orbis-bot-workspace-btn")
                }
                OrbisIconButton(symbol: "slider.horizontal.3", label: L10n.tr("Bot 设置"), action: onOpenSettings)
                    .disabled(store.connection != .secured)
                    .accessibilityIdentifier("orbis-bot-settings")
            }

            Rectangle()
                .fill(palette.outline)
                .frame(height: 1)
        }
        .background(palette.base.ignoresSafeArea(edges: .top))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-topbar")
        .orbisBottomSheet(isPresented: $modelConfigOpen) {
            if let rt = runtime {
                SessionModelConfigurationView(target: store.chatScreens.navigation.target, fallbackRuntime: rt)
                    .orbisSheet([.medium, .large])
            }
        }
        .orbisBottomSheet(isPresented: $switcherSheetOpen) {
            OrbisBotSwitcherSheet(
                store: store,
                onSelect: { id in
                    switcherSheetOpen = false
                    if id != snap?.botId {
                        store.selectHostBot(id)
                    }
                },
                onCreate: {
                    switcherSheetOpen = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                        createSheetOpen = true
                    }
                }
            )
            .orbisSheet([.medium, .large])
        }
        .sheet(isPresented: $createSheetOpen) {
            OrbisBotCreateSheet(store: store)
        }
    }
}

private struct OrbisBotSwitcherSheet: View {
    @ObservedObject var store: OrbisStore
    let onSelect: (String) -> Void
    let onCreate: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let bots = snap?.bots ?? []
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(L10n.tr("切换 Bot"))
                    .font(.orbisTitle())
                    .foregroundStyle(palette.text)
                Spacer()
                Button(action: onCreate) {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.caption.weight(.semibold))
                        Text(L10n.tr("新建"))
                            .font(.orbisLabel(.semibold))
                    }
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 38)
                    .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.4)
                }
                .buttonStyle(.plain)
                .disabled(store.connection != .secured || store.botBusy)
                .accessibilityIdentifier("orbis-bot-create-trigger")
            }

            ScrollView {
                VStack(spacing: 10) {
                    ForEach(bots) { item in
                        let selected = item.id == snap?.botId
                        let itemSt = !item.enabled ? "offline" : (item.needsYouCount > 0 ? "needs_you" : (item.runningCount > 0 || item.status == "running" ? "running" : "idle"))
                        let itemSummary: String = {
                            if !item.enabled { return L10n.tr("已停用") }
                            if item.needsYouCount > 0 { return L10n.tr("{0} 项待确认", item.needsYouCount) }
                            if item.runningCount > 0 { return L10n.tr("{0} 项进行中", item.runningCount) }
                            if let scopeText = formatBotProjectScope(item.projectDirs) { return scopeText }
                            if let sp = item.specialty, !sp.isEmpty { return sp }
                            if item.status == "running" { return L10n.tr("处理中") }
                            return L10n.tr("空闲")
                        }()
                        Button {
                            onSelect(item.id)
                        } label: {
                            HStack(spacing: 12) {
                                OrbisBotCharacterAvatar(avatarId: item.avatarId, status: itemSt, size: 40, showStatusDot: true, ringColor: palette.base)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.name)
                                        .font(.orbisBody(selected ? .semibold : .medium))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                    Text(itemSummary)
                                        .font(.orbisCaption())
                                        .foregroundStyle(item.needsYouCount > 0 ? palette.warning : palette.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                if item.needsYouCount > 0 {
                                    Text("\(item.needsYouCount)")
                                        .font(.caption2.weight(.bold))
                                        .foregroundStyle(.white)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(palette.warning, in: Capsule())
                                }
                                if selected {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(palette.accent)
                                }
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
                            .neuSurface(inset: selected, radius: 16, intensity: selected ? 0.45 : 0.35)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("orbis-bot-chip-\(item.id)")
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-switcher-sheet")
    }
}


struct OrbisBotProjectDirsSection: View {
    @ObservedObject var store: OrbisStore
    @Binding var selectedDirs: [String]
    var isDefaultBot: Bool = false
    var showSuggestions: Bool = false
    var onFirstDirPicked: ((String) -> Void)? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var browserOpen = false

    private var candidateDirs: [String] {
        var out: [String] = []
        var seen = Set<String>()
        let sources = (store.botSnapshot?.knownDirectories ?? []) +
            (store.botSnapshot?.deskDigest?.recentWorkspaces.map(\.repoPath) ?? [])
        for raw in sources {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !seen.contains(trimmed) else { continue }
            seen.insert(trimmed)
            out.append(trimmed)
        }
        return out
    }

    private var unselectedCandidates: [String] {
        Array(candidateDirs.filter { !selectedDirs.contains($0) }.prefix(8))
    }

    private func toggleDir(_ dir: String) {
        let trimmed = dir.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = selectedDirs.firstIndex(of: trimmed) {
            selectedDirs.remove(at: idx)
        } else if selectedDirs.count < 16 {
            let wasEmpty = selectedDirs.isEmpty
            selectedDirs.append(trimmed)
            if wasEmpty {
                onFirstDirPicked?(botPathBasename(trimmed))
            }
        }
    }

    private func applyDirs(_ dirs: [String]) {
        let wasEmpty = selectedDirs.isEmpty
        var next: [String] = []
        for raw in dirs {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, !next.contains(trimmed) else { continue }
            next.append(trimmed)
            if next.count >= 16 { break }
        }
        selectedDirs = next
        if wasEmpty, let first = next.first {
            onFirstDirPicked?(botPathBasename(first))
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let suggestions = showSuggestions ? unselectedCandidates : []
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(selectedDirs.isEmpty ? L10n.tr("负责目录") : L10n.tr("负责目录 · {0}", "\(selectedDirs.count)"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                Button {
                    browserOpen = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n.tr("添加目录"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.connection != .secured)
                .accessibilityIdentifier("orbis-bot-browse-computer-dir")
            }

            if selectedDirs.isEmpty {
                Text(isDefaultBot ? L10n.tr("全部工作区") : L10n.tr("尚未选择目录，点击右上角可一次多选"))
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
            } else {
                VStack(spacing: 6) {
                    ForEach(Array(selectedDirs.enumerated()), id: \.element) { idx, dir in
                        HStack(spacing: 10) {
                            Image(systemName: "folder.fill")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(palette.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(botPathBasename(dir))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(palette.text)
                                    .lineLimit(1)
                                Text(dir)
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            Spacer(minLength: 4)
                            Button {
                                selectedDirs.removeAll { $0 == dir }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(palette.secondary)
                                    .frame(width: 48, height: 48)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L10n.tr("移除目录 {0}", botPathBasename(dir)))
                            .accessibilityIdentifier("orbis-bot-remove-dir-\(idx)")
                        }
                        .padding(.leading, 12)
                        .padding(.trailing, 2)
                        .frame(minHeight: 48)
                        .neuSurface(inset: false, radius: 12, intensity: 0.34)
                        .accessibilityElement(children: .contain)
                        .accessibilityIdentifier("orbis-bot-selected-dir-\(idx)")
                    }
                }
            }

            if !suggestions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(suggestions, id: \.self) { dir in
                            let base = botPathBasename(dir)
                            Button {
                                toggleDir(dir)
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "plus")
                                        .font(.system(size: 12, weight: .semibold))
                                    Text(base)
                                        .font(.orbisCaption(.medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(palette.secondary)
                                .padding(.horizontal, 12)
                                .frame(minHeight: 48)
                                .neuSurface(inset: false, radius: 14, intensity: 0.32)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("orbis-bot-known-dir-\(base)")
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .sheet(isPresented: $browserOpen, onDismiss: {
            store.activeConnection.dismissDownloadBrowser()
        }) {
            DownloadBrowserView(
                owner: store.activeConnection,
                initialPath: selectedDirs.last ?? candidateDirs.first,
                onDismiss: {
                    store.activeConnection.dismissDownloadBrowser()
                    browserOpen = false
                },
                initialSelectedPaths: selectedDirs,
                onSelectPaths: { nextDirs in
                    applyDirs(nextDirs)
                },
                directoriesOnly: true
            )
        }
    }
}

struct OrbisBotCreateSheet: View {
    @ObservedObject var store: OrbisStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var name = ""
    @State private var selectedAvatarId = "rocket"
    @State private var selectedProjectDirs: [String] = []

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                OrbisBotCharacterAvatar(avatarId: selectedAvatarId, size: 54, animated: true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(trimmedName.isEmpty ? L10n.tr("新建项目 Bot") : trimmedName)
                        .font(.orbisTitle())
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                    Text(L10n.tr("绑定项目关联文件夹，独立把控上下文与记忆"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                }
                Spacer()
                Button(L10n.tr("关闭")) { dismiss() }
                    .font(.orbisLabel(.medium))
                    .foregroundStyle(palette.secondary)
                    .frame(minHeight: 48)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    OrbisBotProjectDirsSection(
                        store: store,
                        selectedDirs: $selectedProjectDirs,
                        isDefaultBot: false,
                        showSuggestions: true,
                        onFirstDirPicked: { folderName in
                            if name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                name = folderName
                            }
                        }
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.tr("项目名称"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)
                        TextField(L10n.tr("留空则按首个项目目录自动命名"), text: $name)
                            .font(.orbisBody())
                            .foregroundStyle(palette.text)
                            .padding(12)
                            .frame(minHeight: 48)
                            .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                            .accessibilityIdentifier("orbis-bot-create-name")
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.tr("头像"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 10), count: 4), spacing: 10) {
                            ForEach(orbisBotAvatarCatalog, id: \.id) { item in
                                let chosen = selectedAvatarId == item.id
                                Button {
                                    selectedAvatarId = item.id
                                } label: {
                                    VStack(spacing: 4) {
                                        OrbisBotCharacterAvatar(avatarId: item.id, size: 48, selected: chosen, animated: chosen)
                                        Text(L10n.tr(item.label))
                                            .font(.orbisCaption(chosen ? .semibold : .regular))
                                            .foregroundStyle(chosen ? palette.accent : palette.secondary)
                                    }
                                    .frame(maxWidth: .infinity, minHeight: 56)
                                    .padding(.vertical, 6)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }

            Button {
                store.createHostBot(
                    name: trimmedName.isEmpty ? nil : trimmedName,
                    avatarId: selectedAvatarId,
                    projectDirs: selectedProjectDirs
                )
                dismiss()
            } label: {
                Text(L10n.tr("创建项目 Bot"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(selectedProjectDirs.isEmpty ? palette.secondary : palette.accent)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
            }
            .buttonStyle(.plain)
            .disabled(store.botBusy || selectedProjectDirs.isEmpty)
            .accessibilityIdentifier("orbis-bot-create-confirm")
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-create-sheet")
    }
}


struct OrbisBotFormationIcon: View {
    let preset: BotFormationPreset
    let tint: Color
    var size: CGFloat = 15

    var body: some View {
        Canvas { ctx, canvasSize in
            let w = canvasSize.width
            let h = canvasSize.height
            let stroke = StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round)
            switch preset {
            case .auto:
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.16, y: h * 0.36, width: w * 0.28, height: h * 0.28)), with: .color(tint))
                var ray = Path()
                ray.move(to: CGPoint(x: w * 0.50, y: h * 0.50))
                ray.addLine(to: CGPoint(x: w * 0.84, y: h * 0.50))
                ctx.stroke(ray, with: .color(tint), style: stroke)
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.72, y: h * 0.40, width: w * 0.20, height: h * 0.20)), with: .color(tint))
            case .review:
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.08, y: h * 0.26, width: w * 0.26, height: h * 0.26)), with: .color(tint))
                ctx.stroke(Path(ellipseIn: CGRect(x: w * 0.66, y: h * 0.26, width: w * 0.26, height: h * 0.26)), with: .color(tint), style: stroke)
                var fwd = Path()
                fwd.move(to: CGPoint(x: w * 0.36, y: h * 0.39))
                fwd.addLine(to: CGPoint(x: w * 0.64, y: h * 0.39))
                ctx.stroke(fwd, with: .color(tint), style: stroke)
                var loop = Path()
                loop.move(to: CGPoint(x: w * 0.78, y: h * 0.56))
                loop.addQuadCurve(to: CGPoint(x: w * 0.22, y: h * 0.56), control: CGPoint(x: w * 0.50, y: h * 0.90))
                ctx.stroke(loop, with: .color(tint), style: StrokeStyle(lineWidth: 1.4, lineCap: .round, dash: [2.5, 2]))
            case .compare:
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.08, y: h * 0.38, width: w * 0.22, height: h * 0.24)), with: .color(tint))
                var fork = Path()
                fork.move(to: CGPoint(x: w * 0.30, y: h * 0.50))
                fork.addLine(to: CGPoint(x: w * 0.68, y: h * 0.24))
                fork.move(to: CGPoint(x: w * 0.30, y: h * 0.50))
                fork.addLine(to: CGPoint(x: w * 0.68, y: h * 0.76))
                ctx.stroke(fork, with: .color(tint), style: stroke)
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.68, y: h * 0.12, width: w * 0.24, height: h * 0.24)), with: .color(tint))
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.68, y: h * 0.64, width: w * 0.24, height: h * 0.24)), with: .color(tint))
            case .decompose:
                ctx.fill(Path(ellipseIn: CGRect(x: w * 0.38, y: h * 0.08, width: w * 0.24, height: h * 0.24)), with: .color(tint))
                var fan = Path()
                fan.move(to: CGPoint(x: w * 0.50, y: h * 0.34))
                fan.addLine(to: CGPoint(x: w * 0.20, y: h * 0.68))
                fan.move(to: CGPoint(x: w * 0.50, y: h * 0.34))
                fan.addLine(to: CGPoint(x: w * 0.50, y: h * 0.68))
                fan.move(to: CGPoint(x: w * 0.50, y: h * 0.34))
                fan.addLine(to: CGPoint(x: w * 0.80, y: h * 0.68))
                ctx.stroke(fan, with: .color(tint), style: stroke)
                for cx in [0.10, 0.40, 0.70] {
                    ctx.fill(Path(ellipseIn: CGRect(x: w * cx, y: h * 0.68, width: w * 0.20, height: h * 0.22)), with: .color(tint))
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

struct OrbisBotFormationSelector: View {
    @Binding var selected: BotFormationPreset
    var enabled: Bool = true
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let active = selected != .auto
        let tint: Color = !enabled ? palette.faint : (active ? palette.accent : palette.secondary)
        HStack(spacing: 4) {
            Menu {
                OrbisBotFormationMenuSection(selected: $selected)
            } label: {
                HStack(spacing: 5) {
                    OrbisBotFormationIcon(preset: selected, tint: tint, size: 14)
                    Text(L10n.tr(selected.label))
                        .font(.orbisCaption(active ? .semibold : .medium))
                        .foregroundStyle(tint)
                        .lineLimit(1)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(tint)
                }
                .padding(.horizontal, active ? 8 : 4)
                .padding(.vertical, 5)
                .background(active ? palette.accentSoft : Color.clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay {
                    if active {
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .strokeBorder(palette.accent.opacity(0.55), lineWidth: 1)
                    }
                }
                .frame(minHeight: 48, alignment: .leading)
                .contentShape(Rectangle())
            }
            .disabled(!enabled)
            .accessibilityLabel(L10n.tr("选择协作阵型"))
            .accessibilityIdentifier("orbis-bot-formation-selector")

            if active && enabled {
                Button {
                    OrbisHaptics.selectionChanged()
                    selected = .auto
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 36, height: 48)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("取消协作阵型"))
                .accessibilityIdentifier("orbis-bot-formation-clear")
            }
        }
    }
}

struct OrbisBotCoordinatorFormationSelector: View {
    @Bindable var coordinator: OrbisBotFormationCoordinator
    var enabled: Bool = true

    var body: some View {
        OrbisBotFormationSelector(selected: $coordinator.selected, enabled: enabled)
    }
}

struct OrbisBotFormationMenuSection: View {
    @Binding var selected: BotFormationPreset

    var body: some View {
        Section(L10n.tr("协作阵型")) {
            ForEach(BotFormationPreset.allCases) { preset in
                Button {
                    OrbisHaptics.selectionChanged()
                    selected = preset
                } label: {
                    if selected == preset {
                        Label(L10n.tr(preset.label), systemImage: "checkmark")
                    } else {
                        Text(L10n.tr(preset.label))
                    }
                }
            }
        }
    }
}

struct OrbisBotEmptyFormationCards: View {
    let selected: BotFormationPreset
    let onSelect: (BotFormationPreset) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let presets: [BotFormationPreset] = [.review, .compare, .decompose]
        VStack(spacing: 8) {
            ForEach(presets) { preset in
                let active = selected == preset
                Button {
                    OrbisHaptics.selectionChanged()
                    onSelect(preset)
                } label: {
                    HStack(spacing: 12) {
                        OrbisBotFormationIcon(preset: preset, tint: palette.accent, size: 18)
                            .frame(width: 34, height: 34)
                            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.accentSoft))
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.tr(preset.label))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(active ? palette.accent : palette.text)
                                .lineLimit(1)
                            Text(L10n.tr(preset.subtitle))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: active ? "checkmark.circle.fill" : "chevron.right")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(active ? palette.accent : palette.secondary)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                    .neuSurface(inset: active, radius: 14, intensity: active ? 0.45 : 0.35)
                    .overlay {
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(active ? palette.accent : palette.outline, lineWidth: active ? 1.5 : 1)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("orbis-bot-empty-formation-\(preset.rawValue)")
            }
        }
    }
}

struct OrbisBotCoordinatorEmptyCards: View {
    let coordinator: OrbisBotFormationCoordinator
    let onPicked: () -> Void

    var body: some View {
        OrbisBotEmptyFormationCards(selected: coordinator.selected) { preset in
            coordinator.selected = preset
            onPicked()
        }
    }
}

private func hasPendingBotDecision(_ snap: HostBotSnapshotUi?) -> Bool {
    guard let snap else { return false }
    if snap.items.contains(where: { $0.status == "needs_you" }) { return true }
    if snap.collabGroups.contains(where: { $0.status == "draft" || $0.status == "needs_you" }) { return true }
    return false
}

/// Plan A Top Live Workbench: sole live container for dispatched worktrees, watched external sessions, and computer sessions.
struct OrbisBotLiveWorkbench: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    let onOpenExternalSession: (BotDeskSessionUi) -> Void
    var requestedCanvasGroupId: Binding<String?>? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var expanded = false
    @State private var activeCollabGroupId: String?
    @State private var keyboardOpen = false

    var body: some View {
        let snap = store.botSnapshot
        let items = snap?.items ?? []
        let collabGroups = snap?.collabGroups ?? []
        let watchedRuntimeIds = Set(items.compactMap(\.runtimeId))
        let deskExternal = (snap?.deskDigest?.externalSessions ?? []).filter { !$0.watched && !watchedRuntimeIds.contains($0.runtimeId) }
        let deskIds = Set(deskExternal.map(\.runtimeId))
        let liveRunningExternal: [BotDeskSessionUi] = store.runtimes.compactMap { rt in
            guard !isBotOwnedRuntime(rt, snapshot: snap), rt.status == "running",
                  !watchedRuntimeIds.contains(rt.runtimeId), !deskIds.contains(rt.runtimeId) else { return nil }
            return BotDeskSessionUi(
                runtimeId: rt.runtimeId,
                sessionId: rt.sessionId,
                agentKind: rt.agentKind ?? "codex",
                title: rt.sessionName ?? rt.name,
                cwd: rt.cwd,
                status: rt.status,
                watched: false,
                updatedAt: 0
            )
        }
        let unwatchedExternal = liveRunningExternal + deskExternal
        let settledRecords = snap?.settledRecords ?? []
        if items.isEmpty && unwatchedExternal.isEmpty && collabGroups.isEmpty && settledRecords.isEmpty {
            EmptyView()
        } else {
            let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
            let draftCount = collabGroups.filter { $0.status == "draft" }.count
            let needsYou = (snap?.needsYouCount ?? 0) + collabGroups.filter { $0.status == "needs_you" || $0.status == "draft" }.count
            let activeItems = items.filter { $0.status == "running" || $0.status == "needs_you" }
            let reviewItems = items.filter { $0.status == "completed" || $0.status == "failed" }
            let summaryText: String = {
                if draftCount > 0 { return L10n.tr("{0} 个阵型草案待启动", "\(draftCount)") }
                if needsYou > 0 { return L10n.tr("{0} 项待确认", "\(needsYou)") }
                if !collabGroups.isEmpty {
                    return L10n.tr("{0} 个协作组  {1} 项任务", "\(collabGroups.count)", "\(items.count)")
                }
                if !reviewItems.isEmpty && !activeItems.isEmpty {
                    return L10n.tr("{0} 项进行中  {1} 项待验收", "\(activeItems.count)", "\(reviewItems.count)")
                }
                if !reviewItems.isEmpty { return L10n.tr("{0} 项待验收", "\(reviewItems.count)") }
                if !activeItems.isEmpty { return L10n.tr("{0} 项进行中", "\(activeItems.count)") }
                if !unwatchedExternal.isEmpty { return L10n.tr("电脑运行会话 {0} 个", "\(unwatchedExternal.count)") }
                return L10n.tr("最近完成 {0} 项", "\(settledRecords.count)")
            }()
            let headerStatus: String = {
                if needsYou > 0 { return "needs_you" }
                if !activeItems.isEmpty || collabGroups.contains(where: { $0.status == "running" }) || unwatchedExternal.contains(where: { $0.status == "running" }) { return "running" }
                if reviewItems.contains(where: { $0.status == "failed" }) || collabGroups.contains(where: { $0.status == "failed" }) { return "failed" }
                if !reviewItems.isEmpty || collabGroups.contains(where: { $0.status == "completed" }) || !settledRecords.isEmpty { return "completed" }
                return "idle"
            }()

            VStack(spacing: 0) {
                Button {
                    withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded.toggle() }
                } label: {
                    HStack(spacing: 8) {
                        OrbisBotStatusDot(status: headerStatus, palette: palette)
                        Text(summaryText)
                            .font(.orbisLabel(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(needsYou > 0 ? palette.warning : palette.text)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(L10n.tr(expanded ? "收起工作台" : "展开工作台"))
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(palette.secondary)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                    }
                    .padding(.horizontal, 14)
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("orbis-bot-workbench-header")

                OrbisCollapse(expanded: expanded) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            if !collabGroups.isEmpty {
                                Text(L10n.tr("多 Agent 协作组"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 4)
                                ForEach(collabGroups) { group in
                                    collabGroupCard(group, palette: palette)
                                }
                            }
                            if !reviewItems.isEmpty {
                                Text(L10n.tr("待验收"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 4)
                                ForEach(reviewItems) { item in
                                    workbenchItemRow(item, palette: palette)
                                }
                            }
                            if !activeItems.isEmpty {
                                Text(L10n.tr("进行中与已跟踪"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 4)
                                ForEach(activeItems) { item in
                                    workbenchItemRow(item, palette: palette)
                                }
                            }
                            if !unwatchedExternal.isEmpty {
                                Text(L10n.tr("电脑其他运行会话"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 4)
                                ForEach(unwatchedExternal) { ext in
                                    externalSessionRow(ext, palette: palette)
                                }
                            }
                            if !settledRecords.isEmpty {
                                Text(L10n.tr("最近完成"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.horizontal, 4)
                                ForEach(Array(settledRecords.suffix(6).reversed().enumerated()), id: \.offset) { _, rec in
                                    HStack(spacing: 8) {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.system(size: 13))
                                            .foregroundStyle(palette.success)
                                        Text(rec.summary.isEmpty ? rec.title : "\(rec.title)  \(rec.summary)")
                                            .font(.orbisCaption())
                                            .foregroundStyle(palette.secondary)
                                            .lineLimit(1)
                                        Spacer(minLength: 0)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 8)
                                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.lift))
                                }
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.bottom, 10)
                    }
                    .frame(maxHeight: keyboardOpen ? 120 : (hasPendingBotDecision(snap) ? 236 : 272))
                }
            }
            .neuSurface(inset: false, radius: 16, intensity: 0.45)
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(needsYou > 0 ? palette.warning.opacity(0.45) : palette.outline, lineWidth: 1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("orbis-bot-task-strip")
            #if canImport(UIKit)
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                keyboardOpen = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
                keyboardOpen = false
            }
            #endif
            .sheet(isPresented: Binding(
                get: { activeCollabGroupId != nil },
                set: {
                    if !$0 {
                        activeCollabGroupId = nil
                        requestedCanvasGroupId?.wrappedValue = nil
                    }
                }
            )) {
                if let gid = activeCollabGroupId {
                    OrbisBotCollabCanvasSheet(store: store, groupId: gid, onOpenNodeItem: onOpenItem)
                }
            }
            .onAppear {
                if let ext = requestedCanvasGroupId?.wrappedValue, !ext.isEmpty {
                    activeCollabGroupId = ext
                }
            }
            .onChange(of: requestedCanvasGroupId?.wrappedValue) { _, next in
                if let next, !next.isEmpty, activeCollabGroupId != next {
                    activeCollabGroupId = next
                }
            }
        }
    }

    @ViewBuilder
    private func collabGroupCard(_ group: BotCollabGroupUi, palette: OrbisPalette) -> some View {
        let doneCount = group.nodes.filter { $0.status == "completed" }.count
        let hasLoop = group.mode == "review_loop" || group.edges.contains(where: { $0.kind == "review_feedback" })
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                OrbisBotStatusDot(status: group.status == "draft" ? "needs_you" : group.status, palette: palette)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(group.title)
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(1)
                        Text(collabModeDisplayName(group.mode))
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(palette.accentSoft))
                        Spacer(minLength: 4)
                        Text("\(doneCount)/\(group.nodes.count)")
                            .font(.orbisCaption())
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                    }
                    Text(group.status == "draft"
                         ? L10n.tr("草案待确认，零 Token 预览")
                         : (hasLoop
                            ? L10n.tr("第 {0}/{1} 轮审查闭环", "\(group.currentRound)", "\(group.maxRounds)")
                            : L10n.tr("{0} 个协作节点", "\(group.nodes.count)")))
                        .font(.orbisCaption())
                        .foregroundStyle(group.status == "draft" ? palette.accent : palette.secondary)
                }
            }

            OrbisBotCollabMiniStrip(group: group, palette: palette) {
                activeCollabGroupId = group.groupId
            }

            if group.status == "draft" {
                HStack(spacing: 8) {
                    workbenchActionButton(title: L10n.tr("调整阵型"), primary: false, palette: palette) {
                        activeCollabGroupId = group.groupId
                    }
                    workbenchActionButton(title: L10n.tr("开始执行"), primary: true, palette: palette) {
                        store.controlHostBot(action: "start_collab_group", groupId: group.groupId)
                    }
                    .accessibilityIdentifier("orbis-bot-workbench-start-\(group.groupId)")
                }
            } else if group.status == "completed" || group.status == "failed" || group.status == "cancelled" {
                HStack(spacing: 8) {
                    workbenchActionButton(title: L10n.tr("合并并结项"), primary: true, palette: palette) {
                        store.controlHostBot(action: "cleanup_collab_group", groupId: group.groupId)
                    }
                }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.lift))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-collab-group-\(group.groupId)")
    }

    @ViewBuilder
    private func workbenchItemRow(_ item: BotDispatchItemUi, palette: OrbisPalette) -> some View {
        let canOpen = (item.runtimeId != nil && store.runtimes.contains(where: { $0.runtimeId == item.runtimeId })) || (item.sessionId?.isEmpty == false)
        let isRunning = item.status == "running"
        let isNeedsYou = item.status == "needs_you"
        let canUpgradeStandalone = item.status == "completed" && !item.isWatched && (item.pipelineGroupId ?? "").isEmpty
        let statusLine: String = {
            if isNeedsYou { return item.pendingPrompt ?? L10n.tr("等待确认") }
            if isRunning { return item.activitySummary ?? (item.isWatched ? L10n.tr("跟踪中") : L10n.tr("执行中")) }
            if let sum = item.summary, !sum.isEmpty { return sum }
            return AgentCatalog.botDisplayName(for: item.agentKind)
        }()

        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                OrbisBotStatusDot(status: item.status, palette: palette)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.title)
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(1)
                        Text(L10n.tr(item.isWatched ? "跟踪" : "任务"))
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(item.isWatched ? palette.secondary : palette.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(item.isWatched ? palette.base : palette.accentSoft))
                        if item.round > 1 {
                            Text(L10n.tr("第 {0} 轮", "\(item.round)"))
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle(palette.secondary)
                        }
                        Spacer(minLength: 4)
                        Text(AgentCatalog.botDisplayName(for: item.agentKind))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    Text(statusLine)
                        .font(.orbisCaption())
                        .foregroundStyle(isNeedsYou ? palette.warning : item.status == "failed" ? palette.error : palette.secondary)
                        .lineLimit(2)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if canOpen {
                        workbenchActionButton(title: L10n.tr("打开原会话"), primary: false, palette: palette) {
                            onOpenItem(item)
                        }
                        .accessibilityIdentifier("orbis-bot-open-session-\(item.id)")
                    }

                    if item.isWatched && isRunning, let rid = item.runtimeId {
                        workbenchActionButton(title: L10n.tr("取消跟踪"), primary: false, palette: palette) {
                            store.watchHostBotSession(runtimeId: rid, watch: false)
                        }
                    } else if !item.isWatched && isRunning {
                        workbenchActionButton(title: L10n.tr("停止"), primary: false, palette: palette) {
                            store.controlHostBot(action: "stop_worker", itemId: item.id)
                        }
                    }

                    if canUpgradeStandalone {
                        workbenchActionButton(title: L10n.tr("找人审查"), primary: false, palette: palette) {
                            store.controlHostBot(action: "upgrade_item_review", itemId: item.id)
                        }
                        .accessibilityIdentifier("orbis-bot-upgrade-review-\(item.id)")

                        workbenchActionButton(title: L10n.tr("换模型对比"), primary: false, palette: palette) {
                            store.controlHostBot(action: "upgrade_item_compare", itemId: item.id)
                        }
                        .accessibilityIdentifier("orbis-bot-upgrade-compare-\(item.id)")
                    }

                    if !isRunning && !isNeedsYou {
                        workbenchActionButton(
                            title: L10n.tr(item.isWatched ? "确认结项" : "合并并结项"),
                            primary: true,
                            palette: palette
                        ) {
                            store.controlHostBot(action: item.isWatched ? "settle_item" : "cleanup_worktree", itemId: item.id)
                        }
                        .accessibilityIdentifier("orbis-bot-settle-\(item.id)")
                    }
                }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.lift))
        .accessibilityIdentifier("orbis-bot-item-\(item.id)")
    }

    @ViewBuilder
    private func externalSessionRow(_ ext: BotDeskSessionUi, palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            OrbisBotStatusDot(status: ext.status, palette: palette)
            VStack(alignment: .leading, spacing: 2) {
                Text(ext.title)
                    .font(.orbisLabel(.medium))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Text("\(AgentCatalog.botDisplayName(for: ext.agentKind))  \((ext.cwd as NSString).lastPathComponent)")
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            workbenchActionButton(title: L10n.tr("打开原会话"), primary: false, palette: palette) {
                onOpenExternalSession(ext)
            }
            workbenchActionButton(title: L10n.tr("加入跟踪"), primary: true, palette: palette) {
                store.watchHostBotSession(runtimeId: ext.runtimeId, watch: true)
            }
            .accessibilityIdentifier("orbis-bot-watch-\(ext.runtimeId)")
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.lift))
    }

    private func workbenchActionButton(title: String, primary: Bool, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(primary ? palette.accent : palette.text)
                .padding(.horizontal, 12)
                .frame(minHeight: 48)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(primary ? palette.accentSoft : palette.base)
                )
        }
        .buttonStyle(.plain)
        .disabled(store.connection != .secured)
    }
}

/// 0-Token floating Decision Dock pinned right above the composer for item approvals, draft launch, pick_one winner selection, or escalated review.
struct OrbisBotDecisionDock: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    var onInspectCollabGroup: (String) -> Void = { _ in }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let pendingItems = store.botSnapshot?.items.filter { $0.status == "needs_you" } ?? []
        let pendingGroups = store.botSnapshot?.collabGroups.filter { $0.status == "draft" || $0.status == "needs_you" } ?? []
        let remainingCount = max(0, pendingItems.count + pendingGroups.count - 1)

        if let item = pendingItems.first {
            itemDecisionCard(item: item, remainingCount: remainingCount, palette: palette)
        } else if let group = pendingGroups.first {
            groupDecisionCard(group: group, remainingCount: remainingCount, palette: palette)
        }
    }

    @ViewBuilder
    private func itemDecisionCard(item: BotDispatchItemUi, remainingCount: Int, palette: OrbisPalette) -> some View {
        let action = item.pendingAction
        let reqId = action?.requestId ?? "act-\(item.id)"
        let promptText = (action?.prompt.isEmpty == false ? action?.prompt : item.pendingPrompt) ?? L10n.tr("等待确认")

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(palette.warning).frame(width: 8, height: 8)
                Text(L10n.tr("待确认  {0}", item.title))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                if remainingCount > 0 {
                    Text("+\(remainingCount)")
                        .font(.caption2.weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(palette.warning)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(palette.warning.opacity(0.16), in: Capsule())
                }
                Spacer(minLength: 4)
                Button {
                    onOpenItem(item)
                } label: {
                    Text(L10n.tr("查看原会话"))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(palette.accent)
                }
                .buttonStyle(.plain)
            }

            Text(promptText)
                .font(.orbisCaption())
                .foregroundStyle(palette.secondary)
                .lineLimit(3)

            if let options = action?.options, !options.isEmpty {
                HStack(spacing: 8) {
                    ForEach(options.prefix(3)) { opt in
                        let isDanger = opt.tone == "danger" || opt.id == "reject"
                        let isPrimary = opt.tone == "primary" || opt.id == "approve_once"
                        Button {
                            let decision = opt.id == "reject" ? "reject" : (opt.id == "approve_once" || opt.id == "approve_session" ? opt.id : "select")
                            store.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: decision, optionId: decision == "select" ? opt.id : nil)
                        } label: {
                            Text(opt.label)
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(isDanger ? palette.error : (isPrimary ? palette.accent : palette.text))
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .neuSurface(inset: false, radius: 12, intensity: 0.4)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connection != .secured)
                    }
                }
            } else {
                HStack(spacing: 8) {
                    dockButton(L10n.tr("驳回"), tint: palette.error) {
                        store.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: "reject")
                    }
                    dockButton(L10n.tr("批准一次"), tint: palette.accent) {
                        store.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: "approve_once")
                    }
                }
            }
        }
        .modifier(DecisionDockContainerModifier(borderColor: palette.warning.opacity(0.45)))
    }

    @ViewBuilder
    private func groupDecisionCard(group: BotCollabGroupUi, remainingCount: Int, palette: OrbisPalette) -> some View {
        let winners = pendingWinnerCandidates(group)
        let escalated = pendingEscalatedReviewer(group)
        let isDraft = group.status == "draft"
        let headerTitle: String = {
            if isDraft { return L10n.tr("草案待确认  {0}", group.title) }
            if !winners.isEmpty { return L10n.tr("择优定标  {0}", group.title) }
            if escalated != nil { return L10n.tr("审查达上限  {0}", group.title) }
            return L10n.tr("协作待处理  {0}", group.title)
        }()
        let desc: String = {
            if isDraft {
                return L10n.tr("已排好 {0} 节点协作阵型（当前零 Token 消耗），可直接开跑或点开画布微调模型", "\(group.nodes.count)")
            }
            if !winners.isEmpty {
                return L10n.tr("多路候选方案已跑完，挑一个效果最好的保留，其余工作树将自动清理")
            }
            if let rev = escalated {
                return rev.summary ?? L10n.tr("已达最大自动打回轮数，请拍板是否再跑一轮或直接放行")
            }
            return L10n.tr("请打开拓扑画布检查并处理当前卡点")
        }()

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(isDraft ? palette.accent : palette.warning).frame(width: 8, height: 8)
                Text(headerTitle)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                if remainingCount > 0 {
                    Text("+\(remainingCount)")
                        .font(.caption2.weight(.bold))
                        .monospacedDigit()
                        .foregroundStyle(isDraft ? palette.accent : palette.warning)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background((isDraft ? palette.accent : palette.warning).opacity(0.16), in: Capsule())
                }
                Spacer(minLength: 4)
                Button {
                    onInspectCollabGroup(group.groupId)
                } label: {
                    Text(L10n.tr(isDraft ? "调整阵型" : "拓扑画布"))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(palette.accent)
                }
                .buttonStyle(.plain)
            }

            Text(desc)
                .font(.orbisCaption())
                .foregroundStyle(palette.secondary)
                .lineLimit(3)

            if isDraft {
                HStack(spacing: 8) {
                    dockButton(L10n.tr("调整阵型"), tint: palette.text) {
                        onInspectCollabGroup(group.groupId)
                    }
                    dockButton(L10n.tr("开始执行"), tint: palette.accent) {
                        store.controlHostBot(action: "start_collab_group", groupId: group.groupId)
                    }
                }
            } else if !winners.isEmpty {
                HStack(spacing: 8) {
                    ForEach(winners.prefix(3)) { cand in
                        dockButton(L10n.tr("采用 {0}", AgentCatalog.botDisplayName(for: cand.agentKind)), tint: palette.accent) {
                            store.controlHostBot(action: "select_race_winner", groupId: group.groupId, nodeId: cand.nodeId)
                        }
                    }
                }
            } else if let rev = escalated {
                HStack(spacing: 8) {
                    dockButton(L10n.tr("再跑一轮"), tint: palette.text) {
                        store.controlHostBot(action: "retry_collab_node", groupId: group.groupId, nodeId: rev.nodeId)
                    }
                    dockButton(L10n.tr("强制通过"), tint: palette.accent) {
                        store.controlHostBot(action: "approve_review_override", groupId: group.groupId, nodeId: rev.nodeId)
                    }
                }
            } else {
                dockButton(L10n.tr("打开拓扑画布"), tint: palette.accent) {
                    onInspectCollabGroup(group.groupId)
                }
            }
        }
        .modifier(DecisionDockContainerModifier(borderColor: (isDraft ? palette.accent : palette.warning).opacity(0.45)))
    }

    private func dockButton(_ title: String, tint: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.orbisLabel(.semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
                .frame(maxWidth: .infinity, minHeight: 48)
                .neuSurface(inset: false, radius: 12, intensity: 0.4)
        }
        .buttonStyle(.plain)
        .disabled(store.connection != .secured)
    }
}

private struct DecisionDockContainerModifier: ViewModifier {
    let borderColor: Color
    func body(content: Content) -> some View {
        content
            .padding(12)
            .neuSurface(inset: false, radius: 16, intensity: 0.5)
            .overlay {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: 1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("orbis-bot-decision-dock")
    }
}

/// Lightweight single-line settled archive strip — settled items leave Top Workbench and rest as a single compact line.
struct OrbisBotSettledArchiveBar: View {
    let records: [BotSettledRecordUi]
    let palette: OrbisPalette

    var body: some View {
        if let latest = records.last {
            HStack(spacing: 8) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 13))
                    .foregroundStyle(palette.success)
                Text("\(latest.title)  \(latest.summary)")
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .neuSurface(inset: true, radius: 10, intensity: 0.3)
            .padding(.horizontal, 16)
            .padding(.vertical, 2)
            .accessibilityIdentifier("orbis-bot-settled-line")
        }
    }
}

/// Dedicated left drawer for Single-Page Bot Mode: host switcher + Bot list + global Agent/Settings entries.
struct OrbisBotDrawerView: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    let persistent: Bool
    let onClose: () -> Void
    let onSelectBot: (String) -> Void
    let onCreateBot: (String?, String?, [String]) -> Void
    let onAddHost: () -> Void
    let onUnpair: (HostPairing?) -> Void
    let onOpenRuntime: (RuntimeSummary) -> Void
    let onOpenSessions: () -> Void
    let onOpenProviders: () -> Void
    let onOpenSettings: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var createSheetOpen = false

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let bots = snap?.bots ?? []
        let normalRuntimes = store.runtimes
            .filter { !isBotOwnedRuntime($0, snapshot: snap) }
            .sorted { ($0.status == "running" ? 0 : 1) < ($1.status == "running" ? 0 : 1) }
        let runningNormalCount = normalRuntimes.filter { $0.status == "running" }.count
        let hostName = store.selectedHost?.hostName ?? L10n.tr("选择电脑")
        let otherHostPending = store.hosts.contains(where: { $0.hostId != store.selectedHostId && hostHasPendingInteraction($0) })

        VStack(alignment: .leading, spacing: 0) {
            // Header: paired computer switcher + connection status pill
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) {
                    OrbisMenuButton(
                        accessibilityLabel: L10n.tr("切换电脑，当前 {0}", hostName),
                        padding: 0,
                        items: { hostSwitchMenuItems(store, onAddHost: onAddHost, onUnpair: { onUnpair($0) }) }
                    ) {
                        HStack(spacing: 8) {
                            OrbisActionSymbol(systemName: "desktopcomputer").foregroundStyle(palette.accent)
                            Text(hostName)
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            if otherHostPending {
                                Circle().fill(palette.error).frame(width: 7, height: 7)
                            }
                            OrbisActionSymbol(systemName: "chevron.up.chevron.down")
                                .imageScale(.small)
                                .foregroundStyle(palette.secondary)
                        }
                        .padding(.horizontal, 10)
                        .frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("orbis-bot-drawer-host")
                    Spacer(minLength: 0)
                }

                HStack(spacing: 8) {
                    ConnectionPill(connection: store.connection, path: store.activePath, stateLabel: true)
                    Spacer(minLength: 4)
                    if store.connection != .secured {
                        OrbisIconButton(
                            symbol: "arrow.clockwise",
                            label: L10n.tr("重新连接"),
                            tint: palette.accent,
                            compact: true
                        ) {
                            store.reconnectSelectedHost()
                        }
                        .disabled(store.connection == .connecting)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 12)

            Rectangle().fill(palette.outline).frame(height: 1)

            // Body: Bot list + create project Bot
            HStack(spacing: 8) {
                Text("Bot")
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                Button {
                    createSheetOpen = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 12, weight: .semibold))
                        Text(L10n.tr("新建项目 Bot"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 38)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.connection != .secured || store.botBusy)
                .accessibilityIdentifier("orbis-bot-drawer-create")
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 4)

            ScrollView {
                VStack(spacing: 8) {
                    if bots.isEmpty {
                        Text(store.connection == .secured ? L10n.tr("正在同步对话…") : L10n.tr("等待电脑连接"))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 12)
                    } else {
                        ForEach(bots) { item in
                            let selected = item.id == snap?.botId
                            let itemSt = !item.enabled ? "offline" : (item.needsYouCount > 0 ? "needs_you" : (item.runningCount > 0 || item.status == "running" ? "running" : "idle"))
                            let itemSummary: String = {
                                if !item.enabled { return L10n.tr("已停用") }
                                if item.needsYouCount > 0 { return L10n.tr("{0} 项待确认", item.needsYouCount) }
                                if item.runningCount > 0 { return L10n.tr("{0} 项进行中", item.runningCount) }
                                if let scopeText = formatBotProjectScope(item.projectDirs) { return scopeText }
                                if let sp = item.specialty, !sp.isEmpty { return sp }
                                if item.status == "running" { return L10n.tr("处理中") }
                                return L10n.tr("空闲")
                            }()
                            Button {
                                if selected { onClose() } else { onSelectBot(item.id) }
                            } label: {
                                HStack(spacing: 10) {
                                    OrbisBotCharacterAvatar(avatarId: item.avatarId, status: itemSt, size: 38, showStatusDot: true, ringColor: palette.base)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(item.name)
                                            .font(.orbisBody(selected ? .semibold : .medium))
                                            .foregroundStyle(selected ? palette.accent : palette.text)
                                            .lineLimit(1)
                                        Text(itemSummary)
                                            .font(.orbisCaption())
                                            .foregroundStyle(item.needsYouCount > 0 ? palette.warning : palette.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                    if item.needsYouCount > 0 {
                                        Text("\(item.needsYouCount)")
                                            .font(.caption2.weight(.bold))
                                            .foregroundStyle(.white)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(palette.warning, in: Capsule())
                                    }
                                    if selected {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundStyle(palette.accent)
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                                .neuSurface(inset: selected, radius: 14, intensity: selected ? 0.45 : 0.32)
                            }
                            .buttonStyle(.plain)
                            .disabled(store.connection != .secured && !selected)
                            .accessibilityIdentifier("orbis-bot-drawer-item-\(item.id)")
                        }
                    }
                    if !normalRuntimes.isEmpty {
                        HStack(spacing: 6) {
                            Text(L10n.tr("活跃普通会话"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)
                            Spacer(minLength: 4)
                            if runningNormalCount > 0 {
                                Text(L10n.tr("{0} 运行中", "\(runningNormalCount)"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.accent)
                            }
                        }
                        .padding(.horizontal, 4)
                        .padding(.top, 10)
                        ForEach(Array(normalRuntimes.prefix(5)), id: \.runtimeId) { rt in
                            Button {
                                onOpenRuntime(rt)
                            } label: {
                                HStack(spacing: 10) {
                                    OrbisBotStatusDot(status: rt.status, palette: palette)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(rt.sessionName ?? rt.name)
                                            .font(.orbisLabel(.semibold))
                                            .foregroundStyle(palette.text)
                                            .lineLimit(1)
                                        Text("\(AgentCatalog.botDisplayName(for: rt.agentKind ?? "codex")) · \((rt.cwd as NSString).lastPathComponent)")
                                            .font(.orbisCaption())
                                            .foregroundStyle(palette.secondary)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(palette.faint)
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                .neuSurface(inset: false, radius: 12, intensity: 0.28)
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("orbis-bot-drawer-runtime-\(rt.runtimeId)")
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            Rectangle().fill(palette.outline).frame(height: 1)

            // Footer: global Standard Sessions, Agent & Settings push entries
            VStack(spacing: 6) {
                drawerFooterRow(
                    symbol: "bubble.left",
                    title: L10n.tr("普通会话"),
                    badge: false,
                    trailingBadge: runningNormalCount > 0 ? L10n.tr("{0} 运行中", "\(runningNormalCount)") : (normalRuntimes.isEmpty ? nil : "\(normalRuntimes.count)"),
                    trailingAccent: runningNormalCount > 0,
                    palette: palette,
                    action: onOpenSessions
                )
                    .accessibilityIdentifier("orbis-bot-drawer-sessions")
                drawerFooterRow(symbol: "slider.horizontal.3", title: "Agent", badge: false, palette: palette, action: onOpenProviders)
                    .accessibilityIdentifier("orbis-bot-drawer-providers")
                drawerFooterRow(symbol: "gearshape", title: L10n.tr("设置"), badge: updates.availableUpdate != nil, palette: palette, action: onOpenSettings)
                    .accessibilityIdentifier("orbis-bot-drawer-settings")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-drawer")
        .sheet(isPresented: $createSheetOpen) {
            OrbisBotCreateSheet(store: store)
        }
    }

    private func drawerFooterRow(symbol: String, title: String, badge: Bool, trailingBadge: String? = nil, trailingAccent: Bool = false, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(palette.secondary)
                    .frame(width: 22)
                    .overlay(alignment: .topTrailing) {
                        if badge {
                            Circle()
                                .fill(palette.warning)
                                .frame(width: 7, height: 7)
                                .offset(x: 2, y: -2)
                        }
                    }
                Text(title)
                    .font(.orbisBody(.medium))
                    .foregroundStyle(palette.text)
                Spacer()
                if let trailingBadge, !trailingBadge.isEmpty {
                    Text(trailingBadge)
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(trailingAccent ? palette.accent : palette.secondary)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(trailingAccent ? palette.accent.opacity(0.14) : palette.lift))
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.faint)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct OrbisBotConnectionStrip: View {
    @ObservedObject var store: OrbisStore
    let palette: OrbisPalette

    var body: some View {
        if store.connection != .secured {
            HStack(spacing: 8) {
                ConnectionPill(connection: store.connection, path: store.activePath, stateLabel: true)
                Spacer(minLength: 4)
                Button {
                    store.reconnectSelectedHost()
                } label: {
                    Text(L10n.tr("重新连接"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 36)
                        .neuSurface(inset: false, radius: 10, intensity: 0.35)
                }
                .buttonStyle(.plain)
                .disabled(store.connection == .connecting)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("orbis-bot-connection-strip")
        }
    }
}

struct OrbisBotWorkspaceView: View {
    @ObservedObject var store: OrbisStore
    let onHistory: () -> Void
    let onDownloads: () -> Void
    let onOpenFilePreview: (UUID) -> Void
    let onOpenWorkerItem: (BotDispatchItemUi) -> Void
    var onOpenDirectRuntime: (RuntimeSummary) -> Void = { _ in }
    var onOpenDrawer: (() -> Void)? = nil
    var showDrawerButton: Bool = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var settingsOpen = false
    @State private var autoWokenSessionId: String?
    @State private var coldInput = ""
    @State private var coldFormation: BotFormationPreset = .auto
    @State private var formationCoordinator = OrbisBotFormationCoordinator()
    @State private var requestedCanvasGroupId: String?
    @FocusState private var coldFocused: Bool

    private var activeBotRuntime: RuntimeSummary? {
        resolveEffectiveBotRuntime(runtimes: store.runtimes, snapshot: store.botSnapshot)
    }

    private func openExternalSession(_ ext: BotDeskSessionUi) {
        if let rt = store.runtimes.first(where: { $0.runtimeId == ext.runtimeId }) {
            onOpenDirectRuntime(rt)
        } else {
            let synthetic = BotDispatchItemUi(
                id: ext.runtimeId, title: ext.title, repoPath: ext.cwd, cwd: ext.cwd, branch: nil,
                agentKind: ext.agentKind, sessionId: ext.sessionId, runtimeId: ext.runtimeId,
                status: ext.status, summary: nil, pendingPrompt: nil, createdAt: ext.updatedAt, updatedAt: ext.updatedAt,
                origin: "watched"
            )
            onOpenWorkerItem(synthetic)
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let rt = activeBotRuntime
        let selectedMatchesAnyBot = store.selectedRuntime.map { isAnyBotMainRuntime($0, snapshot: snap) } ?? false
        Group {
            if let rt, snap?.enabled == true {
                VStack(spacing: 0) {
                    OrbisBotTopBar(
                        store: store,
                        runtime: rt,
                        onOpenSettings: {
                            store.refreshHostBot()
                            settingsOpen = true
                        },
                        onOpenDrawer: onOpenDrawer,
                        showDrawerButton: showDrawerButton
                    )
                    OrbisBotConnectionStrip(store: store, palette: palette)
                    OrbisBotLiveWorkbench(
                        store: store,
                        onOpenItem: onOpenWorkerItem,
                        onOpenExternalSession: openExternalSession,
                        requestedCanvasGroupId: $requestedCanvasGroupId
                    )
                    if hasPendingBotDecision(snap) {
                        OrbisBotDecisionDock(
                            store: store,
                            onOpenItem: onOpenWorkerItem,
                            onInspectCollabGroup: { gid in requestedCanvasGroupId = gid }
                        )
                    }
                    if (store.selectedRuntimeId == rt.runtimeId || selectedMatchesAnyBot),
                       let chat = ChatView(
                           model: store.chatScreens,
                           onBack: {},
                           onHistory: onHistory,
                           onDownloads: onDownloads,
                           onReturnToNewSession: {},
                           customTopBar: AnyView(Color.clear.frame(height: 0))
                       ) {
                        chat
                            .environment(\.orbisIsBotMainChat, true)
                            .environment(\.orbisBotChatIdentity, resolveBotChatIdentity(runtimeId: rt.runtimeId, runtime: rt, snapshot: snap, forceBot: true))
                            .environment(\.orbisBotFormationCoordinator, formationCoordinator)
                            .environment(\.openChatFilePreview, onOpenFilePreview)
                            .id(store.chatScreens.navigation.target.pageIdentity)
                    } else {
                        Spacer(minLength: 0)
                    }
                }
                .background(palette.base.ignoresSafeArea())
            } else {
                coldShell(palette: palette, snap: snap)
            }
        }
        .sheet(isPresented: $settingsOpen) {
            OrbisBotSettingsSheet(store: store)
        }
        .task(id: "\(store.selectedHostId ?? "")|\(store.connection == .secured)|\(store.supportsHostBot)") {
            if store.connection == .secured && store.supportsHostBot && store.botSnapshot == nil {
                store.refreshHostBot()
            }
        }
        .onChange(of: snap?.sessionId, initial: true) { _, sid in
            guard let sid, !sid.isEmpty else {
                autoWokenSessionId = nil
                return
            }
            attemptAutoWake(sessionId: sid)
        }
        .onChange(of: store.connection) { _, conn in
            if conn != .secured {
                autoWokenSessionId = nil
                return
            }
            if let sid = snap?.sessionId, !sid.isEmpty {
                attemptAutoWake(sessionId: sid)
            }
        }
        .onChange(of: activeBotRuntime?.runtimeId, initial: true) { _, rid in
            if let rid {
                if store.selectedRuntimeId != rid {
                    store.selectRuntime(rid)
                }
            } else if snap?.enabled == false, let selected = store.selectedRuntime, isAnyBotMainRuntime(selected, snapshot: snap) {
                store.clearRuntimeSelection()
            }
        }
        .onChange(of: store.selectedRuntimeId) { _, selected in
            if selected == nil, let rid = activeBotRuntime?.runtimeId {
                store.selectRuntime(rid)
            }
        }
    }

    private func attemptAutoWake(sessionId: String) {
        guard store.connection == .secured,
              store.botSnapshot?.enabled != false,
              activeBotRuntime == nil,
              !store.botBusy,
              autoWokenSessionId != sessionId else { return }
        autoWokenSessionId = sessionId
        store.openHostBot(prompt: nil) { rid in
            if let rid { store.selectRuntime(rid) }
        }
    }

    private func sendColdPrompt(_ prompt: String) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, store.connection == .secured, !store.botBusy else { return }
        let outgoing = applyBotFormationPrefix(coldFormation, rawInput: trimmed)
        coldFormation = .auto
        coldFocused = false
        store.openHostBot(prompt: outgoing) { rid in
            if let rid { store.selectRuntime(rid) }
        }
    }

    @ViewBuilder
    private func coldShell(palette: OrbisPalette, snap: HostBotSnapshotUi?) -> some View {
        let autoWakePending = store.connection == .secured && snap?.enabled == true &&
            (snap?.sessionId?.isEmpty == false) && activeBotRuntime == nil &&
            store.botError == nil && autoWokenSessionId != snap?.sessionId
        let waking = store.botBusy || autoWakePending
        let trimmed = coldInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = store.connection == .secured && !store.botBusy && !trimmed.isEmpty && snap?.enabled != false
        let quickPrompts = [
            L10n.tr("汇报当前所有项目进展"),
            L10n.tr("查看待确认事项"),
            L10n.tr("总结最近的工作改动"),
        ]

        VStack(spacing: 0) {
            OrbisBotTopBar(
                store: store,
                runtime: nil,
                onOpenSettings: {
                    store.refreshHostBot()
                    settingsOpen = true
                },
                onOpenDrawer: onOpenDrawer,
                showDrawerButton: showDrawerButton
            )
            OrbisBotConnectionStrip(store: store, palette: palette)
            OrbisBotLiveWorkbench(
                store: store,
                onOpenItem: onOpenWorkerItem,
                onOpenExternalSession: openExternalSession,
                requestedCanvasGroupId: $requestedCanvasGroupId
            )

            if snap?.modelReady == false {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 14))
                        .foregroundStyle(palette.warning)
                    Text(L10n.tr("未配置模型，工作台与审批功能仍可正常使用"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .neuSurface(inset: true, radius: 12, intensity: 0.35)
                .padding(.horizontal, 16)
                .padding(.top, 6)
            }

            ScrollView {
                VStack(spacing: 14) {
                    if waking {
                        OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: "running", size: 72, showStatusDot: true, ringColor: palette.base, animated: true)
                        ProgressView().tint(palette.accent)
                        Text(L10n.tr("正在连接 {0}…", snap?.name ?? "Orbis Bot"))
                            .font(.orbisBody(.semibold))
                            .foregroundStyle(palette.text)
                            .multilineTextAlignment(.center)
                    } else if let err = store.botError, !err.isEmpty {
                        OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: "failed", size: 72, showStatusDot: true, ringColor: palette.base)
                        Text(err)
                            .font(.orbisBody())
                            .foregroundStyle(palette.error)
                            .multilineTextAlignment(.center)
                        Button {
                            store.openHostBot(prompt: nil) { rid in
                                if let rid { store.selectRuntime(rid) }
                            }
                        } label: {
                            Text(L10n.tr("重试"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.accent)
                                .padding(.horizontal, 20)
                                .frame(minHeight: 48)
                                .neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connection != .secured || store.botBusy)
                        .accessibilityIdentifier("orbis-bot-wake-retry")
                    } else {
                        OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: "idle", size: 68, animated: true)
                        VStack(spacing: 4) {
                            Text(snap?.name ?? "Orbis Bot")
                                .font(.orbisTitle())
                                .foregroundStyle(palette.text)
                                .multilineTextAlignment(.center)
                            Text(L10n.tr("随时待命，直接交代任务或挑选协作阵型"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .multilineTextAlignment(.center)
                        }
                        if store.connection == .secured && snap?.enabled != false {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(quickPrompts, id: \.self) { promptText in
                                        Button { sendColdPrompt(promptText) } label: {
                                            Text(promptText)
                                                .font(.orbisCaption(.medium))
                                                .foregroundStyle(palette.text)
                                                .padding(.horizontal, 14)
                                                .frame(minHeight: 44)
                                                .neuSurface(inset: false, radius: 14, intensity: 0.35)
                                                .overlay {
                                                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                        .strokeBorder(palette.outline, lineWidth: 1)
                                                }
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 2)
                                .padding(.vertical, 2)
                            }
                            .padding(.top, 6)
                        }
                    }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 32)
            }

            if hasPendingBotDecision(snap) {
                OrbisBotDecisionDock(
                    store: store,
                    onOpenItem: onOpenWorkerItem,
                    onInspectCollabGroup: { gid in requestedCanvasGroupId = gid }
                )
            }

            VStack(spacing: 0) {
                Rectangle().fill(palette.outline).frame(height: 1)
                VStack(spacing: 0) {
                    TextField(L10n.tr("向 {0} 发送指令或提问…", snap?.name ?? "Orbis Bot"), text: $coldInput, axis: .vertical)
                        .lineLimit(1...5)
                        .font(.orbisBody())
                        .focused($coldFocused)
                        .padding(.horizontal, 16)
                        .padding(.top, 12)
                        .padding(.bottom, 6)
                        .frame(minHeight: 44, alignment: .topLeading)
                        .disabled(store.connection != .secured || store.botBusy)
                        .accessibilityIdentifier("orbis-bot-cold-input")

                    HStack(alignment: .center, spacing: 8) {
                        if store.connection == .secured && snap?.enabled != false {
                            OrbisBotFormationSelector(
                                selected: $coldFormation,
                                enabled: !store.botBusy
                            )
                        }
                        Spacer(minLength: 0)
                        OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送消息"), tint: palette.accent, compact: true) {
                            let prompt = trimmed
                            guard !prompt.isEmpty else { return }
                            coldInput = ""
                            sendColdPrompt(prompt)
                        }
                        .disabled(!canSend)
                        .accessibilityIdentifier("orbis-bot-cold-send")
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 4)
                    .padding(.bottom, 4)
                }
                .neuSurface(inset: false, radius: 24, intensity: 0.45, concentric: false, press: false)
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .strokeBorder(coldFocused ? palette.accent : palette.outline, lineWidth: coldFocused ? 1.5 : 1)
                )
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .padding(.bottom, 12)
            }
            .background(palette.base.ignoresSafeArea(edges: .bottom))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-workspace")
    }
}

/// Reusable two-segment Dual-Mode switcher (`Bot 模式` vs `普通模式`) used in Bot Settings and global Settings.
struct OrbisAppModeSwitcherView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let current = OrbisAppModePreference.shared.mode
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                ForEach(OrbisAppMode.allCases, id: \.rawValue) { mode in
                    let selected = current == mode
                    Button {
                        OrbisHaptics.selectionChanged()
                        OrbisAppModePreference.shared.select(mode)
                    } label: {
                        VStack(spacing: 2) {
                            Text(L10n.tr(mode == .bot ? "Bot 模式" : "普通模式"))
                                .font(.orbisLabel(selected ? .semibold : .regular))
                                .foregroundStyle(selected ? palette.accent : palette.text)
                            Text(L10n.tr(mode == .bot ? "Bot 对话与工作台" : "多会话直连列表"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, minHeight: 54)
                        .neuSurface(inset: selected, radius: 14, intensity: 0.45)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("orbis-app-mode-\(mode.rawValue)")
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
        }
    }
}

struct OrbisBotSettingsSheet: View {
    @ObservedObject var store: OrbisStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var allowDelegation = false
    @State private var soulText: String = ""
    @State private var selectedAvatarId: String = "mochi"
    @State private var editedProjectDirs: [String] = []
    @State private var loadedBotId: String = ""
    @State private var loadedRevision: Int = -1
    @State private var pendingSaveFromRevision: Int?
    @State private var confirmResetOpen = false
    @State private var confirmDeleteOpen = false

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        VStack(spacing: 16) {
            HStack {
                Text(L10n.tr("Bot 设置")).font(.orbisTitle()).foregroundStyle(palette.text)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismiss() }
                    .accessibilityIdentifier("orbis-bot-settings-close")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.tr("Bot 头像")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 10) {
                                ForEach(orbisBotAvatarCatalog, id: \.id) { item in
                                    let chosen = selectedAvatarId == item.id
                                    Button {
                                        selectedAvatarId = item.id
                                    } label: {
                                        OrbisBotCharacterAvatar(avatarId: item.id, size: 46, selected: chosen, animated: chosen)
                                            .padding(4)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }

                    OrbisBotProjectDirsSection(
                        store: store,
                        selectedDirs: $editedProjectDirs,
                        isDefaultBot: snap?.isDefault ?? true
                    )

                    Toggle(isOn: $allowDelegation) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.tr("允许自动审批低风险权限"))
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                            Text(L10n.tr("只读及工作树内低风险请求自动通过，高风险操作仍需手动确认"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    .toggleStyle(NeuToggleStyle())
                    .accessibilityIdentifier("orbis-bot-delegation-toggle")

                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.tr("偏好与准则")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                        TextEditor(text: $soulText)
                            .font(.orbisBody())
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 108)
                            .neuSurface(inset: true, radius: OrbisRadius.control, padding: 12)
                            .accessibilityIdentifier("orbis-bot-soul-editor")
                    }

                    if let snap, !snap.isDefault {
                        Button { confirmDeleteOpen = true } label: {
                            Text(L10n.tr("删除 Bot"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.error)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy)
                    }

                    HStack(spacing: 12) {
                        Button { confirmResetOpen = true } label: {
                            Text(L10n.tr("开启新对话")).font(.orbisLabel(.semibold)).foregroundStyle(palette.secondary)
                                .padding(.horizontal, 16).frame(minHeight: 48).neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy || snap == nil)
                        .accessibilityIdentifier("orbis-bot-reset")

                        Button {
                            guard let rev = snap?.revision else { return }
                            pendingSaveFromRevision = rev
                            store.configureHostBot(
                                expectedRevision: rev,
                                soul: soulText,
                                allowApprovalDelegation: allowDelegation,
                                avatarId: selectedAvatarId,
                                projectDirs: editedProjectDirs
                            )
                        } label: {
                            Text(L10n.tr("保存")).font(.orbisLabel(.semibold)).foregroundStyle(palette.accent)
                                .padding(.horizontal, 20).frame(minHeight: 48).neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy || snap == nil)
                        .accessibilityIdentifier("orbis-bot-save")
                    }
                }
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-settings-sheet")
        .confirmationDialog(L10n.tr("删除 Bot"), isPresented: $confirmDeleteOpen, titleVisibility: .visible) {
            Button(L10n.tr("确认删除"), role: .destructive) {
                if let id = snap?.botId { store.deleteHostBot(id) }
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        }
        .confirmationDialog(snap?.name ?? "Orbis Bot", isPresented: $confirmResetOpen, titleVisibility: .visible) {
            Button(L10n.tr("开启新对话")) {
                store.resetHostBotSession()
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("将创建一个新的 Bot 对话。"))
        }
        .onAppear { syncDraft(snap) }
        .onChange(of: "\(snap?.botId ?? ""):\(snap?.revision ?? -1)") { _, _ in
            if let cur = store.botSnapshot, cur.botId == loadedBotId, let savedFrom = pendingSaveFromRevision, cur.revision > savedFrom {
                pendingSaveFromRevision = nil
                dismiss()
                return
            }
            syncDraft(store.botSnapshot)
        }
    }

    private func syncDraft(_ snap: HostBotSnapshotUi?) {
        guard let snap, (snap.botId != loadedBotId || snap.revision != loadedRevision) else { return }
        pendingSaveFromRevision = nil
        loadedBotId = snap.botId
        loadedRevision = snap.revision
        allowDelegation = snap.allowApprovalDelegation
        soulText = snap.soul
        selectedAvatarId = resolvedBotAvatarId(snap.avatarId)
        editedProjectDirs = snap.projectDirs
    }
}
