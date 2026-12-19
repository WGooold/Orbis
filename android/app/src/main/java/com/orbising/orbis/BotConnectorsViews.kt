package com.orbising.orbis

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

private val CONNECTOR_KIND_OPTIONS = listOf(
    "feishu" to "飞书 / Lark",
    "wecom" to "企业微信",
    "dingtalk" to "钉钉",
    "email" to "邮箱",
    "slack" to "Slack",
    "webhook" to "Webhook",
)

private val EMAIL_PRESET_OPTIONS = listOf(
    "qq" to "QQ 邮箱",
    "163" to "163 邮箱",
    "126" to "126 邮箱",
    "tencent_exmail" to "腾讯企业邮",
    "aliyun_qiye" to "阿里企业邮",
    "feishu_mail" to "飞书邮箱",
    "gmail" to "Gmail",
    "outlook" to "Outlook",
    "custom" to "自定义",
)

private fun connectorKindLabel(kind: String): String = when (kind) {
    "feishu" -> L10n.tr("飞书 / Lark")
    "wecom" -> L10n.tr("企业微信")
    "dingtalk" -> L10n.tr("钉钉")
    "email" -> L10n.tr("邮箱")
    "slack" -> "Slack"
    "webhook" -> "Webhook"
    else -> kind
}

private fun connectorStatusLabel(status: String): String = when (status) {
    "connected" -> L10n.tr("已连接")
    "connecting" -> L10n.tr("连接中")
    "idle" -> L10n.tr("待命")
    "error" -> L10n.tr("连接异常")
    else -> L10n.tr("已暂停")
}

private fun isDomesticPreset(preset: String): Boolean =
    preset in setOf("qq", "163", "126", "tencent_exmail", "aliyun_qiye", "feishu_mail")

private fun parseCsvValues(raw: String): List<String> =
    raw.split(',', '，', '\n').map { it.trim() }.filter { it.isNotEmpty() }.distinct()

@Composable
internal fun BotConnectorsSection(
    state: RemoteState,
    model: RemoteViewModel,
    snap: HostBotSnapshotUi,
) {
    val palette = LocalOrbisPalette.current
    val connectors = snap.connectors
    val enabledCount = connectors.count { it.enabled }
    var editorOpen by remember { mutableStateOf(false) }
    var editingItem by remember { mutableStateOf<BotConnectorSummaryUi?>(null) }
    var pendingDelete by remember { mutableStateOf<BotConnectorSummaryUi?>(null) }
    val controlsEnabled = state.e2eReady && !state.botBusy && state.supportsHostBotConnectors

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(palette.material.lift)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = L10n.tr("工作渠道与邮箱"),
                color = palette.muted,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
            )
            if (connectors.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(10.dp))
                        .background(palette.accentSoft)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = "$enabledCount/${connectors.size}",
                        color = palette.accent,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Spacer(Modifier.weight(1f))
            if (state.supportsHostBotConnectors) {
                TextButton(
                    onClick = {
                        editingItem = null
                        model.clearConnectorTestResult()
                        editorOpen = true
                    },
                    enabled = controlsEnabled,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                ) {
                    Text(L10n.tr("添加渠道"), color = palette.accent, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }

        if (!state.supportsHostBotConnectors) {
            Text(
                text = L10n.tr("需升级宿主机以使用工作渠道"),
                color = palette.muted,
                fontSize = 12.sp,
            )
        } else if (connectors.isEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(palette.material.top)
                    .border(1.dp, palette.hairline, RoundedCornerShape(12.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(L10n.tr("暂无工作渠道"), color = palette.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                Text(
                    L10n.tr("接入飞书、企业微信、钉钉、邮箱、Slack 或 Webhook，让 Bot 跨渠道接收指令与汇报。"),
                    color = palette.muted,
                    fontSize = 12.sp,
                )
            }
        } else {
            connectors.forEach { item ->
                val statusColor = when (item.status) {
                    "connected" -> palette.success
                    "connecting" -> palette.warning
                    "idle" -> palette.accent
                    "error" -> palette.danger
                    else -> palette.faint
                }
                val isEmailDirect = item.kind == "email" && item.config["allowDirectSend"]?.jsonPrimitive?.booleanOrNull == true
                val safetyText = if (item.kind == "email") {
                    if (isEmailDirect) L10n.tr("允许直发") else L10n.tr("仅草稿")
                } else when {
                    "*" in item.access.whoCanAsk -> L10n.tr("全员可问")
                    item.access.whoCanAsk.isNotEmpty() -> L10n.tr("指定成员")
                    else -> L10n.tr("仅限本人")
                }
                val isWarningSafety = isEmailDirect || ("*" in item.access.whoCanAsk)

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(palette.material.top)
                        .border(
                            1.dp,
                            if (item.status == "error") palette.danger.copy(alpha = 0.5f) else palette.hairline,
                            RoundedCornerShape(12.dp),
                        )
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(statusColor),
                        )
                        Text(
                            text = item.label,
                            color = palette.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(palette.material.base)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text(connectorKindLabel(item.kind), color = palette.muted, fontSize = 10.sp)
                        }
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(if (isWarningSafety) palette.warning.copy(alpha = 0.16f) else palette.accentSoft)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text(
                                safetyText,
                                color = if (isWarningSafety) palette.warning else palette.accent,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                        Spacer(Modifier.weight(1f))
                        Switch(
                            checked = item.enabled,
                            enabled = controlsEnabled,
                            onCheckedChange = { checked ->
                                model.upsertBotConnector(
                                    expectedRevision = snap.revision,
                                    config = item.config,
                                    connectorId = item.id,
                                    label = item.label,
                                    enabled = checked,
                                    access = item.access,
                                )
                            },
                        )
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(connectorStatusLabel(item.status), color = statusColor, fontSize = 11.sp, fontWeight = FontWeight.Medium)
                        item.howToAsk?.takeIf { it.isNotBlank() }?.let { hint ->
                            Text("· $hint", color = palette.muted, fontSize = 11.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                    }

                    if (item.status == "error" && !item.statusMessage.isNullOrBlank()) {
                        Text(item.statusMessage, color = palette.danger, fontSize = 11.sp)
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        OutlinedButton(
                            onClick = { model.testBotConnector(connectorId = item.id) },
                            enabled = controlsEnabled && !state.connectorTestBusy,
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                            border = BorderStroke(1.dp, palette.hairline),
                        ) { Text(L10n.tr("测试"), fontSize = 12.sp, color = palette.ink) }

                        OutlinedButton(
                            onClick = {
                                editingItem = item
                                model.clearConnectorTestResult()
                                editorOpen = true
                            },
                            enabled = controlsEnabled,
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                            border = BorderStroke(1.dp, palette.hairline),
                        ) { Text(L10n.tr("编辑"), fontSize = 12.sp, color = palette.ink) }

                        Spacer(Modifier.weight(1f))

                        TextButton(
                            onClick = { pendingDelete = item },
                            enabled = controlsEnabled,
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        ) { Text(L10n.tr("删除"), fontSize = 12.sp, color = palette.danger) }
                    }
                }
            }
        }

        if (!editorOpen && (state.connectorTestBusy || state.connectorTestResult != null)) {
            val res = state.connectorTestResult
            val tint = when {
                state.connectorTestBusy -> palette.muted
                res?.ok == true -> palette.success
                else -> palette.danger
            }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(tint.copy(alpha = 0.12f))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = if (state.connectorTestBusy) L10n.tr("正在测试连接...")
                    else buildString {
                        append(if (res?.ok == true) L10n.tr("连接正常") else L10n.tr("连接失败"))
                        if (res != null) {
                            append(" (${res.latencyMs} ms)")
                            if (res.detail.isNotBlank()) append(" · ${res.detail}")
                        }
                    },
                    color = tint,
                    fontSize = 12.sp,
                    modifier = Modifier.weight(1f),
                )
                if (!state.connectorTestBusy) {
                    TextButton(onClick = { model.clearConnectorTestResult() }) {
                        Text(L10n.tr("关闭"), fontSize = 11.sp, color = tint)
                    }
                }
            }
        }
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            title = { Text(L10n.tr("删除渠道")) },
            text = { Text("${target.label} (${connectorKindLabel(target.kind)})") },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    model.removeBotConnector(snap.revision, target.id)
                }) { Text(L10n.tr("确认删除"), color = palette.danger) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(L10n.tr("取消")) }
            },
        )
    }

    if (editorOpen) {
        BotConnectorEditorDialog(
            state = state,
            model = model,
            expectedRevision = snap.revision,
            initial = editingItem,
            onDismiss = { editorOpen = false },
        )
    }

    state.generatedWebhookSecret?.let { secret ->
        val clipboard = LocalClipboardManager.current
        var copied by remember(secret) { mutableStateOf(false) }
        AlertDialog(
            onDismissRequest = { model.dismissGeneratedWebhookSecret() },
            title = { Text(L10n.tr("签名密钥（仅显示一次）")) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        L10n.tr("请立即复制并保存该 Webhook 签名密钥，关闭后将不再显示。"),
                        color = palette.warning,
                        fontSize = 12.sp,
                    )
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(palette.material.lift)
                            .padding(10.dp),
                    ) {
                        Text(
                            text = secret,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            color = palette.ink,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    clipboard.setText(AnnotatedString(secret))
                    copied = true
                }) { Text(if (copied) L10n.tr("已复制") else L10n.tr("复制")) }
            },
            dismissButton = {
                TextButton(onClick = { model.dismissGeneratedWebhookSecret() }) { Text(L10n.tr("关闭")) }
            },
        )
    }
}

@Composable
private fun BotConnectorEditorDialog(
    state: RemoteState,
    model: RemoteViewModel,
    expectedRevision: Int,
    initial: BotConnectorSummaryUi?,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val isEditing = initial != null
    val cfg = initial?.config ?: JsonObject(emptyMap())
    fun cfgStr(k: String): String = cfg[k]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull.orEmpty()
    fun cfgBool(k: String, default: Boolean): Boolean = cfg[k]?.jsonPrimitive?.booleanOrNull ?: default
    fun cfgIntStr(k: String): String = cfg[k]?.jsonPrimitive?.intOrNull?.toString().orEmpty()

    var kind by remember(initial) { mutableStateOf(initial?.kind ?: "feishu") }
    var label by remember(initial) { mutableStateOf(initial?.label.orEmpty()) }
    var enabled by remember(initial) { mutableStateOf(initial?.enabled ?: true) }
    var showAdvanced by remember(initial) { mutableStateOf(initial?.kind == "email" && cfgStr("preset") == "custom") }
    var showAccess by remember(initial) { mutableStateOf(false) }
    var validationError by remember(initial) { mutableStateOf<String?>(null) }

    // Feishu
    var feishuDomain by remember(initial) { mutableStateOf(cfgStr("domain").ifEmpty { "feishu" }) }
    var feishuAppId by remember(initial) { mutableStateOf(cfgStr("appId")) }
    var feishuAppSecret by remember(initial) { mutableStateOf("") }
    var feishuMention by remember(initial) { mutableStateOf(cfgBool("requireGroupMention", true)) }

    // WeCom
    var wecomBotId by remember(initial) { mutableStateOf(cfgStr("botId")) }
    var wecomBotSecret by remember(initial) { mutableStateOf("") }
    var wecomWsUrl by remember(initial) { mutableStateOf(cfgStr("wsUrl")) }
    var wecomWelcome by remember(initial) { mutableStateOf(cfgStr("welcomeText")) }
    var wecomMention by remember(initial) { mutableStateOf(cfgBool("requireGroupMention", true)) }

    // DingTalk
    var dingClientId by remember(initial) { mutableStateOf(cfgStr("clientId")) }
    var dingClientSecret by remember(initial) { mutableStateOf("") }
    var dingRobotCode by remember(initial) { mutableStateOf(cfgStr("robotCode")) }
    var dingMention by remember(initial) { mutableStateOf(cfgBool("requireGroupMention", true)) }

    // Email
    var emailPreset by remember(initial) { mutableStateOf(cfgStr("preset").ifEmpty { "qq" }) }
    var emailAddress by remember(initial) { mutableStateOf(cfgStr("address")) }
    var emailPassword by remember(initial) { mutableStateOf("") }
    var emailUsername by remember(initial) { mutableStateOf(cfgStr("username")) }
    var emailImapHost by remember(initial) { mutableStateOf(cfgStr("imapHost")) }
    var emailImapPort by remember(initial) { mutableStateOf(cfgIntStr("imapPort")) }
    var emailSmtpHost by remember(initial) { mutableStateOf(cfgStr("smtpHost")) }
    var emailSmtpPort by remember(initial) { mutableStateOf(cfgIntStr("smtpPort")) }
    var emailMailbox by remember(initial) { mutableStateOf(cfgStr("mailbox")) }
    var emailDrafts by remember(initial) { mutableStateOf(cfgStr("draftsMailbox")) }
    var emailPollMin by remember(initial) { mutableStateOf(cfgIntStr("pollIntervalMinutes")) }
    var emailTriggerUnread by remember(initial) { mutableStateOf(cfgBool("triggerOnUnread", false)) }
    var emailAllowDirectSend by remember(initial) { mutableStateOf(cfgBool("allowDirectSend", false)) }
    var emailAllowedSenders by remember(initial) {
        mutableStateOf(
            (cfg["allowedSenders"] as? JsonArray).orEmpty()
                .mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.joinToString(", "),
        )
    }

    // Slack
    var slackAppToken by remember(initial) { mutableStateOf("") }
    var slackBotToken by remember(initial) { mutableStateOf("") }
    var slackMention by remember(initial) { mutableStateOf(cfgBool("requireChannelMention", true)) }

    // Webhook
    var webhookTokenId by remember(initial) { mutableStateOf(cfgStr("hookTokenId")) }
    var webhookRequireSig by remember(initial) { mutableStateOf(cfgBool("requireSignature", true)) }
    var webhookSigHeader by remember(initial) { mutableStateOf(cfgStr("signatureHeader").ifEmpty { "X-Orbis-Signature-256" }) }
    var webhookHint by remember(initial) { mutableStateOf(cfgStr("eventSummaryHint")) }
    var rotateSecret by remember(initial) { mutableStateOf(false) }

    // Access
    var ownerIds by remember(initial) { mutableStateOf(initial?.access?.ownerIds?.joinToString(", ").orEmpty()) }
    var whoCanAsk by remember(initial) { mutableStateOf(initial?.access?.whoCanAsk?.joinToString(", ").orEmpty()) }
    var allowedChats by remember(initial) { mutableStateOf(initial?.access?.allowedChatIds?.joinToString(", ").orEmpty()) }
    var decisionMode by remember(initial) { mutableStateOf(initial?.access?.nonOwnerDecisionMode ?: "manual") }

    fun hasKey(key: String) = initial?.configuredSecretKeys?.contains(key) == true

    fun buildConfigAndSecrets(): Pair<JsonObject, Map<String, String?>>? {
        validationError = null
        val secrets = mutableMapOf<String, String?>()
        val configObj = when (kind) {
            "feishu" -> {
                if (feishuAppId.isBlank()) { validationError = "App ID 不能为空"; return null }
                if (feishuAppSecret.isNotBlank()) secrets["appSecret"] = feishuAppSecret.trim()
                else if (!isEditing) { validationError = "App Secret 不能为空"; return null }
                buildJsonObject {
                    put("kind", "feishu")
                    put("domain", feishuDomain)
                    put("appId", feishuAppId.trim())
                    put("requireGroupMention", feishuMention)
                }
            }
            "wecom" -> {
                if (wecomBotId.isBlank()) { validationError = "Bot ID 不能为空"; return null }
                if (wecomBotSecret.isNotBlank()) secrets["botSecret"] = wecomBotSecret.trim()
                else if (!isEditing) { validationError = "Bot Secret 不能为空"; return null }
                buildJsonObject {
                    put("kind", "wecom")
                    put("botId", wecomBotId.trim())
                    put("requireGroupMention", wecomMention)
                    if (wecomWsUrl.isNotBlank()) put("wsUrl", wecomWsUrl.trim())
                    if (wecomWelcome.isNotBlank()) put("welcomeText", wecomWelcome.trim())
                }
            }
            "dingtalk" -> {
                if (dingClientId.isBlank()) { validationError = "Client ID 不能为空"; return null }
                if (dingClientSecret.isNotBlank()) secrets["clientSecret"] = dingClientSecret.trim()
                else if (!isEditing) { validationError = "Client Secret 不能为空"; return null }
                buildJsonObject {
                    put("kind", "dingtalk")
                    put("clientId", dingClientId.trim())
                    put("requireGroupMention", dingMention)
                    if (dingRobotCode.isNotBlank()) put("robotCode", dingRobotCode.trim())
                }
            }
            "email" -> {
                if (emailAddress.isBlank() || !emailAddress.contains("@")) { validationError = "请填写有效邮箱地址"; return null }
                if (emailPassword.isNotBlank()) secrets["password"] = emailPassword.trim()
                else if (!isEditing) { validationError = "请填写授权码或密码"; return null }
                buildJsonObject {
                    put("kind", "email")
                    put("preset", emailPreset)
                    put("address", emailAddress.trim())
                    put("triggerOnUnread", emailTriggerUnread)
                    put("allowDirectSend", emailAllowDirectSend)
                    if (emailUsername.isNotBlank()) put("username", emailUsername.trim())
                    if (emailImapHost.isNotBlank()) put("imapHost", emailImapHost.trim())
                    emailImapPort.toIntOrNull()?.takeIf { it > 0 }?.let { put("imapPort", it) }
                    if (emailSmtpHost.isNotBlank()) put("smtpHost", emailSmtpHost.trim())
                    emailSmtpPort.toIntOrNull()?.takeIf { it > 0 }?.let { put("smtpPort", it) }
                    if (emailMailbox.isNotBlank()) put("mailbox", emailMailbox.trim())
                    if (emailDrafts.isNotBlank()) put("draftsMailbox", emailDrafts.trim())
                    emailPollMin.toIntOrNull()?.takeIf { it > 0 }?.let { put("pollIntervalMinutes", it) }
                    val senders = parseCsvValues(emailAllowedSenders)
                    if (senders.isNotEmpty()) put("allowedSenders", JsonArray(senders.map(::JsonPrimitive)))
                }
            }
            "slack" -> {
                if (slackAppToken.isNotBlank()) secrets["appToken"] = slackAppToken.trim()
                if (slackBotToken.isNotBlank()) secrets["botToken"] = slackBotToken.trim()
                if (!isEditing && (secrets["appToken"].isNullOrBlank() || secrets["botToken"].isNullOrBlank())) {
                    validationError = "请填写 App Token 与 Bot Token"
                    return null
                }
                buildJsonObject {
                    put("kind", "slack")
                    put("requireChannelMention", slackMention)
                }
            }
            else -> buildJsonObject {
                put("kind", "webhook")
                put("requireSignature", webhookRequireSig)
                if (webhookTokenId.isNotBlank()) put("hookTokenId", webhookTokenId.trim())
                if (webhookSigHeader.isNotBlank()) put("signatureHeader", webhookSigHeader.trim())
                if (webhookHint.isNotBlank()) put("eventSummaryHint", webhookHint.trim())
            }
        }
        return configObj to secrets
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = if (isEditing) "${L10n.tr("编辑")} · ${connectorKindLabel(kind)}" else L10n.tr("添加渠道"),
                    modifier = Modifier.weight(1f),
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Switch(checked = enabled, onCheckedChange = { enabled = it })
            }
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (!isEditing) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        CONNECTOR_KIND_OPTIONS.forEach { (id, title) ->
                            val selected = kind == id
                            FilterChip(
                                selected = selected,
                                onClick = {
                                    kind = id
                                    validationError = null
                                    if (id == "email" && emailPreset == "custom") showAdvanced = true
                                },
                                label = { Text(L10n.tr(title), fontSize = 12.sp) },
                            )
                        }
                    }
                }

                OutlinedTextField(
                    value = label,
                    onValueChange = { label = it },
                    label = { Text(L10n.tr("显示名称（可选）")) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                when (kind) {
                    "feishu" -> {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(selected = feishuDomain == "feishu", onClick = { feishuDomain = "feishu" }, label = { Text("飞书") })
                            FilterChip(selected = feishuDomain == "lark", onClick = { feishuDomain = "lark" }, label = { Text("Lark") })
                        }
                        OutlinedTextField(value = feishuAppId, onValueChange = { feishuAppId = it }, label = { Text("App ID") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(
                            value = feishuAppSecret,
                            onValueChange = { feishuAppSecret = it },
                            label = { Text("App Secret") },
                            placeholder = { if (isEditing && hasKey("appSecret")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = feishuMention, onCheckedChange = { feishuMention = it })
                            Text(L10n.tr("群聊仅 @Bot 触发"), fontSize = 13.sp)
                        }
                    }
                    "wecom" -> {
                        Text(
                            L10n.tr("基于官方企微智能机器人长连接，支持通过官方微信插件在个人微信互通。"),
                            color = palette.accent,
                            fontSize = 12.sp,
                        )
                        OutlinedTextField(value = wecomBotId, onValueChange = { wecomBotId = it }, label = { Text("Bot ID") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(
                            value = wecomBotSecret,
                            onValueChange = { wecomBotSecret = it },
                            label = { Text("Bot Secret") },
                            placeholder = { if (isEditing && hasKey("botSecret")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = wecomMention, onCheckedChange = { wecomMention = it })
                            Text(L10n.tr("群聊仅 @Bot 触发"), fontSize = 13.sp)
                        }
                    }
                    "dingtalk" -> {
                        OutlinedTextField(value = dingClientId, onValueChange = { dingClientId = it }, label = { Text("Client ID (AppKey)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(
                            value = dingClientSecret,
                            onValueChange = { dingClientSecret = it },
                            label = { Text("Client Secret") },
                            placeholder = { if (isEditing && hasKey("clientSecret")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(value = dingRobotCode, onValueChange = { dingRobotCode = it }, label = { Text("Robot Code") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = dingMention, onCheckedChange = { dingMention = it })
                            Text(L10n.tr("群聊仅 @Bot 触发"), fontSize = 13.sp)
                        }
                    }
                    "email" -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            EMAIL_PRESET_OPTIONS.forEach { (id, title) ->
                                FilterChip(
                                    selected = emailPreset == id,
                                    onClick = {
                                        emailPreset = id
                                        if (id == "custom") showAdvanced = true
                                    },
                                    label = { Text(L10n.tr(title), fontSize = 12.sp) },
                                )
                            }
                        }
                        if (isDomesticPreset(emailPreset)) {
                            Text(
                                L10n.tr("国内邮箱请使用授权码而非登录密码"),
                                color = palette.accent,
                                fontSize = 12.sp,
                            )
                        }
                        OutlinedTextField(value = emailAddress, onValueChange = { emailAddress = it }, label = { Text(L10n.tr("邮箱地址")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(
                            value = emailPassword,
                            onValueChange = { emailPassword = it },
                            label = { Text(L10n.tr("授权码 / 密码")) },
                            placeholder = { if (isEditing && hasKey("password")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = emailTriggerUnread, onCheckedChange = { emailTriggerUnread = it })
                            Text(L10n.tr("自动检查未读邮件"), fontSize = 13.sp)
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = emailAllowDirectSend, onCheckedChange = { emailAllowDirectSend = it })
                            Text(L10n.tr("允许直接发送邮件（默认仅存草稿）"), fontSize = 13.sp, color = if (emailAllowDirectSend) palette.warning else palette.ink)
                        }
                    }
                    "slack" -> {
                        OutlinedTextField(
                            value = slackAppToken,
                            onValueChange = { slackAppToken = it },
                            label = { Text("App Token (xapp-...)") },
                            placeholder = { if (isEditing && hasKey("appToken")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = slackBotToken,
                            onValueChange = { slackBotToken = it },
                            label = { Text("Bot Token (xoxb-...)") },
                            placeholder = { if (isEditing && hasKey("botToken")) Text(L10n.tr("已保存（留空保持不变）")) },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = slackMention, onCheckedChange = { slackMention = it })
                            Text(L10n.tr("频道仅 @Bot 触发"), fontSize = 13.sp)
                        }
                    }
                    "webhook" -> {
                        OutlinedTextField(value = webhookTokenId, onValueChange = { webhookTokenId = it }, label = { Text("Hook Token ID") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked = webhookRequireSig, onCheckedChange = { webhookRequireSig = it })
                            Text(L10n.tr("强制 HMAC 签名校验"), fontSize = 13.sp)
                        }
                        OutlinedTextField(value = webhookSigHeader, onValueChange = { webhookSigHeader = it }, label = { Text("Signature Header") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = webhookHint, onValueChange = { webhookHint = it }, label = { Text(L10n.tr("事件提示")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        if (isEditing) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked = rotateSecret, onCheckedChange = { rotateSecret = it })
                                Text(L10n.tr("保存时轮换签名密钥"), fontSize = 13.sp)
                            }
                        }
                    }
                }

                if (kind == "email" || kind == "wecom") {
                    Text(
                        text = if (showAdvanced) "${L10n.tr("高级设置")} ▴" else "${L10n.tr("高级设置")} ▾",
                        color = palette.accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.clickable { showAdvanced = !showAdvanced },
                    )
                    if (showAdvanced && kind == "email") {
                        OutlinedTextField(value = emailImapHost, onValueChange = { emailImapHost = it }, label = { Text("IMAP Host") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailImapPort, onValueChange = { emailImapPort = it }, label = { Text("IMAP Port") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailSmtpHost, onValueChange = { emailSmtpHost = it }, label = { Text("SMTP Host") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailSmtpPort, onValueChange = { emailSmtpPort = it }, label = { Text("SMTP Port") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailUsername, onValueChange = { emailUsername = it }, label = { Text("Username") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailMailbox, onValueChange = { emailMailbox = it }, label = { Text("Mailbox (INBOX)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailDrafts, onValueChange = { emailDrafts = it }, label = { Text("Drafts Mailbox") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailPollMin, onValueChange = { emailPollMin = it }, label = { Text("Poll Minutes") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = emailAllowedSenders, onValueChange = { emailAllowedSenders = it }, label = { Text(L10n.tr("发件人白名单")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    } else if (showAdvanced && kind == "wecom") {
                        OutlinedTextField(value = wecomWsUrl, onValueChange = { wecomWsUrl = it }, label = { Text("WebSocket URL") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = wecomWelcome, onValueChange = { wecomWelcome = it }, label = { Text("Welcome Text") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    }
                }

                if (kind != "email") {
                    Text(
                        text = if (showAccess) "${L10n.tr("谁可以提问")} (Who can ask) ▴" else "${L10n.tr("谁可以提问")} (Who can ask) ▾",
                        color = palette.accent,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.clickable { showAccess = !showAccess },
                    )
                    if (showAccess) {
                        OutlinedTextField(value = ownerIds, onValueChange = { ownerIds = it }, label = { Text("Owner IDs") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = whoCanAsk, onValueChange = { whoCanAsk = it }, label = { Text("Who can ask (* = all)") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        OutlinedTextField(value = allowedChats, onValueChange = { allowedChats = it }, label = { Text("Allowed Chat IDs") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(selected = decisionMode == "manual", onClick = { decisionMode = "manual" }, label = { Text("manual") })
                            FilterChip(selected = decisionMode == "smart", onClick = { decisionMode = "smart" }, label = { Text("smart") })
                        }
                    }
                }

                validationError?.let { err ->
                    Text(err, color = palette.danger, fontSize = 12.sp)
                }

                if (state.connectorTestBusy || state.connectorTestResult != null) {
                    val res = state.connectorTestResult
                    val tint = when {
                        state.connectorTestBusy -> palette.muted
                        res?.ok == true -> palette.success
                        else -> palette.danger
                    }
                    Text(
                        text = if (state.connectorTestBusy) L10n.tr("正在测试连接...")
                        else "${if (res?.ok == true) L10n.tr("连接正常") else L10n.tr("连接失败")} (${res?.latencyMs ?: 0} ms) ${res?.detail.orEmpty()}",
                        color = tint,
                        fontSize = 12.sp,
                    )
                }
            }
        },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(
                    onClick = {
                        val built = buildConfigAndSecrets() ?: return@TextButton
                        model.testBotConnector(
                            connectorId = initial?.id,
                            config = built.first,
                            secrets = built.second.takeIf { it.isNotEmpty() },
                        )
                    },
                    enabled = !state.connectorTestBusy,
                ) { Text(L10n.tr("测试连接")) }

                TextButton(
                    onClick = {
                        val built = buildConfigAndSecrets() ?: return@TextButton
                        val access = BotConnectorAccessPolicyUi(
                            ownerIds = parseCsvValues(ownerIds),
                            whoCanAsk = parseCsvValues(whoCanAsk),
                            allowedChatIds = parseCsvValues(allowedChats),
                            nonOwnerDecisionMode = decisionMode,
                        )
                        model.upsertBotConnector(
                            expectedRevision = expectedRevision,
                            config = built.first,
                            connectorId = initial?.id,
                            label = label.trim().takeIf { it.isNotEmpty() },
                            enabled = enabled,
                            access = access,
                            secrets = built.second.takeIf { it.isNotEmpty() },
                            rotateSigningSecret = isEditing && kind == "webhook" && rotateSecret,
                        )
                        onDismiss()
                    },
                ) { Text(L10n.tr("保存"), fontWeight = FontWeight.SemiBold) }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(L10n.tr("取消")) }
        },
    )
}
