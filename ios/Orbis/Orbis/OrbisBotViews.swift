import SwiftUI

func orbisBotAccent(_ scheme: ColorScheme) -> Color {
    scheme == .dark
        ? Color(red: 0xA3 / 255.0, green: 0xA7 / 255.0, blue: 0xFF / 255.0)
        : Color(red: 0x4A / 255.0, green: 0x43 / 255.0, blue: 0xA8 / 255.0)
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

struct OrbisBotAvatarBadge: View {
    let status: String
    let palette: OrbisPalette
    let scheme: ColorScheme
    var size: CGFloat = 38

    var body: some View {
        let botAccent = orbisBotAccent(scheme)
        let dotColor: Color = status == "needs_you"
            ? palette.warning
            : (status == "running" || status == "completed")
                ? palette.success
                : status == "failed"
                    ? palette.error
                    : botAccent.opacity(0.65)
        let radius = size * 0.32
        ZStack(alignment: .bottomTrailing) {
            RoundedRectangle(cornerRadius: radius, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [botAccent.opacity(0.20), botAccent.opacity(0.09)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
                .overlay {
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(botAccent.opacity(0.30), lineWidth: 1)
                }
                .overlay {
                    OrbisBotGlyph(filled: true, size: size * 0.56)
                        .foregroundStyle(botAccent)
                }
            Circle()
                .fill(palette.base)
                .frame(width: 12, height: 12)
                .overlay {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 8, height: 8)
                }
                .offset(x: 2, y: 2)
        }
        .frame(width: size, height: size)
    }
}

struct OrbisBotStatusDot: View {
    let status: String
    let palette: OrbisPalette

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
            } else {
                Circle().fill(color).frame(width: 8, height: 8)
            }
        }
        .frame(width: 16, height: 16)
    }
}

func orbisBotStatusSummary(_ snap: HostBotSnapshotUi?) -> String {
    guard let snap else { return L10n.tr("空闲") }
    if snap.needsYouCount > 0 { return L10n.tr("{0} 个等待审批", "\(snap.needsYouCount)") }
    if snap.runningCount > 0 { return L10n.tr("在途任务 {0} 项", "\(snap.runningCount)") }
    if snap.status == "running" { return L10n.tr("运行中") }
    return snap.agentKind ?? L10n.tr("空闲")
}

private struct BotConsoleChip<Leading: View>: View {
    let label: String
    let tint: Color
    let fill: Color
    let border: Color
    let action: (() -> Void)?
    @ViewBuilder let leading: () -> Leading

    var body: some View {
        let content = HStack(spacing: 5) {
            leading()
            Text(label)
                .font(.orbisCaption(.medium))
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, 9)
        .frame(height: 26)
        .background(Capsule().fill(fill))
        .overlay(Capsule().strokeBorder(border, lineWidth: 1))

        if let action {
            Button(action: action) { content }.buttonStyle(.plain)
        } else {
            content
        }
    }
}

struct OrbisBotTopBar: View {
    @ObservedObject var store: OrbisStore
    let runtime: RuntimeSummary?
    let onHistory: (() -> Void)?
    let onDownloads: () -> Void
    let onOpenSettings: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.sharedWorkspacePresentation) private var sharedWorkspaceState

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let botAccent = orbisBotAccent(scheme)
        let snap = store.botSnapshot
        let kind = snap?.agentKind ?? runtime?.agentKind
        let effectiveStatus = snap?.status ?? runtime?.status ?? "idle"

        VStack(spacing: 0) {
            OrbisHeader {
                EmptyView()
            } title: {
                HStack(spacing: 10) {
                    OrbisBotAvatarBadge(status: effectiveStatus, palette: palette, scheme: scheme, size: 38)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(snap?.name ?? "Bot")
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            Text(L10n.tr("总管"))
                                .font(.orbisCaption(.semibold))
                                .foregroundStyle(botAccent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(RoundedRectangle(cornerRadius: 6, style: .continuous).fill(botAccent.opacity(0.13)))
                                .lineLimit(1)
                        }
                        if let runtime {
                            RuntimeStatusLabel(status: runtime.presentationStatus, title: runtime.presentationTitle)
                        } else {
                            Text(orbisBotStatusSummary(snap))
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle((snap?.needsYouCount ?? 0) > 0 || snap?.status == "needs_you" ? palette.warning : palette.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            } trailing: {
                HStack(spacing: 4) {
                    if store.activeConnection.supportsSharedWorkspace, let wsState = sharedWorkspaceState {
                        OrbisIconButton(
                            symbol: wsState.isOpen ? "folder.fill" : "folder",
                            label: L10n.tr("共享工作区"),
                            tint: wsState.isOpen ? botAccent : nil
                        ) {
                            wsState.toggle()
                        }
                        .overlay(alignment: .topTrailing) {
                            if wsState.hasUnreadTurnBadge && !wsState.isOpen {
                                Circle()
                                    .fill(botAccent)
                                    .frame(width: 8, height: 8)
                                    .offset(x: -8, y: 8)
                                    .allowsHitTesting(false)
                            }
                        }
                        .accessibilityIdentifier("orbis-bot-shared-workspace")
                    }
                    if let onHistory {
                        OrbisIconButton(symbol: "clock.arrow.circlepath", label: L10n.tr("历史与分支"), action: onHistory)
                    }
                    OrbisIconButton(symbol: "arrow.down.to.line", label: L10n.tr("下载"), action: onDownloads)
                        .accessibilityIdentifier("orbis-bot-downloads")
                    OrbisIconButton(symbol: "slider.horizontal.3", label: L10n.tr("Bot 设置"), tint: botAccent, action: onOpenSettings)
                        .disabled(store.connection != .secured)
                        .accessibilityIdentifier("orbis-bot-settings")
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if let kind, !kind.isEmpty {
                        BotConsoleChip(
                            label: agentTitle(kind),
                            tint: palette.agent(kind),
                            fill: palette.lift,
                            border: botAccent.opacity(0.16),
                            action: onOpenSettings
                        ) {
                            AgentEmblem(kind: kind, size: 13, recessed: false)
                        }
                        .accessibilityIdentifier("orbis-bot-agent-pill")
                    }
                    if let snap {
                        BotConsoleChip(
                            label: snap.allowApprovalDelegation ? L10n.tr("代批已开") : L10n.tr("手动审批"),
                            tint: snap.allowApprovalDelegation ? botAccent : palette.secondary,
                            fill: snap.allowApprovalDelegation ? botAccent.opacity(0.11) : palette.lift,
                            border: snap.allowApprovalDelegation ? botAccent.opacity(0.24) : palette.outline.opacity(0.45),
                            action: onOpenSettings
                        ) { EmptyView() }

                        if snap.lookAroundEnabled {
                            let hours = max(1, snap.lookAroundIntervalMinutes / 60)
                            BotConsoleChip(
                                label: L10n.tr("每 {0}h 巡检", "\(hours)"),
                                tint: botAccent,
                                fill: botAccent.opacity(0.11),
                                border: botAccent.opacity(0.24),
                                action: onOpenSettings
                            ) { EmptyView() }
                        } else if snap.autoTidyUp {
                            BotConsoleChip(
                                label: L10n.tr("自动整理记忆"),
                                tint: palette.secondary,
                                fill: palette.lift,
                                border: palette.outline.opacity(0.45),
                                action: onOpenSettings
                            ) { EmptyView() }
                        }

                        if snap.items.isEmpty {
                            BotConsoleChip(
                                label: L10n.tr("在途任务 0 项"),
                                tint: palette.secondary,
                                fill: palette.lift,
                                border: palette.outline.opacity(0.45),
                                action: nil
                            ) { EmptyView() }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }
            .accessibilityIdentifier("orbis-bot-console-rail")

            Rectangle()
                .fill(botAccent.opacity(0.14))
                .frame(height: 1)
        }
        .background(
            LinearGradient(
                colors: [botAccent.opacity(0.09), botAccent.opacity(0.025)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .top)
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-topbar")
    }
}

struct OrbisBotTaskStrip: View {
    @ObservedObject var store: OrbisStore
    let onOpenItem: (BotDispatchItemUi) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @State private var expanded = false
    @State private var lastNeedsYou = 0

    var body: some View {
        let snap = store.botSnapshot
        let items = snap?.items ?? []
        if items.isEmpty {
            EmptyView()
        } else {
            let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
            let botAccent = orbisBotAccent(scheme)
            let needsYou = snap?.needsYouCount ?? 0
            let activeCount = items.filter { $0.status == "running" || $0.status == "needs_you" }.count
            let finishedCount = items.filter { $0.status == "completed" || $0.status == "failed" }.count
            let summaryText: String = {
                if needsYou > 0 { return L10n.tr("{0} 个等待审批", "\(needsYou)") }
                if activeCount > 0 { return L10n.tr("在途任务 {0} 项", "\(activeCount)") }
                return L10n.tr("已完成 {0} 项", "\(finishedCount)")
            }()
            let headerStatus: String = {
                if needsYou > 0 { return "needs_you" }
                if activeCount > 0 { return "running" }
                if items.contains(where: { $0.status == "failed" }) { return "failed" }
                return "completed"
            }()

            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded.toggle() }
                    } label: {
                        HStack(spacing: 8) {
                            OrbisBotStatusDot(status: headerStatus, palette: palette)
                            Text(summaryText)
                                .font(.orbisLabel(.medium))
                                .monospacedDigit()
                                .foregroundStyle(needsYou > 0 ? palette.warning : palette.text)
                                .lineLimit(1)
                            Spacer(minLength: 4)
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(expanded ? L10n.tr("收起任务列表") : L10n.tr("展开任务列表"))
                    .accessibilityIdentifier("orbis-bot-task-strip-header")

                    if finishedCount > 0 {
                        Button {
                            store.dismissHostBotItem(clearCompleted: true)
                        } label: {
                            Text(L10n.tr("清理已完成"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(botAccent)
                                .padding(.horizontal, 8)
                                .frame(minHeight: 36)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.connection != .secured)
                        .accessibilityIdentifier("orbis-bot-clear-completed")
                    }

                    Button {
                        withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded.toggle() }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(palette.secondary)
                            .rotationEffect(.degrees(expanded ? 180 : 0))
                            .frame(width: 28, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHidden(true)
                }
                .padding(.horizontal, 12)

                OrbisCollapse(expanded: expanded) {
                    ScrollView {
                        VStack(spacing: 4) {
                            ForEach(items) { item in
                                let canOpen = (item.runtimeId != nil && store.runtimes.contains(where: { $0.runtimeId == item.runtimeId })) || (item.sessionId?.isEmpty == false)
                                let statusLine: String = {
                                    if item.status == "needs_you" { return item.pendingPrompt ?? L10n.tr("等待审批") }
                                    if item.status == "running" { return L10n.tr("运行中") }
                                    if let sum = item.summary, !sum.isEmpty { return sum }
                                    return item.agentKind
                                }()
                                HStack(spacing: 8) {
                                    Button {
                                        if canOpen { onOpenItem(item) }
                                    } label: {
                                        HStack(spacing: 8) {
                                            OrbisBotStatusDot(status: item.status, palette: palette)
                                            VStack(alignment: .leading, spacing: 2) {
                                                HStack(spacing: 6) {
                                                    Text(item.title)
                                                        .font(.orbisLabel())
                                                        .foregroundStyle(palette.text)
                                                        .lineLimit(1)
                                                    Spacer(minLength: 4)
                                                    Text(item.agentKind)
                                                        .font(.orbisCaption())
                                                        .foregroundStyle(palette.secondary)
                                                        .lineLimit(1)
                                                }
                                                Text(statusLine)
                                                    .font(.orbisCaption())
                                                    .foregroundStyle(item.status == "needs_you" ? palette.warning : item.status == "failed" ? palette.error : palette.secondary)
                                                    .lineLimit(1)
                                            }
                                        }
                                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!canOpen)

                                    OrbisIconButton(symbol: "xmark", label: L10n.tr("移除任务记录"), size: 28) {
                                        store.dismissHostBotItem(itemId: item.id)
                                    }
                                    .orbisNested()
                                    .disabled(store.connection != .secured)
                                    .accessibilityIdentifier("orbis-bot-dismiss-\(item.id)")
                                }
                                .padding(.leading, 10)
                                .padding(.trailing, 4)
                                .padding(.vertical, 4)
                                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(palette.lift))
                                .accessibilityIdentifier("orbis-bot-item-\(item.id)")
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.bottom, 8)
                    }
                    .frame(maxHeight: 220)
                }
            }
            .neuSurface(inset: false, radius: 14, intensity: 0.45)
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(botAccent.opacity(0.22), lineWidth: 1)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("orbis-bot-task-strip")
            .onAppear {
                if needsYou > 0 { expanded = true }
                lastNeedsYou = needsYou
            }
            .onChange(of: needsYou) { _, next in
                if next > lastNeedsYou && next > 0 {
                    withAnimation(reduceMotion ? nil : .orbisCollapse) { expanded = true }
                }
                lastNeedsYou = next
            }
        }
    }
}

struct OrbisBotWorkspaceView: View {
    @ObservedObject var store: OrbisStore
    let onHistory: () -> Void
    let onDownloads: () -> Void
    let onOpenFilePreview: (UUID) -> Void
    let onOpenWorkerItem: (BotDispatchItemUi) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var settingsOpen = false
    @State private var autoWokenSessionId: String?
    @State private var coldInput = ""
    @FocusState private var coldFocused: Bool

    private var activeBotRuntime: RuntimeSummary? {
        store.runtimes.first { isBotMainRuntime($0, snapshot: store.botSnapshot) }
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        Group {
            if let rt = activeBotRuntime,
               store.selectedRuntimeId == rt.runtimeId,
               let chat = ChatView(
                   model: store.chatScreens,
                   onBack: {},
                   onHistory: onHistory,
                   onDownloads: onDownloads,
                   onReturnToNewSession: {},
                   customTopBar: AnyView(
                       VStack(spacing: 0) {
                           OrbisBotTopBar(
                               store: store,
                               runtime: rt,
                               onHistory: onHistory,
                               onDownloads: onDownloads,
                               onOpenSettings: {
                                   store.refreshHostBot()
                                   settingsOpen = true
                               }
                           )
                           OrbisBotTaskStrip(store: store, onOpenItem: onOpenWorkerItem)
                       }
                   )
               ) {
                chat
                    .environment(\.orbisIsBotMainChat, true)
                    .environment(\.openChatFilePreview, onOpenFilePreview)
                    .id(store.chatScreens.navigation.target.pageIdentity)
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
            if let rid, store.selectedRuntimeId != rid {
                store.selectRuntime(rid)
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
        coldFocused = false
        store.openHostBot(prompt: trimmed) { rid in
            if let rid { store.selectRuntime(rid) }
        }
    }

    @ViewBuilder
    private func coldShell(palette: OrbisPalette, snap: HostBotSnapshotUi?) -> some View {
        let botAccent = orbisBotAccent(scheme)
        let autoWakePending = store.connection == .secured && snap?.enabled == true &&
            (snap?.sessionId?.isEmpty == false) && activeBotRuntime == nil &&
            store.botError == nil && autoWokenSessionId != snap?.sessionId
        let waking = store.botBusy || autoWakePending
        let trimmed = coldInput.trimmingCharacters(in: .whitespacesAndNewlines)
        let canSend = store.connection == .secured && !store.botBusy && !trimmed.isEmpty && snap?.enabled != false
        let quickPrompts = [
            L10n.tr("汇报当前所有项目进展"),
            L10n.tr("检查待我确认的事项"),
            L10n.tr("总结最近的工作改动"),
        ]

        VStack(spacing: 0) {
            OrbisBotTopBar(
                store: store,
                runtime: nil,
                onHistory: nil,
                onDownloads: onDownloads,
                onOpenSettings: {
                    store.refreshHostBot()
                    settingsOpen = true
                }
            )
            OrbisBotTaskStrip(store: store, onOpenItem: onOpenWorkerItem)

            Spacer(minLength: 24)
            VStack(spacing: 14) {
                if waking {
                    OrbisBotAvatarBadge(status: "running", palette: palette, scheme: scheme, size: 60)
                    ProgressView().tint(botAccent)
                    Text(L10n.tr("正在唤醒 {0}…", snap?.name ?? "Bot"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                        .multilineTextAlignment(.center)
                } else if let err = store.botError, !err.isEmpty {
                    OrbisBotAvatarBadge(status: "failed", palette: palette, scheme: scheme, size: 60)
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
                            .foregroundStyle(botAccent)
                            .padding(.horizontal, 20)
                            .frame(minHeight: 44)
                            .neuSurface(inset: false, radius: OrbisRadius.control)
                    }
                    .buttonStyle(.plain)
                    .disabled(store.connection != .secured || store.botBusy)
                    .accessibilityIdentifier("orbis-bot-wake-retry")
                } else {
                    OrbisBotAvatarBadge(status: "idle", palette: palette, scheme: scheme, size: 64)
                    VStack(spacing: 4) {
                        Text(snap?.name ?? "Orbis Bot")
                            .font(.orbisTitle())
                            .foregroundStyle(palette.text)
                            .multilineTextAlignment(.center)
                        Text(L10n.tr("常驻个人总管 · 跨项目记忆与任务调度"))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .multilineTextAlignment(.center)
                    }
                    if store.connection == .secured && snap?.enabled != false {
                        VStack(spacing: 8) {
                            ForEach(quickPrompts, id: \.self) { promptText in
                                Button { sendColdPrompt(promptText) } label: {
                                    Text(promptText)
                                        .font(.orbisLabel(.medium))
                                        .foregroundStyle(palette.text)
                                        .frame(maxWidth: .infinity)
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 12)
                                        .neuSurface(inset: false, radius: 14, intensity: 0.35)
                                        .overlay {
                                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                .strokeBorder(botAccent.opacity(0.16), lineWidth: 1)
                                        }
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.top, 6)
                    }
                }
            }
            .padding(.horizontal, 28)
            Spacer(minLength: 24)

            HStack(alignment: .bottom, spacing: 8) {
                TextField(L10n.tr("向 {0} 交代任务或提问…", snap?.name ?? "Bot"), text: $coldInput, axis: .vertical)
                    .lineLimit(1...5)
                    .font(.orbisBody())
                    .focused($coldFocused)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .frame(minHeight: 48)
                    .orbisField(focused: coldFocused)
                    .disabled(store.connection != .secured || store.botBusy)
                    .accessibilityIdentifier("orbis-bot-cold-input")

                OrbisIconButton(symbol: "arrow.up", label: L10n.tr("发送消息"), tint: botAccent) {
                    let prompt = trimmed
                    guard !prompt.isEmpty else { return }
                    coldInput = ""
                    sendColdPrompt(prompt)
                }
                .disabled(!canSend)
                .accessibilityIdentifier("orbis-bot-cold-send")
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 12)
            .background(
                UnevenRoundedRectangle(topLeadingRadius: 22, bottomLeadingRadius: 0, bottomTrailingRadius: 0, topTrailingRadius: 22, style: .continuous)
                    .fill(palette.base)
                    .overlay {
                        UnevenRoundedRectangle(topLeadingRadius: 22, bottomLeadingRadius: 0, bottomTrailingRadius: 0, topTrailingRadius: 22, style: .continuous)
                            .fill(botAccent.opacity(0.055))
                    }
                    .overlay(alignment: .top) {
                        UnevenRoundedRectangle(topLeadingRadius: 22, bottomLeadingRadius: 0, bottomTrailingRadius: 0, topTrailingRadius: 22, style: .continuous)
                            .strokeBorder(botAccent.opacity(0.16), lineWidth: 1)
                    }
                    .ignoresSafeArea(edges: .bottom)
            )
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(
            ZStack {
                palette.base
                LinearGradient(
                    colors: [botAccent.opacity(0.055), Color.clear],
                    startPoint: .top,
                    endPoint: .bottom
                )
            }
            .ignoresSafeArea()
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-workspace")
    }
}

struct OrbisBotSettingsSheet: View {
    @ObservedObject var store: OrbisStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var selectedAgent: String = ""
    @State private var allowApprovalDelegation: Bool = false
    @State private var autoTidyUp: Bool = true
    @State private var lookAroundEnabled: Bool = false
    @State private var lookAroundIntervalMinutes: Int = 120
    @State private var soulText: String = ""
    @State private var memoryText: String = ""
    @State private var loadedRevision: Int = -1
    @State private var pendingSaveFromRevision: Int?
    @State private var confirmResetOpen = false

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let botAccent = orbisBotAccent(scheme)
        let snap = store.botSnapshot
        VStack(spacing: 16) {
            HStack {
                Text(L10n.tr("Bot 设置")).font(.orbisTitle()).foregroundStyle(palette.text)
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismiss() }
                    .accessibilityIdentifier("orbis-bot-settings-close")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let agents = snap?.availableAgents, !agents.isEmpty {
                        Text(L10n.tr("承载 Agent")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(agents, id: \.self) { kind in
                                    Button { selectedAgent = kind } label: {
                                        Text(kind)
                                            .font(.orbisLabel(selectedAgent == kind ? .semibold : .regular))
                                            .foregroundStyle(selectedAgent == kind ? botAccent : palette.secondary)
                                            .padding(.horizontal, 16)
                                            .frame(minHeight: 48)
                                            .neuSurface(inset: selectedAgent == kind, radius: OrbisRadius.control)
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("orbis-bot-agent-\(kind)")
                                }
                            }
                        }
                    }
                    Toggle(isOn: $allowApprovalDelegation) {
                        Text(L10n.tr("允许 Bot 代批权限")).font(.orbisLabel(.medium)).foregroundStyle(palette.text)
                    }
                    .tint(botAccent)
                    .padding(14)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
                    .accessibilityIdentifier("orbis-bot-approval-delegation")
                    Toggle(isOn: $autoTidyUp) {
                        Text(L10n.tr("自动整理记忆")).font(.orbisLabel(.medium)).foregroundStyle(palette.text)
                    }
                    .tint(botAccent)
                    .padding(14)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
                    .accessibilityIdentifier("orbis-bot-auto-tidy")
                    VStack(alignment: .leading, spacing: 10) {
                        Toggle(isOn: $lookAroundEnabled) {
                            Text(L10n.tr("定时巡检")).font(.orbisLabel(.medium)).foregroundStyle(palette.text)
                        }
                        .tint(botAccent)
                        if lookAroundEnabled {
                            HStack(spacing: 8) {
                                ForEach([(60, "1 小时"), (120, "2 小时"), (240, "4 小时")], id: \.0) { mins, label in
                                    let chosen = lookAroundIntervalMinutes == mins
                                    Button { lookAroundIntervalMinutes = mins } label: {
                                        Text(L10n.tr(label))
                                            .font(.orbisCaption(chosen ? .semibold : .regular))
                                            .foregroundStyle(chosen ? botAccent : palette.secondary)
                                            .padding(.horizontal, 12).padding(.vertical, 8)
                                            .neuSurface(inset: chosen, radius: OrbisRadius.control)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                    .padding(14)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
                    .accessibilityIdentifier("orbis-bot-look-around")
                    Text(L10n.tr("行事准则")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                    TextEditor(text: $soulText)
                        .font(.orbisBody())
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 112)
                        .neuSurface(inset: true, radius: OrbisRadius.control, padding: 12)
                        .accessibilityIdentifier("orbis-bot-soul-editor")

                    Text(L10n.tr("长期记忆")).font(.orbisLabel()).foregroundStyle(palette.secondary)
                    TextEditor(text: $memoryText)
                        .font(.orbisBody())
                        .scrollContentBackground(.hidden)
                        .frame(minHeight: 112)
                        .neuSurface(inset: true, radius: OrbisRadius.control, padding: 12)
                        .accessibilityIdentifier("orbis-bot-memory-editor")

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
                            store.configureHostBot(expectedRevision: rev, agentKind: selectedAgent.isEmpty ? nil : selectedAgent, soul: soulText, memory: memoryText, allowApprovalDelegation: allowApprovalDelegation, autoTidyUp: autoTidyUp, lookAroundEnabled: lookAroundEnabled, lookAroundIntervalMinutes: lookAroundIntervalMinutes)
                        } label: {
                            Text(L10n.tr("保存 Bot 设置")).font(.orbisLabel(.semibold)).foregroundStyle(botAccent)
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
        .confirmationDialog(snap?.name ?? "Bot", isPresented: $confirmResetOpen, titleVisibility: .visible) {
            Button(L10n.tr("开启新对话")) {
                store.resetHostBotSession()
                dismiss()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("将创建一个新的 Bot 对话。"))
        }
        .onAppear { syncDraft(snap) }
        .onChange(of: snap?.revision) { _, newRev in
            if let savedFrom = pendingSaveFromRevision, let newRev, newRev > savedFrom {
                pendingSaveFromRevision = nil
                dismiss()
                return
            }
            syncDraft(store.botSnapshot)
        }
    }

    private func syncDraft(_ snap: HostBotSnapshotUi?) {
        guard let snap, snap.revision != loadedRevision else { return }
        loadedRevision = snap.revision
        selectedAgent = snap.agentKind ?? snap.availableAgents.first ?? ""
        allowApprovalDelegation = snap.allowApprovalDelegation; autoTidyUp = snap.autoTidyUp; lookAroundEnabled = snap.lookAroundEnabled; lookAroundIntervalMinutes = snap.lookAroundIntervalMinutes; soulText = snap.soul
        memoryText = snap.memory
    }
}
