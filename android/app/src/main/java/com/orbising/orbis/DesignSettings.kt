package com.orbising.orbis

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

/** Design alignment: settings share one card inset, typography scale, and neumorphic controls. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
@Suppress("UNUSED_PARAMETER")
internal fun DesignSettingsScreen(state: RemoteState, onBack: () -> Unit, root: Boolean,
    onOpenAgent: () -> Unit = {},
    model: RemoteViewModel? = null,
    onOpenResources: (() -> Unit)? = null,
    onOpenRemoteDesktop: (() -> Unit)? = null) {
    var fallbackResourcesOpen by rememberSaveable { mutableStateOf(false) }
    var fallbackRemoteDesktopOpen by rememberSaveable { mutableStateOf(false) }
    var languageOpen by rememberSaveable { mutableStateOf(false) }
    var telemetryEnabled by remember(state.hostId) { mutableStateOf(false) }
    var telemetryStatus by remember(state.hostId) { mutableStateOf(L10n.tr("正在读取设置…")) }
    var telemetryAvailable by remember(state.hostId) { mutableStateOf(false) }
    var telemetryBusy by remember(state.hostId) { mutableStateOf(false) }
    val telemetryScope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    val desktopController = remember(model, state.hostId) { model?.remoteDesktopFor(state.hostId) }
    val desktopUi = desktopController?.uiState?.collectAsState()?.value
    val notificationPermissionLauncher = androidx.activity.compose.rememberLauncherForActivityResult(
        androidx.activity.result.contract.ActivityResultContracts.RequestPermission(),
    ) { _ -> }
    var voiceInputOpen by rememberSaveable { mutableStateOf(false) }
    var voiceInputSummary by remember { mutableStateOf(OrbisCloudVoiceStore.currentStatusSummary(context)) }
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
    if (fallbackRemoteDesktopOpen) {
        RemoteDesktopScreen(
            state = state,
            controller = model?.remoteDesktopFor(state.hostId),
            onBack = { fallbackRemoteDesktopOpen = false },
            onFeedback = { msg -> model?.showShortFeedback(msg, "remote-desktop:${java.util.UUID.randomUUID()}") },
        )
        return
    }
    Scaffold(containerColor = MaterialTheme.colorScheme.surface, topBar = {
        RemoteTopAppBar(title = { Text(L10n.tr("设置"), style = MaterialTheme.typography.titleLarge) }, navigationIcon = {
            if (!root) NeumorphIconButton(onBack, OrbisSymbols.ArrowBack, L10n.tr("返回"))
        })
    }) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).cloudRhythm(CloudPlacement.Settings).verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            val palette = LocalOrbisPalette.current
            val rowTitleStyle = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium)
            if (state.supportsHostBot && state.botSnapshot?.enabled != false) {
                SettingsGroup(L10n.tr("工作模式"), padding = 16.dp, tag = "settings-app-mode-group") {
                    OrbisAppModeSwitcher()
                }
            }
            SettingsListGroup(L10n.tr("连接"), tag = "settings-connection-group") {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        OrbisSymbols.Computer,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            state.hostName ?: L10n.tr("电脑"),
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            connectionMethodText(state),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    val working = !state.e2eReady && state.connection != RelayConnection.OFFLINE
                    val color = if (state.e2eReady) LocalOrbisPalette.current.success
                        else if (working) LocalOrbisPalette.current.warning
                        else LocalOrbisPalette.current.danger
                    val label = if (state.e2eReady) L10n.tr("已连接")
                        else if (working) L10n.tr("连接中")
                        else L10n.tr("已断开")
                    SettingsStatusPill(label = label, color = color, working = working)
                }
                SettingsRowDivider()
                SettingsRow(
                    title = L10n.tr("资源管理"),
                    icon = Icons.Rounded.Memory,
                    tag = "settings-resources",
                    value = state.hostResourceSnapshot?.let { formatResourceBytes(it.summary.trackedBytes) },
                    onClick = { if (onOpenResources != null) onOpenResources() else fallbackResourcesOpen = true },
                )
                if (state.canOpenRemoteDesktop) {
                    SettingsRowDivider()
                    SettingsRow(
                        title = L10n.tr("远程桌面"),
                        icon = OrbisSymbols.RemoteDesktop,
                        tag = "settings-remote-desktop",
                        onClick = { if (onOpenRemoteDesktop != null) onOpenRemoteDesktop() else fallbackRemoteDesktopOpen = true },
                    )
                }
                if (state.supportsDesktopNotifications && desktopController != null) {
                    SettingsRowDivider()
                    val desktopNotifTitle = L10n.tr("电脑通知推送")
                    val desktopNotifChecked = desktopUi?.desktopNotificationsEnabled ?: true
                    val macAccessibilityDenied = desktopNotifChecked &&
                        desktopUi?.hostState?.platform == "darwin" &&
                        desktopUi.hostState.permissions.accessibility == "denied"
                    val desktopNotifHint = if (macAccessibilityDenied) {
                        L10n.tr("需在电脑系统设置中授予辅助功能权限")
                    } else {
                        L10n.tr("捕获电脑系统通知并实时推送到此手机")
                    }
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            Icons.Rounded.NotificationsNone,
                            contentDescription = null,
                            tint = palette.accent,
                            modifier = Modifier.size(18.dp),
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(
                                desktopNotifTitle,
                                style = rowTitleStyle,
                            )
                            Text(
                                desktopNotifHint,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (macAccessibilityDenied) LocalOrbisPalette.current.warning
                                    else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        NeumorphSwitch(
                            checked = desktopNotifChecked,
                            enabled = state.e2eReady && state.connection != RelayConnection.OFFLINE,
                            onCheckedChange = { requested ->
                                if (
                                    requested &&
                                    android.os.Build.VERSION.SDK_INT >= 33 &&
                                    androidx.core.content.ContextCompat.checkSelfPermission(
                                        context,
                                        android.Manifest.permission.POST_NOTIFICATIONS,
                                    ) != android.content.pm.PackageManager.PERMISSION_GRANTED
                                ) {
                                    notificationPermissionLauncher.launch(
                                        android.Manifest.permission.POST_NOTIFICATIONS,
                                    )
                                }
                                desktopController.setDesktopNotificationsEnabled(requested)
                            },
                            modifier = Modifier
                                .testTag("settings-desktop-notifications")
                                .semantics { contentDescription = desktopNotifTitle },
                        )
                    }
                }
            }

            SettingsListGroup(L10n.tr("隐私"), tag = "settings-privacy-group") {
                val telemetryTitle = L10n.tr("设备使用统计")
                val statusText = if (telemetryBusy) L10n.tr("正在保存设置…") else telemetryStatus
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        Icons.Rounded.Shield,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(telemetryTitle, style = rowTitleStyle)
                        if (statusText.isNotEmpty()) {
                            Text(
                                statusText,
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    InlineInfoButton(
                        title = telemetryTitle,
                        message = L10n.tr("Relay 会汇总活跃设备数量，以了解有多少人在使用并规划服务器开支。开启后，Relay 还会统计此设备的收发流量、连接次数和时长。遥测不会收集聊天内容、文件内容或密码。"),
                        tag = "settings-device-telemetry-info",
                    )
                    NeumorphSwitch(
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
            }

            SettingsGroup(L10n.tr("外观")) { AppearancePicker() }

            SettingsGroup(L10n.tr("云纹"), padding = 16.dp, tag = "settings-cloud-style-group") { CloudStyleSettingsSection() }

            SettingsListGroup(L10n.tr("对话"), tag = "settings-conversation-group") {
                val showToolOutputTitle = L10n.tr("显示思考与工具调用")
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        OrbisSymbols.Tune,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        showToolOutputTitle,
                        Modifier.weight(1f),
                        style = rowTitleStyle,
                    )
                    NeumorphSwitch(
                        checked = AppChatPreferences.showToolOutput,
                        onCheckedChange = { AppChatPreferences.setShowToolOutput(it) },
                        modifier = Modifier.testTag("settings-show-tool-output").semantics { contentDescription = showToolOutputTitle },
                    )
                }
                SettingsRowDivider()
                val showPromptSuggestionsTitle = L10n.tr("输入提示")
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Text(
                        showPromptSuggestionsTitle,
                        Modifier.weight(1f),
                        style = rowTitleStyle,
                    )
                    NeumorphSwitch(
                        checked = AppChatPreferences.showPromptSuggestions,
                        onCheckedChange = { AppChatPreferences.setShowPromptSuggestions(it) },
                        modifier = Modifier
                            .testTag("settings-show-prompt-suggestions")
                            .semantics { contentDescription = showPromptSuggestionsTitle },
                    )
                }
                SettingsRowDivider()
                SettingsRow(
                    title = L10n.tr("语音输入"),
                    icon = Icons.Rounded.Mic,
                    tag = "settings-voice-input",
                    value = voiceInputSummary,
                    onClick = { voiceInputOpen = true },
                )
            }

            SettingsListGroup(L10n.tr("语言"), tag = "settings-language-group") {
                val languageLabel = when (AppLocalization.preference) {
                    AppLanguage.System -> L10n.tr("跟随手机")
                    AppLanguage.Chinese -> "简体中文"
                    AppLanguage.English -> "English"
                }
                SettingsRow(
                    title = L10n.tr("语言"),
                    icon = Icons.Rounded.Language,
                    tag = "settings-language",
                    value = languageLabel,
                    onClick = { languageOpen = true },
                )
            }

            SettingsListGroup(L10n.tr("版本"), tag = "settings-version-group") {
                val availableUpdate = AppUpdateController.availableUpdate
                val checking = AppUpdateController.checking
                val currentVersionText = "v${AppUpdateController.currentVersionName.removePrefix("v")}"
                val detailText = when {
                    availableUpdate != null -> "$currentVersionText → ${availableUpdate.versionTag}"
                    checking -> "$currentVersionText · ${L10n.tr("正在检查更新…")}"
                    AppUpdateController.manualNotice == AppUpdateManualNotice.UpToDate -> "$currentVersionText · ${L10n.tr("已是最新版本")}"
                    AppUpdateController.manualNotice == AppUpdateManualNotice.CheckFailed -> "$currentVersionText · ${L10n.tr("无法检查更新")}"
                    else -> currentVersionText
                }
                val detailColor = when {
                    availableUpdate != null -> LocalOrbisPalette.current.warning
                    AppUpdateController.manualNotice == AppUpdateManualNotice.CheckFailed -> MaterialTheme.colorScheme.error
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                }
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        Icons.Rounded.Verified,
                        contentDescription = null,
                        tint = palette.accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(L10n.tr("当前版本"), style = rowTitleStyle)
                        Text(
                            detailText,
                            style = MaterialTheme.typography.labelMedium,
                            color = detailColor,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (availableUpdate != null) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            NeumorphIconButton(
                                onClick = { AppUpdateController.checkManual(context) },
                                icon = Icons.Rounded.Refresh,
                                contentDescription = L10n.tr("检查更新"),
                                enabled = !checking,
                                compact = true,
                                modifier = Modifier.testTag("settings-check-updates"),
                            )
                            SettingsCompactActionPill(
                                text = L10n.tr("立即更新"),
                                icon = Icons.Rounded.Download,
                                accent = true,
                                enabled = AppUpdateController.phase == AppUpdateUiPhase.Idle,
                                tag = "settings-update-app",
                                onClick = { AppUpdateController.startUpdate(context) },
                            )
                        }
                    } else {
                        SettingsCompactActionPill(
                            text = if (checking) L10n.tr("检查中…") else L10n.tr("检查更新"),
                            icon = Icons.Rounded.Refresh,
                            accent = false,
                            enabled = !checking,
                            tag = "settings-check-updates",
                            onClick = { AppUpdateController.checkManual(context) },
                        )
                    }
                }
            }
        }
    }
    if (languageOpen) OrbisChoiceSheet(title = L10n.tr("语言"), onDismiss = { languageOpen = false }) {
        AppLanguage.entries.forEach { choice ->
            val label = when (choice) { AppLanguage.System -> L10n.tr("跟随手机"); AppLanguage.Chinese -> "简体中文"; AppLanguage.English -> "English" }
            ChoiceRow(label, "", AppLocalization.preference == choice, "language-${choice.key}", dismissOnSelect = true) {
                AppLocalization.select(choice); languageOpen = false
            }
        }
    }
    if (voiceInputOpen) {
        OrbisCloudVoiceSettingsSheet(
            onSaved = { voiceInputSummary = OrbisCloudVoiceStore.currentStatusSummary(context) },
            onDismiss = { voiceInputOpen = false },
        )
    }
}

@Composable
private fun OrbisCloudVoiceSettingsSheet(
    onSaved: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = androidx.compose.ui.platform.LocalContext.current
    val initialStored = remember { OrbisCloudVoiceStore.load(context) }
    var config by remember { mutableStateOf(initialStored?.config ?: OrbisCloudVoiceConfig()) }
    var existingApiKey by remember { mutableStateOf(initialStored?.apiKey.orEmpty()) }
    var apiKeyDraft by remember { mutableStateOf("") }
    var statusError by remember { mutableStateOf<String?>(null) }

    OrbisChoiceSheet(title = L10n.tr("语音输入"), onDismiss = onDismiss) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = L10n.tr("默认采用系统语音识别与工作区代码词对齐（零费用、零本地模型体积）。自定义云语音使用独立密钥，绝不复用对话 Agent 凭据。"),
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            ChoiceRow(
                title = L10n.tr("系统免费识别"),
                sub = L10n.tr("本机或系统引擎 + 工作区文件名与分支自动对齐"),
                selected = !config.enabled,
                tag = "voice-settings-mode-system",
            ) {
                config = config.copy(enabled = false)
                statusError = null
            }

            ChoiceRow(
                title = L10n.tr("自定义云语音 API"),
                sub = L10n.tr("使用独立 BYOK 云端语音识别与口误改口消解"),
                selected = config.enabled,
                tag = "voice-settings-mode-cloud",
            ) {
                config = config.copy(enabled = true)
                statusError = null
            }

            if (config.enabled) {
                NeumorphSurface(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(18.dp),
                    shadowScale = 0.45f,
                    contentPadding = 14.dp,
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = L10n.tr("服务预设"),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OrbisCloudVoicePreset.entries.forEach { preset ->
                                val selected = config.preset == preset
                                NeumorphSurface(
                                    modifier = Modifier.testTag("voice-settings-preset-${preset.storageId}"),
                                    shape = RoundedCornerShape(14.dp),
                                    style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.35f,
                                    onClick = {
                                        config = config.withPreset(preset)
                                        statusError = null
                                    },
                                ) {
                                    Text(
                                        text = L10n.tr(preset.displayName),
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                        style = MaterialTheme.typography.labelMedium.copy(
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        ),
                                        color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                                    )
                                }
                            }
                        }

                        NeumorphTextField(
                            value = config.baseUrl,
                            onValueChange = { config = config.copy(baseUrl = it) },
                            modifier = Modifier.fillMaxWidth().testTag("voice-settings-base-url"),
                            label = { Text(L10n.tr("接口地址 (Base URL)")) },
                            placeholder = { Text("api.siliconflow.cn/v1") },
                            singleLine = true,
                        )

                        NeumorphTextField(
                            value = config.asrModel,
                            onValueChange = { config = config.copy(asrModel = it) },
                            modifier = Modifier.fillMaxWidth().testTag("voice-settings-asr-model"),
                            label = { Text(L10n.tr("语音模型 (ASR Model)")) },
                            placeholder = { Text("Qwen/Qwen3-ASR-1.7B") },
                            singleLine = true,
                        )

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "API Key",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (existingApiKey.isNotEmpty()) {
                                TextButton(
                                    onClick = {
                                        OrbisCloudVoiceStore.clear(context)
                                        existingApiKey = ""
                                        apiKeyDraft = ""
                                        config = config.copy(enabled = false)
                                        onSaved()
                                    },
                                    modifier = Modifier.testTag("voice-settings-clear-key"),
                                ) {
                                    Text(
                                        text = L10n.tr("清除已存密钥"),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.error,
                                    )
                                }
                            }
                        }

                        NeumorphTextField(
                            value = apiKeyDraft,
                            onValueChange = { apiKeyDraft = it },
                            modifier = Modifier.fillMaxWidth().testTag("voice-settings-api-key"),
                            placeholder = {
                                Text(
                                    if (existingApiKey.isEmpty()) L10n.tr("输入独立云语音 API Key")
                                    else L10n.tr("已保存（留空保持不变）"),
                                )
                            },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                        )

                        val correctionTitle = L10n.tr("智能口误改口消解")
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(correctionTitle, style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.SemiBold))
                                Text(
                                    text = L10n.tr("仅在说出“不对 / 哦不是 / 算了改成”时修正前半句口误"),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            NeumorphSwitch(
                                checked = config.smartSelfCorrection,
                                onCheckedChange = { config = config.copy(smartSelfCorrection = it) },
                                modifier = Modifier.testTag("voice-settings-self-correction"),
                            )
                        }

                        if (config.smartSelfCorrection) {
                            NeumorphTextField(
                                value = config.cleanupModel,
                                onValueChange = { config = config.copy(cleanupModel = it) },
                                modifier = Modifier.fillMaxWidth().testTag("voice-settings-cleanup-model"),
                                label = { Text(L10n.tr("口误消解模型 (可选)")) },
                                placeholder = { Text("Qwen/Qwen2.5-7B-Instruct") },
                                singleLine = true,
                            )
                        }
                    }
                }
            }

            if (!statusError.isNullOrEmpty()) {
                Text(
                    text = statusError!!,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.error,
                )
            }

            NeumorphSurface(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .testTag("voice-settings-save"),
                shape = RoundedCornerShape(16.dp),
                onClick = {
                    val resolvedKey = apiKeyDraft.trim().ifEmpty { existingApiKey.trim() }
                    var baseUrl = config.baseUrl.trim()
                    if (baseUrl.isNotEmpty() && !baseUrl.contains("://")) {
                        baseUrl = "https" + "://" + baseUrl
                    }
                    val normalized = config.copy(
                        baseUrl = baseUrl,
                        asrModel = config.asrModel.trim(),
                        cleanupModel = config.cleanupModel.trim(),
                    )
                    if (normalized.enabled) {
                        if (normalized.baseUrl.isEmpty() ||
                            OrbisCloudVoiceClient.resolveEndpointUrl(normalized.baseUrl, "/audio/transcriptions") == null
                        ) {
                            statusError = L10n.tr("请填写有效的 HTTPS 接口地址")
                            return@NeumorphSurface
                        }
                        if (normalized.asrModel.isEmpty()) {
                            statusError = L10n.tr("请填写语音模型名称")
                            return@NeumorphSurface
                        }
                        if (resolvedKey.isEmpty()) {
                            statusError = L10n.tr("请填写独立云语音 API Key")
                            return@NeumorphSurface
                        }
                    }
                    runCatching {
                        OrbisCloudVoiceStore.save(
                            context,
                            OrbisCloudVoiceStoredCredentials(config = normalized, apiKey = resolvedKey),
                        )
                    }.onSuccess {
                        statusError = null
                        onSaved()
                        onDismiss()
                    }.onFailure { err ->
                        statusError = err.message ?: L10n.tr("无法保存安全凭据，请解锁设备后重试。")
                    }
                },
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 52.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = L10n.tr("保存"),
                        style = MaterialTheme.typography.titleMedium,
                        color = MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }
    }
}

@Composable
private fun Modifier.porcelainSettingsRim(cornerRadius: Dp = 20.dp): Modifier {
    val palette = LocalOrbisPalette.current
    val dark = LocalOrbisDarkTheme.current
    return this.drawWithContent {
        drawContent()
        val strokePx = 0.75.dp.toPx()
        val half = strokePx / 2f
        val c = (cornerRadius.toPx() - half).coerceAtLeast(0f)
        if (size.width > strokePx * 2f && size.height > strokePx * 2f) {
            drawRoundRect(
                brush = Brush.linearGradient(
                    0f to palette.material.lightShadow.copy(alpha = if (dark) 0.34f else 0.80f),
                    0.55f to palette.hairline.copy(alpha = 0.48f),
                    1f to palette.material.darkShadow.copy(alpha = 0.22f),
                    start = Offset.Zero,
                    end = Offset(size.width, size.height),
                ),
                topLeft = Offset(half, half),
                size = Size(size.width - strokePx, size.height - strokePx),
                cornerRadius = CornerRadius(c, c),
                style = Stroke(width = strokePx),
            )
        }
    }
}

@Composable
private fun SettingsSectionTitle(title: String) {
    val isEnglish = AppLocalization.language == AppLanguage.English
    Text(
        title,
        style = MaterialTheme.typography.labelMedium.copy(
            fontWeight = FontWeight.SemiBold,
            letterSpacing = if (isEnglish) 0.25.sp else 0.sp,
        ),
        color = LocalOrbisPalette.current.muted,
        modifier = Modifier.padding(horizontal = 4.dp),
    )
}

@Composable
internal fun SettingsGroup(
    title: String,
    padding: androidx.compose.ui.unit.Dp = 16.dp,
    spacing: androidx.compose.ui.unit.Dp = 12.dp,
    tag: String = "",
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(20.dp)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionTitle(title)
        NeumorphSurface(
            Modifier.fillMaxWidth().porcelainSettingsRim(20.dp).testTag(tag),
            shape = shape,
            shadowScale = 0.45f,
            contentPadding = padding,
        ) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(spacing), content = content)
        }
    }
}

/** Standard list-row card: uniform 16dp horizontal inset and 8dp vertical inset around 48dp+ rows. */
@Composable
private fun SettingsListGroup(
    title: String,
    tag: String = "",
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(20.dp)
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionTitle(title)
        NeumorphSurface(
            Modifier.fillMaxWidth().porcelainSettingsRim(20.dp).testTag(tag),
            shape = shape,
            shadowScale = 0.45f,
            contentPadding = 0.dp,
        ) {
            Column(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                content = content,
            )
        }
    }
}

@Composable
private fun SettingsRowDivider() {
    Box(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp)
            .height(1.dp)
            .background(LocalOrbisPalette.current.hairline.copy(alpha = 0.52f)),
    )
}

/** Nested flat StatusPill inside a Settings card (surface-lift, 32dp height, radius-full). */
@Composable
private fun SettingsStatusPill(label: String, color: Color, working: Boolean) {
    NeumorphSurface(shape = CircleShape, shadowScale = 0.4f) {
        Row(
            Modifier.heightIn(min = 32.dp).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            NeumorphStatusDot(color, working)
            Text(label, style = MaterialTheme.typography.labelMedium, color = color, maxLines = 1, softWrap = false)
        }
    }
}

/** Compact trailing action pill for secondary settings rows (36dp capsule inside 48dp touch target). */
@Composable
private fun SettingsCompactActionPill(
    text: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    accent: Boolean,
    enabled: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val contentColor = when {
        !enabled -> LocalOrbisPalette.current.faint
        accent -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurface
    }
    Box(
        Modifier
            .heightIn(min = RemoteUi.TouchTarget)
            .testTag(tag)
            .orbisKeyboardFocus()
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                enabled = enabled,
                role = Role.Button,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        NeumorphSurface(
            shape = CircleShape,
            shadowScale = 0.4f,
            enabled = enabled,
        ) {
            Row(
                Modifier.heightIn(min = 36.dp).padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(icon, contentDescription = null, tint = contentColor, modifier = Modifier.size(15.dp))
                Text(
                    text,
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Medium),
                    color = contentColor,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

@Composable
private fun SettingsRow(
    title: String,
    sub: String = "",
    icon: ImageVector? = null,
    tag: String,
    value: String? = null,
    minHeight: androidx.compose.ui.unit.Dp = 48.dp,
    onClick: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    Row(
        Modifier.fillMaxWidth().heightIn(min = minHeight).testTag(tag).orbisKeyboardFocus().clickable(
            interactionSource = remember { MutableInteractionSource() },
            indication = null,
            role = Role.Button,
            onClick = onClick,
        ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (icon != null) {
            Icon(
                icon,
                contentDescription = null,
                tint = palette.accent,
                modifier = Modifier.size(18.dp),
            )
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (sub.isNotEmpty()) {
                Text(
                    sub,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (!value.isNullOrEmpty()) {
            Text(
                value,
                modifier = Modifier.widthIn(max = 112.dp),
                style = MaterialTheme.typography.labelMedium,
                color = palette.muted,
                maxLines = 1,
                softWrap = false,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Icon(
            OrbisSymbols.ChevronRight,
            contentDescription = null,
            tint = palette.muted,
            modifier = Modifier.size(17.dp),
        )
    }
}

@Composable
internal fun ChoiceRow(title: String, sub: String, selected: Boolean, tag: String,
    dismissOnSelect: Boolean = false, trailingContent: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    val commit = LocalModalCommit.current
    NeumorphSurface(Modifier.fillMaxWidth().testTag(tag).semantics { this.selected = selected },
        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised, shape = RoundedCornerShape(16.dp),
        shadowScale = 0.4f, onClick = { if (dismissOnSelect && commit != null) commit(onClick) else onClick() }) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                if (selected) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
            }
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    title,
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                )
                if (sub.isNotEmpty()) Text(sub, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            trailingContent?.invoke()
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AppearancePicker() {
    val systemDark = isSystemInDarkTheme()
    val actualDark = AppAppearance.mode.resolve(systemDark)
    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
            listOf(false, true).forEach { dark ->
                val selected = AppAppearance.mode == if (dark) OrbisAppearanceMode.Dark else OrbisAppearanceMode.Light
                val preview = orbisPalette(dark, AppAppearance.material)
                Column(
                    Modifier.weight(1f).testTag("appearance-${if (dark) "dark" else "light"}")
                        .orbisKeyboardFocus().clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            role = Role.RadioButton,
                        ) { AppAppearance.selectMode(if (dark) OrbisAppearanceMode.Dark else OrbisAppearanceMode.Light) }
                        .semantics { this.selected = selected },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    NeumorphSurface(
                        Modifier.fillMaxWidth().height(120.dp),
                        shape = RoundedCornerShape(16.dp),
                        style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                        shadowScale = 0.4f,
                        contentPadding = 8.dp,
                    ) {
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
                    Row(
                        Modifier.heightIn(min = 24.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                            AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                            if (selected) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
                        }
                        Text(
                            if (dark) L10n.tr("深色") else L10n.tr("浅色"),
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
            }
        }
        val systemSelected = AppAppearance.mode == OrbisAppearanceMode.System
        NeumorphSurface(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("appearance-system")
                .orbisKeyboardFocus().semantics { this.selected = systemSelected; role = Role.RadioButton },
            shape = RoundedCornerShape(16.dp),
            style = if (systemSelected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
            shadowScale = 0.4f,
            onClick = { AppAppearance.selectMode(OrbisAppearanceMode.System) },
        ) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                    AgentIconRecess(Modifier.fillMaxSize(), CircleShape)
                    if (systemSelected) Box(Modifier.size(10.dp).background(MaterialTheme.colorScheme.primary, CircleShape))
                }
                Text(
                    L10n.tr("跟随系统"),
                    Modifier.weight(1f),
                    style = MaterialTheme.typography.bodyLarge.copy(
                        fontWeight = if (systemSelected) FontWeight.SemiBold else FontWeight.Medium,
                    ),
                    color = if (systemSelected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                )
                if (systemSelected) {
                    Icon(
                        OrbisSymbols.Check,
                        contentDescription = L10n.tr("当前选择"),
                        modifier = Modifier.size(18.dp),
                        tint = MaterialTheme.colorScheme.primary,
                    )
                }
            }
        }
        // Wrap the swatches as a group before squeezing the heading into fragments.
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                L10n.tr("材质"),
                Modifier.align(Alignment.CenterVertically).padding(end = 12.dp),
                style = MaterialTheme.typography.bodyLarge.copy(fontWeight = FontWeight.Medium),
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                OrbisMaterial.entries.forEach { material ->
                    val selected = AppAppearance.material == material
                    val p = orbisPalette(actualDark, material)
                    Row(
                        Modifier.widthIn(min = 48.dp).heightIn(min = 48.dp)
                            .testTag("appearance-material-${material.name.lowercase()}")
                            .orbisKeyboardFocus().clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.RadioButton,
                            ) { AppAppearance.selectMaterial(material) }
                            .semantics { this.selected = selected },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CompositionLocalProvider(LocalNeumorphColors provides p.material, LocalOrbisSurface provides null) {
                            NeumorphSurface(
                                Modifier.size(28.dp),
                                shape = CircleShape,
                                style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                shadowScale = 0.4f,
                            ) {
                                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                                    Box(Modifier.size(10.dp).background(p.accent, CircleShape))
                                }
                            }
                        }
                        Text(
                            if (material == OrbisMaterial.Mist) L10n.tr("雾蓝") else L10n.tr("灰绿"),
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CloudStyleSettingsSection() {
    val style = LocalCloudStyle.current
    val dark = LocalOrbisDarkTheme.current
    val systemReduced = !android.animation.ValueAnimator.areAnimatorsEnabled()
    val palette = LocalOrbisPalette.current
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        // Palette swatches + reset action (FlowRow wraps Reset cleanly on narrow/large-type screens)
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                modifier = Modifier.align(Alignment.CenterVertically),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                CloudPalette.entries.forEach { choice ->
                    val selected = style.ink == choice
                    val label = when (choice) {
                        CloudPalette.Gold -> L10n.tr("黛金")
                        CloudPalette.China -> L10n.tr("青花")
                        CloudPalette.Cinnabar -> L10n.tr("朱砂")
                    }
                    val azure = CloudCards.color(CloudDye.Azure, choice, dark)
                    val blue = CloudCards.color(CloudDye.Blue, choice, dark)
                    val pale = CloudCards.color(CloudDye.Pale, choice, dark)
                    val rim = CloudCards.color(CloudDye.Rim, choice, dark)
                    Column(
                        Modifier.widthIn(min = 52.dp)
                            .testTag("cloud-ink-${choice.name.lowercase()}")
                            .orbisKeyboardFocus()
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.RadioButton,
                            ) { AppCloudStyle.update { it.selectingInk(choice) } }
                            .semantics { this.selected = selected },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        NeumorphSurface(
                            Modifier.size(46.dp),
                            shape = CircleShape,
                            style = if (selected) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                            shadowScale = 0.4f,
                        ) {
                            Box(Modifier.fillMaxSize().padding(3.dp).clip(CircleShape)) {
                                Canvas(Modifier.fillMaxSize()) {
                                    val sx = size.width / 100f
                                    val sy = size.height / 100f
                                    withTransform({ scale(sx, sy, Offset.Zero) }) {
                                        drawRect(azure, size = Size(100f, 100f))
                                        val upper = androidx.compose.ui.graphics.Path().apply {
                                            moveTo(-5f, 0f); lineTo(110f, 0f); lineTo(110f, 40f)
                                            cubicTo(48f, 19f, 37f, 86f, -5f, 65f); close()
                                        }
                                        drawPath(upper, blue)
                                        val lower = androidx.compose.ui.graphics.Path().apply {
                                            moveTo(-5f, 96f)
                                            cubicTo(30f, 68f, 70f, 100f, 103f, 51f)
                                            lineTo(103f, 100f); lineTo(-5f, 100f); close()
                                        }
                                        drawPath(lower, pale)
                                        withTransform({
                                            translate(-28f, 10f); scale(0.9f, 0.92f, Offset.Zero)
                                        }) {
                                            CloudArtwork.finial.drop(2).take(3).forEach { stroke ->
                                                val p = androidx.compose.ui.graphics.Path().apply {
                                                    val pts = stroke.points
                                                    moveTo(pts[0], pts[1])
                                                    for (i in 2 until pts.size step 6) {
                                                        cubicTo(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5])
                                                    }
                                                }
                                                drawPath(p, rim, style = androidx.compose.ui.graphics.drawscope.Stroke(
                                                    stroke.width * 1.15f,
                                                    cap = androidx.compose.ui.graphics.StrokeCap.Round,
                                                    join = androidx.compose.ui.graphics.StrokeJoin.Round,
                                                ))
                                            }
                                        }
                                    }
                                    if (selected) {
                                        drawCircle(
                                            palette.accent,
                                            radius = size.minDimension / 2f - 1.5.dp.toPx(),
                                            style = androidx.compose.ui.graphics.drawscope.Stroke(2.dp.toPx()),
                                        )
                                    }
                                }
                            }
                        }
                        Text(
                            label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
            val isDefault = style == CloudStyleSettings.Default
            Row(
                Modifier.align(Alignment.CenterVertically)
                    .heightIn(min = 40.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .testTag("cloud-style-reset")
                    .clickable(enabled = !isDefault, role = Role.Button) { AppCloudStyle.reset() }
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    Icons.Rounded.Refresh,
                    contentDescription = null,
                    modifier = Modifier.size(16.dp),
                    tint = if (isDefault) palette.faint else MaterialTheme.colorScheme.primary,
                )
                Text(
                    L10n.tr("重置"),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = if (isDefault) palette.faint else MaterialTheme.colorScheme.primary,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }

        // Finish segmented control: 釉彩 / 描线 / 浅刻
        NeumorphSurface(
            Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(15.dp),
            style = NeumorphStyle.Pressed,
            shadowScale = 0.45f,
        ) {
            Row(Modifier.fillMaxWidth().padding(4.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                CloudFinish.entries.forEach { choice ->
                    val selected = style.finish == choice
                    val label = when (choice) {
                        CloudFinish.Paint -> L10n.tr("釉彩")
                        CloudFinish.Line -> L10n.tr("描线")
                        CloudFinish.Relief -> L10n.tr("浅刻")
                    }
                    Box(
                        Modifier.weight(1f).heightIn(min = 38.dp)
                            .clip(RoundedCornerShape(11.dp))
                            .background(if (selected) palette.material.top else Color.Transparent)
                            .testTag("cloud-finish-${choice.name.lowercase()}")
                            .orbisKeyboardFocus()
                            .clickable(role = Role.RadioButton) { AppCloudStyle.update { it.selectingFinish(choice) } }
                            .semantics { this.selected = selected },
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            label,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            }
        }

        // Background pattern 4-column visual selector: 流岚 / 团云 / 暗锦 / 素底
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                L10n.tr("背景云纹"),
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            val threadColor = CloudCards.color(if (style.finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Thread, style.ink, dark)
            val giltColor = CloudCards.color(if (style.finish == CloudFinish.Relief) CloudDye.Sub else CloudDye.Gilt, style.ink, dark)
            val pearlColor = CloudCards.color(CloudDye.Pearl, style.ink, dark)
            val mistColor = CloudCards.color(CloudDye.Mist, style.ink, dark)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                CloudPattern.entries.forEach { choice ->
                    val selected = style.pattern == choice
                    val label = when (choice) {
                        CloudPattern.Breeze -> L10n.tr("流岚")
                        CloudPattern.Seal -> L10n.tr("团云")
                        CloudPattern.Weave -> L10n.tr("暗锦")
                        CloudPattern.Plain -> L10n.tr("素底")
                    }
                    Column(
                        Modifier.weight(1f)
                            .testTag("cloud-pattern-${choice.name.lowercase()}")
                            .orbisKeyboardFocus()
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                                role = Role.RadioButton,
                            ) { AppCloudStyle.update { it.selectingPattern(choice) } }
                            .semantics { this.selected = selected },
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        NeumorphSurface(
                            Modifier.fillMaxWidth().height(44.dp),
                            shape = RoundedCornerShape(12.dp),
                            style = if (selected) NeumorphStyle.Raised else NeumorphStyle.Pressed,
                            shadowScale = 0.4f,
                        ) {
                            Canvas(Modifier.fillMaxSize().clip(RoundedCornerShape(12.dp))) {
                                when (choice) {
                                    CloudPattern.Breeze -> {
                                        val s = minOf(size.width / 100f, size.height / 64f)
                                        withTransform({
                                            translate((size.width - 100f * s) / 2f, (size.height - 64f * s) / 2f)
                                            scale(s, s, Offset.Zero)
                                        }) {
                                            withTransform({
                                                translate(-18f, 3f); scale(0.78f, 0.78f, Offset.Zero)
                                            }) {
                                                CloudArtwork.finial.drop(2).take(3).forEach { stroke ->
                                                    val p = androidx.compose.ui.graphics.Path().apply {
                                                        val pts = stroke.points
                                                        moveTo(pts[0], pts[1])
                                                        for (i in 2 until pts.size step 6) {
                                                            cubicTo(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], pts[i + 4], pts[i + 5])
                                                        }
                                                    }
                                                    drawPath(p, threadColor, style = androidx.compose.ui.graphics.drawscope.Stroke(
                                                        stroke.width * 1.15f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                                }
                                            }
                                            val gold = androidx.compose.ui.graphics.Path().apply {
                                                moveTo(-3f, 59f); cubicTo(47f, 34f, 77f, 71f, 110f, 19f)
                                            }
                                            drawPath(gold, giltColor, style = androidx.compose.ui.graphics.drawscope.Stroke(
                                                1.8f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                        }
                                    }
                                    CloudPattern.Seal -> {
                                        val r = minOf(size.width, size.height) * 0.42f
                                        withTransform({
                                            translate(size.width / 2f, size.height / 2f)
                                            scale(r / 78f, r / 78f, Offset.Zero)
                                            rotate(-20f, Offset.Zero)
                                        }) {
                                            if (style.finish == CloudFinish.Paint) drawCircle(pearlColor, 78f, Offset.Zero)
                                            drawCircle(threadColor, 78f, Offset.Zero, style = androidx.compose.ui.graphics.drawscope.Stroke(3f))
                                            repeat(3) { idx ->
                                                withTransform({ rotate(idx * 120f, Offset.Zero) }) {
                                                    drawPath(CloudOrnaments.roundelArm.path, threadColor,
                                                        style = androidx.compose.ui.graphics.drawscope.Stroke(11f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                                    drawPath(CloudOrnaments.roundelArm.path, if (style.finish == CloudFinish.Paint) mistColor else palette.material.base,
                                                        style = androidx.compose.ui.graphics.drawscope.Stroke(5f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                                }
                                            }
                                            drawPath(CloudOrnaments.roundelCore.path, threadColor,
                                                style = androidx.compose.ui.graphics.drawscope.Stroke(4f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                        }
                                    }
                                    CloudPattern.Weave -> {
                                        val s = minOf(size.width / 100f, size.height / 64f) * 0.6f
                                        withTransform({ scale(s, s, Offset.Zero) }) {
                                            listOf(38f to 22f, 114f to 22f, 0f to 53f, 76f to 53f, 152f to 53f).forEach { (x, y) ->
                                                withTransform({ translate(x, y) }) {
                                                    drawPath(CloudOrnaments.knotBody.path, threadColor,
                                                        style = androidx.compose.ui.graphics.drawscope.Stroke(1.8f, cap = androidx.compose.ui.graphics.StrokeCap.Round))
                                                    drawPath(CloudOrnaments.knotDiamond.path, giltColor)
                                                }
                                            }
                                        }
                                    }
                                    CloudPattern.Plain -> Unit
                                }
                                if (selected) {
                                    val stroke = 1.5.dp.toPx()
                                    drawRoundRect(
                                        palette.accent,
                                        topLeft = Offset(stroke / 2f, stroke / 2f),
                                        size = Size(size.width - stroke, size.height - stroke),
                                        cornerRadius = CornerRadius(12.dp.toPx() - stroke / 2f),
                                        style = androidx.compose.ui.graphics.drawscope.Stroke(stroke),
                                    )
                                }
                            }
                        }
                        Text(
                            label,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        // Sliders: 前景 / 底纹 / 流速
        CloudSliderRow(
            title = L10n.tr("前景"),
            valueText = "${style.density}%",
            value = style.density.toFloat(),
            range = 0f..100f,
            enabled = true,
            tag = "cloud-density-slider",
            onValueChange = { v -> AppCloudStyle.update { it.settingDensity(kotlin.math.round(v).toInt()) } },
        )
        CloudSliderRow(
            title = L10n.tr("底纹"),
            valueText = if (style.pattern == CloudPattern.Plain) "—" else "${style.depth}%",
            value = style.depth.toFloat(),
            range = 0f..100f,
            enabled = style.pattern != CloudPattern.Plain,
            tag = "cloud-depth-slider",
            onValueChange = { v -> AppCloudStyle.update { it.settingDepth(kotlin.math.round(v).toInt()) } },
        )
        CloudSliderRow(
            title = L10n.tr("流速"),
            valueText = if (systemReduced) "—" else String.format(java.util.Locale.US, "%.1f×", style.speed),
            value = style.speed,
            range = 0.2f..2.0f,
            enabled = !systemReduced,
            tag = "cloud-speed-slider",
            onValueChange = { v -> AppCloudStyle.update { it.settingSpeed(v) } },
        )

        // Switches: 显示云纹 / 卡片角花 / 云纹动效
        CloudToggleRow(
            title = L10n.tr("显示云纹"),
            checked = style.enabled,
            enabled = true,
            tag = "cloud-style-enabled",
            onCheckedChange = { next -> AppCloudStyle.update { it.copy(enabled = next) } },
        )
        CloudToggleRow(
            title = L10n.tr("卡片角花"),
            checked = style.corners,
            enabled = style.showsForeground,
            tag = "cloud-style-corners",
            onCheckedChange = { next -> AppCloudStyle.update { it.copy(corners = next) } },
        )
        CloudToggleRow(
            title = L10n.tr("云纹动效"),
            checked = !systemReduced && style.animated,
            enabled = !systemReduced,
            tag = "cloud-style-animated",
            onCheckedChange = { next -> AppCloudStyle.update { it.copy(animated = next) } },
        )
    }
}

@Composable
private fun CloudSliderRow(
    title: String,
    valueText: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    enabled: Boolean,
    tag: String,
    onValueChange: (Float) -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                title,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = if (enabled) MaterialTheme.colorScheme.onSurface else LocalOrbisPalette.current.faint,
            )
            Text(
                valueText,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (enabled) MaterialTheme.colorScheme.onSurfaceVariant else LocalOrbisPalette.current.faint,
            )
        }
        Slider(
            value = value.coerceIn(range.start, range.endInclusive),
            onValueChange = onValueChange,
            valueRange = range,
            enabled = enabled,
            modifier = Modifier.fillMaxWidth().testTag(tag),
        )
    }
}

@Composable
private fun CloudToggleRow(
    title: String,
    checked: Boolean,
    enabled: Boolean,
    tag: String,
    onCheckedChange: (Boolean) -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            title,
            Modifier.weight(1f),
            style = MaterialTheme.typography.titleMedium,
            color = if (enabled) MaterialTheme.colorScheme.onSurface else LocalOrbisPalette.current.faint,
        )
        NeumorphSwitch(
            checked = checked,
            enabled = enabled,
            onCheckedChange = onCheckedChange,
            modifier = Modifier.testTag(tag).semantics { contentDescription = title },
        )
    }
}
