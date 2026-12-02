package com.orbising.orbis

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/** Design alignment: settings expose consequences before a transport-changing write. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DesignSettingsScreen(state: RemoteState, onBack: () -> Unit, root: Boolean,
    onOpenAgent: () -> Unit = {},
    model: RemoteViewModel? = null,
    onOpenResources: (() -> Unit)? = null) {
    var fallbackResourcesOpen by rememberSaveable { mutableStateOf(false) }
    var languageOpen by rememberSaveable { mutableStateOf(false) }
    var voiceOpen by remember { mutableStateOf(false) }
    var extensionsOpen by rememberSaveable { mutableStateOf(false) }
    var telemetryEnabled by remember(state.hostId) { mutableStateOf(false) }
    var telemetryStatus by remember(state.hostId) { mutableStateOf(L10n.tr("正在读取设置…")) }
    var telemetryAvailable by remember(state.hostId) { mutableStateOf(false) }
    var telemetryBusy by remember(state.hostId) { mutableStateOf(false) }
    val telemetryScope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    var voiceApiEnabled by remember { mutableStateOf(false) }
    LaunchedEffect(context) {
        try { voiceApiEnabled = VoiceCleanupApiStore(context).load() != null }
        catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { }
    }
    LaunchedEffect(model, state.hostId, state.connection) {
        if (model == null || !model.hasActiveRelayPairing()) {
            telemetryStatus = L10n.tr("配对 Relay 后可设置")
            telemetryAvailable = false
            return@LaunchedEffect
        }
        telemetryStatus = L10n.tr("正在读取设置…")
        try {
            val enabled = model.relayTelemetryConsent()
            telemetryAvailable = enabled != null
            if (enabled == null) telemetryStatus = L10n.tr("此 Relay 不支持遥测设置")
            else { telemetryEnabled = enabled; telemetryStatus = "" }
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) {
            telemetryAvailable = false
            telemetryStatus = L10n.tr("无法读取遥测设置")
        }
    }
    if (fallbackResourcesOpen) {
        ResourceManagerScreen(
            snapshot = state.hostResourceSnapshot,
            loading = state.hostResourcesLoading,
            actionBusy = state.hostResourceActionBusy,
            errorMessage = state.hostResourceError,
            connected = state.e2eReady && state.connection == RelayConnection.ONLINE,
            supported = state.supportsHostResources,
            onBack = { fallbackResourcesOpen = false },
            onRefresh = { model?.refreshHostResources() },
            onRunAction = { act -> model?.runHostResourceAction(act) },
            onDismissError = { model?.clearHostResourceError() },
            onOpenSession = { rid -> fallbackResourcesOpen = false; model?.selectRuntime(rid) },
        )
        return
    }
    Scaffold(containerColor = MaterialTheme.colorScheme.surface, topBar = {
        RemoteTopAppBar(title = { Text(L10n.tr("设置"), fontWeight = FontWeight.SemiBold) }, navigationIcon = {
            if (!root) NeumorphIconButton(onBack, OrbisSymbols.ArrowBack, L10n.tr("返回"))
        })
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(24.dp)) {
            SettingsGroup(L10n.tr("连接"), padding = 0.dp, spacing = 0.dp, tag = "settings-connection-group") {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(OrbisSymbols.Computer, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
                    Column(Modifier.weight(1f)) {
                        Text(state.hostName ?: L10n.tr("电脑"), style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(connectionMethodText(state),
                            style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val working = !state.e2eReady && state.connection != RelayConnection.OFFLINE
                        val color = if (state.e2eReady) LocalOrbisPalette.current.success else if (working) LocalOrbisPalette.current.warning else LocalOrbisPalette.current.danger
                        NeumorphStatusDot(color, working)
                        Text(if (state.e2eReady) L10n.tr("已连接") else if (working) L10n.tr("连接中") else L10n.tr("已断开"),
                            style = MaterialTheme.typography.labelMedium, color = color)
                    }
                }
                SettingsRow(L10n.tr("资源管理"), "", "settings-resources",
                    value = state.hostResourceSnapshot?.let { formatResourceBytes(it.summary.trackedBytes) } ?: "",
                    minHeight = 56.dp, onClick = { if (onOpenResources != null) onOpenResources() else fallbackResourcesOpen = true })
                }
            }
            SettingsGroup("Agent", padding = 8.dp, tag = "settings-agent-enablement") {
                SettingsRow("Agent", "", "settings-open-agent", onClick = onOpenAgent)
                if (mobileAgentExtensionsEnabled) {
                    SettingsRow(L10n.tr("Skill 与 MCP"), "", "settings-open-extensions", onClick = { extensionsOpen = true })
                }
            }
            SettingsGroup(L10n.tr("语音"), padding = 8.dp) {
                SettingsRow(L10n.tr("语音清理"), L10n.tr(if (voiceApiEnabled) "自定义模型 API" else "手机本地规则"),
                    "settings-voice-cleanup", onClick = { voiceOpen = true })
            }
            SettingsGroup(L10n.tr("隐私"), padding = 8.dp, tag = "settings-privacy-group") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        val telemetryTitle = L10n.tr("设备使用统计")
                        Text(telemetryTitle, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                        InlineInfoButton(
                            title = telemetryTitle,
                            message = L10n.tr("Relay 会汇总活跃设备数量，以了解有多少人在使用并规划服务器开支。开启后，Relay 还会统计此设备的收发流量、连接次数和时长。遥测不会收集聊天内容、文件内容或密码。"),
                            tag = "settings-device-telemetry-info",
                        )
                        Switch(
                            checked = telemetryEnabled,
                            enabled = telemetryAvailable && !telemetryBusy && model != null,
                            onCheckedChange = { requested ->
                                val currentModel = model
                                if (currentModel != null) {
                                    telemetryBusy = true
                                    telemetryScope.launch {
                                        try {
                                            val result = currentModel.setRelayTelemetryConsent(requested)
                                            if (result == null) {
                                                telemetryAvailable = false
                                                telemetryStatus = L10n.tr("此 Relay 不支持遥测设置")
                                            } else {
                                                telemetryEnabled = result
                                                telemetryStatus = ""
                                            }
                                        } catch (_: Exception) {
                                            telemetryStatus = L10n.tr("无法保存遥测设置")
                                        } finally { telemetryBusy = false }
                                    }
                                }
                            },
                            modifier = Modifier.testTag("settings-device-telemetry").semantics { contentDescription = telemetryTitle },
                        )
                    }
                    if (telemetryBusy || telemetryStatus.isNotEmpty()) {
                        Text(if (telemetryBusy) L10n.tr("正在保存设置…") else telemetryStatus,
                            style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            SettingsGroup(L10n.tr("外观")) { AppearancePicker() }
            SettingsGroup(L10n.tr("语言"), padding = 8.dp, tag = "settings-language-group") {
                SettingsRow(L10n.tr("语言"), if (AppLocalization.language == AppLanguage.Chinese) "简体中文" else "English",
                    "settings-language", onClick = { languageOpen = true })
            }
            SettingsGroup(L10n.tr("版本"), padding = 16.dp, spacing = 12.dp, tag = "settings-version-group") {
                val availableUpdate = AppUpdateController.availableUpdate
                val checking = AppUpdateController.checking
                val currentVersionText = "v${AppUpdateController.currentVersionName.removePrefix("v")}"
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(L10n.tr("当前版本"), style = MaterialTheme.typography.titleMedium)
                        val subtitle = when {
                            availableUpdate != null -> L10n.tr("发现新版本 {0}", availableUpdate.versionTag)
                            checking -> L10n.tr("正在检查更新…")
                            AppUpdateController.manualNotice == AppUpdateManualNotice.UpToDate -> L10n.tr("已是最新版本")
                            AppUpdateController.manualNotice == AppUpdateManualNotice.CheckFailed -> L10n.tr("无法检查更新，请稍后重试")
                            else -> ""
                        }
                        if (subtitle.isNotEmpty()) {
                            val subColor = when {
                                availableUpdate != null -> LocalOrbisPalette.current.warning
                                AppUpdateController.manualNotice == AppUpdateManualNotice.CheckFailed -> MaterialTheme.colorScheme.error
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            }
                            Text(subtitle, style = MaterialTheme.typography.labelMedium, color = subColor)
                        }
                    }
                    Text(
                        currentVersionText,
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (availableUpdate != null) {
                    NeumorphActionButton(
                        onClick = { AppUpdateController.startUpdate(context) },
                        text = L10n.tr("立即更新"),
                        icon = Icons.Rounded.Download,
                        enabled = AppUpdateController.phase == AppUpdateUiPhase.Idle,
                        modifier = Modifier.fillMaxWidth().testTag("settings-update-app"),
                    )
                }
                NeumorphTextButton(
                    text = if (checking) L10n.tr("正在检查更新…") else L10n.tr("检查更新"),
                    onClick = { AppUpdateController.checkManual(context) },
                    icon = Icons.Rounded.Refresh,
                    enabled = !checking,
                    modifier = Modifier.fillMaxWidth().testTag("settings-check-updates"),
                )
            }
        }
    }
    if (voiceOpen && model != null) VoiceCleanupSettings(model, onDismiss = { voiceOpen = false }) {
        voiceApiEnabled = it; voiceOpen = false
    }
    if (mobileAgentExtensionsEnabled && extensionsOpen && model != null) AgentExtensionsSheet(state, model) { extensionsOpen = false }
    if (languageOpen) OrbisChoiceSheet(title = L10n.tr("语言"), onDismiss = { languageOpen = false }) {
        AppLanguage.entries.forEach { choice ->
            val label = when (choice) { AppLanguage.System -> L10n.tr("跟随手机"); AppLanguage.Chinese -> "简体中文"; AppLanguage.English -> "English" }
            ChoiceRow(label, "", AppLocalization.preference == choice, "language-${choice.key}", dismissOnSelect = true) {
                AppLocalization.select(choice); languageOpen = false
            }
        }
    }
}

@Composable
internal fun SettingsGroup(title: String, padding: androidx.compose.ui.unit.Dp = 16.dp,
    spacing: androidx.compose.ui.unit.Dp = 12.dp, tag: String = "", content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(title, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        NeumorphSurface(Modifier.fillMaxWidth().testTag(tag), shape = RoundedCornerShape(24.dp), contentPadding = padding) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing), content = content)
        }
    }
}

@Composable
private fun SettingsRow(title: String, sub: String, tag: String, value: String? = null,
    minHeight: androidx.compose.ui.unit.Dp = 48.dp, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = minHeight).testTag(tag).orbisKeyboardFocus().clickable(
        interactionSource = remember { MutableInteractionSource() }, indication = null, role = Role.Button, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            if (sub.isNotEmpty()) Text(sub, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        value?.let { Text(it, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
            maxLines = 1, softWrap = false) }
        Icon(OrbisSymbols.ChevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(20.dp))
    }
}

@Composable
internal fun ChoiceRow(title: String, sub: String, selected: Boolean, tag: String,
    dismissOnSelect: Boolean = false, trailingContent: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val commit = LocalModalCommit.current
    NeumorphSurface(Modifier.fillMaxWidth().testTag(tag).semantics { this.selected = selected },
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised, shape = RoundedCornerShape(16.dp),
        shadowScale = 0.4f, onClick = { if (dismissOnSelect && commit != null) commit(onClick) else onClick() }) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                if (selected) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
            }
                Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.titleMedium,
                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                if (sub.isNotEmpty()) Text(sub, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            trailingContent?.invoke()
        }
    }
}

@Composable
internal fun AppearancePicker() {
    val systemDark = isSystemInDarkTheme()
    val actualDark = AppAppearance.mode.resolve(systemDark)
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            listOf(false, true).forEach { dark ->
                val selected = AppAppearance.mode == if (dark) OrbisAppearanceMode.Dark else OrbisAppearanceMode.Light
                val preview = orbisPalette(dark, AppAppearance.material)
                Column(Modifier.weight(1f).testTag("appearance-${if (dark) "dark" else "light"}")
                    .orbisKeyboardFocus().clickable(interactionSource = remember { MutableInteractionSource() }, indication = null,
                        role = Role.RadioButton) { AppAppearance.selectMode(if (dark) OrbisAppearanceMode.Dark else OrbisAppearanceMode.Light) }
                    .semantics { this.selected = selected }, horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    NeumorphSurface(Modifier.fillMaxWidth().height(120.dp), shape = RoundedCornerShape(16.dp),
                        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised, shadowScale = 0.4f, contentPadding = 8.dp) {
                        Canvas(Modifier.fillMaxSize().clip(RoundedCornerShape(8.dp)).background(preview.material.base)) {
                            val unitX = size.width / 100
                            val unitY = size.height / 100
                            val unit = minOf(unitX, unitY)
                            fun slab(x: Float, y: Float, w: Float, h: Float, color: Color) = drawRoundRect(color,
                                Offset(x * unitX, y * unitY), Size(w * unitX, h * unitY), CornerRadius(4 * unit))
                            slab(8f, 10f, 36f, 5f, preview.muted)
                            listOf(24f, 51f).forEachIndexed { index, y ->
                                slab(9f, y + 1f, 84f, 23f, preview.material.darkShadow.copy(alpha = 0.22f))
                                slab(8f, y, 84f, 23f, preview.material.lift)
                                drawCircle(if (index == 0) preview.success else preview.faint,
                                    3.5f * unit, Offset(15 * unitX, (y + 10) * unitY))
                                slab(23f, y + 6f, 49f, 3f, preview.muted)
                                slab(23f, y + 13f, 31f, 3f, preview.faint)
                            }
                            slab(8f, 80f, 84f, 15f, preview.material.darkShadow.copy(alpha = 0.24f))
                            slab(9f, 82f, 82f, 13f, preview.material.base)
                            drawCircle(preview.accent, 4.5f * unit, Offset(84 * unitX, 88 * unitY))
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                            AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                            if (selected) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
                        }
                        Text(if (dark) L10n.tr("深色") else L10n.tr("浅色"),
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal, style = MaterialTheme.typography.labelMedium)
                    }
                }
            }
        }
        val systemSelected = AppAppearance.mode == OrbisAppearanceMode.System
        NeumorphSurface(Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("appearance-system")
            .orbisKeyboardFocus().semantics { this.selected = systemSelected; role = Role.RadioButton },
            shape = RoundedCornerShape(16.dp), style = if (systemSelected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.4f, onClick = { AppAppearance.selectMode(OrbisAppearanceMode.System) }) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(OrbisSymbols.Settings, null, Modifier.size(20.dp), tint = if (systemSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
            Text(L10n.tr("跟随系统"), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium,
                color = if (systemSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
            if (systemSelected) Icon(OrbisSymbols.Check, L10n.tr("当前选择"), Modifier.size(18.dp), tint = MaterialTheme.colorScheme.primary)
        }
        }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(L10n.tr("材质"), Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            OrbisMaterial.entries.forEach { material ->
                val selected = AppAppearance.material == material
                val p = orbisPalette(actualDark, material)
                Row(Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp).testTag("appearance-material-${material.name.lowercase()}")
                    .orbisKeyboardFocus().clickable(interactionSource = remember { MutableInteractionSource() }, indication = null,
                        role = Role.RadioButton) { AppAppearance.selectMaterial(material) }
                    .semantics { this.selected = selected }, verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CompositionLocalProvider(LocalNeumorphColors provides p.material, LocalOrbisSurface provides null) {
                        NeumorphSurface(Modifier.size(36.dp), shape = CircleShape,
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised, shadowScale = 0.4f) {
                            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                Box(Modifier.size(12.dp).background(p.accent, CircleShape))
                            }
                        }
                    }
                    Text(if (material == OrbisMaterial.Mist) L10n.tr("雾蓝") else L10n.tr("灰绿"),
                        style = MaterialTheme.typography.labelMedium,
                        color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}
