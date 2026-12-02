package com.orbising.orbis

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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

private data class ExtensionTargetMeta(val id: String, val label: String)

private val MANAGED_EXTENSION_TARGETS = listOf(
    ExtensionTargetMeta("claude", "Claude Code"),
    ExtensionTargetMeta("codex", "Codex"),
    ExtensionTargetMeta("dsh", "DeepSeek"),
    ExtensionTargetMeta("pi", "Pi"),
    ExtensionTargetMeta("opencode", "OpenCode"),
    ExtensionTargetMeta("kimiCode", "Kimi Code"),
    ExtensionTargetMeta("hermes", "Hermes"),
    ExtensionTargetMeta("agy", "Antigravity"),
)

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

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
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
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(L10n.tr("Skill 与 MCP"), Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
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
                Text(L10n.tr("等待电脑连接"), style = MaterialTheme.typography.bodyMedium, color = LocalOrbisPalette.current.warning)
            } else if (!ext.available) {
                Text(L10n.tr("请更新电脑上的 Orbis 以管理 Skill 与 MCP"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                val visibleMcp = snap?.mcpServers.orEmpty().filter { showBuiltin || it.origin != "builtin" }
                val visibleSkills = snap?.skills.orEmpty().filter { showBuiltin || it.origin != "builtin" }
                val visibleUnmanaged = snap?.unmanaged.orEmpty().filter { showBuiltin || it.origin != "builtin" }
                val builtinCount = snap?.builtinCount ?: 0

                Text(
                    L10n.tr("新建、编辑与导入请在电脑上的 Orbis 中操作"),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(bottom = 8.dp),
                )
                ext.notice?.let { msg ->
                    Text(
                        L10n.hostText(msg),
                        style = MaterialTheme.typography.labelMedium,
                        color = LocalOrbisPalette.current.warning,
                        modifier = Modifier.padding(bottom = 8.dp).testTag("extensions-notice"),
                    )
                }
                Row(Modifier.fillMaxWidth().padding(bottom = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    val tabs = listOf(
                        "MCP (${visibleMcp.size})",
                        "Skill (${visibleSkills.size})",
                        "${L10n.tr("未纳管")} (${visibleUnmanaged.size})",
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

                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = 12.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    ExtensionFilterChip(L10n.tr("全部目标"), null, targetFilter.isEmpty()) { targetFilter = "" }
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
                    MANAGED_EXTENSION_TARGETS.forEach { target ->
                        ExtensionFilterChip(target.label, target.id, targetFilter == target.id) {
                            targetFilter = if (targetFilter == target.id) "" else target.id
                        }
                    }
                }

                if (ext.requestId != null && snap == null) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else if (snap != null) {
                    Column(
                        Modifier.fillMaxWidth().weight(1f, fill = false).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        when (tab) {
                            0 -> {
                                val rows = visibleMcp.filter { m ->
                                    targetFilter.isEmpty() || m.targets.any { it.target == targetFilter && it.enabled }
                                }
                                if (rows.isEmpty()) {
                                    Text(L10n.tr("没有可显示的 MCP 服务"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                } else rows.forEach { item ->
                                    val isBuiltin = item.origin == "builtin"
                                    NeumorphSurface(Modifier.fillMaxWidth().testTag("mobile-mcp-${item.id}"), shape = RoundedCornerShape(16.dp), contentPadding = 14.dp) {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                Text(item.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                ExtensionOriginBadge(item.origin)
                                                Text(item.transport.uppercase(), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                                            }
                                            Text(item.endpointSummary, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            val keySummary = buildList {
                                                if (item.envKeys.isNotEmpty()) add("ENV: ${item.envKeys.joinToString(", ")}")
                                                if (item.headerKeys.isNotEmpty()) add("Header: ${item.headerKeys.joinToString(", ")}")
                                            }.joinToString("  ")
                                            if (keySummary.isNotEmpty()) {
                                                Text(keySummary, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            }
                                            item.description?.takeIf { it.isNotBlank() }?.let {
                                                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                            }
                                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                                MANAGED_EXTENSION_TARGETS.forEach { target ->
                                                    val binding = item.targets.firstOrNull { it.target == target.id }
                                                    val on = binding?.enabled == true
                                                    val st = binding?.state ?: "disabled"
                                                    ExtensionTargetToggleChip(
                                                        targetId = target.id,
                                                        label = target.label,
                                                        enabled = !busy && !isBuiltin,
                                                        checked = on,
                                                        syncState = st,
                                                        tag = "mobile-mcp-${item.id}-chip-${target.id}",
                                                        onClick = { onToggleMcp(item.id, target.id, !on) },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            1 -> {
                                val rows = visibleSkills.filter { s ->
                                    targetFilter.isEmpty() || s.targets.any { it.target == targetFilter && it.enabled }
                                }
                                if (rows.isEmpty()) {
                                    Text(L10n.tr("没有可显示的 Skill"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                } else rows.forEach { item ->
                                    val isBuiltin = item.origin == "builtin"
                                    NeumorphSurface(Modifier.fillMaxWidth().testTag("mobile-skill-${item.id}"), shape = RoundedCornerShape(16.dp), contentPadding = 14.dp) {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                Text(item.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                ExtensionOriginBadge(item.origin)
                                            }
                                            Text("~/.agents/skills/${item.directory}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                            item.description?.takeIf { it.isNotBlank() }?.let {
                                                Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                            }
                                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                                MANAGED_EXTENSION_TARGETS.forEach { target ->
                                                    val binding = item.targets.firstOrNull { it.target == target.id }
                                                    val on = binding?.enabled == true
                                                    val st = binding?.state ?: "disabled"
                                                    ExtensionTargetToggleChip(
                                                        targetId = target.id,
                                                        label = target.label,
                                                        enabled = !busy && !isBuiltin,
                                                        checked = on,
                                                        syncState = st,
                                                        tag = "mobile-skill-${item.id}-chip-${target.id}",
                                                        onClick = { onToggleSkill(item.id, target.id, !on) },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            else -> {
                                val rows = visibleUnmanaged.filter { targetFilter.isEmpty() || it.target == targetFilter }
                                if (rows.isEmpty()) {
                                    Text(L10n.tr("没有发现未纳管的原生配置条目"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                } else rows.forEach { u ->
                                    val isBuiltin = u.origin == "builtin"
                                    NeumorphSurface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp), contentPadding = 14.dp) {
                                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                            knownAgentBrand(u.target)?.let { AgentIcon(it, Modifier.size(20.dp)) }
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                                    Text(u.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                                    ExtensionOriginBadge(u.origin)
                                                }
                                                Text("${if (u.kind == "mcp") "MCP" else "Skill"}  ${extensionTargetLabel(u.target)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                            }
                                            Text(L10n.tr(if (isBuiltin) "内置只读" else "电脑端管理"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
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

@Composable
private fun ExtensionTargetToggleChip(
    targetId: String,
    label: String,
    enabled: Boolean,
    checked: Boolean,
    syncState: String,
    tag: String = "",
    onClick: () -> Unit,
) {
    val dotColor = extensionSyncColor(syncState)
    NeumorphSurface(
        Modifier.heightIn(min = 48.dp)
            .let { if (tag.isNotEmpty()) it.testTag(tag) else it }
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
        shadowScale = 0.35f,
        enabled = enabled,
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            knownAgentBrand(targetId)?.let { brand ->
                AgentIcon(brand, Modifier.size(16.dp), tintOverride = if (checked) null else LocalOrbisPalette.current.faint)
            }
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (checked) FontWeight.SemiBold else FontWeight.Normal,
                color = if (checked) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Box(Modifier.size(6.dp).background(dotColor, CircleShape))
            if (syncState != "synced" && syncState != "disabled") {
                Text(extensionSyncLabel(syncState), style = MaterialTheme.typography.labelSmall, color = dotColor)
            }
        }
    }
}
