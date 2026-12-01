import SwiftUI

struct OrbisBotHomeCard: View {
    @ObservedObject var store: OrbisStore
    let onOpenRuntime: (RuntimeSummary) -> Void
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var settingsOpen = false
    @State private var pendingOpenRuntimeId: String?

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                Button {
                    if let rid = snap?.runtimeId, let rt = store.runtimes.first(where: { $0.runtimeId == rid }) {
                        onOpenRuntime(rt)
                    } else {
                        store.openHostBot { rid in
                            guard let rid else { return }
                            if let rt = store.runtimes.first(where: { $0.runtimeId == rid }) {
                                pendingOpenRuntimeId = nil
                                onOpenRuntime(rt)
                            } else {
                                pendingOpenRuntimeId = rid
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 12) {
                        botDot(status: snap?.status ?? "idle", palette: palette)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(snap?.name ?? L10n.tr("电脑总管"))
                                .font(.orbisBody(.semibold))
                                .foregroundStyle(palette.text)
                                .lineLimit(1)
                            Text(statusSummary(snap))
                                .font(.orbisLabel())
                                .monospacedDigit()
                                .foregroundStyle(snap?.status == "needs_you" || (snap?.needsYouCount ?? 0) > 0 ? palette.warning : palette.secondary)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .frame(minHeight: 48)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(store.botBusy)
                .accessibilityIdentifier("orbis-bot-open")

                OrbisIconButton(symbol: "slider.horizontal.3", label: L10n.tr("总管设置"), compact: true) {
                    store.refreshHostBot()
                    settingsOpen = true
                }
                .accessibilityIdentifier("orbis-bot-settings")
            }

            if let items = snap?.items, !items.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(items.prefix(4)) { item in
                        Button {
                            if let rid = item.runtimeId, let rt = store.runtimes.first(where: { $0.runtimeId == rid }) {
                                onOpenRuntime(rt)
                            }
                        } label: {
                            HStack(spacing: 8) {
                                botDot(status: item.status, palette: palette)
                                Text(item.title)
                                    .font(.orbisLabel())
                                    .foregroundStyle(palette.text)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                Text(item.status == "needs_you" ? L10n.tr("等待审批") : item.status == "running" ? L10n.tr("运行中") : item.agentKind)
                                    .font(.orbisCaption())
                                    .foregroundStyle(item.status == "needs_you" ? palette.warning : palette.secondary)
                            }
                            .padding(.horizontal, 12)
                            .frame(minHeight: 48)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("orbis-bot-item-\(item.id)")
                    }
                }
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.lift))
            }
        }
        .neuSurface(inset: false, radius: OrbisRadius.card, padding: 16)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-card")
        .sheet(isPresented: $settingsOpen) {
            OrbisBotSettingsSheet(store: store)
        }
        .onChange(of: store.runtimes) { _, runtimes in
            if let pending = pendingOpenRuntimeId, let rt = runtimes.first(where: { $0.runtimeId == pending }) {
                pendingOpenRuntimeId = nil
                onOpenRuntime(rt)
            }
        }
        .task(id: store.connection == .secured && store.supportsHostBot) {
            if store.connection == .secured && store.supportsHostBot && store.botSnapshot == nil {
                store.refreshHostBot()
            }
        }
    }

    private func statusSummary(_ snap: HostBotSnapshotUi?) -> String {
        guard let snap else { return L10n.tr("空闲") }
        if snap.needsYouCount > 0 { return L10n.tr("{0} 个等待审批", "\(snap.needsYouCount)") }
        if snap.runningCount > 0 { return L10n.tr("{0} 个运行中", "\(snap.runningCount)") }
        if snap.status == "running" { return L10n.tr("运行中") }
        return snap.agentKind ?? L10n.tr("空闲")
    }

    @ViewBuilder
    private func botDot(status: String, palette: OrbisPalette) -> some View {
        let color = status == "needs_you" ? palette.warning : status == "running" || status == "completed" ? palette.success : status == "failed" ? palette.error : palette.faint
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

struct OrbisBotSettingsSheet: View {
    @ObservedObject var store: OrbisStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var selectedAgent: String = ""
    @State private var allowApprovalDelegation: Bool = false
    @State private var soulText: String = ""
    @State private var memoryText: String = ""
    @State private var loadedRevision: Int = -1
    @State private var pendingSaveFromRevision: Int?
    @State private var confirmResetOpen = false

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let snap = store.botSnapshot
        VStack(spacing: 16) {
            HStack {
                Text(L10n.tr("总管设置")).font(.orbisTitle()).foregroundStyle(palette.text)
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
                                            .foregroundStyle(selectedAgent == kind ? palette.accent : palette.secondary)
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
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.tr("允许总管代批权限")).font(.orbisLabel(.medium)).foregroundStyle(palette.text)
                            Text(L10n.tr("开启后，总管可替子会话单次批准权限请求；你仍可在手机端亲自拍板。"))
                                .font(.orbisCaption()).foregroundStyle(palette.secondary)
                        }
                    }
                    .tint(palette.accent)
                    .padding(14)
                    .neuSurface(inset: false, radius: OrbisRadius.control)
                    .accessibilityIdentifier("orbis-bot-approval-delegation")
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
                            store.configureHostBot(expectedRevision: rev, agentKind: selectedAgent.isEmpty ? nil : selectedAgent, soul: soulText, memory: memoryText, allowApprovalDelegation: allowApprovalDelegation)
                        } label: {
                            Text(L10n.tr("保存总管设置")).font(.orbisLabel(.semibold)).foregroundStyle(palette.accent)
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
        .confirmationDialog(snap?.name ?? L10n.tr("电脑总管"), isPresented: $confirmResetOpen, titleVisibility: .visible) {
            Button(L10n.tr("开启新对话")) {
                store.resetHostBotSession()
            }
            Button(L10n.tr("取消"), role: .cancel) {}
        } message: {
            Text(L10n.tr("要开启新的总管对话吗？当前对话仍保留在会话目录中。"))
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
        allowApprovalDelegation = snap.allowApprovalDelegation; soulText = snap.soul
        memoryText = snap.memory
    }
}
