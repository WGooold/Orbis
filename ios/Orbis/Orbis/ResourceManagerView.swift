import SwiftUI

private struct PendingResourceConfirmUi: Identifiable {
    let id = UUID()
    let title: String
    let detail: String
    let action: [String: Any]
    let destructive: Bool
}

private struct SparklineShape: Shape {
    let values: [Int64]
    func path(in rect: CGRect) -> Path {
        var path = Path()
        guard values.count >= 2 else { return path }
        let minV = values.min() ?? 0
        let maxV = values.max() ?? 0
        let span = Double(max(1, maxV - minV))
        for (idx, val) in values.enumerated() {
            let x = 2 + (CGFloat(idx) / CGFloat(values.count - 1)) * max(1, rect.width - 4)
            let norm = maxV == minV ? 0.5 : Double(val - minV) / span
            let y = rect.height - 3 - CGFloat(norm) * max(1, rect.height - 6)
            if idx == 0 { path.move(to: CGPoint(x: x, y: y)) }
            else { path.addLine(to: CGPoint(x: x, y: y)) }
        }
        return path
    }
}

struct ResourceManagerView: View {
    @EnvironmentObject private var store: OrbisStore
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    let onBack: () -> Void
    var onOpenSession: ((String) -> Void)? = nil

    @State private var activeTab = "resources"
    @State private var sortKey = "memory"
    @State private var expandedIds: [String: Bool] = [:]
    @State private var hostExpanded = false
    @State private var selectedIds: Set<String> = []
    @State private var pendingConfirm: PendingResourceConfirmUi?

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        let connected = store.connection == .secured
        VStack(spacing: 0) {
            OrbisHeader {
                OrbisIconButton(symbol: "arrow.left", label: L10n.tr("返回"), action: onBack)
            } title: {
                Text(L10n.tr("资源管理")).font(.orbisTitle())
            } trailing: {
                if connected && store.supportsHostResources {
                    OrbisIconButton(symbol: "arrow.clockwise", label: L10n.tr("刷新")) {
                        store.refreshHostResources()
                    }
                }
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    if !connected {
                        StatusSection(title: L10n.tr("状态")) {
                            Text(L10n.tr("电脑尚未连接，连接后可查看实时进程、内存与 CPU 占用。"))
                                .font(.orbisBody())
                                .foregroundStyle(palette.secondary)
                                .padding(.vertical, 12)
                        }
                    } else if !store.supportsHostResources && store.resourceSnapshot == nil {
                        StatusSection(title: L10n.tr("状态")) {
                            Text(L10n.tr("请将电脑上的 Orbis 更新到支持资源管理的版本。"))
                                .font(.orbisBody())
                                .foregroundStyle(palette.secondary)
                                .padding(.vertical, 12)
                        }
                    } else if let snap = store.resourceSnapshot {
                        if let err = store.resourceError, !err.isEmpty {
                            StatusSection(title: L10n.tr("提示")) {
                                HStack(spacing: 12) {
                                    Text(err).font(.orbisLabel()).foregroundStyle(palette.error).frame(maxWidth: .infinity, alignment: .leading)
                                    Button(L10n.tr("关闭")) { store.clearResourceError() }
                                        .font(.orbisLabel(.semibold))
                                        .frame(minHeight: 48)
                                }.padding(.vertical, 4)
                            }
                        }

                        HStack(spacing: 10) {
                            modePill(title: L10n.tr("资源"), selected: activeTab == "resources", palette: palette) {
                                activeTab = "resources"
                            }
                            modePill(
                                title: snap.processes.isEmpty ? L10n.tr("进程") : "\(L10n.tr("进程")) \(snap.processes.count)",
                                selected: activeTab == "processes",
                                palette: palette
                            ) {
                                activeTab = "processes"
                            }
                            Spacer()
                            if snap.orphanCount > 0 {
                                Button {
                                    pendingConfirm = PendingResourceConfirmUi(
                                        title: L10n.tr("清理 {0} 个孤儿进程？", "\(snap.orphanCount)"),
                                        detail: L10n.tr("这些进程不再关联活跃会话，结束后不会删除历史会话。"),
                                        action: ["kind": "cleanup_orphans"],
                                        destructive: true
                                    )
                                } label: {
                                    Text("\(L10n.tr("清理孤儿")) (\(snap.orphanCount))")
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(palette.warning)
                                        .lineLimit(1)
                                        .fixedSize()
                                        .frame(minHeight: 48)
                                }
                                .buttonStyle(.plain)
                                .disabled(store.resourceActionBusy)
                            }
                        }

                        summarySection(snap: snap, palette: palette)

                        if activeTab == "resources" {
                            resourcesContent(snap: snap, palette: palette)
                        } else {
                            processesContent(snap: snap, palette: palette)
                        }
                    } else if store.resourceError?.isEmpty != false {
                        OrbisResourceLoadingSkeleton()
                            .accessibilityIdentifier("resource-manager-loading")
                    } else {
                        StatusSection(title: L10n.tr("概览")) {
                            Text(store.resourcesLoading ? L10n.tr("正在读取电脑资源占用…") : L10n.tr("暂无资源采样数据"))
                                .font(.orbisBody())
                                .foregroundStyle(palette.secondary)
                                .padding(.vertical, 12)
                        }
                    }
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 16)
            }
        }
        .background(palette.base.ignoresSafeArea())
        .accessibilityIdentifier("resource-manager-view")
        .task(id: connected && store.supportsHostResources) {
            guard connected && store.supportsHostResources else { return }
            while !Task.isCancelled {
                store.refreshHostResources()
                try? await Task.sleep(for: .seconds(2))
            }
        }
        .alert(item: $pendingConfirm) { item in
            Alert(
                title: Text(item.title),
                message: Text(item.detail),
                primaryButton: item.destructive
                    ? .destructive(Text(L10n.tr("确认结束"))) {
                        selectedIds.removeAll()
                        store.performHostResourceAction(item.action)
                    }
                    : .default(Text(L10n.tr("确认重启"))) {
                        store.performHostResourceAction(item.action)
                    },
                secondaryButton: .cancel(Text(L10n.tr("取消")))
            )
        }
    }

    @ViewBuilder
    private func modePill(title: String, selected: Bool, palette: OrbisPalette, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.orbisLabel(selected ? .semibold : .regular))
                .foregroundStyle(selected ? palette.accent : palette.secondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .neuSurface(inset: selected, radius: OrbisRadius.control)
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func rowDivider(_ palette: OrbisPalette) -> some View {
        palette.outline.opacity(0.6)
            .frame(height: 1)
            .padding(.vertical, 4)
    }

    @ViewBuilder
    private func agentGroupIcon(_ group: AgentResourceGroupUi, palette: OrbisPalette) -> some View {
        if group.isTerminalGroup {
            Image(systemName: "terminal")
                .font(.system(size: 16))
                .foregroundStyle(palette.warning)
                .frame(width: 20, height: 20)
        } else if group.id == "agent:orbisBot" || group.agentKind == "orbisBot" {
            OrbisBotGlyph(filled: false, size: 18)
                .foregroundStyle(palette.accent)
                .frame(width: 20, height: 20)
        } else if AgentIdentity(kind: group.agentKind) != nil {
            AgentEmblem(kind: group.agentKind, size: 20, recessed: false)
        } else {
            Image(systemName: "cpu")
                .font(.system(size: 16))
                .foregroundStyle(palette.accent)
                .frame(width: 20, height: 20)
        }
    }

    @ViewBuilder
    private func summarySection(snap: HostResourceSnapshotUi, palette: OrbisPalette) -> some View {
        let sum = snap.summary
        let split = sum.ownerSplit
        let metric = sum.metricKind == "footprint" ? "Footprint" : sum.metricKind == "workingSet" ? "Working Set" : "RSS"
        StatusSection(title: "\(L10n.tr("内存与 CPU")) (\(metric))") {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .lastTextBaseline) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(formatResourceBytes(sum.trackedBytes)).font(.orbisDisplay()).foregroundStyle(palette.text)
                        Text("\(L10n.tr("物理内存")) \(formatResourceBytes(sum.totalBytes))  \(L10n.tr("可用")) \(formatResourceBytes(sum.availableBytes))")
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                    }
                    Spacer()
                    VStack(alignment: .trailing, spacing: 4) {
                        Text("CPU \(formatResourceCpu(sum.totalCpuPercent))").font(.orbisBody(.semibold)).foregroundStyle(palette.text)
                        Text("\(sum.cpuCores) \(L10n.tr("核"))").font(.orbisCaption()).foregroundStyle(palette.secondary)
                    }
                }

                GeometryReader { geo in
                    let total = Double(max(1, split.hostBytes + split.agentBytes + split.terminalBytes))
                    HStack(spacing: 2) {
                        if split.hostBytes > 0 {
                            RoundedRectangle(cornerRadius: 4)
                                .fill(palette.accent)
                                .frame(width: max(6, geo.size.width * CGFloat(Double(split.hostBytes) / total)))
                        }
                        if split.agentBytes > 0 {
                            RoundedRectangle(cornerRadius: 4)
                                .fill(palette.success)
                                .frame(width: max(6, geo.size.width * CGFloat(Double(split.agentBytes) / total)))
                        }
                        if split.terminalBytes > 0 {
                            RoundedRectangle(cornerRadius: 4)
                                .fill(palette.warning)
                                .frame(width: max(6, geo.size.width * CGFloat(Double(split.terminalBytes) / total)))
                        }
                    }
                }
                .frame(height: 10)

                VStack(spacing: 6) {
                    legendRow(color: palette.accent, label: L10n.tr("电脑服务核心"), value: formatResourceBytes(split.hostBytes), palette: palette)
                    legendRow(color: palette.success, label: L10n.tr("Agent 会话与后台"), value: formatResourceBytes(split.agentBytes), palette: palette)
                    legendRow(color: palette.warning, label: L10n.tr("终端与孤儿进程"), value: formatResourceBytes(split.terminalBytes), palette: palette)
                }
            }
            .padding(.vertical, 10)
        }
    }

    @ViewBuilder
    private func legendRow(color: Color, label: String, value: String, palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(label).font(.orbisCaption()).foregroundStyle(palette.secondary)
            Spacer()
            Text(value).font(.orbisCaption(.semibold)).foregroundStyle(palette.text)
        }
    }

    @ViewBuilder
    private func resourcesContent(snap: HostResourceSnapshotUi, palette: OrbisPalette) -> some View {
        let groups = snap.resolvedAgentGroups
        HStack(spacing: 8) {
            ForEach([("memory", L10n.tr("内存")), ("cpu", "CPU"), ("name", L10n.tr("名称"))], id: \.0) { key, title in
                modePill(title: title, selected: sortKey == key, palette: palette) {
                    sortKey = key
                }
            }
            Spacer()
            if !groups.isEmpty {
                Button {
                    pendingConfirm = PendingResourceConfirmUi(
                        title: L10n.tr("结束全部受管会话？"),
                        detail: L10n.tr("将关闭由 Orbis 启动或接管的会话与孤儿进程，不影响独立桌面应用。"),
                        action: ["kind": "terminate_all_managed"],
                        destructive: true
                    )
                } label: {
                    Text(L10n.tr("全部结束"))
                        .font(.orbisLabel(.semibold))
                        .foregroundStyle(palette.error)
                        .lineLimit(1)
                        .fixedSize()
                        .frame(minHeight: 48)
                }
                .buttonStyle(.plain)
                .disabled(store.resourceActionBusy)
            }
        }

        let sorted = groups.sorted { a, b in
            if a.isTerminalGroup != b.isTerminalGroup { return !a.isTerminalGroup }
            switch sortKey {
            case "cpu": return a.cpuPercent > b.cpuPercent
            case "name": return a.label.localizedCaseInsensitiveCompare(b.label) == .orderedAscending
            default: return a.memoryBytes > b.memoryBytes
            }
        }

        StatusSection(title: L10n.tr("Agent 与进程")) {
            if sorted.isEmpty {
                Text(L10n.tr("当前无活跃 Agent 会话或受管终端进程"))
                    .font(.orbisBody())
                    .foregroundStyle(palette.secondary)
                    .padding(.vertical, 12)
            }
            ForEach(Array(sorted.enumerated()), id: \.element.id) { index, group in
                if index > 0 { rowDivider(palette) }
                let hasChildren = !group.sessions.isEmpty || !group.processes.isEmpty
                let expanded = expandedIds[group.id] ?? true
                let svc = group.primaryService
                let hasMetrics = group.hasLocalMetrics
                let hasSparkline = hasMetrics && group.history.count >= 2
                let hasServiceActions = svc != nil && (svc!.canRestart || svc!.canTerminate)
                let showSecondaryRow = hasSparkline || hasServiceActions
                VStack(alignment: .leading, spacing: 2) {
                    // Primary row: brand icon + name/subtitle + right-aligned metrics/badge (+ chevron)
                    Button {
                        if hasChildren { expandedIds[group.id] = !expanded }
                    } label: {
                        HStack(spacing: 10) {
                            agentGroupIcon(group, palette: palette)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(group.isTerminalGroup ? L10n.tr("终端与孤儿进程") : group.label)
                                    .font(.orbisBody(.semibold))
                                    .foregroundStyle(palette.text)
                                    .lineLimit(1)
                                let subtitle = agentGroupSubtitle(group)
                                if !subtitle.isEmpty {
                                    Text(subtitle)
                                        .font(.orbisCaption())
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            VStack(alignment: .trailing, spacing: 2) {
                                if hasMetrics {
                                    Text(formatResourceBytes(group.memoryBytes))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(palette.text)
                                        .lineLimit(1)
                                        .fixedSize()
                                    Text(formatResourceCpu(group.cpuPercent))
                                        .font(.orbisCaption())
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                        .fixedSize()
                                } else {
                                    Text(group.fallbackBadgeText)
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(palette.secondary)
                                        .lineLimit(1)
                                        .fixedSize()
                                }
                            }
                            if hasChildren {
                                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                            }
                        }
                        .frame(minHeight: 52)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    // Secondary row: sparkline trend + service action buttons (never crowds group title)
                    if showSecondaryRow {
                        HStack(spacing: 8) {
                            if hasSparkline {
                                SparklineShape(values: group.history)
                                    .stroke(group.isTerminalGroup ? palette.warning : palette.accent, style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                                    .frame(width: 88, height: 20)
                            }
                            Spacer()
                            if let svc, svc.canRestart {
                                Button {
                                    pendingConfirm = PendingResourceConfirmUi(
                                        title: L10n.tr("重启 {0}？", svc.label),
                                        detail: L10n.tr("重启期间相关会话连接会短暂重连。"),
                                        action: ["kind": "restart_service", "serviceId": svc.id],
                                        destructive: false
                                    )
                                } label: {
                                    Text(L10n.tr("重启"))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(palette.accent)
                                        .lineLimit(1)
                                        .fixedSize()
                                        .padding(.horizontal, 8)
                                        .frame(minHeight: 48)
                                }
                                .buttonStyle(.plain)
                                .disabled(store.resourceActionBusy)
                            }
                            if let svc, svc.canTerminate {
                                Button {
                                    pendingConfirm = PendingResourceConfirmUi(
                                        title: L10n.tr("结束 {0}？", svc.label),
                                        detail: L10n.tr("停止后将在下次打开会话时按需启动。"),
                                        action: ["kind": "terminate_service", "serviceId": svc.id],
                                        destructive: true
                                    )
                                } label: {
                                    Text(L10n.tr("结束"))
                                        .font(.orbisLabel(.semibold))
                                        .foregroundStyle(palette.error)
                                        .lineLimit(1)
                                        .fixedSize()
                                        .padding(.horizontal, 8)
                                        .frame(minHeight: 48)
                                }
                                .buttonStyle(.plain)
                                .disabled(store.resourceActionBusy)
                            }
                        }
                        .padding(.leading, 30)
                        .padding(.bottom, hasServiceActions ? 0 : 4)
                    }

                    if hasChildren && expanded {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(group.sessions) { sess in
                                let wsName = shortWorkspaceName(sess.cwd)
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(sess.status == "running" ? palette.success : palette.faint)
                                        .frame(width: 8, height: 8)
                                    Button {
                                        if let rid = sess.runtimeId { onOpenSession?(rid) }
                                    } label: {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(sess.title).font(.orbisLabel(.semibold)).foregroundStyle(palette.text).lineLimit(1)
                                            let statusText = sess.status == "running" ? L10n.tr("运行中") : sess.status == "starting" ? L10n.tr("启动中") : L10n.tr("空闲")
                                            let meta = [statusText, wsName.isEmpty ? nil : wsName, sess.pid.map { "PID \($0)" }]
                                                .compactMap { $0 }
                                                .joined(separator: " · ")
                                            Text(meta)
                                                .font(.orbisCaption())
                                                .foregroundStyle(palette.secondary)
                                                .lineLimit(1)
                                        }
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(sess.runtimeId == nil || onOpenSession == nil)

                                    if sess.pid != nil {
                                        VStack(alignment: .trailing, spacing: 2) {
                                            Text(formatResourceBytes(sess.memoryBytes))
                                                .font(.orbisCaption(.semibold)).foregroundStyle(palette.text)
                                                .lineLimit(1).fixedSize()
                                            Text(formatResourceCpu(sess.cpuPercent))
                                                .font(.orbisCaption()).foregroundStyle(palette.secondary)
                                                .lineLimit(1).fixedSize()
                                        }
                                    }
                                    if sess.canTerminate {
                                        Button {
                                            var act: [String: Any] = ["kind": "terminate_session", "sessionItemId": sess.id]
                                            if let rid = sess.runtimeId { act["runtimeId"] = rid }
                                            if let pid = sess.pid { act["pid"] = pid }
                                            pendingConfirm = PendingResourceConfirmUi(
                                                title: L10n.tr("结束会话 {0}？", sess.title),
                                                detail: L10n.tr("会话进程将被结束，历史消息仍会保留。"),
                                                action: act,
                                                destructive: true
                                            )
                                        } label: {
                                            Text(L10n.tr("结束"))
                                                .font(.orbisCaption(.semibold))
                                                .foregroundStyle(palette.error)
                                                .lineLimit(1)
                                                .fixedSize()
                                                .padding(.horizontal, 8)
                                                .frame(minHeight: 48)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(store.resourceActionBusy)
                                    }
                                }
                                .padding(.leading, 30)
                            }

                            ForEach(group.processes) { proc in
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(proc.isOrphan ? palette.warning : palette.success)
                                        .frame(width: 8, height: 8)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: "\(proc.label) (PID \(proc.pid))").font(.orbisLabel()).foregroundStyle(palette.text).lineLimit(1)
                                        Text((proc.isOrphan ? "\(L10n.tr("孤儿进程"))  " : "") + (proc.cwd ?? proc.command))
                                            .font(.orbisCaption())
                                            .foregroundStyle(proc.isOrphan ? palette.warning : palette.secondary)
                                            .lineLimit(1)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    VStack(alignment: .trailing, spacing: 2) {
                                        Text(formatResourceBytes(proc.memoryBytes))
                                            .font(.orbisCaption(.semibold)).foregroundStyle(palette.text)
                                            .lineLimit(1).fixedSize()
                                        Text(formatResourceCpu(proc.cpuPercent))
                                            .font(.orbisCaption()).foregroundStyle(palette.secondary)
                                            .lineLimit(1).fixedSize()
                                    }
                                    if proc.canTerminate {
                                        Button {
                                            pendingConfirm = PendingResourceConfirmUi(
                                                title: L10n.tr("结束进程 {0}？", "\(proc.label) (\(proc.pid))"),
                                                detail: L10n.tr("将验证进程身份并终止其子进程树。"),
                                                action: ["kind": "terminate_process", "targetId": proc.id, "pid": proc.pid],
                                                destructive: true
                                            )
                                        } label: {
                                            Text(L10n.tr("结束"))
                                                .font(.orbisCaption(.semibold))
                                                .foregroundStyle(palette.error)
                                                .lineLimit(1)
                                                .fixedSize()
                                                .padding(.horizontal, 8)
                                                .frame(minHeight: 48)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(store.resourceActionBusy)
                                    }
                                }
                                .padding(.leading, 30)
                            }
                        }
                        .padding(.bottom, 4)
                    }
                }
                .padding(.vertical, 4)
            }
        }

        StatusSection(title: L10n.tr("电脑端自身占用")) {
            Button {
                hostExpanded.toggle()
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "laptopcomputer")
                        .font(.system(size: 16))
                        .foregroundStyle(palette.accent)
                        .frame(width: 20, height: 20)
                    Text(L10n.tr("电脑端服务"))
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if snap.hostSelf.history.count >= 2 {
                        SparklineShape(values: snap.hostSelf.history)
                            .stroke(palette.accent, style: StrokeStyle(lineWidth: 1.6, lineCap: .round, lineJoin: .round))
                            .frame(width: 56, height: 18)
                    }
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(formatResourceBytes(snap.hostSelf.total.memoryBytes))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(1)
                            .fixedSize()
                        Text(formatResourceCpu(snap.hostSelf.total.cpuPercent))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                    Image(systemName: hostExpanded ? "chevron.down" : "chevron.right")
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                }
                .frame(minHeight: 52)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if hostExpanded {
                VStack(spacing: 6) {
                    if let uiSlice = snap.hostSelf.ui {
                        sliceRow(title: L10n.tr("桌面界面"), slice: uiSlice, palette: palette)
                    }
                    sliceRow(title: L10n.tr("服务核心"), slice: snap.hostSelf.core, palette: palette)
                    if snap.hostSelf.helpers.pidCount > 0 {
                        sliceRow(title: "\(L10n.tr("辅助子进程")) (\(snap.hostSelf.helpers.pidCount))", slice: snap.hostSelf.helpers, palette: palette)
                    }
                }
                .padding(.bottom, 8)
            }
        }
    }

    private func shortWorkspaceName(_ cwd: String) -> String {
        let normalized = cwd.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if normalized.isEmpty { return "" }
        return normalized.split(separator: "/").last.map(String.init) ?? normalized
    }

    private func agentGroupSubtitle(_ group: AgentResourceGroupUi) -> String {
        var parts: [String] = []
        if group.isTerminalGroup {
            let orphans = group.processes.filter(\.isOrphan).count
            if orphans > 0 { parts.append("\(orphans) \(L10n.tr("个孤儿进程"))") }
            let rest = group.processes.count - orphans
            if rest > 0 { parts.append("\(rest) \(L10n.tr("个终端进程"))") }
            return parts.joined(separator: " · ")
        }
        if let svc = group.primaryService {
            if svc.status == "attached" { parts.append(L10n.tr("桌面端托管")) }
            else if svc.status == "starting" { parts.append(L10n.tr("启动中")) }
            if let pid = svc.pid { parts.append("PID \(pid)") }
        }
        if !group.sessions.isEmpty {
            parts.append("\(group.sessions.count) \(L10n.tr("个会话"))")
        } else if group.primaryService != nil {
            parts.append(L10n.tr("空闲"))
        }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func sliceRow(title: String, slice: HostSelfSliceUi, palette: OrbisPalette) -> some View {
        HStack(spacing: 8) {
            Text(slice.pid != nil ? "\(title) (PID \(slice.pid!))" : title)
                .font(.orbisCaption())
                .foregroundStyle(palette.secondary)
                .lineLimit(1)
            Spacer()
            Text("\(formatResourceCpu(slice.cpuPercent))  \(formatResourceBytes(slice.memoryBytes))")
                .font(.orbisCaption(.semibold))
                .foregroundStyle(palette.text)
                .lineLimit(1)
                .fixedSize()
        }
        .padding(.leading, 30)
    }

    @ViewBuilder
    private func processesContent(snap: HostResourceSnapshotUi, palette: OrbisPalette) -> some View {
        let terminable = snap.processes.filter(\.canTerminate)
        let activeSelected = selectedIds.intersection(Set(terminable.map(\.id)))

        StatusSection(title: "\(L10n.tr("受管进程")) (\(snap.processes.count))") {
            if !terminable.isEmpty {
                HStack {
                    Button {
                        if activeSelected.count == terminable.count { selectedIds.removeAll() }
                        else { selectedIds = Set(terminable.map(\.id)) }
                    } label: {
                        Text(activeSelected.count == terminable.count ? L10n.tr("取消全选") : L10n.tr("全选"))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.accent)
                            .lineLimit(1)
                            .fixedSize()
                            .frame(minHeight: 48)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    if !activeSelected.isEmpty {
                        Button {
                            let chosen = terminable.filter { activeSelected.contains($0.id) }
                            let targets = chosen.map { ["targetId": $0.id, "pid": $0.pid] as [String: Any] }
                            pendingConfirm = PendingResourceConfirmUi(
                                title: L10n.tr("结束已选的 {0} 个进程？", "\(chosen.count)"),
                                detail: L10n.tr("所选受管进程及其子进程树将被立即终止。"),
                                action: ["kind": "terminate_processes", "targets": targets],
                                destructive: true
                            )
                        } label: {
                            Text("\(L10n.tr("结束已选")) (\(activeSelected.count))")
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.error)
                                .lineLimit(1)
                                .fixedSize()
                                .frame(minHeight: 48)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.resourceActionBusy)
                    }
                }
            }

            if snap.processes.isEmpty {
                Text(L10n.tr("当前没有由 Orbis 拉起或托管的子进程"))
                    .font(.orbisBody())
                    .foregroundStyle(palette.secondary)
                    .padding(.vertical, 12)
            }

            ForEach(Array(snap.processes.enumerated()), id: \.element.id) { index, proc in
                if index > 0 { rowDivider(palette) }
                HStack(spacing: 10) {
                    if proc.canTerminate {
                        Button {
                            if activeSelected.contains(proc.id) { selectedIds.remove(proc.id) }
                            else { selectedIds.insert(proc.id) }
                        } label: {
                            Image(systemName: activeSelected.contains(proc.id) ? "checkmark.square.fill" : "square")
                                .font(.system(size: 18))
                                .foregroundStyle(activeSelected.contains(proc.id) ? palette.accent : palette.secondary)
                                .frame(width: 36, height: 48)
                        }
                        .buttonStyle(.plain)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: "\(proc.label)  PID \(proc.pid)").font(.orbisBody(.semibold)).foregroundStyle(palette.text).lineLimit(1)
                        Text((proc.isOrphan ? "\(L10n.tr("未关联会话"))  " : "") + (proc.cwd ?? proc.command))
                            .font(.orbisCaption())
                            .foregroundStyle(proc.isOrphan ? palette.warning : palette.secondary)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    VStack(alignment: .trailing, spacing: 2) {
                        Text(formatResourceBytes(proc.memoryBytes))
                            .font(.orbisLabel(.semibold))
                            .foregroundStyle(palette.text)
                            .lineLimit(1)
                            .fixedSize()
                        Text(formatResourceCpu(proc.cpuPercent))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                            .fixedSize()
                    }
                    if proc.canTerminate {
                        Button {
                            pendingConfirm = PendingResourceConfirmUi(
                                title: L10n.tr("结束进程 {0}？", "\(proc.label) (\(proc.pid))"),
                                detail: L10n.tr("将验证进程身份并终止其子进程树。"),
                                action: ["kind": "terminate_process", "targetId": proc.id, "pid": proc.pid],
                                destructive: true
                            )
                        } label: {
                            Text(L10n.tr("结束"))
                                .font(.orbisLabel(.semibold))
                                .foregroundStyle(palette.error)
                                .lineLimit(1)
                                .fixedSize()
                                .frame(minHeight: 48)
                        }
                        .buttonStyle(.plain)
                        .disabled(store.resourceActionBusy)
                    }
                }
                .frame(minHeight: 54)
            }
        }
    }
}
