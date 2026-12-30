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

/// Resolves effective edges for dynamic topologies even when `group.edges` is omitted
/// and dependencies/feedback are expressed only through `dependsOn` / `reworkTargetNodeId`.
private func resolvedCollabEdges(_ group: BotCollabGroupUi) -> [BotCollabEdgeUi] {
    if !group.edges.isEmpty { return group.edges }
    let byId = Dictionary(uniqueKeysWithValues: group.nodes.map { ($0.nodeId, $0) })
    var out: [BotCollabEdgeUi] = []
    for node in group.nodes {
        for depId in node.dependsOn {
            guard let src = byId[depId] else { continue }
            out.append(BotCollabEdgeUi(
                fromNodeId: depId,
                toNodeId: node.nodeId,
                kind: group.mode == "race" ? "race_compete" : "data",
                label: nil,
                active: src.status == "completed" || node.status == "running" || node.status == "completed"
            ))
        }
        if let rw = node.reworkTargetNodeId, !rw.isEmpty, byId[rw] != nil {
            out.append(BotCollabEdgeUi(
                fromNodeId: node.nodeId,
                toNodeId: rw,
                kind: "review_feedback",
                label: nil,
                active: node.status == "running" || node.status == "needs_you"
            ))
        }
    }
    return out
}

/// Resolves topological layers when explicit `node.layer` values are all zero.
private func resolvedCollabLayers(_ group: BotCollabGroupUi, edges: [BotCollabEdgeUi]) -> [Int: [BotCollabNodeUi]] {
    let hasExplicit = group.nodes.contains { $0.layer > 0 }
    if hasExplicit {
        return Dictionary(grouping: group.nodes, by: { $0.layer })
    }
    var layerOf: [String: Int] = [:]
    var incoming: [String: [String]] = [:]
    for node in group.nodes {
        layerOf[node.nodeId] = 0
        incoming[node.nodeId] = []
    }
    for edge in edges where edge.kind != "review_feedback" {
        if incoming[edge.toNodeId] != nil, layerOf[edge.fromNodeId] != nil, edge.fromNodeId != edge.toNodeId {
            incoming[edge.toNodeId]?.append(edge.fromNodeId)
        }
    }
    let cap = max(1, group.nodes.count)
    for _ in 0..<cap {
        var changed = false
        for node in group.nodes {
            var best = layerOf[node.nodeId] ?? 0
            for dep in incoming[node.nodeId] ?? [] {
                let cand = (layerOf[dep] ?? 0) + 1
                if cand > best && cand < cap { best = cand }
            }
            if best != (layerOf[node.nodeId] ?? 0) {
                layerOf[node.nodeId] = best
                changed = true
            }
        }
        if !changed { break }
    }
    return Dictionary(grouping: group.nodes, by: { layerOf[$0.nodeId] ?? 0 })
}

/// Compact embedded mini topology strip inside a Live Workbench Collaboration Group Card.
struct OrbisBotCollabMiniStrip: View {
    let group: BotCollabGroupUi
    let palette: OrbisPalette
    let onOpenCanvas: () -> Void

    var body: some View {
        let edges = resolvedCollabEdges(group)
        let grouped = resolvedCollabLayers(group, edges: edges)
        let layers = grouped.keys.sorted()

        Button(action: onOpenCanvas) {
            HStack(spacing: 10) {
                Canvas { ctx, size in
                    guard !layers.isEmpty else { return }
                    let hasFeedback = edges.contains { $0.kind == "review_feedback" }
                    let padX: CGFloat = 14
                    let stepX = layers.count > 1 ? (size.width - padX * 2) / CGFloat(layers.count - 1) : 0
                    let usableH = hasFeedback ? max(18, size.height - 8) : size.height
                    var positions: [String: CGPoint] = [:]

                    for (li, layer) in layers.enumerated() {
                        let nodes = grouped[layer] ?? []
                        let x = layers.count == 1 ? size.width / 2 : padX + CGFloat(li) * stepX
                        let stepY = usableH / CGFloat(nodes.count + 1)
                        for (ni, node) in nodes.enumerated() {
                            positions[node.nodeId] = CGPoint(x: x, y: stepY * CGFloat(ni + 1))
                        }
                    }

                    for edge in edges {
                        guard let a = positions[edge.fromNodeId], let b = positions[edge.toNodeId] else { continue }
                        var path = Path()
                        if edge.kind == "review_feedback" {
                            path.move(to: CGPoint(x: a.x, y: a.y + 4))
                            path.addQuadCurve(to: CGPoint(x: b.x, y: b.y + 4), control: CGPoint(x: (a.x + b.x) / 2, y: size.height - 2))
                            ctx.stroke(
                                path,
                                with: .color(edge.active ? palette.warning : palette.outline),
                                style: StrokeStyle(lineWidth: 1.5, dash: [3.5, 2.5])
                            )
                        } else {
                            let sx = a.x + 6
                            let ex = b.x - 6
                            let midX = (sx + ex) / 2
                            path.move(to: CGPoint(x: sx, y: a.y))
                            path.addCurve(to: CGPoint(x: ex - 2, y: b.y), control1: CGPoint(x: midX, y: a.y), control2: CGPoint(x: midX, y: b.y))
                            let strokeColor = edge.active ? palette.accent : palette.outline
                            ctx.stroke(
                                path,
                                with: .color(strokeColor),
                                style: StrokeStyle(
                                    lineWidth: edge.active ? 1.8 : 1.3,
                                    dash: (edge.kind == "race_compete" && !edge.active) ? [3, 3] : []
                                )
                            )
                            if ex > sx + 8 {
                                var arrow = Path()
                                arrow.move(to: CGPoint(x: ex, y: b.y))
                                arrow.addLine(to: CGPoint(x: ex - 4.5, y: b.y - 2.8))
                                arrow.addLine(to: CGPoint(x: ex - 4.5, y: b.y + 2.8))
                                arrow.closeSubpath()
                                ctx.fill(arrow, with: .color(strokeColor))
                            }
                        }
                    }

                    for node in group.nodes {
                        guard let pt = positions[node.nodeId] else { continue }
                        let col = group.status == "draft" ? palette.accent : collabStatusColor(node.status, palette: palette)
                        if node.status == "running" || node.status == "needs_you" {
                            ctx.fill(Path(ellipseIn: CGRect(x: pt.x - 7.5, y: pt.y - 7.5, width: 15, height: 15)), with: .color(col.opacity(0.20)))
                        }
                        let circle = Path(ellipseIn: CGRect(x: pt.x - 4.2, y: pt.y - 4.2, width: 8.4, height: 8.4))
                        if node.status == "queued" || node.status == "skipped" {
                            ctx.stroke(circle, with: .color(palette.faint), style: StrokeStyle(lineWidth: 1.5))
                        } else {
                            ctx.fill(circle, with: .color(col))
                        }
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 36, maxHeight: 36)

                HStack(spacing: 3) {
                    Text(L10n.tr(group.status == "draft" ? "调整阵型" : "拓扑画布"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.accent)
                        .lineLimit(1)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(palette.accent.opacity(0.8))
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 48)
            .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 16), intensity: 0.35)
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
    var hostId: String? = nil
    var botId: String? = nil
    let groupId: String
    let onOpenNodeItem: (BotDispatchItemUi) -> Void
    var onDismiss: (() -> Void)? = nil
    @Environment(\.orbisDismiss) private var orbisDismiss
    @Environment(\.dismiss) private var systemDismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.orbisAppearance) private var appearance
    @EnvironmentObject private var overlay: OrbisOverlay
    @State private var selectedNodeId: String = ""
    @State private var confirmation: (id: UUID, plan: WorkbenchClosePlan)?

    private var resolvedHostId: String? { hostId ?? store.selectedHostId }
    private var resolvedBotId: String? { botId ?? store.botSnapshot?.botId }
    private var groupCard: BotWorkbenchGroup? {
        store.botSnapshot?.workbench.groups.first(where: { $0.id == groupId })
    }
    private var group: BotCollabGroupUi? { groupCard?.group }

    private func dismissSheet() {
        if let onDismiss { onDismiss() }
        else if let orbisDismiss { orbisDismiss() }
        else { systemDismiss() }
    }

    private func closeTargets(_ targets: Set<WorkbenchCloseTarget>, dismissOnCommit: Bool = false) {
        guard let host = resolvedHostId, let bot = resolvedBotId, !targets.isEmpty else { return }
        let plan = WorkbenchClosePlan(hostId: host, botId: bot, targets: targets)
        if plan.needsConfirmation {
            overlay.showDialog(
                L10n.tr("关闭工作台卡片？"),
                message: L10n.tr("将停止其中仍在运行或等待处理的任务。跟踪的会话只取消跟踪，历史记录和代码会保留。"),
                actions: [
                    OrbisDialogAction(title: L10n.tr("取消"), role: .cancel) { confirmation = nil },
                    OrbisDialogAction(title: L10n.tr("停止并关闭"), role: .destructive) {
                        guard confirmation?.plan == plan else { return }
                        confirmation = nil
                        if store.closeWorkbenchCards(plan, confirmed: true), dismissOnCommit {
                            dismissSheet()
                        }
                    },
                ]
            )
            if let id = overlay.dialog?.id { confirmation = (id, plan) }
            return
        }
        if store.closeWorkbenchCards(plan), dismissOnCommit {
            dismissSheet()
        }
    }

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
            HStack(alignment: .center, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        Text(L10n.tr(group?.status == "draft" ? "协作阵型草案" : "协作拓扑画布"))
                            .font(.orbisTitle())
                            .foregroundStyle(palette.text)
                        if let g = group {
                            let doneCount = g.nodes.filter { $0.status == "completed" }.count
                            BotStatusCapsuleBadge(
                                text: collabModeDisplayName(g.mode),
                                tint: palette.accent,
                                background: palette.accentSoft
                            )
                            Text("\(doneCount)/\(g.nodes.count)")
                                .font(.orbisCaption())
                                .monospacedDigit()
                                .foregroundStyle(palette.secondary)
                        }
                    }
                    if let g = group {
                        Text(g.title)
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                OrbisIconButton(symbol: "xmark", label: L10n.tr("关闭"), compact: true) { dismissSheet() }
                    .accessibilityIdentifier("orbis-bot-collab-canvas-close")
            }

            if let g = group {
                let edges = resolvedCollabEdges(g)
                let selectedNode = g.nodes.first(where: { $0.nodeId == selectedNodeId }) ?? g.nodes.first
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if g.status == "draft" {
                            Text(L10n.tr("零 Token 预览中：点选任意节点可直接切换执行模型或加挂只读审查，确认无误后点击开始执行"))
                                .font(.orbisCaption())
                                .foregroundStyle(palette.accent)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .background(RoundedRectangle(cornerRadius: OrbisRadius.control, style: .continuous).fill(palette.accentSoft))
                        }

                        layeredGraphView(group: g, edges: edges, selectedId: selectedNode?.nodeId, palette: palette)

                        let feedbackEdges = edges.filter { $0.kind == "review_feedback" }
                        if !feedbackEdges.isEmpty {
                            let loopHeight: CGFloat = 26
                            HStack(spacing: 6) {
                                Image(systemName: "arrow.uturn.backward")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(palette.warning)
                                Text(feedbackEdges.compactMap(\.label).first ?? L10n.tr("审查闭环  第 {0}/{1} 轮", "\(g.currentRound)", "\(g.maxRounds)"))
                                    .font(.orbisCaption(.semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(palette.warning)
                            }
                            .padding(.leading, orbisCapsuleIconPadding(height: loopHeight, glyphSize: 11))
                            .padding(.trailing, orbisCapsuleTextPadding(height: loopHeight))
                            .offset(x: orbisCapsuleOpticalShift(height: loopHeight, hasLeadingGlyph: true, hasTrailingGlyph: false))
                            .frame(height: loopHeight)
                            .background(palette.warning.opacity(0.14), in: Capsule())
                        }

                        if let node = selectedNode {
                            nodeInspectorCard(group: g, node: node, palette: palette)
                        }

                        if !g.sharedArtifacts.isEmpty {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(L10n.tr("共享交接包"))
                                    .font(.orbisCaption(.semibold))
                                    .foregroundStyle(palette.secondary)
                                ForEach(g.sharedArtifacts.suffix(4)) { art in
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text("\(art.nodeId)  \(art.kind)")
                                            .font(.orbisCaption(.semibold))
                                            .foregroundStyle(palette.accent)
                                        Text(art.summary)
                                            .font(.orbisCaption())
                                            .foregroundStyle(palette.secondary)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(12)
                                    .neuSurface(inset: true, radius: 12, intensity: 0.3)
                                }
                            }
                        }

                        groupFooterActions(group: g, palette: palette)
                    }
                    .padding(.vertical, 2)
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
        .onChange(of: store.botSnapshot?.workbenchCloseTargets) { _, available in
            reconcileConfirmation(available: available)
        }
        .onChange(of: store.closingWorkbenchCards) { _, _ in
            reconcileConfirmation(available: store.botSnapshot?.workbenchCloseTargets)
        }
    }

    private func reconcileConfirmation(available: Set<WorkbenchCloseTarget>?) {
        let valid = (available ?? []).subtracting(store.closingWorkbenchCards)
        if let pending = confirmation, !pending.plan.targets.isSubset(of: valid) {
            if pending.id == overlay.dialog?.id { overlay.dismissDialog() }
            confirmation = nil
        }
    }

    @ViewBuilder
    private func layeredGraphView(group: BotCollabGroupUi, edges: [BotCollabEdgeUi], selectedId: String?, palette: OrbisPalette) -> some View {
        let grouped = resolvedCollabLayers(group, edges: edges)
        let layers = grouped.keys.sorted()

        VStack(spacing: 26) {
            ForEach(layers, id: \.self) { layer in
                let rowNodes = grouped[layer] ?? []
                HStack(spacing: 10) {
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
                            OrbisHaptics.selectionChanged()
                            selectedNodeId = node.nodeId
                        } label: {
                            VStack(alignment: .leading, spacing: 5) {
                                HStack(spacing: 6) {
                                    AgentEmblem(kind: node.agentKind, size: 16, recessed: false)
                                    Text(node.title)
                                        .font(.orbisCaption(.semibold))
                                        .foregroundStyle(isSelected ? palette.accent : palette.text)
                                        .lineLimit(1)
                                    Spacer(minLength: 2)
                                    OrbisBotStatusDot(status: group.status == "draft" ? "idle" : node.status, palette: palette)
                                        .scaleEffect(0.85)
                                        .frame(width: 14, height: 14)
                                }
                                HStack(spacing: 6) {
                                    Text(AgentCatalog.botDisplayName(for: node.agentKind))
                                        .font(.orbisCaption(.medium))
                                        .foregroundStyle(palette.agent(node.agentKind))
                                        .lineLimit(1)
                                    Spacer(minLength: 2)
                                    Text(group.status == "draft" ? L10n.tr("待启动") : collabNodeStatusDisplayName(node.status))
                                        .font(.orbisCaption())
                                        .foregroundStyle(statusCol)
                                        .lineLimit(1)
                                }
                                if let traitTag {
                                    Text(traitTag)
                                        .font(.orbisCaption())
                                        .foregroundStyle(node.reworkMaxRounds != nil ? palette.warning : palette.accent)
                                        .lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 11)
                            .padding(.vertical, 9)
                            .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
                            .background {
                                if !isSelected {
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(palette.lift)
                                }
                            }
                            .modifier(OptionalInsetSurface(active: isSelected, radius: 12))
                            .opacity(node.status == "skipped" ? 0.52 : 1.0)
                        }
                        .buttonStyle(.plain)
                        .anchorPreference(key: CollabNodeBoundsPreferenceKey.self, value: .bounds) { [node.nodeId: $0] }
                        .accessibilityIdentifier("orbis-bot-collab-node-\(node.nodeId)")
                    }
                }
            }
        }
        .padding(14)
        .backgroundPreferenceValue(CollabNodeBoundsPreferenceKey.self) { anchors in
            GeometryReader { proxy in
                Canvas { ctx, size in
                    for edge in edges {
                        guard let fromAnchor = anchors[edge.fromNodeId],
                              let toAnchor = anchors[edge.toNodeId] else { continue }
                        let fromRect = proxy[fromAnchor]
                        let toRect = proxy[toAnchor]
                        var path = Path()
                        if edge.kind == "review_feedback" {
                            let col = edge.active ? palette.warning : palette.warning.opacity(0.45)
                            let start = CGPoint(x: fromRect.maxX - 4, y: fromRect.midY)
                            let end = CGPoint(x: toRect.maxX - 4, y: toRect.midY)
                            let ctrlX = min(size.width - 2, max(fromRect.maxX, toRect.maxX) + 20)
                            path.move(to: start)
                            path.addCurve(to: end, control1: CGPoint(x: ctrlX, y: start.y), control2: CGPoint(x: ctrlX, y: end.y))
                            ctx.stroke(
                                path,
                                with: .color(col),
                                style: StrokeStyle(lineWidth: 2, dash: [5, 4])
                            )
                            var arrow = Path()
                            arrow.move(to: end)
                            arrow.addLine(to: CGPoint(x: end.x + 6, y: end.y - 3.5))
                            arrow.addLine(to: CGPoint(x: end.x + 6, y: end.y + 3.5))
                            arrow.closeSubpath()
                            ctx.fill(arrow, with: .color(col))
                        } else {
                            let col = edge.active ? palette.accent : palette.outline
                            let start = CGPoint(x: fromRect.midX, y: fromRect.maxY)
                            let end = CGPoint(x: toRect.midX, y: toRect.minY)
                            let midY = (start.y + end.y) / 2
                            path.move(to: start)
                            path.addCurve(to: CGPoint(x: end.x, y: end.y - 4), control1: CGPoint(x: start.x, y: midY), control2: CGPoint(x: end.x, y: midY))
                            ctx.stroke(
                                path,
                                with: .color(col),
                                style: StrokeStyle(
                                    lineWidth: edge.active ? 2.2 : 1.4,
                                    dash: (edge.kind == "race_compete" && !edge.active) ? [5, 4] : []
                                )
                            )
                            var arrow = Path()
                            arrow.move(to: end)
                            arrow.addLine(to: CGPoint(x: end.x - 4, y: end.y - 6.5))
                            arrow.addLine(to: CGPoint(x: end.x + 4, y: end.y - 6.5))
                            arrow.closeSubpath()
                            ctx.fill(arrow, with: .color(col))
                        }
                    }
                }
            }
        }
        .neuSurface(inset: true, radius: OrbisRadius.card, intensity: 0.42)
    }

    @ViewBuilder
    private func nodeInspectorCard(group: BotCollabGroupUi, node: BotCollabNodeUi, palette: OrbisPalette) -> some View {
        let linkedItem = node.originalItem(in: groupCard?.members ?? [])
        let open: (() -> Void)? = linkedItem.flatMap { item in
            guard store.workbenchTarget(runtimeId: item.runtimeId, sessionId: item.sessionId) != nil else { return nil }
            return { dismissSheet(); onOpenNodeItem(item) }
        }
        let closeTarget: WorkbenchCloseTarget? = {
            guard group.isDispatchGroup,
                  let item = node.closeableItem(in: groupCard?.members ?? []) else { return nil }
            let target = WorkbenchCloseTarget(item)
            guard !store.closingWorkbenchCards.contains(target),
                  store.botSnapshot?.workbenchCloseTargets.contains(target) == true else { return nil }
            return target
        }()
        let canSwapAgent = !node.isDispatchNode && (group.status == "draft" || node.status == "queued")
        let alreadyHasReviewer = group.nodes.contains {
            ($0.role == "reviewer" || ($0.reworkTargetNodeId?.isEmpty == false)) && $0.dependsOn.contains(node.nodeId)
        }
        let canAttachReviewer = !node.isDispatchNode && node.role != "reviewer" && !alreadyHasReviewer && ["draft", "running", "needs_you"].contains(group.status)

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                AgentEmblem(kind: node.agentKind, size: 22, recessed: false)
                VStack(alignment: .leading, spacing: 2) {
                    Text(node.title)
                        .font(.orbisBody(.semibold))
                        .foregroundStyle(palette.text)
                        .lineLimit(2)
                    HStack(spacing: 8) {
                        Text(AgentCatalog.botDisplayName(for: node.agentKind))
                            .font(.orbisCaption(.semibold))
                            .foregroundStyle(palette.agent(node.agentKind))
                        Text(collabRoleDisplayName(node.role))
                            .font(.orbisCaption())
                            .foregroundStyle(palette.secondary)
                    }
                }
                Spacer(minLength: 4)
                HStack(spacing: 5) {
                    OrbisBotStatusDot(status: group.status == "draft" ? "idle" : node.status, palette: palette)
                        .scaleEffect(0.85)
                        .frame(width: 14, height: 14)
                    Text(group.status == "draft" ? L10n.tr("草案待确认") : collabNodeStatusDisplayName(node.status))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(group.status == "draft" ? palette.accent : collabStatusColor(node.status, palette: palette))
                }
            }
            .allowsHitTesting(false)

            if node.isDispatchNode, let verdict = node.verdict {
                Text(L10n.tr(verdict == "approve" ? "审查通过" : "需要修改"))
                    .font(.orbisCaption(.semibold))
                    .foregroundStyle(verdict == "approve" ? palette.accent : palette.warning)
                    .allowsHitTesting(false)
            }

            if (node.branch?.isEmpty == false) || (node.diffAdditions != nil && node.diffDeletions != nil) {
                HStack(spacing: 10) {
                    if let branch = node.branch, !branch.isEmpty {
                        Text(branch)
                            .font(.orbisCaption(mono: true))
                            .foregroundStyle(palette.secondary)
                            .lineLimit(1)
                    }
                    if let add = node.diffAdditions, let del = node.diffDeletions {
                        Text("+\(add) / -\(del)")
                            .font(.orbisCaption(.semibold, mono: true))
                            .monospacedDigit()
                            .foregroundStyle(palette.accent)
                    }
                }
                .allowsHitTesting(false)
            }

            if canSwapAgent && candidateAgents.count > 1 {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L10n.tr("切换执行模型"))
                        .font(.orbisCaption(.semibold))
                        .foregroundStyle(palette.secondary)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(candidateAgents, id: \.self) { agent in
                                let active = agent == node.agentKind
                                Button {
                                    guard !active else { return }
                                    OrbisHaptics.selectionChanged()
                                    store.controlHostBot(
                                        action: "set_collab_node_agent",
                                        groupId: group.groupId,
                                        nodeId: node.nodeId,
                                        agentKind: agent
                                    )
                                } label: {
                                    let pillHeight: CGFloat = 36
                                    HStack(spacing: 6) {
                                        AgentEmblem(kind: agent, size: 15, recessed: false)
                                        Text(AgentCatalog.botDisplayName(for: agent))
                                            .font(.orbisCaption(active ? .semibold : .medium))
                                            .foregroundStyle(active ? palette.accent : palette.text)
                                    }
                                    .padding(.leading, orbisCapsuleIconPadding(height: pillHeight, glyphSize: 15))
                                    .padding(.trailing, orbisCapsuleTextPadding(height: pillHeight))
                                    .offset(x: orbisCapsuleOpticalShift(height: pillHeight, hasLeadingGlyph: true, hasTrailingGlyph: false))
                                    .frame(height: pillHeight)
                                    .neuSurface(inset: active, radius: pillHeight / 2, intensity: 0.38)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(store.connection != .secured || active)
                                .accessibilityIdentifier("orbis-bot-collab-swap-agent-\(node.nodeId)-\(agent)")
                            }
                        }
                        .padding(.vertical, 2)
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
                    .neuSurface(inset: true, radius: orbisConcentricRadius(outer: OrbisRadius.card, inset: 16), intensity: 0.3)
                    .allowsHitTesting(false)
            }

            if !node.isDispatchNode && (canAttachReviewer || node.status == "failed") {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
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
                        if node.status == "failed" {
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
            if let closeTarget {
                let isStop = closeTarget.kind == .stop
                HStack {
                    Spacer(minLength: 0)
                    actionButton(
                        isStop ? L10n.tr("停止并关闭") : L10n.tr("关闭"),
                        primary: false,
                        danger: isStop,
                        palette: palette,
                        identifier: "orbis-bot-collab-close-node-\(node.nodeId)"
                    ) {
                        closeTargets([closeTarget])
                    }
                }
            }
        }
        .modifier(WorkbenchCard(title: node.title, identifier: "orbis-bot-node-\(node.nodeId)", open: open))
    }

    @ViewBuilder
    private func groupFooterActions(group: BotCollabGroupUi, palette: OrbisPalette) -> some View {
        let escalatedRev = pendingEscalatedReviewer(group)
        let groupCloseTargets: Set<WorkbenchCloseTarget> = {
            guard let card = groupCard else { return [] }
            let targets = card.closeTargets
            guard !targets.isEmpty,
                  targets.isDisjoint(with: store.closingWorkbenchCards),
                  store.botSnapshot?.workbenchCloseTargets.isSuperset(of: targets) == true else { return [] }
            return targets
        }()
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                if group.status == "draft" {
                    actionButton(
                        L10n.tr("开始执行"),
                        primary: true,
                        palette: palette,
                        identifier: "orbis-bot-collab-start-\(group.groupId)"
                    ) {
                        store.controlHostBot(action: "start_collab_group", groupId: group.groupId)
                        dismissSheet()
                    }
                    actionButton(L10n.tr("取消草案"), primary: false, palette: palette) {
                        store.controlHostBot(action: "stop_collab_group", groupId: group.groupId)
                        dismissSheet()
                    }
                }
                if let escalatedRev, group.status == "needs_you" {
                    actionButton(L10n.tr("再跑一轮"), primary: false, palette: palette) {
                        store.controlHostBot(action: "retry_collab_node", groupId: group.groupId, nodeId: escalatedRev.nodeId)
                    }
                }
                if !group.nodes.contains(where: \.isDispatchNode) && (group.status == "running" || group.status == "needs_you") {
                    actionButton(L10n.tr("停止协作组"), primary: false, danger: true, palette: palette) {
                        store.controlHostBot(action: "stop_collab_group", groupId: group.groupId)
                    }
                }
                if !groupCloseTargets.isEmpty {
                    actionButton(
                        L10n.tr("关闭协作组"),
                        primary: false,
                        danger: groupCloseTargets.contains { $0.kind == .stop },
                        palette: palette,
                        identifier: "orbis-bot-collab-close-group-\(group.groupId)"
                    ) {
                        closeTargets(groupCloseTargets, dismissOnCommit: true)
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }

    private func actionButton(_ title: String, primary: Bool, danger: Bool = false, palette: OrbisPalette, identifier: String? = nil, action: @escaping () -> Void) -> some View {
        let tint = danger ? palette.error : (primary ? palette.accent : palette.text)
        let btn = Button(action: action) {
            Text(title)
                .font(.orbisLabel(.semibold))
                .foregroundStyle(tint)
                .padding(.horizontal, 16)
                .frame(minHeight: 46)
                .neuSurface(inset: false, radius: OrbisRadius.control, intensity: 0.4)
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

private struct OptionalInsetSurface: ViewModifier {
    let active: Bool
    let radius: CGFloat

    func body(content: Content) -> some View {
        if active {
            content.neuSurface(inset: true, radius: radius, intensity: 0.45)
        } else {
            content
        }
    }
}
