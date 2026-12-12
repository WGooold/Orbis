import SwiftUI

func collabModeDisplayName(_ mode: String) -> String {
    switch mode {
    case "graph": return L10n.tr("自由编排")
    case "dag": return L10n.tr("并行分治")
    case "review_loop": return L10n.tr("写 + 审")
    case "race": return L10n.tr("双模型比稿")
    default: return L10n.tr("协作编排")
    }
}

func collabRoleDisplayName(_ role: String) -> String {
    switch role {
    case "planner": return L10n.tr("规划")
    case "implementer": return L10n.tr("实现")
    case "reviewer": return L10n.tr("只读审查")
    case "integrator": return L10n.tr("汇聚集成")
    case "contestant": return L10n.tr("候选方案")
    default: return role
    }
}

func collabNodeStatusDisplayName(_ status: String) -> String {
    switch status {
    case "draft": return L10n.tr("草案待确认")
    case "completed": return L10n.tr("已完成")
    case "running": return L10n.tr("执行中")
    case "needs_you": return L10n.tr("待确认")
    case "failed": return L10n.tr("失败")
    case "skipped": return L10n.tr("已跳过")
    case "rejected": return L10n.tr("已驳回")
    case "cancelled": return L10n.tr("已取消")
    default: return L10n.tr("排队中")
    }
}

func collabStatusColor(_ status: String, palette: OrbisPalette) -> Color {
    switch status {
    case "draft": return palette.accent
    case "completed": return palette.success
    case "running": return palette.accent
    case "needs_you": return palette.warning
    case "failed", "rejected", "cancelled": return palette.error
    default: return palette.faint
    }
}

/// Compact embedded mini topology strip inside a Top Live Workbench Collaboration Group Card.
struct OrbisBotCollabMiniStrip: View {
    let group: BotCollabGroupUi
    let palette: OrbisPalette
    let onOpenCanvas: () -> Void

    var body: some View {
        Button(action: onOpenCanvas) {
            HStack(spacing: 10) {
                Canvas { ctx, size in
                    let grouped = Dictionary(grouping: group.nodes, by: { $0.layer })
                    let layers = grouped.keys.sorted()
                    guard !layers.isEmpty else { return }
                    let padX: CGFloat = 14
                    let stepX = layers.count > 1 ? (size.width - padX * 2) / CGFloat(layers.count - 1) : 0
                    var positions: [String: CGPoint] = [:]

                    for (li, layer) in layers.enumerated() {
                        let nodes = grouped[layer] ?? []
                        let x = layers.count == 1 ? size.width / 2 : padX + CGFloat(li) * stepX
                        let stepY = size.height / CGFloat(nodes.count + 1)
                        for (ni, node) in nodes.enumerated() {
                            positions[node.nodeId] = CGPoint(x: x, y: stepY * CGFloat(ni + 1))
                        }
                    }

                    for edge in group.edges {
                        guard let a = positions[edge.fromNodeId], let b = positions[edge.toNodeId] else { continue }
                        var path = Path()
                        if edge.kind == "review_feedback" {
                            path.move(to: a)
                            path.addQuadCurve(to: b, control: CGPoint(x: (a.x + b.x) / 2, y: size.height - 2))
                            ctx.stroke(
                                path,
                                with: .color(edge.active ? palette.warning : palette.outline),
                                style: StrokeStyle(lineWidth: 1.5, dash: [3, 3])
                            )
                        } else {
                            let midX = (a.x + b.x) / 2
                            path.move(to: a)
                            path.addCurve(to: b, control1: CGPoint(x: midX, y: a.y), control2: CGPoint(x: midX, y: b.y))
                            ctx.stroke(
                                path,
                                with: .color(edge.active ? palette.accent : palette.outline),
                                style: StrokeStyle(
                                    lineWidth: edge.active ? 1.8 : 1.3,
                                    dash: (edge.kind == "race_compete" && !edge.active) ? [3, 3] : []
                                )
                            )
                        }
                    }

                    for node in group.nodes {
                        guard let pt = positions[node.nodeId] else { continue }
                        let col = group.status == "draft" ? palette.accent.opacity(0.68) : collabStatusColor(node.status, palette: palette)
                        ctx.fill(Path(ellipseIn: CGRect(x: pt.x - 4.5, y: pt.y - 4.5, width: 9, height: 9)), with: .color(col))
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 34, maxHeight: 34)

                Text(L10n.tr(group.status == "draft" ? "调整阵型" : "拓扑画布"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(palette.accent)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: true, radius: 12, intensity: 0.35)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("orbis-bot-collab-mini-\(group.groupId)")
    }
}

private struct CollabNodeBoundsPreferenceKey: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] = [:]
    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

/// Interactive layered topology canvas sheet for inspecting & tweaking a multi-agent collaboration group.
struct OrbisBotCollabCanvasSheet: View {
    @ObservedObject var store: OrbisStore
    let groupId: String
    let onOpenNodeItem: (BotDispatchItemUi) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @State private var selectedNodeId: String = ""

    private var groupCard: BotWorkbenchGroup? {
        store.botSnapshot?.workbench.groups.first(where: { $0.id == groupId })
    }
    private var group: BotCollabGroupUi? { groupCard?.group }

    private var candidateAgents: [String] {
        let base = (store.botSnapshot?.availableAgents ?? []).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        var seen = Set<String>()
        var deduped: [String] = []
        for item in base where seen.insert(item).inserted { deduped.append(item) }
        return deduped.isEmpty ? ["codex", "claude", "pi"] : deduped
    }

    var body: some View {
        let palette = OrbisPalette(scheme, appearance: OrbisAppearance(rawValue: appearance) ?? .mist)
        VStack(spacing: 14) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L10n.tr(group?.status == "draft" ? "协作阵型草案" : "协作拓扑画布"))
                        .font(.orbisTitle())
                        .foregroundStyle(palette.text)
                    if let g = group {
                        Text("\(collabModeDisplayName(g.mode))  \(g.title)")
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer()
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismiss() }
                    .accessibilityIdentifier("orbis-bot-collab-canvas-close")
            }

            if let g = group {
                let selectedNode = g.nodes.first(where: { $0.nodeId == selectedNodeId }) ?? g.nodes.first
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if g.status == "draft" {
                            Text(L10n.tr("零 Token 预览中：点选任意节点可直接切换执行模型或加挂只读审查，确认无误后点击开始执行"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.accent)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.accentSoft))
                        }

                        layeredGraphView(group: g, selectedId: selectedNode?.nodeId, palette: palette)

                        let feedbackEdges = g.edges.filter { $0.kind == "review_feedback" }
                        if !feedbackEdges.isEmpty {
                            Text(feedbackEdges.compactMap(\.label).first ?? L10n.tr("审查闭环  第 {0}/{1} 轮", "\(g.currentRound)", "\(g.maxRounds)"))
                                .font(.orbisCaption(.medium))
                                .foregroundStyle(g.status == "needs_you" ? palette.warning : palette.secondary)
                        }

                        if let node = selectedNode {
                            nodeInspectorCard(group: g, node: node, palette: palette)
                        }

                        if !g.sharedArtifacts.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(L10n.tr("共享交接包"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                ForEach(g.sharedArtifacts.suffix(4)) { art in
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(art.nodeId)  \(art.kind)")
                                            .font(.orbisCaption(.semibold))
                                            .foregroundStyle(palette.accent)
                                        Text(art.summary)
                                            .font(.orbisCaption())
                                            .foregroundStyle(palette.secondary)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(10)
                                    .neuSurface(inset: true, radius: 10, intensity: 0.3)
                                }
                            }
                        }

                        groupFooterActions(group: g, palette: palette)
                    }
                }
            } else {
                Spacer()
                Text(L10n.tr("该协作组已结项"))
                    .font(.orbisBody())
                    .foregroundStyle(palette.secondary)
                Spacer()
            }
        }
        .padding(16)
        .background(palette.base.ignoresSafeArea())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("orbis-bot-collab-canvas-sheet")
        .onAppear {
            if selectedNodeId.isEmpty, let first = group?.nodes.first {
                selectedNodeId = first.nodeId
            }
        }
    }

    @ViewBuilder
    private func layeredGraphView(group: BotCollabGroupUi, selectedId: String?, palette: OrbisPalette) -> some View {
        let grouped = Dictionary(grouping: group.nodes, by: { $0.layer })
        let layers = grouped.keys.sorted()

        VStack(spacing: 22) {
            ForEach(layers, id: \.self) { layer in
                let rowNodes = grouped[layer] ?? []
                HStack(spacing: 8) {
                    ForEach(rowNodes) { node in
                        let isSelected = node.nodeId == selectedId
                        let statusCol = group.status == "draft" ? palette.accent : collabStatusColor(node.status, palette: palette)
                        let traitTag: String? = {
                            if node.joinMode == "pick_one" { return L10n.tr("择优定标门") }
                            if let rMax = node.reworkMaxRounds { return L10n.tr("审查打回上限 {0} 轮", "\(rMax)") }
                            if let wf = node.workspaceFrom, !wf.isEmpty { return L10n.tr("共享上游工作树") }
                            return nil
                        }()

                        Button {
                            selectedNodeId = node.nodeId
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Circle().fill(statusCol).frame(width: 7, height: 7)
                                    Text(node.title)
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(palette.text)
                                        .lineLimit(1)
                                }
                                Text("\(AgentCatalog.botDisplayName(for: node.agentKind))  \(group.status == "draft" ? L10n.tr("待启动") : collabNodeStatusDisplayName(node.status))")
                                    .font(.orbisCaption())
                                    .foregroundStyle(palette.secondary)
                                    .lineLimit(1)
                                if let traitTag {
                                    Text(traitTag)
                                        .font(.orbisCaption())
                                        .foregroundStyle(node.reworkMaxRounds != nil ? palette.warning : palette.accent)
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                            .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(palette.base))
                            .overlay {
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .strokeBorder(isSelected ? palette.accent : statusCol.opacity(0.65), lineWidth: isSelected ? 2 : 1)
                            }
                            .opacity(node.status == "skipped" ? 0.52 : 1.0)
                        }
                        .buttonStyle(.plain)
                        .anchorPreference(key: CollabNodeBoundsPreferenceKey.self, value: .bounds) { [node.nodeId: $0] }
                        .accessibilityIdentifier("orbis-bot-collab-node-\(node.nodeId)")
                    }
                }
            }
        }
        .padding(12)
        .backgroundPreferenceValue(CollabNodeBoundsPreferenceKey.self) { anchors in
            GeometryReader { proxy in
                Canvas { ctx, size in
                    for edge in group.edges {
                        guard let fromAnchor = anchors[edge.fromNodeId],
                              let toAnchor = anchors[edge.toNodeId] else { continue }
                        let fromRect = proxy[fromAnchor]
                        let toRect = proxy[toAnchor]
                        var path = Path()
                        if edge.kind == "review_feedback" {
                            let start = CGPoint(x: fromRect.maxX - 6, y: fromRect.midY)
                            let end = CGPoint(x: toRect.maxX - 6, y: toRect.midY)
                            let ctrlX = min(size.width - 2, max(fromRect.maxX, toRect.maxX) + 22)
                            path.move(to: start)
                            path.addCurve(to: end, control1: CGPoint(x: ctrlX, y: start.y), control2: CGPoint(x: ctrlX, y: end.y))
                            ctx.stroke(
                                path,
                                with: .color(edge.active ? palette.warning : palette.warning.opacity(0.45)),
                                style: StrokeStyle(lineWidth: 2, dash: [6, 4])
                            )
                        } else {
                            let start = CGPoint(x: fromRect.midX, y: fromRect.maxY)
                            let end = CGPoint(x: toRect.midX, y: toRect.minY)
                            let midY = (start.y + end.y) / 2
                            path.move(to: start)
                            path.addCurve(to: end, control1: CGPoint(x: start.x, y: midY), control2: CGPoint(x: end.x, y: midY))
                            ctx.stroke(
                                path,
                                with: .color(edge.active ? palette.accent : palette.outline),
                                style: StrokeStyle(
                                    lineWidth: edge.active ? 2.2 : 1.4,
                                    dash: (edge.kind == "race_compete" && !edge.active) ? [5, 4] : []
                                )
                            )
                        }
                    }
                }
            }
        }
        .neuSurface(inset: true, radius: 16, intensity: 0.4)
    }

    @ViewBuilder
    private func nodeInspectorCard(group: BotCollabGroupUi, node: BotCollabNodeUi, palette: OrbisPalette) -> some View {
        let linkedItem = node.itemId.flatMap { id in groupCard?.members.first(where: { $0.id == id }) }
        let canSwapAgent = group.status == "draft" || node.status == "queued"
        let alreadyHasReviewer = group.nodes.contains {
            ($0.role == "reviewer" || ($0.reworkTargetNodeId?.isEmpty == false)) && $0.dependsOn.contains(node.nodeId)
        }
        let canAttachReviewer = node.role != "reviewer" && !alreadyHasReviewer && ["draft", "running", "needs_you"].contains(group.status)
        let winnerIds = Set(pendingWinnerCandidates(group).map(\.nodeId))

        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(node.title)  \(AgentCatalog.botDisplayName(for: node.agentKind))")
                    .font(.orbisLabel(.semibold))
                    .foregroundStyle(palette.text)
                    .lineLimit(1)
                Spacer()
                Text(group.status == "draft" ? L10n.tr("草案待确认") : collabNodeStatusDisplayName(node.status))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(group.status == "draft" ? palette.accent : collabStatusColor(node.status, palette: palette))
            }

            HStack(spacing: 8) {
                Text(L10n.tr("角色 {0}", collabRoleDisplayName(node.role)))
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                if let branch = node.branch, !branch.isEmpty {
                    Text(branch)
                        .font(.orbisCaption())
                        .foregroundStyle(palette.secondary)
                        .lineLimit(1)
                }
                if let add = node.diffAdditions, let del = node.diffDeletions {
                    Text("+\(add) / -\(del)")
                        .font(.orbisCaption())
                        .monospacedDigit()
                        .foregroundStyle(palette.accent)
                }
            }

            if canSwapAgent && candidateAgents.count > 1 {
                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.tr("切换执行模型（零 Token 即时生效）"))
                        .font(.orbisCaption(.medium))
                        .foregroundStyle(palette.secondary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(candidateAgents, id: \.self) { agent in
                                let active = agent == node.agentKind
                                Button {
                                    guard !active else { return }
                                    store.controlHostBot(
                                        action: "set_collab_node_agent",
                                        groupId: group.groupId,
                                        nodeId: node.nodeId,
                                        agentKind: agent
                                    )
                                } label: {
                                    Text(AgentCatalog.botDisplayName(for: agent))
                                        .font(.orbisCaption(active ? .semibold : .medium))
                                        .foregroundStyle(active ? palette.accent : palette.text)
                                        .padding(.horizontal, 12)
                                        .frame(minHeight: 48)
                                        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(active ? palette.accentSoft : palette.base))
                                        .overlay {
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .strokeBorder(active ? palette.accent : palette.outline, lineWidth: active ? 1.5 : 1)
                                        }
                                }
                                .buttonStyle(.plain)
                                .disabled(store.connection != .secured || active)
                                .accessibilityIdentifier("orbis-bot-collab-swap-agent-\(node.nodeId)-\(agent)")
                            }
                        }
                    }
                }
            }

            BotActivityLog(lines: node.activityLog).id(node.nodeId)

            let currentActivity = node.status == "running" ? node.activitySummary : nil
            if let detail = currentActivity ?? node.summary ?? node.activitySummary, !detail.isEmpty {
                Text(detail)
                    .font(.orbisCaption())
                    .foregroundStyle(palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .neuSurface(inset: true, radius: 10, intensity: 0.3)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    if let linkedItem {
                        actionButton(L10n.tr("打开原会话"), primary: false, palette: palette) {
                            dismiss()
                            onOpenNodeItem(linkedItem)
                        }
                    }
                    if canAttachReviewer {
                        actionButton(
                            L10n.tr("加道只读审查"),
                            primary: false,
                            palette: palette,
                            identifier: "orbis-bot-collab-attach-review-\(node.nodeId)"
                        ) {
                            store.controlHostBot(action: "attach_collab_reviewer", groupId: group.groupId, nodeId: node.nodeId)
                        }
                    }
                    if winnerIds.contains(node.nodeId) {
                        actionButton(
                            L10n.tr("采用此方案"),
                            primary: true,
                            palette: palette,
                            identifier: "orbis-bot-collab-pick-\(node.nodeId)"
                        ) {
                            store.controlHostBot(action: "select_race_winner", groupId: group.groupId, nodeId: node.nodeId)
                        }
                    } else if node.status == "failed" {
                        actionButton(L10n.tr("重跑节点"), primary: true, palette: palette) {
                            store.controlHostBot(action: "retry_collab_node", groupId: group.groupId, nodeId: node.nodeId)
                        }
                        actionButton(L10n.tr("跳过节点"), primary: false, palette: palette) {
                            store.controlHostBot(action: "skip_collab_node", groupId: group.groupId, nodeId: node.nodeId)
                        }
                    }
                }
            }
        }
        .padding(12)
        .neuSurface(inset: false, radius: 14, intensity: 0.4)
    }

    @ViewBuilder
    private func groupFooterActions(group: BotCollabGroupUi, palette: OrbisPalette) -> some View {
        let escalatedRev = pendingEscalatedReviewer(group)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if group.status == "draft" {
                    actionButton(
                        L10n.tr("开始执行"),
                        primary: true,
                        palette: palette,
                        identifier: "orbis-bot-collab-start-\(group.groupId)"
                    ) {
                        store.controlHostBot(action: "start_collab_group", groupId: group.groupId)
                        dismiss()
                    }
                    actionButton(L10n.tr("取消草案"), primary: false, palette: palette) {
                        store.controlHostBot(action: "stop_collab_group", groupId: group.groupId)
                        dismiss()
                    }
                }
                if let escalatedRev, group.status == "needs_you" {
                    actionButton(L10n.tr("强制通过审查"), primary: true, palette: palette) {
                        store.controlHostBot(action: "approve_review_override", groupId: group.groupId, nodeId: escalatedRev.nodeId)
                    }
                    actionButton(L10n.tr("再跑一轮"), primary: false, palette: palette) {
                        store.controlHostBot(action: "retry_collab_node", groupId: group.groupId, nodeId: escalatedRev.nodeId)
                    }
                }
                if group.status == "running" || group.status == "needs_you" {
                    actionButton(L10n.tr("停止协作组"), primary: false, palette: palette) {
                        store.controlHostBot(action: "stop_collab_group", groupId: group.groupId)
                    }
                }
                if group.status == "completed" || group.status == "failed" || group.status == "cancelled" {
                    actionButton(L10n.tr("合并并清理"), primary: true, palette: palette) {
                        store.controlHostBot(action: "cleanup_collab_group", groupId: group.groupId)
                        dismiss()
                    }
                }
            }
        }
    }

    private func actionButton(_ title: String, primary: Bool, palette: OrbisPalette, identifier: String? = nil, action: @escaping () -> Void) -> some View {
        let btn = Button(action: action) {
            Text(title)
                .font(.orbisCaption(.semibold))
                .foregroundStyle(primary ? palette.accent : palette.text)
                .padding(.horizontal, 12)
                .frame(minHeight: 48)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(primary ? palette.accentSoft : palette.base))
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(primary ? palette.accent.opacity(0.55) : palette.outline, lineWidth: 1)
                }
        }
        .buttonStyle(.plain)
        .disabled(store.connection != .secured)

        if let identifier {
            return AnyView(btn.accessibilityIdentifier(identifier))
        } else {
            return AnyView(btn)
        }
    }
}
