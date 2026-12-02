package com.orbising.orbis

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

internal data class ExtensionTargetMeta(val id: String, val label: String)

internal val MANAGED_EXTENSION_TARGETS = listOf(
    ExtensionTargetMeta("claude", "Claude Code"),
    ExtensionTargetMeta("codex", "Codex"),
    ExtensionTargetMeta("dsh", "DeepSeek"),
    ExtensionTargetMeta("pi", "Pi"),
    ExtensionTargetMeta("opencode", "OpenCode"),
    ExtensionTargetMeta("kimiCode", "Kimi Code"),
    ExtensionTargetMeta("hermes", "Hermes"),
    ExtensionTargetMeta("agy", "Antigravity"),
)

internal data class ExtensionTargetsSummary(
    val enabledTargets: List<String>,
    val hasAttention: Boolean,
)

internal fun summarizeExtensionTargets(bindings: List<AgentExtensionBinding>): ExtensionTargetsSummary {
    val byTarget = bindings.associateBy { it.target }
    val enabled = MANAGED_EXTENSION_TARGETS.mapNotNull { meta ->
        val binding = byTarget[meta.id]
        if (binding?.enabled == true) meta.id else null
    }
    val hasAttention = bindings.any {
        it.enabled && it.state in setOf("drifted", "conflict", "unsupported")
    }
    return ExtensionTargetsSummary(enabledTargets = enabled, hasAttention = hasAttention)
}

internal fun filterAndOrderMcpItems(
    items: List<AgentMcpItem>,
    showBuiltin: Boolean,
    query: String,
    targetFilter: String,
): List<AgentMcpItem> {
    val q = query.trim().lowercase()
    val filtered = items.filter { item ->
        (showBuiltin || item.origin != "builtin") &&
            (q.isEmpty() ||
                item.name.lowercase().contains(q) ||
                item.endpointSummary.lowercase().contains(q) ||
                item.transport.lowercase().contains(q) ||
                (item.description?.lowercase()?.contains(q) == true) ||
                item.envKeys.any { it.lowercase().contains(q) } ||
                item.headerKeys.any { it.lowercase().contains(q) })
    }
    if (targetFilter.isEmpty()) return filtered
    val (enabled, disabled) = filtered.partition { item ->
        item.targets.any { it.target == targetFilter && it.enabled }
    }
    return enabled + disabled
}

internal fun filterAndOrderSkillItems(
    items: List<AgentSkillItem>,
    showBuiltin: Boolean,
    query: String,
    targetFilter: String,
): List<AgentSkillItem> {
    val q = query.trim().lowercase()
    val filtered = items.filter { item ->
        (showBuiltin || item.origin != "builtin") &&
            (q.isEmpty() ||
                item.name.lowercase().contains(q) ||
                item.directory.lowercase().contains(q) ||
                (item.description?.lowercase()?.contains(q) == true))
    }
    if (targetFilter.isEmpty()) return filtered
    val (enabled, disabled) = filtered.partition { item ->
        item.targets.any { it.target == targetFilter && it.enabled }
    }
    return enabled + disabled
}

internal fun filterAndGroupUnmanagedItems(
    items: List<AgentUnmanagedExtension>,
    showBuiltin: Boolean,
    query: String,
    targetFilter: String,
): Pair<List<AgentUnmanagedExtension>, List<AgentUnmanagedExtension>> {
    val q = query.trim().lowercase()
    val filtered = items.filter { item ->
        (showBuiltin || item.origin != "builtin") &&
            (targetFilter.isEmpty() || item.target == targetFilter) &&
            (q.isEmpty() ||
                item.name.lowercase().contains(q) ||
                item.id.lowercase().contains(q) ||
                item.target.lowercase().contains(q) ||
                item.kind.lowercase().contains(q) ||
                (item.description?.lowercase()?.contains(q) == true))
    }
    val (builtin, thirdParty) = filtered.partition { it.origin == "builtin" }
    return thirdParty to builtin
}

private fun extensionTargetLabel(target: String): String =
    if (target == "openclaw") "OpenClaw"
    else MANAGED_EXTENSION_TARGETS.firstOrNull { it.id == target }?.label ?: target

@Composable
private fun extensionSyncColor(state: String): Color {
    val palette = LocalOrbisPalette.current
    return when (state) {
        "synced" -> palette.success
        "drifted", "conflict", "unsupported" -> palette.warning
        "remote_skipped", "target_missing" -> MaterialTheme.colorScheme.onSurfaceVariant
        else -> palette.faint
    }
}

private fun extensionSyncLabel(state: String): String = when (state) {
    "synced" -> L10n.tr("已同步")
    "disabled" -> L10n.tr("未启用")
    "drifted" -> L10n.tr("待同步")
    "conflict" -> L10n.tr("存在冲突")
    "target_missing" -> L10n.tr("目录未就绪")
    "remote_skipped" -> L10n.tr("远程跳过")
    "unsupported" -> L10n.tr("不支持")
    else -> state
}

@Composable
private fun ExtensionOriginBadge(origin: String) {
    val builtin = origin == "builtin"
    val palette = LocalOrbisPalette.current
    val fg = if (builtin) palette.warning else MaterialTheme.colorScheme.onSurfaceVariant
    val bg = (if (builtin) palette.warning else MaterialTheme.colorScheme.primary).copy(alpha = 0.14f)
    Box(
        Modifier.background(bg, CircleShape).padding(horizontal = 8.dp, vertical = 3.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            L10n.tr(if (builtin) "Agent 自带" else "第三方导入"),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = fg,
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AgentExtensionsSheet(
    state: RemoteState,
    model: RemoteViewModel? = null,
    onRefresh: () -> Unit = { model?.refreshAgentExtensions(state.hostId) },
    onToggleMcp: (String, String, Boolean) -> Unit = { serverId, target, enabled ->
        model?.toggleExtensionMcp(state.hostId, serverId, target, enabled)
    },
    onToggleSkill: (String, String, Boolean) -> Unit = { skillId, target, enabled ->
        model?.toggleExtensionSkill(state.hostId, skillId, target, enabled)
    },
    onResync: () -> Unit = { model?.resyncAgentExtensions(state.hostId, null) },
    onDismiss: () -> Unit,
) {
    val hostId = state.hostId
    val connected = hostId != null && state.e2eReady && state.connection == RelayConnection.ONLINE
    val ext = state.agentExtensions
    val snap = ext.snapshot
    val busy = !connected || !ext.available || ext.requestId != null
    var tab by rememberSaveable { mutableIntStateOf(0) }
    var targetFilter by rememberSaveable { mutableStateOf("") }
    var showBuiltin by rememberSaveable { mutableStateOf(false) }
    var searchQuery by rememberSaveable { mutableStateOf("") }
    var expandedKeysRaw by rememberSaveable { mutableStateOf("") }

    val expandedKeys = remember(expandedKeysRaw) {
        expandedKeysRaw.split("\n").filter { it.isNotEmpty() }.toSet()
    }
    fun toggleExpanded(key: String) {
        val next = if (key in expandedKeys) expandedKeys - key else expandedKeys + key
        expandedKeysRaw = next.joinToString("\n")
    }

    LaunchedEffect(hostId, connected, ext.available) {
        if (connected && ext.available && snap == null && ext.requestId == null) {
            onRefresh()
        }
    }

    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.92f) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(bottom = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    L10n.tr("Skill 与 MCP"),
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (connected && ext.available) {
                    InlineInfoButton(
                        message = L10n.tr("新建、编辑与导入请在电脑上的 Orbis 中操作。选定单个 Agent 可进入单点快速开关模式。"),
                        title = L10n.tr("Skill 与 MCP"),
                        tag = "extensions-info",
                    )
                }
                if (snap != null && snap.driftedCount > 0) {
                    NeumorphTextButton(
                        text = L10n.tr("重新同步"),
                        onClick = onResync,
                        enabled = !busy,
                        icon = OrbisSymbols.Sync,
                        dismissOnClick = false,
                        modifier = Modifier.testTag("extensions-resync"),
                    )
                }
                NeumorphIconButton(
                    onClick = onRefresh,
                    icon = OrbisSymbols.Refresh,
                    contentDescription = L10n.tr("刷新"),
                    enabled = connected && ext.available && ext.requestId == null,
                    modifier = Modifier.testTag("extensions-refresh"),
                )
            }

            if (!connected) {
                Text(
                    L10n.tr("等待电脑连接"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = LocalOrbisPalette.current.warning,
                )
            } else if (!ext.available) {
                Text(
                    L10n.tr("请更新电脑上的 Orbis 以管理 Skill 与 MCP"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                val mcpRows = filterAndOrderMcpItems(snap?.mcpServers.orEmpty(), showBuiltin, searchQuery, targetFilter)
                val skillRows = filterAndOrderSkillItems(snap?.skills.orEmpty(), showBuiltin, searchQuery, targetFilter)
                val (unmanagedUser, unmanagedBuiltin) = filterAndGroupUnmanagedItems(
                    snap?.unmanaged.orEmpty(), showBuiltin, searchQuery, targetFilter,
                )
                val unmanagedTotal = unmanagedUser.size + unmanagedBuiltin.size
                val builtinCount = snap?.builtinCount ?: 0

                ext.notice?.let { msg ->
                    Text(
                        L10n.hostText(msg),
                        style = MaterialTheme.typography.labelMedium,
                        color = LocalOrbisPalette.current.warning,
                        modifier = Modifier.padding(bottom = 8.dp).testTag("extensions-notice"),
                    )
                }

                // 3-tab segmented switcher
                Row(
                    Modifier.fillMaxWidth().padding(bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val tabs = listOf(
                        "MCP (${mcpRows.size})",
                        "Skill (${skillRows.size})",
                        "${L10n.tr("未纳管")} ($unmanagedTotal)",
                    )
                    tabs.forEachIndexed { idx, label ->
                        val selected = tab == idx
                        NeumorphSurface(
                            Modifier.weight(1f).heightIn(min = 48.dp).testTag("extensions-tab-$idx")
                                .semantics { this.selected = selected },
                            shape = RoundedCornerShape(12.dp),
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.4f,
                            onClick = { tab = idx },
                        ) {
                            Box(Modifier.fillMaxWidth().padding(vertical = 10.dp), contentAlignment = Alignment.Center) {
                                Text(
                                    label,
                                    style = MaterialTheme.typography.labelLarge,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }

                // Search input + separated origin filter (显示自带)
                Row(
                    Modifier.fillMaxWidth().padding(bottom = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    NeumorphTextField(
                        value = searchQuery,
                        onValueChange = { searchQuery = it },
                        modifier = Modifier.weight(1f).testTag("extensions-search"),
                        placeholder = {
                            Text(
                                L10n.tr("搜索 Skill 或 MCP"),
                                style = MaterialTheme.typography.bodyMedium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        },
                        leadingIcon = {
                            Icon(
                                OrbisSymbols.Search,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                        trailingIcon = if (searchQuery.isNotEmpty()) {
                            {
                                NeumorphIconButton(
                                    onClick = { searchQuery = "" },
                                    icon = OrbisSymbols.Close,
                                    contentDescription = L10n.tr("清除搜索"),
                                    size = 28.dp,
                                )
                            }
                        } else null,
                        singleLine = true,
                        textStyle = MaterialTheme.typography.bodyMedium,
                    )
                    if (builtinCount > 0 || showBuiltin) {
                        val builtinLabel = if (builtinCount > 0) {
                            L10n.tr("显示自带 ({0})", builtinCount.toString())
                        } else {
                            L10n.tr("显示自带")
                        }
                        ExtensionFilterChip(
                            label = builtinLabel,
                            agentKind = null,
                            selected = showBuiltin,
                            tag = "extensions-filter-builtin",
                        ) { showBuiltin = !showBuiltin }
                    }
                }

                // Target Agent filter strip (Mode A: 全部目标 vs Mode B: 单个 Agent 快速开关)
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = 10.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ExtensionFilterChip(
                        label = L10n.tr("全部目标"),
                        agentKind = null,
                        selected = targetFilter.isEmpty(),
                        tag = "extensions-filter-all",
                    ) { targetFilter = "" }
                    MANAGED_EXTENSION_TARGETS.forEach { target ->
                        ExtensionFilterChip(
                            label = target.label,
                            agentKind = target.id,
                            selected = targetFilter == target.id,
                            tag = "extensions-filter-agent-${target.id}",
                        ) {
                            targetFilter = if (targetFilter == target.id) "" else target.id
                        }
                    }
                }

                // Mode B subtle header strip when a specific Agent is selected
                if (targetFilter.isNotEmpty() && tab != 2 && snap != null) {
                    val enabledInMode = when (tab) {
                        0 -> mcpRows.count { m -> m.targets.any { it.target == targetFilter && it.enabled } }
                        else -> skillRows.count { s -> s.targets.any { it.target == targetFilter && it.enabled } }
                    }
                    val totalInMode = if (tab == 0) mcpRows.size else skillRows.size
                    Row(
                        Modifier.fillMaxWidth().padding(bottom = 8.dp).testTag("extensions-single-agent-banner"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        knownAgentBrand(targetFilter)?.let { AgentIcon(it, Modifier.size(16.dp)) }
                        Text(
                            L10n.tr("快速开关：{0}（{1}/{2}）", extensionTargetLabel(targetFilter), enabledInMode.toString(), totalInMode.toString()),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.primary,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            L10n.tr("返回全部"),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier
                                .clickable { targetFilter = "" }
                                .padding(horizontal = 6.dp, vertical = 4.dp),
                        )
                    }
                }

                if (ext.requestId != null && snap == null) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else if (snap != null) {
                    Column(
                        Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        when (tab) {
                            0 -> {
                                if (mcpRows.isEmpty()) {
                                    Text(
                                        L10n.tr("没有可显示的 MCP 服务"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                } else mcpRows.forEach { item ->
                                    if (targetFilter.isEmpty()) {
                                        val key = "mcp:${item.id}"
                                        McpSummaryExpandableCard(
                                            item = item,
                                            expanded = key in expandedKeys,
                                            busy = busy,
                                            onToggleExpand = { toggleExpanded(key) },
                                            onToggleTarget = { targetId, next -> onToggleMcp(item.id, targetId, next) },
                                        )
                                    } else {
                                        McpQuickToggleRow(
                                            item = item,
                                            targetId = targetFilter,
                                            busy = busy,
                                            onToggle = { next -> onToggleMcp(item.id, targetFilter, next) },
                                        )
                                    }
                                }
                            }
                            1 -> {
                                if (skillRows.isEmpty()) {
                                    Text(
                                        L10n.tr("没有可显示的 Skill"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                } else skillRows.forEach { item ->
                                    if (targetFilter.isEmpty()) {
                                        val key = "skill:${item.id}"
                                        SkillSummaryExpandableCard(
                                            item = item,
                                            expanded = key in expandedKeys,
                                            busy = busy,
                                            onToggleExpand = { toggleExpanded(key) },
                                            onToggleTarget = { targetId, next -> onToggleSkill(item.id, targetId, next) },
                                        )
                                    } else {
                                        SkillQuickToggleRow(
                                            item = item,
                                            targetId = targetFilter,
                                            busy = busy,
                                            onToggle = { next -> onToggleSkill(item.id, targetFilter, next) },
                                        )
                                    }
                                }
                            }
                            else -> {
                                if (unmanagedTotal == 0) {
                                    Text(
                                        L10n.tr("没有发现未纳管的原生配置条目"),
                                        style = MaterialTheme.typography.bodyMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                } else {
                                    val showGroupHeaders = unmanagedUser.isNotEmpty() && unmanagedBuiltin.isNotEmpty()
                                    if (unmanagedUser.isNotEmpty()) {
                                        if (showGroupHeaders) {
                                            Text(
                                                L10n.tr("第三方导入 ({0})", unmanagedUser.size.toString()),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                modifier = Modifier.padding(top = 2.dp),
                                            )
                                        }
                                        unmanagedUser.forEach { UnmanagedExtensionRow(it) }
                                    }
                                    if (unmanagedBuiltin.isNotEmpty()) {
                                        if (showGroupHeaders) {
                                            Text(
                                                L10n.tr("Agent 自带 ({0})", unmanagedBuiltin.size.toString()),
                                                style = MaterialTheme.typography.labelMedium,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                modifier = Modifier.padding(top = 6.dp),
                                            )
                                        }
                                        unmanagedBuiltin.forEach { UnmanagedExtensionRow(it) }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun McpSummaryExpandableCard(
    item: AgentMcpItem,
    expanded: Boolean,
    busy: Boolean,
    onToggleExpand: () -> Unit,
    onToggleTarget: (String, Boolean) -> Unit,
) {
    val isBuiltin = item.origin == "builtin"
    val summary = remember(item.targets) { summarizeExtensionTargets(item.targets) }
    val chevronRotation by animateFloatAsState(if (expanded) 90f else 0f, label = "mcpChevron")
    val subtitle = item.description?.takeIf { it.isNotBlank() } ?: item.endpointSummary
    val keySummary = remember(item.envKeys, item.headerKeys) {
        buildList {
            if (item.envKeys.isNotEmpty()) add("ENV: ${item.envKeys.joinToString(", ")}")
            if (item.headerKeys.isNotEmpty()) add("Header: ${item.headerKeys.joinToString(", ")}")
        }.joinToString("  ")
    }

    NeumorphSurface(
        Modifier.fillMaxWidth().testTag("mobile-mcp-${item.id}"),
        shape = RoundedCornerShape(16.dp),
        contentPadding = 12.dp,
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .testTag("mobile-mcp-${item.id}-header")
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = onToggleExpand,
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            item.name,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (isBuiltin) ExtensionOriginBadge(item.origin)
                        Text(
                            item.transport.uppercase(),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                EnabledAgentMiniCluster(summary)
                Icon(
                    OrbisSymbols.ChevronRight,
                    contentDescription = L10n.tr(if (expanded) "收起" else "展开"),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp).rotate(chevronRotation),
                )
            }

            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Column(
                    Modifier.fillMaxWidth().padding(top = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ExtensionOriginBadge(item.origin)
                        Text(
                            item.endpointSummary,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (keySummary.isNotEmpty()) {
                        Text(
                            keySummary,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    item.description?.takeIf { it.isNotBlank() }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        MANAGED_EXTENSION_TARGETS.forEach { target ->
                            val binding = item.targets.firstOrNull { it.target == target.id }
                            val on = binding?.enabled == true
                            val st = binding?.state ?: "disabled"
                            ExtensionTargetListRow(
                                targetId = target.id,
                                label = target.label,
                                enabled = !busy && !isBuiltin,
                                checked = on,
                                syncState = st,
                                tag = "mobile-mcp-${item.id}-chip-${target.id}",
                                onClick = { onToggleTarget(target.id, !on) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SkillSummaryExpandableCard(
    item: AgentSkillItem,
    expanded: Boolean,
    busy: Boolean,
    onToggleExpand: () -> Unit,
    onToggleTarget: (String, Boolean) -> Unit,
) {
    val isBuiltin = item.origin == "builtin"
    val summary = remember(item.targets) { summarizeExtensionTargets(item.targets) }
    val chevronRotation by animateFloatAsState(if (expanded) 90f else 0f, label = "skillChevron")
    val subtitle = item.description?.takeIf { it.isNotBlank() } ?: "~/.agents/skills/${item.directory}"

    NeumorphSurface(
        Modifier.fillMaxWidth().testTag("mobile-skill-${item.id}"),
        shape = RoundedCornerShape(16.dp),
        contentPadding = 12.dp,
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .testTag("mobile-skill-${item.id}-header")
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = onToggleExpand,
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            item.name,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (isBuiltin) ExtensionOriginBadge(item.origin)
                    }
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                EnabledAgentMiniCluster(summary)
                Icon(
                    OrbisSymbols.ChevronRight,
                    contentDescription = L10n.tr(if (expanded) "收起" else "展开"),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(18.dp).rotate(chevronRotation),
                )
            }

            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Column(
                    Modifier.fillMaxWidth().padding(top = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.5f))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        ExtensionOriginBadge(item.origin)
                        Text(
                            "~/.agents/skills/${item.directory}",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    item.description?.takeIf { it.isNotBlank() }?.let {
                        Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        MANAGED_EXTENSION_TARGETS.forEach { target ->
                            val binding = item.targets.firstOrNull { it.target == target.id }
                            val on = binding?.enabled == true
                            val st = binding?.state ?: "disabled"
                            ExtensionTargetListRow(
                                targetId = target.id,
                                label = target.label,
                                enabled = !busy && !isBuiltin,
                                checked = on,
                                syncState = st,
                                tag = "mobile-skill-${item.id}-chip-${target.id}",
                                onClick = { onToggleTarget(target.id, !on) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun McpQuickToggleRow(
    item: AgentMcpItem,
    targetId: String,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    val isBuiltin = item.origin == "builtin"
    val binding = item.targets.firstOrNull { it.target == targetId }
    val checked = binding?.enabled == true
    val syncState = binding?.state ?: "disabled"
    val subtitle = item.description?.takeIf { it.isNotBlank() } ?: item.endpointSummary
    QuickToggleCard(
        cardTag = "mobile-mcp-${item.id}",
        toggleTag = "mobile-mcp-${item.id}-chip-$targetId",
        title = item.name,
        subtitle = subtitle,
        isBuiltin = isBuiltin,
        extraTag = item.transport.uppercase(),
        checked = checked,
        syncState = syncState,
        enabled = !busy && !isBuiltin,
        onToggle = { onToggle(!checked) },
    )
}

@Composable
private fun SkillQuickToggleRow(
    item: AgentSkillItem,
    targetId: String,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
) {
    val isBuiltin = item.origin == "builtin"
    val binding = item.targets.firstOrNull { it.target == targetId }
    val checked = binding?.enabled == true
    val syncState = binding?.state ?: "disabled"
    val subtitle = item.description?.takeIf { it.isNotBlank() } ?: "~/.agents/skills/${item.directory}"
    QuickToggleCard(
        cardTag = "mobile-skill-${item.id}",
        toggleTag = "mobile-skill-${item.id}-chip-$targetId",
        title = item.name,
        subtitle = subtitle,
        isBuiltin = isBuiltin,
        extraTag = null,
        checked = checked,
        syncState = syncState,
        enabled = !busy && !isBuiltin,
        onToggle = { onToggle(!checked) },
    )
}

@Composable
private fun QuickToggleCard(
    cardTag: String,
    toggleTag: String,
    title: String,
    subtitle: String,
    isBuiltin: Boolean,
    extraTag: String?,
    checked: Boolean,
    syncState: String,
    enabled: Boolean,
    onToggle: () -> Unit,
) {
    val dotColor = extensionSyncColor(syncState)
    NeumorphSurface(
        Modifier.fillMaxWidth().testTag(cardTag),
        shape = RoundedCornerShape(16.dp),
        contentPadding = 12.dp,
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (isBuiltin) ExtensionOriginBadge("builtin")
                    if (!extraTag.isNullOrEmpty()) {
                        Text(extraTag, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (syncState != "synced" && syncState != "disabled") {
                        Box(Modifier.size(6.dp).background(dotColor, CircleShape))
                        Text(extensionSyncLabel(syncState), style = MaterialTheme.typography.labelSmall, color = dotColor)
                    }
                }
            }
            ExtensionTogglePill(
                checked = checked,
                enabled = enabled,
                tag = toggleTag,
                onClick = onToggle,
            )
        }
    }
}

@Composable
private fun EnabledAgentMiniCluster(summary: ExtensionTargetsSummary) {
    val palette = LocalOrbisPalette.current
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (summary.enabledTargets.isEmpty()) {
            Text(
                L10n.tr("未启用"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        } else {
            summary.enabledTargets.take(4).forEach { targetId ->
                knownAgentBrand(targetId)?.let { brand ->
                    AgentIcon(brand, Modifier.size(16.dp))
                }
            }
            val extra = summary.enabledTargets.size - 4
            if (extra > 0) {
                Text(
                    "+$extra",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (summary.hasAttention) {
                Box(Modifier.size(6.dp).background(palette.warning, CircleShape))
            }
        }
    }
}

@Composable
private fun ExtensionTargetListRow(
    targetId: String,
    label: String,
    enabled: Boolean,
    checked: Boolean,
    syncState: String,
    tag: String,
    onClick: () -> Unit,
) {
    val dotColor = extensionSyncColor(syncState)
    NeumorphSurface(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .testTag(tag)
            .semantics { this.selected = checked }
            .clickable(
                enabled = enabled,
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                role = Role.Checkbox,
                onClick = onClick,
            ),
        shape = RoundedCornerShape(12.dp),
        style = if (checked) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.3f,
        enabled = enabled,
    ) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            knownAgentBrand(targetId)?.let { brand ->
                AgentIcon(
                    brand,
                    Modifier.size(18.dp),
                    tintOverride = if (checked) null else LocalOrbisPalette.current.faint,
                )
            }
            Text(
                label,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Normal,
                color = if (checked) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (syncState != "synced" && syncState != "disabled") {
                Box(Modifier.size(6.dp).background(dotColor, CircleShape))
                Text(extensionSyncLabel(syncState), style = MaterialTheme.typography.labelSmall, color = dotColor)
            } else {
                Box(Modifier.size(6.dp).background(dotColor, CircleShape))
            }
            ExtensionSwitchVisual(checked = checked, enabled = enabled)
        }
    }
}

@Composable
private fun ExtensionTogglePill(
    checked: Boolean,
    enabled: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    Box(
        Modifier
            .heightIn(min = 48.dp)
            .widthIn(min = 56.dp)
            .testTag(tag)
            .semantics { this.selected = checked }
            .clickable(
                enabled = enabled,
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                role = Role.Switch,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        ExtensionSwitchVisual(checked = checked, enabled = enabled)
    }
}

@Composable
private fun ExtensionSwitchVisual(checked: Boolean, enabled: Boolean) {
    val palette = LocalOrbisPalette.current
    val trackColor = when {
        !enabled -> palette.faint.copy(alpha = 0.25f)
        checked -> MaterialTheme.colorScheme.primary
        else -> palette.faint.copy(alpha = 0.45f)
    }
    Box(
        Modifier
            .width(44.dp)
            .height(26.dp)
            .background(trackColor, CircleShape)
            .padding(3.dp),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart,
    ) {
        Box(
            Modifier
                .size(20.dp)
                .background(
                    if (enabled) MaterialTheme.colorScheme.surface else MaterialTheme.colorScheme.surface.copy(alpha = 0.6f),
                    CircleShape,
                ),
        )
    }
}

@Composable
private fun UnmanagedExtensionRow(u: AgentUnmanagedExtension) {
    val isBuiltin = u.origin == "builtin"
    NeumorphSurface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp), contentPadding = 12.dp) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            knownAgentBrand(u.target)?.let { AgentIcon(it, Modifier.size(20.dp)) }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(u.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    if (isBuiltin) ExtensionOriginBadge(u.origin)
                }
                Text(
                    "${if (u.kind == "mcp") "MCP" else "Skill"}  ${extensionTargetLabel(u.target)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                L10n.tr(if (isBuiltin) "内置只读" else "电脑端管理"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}

@Composable
private fun ExtensionFilterChip(label: String, agentKind: String?, selected: Boolean, tag: String = "", onClick: () -> Unit) {
    NeumorphSurface(
        Modifier.heightIn(min = 48.dp)
            .let { if (tag.isNotEmpty()) it.testTag(tag) else it }
            .semantics { this.selected = selected },
        shape = RoundedCornerShape(12.dp),
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
        shadowScale = 0.35f,
        onClick = onClick,
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            agentKind?.let { knownAgentBrand(it)?.let { brand -> AgentIcon(brand, Modifier.size(16.dp)) } }
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
