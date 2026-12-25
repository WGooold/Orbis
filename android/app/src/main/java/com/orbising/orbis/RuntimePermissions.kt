package com.orbising.orbis

import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import com.orbising.orbis.OrbisActionIcon as Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable

/** Raw backend facts retained for compatibility and diagnostics only. */
@Serializable
data class RuntimePermissions(
    val sandbox: String,
    val approvalPolicy: String,
    val reviewer: String? = null,
    val networkAccess: Boolean? = null,
    val writableRoots: List<String>? = null,
    val readableRoots: List<String>? = null,
    val profile: String? = null,
    val problem: String? = null,
)

@Serializable
data class RuntimePermissionManagement(
    val summary: String,
    val details: String,
    val tone: String,
    val settings: List<RuntimePermissionSetting>,
)

@Serializable
data class RuntimePermissionSetting(
    val id: String,
    val label: String,
    val currentValue: String? = null,
    val disabledReason: String? = null,
    val options: List<RuntimePermissionOption>,
)

@Serializable
data class RuntimePermissionOption(
    val value: String,
    val label: String,
    val description: String? = null,
)

@Composable
internal fun RuntimePermissionsStatus(
    permissionManagement: RuntimePermissionManagement?,
    connected: Boolean = true,
    idle: Boolean = true,
    commandResults: Map<String, CommandResult> = emptyMap(),
    onApply: (String, String) -> String? = { _, _ -> null },
    modifier: Modifier = Modifier,
) {
    var expanded by rememberSaveable { mutableStateOf(false) }
    var selectedSettingId by rememberSaveable { mutableStateOf<String?>(null) }
    var selectedValue by rememberSaveable { mutableStateOf<String?>(null) }
    var pendingId by remember { mutableStateOf<String?>(null) }
    var feedback by rememberSaveable { mutableStateOf<String?>(null) }
    val available = permissionManagement?.settings.orEmpty()
    val setting = available.find { it.id == selectedSettingId } ?: available.firstOrNull()
    val current = setting?.currentValue
    val canEdit = connected && pendingId == null && setting?.disabledReason == null
    LaunchedEffect(setting?.id) {
        selectedSettingId = setting?.id
        selectedValue = null
        feedback = null
    }
    LaunchedEffect(pendingId, commandResults[pendingId]) {
        val result = commandResults[pendingId] ?: return@LaunchedEffect
        if (result.status == "pending") return@LaunchedEffect
        feedback = if (result.ok) L10n.tr("已应用到当前会话") else result.error ?: L10n.tr("设置未确认，请检查当前权限后重试")
        pendingId = null
        if (result.ok) {
            selectedValue = null
            expanded = false
        }
    }
    LaunchedEffect(pendingId, connected) {
        val requestId = pendingId ?: return@LaunchedEffect
        if (!connected) {
            pendingId = null
            feedback = L10n.tr("连接已断开，权限设置尚未确认；重新连接后请检查当前权限")
            return@LaunchedEffect
        }
        delay(75_000)
        if (pendingId == requestId) {
            pendingId = null
            feedback = L10n.tr("等待电脑确认已超过 75 秒，权限设置尚未确认；请检查当前权限后再决定是否重试")
        }
    }
    val label = permissionManagement?.summary?.let { L10n.hostSummary(it) } ?: L10n.tr("电脑端管理")
    val icon = when (permissionManagement?.tone) {
        "problem" -> OrbisSymbols.Error
        "full" -> Icons.Rounded.LockOpen
        "restricted" -> OrbisSymbols.Shield
        null -> OrbisSymbols.Computer
        else -> Icons.Rounded.HelpOutline
    }
    val tint = if (permissionManagement?.tone == "problem") MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant
    var glyphActivation by remember { mutableStateOf(0) }
    Row(
        modifier = modifier.clip(RoundedCornerShape(12.dp))
            .orbisKeyboardFocus().clickable(role = Role.Button, onClickLabel = L10n.tr("查看权限与审批设置")) { glyphActivation++; expanded = true }
            .semantics { contentDescription = L10n.tr("当前会话权限"); stateDescription = label }
            .heightIn(min = 32.dp).padding(horizontal = 8.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(icon, contentDescription = null, modifier = Modifier.size(16.dp).actionGlyphMotion(glyphActivation), tint = tint)
        Text(label, modifier = Modifier.weight(1f, fill = false), style = MaterialTheme.typography.labelMedium,
            color = tint, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Icon(OrbisSymbols.ChevronRight, contentDescription = null, modifier = Modifier.size(14.dp).actionGlyphMotion(glyphActivation), tint = tint)
    }
    if (expanded) SessionControlDialog(L10n.tr("当前会话权限"), onClose = { expanded = false }) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(label, Modifier.weight(1f), style = MaterialTheme.typography.labelLarge, color = tint)
            InlineInfoButton(permissionManagement?.details?.let(L10n::hostText)
                ?: L10n.tr("当前会话未提供权限管理信息，请在电脑端查看和管理权限"), L10n.tr("当前会话权限"), "permission-info")
        }
        PermissionSettingChoices(available, setting?.id, available.mapNotNull { item ->
            (if (item.id == setting?.id) selectedValue ?: item.currentValue else item.currentValue)?.let { item.id to it }
        }.toMap(), available.mapNotNull { item -> item.currentValue?.let { item.id to it } }.toMap(),
            enabled = connected && pendingId == null, modifier = Modifier.weight(1f),
            onCategory = { selectedSettingId = it; selectedValue = null; feedback = null },
            onSelect = { _, value -> selectedValue = value; feedback = null })
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!connected) Text(L10n.tr("已断开"), color = MaterialTheme.colorScheme.error)
            feedback?.let {
                if (it == L10n.tr("已应用到当前会话")) Text(it)
                else StatusWithInfo(L10n.tr("设置未确认"), it, error = true)
            }
            if (setting != null) NeumorphTextButton(
                if (pendingId != null) L10n.tr("正在应用，等待电脑确认…") else L10n.tr("应用到当前会话"), filled = true,
                modifier = Modifier.fillMaxWidth(),
                maxLines = Int.MAX_VALUE,
                enabled = canEdit && selectedValue != null && selectedValue != current && setting.options.any { it.value == selectedValue },
                onClick = {
                    pendingId = onApply(setting.id, selectedValue!!)
                    feedback = if (pendingId == null) L10n.tr("设置未发送，请检查连接后重试") else null
                },
            )
        }
    }
}

/** S54 / SC78: shared by draft and live permissions; only the option body scrolls. */
@Composable
internal fun PermissionSettingChoices(
    settings: List<RuntimePermissionSetting>, selectedId: String?, values: Map<String, String>,
    currentValues: Map<String, String>, enabled: Boolean, modifier: Modifier = Modifier,
    onCategory: (String) -> Unit, onSelect: (String, String) -> Unit,
) {
    val setting = settings.find { it.id == selectedId } ?: settings.firstOrNull()
    Column(modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            settings.forEach { item ->
                NeumorphTextButton(L10n.hostText(item.label), filled = item.id == setting?.id, enabled = enabled,
                    dismissOnClick = false, modifier = Modifier.testTag("permission-tab-${item.id}"), onClick = { onCategory(item.id) })
            }
        }
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (setting == null) Text(L10n.tr("电脑端管理"), style = MaterialTheme.typography.labelMedium)
            val reason = setting?.disabledReason ?: if (setting?.id == "network" && values["sandbox"] == "dangerFullAccess")
                L10n.tr("完全访问模式允许联网，无法单独限制网络；请先选择只读或工作区可写。") else null
            if (reason != null) StatusWithInfo(L10n.tr("当前不可修改"), L10n.hostText(reason))
            setting?.options?.forEach { option ->
                val chosen = values[setting.id] == option.value
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    NeumorphSurface(Modifier.weight(1f).testTag("permission-option-${setting.id}-${option.value}")
                        .semantics { selected = chosen }, shape = RemoteUi.ControlShape,
                        style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                        enabled = enabled && reason == null, onClick = { onSelect(setting.id, option.value) }, contentInset = 12.dp) {
                        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                                AgentIconRecess(Modifier.fillMaxSize(), androidx.compose.foundation.shape.CircleShape)
                                if (chosen) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, androidx.compose.foundation.shape.CircleShape))
                            }
                            Text(L10n.hostText(option.label), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium,
                                color = if (chosen) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                            if (currentValues[setting.id] == option.value) Text(L10n.tr("当前"), style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    option.description?.takeIf { it.isNotBlank() }?.let {
                        InlineInfoButton(L10n.hostText(it), L10n.hostText(option.label))
                    }
                }
            }
        }
    }
}
