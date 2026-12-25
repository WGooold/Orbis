import SwiftUI

struct ChatHistoryProgress: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Environment(\.orbisVisualActive) private var visualActive
    let loading: Bool
    let pullProgress: () -> CGFloat

    private enum Phase: CaseIterable {
        case pull, armed, loading
        var title: String {
            switch self {
            case .pull: L10n.tr("下拉加载历史")
            case .armed: L10n.tr("松手加载")
            case .loading: L10n.tr("正在加载更早的历史…")
            }
        }
        func color(_ palette: OrbisPalette) -> Color { self == .armed ? palette.accent : palette.secondary }
    }

    var body: some View {
        let progress = loading ? 1 : pullProgress()
        let phase: Phase = loading ? .loading : progress >= 1 ? .armed : .pull
        let palette = OrbisPalette(scheme)
        HStack(spacing: 8) {
            ZStack {
                glyph(phase, progress: progress, palette: palette)
                    .id(phase).transition(.opacity)
            }.frame(width: 18, height: 18).accessibilityHidden(true)
            Titles(pull: phase == .pull ? 1 : 0, armed: phase == .armed ? 1 : 0, palette: palette)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .neuSurface(radius: OrbisRadius.control, intensity: 0.6, concentric: false)
        .animation(reduceMotion || !visualActive ? nil : InteractionMotion.stateMorph, value: phase)
        // Keep touch position, opacity, and the ring's trim out of the discrete morph.
        .offset(y: reduceMotion ? 0 : -6 * (1 - progress))
        .opacity(0.65 + 0.35 * progress)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(phase.title)
        .accessibilityIdentifier(loading ? "chat-history-loading" : "chat-history-pull")
    }

    @ViewBuilder private func glyph(_ phase: Phase, progress: CGFloat, palette: OrbisPalette) -> some View {
        if phase == .loading {
            ProgressView().controlSize(.small)
        } else {
            let color = phase.color(palette)
            ZStack {
                Circle().stroke(palette.secondary.opacity(0.2), lineWidth: 2)
                Circle().trim(from: 0, to: progress)
                    .stroke(color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(nil, value: progress)
                Image(systemName: "arrow.down").font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(color)
            }.padding(1).frame(width: 18, height: 18)
        }
    }

    // CHAT-PAGING-09: drive width and the title handoff from the same animation.
    // Only the leading phase can draw text, even when a quick reversal retargets it.
    private struct Titles: View, Animatable {
        var pull: CGFloat
        var armed: CGFloat
        let palette: OrbisPalette

        var animatableData: AnimatablePair<CGFloat, CGFloat> {
            get { .init(pull, armed) }
            set { (pull, armed) = (newValue.first, newValue.second) }
        }

        var body: some View {
            let weights = [pull, armed, 1 - pull - armed]
            let ranked = weights.sorted(by: >)
            let leadingOpacity = Double(min(1, 2 * (ranked[0] - ranked[1])))
            ChatHistoryLabelLayout(weights: weights) {
                ForEach(Array(Phase.allCases.enumerated()), id: \.element) { index, label in
                    Text(label.title).font(.orbisLabel()).foregroundStyle(label.color(palette))
                        .lineLimit(1)
                        .opacity(weights[index] == ranked[0] ? leadingOpacity : 0)
                }
            }
            // The slot can mask a changing width; it must not reflow the title.
            .clipped()
            .transaction { $0.animation = nil }
        }
    }
}

private struct ChatHistoryLabelLayout: Layout {
    let weights: [CGFloat]

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let titleProposal = ProposedViewSize(width: proposal.width, height: nil)
        return zip(subviews, weights).reduce(into: .zero) { size, entry in
            let label = entry.0.sizeThatFits(titleProposal)
            size.width += label.width * entry.1
            size.height = max(size.height, label.height)
        }
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let titleProposal = ProposedViewSize(width: proposal.width, height: nil)
        for label in subviews {
            label.place(at: CGPoint(x: bounds.minX, y: bounds.midY), anchor: .leading, proposal: titleProposal)
        }
    }
}

struct ChatLaunchNoticeRegion: View, Equatable {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    let mountToken: UUID
    private var ownsViewport: Bool { model.ownsMount(target: actions.target, token: mountToken) }
    let onBack: () -> Void
    let onReturnToNewSession: () -> Void
    @Environment(\.colorScheme) private var scheme
    @State private var confirmingEnd = false
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.actions == rhs.actions && lhs.mountToken == rhs.mountToken
    }
    private var facts: ChatNoticesState { model.notices }
    var body: some View {
        if let launch = facts.launch, facts.isLaunchPage, launch.failure != nil || launch.unconfirmed {
            let unconfirmed = launch.unconfirmed && !launch.rejected
            let title = L10n.tr(unconfirmed ? "启动未确认" : "启动失败")
            VStack(alignment: .leading, spacing: 8) {
                if let detail = FeedbackText.openClawInlineLaunchDetail(agent: launch.agentKind, detail: launch.failure, unconfirmed: unconfirmed) {
                    let palette = OrbisPalette(scheme)
                    Text(title).font(.orbisCaption()).foregroundStyle(unconfirmed ? palette.secondary : palette.error)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Text(detail).font(.orbisCaption()).foregroundStyle(palette.secondary)
                        .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("launch-openclaw-detail")
                } else {
                    OrbisStatusWithInfo(title: title,
                        message: launch.failure ?? L10n.tr("启动未确认：电脑端尚未报告会话上线，请稍后在会话列表中查看。"), error: !unconfirmed)
                }
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { launchActions(launch) }.fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 8) { launchActions(launch) }
                }
            }.neuSurface(radius: OrbisRadius.control, intensity: 0.6, padding: 12)
                .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 4)
                .accessibilityElement(children: .contain).accessibilityIdentifier("launch-notice")
                .alert(L10n.tr("结束本次等待？"), isPresented: $confirmingEnd) {
                    Button(L10n.tr("结束等待")) { endLaunch(launch.requestId) }
                    Button(L10n.tr("取消"), role: .cancel) {}
                } message: {
                    Text(L10n.tr("电脑上的会话可能仍在启动。结束等待后首句会保留为草稿；再次创建可能打开另一个会话。"))
                }
        }
    }

    @ViewBuilder private func launchActions(_ launch: HostConnection.LaunchState) -> some View {
        if launch.rejected {
            OrbisActionButton(title: L10n.tr("返回新建")) { endLaunch(launch.requestId) }
                .disabled(launch.endingWait).accessibilityIdentifier("launch-abandon")
        } else {
            OrbisActionButton(title: launch.configured ? L10n.tr("核对原启动") : L10n.tr("重试"), symbol: "arrow.clockwise") {
                actions.retryLaunch()
            }.disabled(launch.endingWait).accessibilityIdentifier("launch-retry")
            if launch.canEndConfiguredLaunch {
                OrbisActionButton(title: L10n.tr("结束等待")) { confirmingEnd = true }
                    .disabled(launch.endingWait).accessibilityIdentifier("launch-abandon")
            }
        }
        OrbisActionButton(title: L10n.tr("返回"), action: onBack).accessibilityIdentifier("launch-back")
    }

    private func endLaunch(_ id: String) {
        guard ownsViewport else { return }
        Task { @MainActor in
            if await actions.endConfiguredLaunch(id, mayReturnToDraft: { ownsViewport && model.visualActivity.active }) {
                onReturnToNewSession()
            }
        }
    }
}

struct ChatNoticesRegion: View, Equatable {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    let mountToken: UUID
    private var ownsViewport: Bool { model.ownsMount(target: actions.target, token: mountToken) }
    let viewport: ChatViewportController
    let setComposerFocused: (Bool) -> Void
    let onBack: () -> Void
    let retryHistory: () -> Void
    let onReturnToNewSession: () -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisReduceMotion) private var reduceMotion
    @Environment(\.orbisVisualActive) private var visualActive
    @Environment(\.orbisBotChatIdentity) private var botChatIdentity
    static func == (lhs: Self, rhs: Self) -> Bool { lhs.model === rhs.model && lhs.actions == rhs.actions && lhs.mountToken == rhs.mountToken }
    private var showQuestion: Bool { viewport.showQuestionReminder && viewport.readingQuestion != nil }
    private var facts: ChatNoticesState { model.notices }
    private var hasNotices: Bool {
        guard let projection = facts.notice else { return false }
        return !projection.items.isEmpty || (facts.supported && !projection.complete)
    }
    var body: some View {
        let _ = ChatSchedulingTrace.regionBody(.notices)
        let _ = ChatDebugProbes.rendered(.notices)
        Group {
            if let launch = facts.launch, facts.isLaunchPage, launch.failure != nil || launch.unconfirmed {
                EmptyView()
            } else {
                historySlot
            }
        }
    }

    // CHAT-PAGING-07: one overlay slot, with separate visual and interaction lifetimes.
    // Keep the transcript, notices, and the live retry's hit target out of the fade.
    private var historySlot: some View {
        let history = model.transcript
        let loading = history.historyLoading || viewport.awaitingOlderPage
        let progress = loading || viewport.showingHistoryPull
        let retry = !progress && history.hasOlder && history.historyError != nil
        let motion = !reduceMotion && visualActive
        let visible = progress || retry
        let fade: AnyTransition = motion ? .opacity : .identity
        return VStack(spacing: 0) {
            ZStack(alignment: .top) {
                if !progress && !retry {
                    if let message = history.historyError {
                        historyErrorBanner(message: message, canRetry: !history.cached && history.canSend && !history.syncing)
                            .padding(.bottom, hasNotices ? 6 : 0)
                    } else if !hasNotices {
                        Group {
                            if showQuestion, let question = viewport.readingQuestion {
                                questionReminder(question).padding(.horizontal, 16).padding(.top, 6)
                                    .transition(motion ? InteractionMotion.notice : .identity)
                            }
                        }.animation(motion ? InteractionMotion.panel : nil, value: showQuestion)
                            .transition(.identity)
                    }
                }
                ZStack(alignment: .top) {
                    Group {
                        if progress {
                            ChatHistoryProgress(loading: loading, pullProgress: { viewport.historyPullVisualProgress })
                                .padding(.horizontal, 16).padding(.top, 6)
                                .transition(fade)
                        }
                    }
                    .accessibilityHidden(!progress)
                    .allowsHitTesting(false)
                    .animation(motion ? (progress ? InteractionMotion.state : InteractionMotion.exit) : nil, value: progress)
                    Group {
                        if retry {
                            historyRetry(enabled: !history.syncing && (history.canSend || history.cached))
                                .transition(fade)
                        }
                    }
                    .accessibilityHidden(!retry)
                    .allowsHitTesting(retry)
                    .animation(motion ? (retry ? InteractionMotion.state : InteractionMotion.exit) : nil, value: retry)
                }
                // Enter the pull at the finger's offset; travel only when appearing
                // without a finger or retiring the slot, not when crossfading to retry.
                .animation(motion && (!visible || loading || retry) ? (visible ? InteractionMotion.state : InteractionMotion.exit) : nil) {
                    $0.offset(y: motion && !visible ? -6 : 0)
                }
            }
            if hasNotices { runtimeNotices }
        }
        .id(mountToken)
    }
    private var runtimeNotices: some View {
        RuntimeNoticesView(model: model, actions: actions, runtimeId: actions.runtimeId,
                           supported: facts.supported).padding(.horizontal, 16)
    }
    private func historyErrorBanner(message: String, canRetry: Bool) -> some View {
        OrbisNotice(
            text: message,
            error: true,
            trailing: canRetry ? AnyView(OrbisTextButton(title: L10n.tr("重试")) { actions.refresh() }.orbisNested()) : nil
        )
        .padding(.horizontal, 16).padding(.top, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat-history-error")
    }
    private func historyRetry(enabled: Bool) -> some View {
        let p = OrbisPalette(scheme)
        return OrbisMotionButton { if ownsViewport { retryHistory() } } label: {
            HStack(spacing: 12) {
                Text(L10n.tr("历史加载失败"))
                    .foregroundStyle(p.error)
                    .lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                Text(L10n.tr("重试")).foregroundStyle(.tint).fixedSize(horizontal: true, vertical: false)
            }.font(.orbisLabel()).padding(.horizontal, 14).padding(.vertical, 10).frame(minHeight: 48)
        }.buttonStyle(NeuButtonStyle())
            .disabled(!enabled)
            .accessibilityIdentifier("chat-history-retry")
            .padding(.horizontal, 16).padding(.top, 6)
    }
    private func questionReminder(_ question: ChatQuestion) -> some View {
        let p = OrbisPalette(scheme)
        return OrbisMotionButton {
            guard ownsViewport, viewport.showQuestionReminder, viewport.readingQuestion == question else { return }
            setComposerFocused(false)
            ChatDebugProbes.armQuestionPreemption(viewport)
            viewport.update { $0.locateQuestion(question.messageId, bottomDistance: viewport.bottomDistance) }
        } label: {
            HStack(spacing: 12) {
                HStack(spacing: 8) {
                    Text(L10n.tr("最近提问")).font(.orbisCaption(.medium)).foregroundStyle(p.secondary)
                        .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                    Text(question.text).font(.orbisLabel()).foregroundStyle(p.text)
                        .lineLimit(1).multilineTextAlignment(.leading)
                }.frame(maxWidth: .infinity, alignment: .leading)
                OrbisActionSymbol(systemName: "arrow.up.left").font(.orbisLabel(.medium)).foregroundStyle(botChatIdentity != nil ? p.accent : p.agent(model.shell.kind))
                    .accessibilityHidden(true)
            }.padding(.horizontal, 14).padding(.vertical, 10).frame(minHeight: 48)
        }.buttonStyle(NeuButtonStyle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(question.accessibilityLabel)
            .accessibilityHint(L10n.tr("定位到原消息"))
            .accessibilityIdentifier("chat-question-reminder")
            .accessibilityAddTraits(.isButton)
    }


}

struct ChatHeaderView: View, Equatable {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    let fallbackRuntime: RuntimeSummary
    private var target: ChatActionContext { actions.target }

    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisFoldReading) private var foldReading
    @Environment(\.orbisOpenSessionDirectory) private var openDirectory
    @Environment(\.sharedWorkspacePresentation) private var sharedWorkspaceState
    @Environment(\.orbisBotChatIdentity) private var botChatIdentity
    let composerFocus: ChatComposerFocus
    let downloadFlight: DownloadFlight
    let onBack: () -> Void
    let onHistory: () -> Void
    let onDownloads: () -> Void
    var onRemoteDesktop: (() -> Void)? = nil
    @State private var runtimeInfoOpen = false
    private var facts: ChatHeaderState { model.header }
    private var runtime: RuntimeSummary { facts.runtime ?? fallbackRuntime }
    private var kind: String? { facts.kind }
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.model === rhs.model && lhs.actions == rhs.actions &&
            lhs.composerFocus === rhs.composerFocus && lhs.downloadFlight === rhs.downloadFlight
    }
    var body: some View {
        let _ = ChatSchedulingTrace.regionBody(.header)
        let _ = ChatDebugProbes.rendered(.header)
        let p = OrbisPalette(scheme)
        let presentation = facts.modelPresentation ?? .make(runtime: runtime, connected: false)
        return OrbisHeader {
            OrbisIconButton(symbol: "arrow.left", label: L10n.tr("返回"), action: onBack)
            if foldReading {
                OrbisIconButton(symbol: "sidebar.left", label: L10n.tr("打开会话目录")) {
                    composerFocus.focused = false
                    openDirectory()
                }.accessibilityIdentifier("fold-reading-directory")
            }
        } title: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if let bot = botChatIdentity {
                        OrbisBotCharacterAvatar(avatarId: bot.avatarId, size: 20)
                    } else {
                        AgentEmblem(kind: kind, size: 18, recessed: false)
                    }
                    OrbisMotionText(botChatIdentity?.name ?? facts.displayName).font(.orbisBody(.semibold)).lineLimit(1)
                }
                HStack(spacing: 8) {
                    if facts.connection == .secured {
                        RuntimeStatusLabel(status: runtime.presentationStatus, syncing: facts.syncing, title: runtime.presentationTitle)
                            .fixedSize(horizontal: true, vertical: false)
                    } else {
                        HStack(spacing: 5) {
                            Circle().fill(facts.connection == .error ? p.error : p.warning)
                                .frame(width: 7, height: 7).frame(width: 14, height: 14)
                            OrbisMotionText(connectionTitle(facts.connection)).font(.orbisCaption()).lineLimit(1)
                        }.foregroundStyle(p.secondary).fixedSize(horizontal: true, vertical: false)
                    }
                    if let model = presentation.model {
                        OrbisMotionText([model, presentation.thinking].compactMap { $0 }.joined(separator: " · "))
                            .font(.orbisCaption()).foregroundStyle(p.secondary).lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading).layoutPriority(1)
                    }
                    if let indicator = presentation.indicator {
                        OrbisMotionText(indicator).font(.orbisCaption()).foregroundStyle(p.secondary).lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false).accessibilityIdentifier("chat-model-switching")
                    }
                }
            }.contentShape(Rectangle()).onTapGesture { if actions.isCurrent { composerFocus.focused = false; runtimeInfoOpen = true } }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(L10n.tr("{0}，{1}，{2}", botChatIdentity?.name ?? agentTitle(kind), facts.displayName, facts.connection == .secured ? runtime.presentationTitle : connectionTitle(facts.connection)))
                .modifier(ChatTitleDiagnostics(value: [presentation.model, presentation.thinking, presentation.indicator].compactMap { $0 }.joined(separator: " · ")))
                .accessibilityHint((runtime.agentKind == "opencode" || runtime.agentKind == "geminiWeb" || ((runtime.agentKind == "dsh" || runtime.agentKind == "dshDesktop") && runtime.permissionManagement?.settings.contains(where: { $0.id == "agent-preset" }) == true)) ? L10n.tr("会话配置") : L10n.tr("模型与深度")).accessibilityIdentifier("chat-title")
                .accessibilityAddTraits(.isButton)
        } trailing: {
            if actions.connection.canOpenRemoteDesktop, let onRemoteDesktop {
                OrbisRemoteDesktopIconButton(label: L10n.tr("远程桌面")) {
                    composerFocus.focused = false
                    onRemoteDesktop()
                }
                .accessibilityIdentifier("chat-remote-desktop")
            }
            if actions.connection.supportsSharedWorkspace, let wsState = sharedWorkspaceState {
                SharedWorkspaceHeaderButton(state: wsState, accent: botChatIdentity != nil ? p.accent : p.agent(kind)) {
                    composerFocus.focused = false
                    wsState.toggle()
                }
            }
            OrbisIconButton(symbol: "clock.arrow.circlepath", label: L10n.tr("历史与分支"), action: onHistory)
            OrbisIconButton(symbol: "arrow.down.to.line", label: L10n.tr("下载"), action: onDownloads)
                .downloadFlightTarget(downloadFlight).accessibilityIdentifier("chat-downloads")
        }
        .accessibilityElement(children: .contain).accessibilityIdentifier("chat-navigation-bar")
        .orbisBottomSheet(isPresented: $runtimeInfoOpen) {
            SessionModelConfigurationView(target: target, fallbackRuntime: actions.runtime ?? fallbackRuntime).orbisSheet([.medium, .large])
        }
    }
}

struct SharedWorkspaceHeaderButton: View {
    @ObservedObject var state: SharedWorkspacePresentationState
    let accent: Color
    let action: () -> Void

    var body: some View {
        OrbisIconButton(symbol: state.isOpen ? "folder.fill" : "folder", label: L10n.tr("工作区"), tint: state.isOpen ? accent : nil, action: action)
            .overlay(alignment: .topTrailing) {
                if state.hasUnreadTurnBadge && !state.isOpen {
                    Circle()
                        .fill(accent)
                        .frame(width: 8, height: 8)
                        .offset(x: -8, y: 8)
                        .allowsHitTesting(false)
                }
            }
            .accessibilityIdentifier("chat-shared-workspace")
    }
}

/// Notices float over the top of the transcript. Each one is a single opaque banner that
/// carries its own close action and, when unverified, the re-check action inside it.
struct RuntimeNoticesView: View {
    let model: ChatScreenModel
    let actions: ChatSessionActions
    private var target: ChatActionContext { actions.target }
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    let runtimeId: String
    /// 只有 Codex（含桌面版）会上报通知来源；其他运行时没有「待核对」可言，不显示核对提示。
    let supported: Bool
    var body: some View {
        if let projection = model.notices.notice, !projection.items.isEmpty || (supported && !projection.complete) {
            let unverified = supported && (projection.verification == "unknown" || !projection.complete || model.notices.connection != .secured)
            ScrollView {
                VStack(spacing: 8) {
                    if projection.items.isEmpty {
                        banner(text: L10n.tr("通知状态待核对"), severity: "info", recheck: unverified, close: nil)
                    }
                    ForEach(Array(projection.items.enumerated()), id: \.element.id) { index, notice in
                        banner(text: notice.displayMessage, severity: notice.displaySeverity,
                               recheck: index == 0 && (unverified || (supported && notice.verification == "unknown")),
                               close: { if actions.isCurrent { actions.dismissNotification(notice.notificationId) } })
                    }
                }.padding(.vertical, 6)
            }.frame(maxHeight: 180).scrollBounceBehavior(.basedOnSize).accessibilityIdentifier("runtime-notifications")
        }
    }

    private func banner(text: String, severity: String, recheck: Bool, close: (() -> Void)?) -> some View {
        let p = OrbisPalette(scheme)
        let tint = severity == "error" ? p.error : severity == "warning" ? p.warning : p.secondary
        let symbol = severity == "error" ? "exclamationmark.circle" : severity == "warning" ? "exclamationmark.triangle" : "info.circle"
        return HStack(alignment: .top, spacing: 10) {
            OrbisActionSymbol(systemName: symbol)
                .foregroundStyle(tint).orbisIconBaseline(OrbisTextSize.label)
            VStack(alignment: .leading, spacing: 6) {
                Text(text).font(.orbisLabel()).foregroundStyle(severity == "info" ? p.text : tint)
                    .fixedSize(horizontal: false, vertical: true)
                if recheck {
                    HStack(spacing: 10) {
                        Text(L10n.tr("通知状态待核对")).font(.orbisCaption()).foregroundStyle(p.secondary)
                        OrbisMotionButton { if actions.isCurrent { actions.syncNotifications() } } label: {
                            Label { Text(L10n.tr("重新核对")) } icon: { OrbisActionSymbol(systemName: "arrow.clockwise") }
                                .font(.orbisCaption(.semibold))
                        }.buttonStyle(.plain).foregroundStyle(.tint).disabled(model.notices.connection != .secured)
                    }
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let close {
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭通知"), size: 28, action: close)
                    .orbisNested().disabled(model.notices.connection != .secured)
            }
        }.neuSurface(radius: OrbisRadius.control, intensity: 0.6, padding: 12)
    }
}
