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
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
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
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(24.dp),
        ) {
            if (state.supportsHostBot && state.botSnapshot?.enabled != false) {
                SettingsGroup(L10n.tr("工作模式"), padding = 16.dp, tag = "settings-app-mode-group") {
                    OrbisAppModeSwitcher()
                }
            }
            SettingsListGroup(L10n.tr("连接"), tag = "settings-connection-group") {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                    tag = "settings-resources",
                    value = state.hostResourceSnapshot?.let { formatResourceBytes(it.summary.trackedBytes) },
                    onClick = { if (onOpenResources != null) onOpenResources() else fallbackResourcesOpen = true },
                )
                if (state.canOpenRemoteDesktop) {
                    SettingsRowDivider()
                    SettingsRow(
                        title = L10n.tr("远程桌面"),
                        tag = "settings-remote-desktop",
                        onClick = { if (onOpenRemoteDesktop != null) onOpenRemoteDesktop() else fallbackRemoteDesktopOpen = true },
                    )
                }
            }

            SettingsListGroup(L10n.tr("隐私"), tag = "settings-privacy-group") {
                val telemetryTitle = L10n.tr("设备使用统计")
                val statusText = if (telemetryBusy) L10n.tr("正在保存设置…") else telemetryStatus
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(telemetryTitle, style = MaterialTheme.typography.titleMedium)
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

            SettingsListGroup(L10n.tr("对话"), tag = "settings-conversation-group") {
                val showToolOutputTitle = L10n.tr("显示思考与工具调用")
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        showToolOutputTitle,
                        Modifier.weight(1f),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    NeumorphSwitch(
                        checked = AppChatPreferences.showToolOutput,
                        onCheckedChange = { AppChatPreferences.setShowToolOutput(it) },
                        modifier = Modifier.testTag("settings-show-tool-output").semantics { contentDescription = showToolOutputTitle },
                    )
                }
                SettingsRowDivider()
                SettingsRow(
                    title = L10n.tr("语音输入"),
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
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(L10n.tr("当前版本"), style = MaterialTheme.typography.titleMedium)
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
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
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
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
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
internal fun SettingsGroup(
    title: String,
    padding: androidx.compose.ui.unit.Dp = 16.dp,
    spacing: androidx.compose.ui.unit.Dp = 12.dp,
    tag: String = "",
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            title,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        NeumorphSurface(Modifier.fillMaxWidth().testTag(tag), shape = RoundedCornerShape(24.dp), contentPadding = padding) {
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
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(
            title,
            style = MaterialTheme.typography.labelMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        NeumorphSurface(Modifier.fillMaxWidth().testTag(tag), shape = RoundedCornerShape(24.dp), contentPadding = 0.dp) {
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
            .background(LocalOrbisPalette.current.hairline.copy(alpha = 0.6f)),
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
    tag: String,
    value: String? = null,
    minHeight: androidx.compose.ui.unit.Dp = 48.dp,
    onClick: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = minHeight).testTag(tag).orbisKeyboardFocus().clickable(
            interactionSource = remember { MutableInteractionSource() },
            indication = null,
            role = Role.Button,
            onClick = onClick,
        ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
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
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                softWrap = false,
            )
        }
        Icon(
            OrbisSymbols.ChevronRight,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(18.dp),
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
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(title, style = MaterialTheme.typography.titleMedium,
                    color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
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
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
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
                    style = MaterialTheme.typography.titleMedium,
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
            Text(L10n.tr("材质"), Modifier.align(Alignment.CenterVertically).padding(end = 12.dp),
                style = MaterialTheme.typography.titleMedium)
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
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        }
    }
}
