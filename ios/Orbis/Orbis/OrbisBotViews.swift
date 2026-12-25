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

// CAPSULE-OPTICAL-01 (ADR-0070): concentric nested corner radius & Dynamic Island capsule optical compensation.
func orbisConcentricRadius(outer: CGFloat, inset: CGFloat, min minRadius: CGFloat = 4) -> CGFloat {
    max(minRadius, (outer - inset).rounded())
}

func orbisCapsuleIconPadding(height: CGFloat, glyphSize: CGFloat) -> CGFloat {
    let h = max(16, height)
    if glyphSize < 12 { return max(8, (h * 0.34).rounded()) }
    return max(6, ((h - glyphSize) / 2).rounded())
}

func orbisCapsuleTextPadding(height: CGFloat) -> CGFloat {
    max(10, (max(16, height) * 0.44).rounded())
}

func orbisCapsuleOpticalShift(height: CGFloat, hasLeadingGlyph: Bool, hasTrailingGlyph: Bool) -> CGFloat {
    guard hasLeadingGlyph != hasTrailingGlyph else { return 0 }
    let shift = max(1, (max(16, height) * 0.05).rounded())
    return hasLeadingGlyph ? -shift : shift
}

/// Text-only status/origin capsule badge complying with ADR-0070 CAPSULE-OPTICAL-01.
struct BotStatusCapsuleBadge: View {
    let text: String
    let tint: Color
    let background: Color
    var height: CGFloat = 22

    var body: some View {
        Text(text)
            .font(.orbisCaption(.semibold))
            .foregroundStyle(tint)
            .lineLimit(1)
            .padding(.horizontal, orbisCapsuleTextPadding(height: height))
            .frame(height: height)
            .background(background, in: Capsule())
    }
}

/// Numeric count badge: pure circle for 1-character counts, optical capsule for 2+ characters.
struct BotCountCapsuleBadge: View {
    let text: String
    let tint: Color
    let background: Color
    var height: CGFloat = 22

    var body: some View {
        let single = text.count <= 1
        Text(text)
            .font(.orbisCaption(.semibold).monospacedDigit())
            .foregroundStyle(tint)
            .lineLimit(1)
            .padding(.horizontal, single ? 0 : orbisCapsuleTextPadding(height: height))
            .frame(minWidth: height, minHeight: height)
            .background(background, in: Capsule())
    }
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
        let avatarShape = RoundedRectangle(cornerRadius: size >= 44 ? 12 : 8, style: .continuous)
        let treatment = OrbisBotAvatarTreatment(dark: palette.dark, size: size, status: status, selected: selected)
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
            .clipShape(avatarShape)
            .saturation(treatment.saturation)
            .opacity(treatment.imageOpacity)
            .overlay {
                if selected {
                    avatarShape.stroke(palette.accent, lineWidth: 2.5).padding(-3)
                } else if treatment.outlineWidth > 0 {
                    avatarShape.strokeBorder(palette.faint, lineWidth: treatment.outlineWidth)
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
                Circle().strokeBorder(palette.controlOutline, lineWidth: OrbisIconLegibility.statusStroke)
                    .frame(width: 8, height: 8)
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
    let board = snap.workbench
    if board.personalCount > 0 { return L10n.tr("待确认") }
    if board.runningCount > 0 || board.needsYouCount > 0 { return L10n.tr("进行中") }
    if snap.status == "running" { return L10n.tr("正在思考") }
    if snap.engineKind == "orbis" {
        if !snap.modelReady { return L10n.tr("等待配置模型") }
    } else if let unavailableReason = orbisBotEngineUnavailableReason(snap) {
        return unavailableReason
    }
    if let extCount = snap.deskDigest?.externalSessions.count, extCount > 0 {
        return L10n.tr("电脑运行会话 {0} 个", "\(extCount)")
    }
    return L10n.tr("空闲")
}

private struct OrbisBotEngineBadge: View {
    let kind: String
    let palette: OrbisPalette

    var body: some View {
        let tint = palette.agent(kind)
        AgentEmblem(kind: kind, size: 13, recessed: false)
            .frame(width: 20, height: 20)
            .background(
                tint.opacity(palette.dark ? 0.18 : 0.11),
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
            )
            .accessibilityLabel(orbisBotEngineDisplayName(kind))
    }
}

struct OrbisBotEnginePicker: View {
    let options: [BotEngineOptionUi]
    @Binding var selectedKind: String
    var disabled: Bool = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    private var resolvedOptions: [BotEngineOptionUi] {
        options.isEmpty ? defaultBotEngineOptions : options
    }

    private var selectedOption: BotEngineOptionUi? {
        resolvedOptions.first(where: { $0.kind == selectedKind })
    }

    private var selectedLabel: String {
        selectedOption?.label ?? orbisBotEngineDisplayName(selectedKind)
    }

    private var selectedUnavailableReason: String? {
        guard let selectedOption, !selectedOption.ready, let reason = selectedOption.reason, !reason.isEmpty else {
            return nil
        }
        return L10n.tr(reason)
    }

    private func engineColor(_ kind: String, palette: OrbisPalette) -> Color {
        kind == "orbis" ? palette.accent : palette.agent(kind)
    }

    private func engineButtons(_ items: [BotEngineOptionUi], palette: OrbisPalette) -> some View {
        HStack(spacing: 4) {
            ForEach(items) { option in
                let chosen = selectedKind == option.kind
                let available = option.ready
                let blocked = disabled || (!available && !chosen)
                OrbisMotionButton {
                    guard !blocked, selectedKind != option.kind else { return }
                    OrbisHaptics.selectionChanged()
                    selectedKind = option.kind
                } label: {
                    Group {
                        if option.kind == "orbis" {
                            OrbisBotGlyph(filled: true, size: 18)
                                .foregroundStyle(chosen && available ? palette.accent : palette.faint)
                        } else {
                            AgentEmblem(kind: option.kind, size: 20, recessed: false)
                                .saturation(chosen && available ? 1 : 0)
                        }
                    }
                    .opacity(chosen ? (available ? 1 : 0.6) : (available ? 0.4 : 0.25))
                    .frame(width: 36, height: 36)
                    .neuSurface(inset: chosen, radius: 18, intensity: chosen ? 0.4 : 0, concentric: false)
                    .frame(width: 48, height: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(blocked)
                .accessibilityLabel(
                    !available && !(option.reason ?? "").isEmpty
                        ? "\(option.label)，\(L10n.tr(option.reason!))"
                        : option.label
                )
                .accessibilityIdentifier("orbis-bot-engine-\(option.kind)")
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let selectedUnavailable = selectedOption?.ready == false
        let nameView = Text(selectedLabel)
            .font(.orbisLabel(.semibold))
            .foregroundStyle(selectedUnavailable ? palette.secondary : engineColor(selectedKind, palette: palette))
            .lineLimit(1)
        VStack(alignment: .leading, spacing: 6) {
            Text(L10n.tr("驱动底座"))
                .font(.orbisCaption(.semibold))
                .foregroundStyle(palette.secondary)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 4) {
                    engineButtons(resolvedOptions, palette: palette)
                    Spacer(minLength: 4)
                    nameView
                }
                VStack(alignment: .leading, spacing: 4) {
                    engineButtons(Array(resolvedOptions.prefix(5)), palette: palette)
                    if resolvedOptions.count > 5 {
                        engineButtons(Array(resolvedOptions.dropFirst(5)), palette: palette)
                    }
                    nameView.frame(maxWidth: .infinity, alignment: .trailing)
                }
            }

            if let reason = selectedUnavailableReason {
                Text(reason)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// Unified overflow menu in the Bot top bar: consolidates Bot Settings, Shared Workspace,
/// History, Downloads, and Refresh so the header stays calm (Menu + Identity on left, More + Workbench on right).
private struct BotChatMenu: View {
    let store: OrbisStore
    let model: ChatScreenModel?
    let actions: ChatSessionActions?
    let onOpenSettings: () -> Void
    let onDownloads: () -> Void
    var onHistory: (() -> Void)? = nil
    var onRemoteDesktop: (() -> Void)? = nil
    @Environment(\.sharedWorkspacePresentation) private var workspace
    @Environment(\.downloadFlight) private var downloadFlight
    @State private var historyOpen = false

    var body: some View {
        let secured = store.connection == .secured
        let button = OrbisMenuIconButton(symbol: "ellipsis", label: L10n.tr("更多操作")) {
            var items: [OrbisMenuItem] = [
                OrbisMenuItem(title: L10n.tr("Bot 设置"), symbol: "slider.horizontal.3",
                              disabled: !secured, identifier: "orbis-bot-settings") {
                    onOpenSettings()
                }
            ]
            if store.canOpenRemoteDesktop, let onRemoteDesktop {
                items.append(OrbisMenuItem(title: L10n.tr("远程桌面"), symbol: "desktopcomputer",
                                           identifier: "orbis-bot-remote-desktop-menu") {
                    onRemoteDesktop()
                })
            }
            if let workspace, store.activeConnection.supportsSharedWorkspace {
                items.append(OrbisMenuItem(title: L10n.tr("工作区"), symbol: "folder",
                                           checked: workspace.isOpen, disabled: !secured,
                                           identifier: "orbis-bot-workspace-btn") {
                    guard store.activeConnection.supportsSharedWorkspace, secured else { return }
                    if let actions, !actions.isCurrent { return }
                    workspace.toggle()
                })
            }
            if model != nil, let actions {
                items.append(OrbisMenuItem(title: L10n.tr("会话历史"), symbol: "clock.arrow.circlepath",
                                           identifier: "bot-chat-history") {
                    guard actions.isCurrent else { return }
                    // ADR-0115 Phase 5: unlock full history tree when the backend profile advertises /tree.
                    let hasHistoryTree = actions.connection.commands[actions.runtimeId]?.contains(where: { $0.name == "tree" }) == true
                    if hasHistoryTree, let onHistory {
                        onHistory()
                    } else {
                        historyOpen = true
                    }
                })
            }
            if store.selectedHostId != nil {
                items.append(OrbisMenuItem(title: L10n.tr("下载"), symbol: "arrow.down.to.line", identifier: "chat-downloads") {
                    if let actions, !actions.isCurrent { return }
                    onDownloads()
                })
            }
            if let actions {
                items.append(OrbisMenuItem(title: L10n.tr("刷新会话"), symbol: "arrow.clockwise",
                                           disabled: !secured, identifier: "bot-chat-refresh") {
                    guard actions.isCurrent else { return }
                    actions.connection.refreshHostBot()
                    actions.refresh()
                })
            }
            return items
        }
        .accessibilityIdentifier("bot-chat-menu")
        .orbisBottomSheet(isPresented: $historyOpen) {
            if let model, let actions {
                BotTranscriptHistory(model: model, actions: actions, close: { historyOpen = false })
                    .orbisSheet([.medium, .large])
            }
        }
        if let downloadFlight { button.downloadFlightTarget(downloadFlight) } else { button }
    }
}

private struct BotTranscriptHistory: View {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    let close: () -> Void
    @State private var query = ""
    @Environment(\.colorScheme) private var scheme
    @FocusState private var focused: Bool

    var body: some View {
        let state = model.transcript
        let entries = BotHistoryEntry.entries(in: state.transcript, matching: query)
        let palette = OrbisPalette(scheme)
        VStack(spacing: 12) {
            OrbisPageHeader(title: L10n.tr("会话历史"), back: close) {}
            HStack(spacing: 10) {
                OrbisActionSymbol(systemName: "magnifyingglass").foregroundStyle(palette.secondary)
                TextField(L10n.tr("搜索消息"), text: $query)
                    .autocorrectionDisabled().textInputAutocapitalization(.never).focused($focused)
                    .accessibilityIdentifier("bot-history-search")
                if !query.isEmpty {
                    OrbisIconButton(symbol: "xmark", label: L10n.tr("清除搜索"), size: 28) { query = "" }
                }
            }.padding(.horizontal, 14).frame(minHeight: 52).orbisField(focused: focused).padding(.horizontal, 16)
            ScrollView {
                LazyVStack(spacing: 10) {
                    ForEach(entries) { entry in
                        OrbisMotionButton {
                            guard actions.isCurrent, model.transcript.target == actions.target,
                                  model.transcript.transcript.rowIndex[entry.id] != nil else { return }
                            focused = false
                            close()
                            let viewport = model.viewport
                            viewport.update { $0.locateQuestion(entry.id, bottomDistance: viewport.bottomDistance) }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(entry.isUser ? L10n.tr("你的消息") : (actions.connection.botSnapshot?.name ?? "Orbis Bot"))
                                    .font(.orbisCaption(.medium)).foregroundStyle(palette.secondary)
                                Text(verbatim: entry.text).font(.orbisBody()).lineLimit(3).foregroundStyle(palette.text)
                            }.multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                        }.buttonStyle(NeuButtonStyle()).accessibilityIdentifier("bot-history-row-\(entry.id)")
                    }
                    if entries.isEmpty && !state.syncing && !state.historyLoading {
                        Text(L10n.tr("没有匹配的消息")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                    }
                    if state.syncing || state.historyLoading || model.viewport.awaitingOlderPage {
                        ProgressView(L10n.tr("读取中…"))
                    } else if let error = state.historyError {
                        OrbisNotice(text: error, error: true)
                        OrbisTextButton(title: L10n.tr("重试")) {
                            if state.hasOlder { loadEarlier(retrying: true) } else { actions.refresh() }
                        }
                    } else if state.hasOlder {
                        OrbisTextButton(title: L10n.tr("更早的消息")) { loadEarlier(retrying: false) }
                            .disabled(!state.canSend && !state.cached)
                    }
                }.padding(16)
            }.scrollDismissesKeyboard(.interactively)
        }.background(palette.base)
    }

    private func loadEarlier(retrying: Bool) {
        guard actions.isCurrent, model.viewport.canLoadHistory(retrying: retrying), actions.loadOlderHistory() else { return }
        model.viewport.acceptedHistory()
        OrbisHaptics.commit()
    }
}

struct OrbisBotTopBar: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    @State private var switcherSheetOpen = false
    @State private var createSheetOpen = false
    @State private var modelConfigOpen = false
    @Environment(\.sharedWorkspacePresentation) private var workspace
    let runtime: RuntimeSummary?
    let onOpenSettings: () -> Void
    var onOpenDrawer: (() -> Void)? = nil
    var showDrawerButton: Bool = false
    let onOpenWorkbench: () -> Void
    let onDownloads: () -> Void
    var onHistory: (() -> Void)? = nil
    var onRemoteDesktop: (() -> Void)? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance


    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let board = snap?.workbench
        let personal = (board?.personalCount ?? 0) > 0
        let count = board?.hintCount ?? 0
        let effectiveStatus: String = {
            if personal { return "needs_you" }
            if (board?.runningCount ?? 0) > 0 || (snap?.enabled != false && (snap?.status == "running" || runtime?.status == "running")) { return "running" }
            if snap?.enabled == false { return "offline" }
            return runtime?.status ?? (snap?.status == "needs_you" ? "idle" : snap?.status) ?? "idle"
        }()
        let canSwitchBots = snap != nil && !(snap?.bots.isEmpty ?? true)
        let useInlineSwitcher = onOpenDrawer == nil && canSwitchBots
        let otherBotNeedsAttention = snap?.bots.contains(where: { $0.id != snap?.botId && $0.needsYouCount > 0 }) == true
        let normalRunningCount = store.runtimes.filter { !isBotOwnedRuntime($0, snapshot: snap) && $0.status == "running" }.count
        let drawerWarningBadge = otherBotNeedsAttention || updates.availableUpdate != nil
        let drawerActiveBadge = !drawerWarningBadge && normalRunningCount > 0
        let modelPresentation = runtime != nil ? store.chatScreens.header.modelPresentation : nil
        let engineWarning: Bool = {
            guard let snap else { return false }
            if snap.engineKind == "orbis" { return !snap.modelReady }
            return orbisBotEngineUnavailableReason(snap) != nil
        }()
        let subtitleModel: String? = {
            let modelAvailable = snap.map {
                $0.engineKind == "orbis" ? $0.modelReady : (orbisBotEngineUnavailableReason($0) == nil)
            } ?? true
            let m = modelPresentation?.model ?? (modelAvailable ? snap?.modelLabel : nil)
            let parts = [m, modelPresentation?.thinking].compactMap { $0 }.filter { !$0.isEmpty }
            return parts.isEmpty ? nil : parts.joined(separator: "  ")
        }()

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
            HStack(spacing: 10) {
                if useInlineSwitcher {
                    Button {
                        switcherSheetOpen = true
                    } label: {
                        ZStack {
                            OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: effectiveStatus, size: 34, showStatusDot: false, ringColor: palette.lift)
                                .frame(width: 42, height: 42)
                                .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.45)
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
                    OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: effectiveStatus, size: 34, showStatusDot: false, ringColor: palette.base)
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
                        HStack(spacing: 4) {
                            if let engineKind = snap?.engineKind, engineKind != "orbis" {
                                AgentEmblem(kind: engineKind, size: 13, recessed: false)
                                    .fixedSize()
                                    .accessibilityLabel(orbisBotEngineDisplayName(engineKind))
                                    .accessibilityIdentifier("orbis-bot-engine-badge")
                            } else {
                                OrbisBotStatusDot(status: effectiveStatus, palette: palette)
                                    .scaleEffect(0.75)
                                    .frame(width: 12, height: 12)
                            }
                            Text({
                                let statusText = orbisBotStatusSummary(snap)
                                let scope = formatBotProjectScope(snap?.projectDirs ?? [])
                                let hasModel = !(subtitleModel ?? "").isEmpty
                                let base: String
                                if let runtime, runtime.presentationStatus == "compacting" {
                                    base = runtime.presentationTitle
                                } else if let scope, !scope.isEmpty {
                                    base = hasModel ? scope : "\(scope)  \(statusText)"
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
                                .foregroundStyle((personal || engineWarning) ? palette.warning : palette.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .layoutPriority(1)
                        }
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
            let liveActions = runtime.flatMap { store.chatScreens.actions.runtimeId == $0.runtimeId ? store.chatScreens.actions : nil }
            HStack(spacing: 6) {
                if store.canOpenRemoteDesktop, let onRemoteDesktop {
                    OrbisRemoteDesktopIconButton(label: L10n.tr("远程桌面"), action: onRemoteDesktop)
                        .accessibilityIdentifier("orbis-bot-remote-desktop")
                }
                ZStack(alignment: .topTrailing) {
                    let activeTint: Color? = personal ? palette.warning : (count > 0 ? palette.accent : nil)
                    OrbisIconButton(symbol: "square.grid.2x2", label: L10n.tr("打开工作台"), tint: activeTint, action: onOpenWorkbench)
                        .accessibilityValue(count == 0 ? "" : (personal ? L10n.tr("{0} 项待确认", count) : L10n.tr("工作台 任务 {0} 项", count)))
                        .accessibilityIdentifier("orbis-bot-workbench-entry")
                    if count > 0 {
                        let tint = personal ? palette.warning : palette.accent
                        let badgeText = count > 99 ? "99+" : String(count)
                        let badgeHeight: CGFloat = 20
                        OrbisMotionText(badgeText)
                            .font(.orbisCaption(.semibold).monospacedDigit())
                            .padding(.horizontal, badgeText.count <= 1 ? 0 : orbisCapsuleTextPadding(height: badgeHeight))
                            .frame(minWidth: badgeHeight, minHeight: badgeHeight)
                            .foregroundStyle(tint)
                            .background(tint.opacity(0.14), in: Capsule())
                            .background(palette.lift, in: Capsule())
                            .offset(x: 3, y: -3)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                            .transition(.scale(scale: 0.72).combined(with: .opacity))
                    }
                }
                .animation(InteractionMotion.state, value: count > 0)
                BotChatMenu(
                    store: store,
                    model: liveActions != nil ? store.chatScreens : nil,
                    actions: liveActions,
                    onOpenSettings: onOpenSettings,
                    onDownloads: onDownloads,
                    onHistory: onHistory,
                    onRemoteDesktop: onRemoteDesktop
                )
            }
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
                        let board = selected ? snap?.workbench : nil
                        let pending = board?.needsYouCount ?? item.needsYouCount
                        let running = board?.runningCount ?? item.runningCount
                        let itemSt = pending > 0 ? "needs_you" : (running > 0 || (item.enabled && item.status == "running") ? "running" : (!item.enabled ? "offline" : "idle"))
                        let itemSummary: String = {
                            if pending > 0 { return L10n.tr("{0} 项待确认", pending) }
                            if running > 0 { return L10n.tr("{0} 项进行中", running) }
                            if !item.enabled { return L10n.tr("已停用") }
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
                                    HStack(spacing: 6) {
                                        Text(item.name)
                                            .font(.orbisBody(selected ? .semibold : .medium))
                                            .foregroundStyle(selected ? palette.accent : palette.text)
                                            .lineLimit(1)
                                        if item.engineKind != "orbis" {
                                            OrbisBotEngineBadge(kind: item.engineKind, palette: palette)
                                                .fixedSize(horizontal: true, vertical: false)
                                        }
                                    }
                                    Text(itemSummary)
                                        .font(.orbisCaption())
                                        .foregroundStyle(pending > 0 ? palette.warning : palette.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                if pending > 0 {
                                    BotCountCapsuleBadge(
                                        text: "\(pending)",
                                        tint: palette.warning,
                                        background: palette.warning.opacity(0.15)
                                    )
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
                            .background {
                                if selected {
                                    Color.clear.neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.45)
                                }
                            }
                            .contentShape(Rectangle())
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
                Text(selectedDirs.isEmpty ? L10n.tr("负责目录") : L10n.tr("负责目录 ({0})", "\(selectedDirs.count)"))
                    .font(.orbisCaption(.semibold))
                    .monospacedDigit()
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
                Text(isDefaultBot ? L10n.tr("全部工作区") : L10n.tr("尚未选择目录"))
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
                        .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.34)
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
                            let chipHeight: CGFloat = 36
                            Button {
                                toggleDir(dir)
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "plus")
                                        .font(.system(size: 12, weight: .semibold))
                                    Text(base)
                                        .font(.orbisCaption(.medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(palette.secondary)
                                .padding(.leading, orbisCapsuleIconPadding(height: chipHeight, glyphSize: 12))
                                .padding(.trailing, orbisCapsuleTextPadding(height: chipHeight))
                                .offset(x: orbisCapsuleOpticalShift(height: chipHeight, hasLeadingGlyph: true, hasTrailingGlyph: false))
                                .frame(height: chipHeight)
                                .neuSurface(inset: false, radius: chipHeight / 2, intensity: 0.32)
                                .frame(minHeight: 48)
                                .contentShape(Rectangle())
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
    var onCreated: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var name = ""
    @State private var selectedAvatarId = "rocket"
    @State private var selectedProjectDirs: [String] = []
    @State private var selectedEngineKind = "orbis"

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                OrbisBotCharacterAvatar(avatarId: selectedAvatarId, size: 46, animated: true)
                Text(trimmedName.isEmpty ? L10n.tr("新建项目 Bot") : trimmedName)
                    .font(.orbisTitle())
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismiss() }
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

                    OrbisBotEnginePicker(
                        options: store.botSnapshot?.availableEngines ?? defaultBotEngineOptions,
                        selectedKind: $selectedEngineKind,
                        disabled: store.connection != .secured || store.botBusy
                    )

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

            let createDisabled = store.connection != .secured || store.botBusy || selectedProjectDirs.isEmpty
            Button {
                guard store.connection == .secured, !store.botBusy, !selectedProjectDirs.isEmpty else { return }
                store.createHostBot(
                    name: trimmedName.isEmpty ? nil : trimmedName,
                    avatarId: selectedAvatarId,
                    projectDirs: selectedProjectDirs,
                    engineKind: selectedEngineKind
                )
                dismiss()
                onCreated?()
            } label: {
                Text(L10n.tr("创建项目 Bot"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(createDisabled ? palette.secondary : palette.accent)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
            }
            .buttonStyle(.plain)
            .disabled(createDisabled)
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
                let pillHeight: CGFloat = 30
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
                .padding(.leading, active ? orbisCapsuleIconPadding(height: pillHeight, glyphSize: 14) : 6)
                .padding(.trailing, active ? orbisCapsuleIconPadding(height: pillHeight, glyphSize: 10) : 6)
                .frame(height: pillHeight)
                .background(active ? palette.accentSoft : Color.clear, in: Capsule())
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
                            .background(RoundedRectangle(cornerRadius: orbisConcentricRadius(outer: OrbisRadius.control, inset: 10, min: 8), style: .continuous).fill(palette.accentSoft))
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
                    .neuSurface(inset: active, radius: OrbisRadius.control, intensity: active ? 0.45 : 0.35)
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

private func workbenchProgress(_ card: BotWorkbenchGroup) -> String {
    let group = card.group
    if card.status == "draft" { return L10n.tr("草案待确认，零 Token 预览") }
    func stage(_ node: BotCollabNodeUi) -> String {
        let status = node.status == "completed" && node.verdict == "request_changes" ? "rejected" : node.status
        let label = status == "running" && node.role == "reviewer" ? L10n.tr("审查中") : collabNodeStatusDisplayName(status)
        return AgentCatalog.botDisplayName(for: node.agentKind) + " " + label
    }
    var parts: [String] = []
    if group.currentRound > 1 { parts.append(L10n.tr("第 {0} 轮", group.currentRound)) }
    let sequence = card.sequence
    if card.status == "needs_you", let pending = card.members.first(where: { $0.status == "needs_you" }) {
        parts.append(AgentCatalog.botDisplayName(for: pending.agentKind) + " " + L10n.tr("待确认"))
    } else if card.status != "running" {
        if card.status == "needs_you" && group.nodes.contains(where: { $0.verdict == "request_changes" }) {
            parts.append(L10n.tr("已驳回"))
        }
        parts.append(collabNodeStatusDisplayName(card.status))
    } else if !sequence.isEmpty {
        parts.append(sequence.map(stage).joined(separator: " → "))
    } else {
        let active = group.nodes.filter { $0.status == "running" || $0.status == "rejected" || $0.verdict == "request_changes" }
        parts.append(active.isEmpty ? collabNodeStatusDisplayName(card.status) : active.prefix(2).map(stage).joined(separator: " + "))
    }
    return parts.joined(separator: "  ")
}

@MainActor
extension OrbisStore {
    func workbenchTarget(runtimeId: String?, sessionId: String?) -> WorkbenchTarget? {
        WorkbenchTarget.resolve(runtimeId: runtimeId, sessionId: sessionId, runtimes: runtimes,
                                secured: connection == .secured, cached: activeConnection.cachedSessionIds)
    }
}

struct WorkbenchCardActions {
    let active: Bool
    let target: WorkbenchCloseTarget
    let selecting: Bool
    let selected: Bool
    let toggle: () -> Void
    let close: () -> Bool
}

/// The phone pager and the vertical list both own native pans. Decide before
/// either scroll view begins, and only take an initially leftward card drag.
/// Observe from the scroll view, not a hit-test overlay covering the buttons.
struct ExternalWorkbenchSwipeActions {
    let runtimeId: String
    let enabled: Bool
    let selecting: Bool
    let closeLabel: String
    let releaseLabel: String
    let close: () -> Bool
}

private struct WorkbenchCardGestures: UIViewRepresentable {
    let enabled: Bool
    var allowHold: Bool = true
    let hold: (UIGestureRecognizer.State) -> Void
    let drag: (CardCloseSwipe, UIGestureRecognizer.State) -> Void

    func makeUIView(context: Context) -> Anchor { Anchor() }
    func updateUIView(_ view: Anchor, context: Context) { view.actions = self }
    static func dismantleUIView(_ view: Anchor, coordinator: ()) { view.detach() }

    final class Anchor: UIView, UIGestureRecognizerDelegate {
        var actions: WorkbenchCardGestures?
        private lazy var pan = UIPanGestureRecognizer(target: self, action: #selector(panned))
        private lazy var hold = UILongPressGestureRecognizer(target: self, action: #selector(held))
        private let simultaneous = NSHashTable<UIGestureRecognizer>.weakObjects()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            detach()
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor, !(view is UIScrollView) { ancestor = view.superview }
            pan.delegate = self
            ancestor?.addGestureRecognizer(pan)
            if actions?.allowHold != false {
                hold.delegate = self
                ancestor?.addGestureRecognizer(hold)
            }
        }

        func detach() {
            simultaneous.removeAllObjects()
            pan.view?.removeGestureRecognizer(pan)
            hold.view?.removeGestureRecognizer(hold)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            actions?.enabled == true && bounds.contains(touch.location(in: self))
        }

        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard actions?.enabled == true else { return false }
            if gestureRecognizer === hold { return actions?.allowHold != false }
            let delta = pan.translation(in: window)
            return CardCloseSwipe.starts(horizontal: delta.x, vertical: delta.y)
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
            recognizer === pan && other === (other.view as? UIScrollView)?.panGestureRecognizer
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
            guard gestureRecognizer === hold, !(otherGestureRecognizer is UIPanGestureRecognizer) else { return false }
            simultaneous.add(otherGestureRecognizer)
            return true
        }

        @objc private func held() {
            if hold.state == .began {
                for other in simultaneous.allObjects where other !== hold && other !== pan {
                    if other.state == .possible || other.state == .began || other.state == .changed {
                        other.isEnabled = false
                        other.isEnabled = true
                    }
                }
                simultaneous.removeAllObjects()
            } else if hold.state == .ended || hold.state == .cancelled || hold.state == .failed {
                simultaneous.removeAllObjects()
            }
            actions?.hold(hold.state)
        }

        @objc private func panned() {
            actions?.drag(CardCloseSwipe(width: bounds.width, horizontal: pan.translation(in: window).x), pan.state)
        }
    }
}

private struct WorkbenchCardSwipe: ViewModifier {
    let actions: WorkbenchCardActions
    @Binding var tracking: Bool
    @Environment(\.orbisReduceMotion) private var reduced
    @State private var swipe = CardCloseSwipe(width: 0, horizontal: 0)
    @State private var armed = false

    func body(content: Content) -> some View {
        content.allowsHitTesting(!tracking).offset(x: swipe.offset)
            .background {
                if swipe.horizontal < 0 {
                    CardCloseReveal(swipe: swipe, armed: armed,
                                    releaseLabel: actions.target.kind == .stop ? L10n.tr("松手确认") : L10n.tr("松手关闭"))
                }
            }
            .background(WorkbenchCardGestures(enabled: actions.active && !actions.selecting, hold: hold, drag: drag))
            .onChange(of: actions.active) { _, active in
                if !active {
                    tracking = false
                    armed = false
                    swipe = CardCloseSwipe(width: 0, horizontal: 0)
                }
            }
    }

    private func hold(_ state: UIGestureRecognizer.State) {
        if state == .began {
            tracking = true
            actions.toggle()
        } else if state != .changed {
            // Keep the original button (including any nested control) inert through touch-up.
            DispatchQueue.main.async { tracking = false }
        }
    }

    private func drag(_ value: CardCloseSwipe, _ state: UIGestureRecognizer.State) {
        if state == .began || state == .changed {
            tracking = true
            let next = value.armed(previously: armed)
            if next && !armed { OrbisHaptics.commit() }
            armed = next
            swipe = value
        } else {
            DispatchQueue.main.async { tracking = false }
            let committed = state == .ended && !actions.selecting && value.commits(wasArmed: armed) && actions.close()
            armed = false
            // Match the removal transition instead of springing back against it.
            let animation = committed ? (reduced ? nil : InteractionMotion.dismiss) : CardCloseReveal.rebound(reduced)
            withAnimation(animation) { swipe = CardCloseSwipe(width: 0, horizontal: 0) }
        }
    }
}

/// Keep the full-size origin button behind the content, not around other buttons.
/// Disclosure, approval and tracking remain independent controls; scrolling cancels a press.
private struct ExternalWorkbenchCardSwipe: ViewModifier {
    let actions: ExternalWorkbenchSwipeActions
    @Binding var tracking: Bool
    @Environment(\.orbisReduceMotion) private var reduced
    @State private var swipe = CardCloseSwipe(width: 0, horizontal: 0)
    @State private var armed = false

    func body(content: Content) -> some View {
        content.allowsHitTesting(!tracking).offset(x: swipe.offset)
            .background {
                if swipe.horizontal < 0 {
                    CardCloseReveal(swipe: swipe, armed: armed,
                                    closeLabel: actions.closeLabel, releaseLabel: actions.releaseLabel)
                }
            }
            .background(WorkbenchCardGestures(enabled: actions.enabled && !actions.selecting, allowHold: false, hold: { _ in }, drag: drag))
            .onChange(of: actions.enabled) { _, enabled in
                if !enabled {
                    tracking = false
                    armed = false
                    swipe = CardCloseSwipe(width: 0, horizontal: 0)
                }
            }
    }

    private func drag(_ value: CardCloseSwipe, _ state: UIGestureRecognizer.State) {
        if state == .began || state == .changed {
            tracking = true
            let next = value.armed(previously: armed)
            if next && !armed { OrbisHaptics.commit() }
            armed = next
            swipe = value
        } else {
            DispatchQueue.main.async { tracking = false }
            let committed = state == .ended && !actions.selecting && value.commits(wasArmed: armed) && actions.close()
            armed = false
            let animation = committed ? (reduced ? nil : InteractionMotion.dismiss) : CardCloseReveal.rebound(reduced)
            withAnimation(animation) { swipe = CardCloseSwipe(width: 0, horizontal: 0) }
        }
    }
}

struct WorkbenchCard: ViewModifier {
    let title: String
    let identifier: String
    let open: (() -> Void)?
    var actions: WorkbenchCardActions? = nil
    var externalSwipe: ExternalWorkbenchSwipeActions? = nil
    @Environment(\.orbisSurface) private var parent
    @State private var tracking = false

    func body(content: Content) -> some View {
        if let actions {
            card(content)
                .modifier(WorkbenchCardSwipe(actions: actions, tracking: $tracking))
                .id(actions.target)
                .transition(.asymmetric(insertion: .opacity, removal: .move(edge: .leading).combined(with: .opacity)))
        } else if let externalSwipe {
            card(content)
                .modifier(ExternalWorkbenchCardSwipe(actions: externalSwipe, tracking: $tracking))
                .id(externalSwipe.runtimeId)
                .transition(.asymmetric(insertion: .opacity, removal: .move(edge: .leading).combined(with: .opacity)))
        } else {
            card(content)
        }
    }

    @ViewBuilder private func card(_ content: Content) -> some View {
        let padding = OrbisRadius.cardPadding + 4
        let selecting = actions?.selecting == true
        let selected = actions?.selected == true
        let body = HStack(spacing: 10) {
            content.frame(maxWidth: .infinity, alignment: .leading)
                .allowsHitTesting(!selecting).accessibilityHidden(selecting)
            if actions != nil { OrbisSelectionIndicator(selected: selected, selecting: selecting) }
        }
        if let tap = selecting ? actions?.toggle : open {
            body.padding(padding)
                .orbisNested(layer: min(3, (parent?.layer ?? 0) + 1),
                             innerRadius: max(0, (parent?.innerRadius ?? OrbisRadius.card) - padding))
                .background {
                    Button(action: { guard !tracking else { return }; tap() }) { Color.clear }
                        .buttonStyle(OrbisSelectionButtonStyle(selected: selected, selecting: selecting))
                        .accessibilityLabel(title)
                        .accessibilityHint(selecting ? L10n.tr("选择卡片") : L10n.tr("打开原会话"))
                        .accessibilityIdentifier(identifier)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityActions { cardActions }
                }
        } else {
            body.neuSurface(radius: OrbisRadius.card, padding: padding)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier(identifier)
                .accessibilityActions { cardActions }
        }
    }

    @ViewBuilder private var cardActions: some View {
        if let actions, !actions.selecting {
            Button(L10n.tr("选择卡片"), action: actions.toggle)
            Button(L10n.tr("关闭")) { _ = actions.close() }
        } else if let externalSwipe, externalSwipe.enabled, !externalSwipe.selecting {
            Button(externalSwipe.closeLabel) { _ = externalSwipe.close() }
        }
    }
}

/// Full-page management surface. One scroll owner for decisions, cards and the archive.
struct OrbisBotLiveWorkbench: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    let onOpenExternalSession: (BotDeskSessionUi) -> Void
    let onReturn: () -> Void
    var onRemoteDesktop: (() -> Void)? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var expandedGroups: Set<String> = []
    @State private var activeCollabGroupId: String?

    let active: Bool
    let hostId: String?
    let botId: String?
    @EnvironmentObject private var overlay: OrbisOverlay
    @State private var selected: Set<WorkbenchCloseTarget> = []
    @State private var confirmation: (id: UUID, plan: WorkbenchClosePlan)?
    @State private var archiveExpanded = false
    private var selecting: Bool { !selected.isEmpty }

    private func actions(_ target: WorkbenchCloseTarget) -> WorkbenchCardActions {
        WorkbenchCardActions(active: active, target: target, selecting: selecting, selected: selected.contains(target), toggle: {
            if selecting { OrbisHaptics.selectionChanged() } else { OrbisHaptics.beginSelection() }
            if !selected.insert(target).inserted { selected.remove(target) }
        }, close: { close([target]) })
    }

    @discardableResult
    private func close(_ targets: Set<WorkbenchCloseTarget>) -> Bool {
        guard active, let hostId, let botId else { return false }
        let plan = WorkbenchClosePlan(hostId: hostId, botId: botId, targets: targets)
        if plan.needsConfirmation {
            confirm(plan, title: L10n.tr("关闭工作台卡片？"),
                    message: L10n.tr("将停止其中仍在运行或等待处理的任务。跟踪的会话只取消跟踪，历史记录和代码会保留。"),
                    action: L10n.tr("停止并关闭")) {
                if store.closeWorkbenchCards(plan, confirmed: true) { selected.subtract(plan.targets) }
            }
            return false
        }
        guard store.closeWorkbenchCards(plan) else { return false }
        selected.subtract(targets)
        return true
    }

    @discardableResult
    private func closeExternalRuntime(_ runtimeId: String) -> Bool {
        guard active, !selecting, let hostId, store.selectedHostId == hostId,
              store.connection == .secured, store.activeConnection.canCloseRuntime(runtimeId) else { return false }
        let connection = store.activeConnection
        let plan = connection.closePlan([runtimeId])
        guard !plan.entries.isEmpty else { return false }
        if plan.requiresConfirmation {
            overlay.confirmRuntimeClose(plan) {
                guard store.selectedHostId == hostId, store.activeConnection === connection else { return }
                let targets = Set(plan.entries.map(\.target.runtimeId))
                _ = store.closeRuntimes(hostId: hostId, runtimeIds: targets, plan: plan, confirmed: true)
            }
            return false
        }
        return !store.closeRuntimes(hostId: hostId, runtimeIds: [runtimeId], plan: plan, confirmed: false).isEmpty
    }

    private func externalSwipeActions(_ ext: BotDeskSessionUi) -> ExternalWorkbenchSwipeActions {
        let connection = store.activeConnection
        let canClose = active && !selecting && store.connection == .secured && connection.canCloseRuntime(ext.runtimeId)
        let viewOnly = AgentCatalog.viewOnlyCloseKinds.contains(ext.agentKind)
        let needsReview = connection.closeImpact(ext.runtimeId)?.needsConfirmation == true
        let closeLabel = viewOnly ? L10n.tr("退出视图") : L10n.tr("关闭")
        let releaseLabel = needsReview ? L10n.tr("松手确认") : (viewOnly ? L10n.tr("松手退出") : L10n.tr("松手关闭"))
        return ExternalWorkbenchSwipeActions(
            runtimeId: ext.runtimeId,
            enabled: canClose,
            selecting: selecting,
            closeLabel: closeLabel,
            releaseLabel: releaseLabel,
            close: { closeExternalRuntime(ext.runtimeId) }
        )
    }

    private func confirm(_ plan: WorkbenchClosePlan, title: String, message: String, action: String,
                         perform: @escaping () -> Void) {
        overlay.showDialog(title, message: message, actions: [
            OrbisDialogAction(title: L10n.tr("取消"), role: .cancel) { confirmation = nil },
            OrbisDialogAction(title: action, role: .destructive) {
                guard confirmation?.plan == plan else { return }
                confirmation = nil
                perform()
            },
        ])
        if let id = overlay.dialog?.id { confirmation = (id, plan) }
    }

    // The existing inline Stop still stops without dismissing the card.
    private func stopWorker(_ item: BotDispatchItemUi) {
        guard let hostId, let botId else { return }
        let target = WorkbenchCloseTarget(item)
        let plan = WorkbenchClosePlan(hostId: hostId, botId: botId, targets: [target])
        confirm(plan, title: L10n.tr("停止"), message: item.title, action: L10n.tr("停止")) {
            guard store.selectedHostId == hostId, store.activeConnection.selectedBotId == botId,
                  store.botSnapshot?.workbenchCloseTargets.contains(target) == true else { return }
            store.controlHostBot(action: "stop_worker", itemId: item.id)
        }
    }

    private func reconcile(_ available: Set<WorkbenchCloseTarget>) {
        selected.formIntersection(available)
        if let pending = confirmation, !pending.plan.targets.isSubset(of: available) {
            if pending.id == overlay.dialog?.id { overlay.dismissDialog() }
            confirmation = nil
        }
    }

    private func header(_ board: BotWorkbench, external: Int, palette: OrbisPalette) -> some View {
        OrbisHeader {
            if selecting {
                OrbisIconButton(symbol: "xmark", label: L10n.tr("退出多选")) { selected = [] }
            } else {
                OrbisIconButton(symbol: "chevron.left", label: L10n.tr("返回聊天"), action: onReturn)
                    .accessibilityIdentifier("orbis-bot-workbench-return")
            }
        } title: {
            if selecting {
                OrbisMotionText(L10n.tr("已选择 {0} 项", selected.count)).font(.orbisTitle())
            } else {
                Text(L10n.tr("工作台")).font(.orbisTitle()).accessibilityAddTraits(.isHeader)
            }
        } trailing: {
            OrbisSelectionToolbar(selecting: selecting) { _ in
                if store.canOpenRemoteDesktop, let onRemoteDesktop {
                    OrbisRemoteDesktopIconButton(label: L10n.tr("远程桌面"), action: onRemoteDesktop)
                        .accessibilityIdentifier("orbis-bot-workbench-remote-desktop")
                } else {
                    EmptyView()
                }
            } selected: {
                Button(L10n.tr("关闭")) { close(selected) }
                    .font(.orbisLabel(.semibold)).foregroundStyle(palette.error)
                    .buttonStyle(NeuButtonStyle(padding: 12))
                    .accessibilityLabel(L10n.tr("关闭选中卡片"))
                    .disabled(store.connection != .secured)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-workbench-header")
    }

    @ViewBuilder
    private func workbenchMetricStrip(board: BotWorkbench, externalCount: Int, palette: OrbisPalette) -> some View {
        let dispatchedCount = board.items.count - board.watchedCount
        let segments: [(String, Color, Bool)] = {
            var list: [(String, Color, Bool)] = []
            if board.personalCount > 0 { list.append((L10n.tr("{0} 项待确认", board.personalCount), palette.warning, true)) }
            if board.runningCount > 0 { list.append((L10n.tr("{0} 项进行中", board.runningCount), palette.accent, true)) }
            if !board.groups.isEmpty { list.append((L10n.tr("{0} 个协作组", board.groups.count), palette.secondary, false)) }
            if dispatchedCount > 0 && board.runningCount == 0 { list.append((L10n.tr("{0} 项任务", dispatchedCount), palette.secondary, false)) }
            if board.watchedCount > 0 { list.append((L10n.tr("{0} 项跟踪", board.watchedCount), palette.secondary, false)) }
            if board.groups.isEmpty && board.items.isEmpty && externalCount > 0 {
                list.append((L10n.tr("电脑运行会话 {0} 个", externalCount), palette.secondary, false))
            }
            return list
        }()
        if !segments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                        HStack(spacing: 5) {
                            if seg.2 {
                                Circle()
                                    .fill(seg.1)
                                    .frame(width: 6, height: 6)
                            }
                            OrbisMotionText(seg.0)
                                .font(.orbisCaption(seg.2 ? .semibold : .medium).monospacedDigit())
                                .foregroundStyle(seg.1)
                        }
                    }
                }
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
            }
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let delegating = snap?.allowApprovalDelegation == true
        let closing = store.closingWorkbenchCards
        let board = BotWorkbench(items: (snap?.items ?? []).filter { !closing.contains(WorkbenchCloseTarget($0)) },
                                 groups: snap?.collabGroups ?? [], delegating: delegating)
        let records = (snap?.settledRecords ?? []).filter { !closing.contains(WorkbenchCloseTarget($0)) }
        let available = board.closeTargets(records: archiveExpanded ? Array(records.suffix(6)) : [])
        let runtimeIds = Set((snap?.items ?? []).compactMap(\.runtimeId))
        let closingRuntimes = store.activeConnection.closingRuntimeIds
        let external = (snap?.deskDigest?.externalSessions ?? []).filter {
            !$0.watched && !runtimeIds.contains($0.runtimeId) && !closingRuntimes.contains($0.runtimeId)
        }
        let sortedGroups = board.groups.sorted { $0.needsPersonalDecision(delegating: delegating) && !$1.needsPersonalDecision(delegating: delegating) }
        let activeItems = board.items.filter { $0.status == "running" || $0.status == "needs_you" }
            .sorted { $0.needsPersonalDecision(delegating: delegating) && !$1.needsPersonalDecision(delegating: delegating) }
        let finishedItems = board.items.filter { $0.status != "running" && $0.status != "needs_you" }
        let hasActiveWork = !sortedGroups.isEmpty || !activeItems.isEmpty
        let showSectionHeaders = hasActiveWork && !finishedItems.isEmpty

        VStack(spacing: 0) {
            header(board, external: external.count, palette: palette)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    OrbisBotDecisionDock(store: store, onOpenItem: onOpenItem,
                                         onInspectCollabGroup: { activeCollabGroupId = $0 })
                        .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
                    VStack(alignment: .leading, spacing: 12) {
                        if (snap == nil || (snap?.revision == 0 && board.hintCount == 0 && external.isEmpty)) && store.connection != .offline && (store.botError?.isEmpty != false) {
                            OrbisWorkbenchLoadingSkeleton()
                                .accessibilityIdentifier("orbis-bot-workbench-loading")
                        } else if board.hintCount == 0 && external.isEmpty {
                            VStack(spacing: 14) {
                                ZStack {
                                    Image(systemName: "square.grid.2x2")
                                        .font(.system(size: 26, weight: .light))
                                        .foregroundStyle(palette.secondary)
                                }
                                .frame(width: 64, height: 64)
                                .neuSurface(inset: true, radius: 32, intensity: 0.45)
                                Text(L10n.tr("暂无任务或跟踪会话"))
                                    .font(.orbisBody(.semibold))
                                    .foregroundStyle(palette.text)
                            }
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 68)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("orbis-bot-workbench-empty")
                        } else {
                            workbenchMetricStrip(board: board, externalCount: external.count, palette: palette)
                            if hasActiveWork {
                                if showSectionHeaders {
                                    Text(L10n.tr("进行中与协作"))
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(palette.secondary)
                                        .padding(.top, 2)
                                }
                                ForEach(activeItems.filter { $0.needsPersonalDecision(delegating: delegating) }) { item in
                                    workbenchItemRow(item, palette: palette)
                                }
                                ForEach(sortedGroups) { card in
                                    collabGroupCard(card, palette: palette)
                                }
                                ForEach(activeItems.filter { !$0.needsPersonalDecision(delegating: delegating) }) { item in
                                    workbenchItemRow(item, palette: palette)
                                }
                            }
                            if !finishedItems.isEmpty {
                                Text(L10n.tr("已完成与结果"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.top, hasActiveWork ? 6 : 0)
                                ForEach(finishedItems) { item in
                                    workbenchItemRow(item, palette: palette)
                                }
                            }
                            if !external.isEmpty {
                                Text(L10n.tr("电脑其他运行会话"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                    .padding(.top, 6)
                                ForEach(external) { ext in externalSessionRow(ext, palette: palette) }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    OrbisBotSettledArchiveBar(records: records, palette: palette, expanded: $archiveExpanded, actions: actions)
                }
                .animation(reduceMotion ? nil : InteractionMotion.dismiss, value: available)
                .animation(reduceMotion ? nil : InteractionMotion.dismiss, value: external.map(\.runtimeId))
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity).padding(.vertical, 12)
            }
            .accessibilityIdentifier("orbis-bot-task-strip")
        }
        .background(palette.base.ignoresSafeArea())
        .accessibilityAction(.escape) { if selecting { selected = [] } else { onReturn() } }
        .onChange(of: available) { _, targets in reconcile(targets) }
        .onChange(of: active) { _, visible in if !visible { reconcile([]) } }
        .onDisappear { reconcile([]) }
        .onChange(of: board.groups.map(\.id)) { _, ids in
            if let id = activeCollabGroupId, !ids.contains(id) { activeCollabGroupId = nil }
        }
        .sheet(isPresented: Binding(get: { activeCollabGroupId != nil }, set: { if !$0 { activeCollabGroupId = nil } })) {
            if let gid = activeCollabGroupId {
                OrbisBotCollabCanvasSheet(store: store, groupId: gid, onOpenNodeItem: onOpenItem)
            }
        }
    }

    private func summary(_ board: BotWorkbench, external: Int) -> String {
        var parts: [String] = []
        if !board.groups.isEmpty { parts.append(L10n.tr("{0} 个协作组", board.groups.count)) }
        let dispatched = board.items.count - board.watchedCount
        if dispatched > 0 { parts.append(L10n.tr("{0} 项任务", dispatched)) }
        if board.watchedCount > 0 { parts.append(L10n.tr("{0} 项跟踪", board.watchedCount)) }
        return parts.isEmpty ? L10n.tr("电脑运行会话 {0} 个", external) : parts.joined(separator: "  ")
    }

    @ViewBuilder
    private func collabGroupCard(_ card: BotWorkbenchGroup, palette: OrbisPalette) -> some View {
        let group = card.group
        let doneCount = group.nodes.filter { $0.status == "completed" }.count
        let showingMembers = expandedGroups.contains(group.id)
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                OrbisBotStatusDot(status: card.status == "draft" ? "needs_you" : card.status, palette: palette)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        BotStatusCapsuleBadge(
                            text: collabModeDisplayName(group.mode),
                            tint: palette.accent,
                            background: palette.accentSoft
                        )
                        Text(group.title)
                            .font(.orbisBody(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Text("\(doneCount)/\(group.nodes.count)")
                            .font(.orbisCaption(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                    }
                    Text(workbenchProgress(card))
                        .font(.orbisCaption())
                        .foregroundStyle(card.status == "needs_you" ? palette.warning : palette.secondary)
                        .lineLimit(2)
                    if let time = botWorkbenchTime(group.createdAt) {
                        Text(time)
                            .font(.orbisCaption())
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                    }
                }
            }

            OrbisBotCollabMiniStrip(group: group, palette: palette) {
                activeCollabGroupId = group.groupId
            }

            if !card.members.isEmpty {
                Button {
                    withAnimation(reduceMotion ? nil : .orbisCollapse) {
                        if showingMembers { expandedGroups.remove(group.id) } else { expandedGroups.insert(group.id) }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: showingMembers ? "chevron.up" : "chevron.down")
                            .font(.system(size: 11, weight: .semibold))
                        Text(L10n.tr("节点任务（{0}）", card.members.count))
                            .font(.orbisCaption(.semibold))
                            .monospacedDigit()
                    }
                    .foregroundStyle(palette.accent)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("orbis-bot-members-\(group.id)")
                if showingMembers {
                    VStack(spacing: 10) {
                        ForEach(card.members) { item in
                            workbenchItemRow(item, palette: palette, grouped: true)
                        }
                    }
                }
            }

            if group.status == "draft" {
                HStack(spacing: 10) {
                    workbenchActionButton(title: L10n.tr("调整阵型"), primary: false, palette: palette) {
                        activeCollabGroupId = group.groupId
                    }
                    workbenchActionButton(title: L10n.tr("开始执行"), primary: true, palette: palette) {
                        store.controlHostBot(action: "start_collab_group", groupId: group.groupId)
                    }
                    .accessibilityIdentifier("orbis-bot-workbench-start-\(group.groupId)")
                }
            }
        }
        .neuSurface(radius: OrbisRadius.card, padding: OrbisRadius.cardPadding + 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-collab-group-\(group.groupId)")
    }

    @ViewBuilder
    private func workbenchItemRow(_ item: BotDispatchItemUi, palette: OrbisPalette, grouped: Bool = false) -> some View {
        let canOpen = store.workbenchTarget(runtimeId: item.runtimeId, sessionId: item.sessionId) != nil
        let isRunning = item.status == "running"
        let isNeedsYou = item.status == "needs_you"
        let statusWord: String = {
            if isNeedsYou { return L10n.tr("待确认") }
            if isRunning { return L10n.tr(item.isWatched ? "跟踪中" : "执行中") }
            if item.status == "failed" { return L10n.tr("异常待检") }
            return L10n.tr(item.isWatched ? "原会话就绪" : "已交卷")
        }()
        let statusTint: Color = {
            if isNeedsYou { return palette.warning }
            if item.status == "failed" { return palette.error }
            if isRunning { return palette.success }
            return palette.accent
        }()
        let statusLine: String? = {
            if isNeedsYou { return grouped ? nil : (item.pendingPrompt?.isEmpty == false ? item.pendingPrompt : nil) }
            if isRunning { return item.activitySummary?.isEmpty == false ? item.activitySummary : nil }
            if let sum = item.summary, !sum.isEmpty { return sum }
            return nil
        }()

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                AgentEmblem(kind: item.agentKind, size: 20, recessed: false)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.title)
                            .font(.orbisBody(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        HStack(spacing: 4) {
                            OrbisBotStatusDot(status: item.status, palette: palette)
                                .scaleEffect(0.8)
                                .frame(width: 13, height: 13)
                            Text(statusWord)
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(statusTint)
                                .lineLimit(1)
                        }
                    }

                    HStack(spacing: 8) {
                        Text(AgentCatalog.botDisplayName(for: item.agentKind))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.agent(item.agentKind))
                            .lineLimit(1)
                        if item.isGeminiMcp {
                            Text("Gemini MCP")
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(palette.accent)
                                .lineLimit(1)
                        }
                        if item.isWatched {
                            Text(L10n.tr("跟踪"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(palette.secondary)
                        }
                        if let branch = item.branch, !branch.isEmpty {
                            Text(branch)
                                .font(.orbisCaption(mono: true))
                                .foregroundStyle(palette.secondary)
                                .lineLimit(1)
                        }
                        if item.round > 1 {
                            Text(L10n.tr("第 {0} 轮", "\(item.round)"))
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle(palette.secondary)
                        }
                        if grouped && (item.diffAdditions != nil || item.diffDeletions != nil) {
                            Text("+\(item.diffAdditions ?? 0) / -\(item.diffDeletions ?? 0)")
                                .font(.orbisCaption(.semibold, mono: true))
                                .monospacedDigit()
                                .foregroundStyle(palette.accent)
                        }
                    }

                    if let statusLine {
                        Text(statusLine)
                            .font(.orbisCaption())
                            .foregroundStyle(isNeedsYou ? palette.warning : item.status == "failed" ? palette.error : palette.secondary)
                            .lineLimit(2)
                    }

                    if let time = botWorkbenchTime(item.createdAt, watched: item.isWatched) {
                        Text(time)
                            .font(.orbisCaption())
                            .monospacedDigit()
                            .foregroundStyle(palette.secondary)
                    }
                }
            }
            .allowsHitTesting(false)

            BotActivityLog(lines: item.activityLog)

            if item.isWatched && isRunning, let rid = item.runtimeId, !rid.isEmpty {
                HStack {
                    Spacer(minLength: 0)
                    workbenchActionButton(title: L10n.tr("取消跟踪"), primary: false, palette: palette) {
                        store.watchHostBotSession(runtimeId: rid, watch: false)
                    }
                }
            } else if !item.isWatched && isRunning {
                HStack {
                    Spacer(minLength: 0)
                    workbenchActionButton(title: L10n.tr("停止"), primary: false, danger: true, palette: palette) {
                        if grouped {
                            store.controlHostBot(action: "stop_worker", itemId: item.id)
                        } else {
                            stopWorker(item)
                        }
                    }
                }
            }
        }
        .modifier(WorkbenchCard(title: item.title, identifier: "orbis-bot-item-\(item.id)",
                                open: canOpen ? { onOpenItem(item) } : nil,
                                actions: grouped ? nil : actions(WorkbenchCloseTarget(item))))
    }

    @ViewBuilder
    private func externalSessionRow(_ ext: BotDeskSessionUi, palette: OrbisPalette) -> some View {
        let canOpen = store.workbenchTarget(runtimeId: ext.runtimeId, sessionId: ext.sessionId) != nil
        HStack(spacing: 10) {
            AgentEmblem(kind: ext.agentKind, size: 18, recessed: false).allowsHitTesting(false)
            VStack(alignment: .leading, spacing: 2) {
                Text(ext.title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(AgentCatalog.botDisplayName(for: ext.agentKind))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.agent(ext.agentKind))
                    Text((ext.cwd as NSString).lastPathComponent)
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
            }
            .allowsHitTesting(false)
            Spacer(minLength: 4)
            workbenchActionButton(title: L10n.tr("加入跟踪"), primary: true, palette: palette) {
                store.watchHostBotSession(runtimeId: ext.runtimeId, watch: true)
            }
            .accessibilityIdentifier("orbis-bot-watch-\(ext.runtimeId)")
        }
        .modifier(WorkbenchCard(title: ext.title, identifier: "orbis-bot-external-\(ext.runtimeId)",
                                open: canOpen ? { onOpenExternalSession(ext) } : nil,
                                externalSwipe: externalSwipeActions(ext)))
    }

    private func workbenchActionButton(title: String, primary: Bool, danger: Bool = false, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        let tint = danger ? palette.error : (primary ? palette.accent : palette.text)
        return Button(action: action) {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(tint)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.35)
        }
        .buttonStyle(.plain)
        .disabled(store.connection != .secured)
    }
}

/// 0-Token floating Decision Dock pinned right above the composer for item approvals, draft launch, or review retries.
struct OrbisBotDecisionDock: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    var onInspectCollabGroup: (String) -> Void = { _ in }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let delegating = snap?.allowApprovalDelegation == true
        let board = snap?.workbench
        let pendingGroup = board?.groups.first {
            ($0.group.status == "draft" || $0.group.status == "needs_you") && $0.needsPersonalDecision(delegating: delegating)
        }?.group
        let pendingItem = board?.visibleItems.first { $0.needsPersonalDecision(delegating: delegating) }
            ?? (pendingGroup == nil ? board?.visibleItems.first { $0.status == "needs_you" } : nil)

        let remainingCount = max(0, (board?.personalCount ?? 0) - 1)
        if let item = pendingItem {
            itemDecisionCard(item: item, remainingCount: remainingCount, palette: palette)
        } else if let group = pendingGroup {
            groupDecisionCard(group: group, remainingCount: remainingCount, palette: palette)
        }
    }

    @ViewBuilder
    private func itemDecisionCard(item: BotDispatchItemUi, remainingCount: Int, palette: OrbisPalette) -> some View {
        let canOpen = store.workbenchTarget(runtimeId: item.runtimeId, sessionId: item.sessionId) != nil
        let action = item.pendingAction
        let reqId = action?.requestId ?? "act-\(item.id)"
        let localWait = action == nil && item.agentKind == "claude"
        let promptText = localWait ? L10n.tr("等待电脑端处理，请检查 Claude Code 终端")
            : ((action?.prompt.isEmpty == false ? action?.prompt : item.pendingPrompt) ?? L10n.tr("等待确认"))
        let cmdPreview = action?.commandPreview?.trimmingCharacters(in: .whitespacesAndNewlines)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.warning)
                Text(localWait ? L10n.tr("等待电脑端处理") : L10n.tr("需要你确认"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.warning)
                if remainingCount > 0 {
                    BotCountCapsuleBadge(
                        text: "+\(remainingCount)",
                        tint: palette.warning,
                        background: palette.warning.opacity(0.16)
                    )
                }
                Spacer(minLength: 4)
                HStack(spacing: 5) {
                    AgentEmblem(kind: item.agentKind, size: 15, recessed: false)
                    Text(AgentCatalog.botDisplayName(for: item.agentKind))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.agent(item.agentKind))
                }
            }
            .allowsHitTesting(false)

            VStack(alignment: .leading, spacing: 4) {
                Text(item.title)
                    .font(.orbisBody(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(2)
                Text(promptText)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(action?.options.first?.id == "delegate_mcp_always" ? nil : 4)
            }
            .allowsHitTesting(false)

            if let cmdPreview, !cmdPreview.isEmpty {
                Text(cmdPreview)
                    .font(.orbisCaption(mono: true))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(3)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: OrbisRadius.cardPadding), intensity: 0.35)
                    .allowsHitTesting(false)
            }

            if reqId.hasPrefix("delivery-") {
                dockButton(L10n.tr("停止"), tint: palette.error) {
                    store.controlHostBot(action: "stop_worker", itemId: item.id)
                }
            } else if let options = action?.options, !options.isEmpty {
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
            } else if !localWait && action?.kind != "approval" {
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
        .modifier(WorkbenchCard(title: item.title, identifier: "orbis-bot-decision-dock",
                                open: canOpen ? { onOpenItem(item) } : nil))
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func groupDecisionCard(group: BotCollabGroupUi, remainingCount: Int, palette: OrbisPalette) -> some View {
        let escalated = pendingEscalatedReviewer(group)
        let isDraft = group.status == "draft"
        let headerTitle: String = {
            if isDraft { return L10n.tr("草案待确认  {0}", group.title) }
            if escalated != nil { return L10n.tr("审查达上限  {0}", group.title) }
            return L10n.tr("协作待处理  {0}", group.title)
        }()
        let desc: String = {
            if isDraft {
                return L10n.tr("已排好 {0} 节点协作阵型（当前零 Token 消耗），可直接开跑或点开画布微调模型", "\(group.nodes.count)")
            }
            if let rev = escalated {
                return rev.summary ?? L10n.tr("审查未通过，已保留现场")
            }
            return L10n.tr("协作已暂停，可在对话中说明下一步")
        }()

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Circle().fill(isDraft ? palette.accent : palette.warning).frame(width: 8, height: 8)
                Text(headerTitle)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                if remainingCount > 0 {
                    let badgeTint = isDraft ? palette.accent : palette.warning
                    BotCountCapsuleBadge(
                        text: "+\(remainingCount)",
                        tint: badgeTint,
                        background: badgeTint.opacity(0.16)
                    )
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
            } else if let rev = escalated {
                HStack(spacing: 8) {
                    dockButton(L10n.tr("再跑一轮"), tint: palette.text) {
                        store.controlHostBot(action: "retry_collab_node", groupId: group.groupId, nodeId: rev.nodeId)
                    }
                }
            } else {
                dockButton(L10n.tr("打开拓扑画布"), tint: palette.accent) {
                    onInspectCollabGroup(group.groupId)
                }
            }
        }
        .neuSurface(radius: OrbisRadius.card, padding: OrbisRadius.cardPadding + 4)
        .padding(.horizontal, 16)
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-decision-dock")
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

/// BOT-DECISION-01: Floating decision dock pinned directly above the Bot main chat composer.
/// Surfaces blocking worker approvals at highest priority and non-blocking Bot async decision
/// cards below them without reflowing or jittering the transcript reading anchor.
struct OrbisBotChatDecisionDock: View {
    @ObservedObject var connection: HostConnection
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var collapsed = false
    @State private var activeIndex = 0
    @State private var selectedIds: Set<String> = []
    @State private var customMode = false
    @State private var customText = ""
    @State private var knownDecisionIds: [String] = []

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = connection.botSnapshot
        let delegating = snap?.allowApprovalDelegation == true
        let blockingItem = snap?.workbench.visibleItems.first { $0.needsPersonalDecision(delegating: delegating) }
        let decisions = snap?.asyncDecisions ?? []
        let hasBlocking = blockingItem != nil
        let hasAsync = !decisions.isEmpty

        Group {
            if hasBlocking || hasAsync {
                VStack(spacing: 0) {
                    if collapsed {
                        collapsedBar(
                            blockingItem: blockingItem,
                            decisions: decisions,
                            botRunning: snap?.status == "running",
                            palette: palette
                        )
                    } else if let item = blockingItem {
                        blockingItemCard(item: item, asyncCount: decisions.count, palette: palette)
                    } else if !decisions.isEmpty {
                        let safeIndex = min(max(0, activeIndex), decisions.count - 1)
                        asyncDecisionCard(
                            decision: decisions[safeIndex],
                            index: safeIndex,
                            total: decisions.count,
                            botRunning: snap?.status == "running",
                            palette: palette
                        )
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 4)
                .padding(.bottom, 2)
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: collapsed)
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: decisions.map(\.decisionId))
        .animation(reduceMotion ? nil : InteractionMotion.panel, value: blockingItem?.id)
        .onChange(of: decisions.map(\.decisionId)) { _, nextIds in
            let prevSet = Set(knownDecisionIds)
            if nextIds.contains(where: { !prevSet.contains($0) }) {
                collapsed = false
            }
            knownDecisionIds = nextIds
            if nextIds.isEmpty {
                activeIndex = 0
                selectedIds = []
                customMode = false
                customText = ""
            } else if activeIndex >= nextIds.count {
                activeIndex = max(0, nextIds.count - 1)
                selectedIds = []
                customMode = false
                customText = ""
            }
        }
        .onChange(of: activeIndex) { _, _ in
            selectedIds = []
            customMode = false
            customText = ""
        }
    }

    private func collapsedBar(
        blockingItem: BotDispatchItemUi?,
        decisions: [BotAsyncDecisionUi],
        botRunning: Bool,
        palette: OrbisPalette
    ) -> some View {
        let isBlocking = blockingItem != nil
        let tint = isBlocking ? palette.warning : palette.accent
        let total = (isBlocking ? 1 : 0) + decisions.count
        let previewTitle = blockingItem?.title ?? decisions.first?.title ?? ""
        return Button {
            withAnimation(reduceMotion ? nil : InteractionMotion.panel) { collapsed = false }
        } label: {
            HStack(spacing: 8) {
                OrbisBotStatusDot(status: isBlocking ? "needs_you" : (botRunning ? "running" : "idle"), palette: palette)
                Text(isBlocking ? L10n.tr("待确认") : L10n.tr("待选"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(tint)
                BotCountCapsuleBadge(text: "\(total)", tint: tint, background: tint.opacity(0.16))
                Text(previewTitle)
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                Image(systemName: "chevron.up")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.secondary)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 40)
            .neuSurface(inset: false, radius: 20, intensity: 0.42)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("orbis-bot-chat-decision-collapsed")
    }

    private func blockingItemCard(item: BotDispatchItemUi, asyncCount: Int, palette: OrbisPalette) -> some View {
        let action = item.pendingAction
        let reqId = action?.requestId ?? "act-\(item.id)"
        let localWait = action == nil && item.agentKind == "claude"
        let promptText = localWait
            ? L10n.tr("等待电脑端处理，请检查 Claude Code 终端")
            : ((action?.prompt.isEmpty == false ? action?.prompt : item.pendingPrompt) ?? L10n.tr("等待确认"))
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.warning)
                Text(localWait ? L10n.tr("等待电脑端处理") : L10n.tr("需要你确认"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.warning)
                if asyncCount > 0 {
                    BotCountCapsuleBadge(
                        text: "+\(asyncCount)",
                        tint: palette.accent,
                        background: palette.accent.opacity(0.14)
                    )
                }
                Spacer(minLength: 4)
                Button {
                    withAnimation(reduceMotion ? nil : InteractionMotion.panel) { collapsed = true }
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(item.title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Text(promptText)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let options = action?.options, !options.isEmpty {
                HStack(spacing: 8) {
                    ForEach(options.prefix(3)) { opt in
                        let isDanger = opt.tone == "danger" || opt.id == "reject"
                        let isPrimary = opt.tone == "primary" || opt.id == "approve_once"
                        Button {
                            let decision = opt.id == "reject" ? "reject" : (opt.id == "approve_once" || opt.id == "approve_session" ? opt.id : "select")
                            connection.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: decision, optionId: decision == "select" ? opt.id : nil)
                        } label: {
                            Text(opt.label)
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(isDanger ? palette.error : (isPrimary ? palette.accent : palette.text))
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .neuSurface(inset: false, radius: 12, intensity: 0.4)
                        }
                        .buttonStyle(.plain)
                        .disabled(connection.connection != .secured)
                    }
                }
            } else if !localWait && action?.kind != "approval" {
                HStack(spacing: 8) {
                    chatDockButton(L10n.tr("驳回"), tint: palette.error, palette: palette) {
                        connection.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: "reject")
                    }
                    chatDockButton(L10n.tr("批准一次"), tint: palette.accent, palette: palette) {
                        connection.respondHostBotAction(itemId: item.id, actionRequestId: reqId, decision: "approve_once")
                    }
                }
            }
        }
        .neuSurface(radius: OrbisRadius.card, padding: 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-chat-blocking-dock")
    }

    private func asyncDecisionCard(
        decision: BotAsyncDecisionUi,
        index: Int,
        total: Int,
        botRunning: Bool,
        palette: OrbisPalette
    ) -> some View {
        let compactRow = !decision.isMultiSelect && decision.options.count <= 3 &&
            decision.options.allSatisfy { ($0.description ?? "").isEmpty && $0.label.count <= 10 }

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                OrbisBotStatusDot(status: botRunning ? "running" : "idle", palette: palette)
                Text(decision.title)
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(2)
                Spacer(minLength: 4)
                if total > 1 {
                    HStack(spacing: 2) {
                        Button {
                            activeIndex = (index - 1 + total) % total
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.secondary)
                                .frame(width: 28, height: 28)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("orbis-bot-async-prev")
                        Text("\(index + 1)/\(total)")
                            .font(.orbisCaption(.semibold).monospacedDigit())
                            .foregroundStyle(palette.accent)
                        Button {
                            activeIndex = (index + 1) % total
                        } label: {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.secondary)
                                .frame(width: 28, height: 28)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("orbis-bot-async-next")
                    }
                }
                Button {
                    withAnimation(reduceMotion ? nil : InteractionMotion.panel) { collapsed = true }
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("收起决策卡"))
                Button {
                    connection.respondHostBotDecision(decisionId: decision.decisionId, action: "dismiss")
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
                .disabled(connection.connection != .secured)
                .accessibilityLabel(L10n.tr("暂不处理"))
            }

            if !decision.prompt.isEmpty {
                Text(decision.prompt)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let hint = decision.defaultHint, !hint.isEmpty {
                Text(hint)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.accent.opacity(0.85))
                    .lineLimit(1)
            }

            if customMode {
                HStack(spacing: 8) {
                    TextField(L10n.tr("输入补充说明"), text: $customText)
                        .font(.orbisBody())
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .neuSurface(inset: true, radius: 12, intensity: 0.4)
                    Button {
                        let trimmed = customText.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        connection.respondHostBotDecision(decisionId: decision.decisionId, action: "custom", note: trimmed)
                        customText = ""
                        customMode = false
                    } label: {
                        Text(L10n.tr("发送"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .neuSurface(inset: false, radius: 12, intensity: 0.4)
                    }
                    .buttonStyle(.plain)
                    .disabled(connection.connection != .secured || customText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            } else if compactRow {
                HStack(spacing: 8) {
                    ForEach(decision.options) { opt in
                        let isDanger = opt.tone == "danger"
                        let isPrimary = opt.recommended || opt.tone == "primary"
                        Button {
                            connection.respondHostBotDecision(decisionId: decision.decisionId, action: "select", optionIds: [opt.id])
                        } label: {
                            Text(opt.label)
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(isDanger ? palette.error : (isPrimary ? palette.accent : palette.text))
                                .lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .neuSurface(inset: false, radius: 12, intensity: 0.4)
                        }
                        .buttonStyle(.plain)
                        .disabled(connection.connection != .secured)
                        .accessibilityIdentifier("orbis-bot-async-opt-\(opt.id)")
                    }
                }
            } else {
                VStack(spacing: 6) {
                    ForEach(decision.options) { opt in
                        let selected = selectedIds.contains(opt.id)
                        let isDanger = opt.tone == "danger"
                        let isPrimary = opt.recommended || opt.tone == "primary"
                        Button {
                            if decision.isMultiSelect {
                                if selected { selectedIds.remove(opt.id) } else { selectedIds.insert(opt.id) }
                            } else {
                                connection.respondHostBotDecision(decisionId: decision.decisionId, action: "select", optionIds: [opt.id])
                            }
                        } label: {
                            HStack(spacing: 10) {
                                if decision.isMultiSelect {
                                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                        .font(.system(size: 16, weight: .semibold))
                                        .foregroundStyle(selected ? palette.accent : palette.secondary)
                                }
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(opt.label)
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(isDanger ? palette.error : (isPrimary || selected ? palette.accent : palette.text))
                                        .lineLimit(1)
                                    if let desc = opt.description, !desc.isEmpty {
                                        Text(desc)
                                            .font(.orbisCaption())
                                            .foregroundStyle(palette.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                Spacer(minLength: 4)
                                if opt.recommended && !decision.isMultiSelect {
                                    BotStatusCapsuleBadge(
                                        text: L10n.tr("推荐"),
                                        tint: palette.accent,
                                        background: palette.accent.opacity(0.14)
                                    )
                                }
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                            .neuSurface(inset: selected, radius: 12, intensity: 0.4)
                        }
                        .buttonStyle(.plain)
                        .disabled(connection.connection != .secured)
                        .accessibilityIdentifier("orbis-bot-async-opt-\(opt.id)")
                    }
                }
            }

            if decision.isMultiSelect || decision.allowCustomInput {
                HStack(spacing: 8) {
                    if decision.allowCustomInput {
                        Button {
                            withAnimation(reduceMotion ? nil : InteractionMotion.state) {
                                customMode.toggle()
                                if !customMode { customText = "" }
                            }
                        } label: {
                            Text(customMode ? L10n.tr("返回选项") : L10n.tr("补充说明"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(palette.secondary)
                                .padding(.horizontal, 10)
                                .frame(minHeight: 32)
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer(minLength: 4)
                    if decision.isMultiSelect && !customMode {
                        Button {
                            let ordered = decision.options.map(\.id).filter { selectedIds.contains($0) }
                            guard !ordered.isEmpty else { return }
                            connection.respondHostBotDecision(decisionId: decision.decisionId, action: "select", optionIds: ordered)
                            selectedIds = []
                        } label: {
                            Text(L10n.tr("确认选择"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(selectedIds.isEmpty ? palette.secondary : palette.accent)
                                .padding(.horizontal, 16)
                                .frame(minHeight: 40)
                                .neuSurface(inset: false, radius: 12, intensity: 0.4)
                        }
                        .buttonStyle(.plain)
                        .disabled(connection.connection != .secured || selectedIds.isEmpty)
                    }
                }
            }
        }
        .neuSurface(radius: OrbisRadius.card, padding: 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-async-decision-card")
    }

    private func chatDockButton(_ title: String, tint: Color, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.orbisLabel(.semibold))
                .foregroundStyle(tint)
                .lineLimit(1)
                .frame(maxWidth: .infinity, minHeight: 48)
                .neuSurface(inset: false, radius: 12, intensity: 0.4)
        }
        .buttonStyle(.plain)
        .disabled(connection.connection != .secured)
    }
}

/// Keep the latest settled record accessible below the live cards.
private struct OrbisBotSettledArchiveBar: View {
    let records: [BotSettledRecordUi]
    let palette: OrbisPalette

    @Binding var expanded: Bool
    let actions: (WorkbenchCloseTarget) -> WorkbenchCardActions

    var body: some View {
        if let latest = records.last {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Text(L10n.tr("近期结项记录"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                    Text("\(records.count)")
                        .font(.orbisCaption(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(palette.secondary)
                }
                .padding(.horizontal, 16)

                DisclosureGroup(isExpanded: $expanded) {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(records.suffix(6).reversed(), id: \.id) { record in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(record.title)
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(palette.text)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                if !record.summary.isEmpty {
                                    Text(record.summary)
                                        .font(.orbisCaption())
                                        .foregroundStyle(palette.secondary)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                            .modifier(WorkbenchCard(title: record.title, identifier: "orbis-bot-record-\(record.id)",
                                                    open: nil, actions: actions(WorkbenchCloseTarget(record))))
                        }
                    }
                    .padding(.top, 8)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 14))
                            .foregroundStyle(palette.success)
                        Text(latest.title)
                            .font(.orbisLabel(.medium))
                            .foregroundStyle(palette.text)
                            .lineLimit(1)
                    }
                }
                .tint(palette.secondary)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.32)
                .padding(.horizontal, 16)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("orbis-bot-settled-line")
            }
            .padding(.top, 4)
        }
    }
}

/// Dedicated left drawer for Single-Page Bot Mode: compact host header + Bot list + active sessions + grouped footer.
struct OrbisBotDrawerView: View {
    @ObservedObject var store: OrbisStore
    @ObservedObject private var updates = AppUpdateCoordinator.shared
    let persistent: Bool
    let onClose: () -> Void
    let onSelectBot: (String) -> Void
    let onAddHost: () -> Void
    let onUnpair: (HostPairing?) -> Void
    let onOpenRuntime: (RuntimeSummary) -> Void
    let onOpenSessions: () -> Void
    let onOpenProviders: () -> Void
    let onOpenSettings: () -> Void
    var onOpenRemoteDesktop: (() -> Void)? = nil
    var onBotCreated: (() -> Void)? = nil
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @EnvironmentObject private var overlay: OrbisOverlay
    @State private var hostMenuAnchor = OrbisAnchor()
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
        let secured = store.connection == .secured
        let busyConnection = store.connection == .connecting || store.connection == .online
        let connectionTone: Color = store.connection == .error ? palette.error : (secured ? palette.success : palette.warning)
        let connectionSummary: String = secured
            ? "\(L10n.tr("已连接"))  \(pathTitle(store.activePath ?? "relay"))"
            : connectionTitle(store.connection)

        VStack(alignment: .leading, spacing: 0) {
            drawerHostHeader(
                hostName: hostName,
                otherHostPending: otherHostPending,
                secured: secured,
                busyConnection: busyConnection,
                connectionTone: connectionTone,
                connectionSummary: connectionSummary,
                palette: palette
            )

            // Middle zone: focused Bot fleet list (standard sessions live exclusively on the Sessions page)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    drawerBotSectionHeader(botsCount: bots.count, secured: secured, palette: palette)

                    if bots.isEmpty {
                        Text(secured ? L10n.tr("正在同步对话…") : L10n.tr("等待电脑连接"))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 16)
                    } else {
                        VStack(spacing: 8) {
                            ForEach(bots) { item in
                                drawerBotRow(item: item, selected: item.id == snap?.botId, secured: secured, palette: palette)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 12)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            // Bottom zone: secondary push-navigation entries (each opens a full-screen page)
            drawerNavigationList(
                normalCount: normalRuntimes.count,
                runningNormalCount: runningNormalCount,
                hasUpdate: updates.availableUpdate != nil,
                palette: palette
            )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-drawer")
        .sheet(isPresented: $createSheetOpen) {
            OrbisBotCreateSheet(store: store) {
                (onBotCreated ?? onClose)()
            }
        }
    }

    @ViewBuilder
    private func drawerHostHeader(
        hostName: String,
        otherHostPending: Bool,
        secured: Bool,
        busyConnection: Bool,
        connectionTone: Color,
        connectionSummary: String,
        palette: OrbisPalette
    ) -> some View {
        HStack(spacing: 8) {
            OrbisMotionButton {
                overlay.showMenu(
                    hostSwitchMenuItems(store, onAddHost: onAddHost, onUnpair: { onUnpair($0) }),
                    from: hostMenuAnchor.frame
                )
            } label: {
                HStack(spacing: 12) {
                    ZStack {
                        OrbisActionSymbol(systemName: "desktopcomputer")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(palette.accent)
                    }
                    .frame(width: 36, height: 36)
                    .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 12), intensity: 0.35)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(hostName)
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            if otherHostPending {
                                Circle()
                                    .fill(palette.error)
                                    .frame(width: 6, height: 6)
                            }
                        }
                        HStack(spacing: 5) {
                            if busyConnection {
                                ProgressView()
                                    .controlSize(.mini)
                                    .tint(connectionTone)
                                    .scaleEffect(0.68)
                                    .frame(width: 10, height: 10)
                            } else {
                                Circle()
                                    .fill(connectionTone)
                                    .frame(width: 6, height: 6)
                            }
                            Text(connectionSummary)
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(secured ? palette.secondary : connectionTone)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            if secured {
                                Image(systemName: "lock.shield")
                                    .font(.system(size: 10.5, weight: .medium))
                                    .foregroundStyle(palette.success)
                                    .accessibilityLabel(L10n.tr("端到端加密"))
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(palette.faint)
                }
                .padding(12)
                .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(NeuButtonStyle(selected: false, radius: OrbisRadius.card, padding: 0))
            .orbisAnchor(hostMenuAnchor)
            .accessibilityLabel(L10n.tr("切换电脑，当前 {0}", hostName))
            .accessibilityIdentifier("orbis-bot-drawer-host")

            if !secured {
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
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 10)
    }

    @ViewBuilder
    private func drawerBotSectionHeader(botsCount: Int, secured: Bool, palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Text("Bot")
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.secondary)
                if botsCount > 1 {
                    BotCountCapsuleBadge(
                        text: "\(botsCount)",
                        tint: palette.faint,
                        background: palette.lift
                    )
                }
            }
            Spacer(minLength: 4)
            let createHeight: CGFloat = 34
            Button {
                createSheetOpen = true
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus")
                        .font(.system(size: 11, weight: .semibold))
                    Text(L10n.tr("新建"))
                        .font(.orbisCaption(.semibold))
                }
                .foregroundStyle(palette.accent)
                .padding(.leading, orbisCapsuleIconPadding(height: createHeight, glyphSize: 13))
                .padding(.trailing, orbisCapsuleTextPadding(height: createHeight))
                .offset(x: orbisCapsuleOpticalShift(height: createHeight, hasLeadingGlyph: true, hasTrailingGlyph: false))
                .frame(height: createHeight)
                .background(
                    Capsule()
                        .fill(palette.accent.opacity(palette.dark ? 0.14 : 0.08))
                )
                .neuSurface(inset: false, radius: createHeight / 2, intensity: 0.3)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!secured || store.botBusy)
            .opacity((!secured || store.botBusy) ? 0.45 : 1)
            .accessibilityLabel(L10n.tr("新建项目 Bot"))
            .accessibilityIdentifier("orbis-bot-drawer-create")
        }
        .padding(.horizontal, 4)
        .padding(.top, 6)
        .padding(.bottom, 10)
    }

    @ViewBuilder
    private func drawerBotRow(item: BotSummaryUi, selected: Bool, secured: Bool, palette: OrbisPalette) -> some View {
        let itemSt = item.needsYouCount > 0 ? "needs_you" : (item.runningCount > 0 || (item.enabled && item.status == "running") ? "running" : (!item.enabled ? "offline" : "idle"))
        let itemSummary: String = {
            if item.needsYouCount > 0 { return L10n.tr("{0} 项待确认", item.needsYouCount) }
            if item.runningCount > 0 { return L10n.tr("{0} 项进行中", item.runningCount) }
            if !item.enabled { return L10n.tr("已停用") }
            if let scopeText = formatBotProjectScope(item.projectDirs) { return scopeText }
            if let sp = item.specialty, !sp.isEmpty { return sp }
            if item.status == "running" { return L10n.tr("处理中") }
            return L10n.tr("空闲")
        }()
        Button {
            OrbisHaptics.selectionChanged()
            if selected { onClose() } else { onSelectBot(item.id) }
        } label: {
            HStack(spacing: 10) {
                Capsule()
                    .fill(palette.accent)
                    .frame(width: 3, height: selected ? 22 : 0)
                    .animation(InteractionMotion.state, value: selected)

                OrbisBotCharacterAvatar(
                    avatarId: item.avatarId,
                    status: itemSt,
                    size: 38,
                    showStatusDot: true,
                    ringColor: selected ? palette.accentSoft : palette.base,
                    animated: selected && itemSt == "running"
                )
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.name)
                            .font(.orbisBody(selected ? .semibold : .medium))
                            .foregroundStyle(selected ? palette.accent : (item.enabled ? palette.text : palette.secondary))
                            .lineLimit(1)
                            .truncationMode(.tail)
                        if item.engineKind != "orbis" {
                            OrbisBotEngineBadge(kind: item.engineKind, palette: palette)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                    }
                    Text(itemSummary)
                        .font(.orbisCaption())
                        .foregroundStyle(item.needsYouCount > 0 ? palette.warning : (!item.enabled ? palette.faint : palette.secondary))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if item.needsYouCount > 0 {
                    BotCountCapsuleBadge(
                        text: "\(item.needsYouCount)",
                        tint: palette.warning,
                        background: palette.warning.opacity(palette.dark ? 0.22 : 0.14)
                    )
                } else if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(palette.accent)
                }
            }
            .padding(.leading, 8)
            .padding(.trailing, 12)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
        }
        .buttonStyle(OrbisBotDrawerRowStyle(selected: selected, radius: 16))
        .disabled(!secured && !selected)
        .accessibilityAddTraits(selected ? [.isSelected] : [])
        .accessibilityIdentifier("orbis-bot-drawer-item-\(item.id)")
    }

    @ViewBuilder
    private func drawerNavigationList(normalCount: Int, runningNormalCount: Int, hasUpdate: Bool, palette: OrbisPalette) -> some View {
        let sessionsBadge: String? = runningNormalCount > 0 ? "\(runningNormalCount)" : (normalCount > 0 ? "\(normalCount)" : nil)
        VStack(spacing: 0) {
            Rectangle()
                .fill(palette.faint.opacity(0.28))
                .frame(height: 1)
                .padding(.horizontal, 16)
                .padding(.bottom, 6)

            VStack(spacing: 2) {
                drawerNavRow(
                    symbol: "bubble.left",
                    title: L10n.tr("普通会话"),
                    badgeText: sessionsBadge,
                    badgeAccent: runningNormalCount > 0,
                    showWarningDot: false,
                    palette: palette,
                    action: onOpenSessions
                )
                .accessibilityIdentifier("orbis-bot-drawer-sessions")

                if store.canOpenRemoteDesktop, let onOpenRemoteDesktop {
                    Button {
                        OrbisHaptics.selectionChanged()
                        onOpenRemoteDesktop()
                    } label: {
                        HStack(spacing: 12) {
                            OrbisRemoteDesktopGlyph(size: 17)
                                .foregroundStyle(palette.secondary)
                                .frame(width: 22)
                            Text(L10n.tr("远程桌面"))
                                .font(.orbisBody(.medium))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(palette.faint)
                        }
                        .padding(.horizontal, 10)
                        .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(OrbisBotDrawerRowStyle(selected: false, radius: 12))
                    .accessibilityIdentifier("orbis-bot-drawer-remote-desktop")
                }

                drawerNavRow(
                    symbol: "slider.horizontal.3",
                    title: "Agent",
                    badgeText: nil,
                    badgeAccent: false,
                    showWarningDot: false,
                    palette: palette,
                    action: onOpenProviders
                )
                .accessibilityIdentifier("orbis-bot-drawer-providers")

                drawerNavRow(
                    symbol: "gearshape",
                    title: L10n.tr("设置"),
                    badgeText: nil,
                    badgeAccent: false,
                    showWarningDot: hasUpdate,
                    palette: palette,
                    action: onOpenSettings
                )
                .accessibilityIdentifier("orbis-bot-drawer-settings")
            }
            .padding(.horizontal, 10)
            .padding(.bottom, persistent ? 12 : 10)
        }
    }

    private func drawerNavRow(
        symbol: String,
        title: String,
        badgeText: String?,
        badgeAccent: Bool,
        showWarningDot: Bool,
        palette: OrbisPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            OrbisHaptics.selectionChanged()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(badgeAccent ? palette.accent : palette.secondary)
                    .frame(width: 22)
                Text(title)
                    .font(.orbisBody(.medium))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let badgeText, !badgeText.isEmpty {
                    BotCountCapsuleBadge(
                        text: badgeText,
                        tint: badgeAccent ? palette.accent : palette.secondary,
                        background: badgeAccent ? palette.accent.opacity(palette.dark ? 0.22 : 0.14) : palette.lift
                    )
                } else if showWarningDot {
                    Circle()
                        .fill(palette.warning)
                        .frame(width: 7, height: 7)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(palette.faint)
            }
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(OrbisBotDrawerRowStyle(selected: false, radius: 12))
    }
}

private struct OrbisBotDrawerRowStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    let selected: Bool
    var radius: CGFloat = OrbisRadius.control

    func makeBody(configuration: Configuration) -> some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        let pressed = configuration.isPressed
        return configuration.label
            .environment(\.orbisGlyphPressed, pressed)
            .background {
                if selected {
                    Color.clear
                        .neuSurface(inset: true, radius: radius, intensity: 0.4, press: pressed)
                        .overlay {
                            shape.fill(palette.accent.opacity(palette.dark ? 0.14 : 0.08))
                        }
                        .overlay {
                            shape.strokeBorder(palette.accent.opacity(palette.dark ? 0.30 : 0.22), lineWidth: 1)
                        }
                        .clipShape(shape)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                } else if pressed {
                    Color.clear
                        .neuSurface(inset: true, radius: radius, intensity: 0.35, press: true)
                        .clipShape(shape)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(shape)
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
                let btnHeight: CGFloat = 36
                Button {
                    store.reconnectSelectedHost()
                } label: {
                    Text(L10n.tr("重新连接"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, orbisCapsuleTextPadding(height: btnHeight))
                        .frame(height: btnHeight)
                        .neuSurface(inset: false, radius: btnHeight / 2, intensity: 0.35)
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
    var onRemoteDesktop: (() -> Void)? = nil
    let onOpenFilePreview: (UUID) -> Void
    let onOpenWorkerItem: (BotDispatchItemUi) -> Void
    var onOpenDirectRuntime: (RuntimeSummary) -> Void = { _ in }
    var onOpenDrawer: (() -> Void)? = nil
    var showDrawerButton: Bool = false
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var settingsOpen = false
    @State private var autoWokenSessionId: String?
    @Environment(\.orbisVisualActive) private var visualActive
    @StateObject private var coldWorkspace = SharedWorkspacePresentationState()
    @State private var coldInput = ""
    @State private var coldFormation: BotFormationPreset = .auto
    @State private var formationCoordinator = OrbisBotFormationCoordinator()
    var pageCovered = false
    @Binding var page: BotWorkspacePage?
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var coldFocused = false

    private var activeBotRuntime: RuntimeSummary? {
        resolveEffectiveBotRuntime(runtimes: store.runtimes, snapshot: store.botSnapshot)
    }

    private func openExternalSession(_ ext: BotDeskSessionUi) {
        switch store.workbenchTarget(runtimeId: ext.runtimeId, sessionId: ext.sessionId) {
        case .live(let runtime):
            onOpenDirectRuntime(runtime)
        case .saved:
            let synthetic = BotDispatchItemUi(
                id: ext.runtimeId, title: ext.title, repoPath: ext.cwd, cwd: ext.cwd, branch: nil,
                agentKind: ext.agentKind, sessionId: ext.sessionId, runtimeId: ext.runtimeId,
                status: ext.status, summary: nil, pendingPrompt: nil, createdAt: ext.updatedAt, updatedAt: ext.updatedAt,
                origin: "watched"
            )
            onOpenWorkerItem(synthetic)
        case nil:
            return
        }
    }

    private func header(runtime: RuntimeSummary?, palette: OrbisPalette) -> some View {
        VStack(spacing: 0) {
            OrbisBotTopBar(store: store, runtime: runtime, onOpenSettings: {
                store.refreshHostBot()
                settingsOpen = true
            }, onOpenDrawer: onOpenDrawer, showDrawerButton: showDrawerButton,
               onOpenWorkbench: { navigate(.workbench) }, onDownloads: onDownloads,
               onHistory: onHistory, onRemoteDesktop: onRemoteDesktop)
            OrbisBotConnectionStrip(store: store, palette: palette)
        }
    }

    private var boundBotRuntime: RuntimeSummary? {
        let actions = store.chatScreens.actions
        guard let rt = activeBotRuntime, actions.isCurrent, actions.runtime != nil,
              actions.runtimeId == rt.runtimeId, actions.sessionId == rt.sessionId else { return nil }
        return rt
    }

    private func chatPhase(hasReadyChat: Bool) -> BotChatPresentationPhase {
        resolveBotChatPresentationPhase(
            hasReadyChat: hasReadyChat,
            hasActiveRuntime: activeBotRuntime != nil,
            connected: store.connection == .secured,
            supportsHostBot: store.supportsHostBot,
            botSnapshot: store.botSnapshot,
            botBusy: store.botBusy,
            botError: store.botError,
            disconnected: store.connection == .offline || store.connection == .error
        )
    }

    @ViewBuilder private var chatPage: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        let actions = store.chatScreens.actions
        let readyChat: (RuntimeSummary, ChatView)? = {
            guard let rt = boundBotRuntime,
                  let chat = ChatView(model: store.chatScreens, onBack: {}, onHistory: onHistory,
                                      onDownloads: onDownloads, onReturnToNewSession: {},
                                      onRemoteDesktop: onRemoteDesktop,
                                      customTopBar: AnyView(header(runtime: rt, palette: palette))) else {
                return nil
            }
            return (rt, chat)
        }()
        let phase = chatPhase(hasReadyChat: readyChat != nil)
        Group {
            if phase == .activeChat, let (rt, chat) = readyChat {
                chat
                    .environment(\.orbisIsBotMainChat, true)
                    .environment(\.orbisBotChatIdentity, resolveBotChatIdentity(runtimeId: rt.runtimeId, runtime: rt, snapshot: snap, forceBot: true))
                    .environment(\.orbisBotFormationCoordinator, formationCoordinator)
                    .environment(\.openChatFilePreview, onOpenFilePreview)
                    .environment(\.orbisVisible, visualActive && page != .workbench)
                    .id(actions.target.pageIdentity)
                    .transition(.identity)
            } else {
                // No ChatView yet: the Host still owns downloads and the shared workspace.
                let owner = store.activeConnection
                let key = owner.botOpeningDraftKey
                VStack(spacing: 0) {
                    header(runtime: activeBotRuntime, palette: palette)
                    coldShell(palette: palette, snap: snap, phase: phase)
                }
                .background(palette.base.ignoresSafeArea())
                .transition(.identity)
                .environment(\.sharedWorkspacePresentation, coldWorkspace)
                .orbisBottomSheet(isPresented: $coldWorkspace.isOpen) {
                    if let key, owner.supportsSharedWorkspace, owner.connection == .secured {
                        SharedWorkspaceSheetView(
                            connection: owner, agentKind: nil, agentTitleOverride: snap?.name ?? "Orbis Bot",
                            runtimeStatus: snap?.status ?? "idle", sessionCwds: snap?.projectDirs ?? [],
                            fullScreen: $coldWorkspace.fullScreen,
                            onQuickAsk: owner.supportsHostBot && !owner.botBusy && snap?.enabled != false ? { text in
                                guard store.activeConnection === owner, owner.botOpeningDraftKey == key else { return }
                                sendColdPrompt(text)
                            } : nil,
                            onInsertReference: { path in
                                guard store.activeConnection === owner, owner.botOpeningDraftKey == key else { return }
                                coldInput = ComputerPathMention.appendingReference(path, to: coldInput)
                                owner.editBotOpeningDraft(coldInput, key: key)
                            }, onClose: { coldWorkspace.isOpen = false }
                        )
                        .orbisSheet([.medium, .large])
                    }
                }
                .onDisappear { coldWorkspace.isOpen = false }
                .onChange(of: key) { _, _ in coldWorkspace.isOpen = false }
                .onChange(of: owner.supportsSharedWorkspace && owner.connection == .secured) { _, ready in
                    if !ready { coldWorkspace.isOpen = false }
                }
            }
        }
    }

    private func navigate(_ destination: BotWorkspacePage) {
        withAnimation(reduceMotion ? nil : .orbisCollapse) { page = destination }
    }

    private var workbench: some View {
        OrbisBotLiveWorkbench(store: store, onOpenItem: onOpenWorkerItem,
                              onOpenExternalSession: openExternalSession, onReturn: { navigate(.chat) },
                              onRemoteDesktop: onRemoteDesktop,
                              active: page == .workbench && !pageCovered,
                              hostId: store.selectedHostId, botId: store.botSnapshot?.botId)
            .id("\(store.selectedHostId ?? "")|\(store.botSnapshot?.botId ?? "")")
            .accessibilityHidden(page != .workbench)
    }

    @ViewBuilder private var pages: some View {
        if UIDevice.current.userInterfaceIdiom == .phone {
            // Native paging leaves vertical transcript scrolls and nested horizontal content to UIKit.
            GeometryReader { size in
                ScrollView(.horizontal) {
                    HStack(spacing: 0) {
                        chatPage
                            .frame(width: size.size.width, height: size.size.height)
                            .id(BotWorkspacePage.chat)
                            .accessibilityHidden(page == .workbench)
                            .scrollTransition(.interactive, axis: .horizontal) { content, phase in
                                content
                                    .scaleEffect(reduceMotion || phase.isIdentity ? 1 : 0.965)
                                    .opacity(reduceMotion || phase.isIdentity ? 1 : 0.88)
                            }
                            .animation(reduceMotion || store.botSnapshot == nil ? nil : InteractionMotion.panel, value: store.botSnapshot?.botId)
                        workbench
                            .frame(width: size.size.width, height: size.size.height)
                            .id(BotWorkspacePage.workbench)
                            .scrollTransition(.interactive, axis: .horizontal) { content, phase in
                                content
                                    .scaleEffect(reduceMotion || phase.isIdentity ? 1 : 0.965)
                                    .opacity(reduceMotion || phase.isIdentity ? 1 : 0.88)
                            }
                    }
                    .scrollTargetLayout()
                }
                .scrollIndicators(.hidden)
                .scrollTargetBehavior(.paging)
                .defaultScrollAnchor(.leading)
                .scrollPosition(id: $page, anchor: .center)
            }
        } else {
            ZStack {
                chatPage.opacity(page == .workbench ? 0 : 1).allowsHitTesting(page != .workbench)
                    .accessibilityHidden(page == .workbench)
                    .animation(reduceMotion || store.botSnapshot == nil ? nil : InteractionMotion.panel, value: store.botSnapshot?.botId)
                workbench.opacity(page == .workbench ? 1 : 0).allowsHitTesting(page == .workbench)
            }
            .animation(reduceMotion ? nil : .orbisCollapse, value: page)
        }
    }

    var body: some View {
        let snap = store.botSnapshot
        pages
        .onChange(of: page, initial: true) { _, next in
            if next == .workbench {
                coldFocused = false
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
        }
        .onChange(of: store.activeConnection.botOpeningDraftKey, initial: true) { old, next in
            if old != next { page = .chat }
            coldFocused = false
            coldInput = store.activeConnection.botOpeningDraft
            coldFormation = .auto
            formationCoordinator.selected = .auto
            autoWokenSessionId = nil
        }
        .onChange(of: store.chatScreens.navigation.target.pageIdentity, initial: true) { _, _ in
            adoptOpeningDraft()
        }
        .onChange(of: store.botBusy) { _, busy in
            if !busy {
                adoptOpeningDraft()
                if let sid = snap?.sessionId, !sid.isEmpty { attemptAutoWake(sessionId: sid) }
            }
        }
        .sheet(isPresented: $settingsOpen) {
            OrbisBotSettingsSheet(store: store)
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
            if selected == nil, let rid = activeBotRuntime?.runtimeId, selected != rid {
                store.selectRuntime(rid)
            }
        }
    }

    private func attemptAutoWake(sessionId: String) {
        guard store.connection == .secured, store.supportsHostBot,
              store.botSnapshot?.enabled == true,
              activeBotRuntime == nil,
              !store.botBusy,
              autoWokenSessionId != sessionId else { return }
        autoWokenSessionId = sessionId
        store.openHostBot()
    }

    private func adoptOpeningDraft() {
        let connection = store.activeConnection
        guard connection.adoptBotOpeningDraft() else { return }
        coldInput = ""
        formationCoordinator.selected = coldFormation
        coldFormation = .auto
    }

    private func sendColdPrompt(_ quickPrompt: String? = nil) {
        let connection = store.activeConnection
        coldFocused = false
        connection.sendBotOpeningDraft(formation: coldFormation, quickPrompt: quickPrompt) { [weak connection] in
            guard let connection, store.activeConnection === connection else { return }
            coldInput = connection.botOpeningDraft
            coldFormation = .auto
            OrbisHaptics.commit()
        }
    }

    @ViewBuilder
    private func coldShell(palette: OrbisPalette, snap: HostBotSnapshotUi?, phase: BotChatPresentationPhase) -> some View {
        let waking = phase == .loading
        let disconnected = phase == .disconnected
        let loadingStatusText: String = {
            if store.connection == .online {
                return L10n.tr("正在等待电脑连接：请确认电脑上的 Orbis Host 已打开，APP 会自动重连")
            }
            if store.connection != .secured { return L10n.tr("正在连接电脑…") }
            if activeBotRuntime != nil { return L10n.tr("正在加载会话…") }
            return L10n.tr("正在连接 {0}…", snap?.name ?? "Orbis Bot")
        }()
        let trimmed = coldInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let owner = store.activeConnection
        let key = owner.botOpeningDraftKey
        let canSend = key != nil && store.connection == .secured && store.supportsHostBot && !store.botBusy && !trimmed.isEmpty && snap?.enabled != false
        let quickPrompts = [
            L10n.tr("汇报当前所有项目进展"),
            L10n.tr("查看待确认事项"),
            L10n.tr("总结最近的工作改动"),
        ]

        let coldBannerMessage: String? = {
            guard !waking, !disconnected, let snap else { return nil }
            if snap.engineKind == "orbis" {
                return snap.modelReady ? nil : L10n.tr("未配置模型，工作台与审批功能仍可正常使用")
            }
            if let reason = orbisBotEngineUnavailableReason(snap) {
                return "\(orbisBotEngineDisplayName(snap.engineKind))  \(reason)"
            }
            return nil
        }()

        VStack(spacing: 0) {
            if let coldBannerMessage {
                HStack(spacing: 8) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 14))
                        .foregroundStyle(palette.warning)
                    Text(coldBannerMessage)
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(12)
                .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                .padding(.horizontal, 16)
                .padding(.top, 6)
            }

            ScrollView {
                VStack(spacing: 14) {
                    if disconnected {
                        Image(systemName: "wifi.slash")
                            .font(.system(size: 32, weight: .medium))
                            .foregroundStyle(store.connection == .error ? palette.error : palette.warning)
                            .padding(.top, 24)
                        VStack(spacing: 6) {
                            Text(L10n.tr("电脑未连接，请重新连接"))
                                .font(.orbisTitle())
                                .foregroundStyle(palette.text)
                                .multilineTextAlignment(.center)
                            Text(L10n.tr("暂时无法连接电脑，请检查网络并确认电脑上的 Orbis Host 已打开"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .multilineTextAlignment(.center)
                        }
                        Button {
                            store.reconnectSelectedHost()
                        } label: {
                            Text(L10n.tr("重新连接"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.accent)
                                .padding(.horizontal, 20)
                                .frame(minHeight: 48)
                                .neuSurface(inset: false, radius: OrbisRadius.control)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("orbis-bot-disconnected-retry")
                    } else if waking {
                        OrbisChatLoadingSkeleton(statusText: loadingStatusText)
                            .accessibilityIdentifier("orbis-bot-loading-skeleton")
                    } else if let err = store.botError, !err.isEmpty {
                        OrbisBotCharacterAvatar(avatarId: snap?.avatarId, status: "failed", size: 72, showStatusDot: true, ringColor: palette.base)
                        Text(err)
                            .font(.orbisBody())
                            .foregroundStyle(palette.error)
                            .multilineTextAlignment(.center)
                        Button {
                            if snap == nil { store.refreshHostBot() } else { store.openHostBot() }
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
                            Text(L10n.tr("挑选协作阵型或直接派发任务，在工作台查看进度"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .multilineTextAlignment(.center)
                        }
                        if store.connection == .secured && snap?.enabled != false {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    let chipHeight: CGFloat = 38
                                    if store.canOpenRemoteDesktop, let onRemoteDesktop {
                                        Button {
                                            OrbisHaptics.selectionChanged()
                                            onRemoteDesktop()
                                        } label: {
                                            HStack(spacing: 6) {
                                                OrbisRemoteDesktopGlyph(size: 15)
                                                Text(L10n.tr("远程桌面"))
                                                    .font(.orbisCaption(.semibold))
                                            }
                                            .foregroundStyle(palette.accent)
                                            .padding(.leading, orbisCapsuleIconPadding(height: chipHeight, glyphSize: 15))
                                            .padding(.trailing, orbisCapsuleTextPadding(height: chipHeight))
                                            .offset(x: orbisCapsuleOpticalShift(height: chipHeight, hasLeadingGlyph: true, hasTrailingGlyph: false))
                                            .frame(height: chipHeight)
                                            .background(palette.accent.opacity(palette.dark ? 0.14 : 0.08), in: Capsule())
                                            .neuSurface(inset: false, radius: chipHeight / 2, intensity: 0.35)
                                            .frame(minHeight: 44)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("orbis-bot-cold-remote-desktop")
                                    }
                                    ForEach(quickPrompts, id: \.self) { promptText in
                                        Button { sendColdPrompt(promptText) } label: {
                                            Text(promptText)
                                                .font(.orbisCaption(.medium))
                                                .foregroundStyle(palette.text)
                                                .padding(.horizontal, orbisCapsuleTextPadding(height: chipHeight))
                                                .frame(height: chipHeight)
                                                .neuSurface(inset: false, radius: chipHeight / 2, intensity: 0.35)
                                                .frame(minHeight: 44)
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(.horizontal, 2)
                                .padding(.vertical, 4)
                            }
                            .padding(.top, 6)

                            OrbisBotEmptyFormationCards(selected: coldFormation) { preset in
                                coldFormation = preset
                                coldFocused = true
                            }
                            .frame(maxWidth: 420)
                            .padding(.top, 4)
                        }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 28)
            }

            VStack(spacing: 0) {
                VStack(spacing: 0) {
                    OrbisDraftEditor(text: $coldInput, focused: $coldFocused,
                                     placeholder: L10n.tr("向 {0} 发送指令或提问…", snap?.name ?? "Orbis Bot"),
                                     ink: UIColor(palette.text), placeholderInk: UIColor(palette.secondary), tint: UIColor(palette.accent),
                                     font: .monospacedDigitSystemFont(ofSize: OrbisTextSize.body, weight: .regular),
                                     lineFragmentPadding: 0, submitsOnSoftwareReturn: false, identifier: "orbis-bot-cold-input",
                                     onEdit: { text, marked, _, _ in
                                         guard let key, store.activeConnection === owner, owner.botOpeningDraftKey == key else { return }
                                         coldInput = text
                                         owner.editBotOpeningDraft(text, key: key, persist: !marked)
                                     }, onSubmit: { if canSend { sendColdPrompt() } }, onCancel: { coldFocused = false })
                        .id(key)
                        .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 6)
                        .fixedSize(horizontal: false, vertical: true).frame(minHeight: 44)
                        .disabled(key == nil || store.botBusy)

                    HStack(alignment: .center, spacing: 8) {
                        if store.connection == .secured && snap?.enabled != false {
                            OrbisBotFormationSelector(
                                selected: $coldFormation,
                                enabled: !store.botBusy
                            )
                        }
                        Spacer(minLength: 0)
                        OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送消息"), tint: palette.accent, compact: true) {
                            if canSend { sendColdPrompt() }
                        }
                        .disabled(!canSend)
                        .accessibilityIdentifier("orbis-bot-cold-send")
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 4)
                    .padding(.bottom, 4)
                }
                .neuSurface(inset: true, radius: 24, intensity: 0.45, concentric: false, press: false)
                .overlay(
                    RoundedRectangle(cornerRadius: 24, style: .continuous)
                        .strokeBorder(coldFocused ? palette.accent.opacity(0.65) : .clear, lineWidth: 1.5)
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
                        .neuSurface(inset: selected, radius: OrbisRadius.control, intensity: 0.45)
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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var allowDelegation = false
    @State private var savedAllowDelegation = false
    @State private var autoTidyUp = true
    @State private var savedAutoTidyUp = true
    @State private var workerPermissions: [String: String] = [:]
    @State private var savedWorkerPermissions: [String: String] = [:]
    @State private var proposedPermissions: [String: String] = [:]
    @State private var editingPermissions = false
    @State private var activeDocKey: String = "soul"
    @State private var soulText: String = ""
    @State private var savedSoul: String = ""
    @State private var memoryText: String = ""
    @State private var savedMemory: String = ""
    @State private var topicNames: [String] = []
    @State private var draftTopics: [String: String] = [:]
    @State private var savedTopics: [String: String] = [:]
    @State private var selectedAvatarId: String = "mochi"
    @State private var savedAvatarId: String = "mochi"
    @State private var editedProjectDirs: [String] = []
    @State private var savedProjectDirs: [String] = []
    @State private var selectedEngineKind: String = "orbis"
    @State private var savedEngineKind: String = "orbis"
    @State private var loadedBotId: String = ""
    @State private var loadedRevision: Int = -1
    @State private var pendingSaveResultSeq: Int?
    @State private var confirmResetOpen = false
    @State private var confirmDeleteOpen = false
    @State private var confirmDeleteTopic: String?
    @State private var confirmEngineSwitchOpen = false
    @State private var confirmDiscardOpen = false
    @State private var showCodexPermissionInfo = false
    @State private var draftDispatchPool: BotDispatchPoolConfigUi?
    @State private var savedDispatchPool: BotDispatchPoolConfigUi?
    @State private var expandedPoolAgent: String = ""
    @State private var showDispatchPoolInfo = false
    @State private var isRefreshingPool = false
    @State private var poolRefreshNonce = 0

    private var hasUnsavedChanges: Bool {
        guard let snap = store.botSnapshot, loadedBotId == snap.botId else { return false }
        return isDirty(snap)
    }

    private var activeTopicName: String? {
        activeDocKey.hasPrefix("topic:") ? String(activeDocKey.dropFirst(6)) : nil
    }

    private func isTopicDirty(_ topic: String) -> Bool {
        (draftTopics[topic] ?? savedTopics[topic] ?? "") != (savedTopics[topic] ?? "")
    }

    private var activeDocBinding: Binding<String> {
        if activeDocKey == "soul" {
            return $soulText
        }
        if activeDocKey == "memory" {
            return $memoryText
        }
        if let topic = activeTopicName {
            return Binding(
                get: { draftTopics[topic] ?? savedTopics[topic] ?? "" },
                set: { draftTopics[topic] = $0 }
            )
        }
        return $soulText
    }

    private var activeDocAccessibilityId: String {
        if activeDocKey == "soul" { return "orbis-bot-soul-editor" }
        if activeDocKey == "memory" { return "orbis-bot-memory-editor" }
        return "orbis-bot-topic-editor"
    }

    private var activeDocCharCount: Int {
        if activeDocKey == "soul" { return soulText.count }
        if activeDocKey == "memory" { return memoryText.count }
        if let topic = activeTopicName { return (draftTopics[topic] ?? savedTopics[topic] ?? "").count }
        return 0
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        VStack(spacing: 16) {
            HStack {
                Text(L10n.tr("Bot 设置")).font(.orbisTitle()).foregroundStyle(palette.text)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) {
                    if hasUnsavedChanges {
                        confirmDiscardOpen = true
                    } else {
                        dismiss()
                    }
                }
                .accessibilityIdentifier("orbis-bot-settings-close")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // Section 1: Identity & Scope
                    VStack(alignment: .leading, spacing: 14) {
                        Text(L10n.tr("身份与范围"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        VStack(alignment: .leading, spacing: 8) {
                            Text(L10n.tr("Bot 头像")).font(.orbisLabel(.medium)).foregroundStyle(palette.text)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 10) {
                                    ForEach(orbisBotAvatarCatalog, id: \.id) { item in
                                        let chosen = selectedAvatarId == item.id
                                        Button {
                                            OrbisHaptics.selectionChanged()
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

                        OrbisBotEnginePicker(
                            options: snap?.availableEngines ?? defaultBotEngineOptions,
                            selectedKind: $selectedEngineKind,
                            disabled: store.connection != .secured || store.botBusy || snap == nil
                        )
                    }
                    .padding(16)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)

                    if let snap, let pool = snap.dispatchPool, !pool.agents.isEmpty {
                        dispatchPoolSection(palette: palette, snap: snap, pool: pool)
                    }

                    // Section 2: Permissions & Automation
                    VStack(alignment: .leading, spacing: 14) {
                        Text(L10n.tr("权限与自动化"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        if let snap, !snap.codexWorkerPermissionSettings.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack(spacing: 6) {
                                    Button {
                                        proposedPermissions = workerPermissions
                                        editingPermissions = true
                                    } label: {
                                        HStack(spacing: 8) {
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(L10n.tr("Codex 子会话权限"))
                                                    .font(.orbisBody(.semibold))
                                                    .foregroundStyle(palette.text)
                                                Text(workerPermissionSummary(snap))
                                                    .font(.orbisCaption())
                                                    .foregroundStyle(palette.secondary)
                                                    .lineLimit(2)
                                            }
                                            Spacer(minLength: 4)
                                            Image(systemName: "chevron.right")
                                                .font(.system(size: 13, weight: .semibold))
                                                .foregroundStyle(palette.secondary)
                                        }
                                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(store.botBusy || store.connection != .secured)
                                    .accessibilityIdentifier("orbis-bot-codex-permissions")

                                    Button {
                                        showCodexPermissionInfo.toggle()
                                    } label: {
                                        Image(systemName: showCodexPermissionInfo ? "info.circle.fill" : "info.circle")
                                            .font(.system(size: 16))
                                            .foregroundStyle(showCodexPermissionInfo ? palette.accent : palette.secondary)
                                            .frame(width: 40, height: 44)
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityLabel(L10n.tr("查看说明"))
                                }

                                if showCodexPermissionInfo {
                                    Text(L10n.tr("新建可写 Codex 任务和协作节点默认请求完全访问，不改变审批策略。生效后可联网，文件读写不受工作区限制，仍受电脑账户权限约束。可改选工作区可写、只读或跟随原生默认。"))
                                        .font(.orbisCaption())
                                        .foregroundStyle(palette.secondary)
                                        .padding(10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 16), intensity: 0.3)
                                }
                            }
                        }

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

                        Toggle(isOn: $autoTidyUp) {
                            Text(L10n.tr("自动整理记忆"))
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                        }
                        .toggleStyle(NeuToggleStyle())
                        .accessibilityIdentifier("orbis-bot-autotidy-toggle")
                    }
                    .padding(16)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)

                    if store.supportsHostBotSchedules {
                        OrbisBotSchedulesSection(store: store, snap: snap)
                    }

                    // Section 3: Rules & Memory (SOUL.md / MEMORY.md / memory/*.md)
                    rulesAndMemorySection(palette: palette, snap: snap)

                    // Section 4: Work Software & Email Connectors (ADR-0117)
                    BotConnectorsSettingsSection(store: store, palette: palette, snap: snap)

                    settingsActionsSection(palette: palette, snap: snap)
                }
                .padding(.vertical, 2)
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .interactiveDismissDisabled(hasUnsavedChanges)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-settings-sheet")
        .orbisBottomSheet(isPresented: $editingPermissions) {
            VStack {
                Text(L10n.tr("Codex 子会话权限")).font(.orbisTitle()).padding()
                OrbisPermissionChoices(settings: snap?.codexWorkerPermissionSettings ?? [], values: proposedPermissions,
                    currentValues: snap?.codexWorkerPermissions ?? [:], enabled: !store.botBusy && store.connection == .secured) { id, value in
                    proposedPermissions[id] = value
                }
                Button(L10n.tr("确认")) {
                    workerPermissions = proposedPermissions
                    editingPermissions = false
                }.frame(minHeight: 48)
            }.orbisSheet([.large])
        }
        .confirmationDialog(L10n.tr("删除 Bot"), isPresented: $confirmDeleteOpen, titleVisibility: .visible) {
            Button(L10n.tr("确认删除"), role: .destructive) {
                guard store.connection == .secured, let id = snap?.botId else { return }
                store.deleteHostBot(id)
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        }
        .confirmationDialog(snap?.name ?? "Orbis Bot", isPresented: $confirmResetOpen, titleVisibility: .visible) {
            Button(L10n.tr("开启新对话")) {
                guard store.connection == .secured else { return }
                store.resetHostBotSession()
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("将创建一个新的 Bot 对话。"))
        }
        .confirmationDialog(L10n.tr("确认删除专题"), isPresented: Binding(
            get: { confirmDeleteTopic != nil },
            set: { if !$0 { confirmDeleteTopic = nil } }
        ), titleVisibility: .visible) {
            Button(L10n.tr("确认删除"), role: .destructive) {
                if store.connection == .secured, let topic = confirmDeleteTopic, let snap = store.botSnapshot {
                    confirmDeleteTopic = nil
                    activeDocKey = "memory"
                    store.configureHostBot(
                        expectedRevision: snap.revision,
                        memoryTopics: [HostBotMemoryTopicPatch(topic: topic, content: nil)]
                    )
                }
            }
            Button(L10n.tr("取消"), role: .cancel) { confirmDeleteTopic = nil }
        } message: {
            if let topic = confirmDeleteTopic {
                Text("memory/\(topic).md")
            }
        }
        .confirmationDialog(L10n.tr("切换底座"), isPresented: $confirmEngineSwitchOpen, titleVisibility: .visible) {
            Button(L10n.tr("确认切换")) {
                if let currentSnap = store.botSnapshot {
                    performSave(currentSnap)
                }
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("切换底座将开启新对话，记忆与工作台任务会保留。"))
        }
        .confirmationDialog(L10n.tr("放弃更改"), isPresented: $confirmDiscardOpen, titleVisibility: .visible) {
            Button(L10n.tr("放弃更改"), role: .destructive) {
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        }
        .onChange(of: snap?.codexWorkerPermissionSettings) { _, _ in
            editingPermissions = false
            let next = snap?.codexWorkerPermissions ?? [:]
            if workerPermissions == savedWorkerPermissions {
                workerPermissions = next
            }
            savedWorkerPermissions = next
        }
        .onAppear {
            syncDraft(snap, forceReset: true)
            store.refreshHostBot()
            if let pool = snap?.dispatchPool, pool.agents.contains(where: { $0.models.isEmpty }) {
                triggerDispatchPoolRefresh()
            }
        }
        .onChange(of: "\(snap?.botId ?? ""):\(snap?.revision ?? -1)") { _, _ in
            syncDraft(store.botSnapshot, forceReset: false)
        }
        .onChange(of: snap?.dispatchPool) { _, nextPoolSnap in
            guard let curSnap = store.botSnapshot, curSnap.botId == loadedBotId else { return }
            let nextNorm = nextPoolSnap.map { normalizedDispatchPool($0.config, agents: $0.agents) }
            if draftDispatchPool == savedDispatchPool {
                draftDispatchPool = nextNorm
            }
            savedDispatchPool = nextNorm
        }
        .onChange(of: store.botPoolRefreshSequence) { _, _ in
            withAnimation(reduceMotion ? nil : InteractionMotion.state) {
                isRefreshingPool = false
            }
        }
        .onChange(of: store.botResultSequence) { _, nextSeq in
            guard let waitingSeq = pendingSaveResultSeq, nextSeq > waitingSeq else { return }
            pendingSaveResultSeq = nil
            let status = store.botLastResultStatus
            if status == "applied" || status == "unchanged" {
                dismiss()
            }
        }
    }

    @ViewBuilder
    private func settingsActionsSection(palette: OrbisPalette, snap: HostBotSnapshotUi?) -> some View {
        if let err = store.botError, !err.isEmpty {
            Text(err)
                .font(.orbisCaption(.medium))
                .foregroundStyle(palette.error)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 4)
        }

        let actionsDisabled = store.connection != .secured || store.botBusy || snap == nil
        if let snap, !snap.isDefault {
            Button { confirmDeleteOpen = true } label: {
                Text(L10n.tr("删除 Bot"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.error)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
            }
            .buttonStyle(.plain)
            .disabled(actionsDisabled)
        }

        HStack(spacing: 12) {
            Button { confirmResetOpen = true } label: {
                Text(L10n.tr("开启新对话"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
            }
            .buttonStyle(.plain)
            .disabled(actionsDisabled)
            .accessibilityIdentifier("orbis-bot-reset")

            Button {
                guard let snap else { return }
                if selectedEngineKind != savedEngineKind {
                    confirmEngineSwitchOpen = true
                } else {
                    performSave(snap)
                }
            } label: {
                Text(L10n.tr("保存"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.accent)
                    .frame(maxWidth: .infinity, minHeight: 48)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
            }
            .buttonStyle(.plain)
            .disabled(actionsDisabled)
            .accessibilityIdentifier("orbis-bot-save")
        }
    }

    private func isDirty(_ snap: HostBotSnapshotUi) -> Bool {
        soulText != savedSoul ||
            memoryText != savedMemory ||
            topicNames.contains(where: { isTopicDirty($0) }) ||
            allowDelegation != savedAllowDelegation ||
            autoTidyUp != savedAutoTidyUp ||
            selectedAvatarId != savedAvatarId ||
            editedProjectDirs != savedProjectDirs ||
            (!snap.codexWorkerPermissionSettings.isEmpty && workerPermissions != snap.codexWorkerPermissions) ||
            selectedEngineKind != savedEngineKind ||
            isDispatchPoolDirty(snap)
    }

    private func isDispatchPoolDirty(_ snap: HostBotSnapshotUi) -> Bool {
        guard let pool = snap.dispatchPool else { return false }
        return normalizedDispatchPool(draftDispatchPool, agents: pool.agents) !=
            normalizedDispatchPool(savedDispatchPool, agents: pool.agents)
    }

    private func normalizedDispatchPool(_ cfg: BotDispatchPoolConfigUi?, agents: [BotDispatchPoolCatalogAgentUi]) -> BotDispatchPoolConfigUi {
        let baseEnabled = cfg?.enabledAgents ?? agents.filter(\.enabled).map(\.agentKind)
        let validKinds = Set(agents.map(\.agentKind))
        let enabled = agents.map(\.agentKind).filter { baseEnabled.contains($0) && validKinds.contains($0) }
        var allowed: [String: [String]] = [:]
        if let rawAllowed = cfg?.allowedModels {
            for (k, list) in rawAllowed where validKinds.contains(k) {
                let agentModels = agents.first(where: { $0.agentKind == k })?.models.map(\.id) ?? []
                if !agentModels.isEmpty && Set(list) == Set(agentModels) { continue }
                allowed[k] = list
            }
        }
        var dw = cfg?.defaultWorker
        if let cur = dw {
            if !enabled.contains(cur.agentKind) {
                dw = nil
            } else if let m = cur.model, let allowList = allowed[cur.agentKind], !allowList.contains(m) {
                dw = BotDispatchDefaultWorkerUi(agentKind: cur.agentKind, model: nil, thinking: cur.thinking)
            }
        }
        return BotDispatchPoolConfigUi(
            enabledAgents: enabled,
            allowedModels: allowed.isEmpty ? nil : allowed,
            defaultWorker: dw
        )
    }

    private func mutateDispatchPool(_ snap: HostBotSnapshotUi, _ body: (inout BotDispatchPoolConfigUi) -> Void) {
        guard let pool = snap.dispatchPool else { return }
        var next = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        body(&next)
        draftDispatchPool = normalizedDispatchPool(next, agents: pool.agents)
    }

    private func isPoolAgentEnabled(_ kind: String, pool: BotDispatchPoolSnapshotUi) -> Bool {
        let norm = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        return norm.enabledAgents?.contains(kind) ?? true
    }

    private func isPoolModelAllowed(_ kind: String, modelId: String, pool: BotDispatchPoolSnapshotUi) -> Bool {
        let norm = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        guard let list = norm.allowedModels?[kind] else { return true }
        return list.contains(modelId)
    }

    private func hasPoolModelFilter(_ kind: String, pool: BotDispatchPoolSnapshotUi) -> Bool {
        let norm = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        return norm.allowedModels?[kind] != nil
    }

    private func triggerDispatchPoolRefresh() {
        guard store.connection == .secured, !isRefreshingPool else { return }
        poolRefreshNonce &+= 1
        let nonce = poolRefreshNonce
        withAnimation(reduceMotion ? nil : InteractionMotion.state) {
            isRefreshingPool = true
        }
        store.controlHostBot(action: "refresh_dispatch_pool")
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(4.5))
            if poolRefreshNonce == nonce && isRefreshingPool {
                withAnimation(reduceMotion ? nil : InteractionMotion.state) {
                    isRefreshingPool = false
                }
            }
        }
    }

    private func poolAgentModelSummary(_ agent: BotDispatchPoolCatalogAgentUi, pool: BotDispatchPoolSnapshotUi) -> String {
        guard isPoolAgentEnabled(agent.agentKind, pool: pool) else { return L10n.tr("未启用调度") }
        let norm = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        guard let list = norm.allowedModels?[agent.agentKind] else {
            if agent.models.isEmpty && isRefreshingPool { return L10n.tr("正在读取模型…") }
            return agent.models.isEmpty ? L10n.tr("全部模型") : L10n.tr("全部模型 ({0})", "\(agent.models.count)")
        }
        if list.isEmpty { return L10n.tr("未开放模型") }
        return agent.models.isEmpty
            ? L10n.tr("已限定 {0} 个模型", "\(list.count)")
            : L10n.tr("已选 {0}/{1} 个模型", "\(list.count)", "\(agent.models.count)")
    }

    @ViewBuilder
    private func dispatchPoolSection(palette: OrbisPalette, snap: HostBotSnapshotUi, pool: BotDispatchPoolSnapshotUi) -> some View {
        let controlsDisabled = store.connection != .secured || store.botBusy || pendingSaveResultSeq != nil
        let norm = normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        let enabledKinds = norm.enabledAgents ?? []
        let chipPad = orbisCapsuleTextPadding(height: 34)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text(L10n.tr("可调度 Agent 与模型"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                Button {
                    OrbisHaptics.selectionChanged()
                    triggerDispatchPoolRefresh()
                } label: {
                    TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: !isRefreshingPool || reduceMotion)) { timeline in
                        let angle = isRefreshingPool && !reduceMotion
                            ? (timeline.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 0.9) / 0.9) * 360.0
                            : 0.0
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(isRefreshingPool ? palette.accent : palette.secondary)
                            .rotationEffect(.degrees(angle))
                            .frame(width: 40, height: 40)
                            .contentShape(Rectangle())
                    }
                }
                .buttonStyle(.plain)
                .disabled(controlsDisabled || isRefreshingPool)
                .accessibilityLabel(L10n.tr(isRefreshingPool ? "正在读取模型…" : "刷新模型列表"))
                .accessibilityIdentifier("orbis-bot-dispatch-pool-refresh")

                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduceMotion ? nil : .orbisCollapse) {
                        showDispatchPoolInfo.toggle()
                    }
                } label: {
                    Image(systemName: showDispatchPoolInfo ? "info.circle.fill" : "info.circle")
                        .font(.system(size: 16))
                        .foregroundStyle(showDispatchPoolInfo ? palette.accent : palette.secondary)
                        .frame(width: 40, height: 40)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L10n.tr("查看说明"))
            }

            if showDispatchPoolInfo {
                Text(L10n.tr("勾选允许此 Bot 派工调度的编码 Agent 与模型；未启用的不会暴露给 Bot。跨任务选型偏好可在 MEMORY.md 中记录。"))
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 16), intensity: 0.3)
                    .transition(.opacity.combined(with: .move(edge: .top)))
            }

            ForEach(pool.agents) { agent in
                let kind = agent.agentKind
                let agentOn = isPoolAgentEnabled(kind, pool: pool)
                let isExpanded = agentOn && expandedPoolAgent == kind && !agent.models.isEmpty
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        AgentEmblem(kind: kind, size: 18, recessed: false)
                            .opacity(agentOn ? 1.0 : 0.4)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(AgentCatalog.botDisplayName(for: kind))
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(agentOn ? palette.text : palette.secondary)
                            Text(poolAgentModelSummary(agent, pool: pool))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                        }
                        Spacer(minLength: 4)
                        if agentOn && !agent.models.isEmpty {
                            Button {
                                OrbisHaptics.selectionChanged()
                                withAnimation(reduceMotion ? nil : .orbisCollapse) {
                                    expandedPoolAgent = isExpanded ? "" : kind
                                }
                            } label: {
                                Text(L10n.tr(isExpanded ? "收起" : "模型"))
                                    .font(.orbisCaption(isExpanded ? .semibold : .medium))
                                    .foregroundStyle(isExpanded ? palette.accent : palette.secondary)
                                    .padding(.horizontal, chipPad)
                                    .frame(height: 34)
                                    .neuSurface(inset: isExpanded, radius: 17, intensity: isExpanded ? 0.4 : 0.25)
                            }
                            .buttonStyle(.plain)
                        }
                        Toggle("", isOn: Binding(
                            get: { agentOn },
                            set: { nextOn in
                                withAnimation(reduceMotion ? nil : .orbisCollapse) {
                                    mutateDispatchPool(snap) { draft in
                                        var list = draft.enabledAgents ?? []
                                        if nextOn {
                                            if !list.contains(kind) { list.append(kind) }
                                        } else {
                                            list.removeAll(where: { $0 == kind })
                                        }
                                        draft.enabledAgents = list
                                    }
                                    if !nextOn && expandedPoolAgent == kind {
                                        expandedPoolAgent = ""
                                    }
                                }
                            }
                        ))
                        .labelsHidden()
                        .toggleStyle(NeuToggleStyle())
                        .disabled(controlsDisabled)
                        .accessibilityIdentifier("orbis-bot-pool-toggle-\(kind)")
                    }

                    if isExpanded {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                if hasPoolModelFilter(kind, pool: pool) {
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduceMotion ? nil : InteractionMotion.state) {
                                            mutateDispatchPool(snap) { draft in
                                                draft.allowedModels?[kind] = nil
                                            }
                                        }
                                    } label: {
                                        Text(L10n.tr("全选"))
                                            .font(.orbisCaption(.medium))
                                            .foregroundStyle(palette.secondary)
                                            .padding(.horizontal, chipPad)
                                            .frame(height: 34)
                                            .neuSurface(inset: false, radius: 17, intensity: 0.25)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(controlsDisabled)
                                }
                                ForEach(agent.models) { m in
                                    let allowed = isPoolModelAllowed(kind, modelId: m.id, pool: pool)
                                    Button {
                                        OrbisHaptics.selectionChanged()
                                        withAnimation(reduceMotion ? nil : InteractionMotion.state) {
                                            mutateDispatchPool(snap) { draft in
                                                let allIds = agent.models.map(\.id)
                                                var cur = draft.allowedModels?[kind] ?? allIds
                                                if let idx = cur.firstIndex(of: m.id) {
                                                    cur.remove(at: idx)
                                                } else {
                                                    cur.append(m.id)
                                                }
                                                var map = draft.allowedModels ?? [:]
                                                if !allIds.isEmpty && Set(cur) == Set(allIds) {
                                                    map.removeValue(forKey: kind)
                                                } else {
                                                    map[kind] = cur
                                                }
                                                draft.allowedModels = map.isEmpty ? nil : map
                                            }
                                        }
                                    } label: {
                                        Text(m.label)
                                            .font(.orbisCaption(allowed ? .semibold : .medium))
                                            .foregroundStyle(allowed ? palette.accent : palette.secondary)
                                            .padding(.horizontal, chipPad)
                                            .frame(height: 34)
                                            .neuSurface(inset: allowed, radius: 17, intensity: allowed ? 0.45 : 0.2)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(controlsDisabled)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }
                }
            }

            if !enabledKinds.isEmpty {
                HStack(spacing: 8) {
                    Text(L10n.tr("默认工人"))
                        .font(.orbisBody(.medium))
                        .foregroundStyle(palette.text)
                    Spacer()
                    Menu {
                        Button(L10n.tr("自动择优")) {
                            mutateDispatchPool(snap) { $0.defaultWorker = nil }
                        }
                        ForEach(enabledKinds, id: \.self) { kind in
                            Button(AgentCatalog.botDisplayName(for: kind)) {
                                mutateDispatchPool(snap) {
                                    if $0.defaultWorker?.agentKind != kind {
                                        $0.defaultWorker = BotDispatchDefaultWorkerUi(agentKind: kind)
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(norm.defaultWorker.map { AgentCatalog.botDisplayName(for: $0.agentKind) } ?? L10n.tr("自动择优"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.accent)
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.secondary)
                        }
                        .padding(.horizontal, 12)
                        .frame(height: 36)
                        .neuSurface(inset: false, radius: 18, intensity: 0.3)
                    }
                    .disabled(controlsDisabled)
                }
            }
        }
        .padding(16)
        .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)
    }

    private func performSave(_ snap: HostBotSnapshotUi) {
        guard store.connection == .secured, !store.botBusy, loadedBotId == snap.botId else { return }
        guard isDirty(snap) else {
            dismiss()
            return
        }
        let rev = snap.revision
        let soulPatch = soulText != savedSoul ? soulText : nil
        let memoryPatch = memoryText != savedMemory ? memoryText : nil
        let topicPatches: [HostBotMemoryTopicPatch] = topicNames.compactMap { topic in
            let draftVal = draftTopics[topic] ?? savedTopics[topic] ?? ""
            guard draftVal != (savedTopics[topic] ?? "") else { return nil }
            return HostBotMemoryTopicPatch(topic: topic, content: draftVal)
        }
        let delegationPatch = allowDelegation != savedAllowDelegation ? allowDelegation : nil
        let tidyPatch = autoTidyUp != savedAutoTidyUp ? autoTidyUp : nil
        let avatarPatch = selectedAvatarId != savedAvatarId ? selectedAvatarId : nil
        let dirsPatch = editedProjectDirs != savedProjectDirs ? editedProjectDirs : nil
        let permPatch = !snap.codexWorkerPermissionSettings.isEmpty && workerPermissions != snap.codexWorkerPermissions ? workerPermissions : nil
        let enginePatch = selectedEngineKind != savedEngineKind ? selectedEngineKind : nil
        let poolPatch: BotDispatchPoolConfigUi? = {
            guard let pool = snap.dispatchPool, isDispatchPoolDirty(snap) else { return nil }
            return normalizedDispatchPool(draftDispatchPool, agents: pool.agents)
        }()

        pendingSaveResultSeq = store.botResultSequence
        store.configureHostBot(
            expectedRevision: rev,
            soul: soulPatch,
            memory: memoryPatch,
            memoryTopics: topicPatches.isEmpty ? nil : topicPatches,
            allowApprovalDelegation: delegationPatch,
            autoTidyUp: tidyPatch,
            avatarId: avatarPatch,
            projectDirs: dirsPatch,
            codexWorkerPermissions: permPatch,
            engineKind: enginePatch,
            dispatchPool: poolPatch
        )
    }

    @ViewBuilder
    private func rulesAndMemorySection(palette: OrbisPalette, snap: HostBotSnapshotUi?) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text(L10n.tr("准则与记忆"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                Spacer()
                Text("\(activeDocCharCount)")
                    .font(.orbisCaption(mono: true))
                    .foregroundStyle(palette.secondary)
                    .monospacedDigit()
                if let topic = activeTopicName {
                    Button {
                        confirmDeleteTopic = topic
                    } label: {
                        Text(L10n.tr("删除专题"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.error)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.connection != .secured || store.botBusy || snap == nil)
                    .accessibilityIdentifier("orbis-bot-delete-topic")
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    docTabButton(
                        key: "soul",
                        label: "SOUL.md",
                        dirty: soulText != savedSoul,
                        palette: palette
                    )
                    docTabButton(
                        key: "memory",
                        label: "MEMORY.md",
                        dirty: memoryText != savedMemory,
                        palette: palette
                    )
                    ForEach(topicNames, id: \.self) { topic in
                        docTabButton(
                            key: "topic:\(topic)",
                            label: "\(topic).md",
                            dirty: isTopicDirty(topic),
                            palette: palette
                        )
                    }
                }
                .padding(.vertical, 2)
            }

            TextEditor(text: activeDocBinding)
                .font(.orbisBody())
                .scrollContentBackground(.hidden)
                .frame(minHeight: 180)
                .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 16), padding: 12)
                .accessibilityIdentifier(activeDocAccessibilityId)
        }
        .padding(16)
        .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)
    }

    @ViewBuilder
    private func docTabButton(key: String, label: String, dirty: Bool, palette: OrbisPalette) -> some View {
        let selected = activeDocKey == key
        let tabHeight: CGFloat = 34
        let startPad = orbisCapsuleTextPadding(height: tabHeight)
        let endPad = dirty ? orbisCapsuleIconPadding(height: tabHeight, glyphSize: 6) : startPad
        Button {
            OrbisHaptics.selectionChanged()
            activeDocKey = key
        } label: {
            HStack(spacing: 5) {
                Text(label)
                    .font(.orbisCaption(selected ? .semibold : .medium))
                    .foregroundStyle(selected ? palette.accent : palette.secondary)
                if dirty {
                    Circle()
                        .fill(palette.warning)
                        .frame(width: 6, height: 6)
                }
            }
            .padding(.leading, startPad)
            .padding(.trailing, endPad)
            .offset(x: orbisCapsuleOpticalShift(height: tabHeight, hasLeadingGlyph: false, hasTrailingGlyph: dirty))
            .frame(height: tabHeight)
            .neuSurface(inset: selected, radius: tabHeight / 2, intensity: selected ? 0.5 : 0.25)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("orbis-bot-doc-tab-\(key)")
    }

    private func workerPermissionSummary(_ snap: HostBotSnapshotUi) -> String {
        let selected = snap.codexWorkerPermissionSettings.compactMap { setting -> String? in
            guard let option = setting.options.first(where: { !$0.value.isEmpty && $0.value == workerPermissions[setting.id] }) else { return nil }
            return L10n.hostText(setting.label) + ": " + L10n.hostText(option.label)
        }
        return selected.isEmpty ? L10n.hostText("跟随原生默认") : selected.joined(separator: "  ")
    }

    private func syncDraft(_ snap: HostBotSnapshotUi?, forceReset: Bool) {
        guard let snap else { return }
        let botSwitched = !loadedBotId.isEmpty && loadedBotId != snap.botId
        if !forceReset && !botSwitched && snap.revision == loadedRevision { return }
        let isInitial = forceReset || botSwitched || loadedRevision < 0

        let nextTopicNames = snap.memoryTopics.map(\.topic)
        let nextSavedTopics = Dictionary(uniqueKeysWithValues: snap.memoryTopics.map { ($0.topic, $0.content) })
        let nextAvatarId = resolvedBotAvatarId(snap.avatarId)
        let nextPerms = snap.codexWorkerPermissions
        let nextEngineKind = snap.engineKind
        let nextPool = snap.dispatchPool.map { normalizedDispatchPool($0.config, agents: $0.agents) }

        if isInitial {
            allowDelegation = snap.allowApprovalDelegation
            autoTidyUp = snap.autoTidyUp
            editingPermissions = false
            workerPermissions = nextPerms
            draftDispatchPool = nextPool
            expandedPoolAgent = ""
            soulText = snap.soul
            memoryText = snap.memory
            draftTopics = nextSavedTopics
            selectedAvatarId = nextAvatarId
            editedProjectDirs = snap.projectDirs
            selectedEngineKind = nextEngineKind
            if botSwitched || (activeTopicName != nil && nextSavedTopics[activeTopicName!] == nil) {
                activeDocKey = "soul"
            }
        } else {
            // Preserve locally modified fields when a background snapshot arrives for the same bot.
            if allowDelegation == savedAllowDelegation { allowDelegation = snap.allowApprovalDelegation }
            if autoTidyUp == savedAutoTidyUp { autoTidyUp = snap.autoTidyUp }
            if workerPermissions == savedWorkerPermissions { workerPermissions = nextPerms }
            if draftDispatchPool == savedDispatchPool { draftDispatchPool = nextPool }
            if soulText == savedSoul { soulText = snap.soul }
            if memoryText == savedMemory { memoryText = snap.memory }
            if selectedAvatarId == savedAvatarId { selectedAvatarId = nextAvatarId }
            if editedProjectDirs == savedProjectDirs { editedProjectDirs = snap.projectDirs }
            if selectedEngineKind == savedEngineKind { selectedEngineKind = nextEngineKind }
            var mergedTopics: [String: String] = [:]
            for topic in nextTopicNames {
                let prevDraft = draftTopics[topic]
                let prevSaved = savedTopics[topic]
                let wasDirty = prevDraft != nil && prevSaved != nil && prevDraft != prevSaved
                mergedTopics[topic] = wasDirty ? prevDraft! : (nextSavedTopics[topic] ?? "")
            }
            draftTopics = mergedTopics
            if let topic = activeTopicName, nextSavedTopics[topic] == nil {
                activeDocKey = "memory"
            }
        }

        savedAllowDelegation = snap.allowApprovalDelegation
        savedAutoTidyUp = snap.autoTidyUp
        savedWorkerPermissions = nextPerms
        savedDispatchPool = nextPool
        savedSoul = snap.soul
        savedMemory = snap.memory
        topicNames = nextTopicNames
        savedTopics = nextSavedTopics
        savedAvatarId = nextAvatarId
        savedProjectDirs = snap.projectDirs
        savedEngineKind = nextEngineKind
        loadedBotId = snap.botId
        loadedRevision = snap.revision
    }
}

struct BotActivityLog: View {
    let lines: [String]
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    var body: some View {
        if !lines.isEmpty {
            let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
            DisclosureGroup(L10n.tr("任务活动")) {
                Text(verbatim: lines.joined(separator: "\n"))
                    .font(.orbisCaption(mono: true))
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .monospacedDigit()
                    .padding(10)
                    .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: OrbisRadius.cardPadding), intensity: 0.3)
                    .padding(.top, 4)
            }
            .font(.orbisCaption(.medium))
            .tint(palette.secondary)
        }
    }
}

// MARK: - Work Software & Email Connectors (ADR-0117)

private func botConnectorKindLabel(_ kind: String) -> String {
    switch kind {
    case "feishu": return L10n.tr("飞书 / Lark")
    case "wecom": return L10n.tr("企业微信")
    case "dingtalk": return L10n.tr("钉钉")
    case "email": return L10n.tr("邮箱")
    case "slack": return "Slack"
    case "webhook": return "Webhook"
    default: return kind
    }
}

private func botConnectorStatusLabel(_ status: String) -> String {
    switch status {
    case "connected": return L10n.tr("已连接")
    case "connecting": return L10n.tr("连接中")
    case "idle": return L10n.tr("待命")
    case "error": return L10n.tr("连接异常")
    default: return L10n.tr("已暂停")
    }
}

private func botConnectorStatusColor(_ status: String, palette: OrbisPalette) -> Color {
    switch status {
    case "connected": return palette.success
    case "connecting", "idle": return palette.warning
    case "error": return palette.error
    default: return palette.faint
    }
}

private func botConnectorSafetyBadge(_ c: BotConnectorSummaryUi) -> String {
    if c.kind == "email" {
        return c.allowDirectSend ? L10n.tr("允许直发") : L10n.tr("仅草稿")
    }
    switch c.whoCanAsk {
    case "allowlist": return L10n.tr("指定成员")
    case "anyone": return L10n.tr("全员可问")
    default: return L10n.tr("仅限本人")
    }
}

private func botConnectorEmailPresetLabel(_ preset: String) -> String {
    switch preset {
    case "qq": return L10n.tr("QQ 邮箱")
    case "163": return L10n.tr("网易 163")
    case "126": return L10n.tr("网易 126")
    case "tencent_exmail": return L10n.tr("腾讯企业邮")
    case "aliyun_qiye": return L10n.tr("阿里企业邮")
    case "feishu_mail": return L10n.tr("飞书邮箱")
    case "gmail": return "Gmail"
    case "outlook": return "Outlook / Office 365"
    default: return L10n.tr("自定义 IMAP/SMTP")
    }
}

struct BotConnectorsSettingsSection: View {
    @ObservedObject var store: OrbisStore
    let palette: OrbisPalette
    let snap: HostBotSnapshotUi?

    @State private var editorPresented = false
    @State private var editingConnector: BotConnectorSummaryUi? = nil
    @State private var confirmDeleteTarget: BotConnectorSummaryUi? = nil
    @State private var copiedSecret = false

    private var connectors: [BotConnectorSummaryUi] { snap?.connectors ?? [] }
    private var secured: Bool { store.connection == .secured }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.tr("工作渠道与邮箱"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    Text(L10n.tr("绑定飞书、企微、钉钉、Slack、邮箱或 Webhook，随时从工作软件直接找 Bot。"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                }
                Spacer(minLength: 6)
                if store.supportsHostBotConnectors {
                    Button {
                        editingConnector = nil
                        store.clearConnectorTestResult()
                        editorPresented = true
                    } label: {
                        Text(L10n.tr("添加渠道"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.accent)
                            .padding(.horizontal, 12)
                            .frame(minHeight: 34)
                            .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.45)
                    }
                    .buttonStyle(.plain)
                    .disabled(!secured || store.botBusy)
                    .accessibilityIdentifier("orbis-bot-add-connector")
                }
            }

            if !store.supportsHostBotConnectors {
                Text(L10n.tr("需升级宿主机以使用工作渠道"))
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(12)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            } else {
                if let res = store.connectorTestResult {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(res.ok ? palette.success : palette.error)
                            .frame(width: 7, height: 7)
                        Text(verbatim: res.latencyMs.map { "\(res.detail) (\($0) ms)" } ?? res.detail)
                            .font(.orbisCaption(.medium))
                            .foregroundStyle(res.ok ? palette.success : palette.error)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button {
                            store.clearConnectorTestResult()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(palette.secondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                }

                if connectors.isEmpty {
                    Text(L10n.tr("暂未配置外部渠道。添加飞书、企微、钉钉或邮箱后，无需打开 Orbis 也能随时协作。"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(12)
                        .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.3)
                } else {
                    VStack(spacing: 10) {
                        ForEach(connectors) { connector in
                            connectorCard(connector)
                        }
                    }
                }
            }
        }
        .padding(16)
        .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)
        .sheet(isPresented: $editorPresented) {
            BotConnectorEditorSheet(
                store: store,
                palette: palette,
                existing: editingConnector,
                onDismiss: { editorPresented = false }
            )
        }
        .confirmationDialog(
            L10n.tr("删除工作渠道"),
            isPresented: Binding(
                get: { confirmDeleteTarget != nil },
                set: { if !$0 { confirmDeleteTarget = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(L10n.tr("确认删除"), role: .destructive) {
                if let target = confirmDeleteTarget {
                    store.removeBotConnector(target.id)
                }
                confirmDeleteTarget = nil
            }
            Button(L10n.tr("取消"), role: .cancel) { confirmDeleteTarget = nil }
        } message: {
            if let target = confirmDeleteTarget {
                Text(L10n.tr("将移除「{0}」并清理已保存凭证。", target.label))
            }
        }
        .alert(
            L10n.tr("Webhook 签名密钥（仅显示一次）"),
            isPresented: Binding(
                get: { store.generatedWebhookSecret != nil },
                set: { if !$0 { store.dismissGeneratedWebhookSecret(); copiedSecret = false } }
            )
        ) {
            Button(copiedSecret ? L10n.tr("已复制") : L10n.tr("复制密钥")) {
                if let secret = store.generatedWebhookSecret {
                    UIPasteboard.general.string = secret
                    copiedSecret = true
                }
                store.dismissGeneratedWebhookSecret()
            }
            Button(L10n.tr("我已保存"), role: .cancel) {
                store.dismissGeneratedWebhookSecret()
                copiedSecret = false
            }
        } message: {
            Text(verbatim: (store.generatedWebhookSecret ?? "") + "\n" + L10n.tr("请立即复制保存，关闭后将不再明文显示。"))
        }
    }

    @ViewBuilder
    private func connectorCard(_ c: BotConnectorSummaryUi) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                Text(botConnectorKindLabel(c.kind))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.accent)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .neuSurface(inset: true, radius: 8, intensity: 0.35)

                Text(c.label)
                    .font(.orbisBody(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Toggle("", isOn: Binding(
                    get: { c.enabled },
                    set: { next in
                        guard secured, !store.botBusy else { return }
                        store.upsertBotConnector([
                            "id": c.id,
                            "kind": c.kind,
                            "label": c.label,
                            "enabled": next,
                        ])
                    }
                ))
                .labelsHidden()
                .toggleStyle(NeuToggleStyle())
                .disabled(!secured || store.botBusy)
            }

            HStack(spacing: 8) {
                Circle()
                    .fill(botConnectorStatusColor(c.status, palette: palette))
                    .frame(width: 7, height: 7)
                Text(botConnectorStatusLabel(c.status))
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(botConnectorStatusColor(c.status, palette: palette))
                Text("·")
                    .font(.orbisCaption())
                    .foregroundStyle(palette.faint)
                Text(botConnectorSafetyBadge(c))
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(c.kind == "email" && c.allowDirectSend ? palette.warning : palette.secondary)
            }

            if let hint = c.howToAsk, !hint.isEmpty {
                Text(hint)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
            }

            if let err = c.lastError, !err.isEmpty {
                Text(err)
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(palette.error)
            }

            HStack(spacing: 10) {
                Button {
                    store.testBotConnector(connectorId: c.id)
                } label: {
                    Text(store.connectorTestBusy ? L10n.tr("测试中…") : L10n.tr("测试"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.accent)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 32)
                        .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.4)
                }
                .buttonStyle(.plain)
                .disabled(!secured || store.connectorTestBusy)

                Button {
                    editingConnector = c
                    store.clearConnectorTestResult()
                    editorPresented = true
                } label: {
                    Text(L10n.tr("编辑"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.text)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 32)
                        .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.4)
                }
                .buttonStyle(.plain)
                .disabled(!secured || store.botBusy)

                Spacer()

                Button {
                    confirmDeleteTarget = c
                } label: {
                    Text(L10n.tr("删除"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.error)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 32)
                        .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.4)
                }
                .buttonStyle(.plain)
                .disabled(!secured || store.botBusy)
            }
            .padding(.top, 2)
        }
        .padding(12)
        .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.35)
    }
}

private struct BotConnectorEditorSheet: View {
    @ObservedObject var store: OrbisStore
    let palette: OrbisPalette
    let existing: BotConnectorSummaryUi?
    let onDismiss: () -> Void

    private static let allKinds = ["feishu", "wecom", "dingtalk", "email", "slack", "webhook"]
    private static let emailPresets = ["qq", "163", "126", "tencent_exmail", "aliyun_qiye", "feishu_mail", "gmail", "outlook", "custom"]

    @State private var kind: String = "feishu"
    @State private var label: String = ""
    @State private var enabled: Bool = true

    // Public fields
    @State private var appId: String = ""
    @State private var corpId: String = ""
    @State private var agentId: String = ""
    @State private var botIdField: String = ""
    @State private var emailPreset: String = "qq"
    @State private var emailAddress: String = ""
    @State private var allowDirectSend: Bool = false
    @State private var imapHost: String = ""
    @State private var imapPort: String = "993"
    @State private var smtpHost: String = ""
    @State private var smtpPort: String = "465"
    @State private var webhookUrl: String = ""
    @State private var inboundPath: String = ""

    // Write-only secrets
    @State private var secretPrimary: String = ""
    @State private var secretSecondary: String = ""

    // Access policy
    @State private var showAdvanced: Bool = false
    @State private var whoCanAsk: String = "owner_only"
    @State private var ownerIdsText: String = ""
    @State private var allowedChatIdsText: String = ""
    @State private var nonOwnerDecisionMode: String = "manual"

    private var isEdit: Bool { existing != nil }
    private var secretPlaceholder: String {
        isEdit ? L10n.tr("已保存（留空保持不变）") : L10n.tr("必填")
    }

    private func buildPayload() -> [String: Any] {
        var publicCfg: [String: Any] = [:]
        var secrets: [String: Any] = [:]
        switch kind {
        case "feishu":
            if !appId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["appId"] = appId.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["appSecret"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        case "wecom":
            if !corpId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["corpId"] = corpId.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !agentId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["agentId"] = agentId.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !botIdField.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["botId"] = botIdField.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["botSecret"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        case "dingtalk":
            if !appId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["appId"] = appId.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["clientSecret"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        case "email":
            publicCfg["preset"] = emailPreset
            if !emailAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["email"] = emailAddress.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            publicCfg["allowDirectSend"] = allowDirectSend
            if emailPreset == "custom" {
                if !imapHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    publicCfg["imapHost"] = imapHost.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                if let p = Int(imapPort.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    publicCfg["imapPort"] = p
                }
                if !smtpHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    publicCfg["smtpHost"] = smtpHost.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                if let p = Int(smtpPort.trimmingCharacters(in: .whitespacesAndNewlines)) {
                    publicCfg["smtpPort"] = p
                }
            }
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["authCode"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        case "slack":
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["botToken"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !secretSecondary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["appToken"] = secretSecondary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        case "webhook":
            if !webhookUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["outboundUrl"] = webhookUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !inboundPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                publicCfg["inboundPath"] = inboundPath.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if !secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                secrets["signingSecret"] = secretPrimary.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        default:
            break
        }

        let ownerIds = ownerIdsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        let chatIds = allowedChatIdsText.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var access: [String: Any] = [
            "whoCanAsk": whoCanAsk,
            "ownerIds": ownerIds,
            "allowedChatIds": chatIds,
            "nonOwnerDecisionMode": nonOwnerDecisionMode,
        ]
        if ownerIds.isEmpty { access.removeValue(forKey: "ownerIds") }
        if chatIds.isEmpty { access.removeValue(forKey: "allowedChatIds") }

        var payload: [String: Any] = [
            "kind": kind,
            "label": label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? botConnectorKindLabel(kind) : label.trimmingCharacters(in: .whitespacesAndNewlines),
            "enabled": enabled,
            "publicConfig": publicCfg,
            "access": access,
        ]
        if let id = existing?.id { payload["id"] = id }
        if !secrets.isEmpty { payload["secrets"] = secrets }
        return payload
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !isEdit {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(L10n.tr("渠道类型"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 96), spacing: 8)], spacing: 8) {
                                ForEach(Self.allKinds, id: \.self) { k in
                                    Button {
                                        kind = k
                                        secretPrimary = ""
                                        secretSecondary = ""
                                    } label: {
                                        Text(botConnectorKindLabel(k))
                                            .font(.orbisCaption(kind == k ? .semibold : .medium))
                                            .foregroundStyle(kind == k ? palette.accent : palette.text)
                                            .frame(maxWidth: .infinity, minHeight: 36)
                                            .neuSurface(inset: kind == k, radius: OrbisRadius.control, intensity: 0.45)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    fieldRow(title: L10n.tr("显示名称")) {
                        TextField(botConnectorKindLabel(kind), text: $label)
                            .textFieldStyle(.plain)
                            .padding(10)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }

                    Toggle(isOn: $enabled) {
                        Text(L10n.tr("启用此渠道"))
                            .font(.orbisBody(.semibold))
                            .foregroundStyle(palette.text)
                    }
                    .toggleStyle(NeuToggleStyle())

                    kindFields

                    DisclosureGroup(L10n.tr("高级与权限设置"), isExpanded: $showAdvanced) {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(L10n.tr("谁可以向 Bot 提问"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(palette.secondary)
                            Picker(L10n.tr("谁可以向 Bot 提问"), selection: $whoCanAsk) {
                                Text(L10n.tr("仅限本人")).tag("owner_only")
                                Text(L10n.tr("指定成员 / 群聊")).tag("allowlist")
                                Text(L10n.tr("全员可问")).tag("anyone")
                            }
                            .pickerStyle(.segmented)

                            fieldRow(title: L10n.tr("主人 ID（逗号分隔）")) {
                                TextField("ou_xxx, user@example.com", text: $ownerIdsText)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .textFieldStyle(.plain)
                                    .padding(10)
                                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                            }

                            if whoCanAsk == "allowlist" {
                                fieldRow(title: L10n.tr("允许的群聊 / 会话 ID（逗号分隔）")) {
                                    TextField("oc_xxx", text: $allowedChatIdsText)
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .textFieldStyle(.plain)
                                        .padding(10)
                                        .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                                }
                            }

                            if whoCanAsk != "owner_only" {
                                Text(L10n.tr("非本人提问时的审批策略"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                Picker(L10n.tr("非本人提问时的审批策略"), selection: $nonOwnerDecisionMode) {
                                    Text(L10n.tr("全部人工审批（推荐）")).tag("manual")
                                    Text(L10n.tr("智能分级")).tag("smart")
                                }
                                .pickerStyle(.segmented)
                            }
                        }
                        .padding(.top, 8)
                    }
                    .font(.orbisBody(.semibold))
                    .tint(palette.secondary)
                    .padding(12)
                    .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.35)

                    if let res = store.connectorTestResult {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(res.ok ? palette.success : palette.error)
                                .frame(width: 7, height: 7)
                            Text(verbatim: res.latencyMs.map { "\(res.detail) (\($0) ms)" } ?? res.detail)
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(res.ok ? palette.success : palette.error)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(10)
                        .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }

                    HStack(spacing: 12) {
                        Button {
                            store.testBotConnector(connectorId: existing?.id, connector: buildPayload())
                        } label: {
                            Text(store.connectorTestBusy ? L10n.tr("测试中…") : L10n.tr("测试连接"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.secondary)
                                .frame(maxWidth: .infinity, minHeight: 46)
                                .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.45)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connectorTestBusy)

                        Button {
                            store.upsertBotConnector(buildPayload())
                            onDismiss()
                        } label: {
                            Text(L10n.tr("保存渠道"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.accent)
                                .frame(maxWidth: .infinity, minHeight: 46)
                                .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.45)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.botBusy)
                    }
                }
                .padding(16)
            }
            .background(palette.base.ignoresSafeArea())
            .navigationTitle(isEdit ? L10n.tr("编辑工作渠道") : L10n.tr("添加工作渠道"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.tr("取消")) { onDismiss() }
                }
            }
            .onAppear {
                if let c = existing {
                    kind = c.kind
                    label = c.label
                    enabled = c.enabled
                    appId = c.appId ?? ""
                    corpId = c.corpId ?? ""
                    agentId = c.agentId ?? ""
                    botIdField = c.botIdField ?? ""
                    emailPreset = c.emailPreset ?? "qq"
                    emailAddress = c.emailAddress ?? ""
                    allowDirectSend = c.allowDirectSend
                    imapHost = c.imapHost ?? ""
                    imapPort = c.imapPort.map(String.init) ?? "993"
                    smtpHost = c.smtpHost ?? ""
                    smtpPort = c.smtpPort.map(String.init) ?? "465"
                    webhookUrl = c.webhookUrl ?? ""
                    inboundPath = c.inboundPath ?? ""
                    whoCanAsk = c.whoCanAsk
                    ownerIdsText = c.ownerIds.joined(separator: ", ")
                    allowedChatIdsText = c.allowedChatIds.joined(separator: ", ")
                    nonOwnerDecisionMode = c.nonOwnerDecisionMode
                }
            }
        }
    }

    @ViewBuilder
    private var kindFields: some View {
        switch kind {
        case "feishu":
            fieldRow(title: "App ID") {
                TextField("cli_xxx", text: $appId)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: "App Secret") {
                SecureField(secretPlaceholder, text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
        case "wecom":
            fieldRow(title: "Corp ID") {
                TextField("ww_xxx", text: $corpId)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: "Bot ID / Agent ID") {
                TextField("bot_xxx", text: $botIdField)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: "Secret") {
                SecureField(secretPlaceholder, text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
        case "dingtalk":
            fieldRow(title: "Client ID / AppKey") {
                TextField("ding_xxx", text: $appId)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: "Client Secret") {
                SecureField(secretPlaceholder, text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
        case "email":
            fieldRow(title: L10n.tr("邮箱服务商")) {
                Picker(L10n.tr("邮箱服务商"), selection: $emailPreset) {
                    ForEach(Self.emailPresets, id: \.self) { p in
                        Text(botConnectorEmailPresetLabel(p)).tag(p)
                    }
                }
                .pickerStyle(.menu)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: L10n.tr("邮箱地址")) {
                TextField("you@example.com", text: $emailAddress)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: L10n.tr("授权码 / 应用专用密码")) {
                SecureField(secretPlaceholder, text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            Text(L10n.tr("QQ/163/126 及企业邮箱请使用在网页端开启 IMAP/SMTP 后生成的授权码，而非登录密码。"))
                .font(.orbisCaption())
                .foregroundStyle(palette.secondary)

            if emailPreset == "custom" {
                HStack(spacing: 8) {
                    fieldRow(title: "IMAP Host") {
                        TextField("imap.example.com", text: $imapHost)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .textFieldStyle(.plain)
                            .padding(10)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }
                    fieldRow(title: "Port") {
                        TextField("993", text: $imapPort)
                            .keyboardType(.numberPad)
                            .textFieldStyle(.plain)
                            .padding(10)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }
                    .frame(width: 84)
                }
                HStack(spacing: 8) {
                    fieldRow(title: "SMTP Host") {
                        TextField("smtp.example.com", text: $smtpHost)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .textFieldStyle(.plain)
                            .padding(10)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }
                    fieldRow(title: "Port") {
                        TextField("465", text: $smtpPort)
                            .keyboardType(.numberPad)
                            .textFieldStyle(.plain)
                            .padding(10)
                            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
                    }
                    .frame(width: 84)
                }
            }

            Toggle(isOn: $allowDirectSend) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.tr("允许直接发送邮件"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                    Text(L10n.tr("默认关闭：Bot 仅在收件箱草稿箱生成草稿，由你确认后再发送。"))
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                }
            }
            .toggleStyle(NeuToggleStyle())
        case "slack":
            fieldRow(title: "Bot Token (xoxb-...)") {
                SecureField(secretPlaceholder, text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: "App-Level Token (xapp-...)") {
                SecureField(secretPlaceholder, text: $secretSecondary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
        case "webhook":
            fieldRow(title: L10n.tr("回调地址（可选）")) {
                TextField("https://...", text: $webhookUrl)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
            fieldRow(title: L10n.tr("签名密钥（留空自动生成）")) {
                SecureField(isEdit ? L10n.tr("已保存（留空保持不变）") : L10n.tr("留空将自动生成"), text: $secretPrimary)
                    .textFieldStyle(.plain)
                    .padding(10)
                    .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.35)
            }
        default:
            EmptyView()
        }
    }

    @ViewBuilder
    private func fieldRow<Content: View>(title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(palette.secondary)
            content()
        }
    }
}

// MARK: - Scheduled Tasks (ADR-0118)

private enum BotScheduleEditorTarget: Identifiable, Equatable {
    case create
    case edit(BotScheduleUi)

    var id: String {
        switch self {
        case .create: return "create"
        case .edit(let schedule): return "edit:\(schedule.id)"
        }
    }

    var existing: BotScheduleUi? {
        switch self {
        case .create: return nil
        case .edit(let schedule): return schedule
        }
    }
}

struct OrbisBotSchedulesSection: View {
    @ObservedObject var store: OrbisStore
    let snap: HostBotSnapshotUi?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var expandedIds: Set<String> = []
    @State private var filterMode: String = "all"
    @State private var editorTarget: BotScheduleEditorTarget?
    @State private var confirmDeleteTarget: BotScheduleUi?

    private func statusTint(_ status: String?, palette: OrbisPalette) -> Color {
        switch status {
        case "running": return palette.accent
        case "succeeded": return palette.success
        case "failed": return palette.error
        case "missed": return palette.warning
        default: return palette.secondary
        }
    }

    private func rowBadge(_ schedule: BotScheduleUi, palette: OrbisPalette) -> (title: String, tint: Color)? {
        if schedule.isAutoDisabled {
            return (L10n.tr("连续失败已自动暂停"), palette.warning)
        }
        guard let title = botScheduleStatusTitle(schedule.lastRunStatus) else { return nil }
        return (title, statusTint(schedule.lastRunStatus, palette: palette))
    }

    private func clockHeadline(_ schedule: BotScheduleUi) -> String {
        if schedule.triggerKind == "once" || schedule.preset == "once" {
            if let ms = schedule.onceAt, ms > 0 {
                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm"
                if let tz = TimeZone(identifier: schedule.timezone) { fmt.timeZone = tz }
                return fmt.string(from: Date(timeIntervalSince1970: Double(ms) / 1000.0))
            }
            return L10n.tr("单次")
        }
        if schedule.preset == "hourly" {
            return String(format: ":%02d", schedule.minute ?? 0)
        }
        if let h = schedule.hour, let m = schedule.minute {
            return String(format: "%02d:%02d", h, m)
        }
        return "CRON"
    }

    private func cadenceShort(_ schedule: BotScheduleUi) -> String {
        if schedule.triggerKind == "once" || schedule.preset == "once" { return L10n.tr("单次") }
        switch schedule.preset {
        case "hourly": return L10n.tr("每小时")
        case "daily": return L10n.tr("每天")
        case "weekdays": return L10n.tr("工作日")
        case "weekly":
            let days = [L10n.tr("周日"), L10n.tr("周一"), L10n.tr("周二"), L10n.tr("周三"), L10n.tr("周四"), L10n.tr("周五"), L10n.tr("周六")]
            let idx = max(0, min(6, schedule.dayOfWeek ?? 1))
            return days[idx]
        default: return "Cron"
        }
    }

    private func isDayActive(_ schedule: BotScheduleUi, day: Int) -> Bool {
        switch schedule.preset {
        case "daily", "hourly": return true
        case "weekdays": return (1...5).contains(day)
        case "weekly": return (schedule.dayOfWeek ?? 1) == day
        default: return false
        }
    }

    private func modeLabel(_ schedule: BotScheduleUi) -> String {
        switch schedule.actionKind {
        case "worker": return L10n.tr("直派工人")
        case "command": return L10n.tr("脚本命令")
        default: return L10n.tr("唤醒总管")
        }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let schedules = snap?.schedules ?? []
        let activeCount = schedules.filter(\.enabled).count
        let secured = store.connection == .secured && store.supportsHostBotSchedules
        let canAdd = secured && !store.botBusy && snap != nil && schedules.count < 32
        let nextUpcoming = schedules
            .filter { $0.enabled && ($0.nextRunAt ?? 0) > 0 }
            .min { ($0.nextRunAt ?? Int64.max) < ($1.nextRunAt ?? Int64.max) }
        let visibleSchedules = schedules.filter { s in
            switch filterMode {
            case "active": return s.enabled
            case "paused": return !s.enabled
            default: return true
            }
        }
        let innerRadius = orbisConcentricRadius(outer: OrbisRadius.card, inset: 16)

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Text(L10n.tr("定时任务"))
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                if !schedules.isEmpty {
                    let badgeTint = activeCount > 0 ? palette.accent : palette.secondary
                    BotStatusCapsuleBadge(
                        text: L10n.tr("{0} 项启用", activeCount),
                        tint: badgeTint,
                        background: badgeTint.opacity(0.14),
                        height: 20
                    )
                }
                Spacer(minLength: 4)
                Button {
                    OrbisHaptics.selectionChanged()
                    editorTarget = .create
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 13, weight: .semibold))
                        Text(L10n.tr("新建定时任务"))
                            .font(.orbisCaption(.semibold))
                    }
                    .foregroundStyle(canAdd ? palette.accent : palette.secondary)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canAdd)
                .accessibilityIdentifier("bot.schedule.add")
            }

            // Next-Up Spotlight Banner
            if let upcoming = nextUpcoming, let nextMs = upcoming.nextRunAt {
                HStack(spacing: 8) {
                    Circle()
                        .fill(palette.accent)
                        .frame(width: 7, height: 7)
                    Text(L10n.tr("即将运行"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.accent)
                    Text(upcoming.name)
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Text(botScheduleTimestampTitle(nextMs, timezoneId: upcoming.timezone))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                        .monospacedDigit()
                        .lineLimit(1)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .neuSurface(inset: true, radius: innerRadius, intensity: 0.32)
            }

            // Segmented Porcelain Filter Track (M25 depth transfer)
            if schedules.count >= 2 {
                HStack(spacing: 4) {
                    ForEach([("all", L10n.tr("全部")), ("active", L10n.tr("已启用")), ("paused", L10n.tr("已暂停"))], id: \.0) { item in
                        let selected = filterMode == item.0
                        Button {
                            OrbisHaptics.selectionChanged()
                            withAnimation(reduceMotion ? nil : .orbisCollapse) {
                                filterMode = item.0
                            }
                        } label: {
                            Text(item.1)
                                .font(.orbisCaption(selected ? .semibold : .medium))
                                .foregroundStyle(selected ? palette.accent : palette.secondary)
                                .frame(maxWidth: .infinity, minHeight: 34)
                                .background(
                                    Group {
                                        if selected {
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(palette.base)
                                                .neuSurface(inset: false, radius: 12, intensity: 0.4)
                                        }
                                    }
                                )
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(3)
                .neuSurface(inset: true, radius: 15, intensity: 0.3)
            }

            if schedules.isEmpty {
                Text(L10n.tr("暂无定时任务"))
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
            } else {
                VStack(spacing: 10) {
                    ForEach(visibleSchedules) { schedule in
                        scheduleRow(schedule, secured: secured, palette: palette)
                    }
                }
            }
        }
        .padding(16)
        .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)
        .sheet(item: $editorTarget) { target in
            BotScheduleEditorSheet(store: store, existing: target.existing, snap: snap)
        }
        .confirmationDialog(
            L10n.tr("确认删除定时任务"),
            isPresented: Binding(
                get: { confirmDeleteTarget != nil },
                set: { if !$0 { confirmDeleteTarget = nil } }
            ),
            titleVisibility: .visible
        ) {
            Button(L10n.tr("删除定时任务"), role: .destructive) {
                if let target = confirmDeleteTarget {
                    confirmDeleteTarget = nil
                    expandedIds.remove(target.id)
                    store.deleteBotSchedule(scheduleId: target.id, botId: snap?.botId)
                }
            }
            Button(L10n.tr("取消"), role: .cancel) {
                confirmDeleteTarget = nil
            }
        } message: {
            if let target = confirmDeleteTarget {
                Text(target.name)
            }
        }
    }

    @ViewBuilder
    private func scheduleRow(_ schedule: BotScheduleUi, secured: Bool, palette: OrbisPalette) -> some View {
        let expanded = expandedIds.contains(schedule.id)
        let toggleLabel = schedule.enabled ? L10n.tr("暂停定时任务") : L10n.tr("启用定时任务")
        let innerRadius = orbisConcentricRadius(outer: OrbisRadius.card, inset: 16)
        let showWeekDots = ["daily", "weekdays", "weekly"].contains(schedule.preset)

        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Button {
                    OrbisHaptics.selectionChanged()
                    withAnimation(reduceMotion ? nil : .orbisCollapse) {
                        if expanded {
                            expandedIds.remove(schedule.id)
                        } else {
                            expandedIds.insert(schedule.id)
                        }
                    }
                } label: {
                    HStack(spacing: 10) {
                        // Left: Recessed Porcelain Chronometer Clock Well
                        ZStack(alignment: .topTrailing) {
                            VStack(spacing: 1) {
                                Text(clockHeadline(schedule))
                                    .font(.system(size: 15, weight: .semibold, design: .rounded))
                                    .monospacedDigit()
                                    .foregroundStyle(schedule.enabled ? palette.text : palette.secondary)
                                    .lineLimit(1)
                                Text(cadenceShort(schedule))
                                    .font(.system(size: 10, weight: .medium))
                                    .foregroundStyle(schedule.enabled ? palette.accent : palette.secondary)
                                    .lineLimit(1)
                            }
                            .frame(width: 60, height: 50)
                            .neuSurface(inset: true, radius: 11, intensity: 0.34)

                            Circle()
                                .fill(schedule.enabled ? palette.accent : Color.clear)
                                .overlay(
                                    Circle().stroke(schedule.enabled ? Color.clear : palette.secondary.opacity(0.6), lineWidth: 1.5)
                                )
                                .frame(width: 6, height: 6)
                                .padding(6)
                        }

                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 6) {
                                Text(schedule.name)
                                    .font(.orbisBody(.semibold))
                                    .foregroundStyle(schedule.enabled ? palette.text : palette.secondary)
                                    .lineLimit(1)
                                if let badge = rowBadge(schedule, palette: palette) {
                                    BotStatusCapsuleBadge(
                                        text: badge.title,
                                        tint: badge.tint,
                                        background: badge.tint.opacity(0.14),
                                        height: 20
                                    )
                                }
                            }

                            if showWeekDots {
                                HStack(spacing: 3) {
                                    ForEach([(1, L10n.tr("一")), (2, L10n.tr("二")), (3, L10n.tr("三")), (4, L10n.tr("四")), (5, L10n.tr("五")), (6, L10n.tr("六")), (0, L10n.tr("日"))], id: \.0) { day in
                                        let active = isDayActive(schedule, day: day.0)
                                        Text(day.1)
                                            .font(.system(size: 9, weight: active ? .semibold : .regular))
                                            .foregroundStyle(active ? (schedule.enabled ? palette.accent : palette.secondary) : palette.secondary.opacity(0.45))
                                            .frame(width: 18, height: 18)
                                            .background(
                                                Circle().fill(
                                                    active
                                                        ? palette.accent.opacity(schedule.enabled ? 0.14 : 0.06)
                                                        : palette.secondary.opacity(0.07)
                                                )
                                            )
                                    }
                                    Spacer(minLength: 0)
                                }
                            } else {
                                Text(formatBotScheduleSummary(schedule))
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                    .monospacedDigit()
                                    .lineLimit(1)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Toggle(isOn: Binding(
                    get: { schedule.enabled },
                    set: { next in
                        guard secured else { return }
                        OrbisHaptics.selectionChanged()
                        store.toggleBotSchedule(scheduleId: schedule.id, enabled: next, botId: snap?.botId)
                    }
                )) {
                    EmptyView()
                }
                .toggleStyle(NeuCompactToggleStyle(label: toggleLabel))
                .disabled(!secured)
                .accessibilityIdentifier("bot.schedule.toggle.\(schedule.id)")
            }

            if expanded {
                VStack(alignment: .leading, spacing: 10) {
                    // Recessed Payload Preview Well
                    let payloadText = schedule.actionKind == "command" ? (schedule.command ?? "") : (schedule.prompt ?? "")
                    if !payloadText.isEmpty || !(schedule.precheckCommand ?? "").isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(modeLabel(schedule))
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(palette.accent)
                                if let nextMs = schedule.nextRunAt, schedule.enabled {
                                    Text(botScheduleTimestampTitle(nextMs, timezoneId: schedule.timezone))
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(palette.secondary)
                                        .monospacedDigit()
                                }
                            }
                            if !payloadText.isEmpty {
                                Text(verbatim: payloadText)
                                    .font(.orbisCaption(mono: schedule.actionKind == "command"))
                                    .foregroundStyle(palette.text)
                                    .lineLimit(2)
                            }
                            if let pre = schedule.precheckCommand, !pre.isEmpty {
                                Text("\(L10n.tr("前置检查"))  \(pre)")
                                    .font(.orbisCaption(mono: true))
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .neuSurface(inset: true, radius: 10, intensity: 0.28)
                    }

                    scheduleInlineActions(schedule, secured: secured, palette: palette)

                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.tr("运行记录"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        if schedule.recentRuns.isEmpty {
                            Text(L10n.tr("暂无运行记录"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.secondary)
                                .padding(.vertical, 2)
                        } else {
                            VStack(spacing: 6) {
                                ForEach(schedule.recentRuns) { run in
                                    scheduleRunRow(run, schedule: schedule, palette: palette)
                                }
                            }
                        }
                    }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .padding(12)
        .neuSurface(inset: false, radius: innerRadius, intensity: expanded ? 0.45 : 0.34)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("bot.schedule.row.\(schedule.id)")
    }

    @ViewBuilder
    private func scheduleInlineActions(_ schedule: BotScheduleUi, secured: Bool, palette: OrbisPalette) -> some View {
        let runBtn = scheduleActionButton(
            title: L10n.tr("立即运行"),
            symbol: "play.fill",
            tint: palette.accent,
            disabled: !secured || schedule.lastRunStatus == "running",
            identifier: "bot.schedule.run.\(schedule.id)"
        ) {
            OrbisHaptics.commit()
            store.runBotScheduleNow(scheduleId: schedule.id, botId: snap?.botId)
        }
        let editBtn = scheduleActionButton(
            title: L10n.tr("编辑"),
            symbol: "pencil",
            tint: palette.text,
            disabled: !secured,
            identifier: "bot.schedule.edit.\(schedule.id)"
        ) {
            OrbisHaptics.selectionChanged()
            editorTarget = .edit(schedule)
        }
        let deleteBtn = scheduleActionButton(
            title: L10n.tr("删除"),
            symbol: "trash",
            tint: palette.error,
            disabled: !secured,
            identifier: "bot.schedule.delete.\(schedule.id)"
        ) {
            OrbisHaptics.selectionChanged()
            confirmDeleteTarget = schedule
        }

        HStack(spacing: 8) {
            runBtn
            editBtn
            deleteBtn
        }
    }

    @ViewBuilder
    private func scheduleActionButton(
        title: String,
        symbol: String,
        tint: Color,
        disabled: Bool,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 12, weight: .semibold))
                Text(title)
                    .font(.orbisCaption(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(disabled ? tint.opacity(0.45) : tint)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 48)
            .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.36)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityIdentifier(identifier)
    }

    @ViewBuilder
    private func scheduleRunRow(_ run: BotScheduleRunUi, schedule: BotScheduleUi, palette: OrbisPalette) -> some View {
        let tint = statusTint(run.status, palette: palette)
        let statusTitle = botScheduleStatusTitle(run.status) ?? run.status
        let stamp = botScheduleTimestampTitle(
            run.startedAt > 0 ? run.startedAt : run.scheduledFor,
            timezoneId: schedule.timezone
        )

        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                BotStatusCapsuleBadge(
                    text: statusTitle,
                    tint: tint,
                    background: tint.opacity(0.14),
                    height: 20
                )
                Text("\(botScheduleRunTriggerTitle(run.trigger))  \(stamp)")
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .monospacedDigit()
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            if let summary = run.summary, !summary.isEmpty {
                Text(verbatim: summary)
                    .font(.orbisCaption(mono: schedule.actionKind == "command"))
                    .foregroundStyle(palette.secondary)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .neuSurface(inset: true, radius: 10, intensity: 0.28)
    }
}

struct BotScheduleEditorSheet: View {
    @ObservedObject var store: OrbisStore
    let existing: BotScheduleUi?
    let snap: HostBotSnapshotUi?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance

    @State private var name: String
    @State private var preset: String
    @State private var selectedHour: Int
    @State private var selectedMinute: Int
    @State private var selectedWeekday: Int
    @State private var onceDate: Date
    @State private var customExpression: String
    @State private var timezone: String
    @State private var actionKind: String
    @State private var prompt: String
    @State private var command: String
    @State private var selectedAgentKind: String
    @State private var worktreeMode: String
    @State private var selectedCwd: String
    @State private var precheckExpanded: Bool
    @State private var precheckCommand: String
    @State private var pendingSaveSeq: Int?
    @State private var showSaveError = false

    init(store: OrbisStore, existing: BotScheduleUi?, snap: HostBotSnapshotUi?) {
        self.store = store
        self.existing = existing
        self.snap = snap
        let defaultOnce = Date().addingTimeInterval(3600)
        _name = State(initialValue: existing?.name ?? "")
        let initialPreset: String = {
            if let existing {
                if existing.triggerKind == "once" { return "once" }
                if ["hourly", "daily", "weekdays", "weekly", "once", "custom"].contains(existing.preset) {
                    return existing.preset
                }
                return "custom"
            }
            return "daily"
        }()
        _preset = State(initialValue: initialPreset)
        _selectedHour = State(initialValue: existing?.hour ?? 9)
        _selectedMinute = State(initialValue: existing?.minute ?? 0)
        _selectedWeekday = State(initialValue: existing?.dayOfWeek ?? 1)
        _onceDate = State(initialValue: existing?.onceAt.map { Date(timeIntervalSince1970: Double($0) / 1000.0) } ?? defaultOnce)
        _customExpression = State(initialValue: existing?.expression ?? "0 9 * * 1-5")
        _timezone = State(initialValue: existing?.timezone ?? TimeZone.current.identifier)
        _actionKind = State(initialValue: existing?.actionKind ?? "foreman")
        _prompt = State(initialValue: existing?.prompt ?? "")
        _command = State(initialValue: existing?.command ?? "")
        _selectedAgentKind = State(initialValue: existing?.agentKind ?? "")
        _worktreeMode = State(initialValue: existing?.worktreeMode ?? "isolated")
        let defaultCwd: String = {
            if let cwd = existing?.cwd, !cwd.isEmpty { return cwd }
            if let dirs = snap?.projectDirs, dirs.count == 1 { return dirs[0] }
            return ""
        }()
        _selectedCwd = State(initialValue: defaultCwd)
        let existingPrecheck = existing?.precheckCommand ?? ""
        _precheckExpanded = State(initialValue: !existingPrecheck.isEmpty)
        _precheckCommand = State(initialValue: existingPrecheck)
    }

    private var presetOptions: [(id: String, title: String)] {
        [
            ("hourly", L10n.tr("每小时")),
            ("daily", L10n.tr("每天")),
            ("weekdays", L10n.tr("工作日")),
            ("weekly", L10n.tr("每周")),
            ("once", L10n.tr("单次")),
            ("custom", L10n.tr("自定义 Cron")),
        ]
    }

    private var actionOptions: [(id: String, title: String)] {
        [
            ("foreman", L10n.tr("唤醒总管")),
            ("worker", L10n.tr("直派工人")),
            ("command", L10n.tr("脚本命令")),
        ]
    }

    private func weekdayShortTitle(_ day: Int) -> String {
        switch day {
        case 0: return L10n.tr("周日")
        case 1: return L10n.tr("周一")
        case 2: return L10n.tr("周二")
        case 3: return L10n.tr("周三")
        case 4: return L10n.tr("周四")
        case 5: return L10n.tr("周五")
        case 6: return L10n.tr("周六")
        default: return L10n.tr("周一")
        }
    }

    private var timeOfDayBinding: Binding<Date> {
        Binding(
            get: {
                var comps = Calendar.current.dateComponents([.year, .month, .day], from: Date())
                comps.hour = selectedHour
                comps.minute = selectedMinute
                comps.second = 0
                return Calendar.current.date(from: comps) ?? Date()
            },
            set: { nextDate in
                let comps = Calendar.current.dateComponents([.hour, .minute], from: nextDate)
                selectedHour = comps.hour ?? 9
                selectedMinute = comps.minute ?? 0
            }
        )
    }

    private var workerAgentOptions: [String] {
        var out: [String] = []
        var seen = Set<String>()
        for kind in (snap?.availableAgents ?? []) {
            let trimmed = kind.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            out.append(trimmed)
        }
        if !selectedAgentKind.isEmpty, seen.insert(selectedAgentKind).inserted {
            out.append(selectedAgentKind)
        }
        return out
    }

    private var candidateDirectories: [String] {
        var out: [String] = []
        var seen = Set<String>()
        let scopedDirs = snap?.projectDirs ?? []
        let rawSources: [String] = scopedDirs.isEmpty
            ? ((snap?.knownDirectories ?? []) + (snap?.deskDigest?.recentWorkspaces.map(\.repoPath) ?? []))
            : scopedDirs
        for dir in rawSources {
            let trimmed = dir.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
            out.append(trimmed)
        }
        if !selectedCwd.isEmpty, seen.insert(selectedCwd).inserted {
            out.append(selectedCwd)
        }
        return out
    }

    private var canSave: Bool {
        guard store.connection == .secured, store.supportsHostBotSchedules, pendingSaveSeq == nil else {
            return false
        }
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return false }
        if preset == "custom" {
            let expr = customExpression.trimmingCharacters(in: .whitespacesAndNewlines)
            let tz = timezone.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !expr.isEmpty, !tz.isEmpty else { return false }
        }
        if actionKind == "command" {
            guard !command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        } else {
            guard !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        }
        return true
    }

    private func buildDraft() -> BotScheduleUpsertDraft {
        let isOnce = preset == "once"
        let triggerKind = isOnce ? "once" : "recurring"
        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedExpr = customExpression.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedTz = timezone.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveTz = trimmedTz.isEmpty ? TimeZone.current.identifier : trimmedTz
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCommand = command.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPrecheck = precheckCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedCwd = selectedCwd.trimmingCharacters(in: .whitespacesAndNewlines)

        let hourVal: Int? = ["daily", "weekdays", "weekly"].contains(preset) ? selectedHour : nil
        let minuteVal: Int? = ["hourly", "daily", "weekdays", "weekly"].contains(preset) ? selectedMinute : nil
        let dayVal: Int? = preset == "weekly" ? selectedWeekday : nil
        let onceVal: Int64? = isOnce ? max(0, Int64(onceDate.timeIntervalSince1970 * 1000.0)) : nil
        let exprVal: String? = preset == "custom" ? trimmedExpr : nil

        let isCommandAction = actionKind == "command"
        let isWorkerAction = actionKind == "worker"

        return BotScheduleUpsertDraft(
            id: existing?.id,
            name: trimmedName,
            enabled: existing?.enabled ?? true,
            triggerKind: triggerKind,
            expression: exprVal,
            clearExpression: isOnce && existing?.expression != nil,
            onceAt: onceVal,
            clearOnceAt: !isOnce && existing?.onceAt != nil,
            timezone: effectiveTz,
            preset: preset,
            hour: hourVal,
            minute: minuteVal,
            dayOfWeek: dayVal,
            deleteAfterRun: existing?.deleteAfterRun,
            actionKind: actionKind,
            prompt: isCommandAction ? nil : trimmedPrompt,
            clearPrompt: isCommandAction && existing?.prompt != nil,
            command: isCommandAction ? trimmedCommand : nil,
            clearCommand: !isCommandAction && existing?.command != nil,
            cwd: trimmedCwd.isEmpty ? nil : trimmedCwd,
            clearCwd: trimmedCwd.isEmpty && existing?.cwd != nil,
            agentKind: isWorkerAction && !selectedAgentKind.isEmpty ? selectedAgentKind : nil,
            clearAgentKind: (!isWorkerAction || selectedAgentKind.isEmpty) && existing?.agentKind != nil,
            model: existing?.model,
            thinking: existing?.thinking,
            worktreeMode: isWorkerAction ? worktreeMode : nil,
            readOnly: existing?.readOnly,
            timeoutSeconds: existing?.timeoutSeconds,
            notifyOnFailure: existing?.notifyOnFailure,
            precheckCommand: trimmedPrecheck.isEmpty ? nil : trimmedPrecheck,
            clearPrecheckCommand: trimmedPrecheck.isEmpty && existing?.precheckCommand != nil,
            precheckCwd: existing?.precheckCwd,
            precheckTimeoutSeconds: existing?.precheckTimeoutSeconds,
            missedRunGraceMinutes: existing?.missedRunGraceMinutes
        )
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let sheetTitle = existing == nil ? L10n.tr("新建定时任务") : L10n.tr("编辑定时任务")

        VStack(spacing: 16) {
            HStack {
                Text(sheetTitle)
                    .font(.orbisTitle())
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) {
                    dismiss()
                }
            }

            // Live Chronometer Preview Banner (M21 numeric transition)
            HStack(spacing: 12) {
                Text(
                    preset == "once" ? L10n.tr("单次")
                        : (preset == "custom" ? "CRON"
                            : (preset == "hourly" ? String(format: ":%02d", selectedMinute)
                                : String(format: "%02d:%02d", selectedHour, selectedMinute)))
                )
                .font(.system(size: 22, weight: .semibold, design: .rounded))
                .monospacedDigit()
                .foregroundStyle(palette.accent)
                .contentTransition(.numericText())

                Rectangle()
                    .fill(palette.secondary.opacity(0.22))
                    .frame(width: 1, height: 22)

                VStack(alignment: .leading, spacing: 1) {
                    Text(
                        preset == "weekly" ? weekdayShortTitle(selectedWeekday)
                            : (presetOptions.first(where: { $0.id == preset })?.title ?? preset)
                    )
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.text)
                    Text(actionOptions.first(where: { $0.id == actionKind })?.title ?? actionKind)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(palette.secondary)
                }

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.34)

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // 1. Task Name
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.tr("任务名称"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)
                        TextField(L10n.tr("任务名称"), text: $name)
                            .font(.orbisBody())
                            .foregroundStyle(palette.text)
                            .padding(12)
                            .frame(minHeight: 48)
                            .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                            .accessibilityIdentifier("bot.schedule.name")
                    }
                    .padding(16)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)

                    // 2. Frequency & Time
                    VStack(alignment: .leading, spacing: 12) {
                        Text(L10n.tr("触发频率"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 3), spacing: 8) {
                            ForEach(presetOptions, id: \.id) { option in
                                let selected = preset == option.id
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    preset = option.id
                                } label: {
                                    Text(option.title)
                                        .font(.orbisCaption(selected ? .semibold : .medium))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                        .padding(.horizontal, 8)
                                        .frame(maxWidth: .infinity, minHeight: 48)
                                        .neuSurface(inset: selected, radius: OrbisRadius.control, intensity: selected ? 0.5 : 0.32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("bot.schedule.preset.\(option.id)")
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }

                        scheduleTimingControls(palette: palette)
                    }
                    .padding(16)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)

                    // 3. Execution Mode & Payload
                    VStack(alignment: .leading, spacing: 12) {
                        Text(L10n.tr("执行方式"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)

                        HStack(spacing: 8) {
                            ForEach(actionOptions, id: \.id) { option in
                                let selected = actionKind == option.id
                                Button {
                                    OrbisHaptics.selectionChanged()
                                    actionKind = option.id
                                } label: {
                                    Text(option.title)
                                        .font(.orbisCaption(selected ? .semibold : .medium))
                                        .foregroundStyle(selected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                        .padding(.horizontal, 8)
                                        .frame(maxWidth: .infinity, minHeight: 48)
                                        .neuSurface(inset: selected, radius: OrbisRadius.control, intensity: selected ? 0.5 : 0.32)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("bot.schedule.action.\(option.id)")
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }

                        scheduleActionPayloadControls(palette: palette)
                    }
                    .padding(16)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)

                    // 4. Optional Precheck
                    VStack(alignment: .leading, spacing: 10) {
                        Button {
                            OrbisHaptics.selectionChanged()
                            precheckExpanded.toggle()
                        } label: {
                            HStack {
                                Text(L10n.tr("前置检查（可选）"))
                                    .font(.orbisLabel(.semibold))
                                    .foregroundStyle(palette.text)
                                Spacer()
                                Image(systemName: precheckExpanded ? "chevron.up" : "chevron.down")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(palette.secondary)
                            }
                            .frame(maxWidth: .infinity, minHeight: 48)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("bot.schedule.precheck.toggle")

                        if precheckExpanded {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(L10n.tr("前置检查命令"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                TextField("git status --porcelain | grep -q .", text: $precheckCommand, axis: .vertical)
                                    .font(.orbisBody(mono: true))
                                    .foregroundStyle(palette.text)
                                    .lineLimit(1...4)
                                    .autocorrectionDisabled()
                                    .textInputAutocapitalization(.never)
                                    .padding(12)
                                    .frame(minHeight: 48)
                                    .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                                    .accessibilityIdentifier("bot.schedule.precheck.command")
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .neuSurface(inset: false, radius: OrbisRadius.card, intensity: 0.4)
                }
                .padding(.vertical, 2)
            }
            .scrollDismissesKeyboard(.interactively)

            if showSaveError, let err = store.botError, !err.isEmpty {
                Text(err)
                    .font(.orbisCaption(.medium))
                    .foregroundStyle(palette.error)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 4)
            }

            HStack(spacing: 12) {
                Button {
                    dismiss()
                } label: {
                    Text(L10n.tr("取消"))
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.secondary)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .neuSurface(inset: false, radius: OrbisRadius.control)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("bot.schedule.cancel")

                Button {
                    guard canSave else { return }
                    showSaveError = false
                    pendingSaveSeq = store.botResultSequence
                    OrbisHaptics.commit()
                    store.upsertBotSchedule(buildDraft(), botId: snap?.botId)
                } label: {
                    Text(L10n.tr("保存"))
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(canSave ? palette.accent : palette.secondary)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .neuSurface(inset: false, radius: OrbisRadius.control)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSave)
                .accessibilityIdentifier("bot.schedule.save")
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("bot.schedule.editor")
        .onChange(of: store.botResultSequence) { _, nextSeq in
            guard let waitingSeq = pendingSaveSeq, nextSeq > waitingSeq else { return }
            pendingSaveSeq = nil
            let status = store.botLastResultStatus
            if status == "applied" || status == "unchanged" {
                dismiss()
            } else {
                showSaveError = true
            }
        }
    }

    @ViewBuilder
    private func scheduleTimingControls(palette: OrbisPalette) -> some View {
        switch preset {
        case "hourly":
            HStack {
                Text(L10n.tr("分钟"))
                    .font(.orbisLabel(.medium))
                    .foregroundStyle(palette.text)
                Spacer()
                Picker(L10n.tr("分钟"), selection: $selectedMinute) {
                    ForEach(0..<60, id: \.self) { m in
                        Text(String(format: ":%02d", m)).tag(m)
                    }
                }
                .pickerStyle(.menu)
                .tint(palette.accent)
                .frame(minHeight: 48)
                .accessibilityIdentifier("bot.schedule.minute")
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.3)

        case "daily", "weekdays", "weekly":
            if preset == "weekly" {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(0..<7, id: \.self) { day in
                            let chosen = selectedWeekday == day
                            Button {
                                OrbisHaptics.selectionChanged()
                                selectedWeekday = day
                            } label: {
                                Text(weekdayShortTitle(day))
                                    .font(.orbisCaption(chosen ? .semibold : .medium))
                                    .foregroundStyle(chosen ? palette.accent : palette.text)
                                    .padding(.horizontal, 10)
                                    .frame(minWidth: 44, minHeight: 48)
                                    .neuSurface(inset: chosen, radius: OrbisRadius.control, intensity: chosen ? 0.5 : 0.32)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("bot.schedule.weekday.\(day)")
                            .accessibilityAddTraits(chosen ? .isSelected : [])
                        }
                    }
                    .padding(.vertical, 2)
                }
            }

            DatePicker(
                L10n.tr("触发时间"),
                selection: timeOfDayBinding,
                displayedComponents: .hourAndMinute
            )
            .font(.orbisLabel(.medium))
            .foregroundStyle(palette.text)
            .tint(palette.accent)
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.3)
            .accessibilityIdentifier("bot.schedule.time")

        case "once":
            let minOnceDate = min(onceDate, Date())
            DatePicker(
                L10n.tr("触发时间"),
                selection: $onceDate,
                in: minOnceDate...,
                displayedComponents: [.date, .hourAndMinute]
            )
            .font(.orbisLabel(.medium))
            .foregroundStyle(palette.text)
            .tint(palette.accent)
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: true, radius: OrbisRadius.control, intensity: 0.3)
            .accessibilityIdentifier("bot.schedule.onceDate")

        default:
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.tr("Cron 表达式"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                    TextField("0 9 * * 1-5", text: $customExpression)
                        .font(.orbisBody(mono: true))
                        .foregroundStyle(palette.text)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .padding(12)
                        .frame(minHeight: 48)
                        .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                        .accessibilityIdentifier("bot.schedule.expression")
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.tr("时区"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                    TextField(TimeZone.current.identifier, text: $timezone)
                        .font(.orbisBody(mono: true))
                        .foregroundStyle(palette.text)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .padding(12)
                        .frame(minHeight: 48)
                        .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                        .accessibilityIdentifier("bot.schedule.timezone")
                }
            }
        }
    }

    @ViewBuilder
    private func scheduleActionPayloadControls(palette: OrbisPalette) -> some View {
        if actionKind == "command" {
            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.tr("执行命令"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                TextField("npm test", text: $command, axis: .vertical)
                    .font(.orbisBody(mono: true))
                    .foregroundStyle(palette.text)
                    .lineLimit(2...5)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .padding(12)
                    .frame(minHeight: 52)
                    .neuSurface(inset: true, radius: OrbisRadius.control, padding: 0)
                    .accessibilityIdentifier("bot.schedule.command")
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.tr("任务指令"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                TextEditor(text: $prompt)
                    .font(.orbisBody())
                    .foregroundStyle(palette.text)
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 96)
                    .neuSurface(inset: true, radius: OrbisRadius.control, padding: 10)
                    .accessibilityIdentifier("bot.schedule.prompt")
            }

            if actionKind == "worker" {
                let agents = workerAgentOptions
                if !agents.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(L10n.tr("驱动引擎"))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.secondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                workerAgentChip(kind: "", title: L10n.tr("自动"), palette: palette)
                                ForEach(agents, id: \.self) { kind in
                                    workerAgentChip(
                                        kind: kind,
                                        title: AgentCatalog.botDisplayName(for: kind),
                                        palette: palette
                                    )
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                HStack(spacing: 8) {
                    ForEach([
                        ("isolated", L10n.tr("隔离工作树")),
                        ("existing", L10n.tr("复用当前目录")),
                    ], id: \.0) { mode, label in
                        let chosen = worktreeMode == mode
                        Button {
                            OrbisHaptics.selectionChanged()
                            worktreeMode = mode
                        } label: {
                            Text(label)
                                .font(.orbisCaption(chosen ? .semibold : .medium))
                                .foregroundStyle(chosen ? palette.accent : palette.text)
                                .lineLimit(1)
                                .padding(.horizontal, 10)
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .neuSurface(inset: chosen, radius: OrbisRadius.control, intensity: chosen ? 0.5 : 0.32)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("bot.schedule.worktree.\(mode)")
                        .accessibilityAddTraits(chosen ? .isSelected : [])
                    }
                }
            }
        }

        let dirs = candidateDirectories
        if !dirs.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.tr("工作目录"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.secondary)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        directoryChip(path: "", label: L10n.tr("默认"), palette: palette)
                        ForEach(dirs, id: \.self) { dir in
                            directoryChip(path: dir, label: botPathBasename(dir), palette: palette)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
    }

    @ViewBuilder
    private func workerAgentChip(kind: String, title: String, palette: OrbisPalette) -> some View {
        let selected = selectedAgentKind == kind
        Button {
            OrbisHaptics.selectionChanged()
            selectedAgentKind = kind
        } label: {
            HStack(spacing: 6) {
                if !kind.isEmpty {
                    AgentEmblem(kind: kind, size: 15, recessed: false)
                }
                Text(title)
                    .font(.orbisCaption(selected ? .semibold : .medium))
                    .foregroundStyle(selected ? palette.accent : palette.text)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: selected, radius: OrbisRadius.control, intensity: selected ? 0.5 : 0.32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("bot.schedule.agent.\(kind.isEmpty ? "auto" : kind)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder
    private func directoryChip(path: String, label: String, palette: OrbisPalette) -> some View {
        let selected = selectedCwd == path
        Button {
            OrbisHaptics.selectionChanged()
            selectedCwd = path
        } label: {
            HStack(spacing: 5) {
                if !path.isEmpty {
                    Image(systemName: "folder")
                        .font(.system(size: 12, weight: .semibold))
                }
                Text(label)
                    .font(.orbisCaption(selected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(selected ? palette.accent : palette.text)
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: selected, radius: OrbisRadius.control, intensity: selected ? 0.5 : 0.32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("bot.schedule.cwd.\(path.isEmpty ? "default" : botPathBasename(path))")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
