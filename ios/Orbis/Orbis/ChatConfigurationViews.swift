import SwiftUI

struct PermissionsView: View {
    @EnvironmentObject private var store: OrbisStore
    @OrbisDismiss private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var visualStyle
    private var actions: ChatSessionActions { ChatSessionActions(store: store, target: target, preservingRuntime: runtime) }
    let target: ChatActionContext
    let runtime: RuntimeSummary
    @State private var proposedSetting: String?
    @State private var proposedValue: String?
    var body: some View {
        let p = OrbisPalette(scheme)
        VStack(spacing: 16) {
            OrbisPageHeader(title: L10n.tr("当前会话权限"), closes: true, back: { dismiss() }) {
                if let permissions = actions.runtime?.permissionManagement {
                    OrbisInfoButton(title: L10n.tr("当前会话权限"), message: L10n.hostText(permissions.details), identifier: "permission-info")
                }
            }
            if let permissions = actions.runtime?.permissionManagement {
                Text(L10n.hostSummary(permissions.summary)).font(.orbisLabel()).foregroundStyle(p.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
                OrbisPermissionChoices(settings: permissions.settings, values: proposedValues(permissions),
                    currentValues: Dictionary(uniqueKeysWithValues: permissions.settings.compactMap { item in item.currentValue.map { (item.id, $0) } }),
                    enabled: actions.isCurrent && target.owner.canSend && target.owner.pendingActionIds.isEmpty,
                    onCategory: { proposedSetting = nil; proposedValue = nil }) { id, value in
                        proposedSetting = id; proposedValue = value
                    }
            } else {
                Text(L10n.tr("电脑端管理")).font(.orbisLabel()); Spacer()
            }
            OrbisActionButton(title: L10n.tr("应用到当前会话")) {
                guard let setting = proposedSetting, let value = proposedValue else { return }
                if actions.updatePermission(settingId: setting, value: value) { dismiss() }
            }.disabled(!canApply)
                .padding(.horizontal, 16).padding(.bottom, 16).accessibilityIdentifier("permissions-apply")
        }.background(p.base.ignoresSafeArea())
            .onChange(of: store.selectedRuntimeId) { _, _ in dismiss() }
    }
    private var canApply: Bool {
        guard let id = proposedSetting, let value = proposedValue,
              let setting = actions.runtime?.permissionManagement?.settings.first(where: { $0.id == id }) else { return false }
        return actions.isCurrent && value != setting.currentValue && target.owner.canUpdatePermission(settingId: id, value: value)
    }
    private func proposedValues(_ permissions: PermissionManagement) -> [String: String] {
        var values = Dictionary(uniqueKeysWithValues: permissions.settings.compactMap { item in item.currentValue.map { (item.id, $0) } })
        if let proposedSetting, let proposedValue { values[proposedSetting] = proposedValue }
        return values
    }

}

/// SC84: the same configuration choices as Android, using the shared iOS sheet
/// and selection rows. Submenus keep the composer draft and the current turn intact.
struct SessionModelConfigurationView: View {
    @EnvironmentObject private var store: OrbisStore
    @EnvironmentObject private var agent: AgentState
    @EnvironmentObject private var overlay: OrbisOverlay
    @Environment(\.colorScheme) private var scheme
    @OrbisDismiss private var dismiss
    @State private var setting: String?
    @State private var diagnosticsOpen = false
    private var actions: ChatSessionActions { ChatSessionActions(store: store, target: target, preservingRuntime: runtime) }
    let target: ChatActionContext
    let fallbackRuntime: RuntimeSummary
    private var runtime: RuntimeSummary {
        guard let current = target.owner.selectedRuntime, current.runtimeId == fallbackRuntime.runtimeId,
              current.sessionId == fallbackRuntime.sessionId else { return fallbackRuntime }
        return current
    }
    private var commands: [SlashCommand] { target.owner.commands[runtime.runtimeId] ?? [] }
    private var command: SlashCommand? { commands.first { $0.name == setting } }
    private func select(_ name: String, _ value: String) {
        if actions.executeSlash(name, args: value) { dismiss() }
    }
    var body: some View {
        let presentation = target.owner.sessionModelPresentation(runtime)
        let isGeminiWeb = runtime.agentKind == "geminiWeb"
        let isDsh = runtime.agentKind == "dsh" || runtime.agentKind == "dshDesktop"
        let dshPresetSetting = isDsh ? runtime.permissionManagement?.settings.first(where: { $0.id == "agent-preset" }) : nil
        let dshModeCommand = isDsh && commands.contains(where: { $0.name == "mode" && $0.argument?.kind == "select" })
        let hasSessionConfigExtras = runtime.agentKind == "opencode" || isGeminiWeb || dshPresetSetting != nil || dshModeCommand
        let geminiTaskLocksThinking = isGeminiWeb && runtime.thinkingLevel == nil && OperationKinds.depthCommand(commands) == nil
        VStack(spacing: 0) {
            OrbisPageHeader(title: hasSessionConfigExtras ? L10n.tr("会话配置") : L10n.tr("模型与深度"), closes: true, back: { dismiss() }) {
                OrbisIconButton(symbol: "info.circle", label: L10n.tr("会话信息")) { diagnosticsOpen = true }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if presentation.showsCurrent {
                        Text(L10n.tr("本轮使用")).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                        Text(presentation.model ?? L10n.tr("模型未确认"))
                            .font(.orbisBody(.semibold)).accessibilityIdentifier("session-current-model")
                        if presentation.current?.thinkingKnown == true {
                            Text(presentation.current?.thinkingLevel ?? L10n.tr("默认深度")).font(.orbisLabel())
                        }
                    }
                    if let title = presentation.selectionTitle {
                        Text(title).font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).secondary)
                        Text(runtime.model.map { $0.name ?? $0.id } ?? L10n.tr("未确认"))
                            .font(.orbisBody(.semibold)).accessibilityIdentifier("session-selected-model")
                        if runtime.agentKind == "geminiWeb" && runtime.thinkingLevel == nil && OperationKinds.depthCommand(commands) == nil {
                            Text(L10n.tr("任务模式不支持")).font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).secondary)
                        } else {
                            Text(runtime.thinkingLevel ?? L10n.tr("默认深度")).font(.orbisLabel())
                        }
                    }
                    if let failure = target.owner.sessionConfigFailure(runtime.runtimeId) {
                        Text(failure.message).font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).error)
                        OrbisActionButton(title: L10n.tr("重试")) { select(failure.setting, failure.value) }.disabled(!store.canSend)
                    }
                    ForEach(OperationKinds.configSettings, id: \.self) { name in
                        if let progress = target.owner.configStatus(runtime.runtimeId, setting: name) {
                            Text(L10n.tr("{0}，{1}", progress.label, L10n.matches(progress.mark, source: "切换中") ? L10n.tr("保存中") : progress.mark))
                                .font(.orbisLabel()).foregroundStyle(OrbisPalette(scheme).secondary)
                        }
                    }
                    if presentation.indicator == L10n.tr("未确认") {
                        OrbisActionButton(title: L10n.tr("核对配置")) { actions.refreshAgent() }.disabled(!store.canSend)
                    }
                    if let command {
                        let menuError = target.owner.menuErrors["\(runtime.runtimeId)\u{0}\(command.name)"]
                        OrbisActionButton(title: L10n.tr("返回")) { setting = nil }
                        if let menuError {
                            HStack(alignment: .center, spacing: 8) {
                                Label(menuError, systemImage: "exclamationmark.circle")
                                    .font(.orbisCaption()).foregroundStyle(OrbisPalette(scheme).error)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                OrbisTextButton(title: L10n.tr("重试")) { actions.loadMenuOptions(command.name) }
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("session-config-menu-error")
                        } else if command.argument?.options?.isEmpty != false {
                            Text(L10n.tr((command.argument?.optionCatalog?.count ?? 0) > 0 ? "加载中…" : "暂无可用选项")).font(.orbisLabel())
                        }
                        let confirmedCurrent: String? = {
                            switch command.name {
                            case "agent": return nil
                            case "mode": return runtime.permissionManagement?.settings.first(where: { $0.id == "geminiWeb.mode" || $0.id == "agent-preset" })?.currentValue
                            case "mcp": return runtime.permissionManagement?.settings.first(where: { $0.id == "geminiWeb.mcp" })?.currentValue
                            default: return OperationKinds.confirmedValue(runtime, setting: command.name)
                            }
                        }()
                        ForEach(command.argument?.options ?? []) { option in
                            OrbisChoiceRow(title: L10n.hostText(option.label),
                                subtitle: option.description.map { L10n.hostText($0) } ?? "",
                                selected: confirmedCurrent != nil && confirmedCurrent == option.value) {
                                select(command.name, option.value)
                            }.disabled(!store.canSend).accessibilityIdentifier("session-config-option-" + option.value)
                        }
                    } else {
                        configButton("模型", name: "model")
                        configButton(geminiTaskLocksThinking ? "思考深度（任务模式不支持）" : "思考深度", name: OperationKinds.depthCommand(commands))
                        if isGeminiWeb, commands.contains(where: { $0.name == "mode" && $0.argument?.kind == "select" }) {
                            configButton("执行模式", name: "mode")
                        }
                        if isDsh, (dshModeCommand || dshPresetSetting != nil) {
                            let modeLabel: String? = dshPresetSetting.flatMap { s in
                                (s.options.first(where: { $0.value == s.currentValue })?.label).map { L10n.hostText($0) } ?? s.currentValue
                            }
                            let modeLocked = dshPresetSetting?.disabledReason == "当前会话已开始对话，会话模式已固定；如需使用其他模式请新建会话。"
                            let modeButtonTitle: String = {
                                if !dshModeCommand, let modeLabel, modeLocked {
                                    return L10n.tr("会话模式（{0} · 已固定）", modeLabel)
                                } else if let modeLabel {
                                    return L10n.tr("会话模式（{0}）", modeLabel)
                                } else {
                                    return L10n.tr("会话模式")
                                }
                            }()
                            OrbisActionButton(title: modeButtonTitle) { setting = "mode" }
                                .disabled(!store.canSend || !dshModeCommand)
                                .accessibilityIdentifier("session-config-mode")
                        }
                        if isGeminiWeb, commands.contains(where: { $0.name == "mcp" && $0.argument?.kind == "select" }) {
                            configButton("MCP 附带", name: "mcp")
                        }
                        if runtime.agentKind == "opencode", commands.contains(where: { $0.name == "agent" && $0.argument?.kind == "select" }) {
                            configButton("切换 OpenCode Agent", name: "agent")
                        }
                        if let sessionId = runtime.sessionId, !sessionId.isEmpty,
                           let kind = runtime.agentKind,
                           !["hermes", "pi", "claude"].contains(kind),
                           (kind != "agy" && !sessionId.hasPrefix("agy:") || target.owner.agyNegotiated),
                           (kind != "agyDesktop" && !sessionId.hasPrefix("agy-desktop:") || (target.owner.agyDesktopNegotiated && target.owner.agyDesktopArchiveNegotiated)),
                           (!sessionId.hasPrefix("codex-history:") || target.owner.unifiedCodexHistory),
                           supportsKimiCode(kind: kind, id: sessionId, web: target.owner.kimiCodeSupported, desktop: target.owner.kimiCodeDesktopSupported),
                           (kind != "openclaw" || target.owner.openClawNegotiated) {
                            OrbisActionButton(title: L10n.tr("归档会话")) {
                                let summary = target.owner.sessions.first(where: { $0.sessionId == sessionId })
                                    ?? SessionSummary(sessionId: sessionId, name: runtime.sessionName ?? runtime.name, cwd: runtime.cwd, firstMessage: nil, createdAt: 0, modifiedAt: 0, messageCount: 0, agentKind: kind, archived: false)
                                if target.owner.archive(summary, archived: true) {
                                    OrbisHaptics.commit()
                                    dismiss()
                                }
                            }
                            .disabled(!store.canSend || runtime.status != "idle" || target.owner.isArchiving(sessionId))
                            .accessibilityIdentifier("session-config-archive")
                        }
                        if target.owner.canCloseRuntime(runtime.runtimeId) {
                            OrbisActionButton(
                                title: runtime.viewOnlyClose ? L10n.tr("退出视图") : L10n.tr("关闭会话"),
                                tint: runtime.viewOnlyClose ? nil : OrbisPalette(scheme).error
                            ) {
                                let id = runtime.runtimeId
                                let owner = target.owner
                                let plan = owner.closePlan([id])
                                dismiss()
                                let performClose: (Bool) -> Void = { confirmed in
                                    if owner.closeRuntimes([id], plan: plan, confirmed: confirmed, cardOnly: false).contains(id) {
                                        OrbisHaptics.commit()
                                    }
                                }
                                if plan.requiresConfirmation {
                                    overlay.confirmRuntimeClose(plan) { performClose(true) }
                                } else {
                                    performClose(false)
                                }
                            }
                            .disabled(!store.canSend)
                            .accessibilityIdentifier("session-config-close")
                        }
                    }
                }.padding(20).frame(maxWidth: .infinity, alignment: .leading)
            }.accessibilityIdentifier("session-model-configuration")
        }
        .onChange(of: setting) { old, next in
            if let old { actions.cancelMenuOptions(old) }
            if let next { actions.loadMenuOptions(next) }
        }
        .onDisappear { if let setting { actions.cancelMenuOptions(setting) } }
        .orbisBottomSheet(isPresented: $diagnosticsOpen) { RuntimeInfoView(target: target, fallbackRuntime: runtime).orbisSheet([.large]) }
    }
    private func configButton(_ title: String, name: String?) -> some View {
        OrbisActionButton(title: L10n.tr(title)) { setting = name }
            .disabled(!store.canSend || !commands.contains { $0.name == name && $0.argument?.kind == "select" })
            .accessibilityIdentifier("session-config-" + (name ?? "depth"))
    }
}

private struct RuntimeInfoView: View {
    @EnvironmentObject private var store: OrbisStore
    @EnvironmentObject private var agent: AgentState
    @Environment(\.orbisVisualActive) private var visualActive
    @OrbisDismiss private var dismiss
    private var actions: ChatSessionActions { ChatSessionActions(store: store, target: target, preservingRuntime: runtime) }
    let target: ChatActionContext
    let fallbackRuntime: RuntimeSummary
    private var runtime: RuntimeSummary {
        guard let current = target.owner.selectedRuntime, current.runtimeId == fallbackRuntime.runtimeId,
              current.sessionId == fallbackRuntime.sessionId else { return fallbackRuntime }
        return current
    }
    private var snapshot: AgentSnapshot? { agent.snapshots[runtime.runtimeId] }
    private func ready(_ name: String) -> Bool { snapshot?.missing[name] == nil && (snapshot?.domains[name]?.availability ?? "ready") == "ready" }
    var body: some View {
        VStack(spacing: 0) {
            OrbisPageHeader(title: L10n.tr("会话信息"), closes: true, back: { dismiss() }) {
                OrbisIconButton(symbol: "arrow.clockwise", label: L10n.tr("核对会话状态")) { actions.refreshAgent() }.disabled(!store.canSend)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    StatusSection(title: L10n.tr("模型与上下文")) {
                        StatusFact(label: L10n.tr(runtime.status == "idle" ? "模型" : "后续模型"), value: target.owner.configStatus(runtime.runtimeId, setting: "model").map { $0.label + L10n.tr("（") + $0.mark + L10n.tr("）") }
                                   ?? (ready("model") ? runtime.model?.name ?? runtime.model?.id ?? L10n.tr("未报告") : L10n.tr("状态待核对")))
                        StatusFact(label: L10n.tr("供应商"), value: ready("model") ? runtime.model?.provider ?? L10n.tr("未报告") : L10n.tr("状态待核对"))
                        StatusFact(label: L10n.tr(runtime.status == "idle" ? "思考级别" : "后续思考深度"), value: target.owner.configStatus(runtime.runtimeId, setting: "thinking").map { $0.label + L10n.tr("（") + $0.mark + L10n.tr("）") }
                                   ?? (ready("model") ? runtime.thinkingLevel ?? L10n.tr("来源未报告") : L10n.tr("状态待核对")))
                        StatusFact(label: L10n.tr("上下文"), value: ready("context") ? contextText : L10n.tr("状态待核对"))
                    }
                    StatusSection(title: L10n.tr("执行状态")) {
                        StatusFact(label: L10n.tr("当前状态"), value: ready("execution") ? runtime.presentationTitle : L10n.tr("状态待核对"))
                        if ready("execution"), let execution = snapshot?.domains["execution"]?.value {
                            StatusFact(label: L10n.tr("重试"), value: activity(execution["retry"]))
                            StatusFact(label: L10n.tr("上下文压缩"), value: activity(execution["compaction"]))
                            if let start = execution["turn"]["startedAt"].number {
                                TimelineView(OrbisPausablePeriodicSchedule(interval: 1, paused: !visualActive)) { context in
                                    let duration = execution["turn"]["durationMs"].number ?? max(0, context.date.timeIntervalSince1970 * 1000 - start)
                                    StatusFact(label: execution["turn"]["durationMs"] == .null ? L10n.tr("本轮已运行") : L10n.tr("本轮耗时"), value: String(format: L10n.tr("%.1f 秒"), duration / 1000))
                                }
                            }
                        }
                    }
                    ForEach((target.owner.commands[runtime.runtimeId] ?? []).filter { ["model", "thinking"].contains($0.name) && $0.argument?.options?.isEmpty == false }) { command in
                        StatusSection(title: command.source == "builtin" ? L10n.hostText(command.description ?? command.name) : command.description ?? command.name) {
                            ForEach(command.argument?.options ?? []) { option in
                                OrbisActionButton(title: option.label) { _ = actions.executeSlash(command.name, args: option.value) }.disabled(!store.canSend)
                            }
                        }
                    }
                    StatusSection(title: L10n.tr("状态来源")) {
                        if let snapshot {
                            if let error = snapshot.error { OrbisNotice(text: error, error: true) }
                            ForEach(AgentState.domainNames, id: \.self) { name in
                                StatusFact(label: agentDomainTitle(name), value: snapshot.missing[name] ?? snapshot.domains[name].map { $0.availability == "ready" ? ($0.completeness == "complete" || $0.projectionComplete == true ? L10n.tr("已核对") : L10n.tr("部分状态")) : L10n.tr("当前不可用") } ?? L10n.tr("尚未读取"))
                            }
                        } else { Text(L10n.tr("尚未读取会话状态")).font(.orbisLabel()) }
                    }
                }.padding(20)
            }
        }
    }
    private var contextText: String {
        guard let usage = runtime.contextUsage else { return L10n.tr("来源未报告") }
        var parts: [String] = []
        if let percent = contextUsagePercent(usage) { parts.append(String(format: "%.1f%%", percent)) }
        if let tokens = usage.tokens { parts.append("\(tokens.formatted()) tokens") }
        if let window = usage.contextWindow { parts.append(L10n.tr("窗口 {0}", window.formatted())) }
        return parts.isEmpty ? L10n.tr("来源未报告") : parts.joined(separator: L10n.tr("，"))
    }
    private func activity(_ value: HostJSON) -> String {
        guard value != .null, value.string != "unavailable" else { return L10n.tr("来源尚未提供") }
        let phase = ["idle": L10n.tr("空闲"), "running": L10n.tr("进行中"), "failed": L10n.tr("失败")][value["phase"].string ?? ""] ?? L10n.tr("待核对")
        return [phase, value["attempt"].number.map { L10n.tr("第 {0} 次", Int($0)) }, value["detail"].string].compactMap { $0 }.joined(separator: L10n.tr("，"))
    }
}

private func agentDomainTitle(_ name: String) -> String {
    ["identity": L10n.tr("会话身份"), "availability": L10n.tr("可用性"), "execution": L10n.tr("执行"), "delivery": L10n.tr("消息队列"), "interactions": L10n.tr("交互"), "permissions": L10n.tr("权限"), "model": L10n.tr("模型"), "context": L10n.tr("上下文"), "capabilities": L10n.tr("可用命令"), "resources": L10n.tr("资源"), "providerBinding": L10n.tr("供应商归属"), "workspaceRef": L10n.tr("工作区"), "artifacts": L10n.tr("附件"), "records": L10n.tr("诊断记录")][name] ?? name
}
