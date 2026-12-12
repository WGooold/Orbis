package com.orbising.orbis

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.boundsInParent
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.*

internal fun parseBotCollabGroups(arr: JsonArray?): List<BotCollabGroupUi> = arr.orEmpty().mapNotNull { el ->
    val g = el as? JsonObject ?: return@mapNotNull null
    val groupId = g["groupId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
    val title = g["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
    val mode = g["mode"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
    val status = g["status"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
    val nodes = (g["nodes"] as? JsonArray).orEmpty().mapNotNull { nel ->
        val n = nel as? JsonObject ?: return@mapNotNull null
        val nodeId = n["nodeId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val nTitle = n["title"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val role = n["role"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val agentKind = n["agentKind"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val nStatus = n["status"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val reworkObj = n["reworkTarget"] as? JsonObject
        BotCollabNodeUi(
            nodeId = nodeId,
            itemId = n["itemId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            title = nTitle,
            role = role,
            agentKind = agentKind,
            status = nStatus,
            layer = n["layer"]?.jsonPrimitive?.intOrNull ?: 0,
            dependsOn = (n["dependsOn"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
            joinMode = n["joinMode"]?.jsonPrimitive?.contentOrNull ?: "all",
            branch = n["branch"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            cwd = n["cwd"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            round = n["round"]?.jsonPrimitive?.intOrNull ?: 1,
            activityLog = parseBotActivity(n),
            activitySummary = n["activitySummary"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            summary = n["summary"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            diffAdditions = n["diffAdditions"]?.jsonPrimitive?.intOrNull,
            diffDeletions = n["diffDeletions"]?.jsonPrimitive?.intOrNull,
            verdict = n["verdict"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            workspaceFrom = n["workspaceFrom"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            readOnly = n["readOnly"]?.jsonPrimitive?.booleanOrNull ?: (role == "reviewer"),
            reworkTargetNodeId = reworkObj?.get("nodeId")?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            reworkMaxRounds = reworkObj?.get("maxRounds")?.jsonPrimitive?.intOrNull,
            selectedUpstreamId = n["selectedUpstreamId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            updatedAt = n["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        )
    }
    val edges = (g["edges"] as? JsonArray).orEmpty().mapNotNull { eel ->
        val e = eel as? JsonObject ?: return@mapNotNull null
        val fromId = e["fromNodeId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val toId = e["toNodeId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val kind = e["kind"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotCollabEdgeUi(
            fromNodeId = fromId,
            toNodeId = toId,
            kind = kind,
            label = e["label"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            active = e["active"]?.jsonPrimitive?.booleanOrNull ?: false,
        )
    }
    val artifacts = (g["sharedArtifacts"] as? JsonArray).orEmpty().mapNotNull { ael ->
        val a = ael as? JsonObject ?: return@mapNotNull null
        val id = a["id"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val nodeId = a["nodeId"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val kind = a["kind"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        val summary = a["summary"]?.jsonPrimitive?.contentOrNull ?: return@mapNotNull null
        BotCollabArtifactUi(
            id = id,
            nodeId = nodeId,
            kind = kind,
            summary = summary,
            files = (a["files"] as? JsonArray).orEmpty().mapNotNull { it.jsonPrimitive.contentOrNull },
            verdict = a["verdict"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
            createdAt = a["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        )
    }
    BotCollabGroupUi(
        groupId = groupId,
        title = title,
        mode = mode,
        status = status,
        repoPath = g["repoPath"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        maxRounds = g["maxRounds"]?.jsonPrimitive?.intOrNull ?: 3,
        currentRound = g["currentRound"]?.jsonPrimitive?.intOrNull ?: 1,
        winnerNodeId = g["winnerNodeId"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull,
        nodes = nodes,
        edges = edges,
        sharedArtifacts = artifacts,
        createdAt = g["createdAt"]?.jsonPrimitive?.longOrNull ?: 0L,
        updatedAt = g["updatedAt"]?.jsonPrimitive?.longOrNull ?: 0L,
    )
}

internal fun collabModeDisplayName(mode: String): String = when (mode) {
    "graph" -> L10n.tr("自由编排")
    "dag" -> L10n.tr("并行分治")
    "review_loop" -> L10n.tr("写 + 审")
    "race" -> L10n.tr("双模型比稿")
    else -> L10n.tr("协作编排")
}

internal fun collabRoleDisplayName(role: String): String = when (role) {
    "planner" -> L10n.tr("规划")
    "implementer" -> L10n.tr("实现")
    "reviewer" -> L10n.tr("只读审查")
    "integrator" -> L10n.tr("汇聚集成")
    "contestant" -> L10n.tr("候选方案")
    else -> role
}

internal fun collabNodeStatusDisplayName(status: String): String = when (status) {
    "draft" -> L10n.tr("草案待确认")
    "completed" -> L10n.tr("已完成")
    "running" -> L10n.tr("执行中")
    "needs_you" -> L10n.tr("待确认")
    "failed" -> L10n.tr("失败")
    "skipped" -> L10n.tr("已跳过")
    "rejected" -> L10n.tr("已驳回")
    "cancelled" -> L10n.tr("已取消")
    else -> L10n.tr("排队中")
}

internal fun collabStatusColor(status: String, palette: OrbisPalette): Color = when (status) {
    "draft" -> palette.accent
    "completed" -> palette.success
    "running" -> palette.accent
    "needs_you" -> palette.warning
    "failed", "rejected", "cancelled" -> palette.danger
    else -> palette.faint
}

internal fun pendingWinnerCandidates(group: BotCollabGroupUi): List<BotCollabNodeUi> {
    val byId = group.nodes.associateBy { it.nodeId }
    for (gate in group.nodes) {
        if (gate.joinMode == "pick_one" && gate.status == "queued" && gate.selectedUpstreamId.isNullOrBlank()) {
            val deps = gate.dependsOn.mapNotNull { byId[it] }
            if (deps.isNotEmpty() && deps.all { it.status in setOf("completed", "failed", "skipped") }) {
                val completed = deps.filter { it.status == "completed" }
                if (completed.isNotEmpty()) return completed
            }
        }
    }
    val pickOneTargets = group.nodes.filter { it.joinMode == "pick_one" }.flatMap { it.dependsOn }.toSet()
    val freeContestants = group.nodes.filter { it.role == "contestant" && it.nodeId !in pickOneTargets }
    if ((group.mode == "race" || freeContestants.size >= 2) && freeContestants.size >= 2 && group.winnerNodeId.isNullOrBlank()) {
        if (freeContestants.all { it.status in setOf("completed", "failed", "skipped") }) {
            return freeContestants.filter { it.status == "completed" }
        }
    }
    return emptyList()
}

internal fun pendingEscalatedReviewer(group: BotCollabGroupUi): BotCollabNodeUi? =
    group.nodes.firstOrNull {
        it.status == "needs_you" && (it.role == "reviewer" || !it.reworkTargetNodeId.isNullOrBlank())
    }

@Composable
internal fun OrbisBotCollabMiniStrip(
    group: BotCollabGroupUi,
    palette: OrbisPalette,
    onOpenCanvas: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .defaultMinSize(minHeight = 48.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(palette.material.base)
            .border(1.dp, palette.hairline, RoundedCornerShape(12.dp))
            .clickable(onClick = onOpenCanvas)
            .padding(horizontal = 12.dp, vertical = 6.dp)
            .testTag("orbis-bot-collab-mini-${group.groupId}"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Canvas(
            modifier = Modifier
                .weight(1f)
                .height(34.dp),
        ) {
            val grouped = group.nodes.groupBy { it.layer }
            val layers = grouped.keys.sorted()
            if (layers.isEmpty()) return@Canvas
            val padX = 14.dp.toPx()
            val stepX = if (layers.size > 1) (size.width - padX * 2f) / (layers.size - 1) else 0f
            val positions = mutableMapOf<String, Offset>()
            layers.forEachIndexed { li, layer ->
                val list = grouped[layer].orEmpty()
                val x = if (layers.size == 1) size.width / 2f else padX + li * stepX
                val stepY = size.height / (list.size + 1)
                list.forEachIndexed { ni, node ->
                    positions[node.nodeId] = Offset(x, stepY * (ni + 1))
                }
            }
            group.edges.forEach { edge ->
                val a = positions[edge.fromNodeId] ?: return@forEach
                val b = positions[edge.toNodeId] ?: return@forEach
                if (edge.kind == "review_feedback") {
                    val path = Path().apply {
                        moveTo(a.x, a.y)
                        quadraticTo((a.x + b.x) / 2f, size.height - 2f, b.x, b.y)
                    }
                    drawPath(
                        path = path,
                        color = if (edge.active) palette.warning else palette.hairline,
                        style = Stroke(width = 3f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f))),
                    )
                } else {
                    val midX = (a.x + b.x) / 2f
                    val path = Path().apply {
                        moveTo(a.x, a.y)
                        cubicTo(midX, a.y, midX, b.y, b.x, b.y)
                    }
                    drawPath(
                        path = path,
                        color = if (edge.active) palette.accent else palette.hairline,
                        style = Stroke(
                            width = if (edge.active) 3.5f else 2.5f,
                            pathEffect = if (edge.kind == "race_compete" && !edge.active) {
                                PathEffect.dashPathEffect(floatArrayOf(5f, 4f))
                            } else null,
                        ),
                    )
                }
            }
            group.nodes.forEach { node ->
                val pt = positions[node.nodeId] ?: return@forEach
                val dotColor = if (group.status == "draft") palette.accent.copy(alpha = 0.65f) else collabStatusColor(node.status, palette)
                drawCircle(
                    color = dotColor,
                    radius = 5.dp.toPx(),
                    center = pt,
                )
            }
        }
        Text(
            text = if (group.status == "draft") L10n.tr("调整阵型") else L10n.tr("拓扑画布"),
            color = palette.accent,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
internal fun OrbisBotCollabCanvasDialog(
    group: BotCollabGroupUi,
    items: List<BotDispatchItemUi>,
    availableAgents: List<String> = emptyList(),
    connected: Boolean,
    palette: OrbisPalette,
    onDismiss: () -> Unit,
    onOpenItem: (BotDispatchItemUi) -> Unit,
    onControl: (action: String, groupId: String, nodeId: String?, agentKind: String?) -> Unit,
) {
    var selectedNodeId by remember(group.groupId) { mutableStateOf(group.nodes.firstOrNull()?.nodeId.orEmpty()) }
    val selectedNode = group.nodes.firstOrNull { it.nodeId == selectedNodeId } ?: group.nodes.firstOrNull()
    val grouped = remember(group.nodes) { group.nodes.groupBy { it.layer } }
    val layers = remember(grouped) { grouped.keys.sorted() }
    val candidateAgents = remember(availableAgents) {
        val base = availableAgents.filter { it.isNotBlank() }
        if (base.isNotEmpty()) base.distinct() else listOf("codex", "claude", "pi")
    }
    val winnerCandidates = remember(group) { pendingWinnerCandidates(group).map { it.nodeId }.toSet() }
    val escalatedRev = remember(group) { pendingEscalatedReviewer(group) }
    val nodeBounds = remember(group.groupId, group.nodes.size) { mutableStateMapOf<String, Rect>() }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp))
            .background(palette.material.base)
            .padding(16.dp)
            .verticalScroll(rememberScrollState())
            .testTag("orbis-bot-collab-canvas-sheet"),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    if (group.status == "draft") L10n.tr("协作阵型草案") else L10n.tr("协作拓扑画布"),
                    color = palette.ink,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    "${collabModeDisplayName(group.mode)}  ${group.title}",
                    color = palette.muted,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Box(
                modifier = Modifier
                    .defaultMinSize(minWidth = 48.dp, minHeight = 48.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.material.lift)
                    .border(1.dp, palette.hairline, RoundedCornerShape(12.dp))
                    .clickable(onClick = onDismiss)
                    .padding(horizontal = 12.dp)
                    .testTag("orbis-bot-collab-canvas-close"),
                contentAlignment = Alignment.Center,
            ) {
                Text(L10n.tr("关闭"), color = palette.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
            }
        }

        if (group.status == "draft") {
            Text(
                text = L10n.tr("零 Token 预览中：点选任意节点可直接切换执行模型或加挂只读审查，确认无误后点击开始执行"),
                color = palette.accent,
                fontSize = 12.sp,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.accentSoft)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }

        // Layered node graph with live Bezier curves & dashed feedback arcs
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .background(palette.material.lift)
                .border(1.dp, palette.hairline, RoundedCornerShape(16.dp))
                .padding(12.dp),
        ) {
            Canvas(modifier = Modifier.matchParentSize()) {
                group.edges.forEach { edge ->
                    val fromRect = nodeBounds[edge.fromNodeId] ?: return@forEach
                    val toRect = nodeBounds[edge.toNodeId] ?: return@forEach
                    if (edge.kind == "review_feedback") {
                        val start = Offset(fromRect.right - 6.dp.toPx(), fromRect.center.y)
                        val end = Offset(toRect.right - 6.dp.toPx(), toRect.center.y)
                        val ctrlX = (maxOf(fromRect.right, toRect.right) + 22.dp.toPx()).coerceAtMost(size.width - 2.dp.toPx())
                        val path = Path().apply {
                            moveTo(start.x, start.y)
                            cubicTo(ctrlX, start.y, ctrlX, end.y, end.x, end.y)
                        }
                        drawPath(
                            path = path,
                            color = if (edge.active) palette.warning else palette.warning.copy(alpha = 0.45f),
                            style = Stroke(width = 3f, pathEffect = PathEffect.dashPathEffect(floatArrayOf(8f, 6f))),
                        )
                    } else {
                        val start = Offset(fromRect.center.x, fromRect.bottom)
                        val end = Offset(toRect.center.x, toRect.top)
                        val midY = (start.y + end.y) / 2f
                        val path = Path().apply {
                            moveTo(start.x, start.y)
                            cubicTo(start.x, midY, end.x, midY, end.x, end.y)
                        }
                        drawPath(
                            path = path,
                            color = if (edge.active) palette.accent else palette.hairline,
                            style = Stroke(
                                width = if (edge.active) 4f else 2.5f,
                                pathEffect = if (edge.kind == "race_compete" && !edge.active) {
                                    PathEffect.dashPathEffect(floatArrayOf(6f, 5f))
                                } else null,
                            ),
                        )
                    }
                }
            }

            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(22.dp),
            ) {
                layers.forEach { layer ->
                    val rowNodes = grouped[layer].orEmpty()
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        rowNodes.forEach { node ->
                            val isSelected = node.nodeId == selectedNode?.nodeId
                            val statusCol = if (group.status == "draft") palette.accent else collabStatusColor(node.status, palette)
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .defaultMinSize(minHeight = 56.dp)
                                    .onGloballyPositioned { coords ->
                                        nodeBounds[node.nodeId] = coords.boundsInParent()
                                    }
                                    .alpha(if (node.status == "skipped") 0.52f else 1f)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(palette.material.base)
                                    .border(
                                        width = if (isSelected) 2.dp else 1.dp,
                                        color = if (isSelected) palette.accent else statusCol.copy(alpha = 0.65f),
                                        shape = RoundedCornerShape(12.dp),
                                    )
                                    .clickable { selectedNodeId = node.nodeId }
                                    .padding(horizontal = 10.dp, vertical = 8.dp)
                                    .testTag("orbis-bot-collab-node-${node.nodeId}"),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Box(modifier = Modifier.size(7.dp).clip(CircleShape).background(statusCol))
                                    Text(
                                        node.title,
                                        color = palette.ink,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                Text(
                                    buildString {
                                        append(AgentCatalog.botDisplayName(node.agentKind))
                                        append("  ")
                                        append(
                                            if (group.status == "draft") L10n.tr("待启动")
                                            else collabNodeStatusDisplayName(node.status),
                                        )
                                    },
                                    color = palette.muted,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val traitTag = when {
                                    node.joinMode == "pick_one" -> L10n.tr("择优定标门")
                                    node.reworkMaxRounds != null -> L10n.tr("审查打回上限 {0} 轮", node.reworkMaxRounds.toString())
                                    !node.workspaceFrom.isNullOrBlank() -> L10n.tr("共享上游工作树")
                                    else -> null
                                }
                                if (traitTag != null) {
                                    Text(
                                        traitTag,
                                        color = if (node.reworkMaxRounds != null) palette.warning else palette.accent,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        val feedbackEdges = remember(group.edges) { group.edges.filter { it.kind == "review_feedback" } }
        if (feedbackEdges.isNotEmpty()) {
            Text(
                text = feedbackEdges.mapNotNull { it.label }.firstOrNull()
                    ?: L10n.tr("审查闭环  第 {0}/{1} 轮", group.currentRound.toString(), group.maxRounds.toString()),
                color = if (group.status == "needs_you") palette.warning else palette.muted,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
            )
        }

        // Selected Node Tap-to-Tweak Inspector
        if (selectedNode != null) {
            val linkedItem = selectedNode.itemId?.let { id -> items.firstOrNull { it.id == id } }
            val canSwapAgent = group.status == "draft" || selectedNode.status == "queued"
            val alreadyHasReviewer = group.nodes.any {
                (it.role == "reviewer" || !it.reworkTargetNodeId.isNullOrBlank()) &&
                    it.dependsOn.contains(selectedNode.nodeId)
            }
            val canAttachReviewer = selectedNode.role != "reviewer" &&
                !alreadyHasReviewer &&
                group.status in setOf("draft", "running", "needs_you")

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(palette.material.lift)
                    .border(1.dp, palette.hairline, RoundedCornerShape(14.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "${selectedNode.title}  ${AgentCatalog.botDisplayName(selectedNode.agentKind)}",
                        color = palette.ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        if (group.status == "draft") L10n.tr("草案待确认") else collabNodeStatusDisplayName(selectedNode.status),
                        color = if (group.status == "draft") palette.accent else collabStatusColor(selectedNode.status, palette),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(L10n.tr("角色 {0}", collabRoleDisplayName(selectedNode.role)), color = palette.muted, fontSize = 12.sp)
                    if (!selectedNode.branch.isNullOrBlank()) {
                        Text(selectedNode.branch, color = palette.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (selectedNode.diffAdditions != null && selectedNode.diffDeletions != null) {
                        Text("+${selectedNode.diffAdditions} / -${selectedNode.diffDeletions}", color = palette.accent, fontSize = 12.sp)
                    }
                }

                // 0-Token Agent Switcher Pills
                if (canSwapAgent && candidateAgents.size > 1) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            L10n.tr("切换执行模型（零 Token 即时生效）"),
                            color = palette.muted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            candidateAgents.forEach { agent ->
                                val active = agent == selectedNode.agentKind
                                Box(
                                    modifier = Modifier
                                        .defaultMinSize(minHeight = 48.dp)
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(if (active) palette.accentSoft else palette.material.base)
                                        .border(
                                            width = if (active) 1.5.dp else 1.dp,
                                            color = if (active) palette.accent else palette.hairline,
                                            shape = RoundedCornerShape(12.dp),
                                        )
                                        .clickable(enabled = connected && !active) {
                                            onControl("set_collab_node_agent", group.groupId, selectedNode.nodeId, agent)
                                        }
                                        .padding(horizontal = 12.dp)
                                        .testTag("orbis-bot-collab-swap-agent-${selectedNode.nodeId}-$agent"),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        AgentCatalog.botDisplayName(agent),
                                        color = if (active) palette.accent else palette.ink,
                                        fontSize = 12.sp,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                    )
                                }
                            }
                        }
                    }
                }

                BotActivityLog(selectedNode.nodeId, selectedNode.activityLog, palette.muted)
                val detail = if (selectedNode.status == "running") selectedNode.activitySummary ?: selectedNode.summary
                    else selectedNode.summary ?: selectedNode.activitySummary
                if (!detail.isNullOrBlank()) {
                    Text(
                        detail,
                        color = palette.muted,
                        fontSize = 12.sp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(palette.material.base)
                            .padding(10.dp),
                    )
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (linkedItem != null) {
                        CollabActionButton(L10n.tr("打开原会话"), primary = false, enabled = connected, palette = palette) {
                            onDismiss()
                            onOpenItem(linkedItem)
                        }
                    }
                    if (canAttachReviewer) {
                        CollabActionButton(
                            label = L10n.tr("加道只读审查"),
                            primary = false,
                            enabled = connected,
                            palette = palette,
                            testTag = "orbis-bot-collab-attach-review-${selectedNode.nodeId}",
                        ) {
                            onControl("attach_collab_reviewer", group.groupId, selectedNode.nodeId, null)
                        }
                    }
                    if (selectedNode.nodeId in winnerCandidates) {
                        CollabActionButton(
                            label = L10n.tr("采用此方案"),
                            primary = true,
                            enabled = connected,
                            palette = palette,
                            testTag = "orbis-bot-collab-pick-${selectedNode.nodeId}",
                        ) {
                            onControl("select_race_winner", group.groupId, selectedNode.nodeId, null)
                        }
                    } else if (selectedNode.status == "failed") {
                        CollabActionButton(L10n.tr("重跑节点"), primary = true, enabled = connected, palette = palette) {
                            onControl("retry_collab_node", group.groupId, selectedNode.nodeId, null)
                        }
                        CollabActionButton(L10n.tr("跳过节点"), primary = false, enabled = connected, palette = palette) {
                            onControl("skip_collab_node", group.groupId, selectedNode.nodeId, null)
                        }
                    }
                }
            }
        }

        // Group Footer Controls
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (group.status == "draft") {
                CollabActionButton(
                    label = L10n.tr("开始执行"),
                    primary = true,
                    enabled = connected,
                    palette = palette,
                    testTag = "orbis-bot-collab-start-${group.groupId}",
                ) {
                    onControl("start_collab_group", group.groupId, null, null)
                    onDismiss()
                }
                CollabActionButton(
                    label = L10n.tr("取消草案"),
                    primary = false,
                    enabled = connected,
                    palette = palette,
                ) {
                    onControl("stop_collab_group", group.groupId, null, null)
                    onDismiss()
                }
            }
            if (escalatedRev != null && group.status == "needs_you") {
                CollabActionButton(L10n.tr("强制通过审查"), primary = true, enabled = connected, palette = palette) {
                    onControl("approve_review_override", group.groupId, escalatedRev.nodeId, null)
                }
                CollabActionButton(L10n.tr("再跑一轮"), primary = false, enabled = connected, palette = palette) {
                    onControl("retry_collab_node", group.groupId, escalatedRev.nodeId, null)
                }
            }
            if (group.status == "running" || group.status == "needs_you") {
                CollabActionButton(L10n.tr("停止协作组"), primary = false, enabled = connected, palette = palette) {
                    onControl("stop_collab_group", group.groupId, null, null)
                }
            }
            if (group.status == "completed" || group.status == "failed" || group.status == "cancelled") {
                CollabActionButton(L10n.tr("合并并清理"), primary = true, enabled = connected, palette = palette) {
                    onControl("cleanup_collab_group", group.groupId, null, null)
                    onDismiss()
                }
            }
        }
    }
}

@Composable
private fun CollabActionButton(
    label: String,
    primary: Boolean,
    enabled: Boolean,
    palette: OrbisPalette,
    testTag: String? = null,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .defaultMinSize(minHeight = 48.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (primary) palette.accentSoft else palette.material.base)
            .border(1.dp, if (primary) palette.accent.copy(alpha = 0.55f) else palette.hairline, RoundedCornerShape(10.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp)
            .then(if (testTag != null) Modifier.testTag(testTag) else Modifier),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (primary) palette.accent else palette.ink,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}
