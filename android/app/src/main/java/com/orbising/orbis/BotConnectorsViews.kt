package com.orbising.orbis

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogProperties
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

internal fun emailCredentialKey(authMethod: String?) = if (authMethod == "xoauth2") "oauthAccessToken" else "password"

// Validate the normalized patch before either operation; Kotlin String.length counts UTF-16 units like Zod.
internal fun connectorDraftError(
    label: String, config: JsonObject, access: BotConnectorAccessPolicyUi, secrets: Map<String, String?>,
): String? {
    if (label.trim().length > 128) return "渠道名称最多 128 个字符"
    fun invalid(ids: List<String>, limit: Int) = ids.size > limit || ids.any { it.isBlank() || it.length > 160 }
    if (invalid(access.ownerIds, 32) || invalid(access.whoCanAsk, 256) || invalid(access.allowedChatIds, 128)) {
        return "权限列表超限，请检查数量与 ID 长度"
    }
    if (config["kind"]?.jsonPrimitive?.content == "email") {
        val address = config["address"]?.jsonPrimitive?.content.orEmpty()
        if (address.length !in 3..256 || address.any { it.isWhitespace() } || address.count { it == '@' } != 1 ||
            address.first() == '@' || address.last() == '@') return "请填写有效邮箱地址"
        val senders = (config["allowedSenders"] as? JsonArray).orEmpty()
        if (senders.size > 128 || senders.any { it.jsonPrimitive.content.length !in 1..256 }) return "发件人白名单超限"
    }
    for ((key, value) in config) {
        val limit = when (key) {
            "appId", "botId", "clientId", "robotCode", "botOpenId", "hookTokenId", "signatureHeader",
            "displayName", "mailbox", "draftsMailbox" -> 128
            "username", "imapHost", "smtpHost" -> 256
            "botUserId" -> 64
            "apiBaseUrl", "wsUrl", "eventSummaryHint" -> 512
            "welcomeText" -> 1024
            "replayWindowSeconds" -> {
                if ((value.jsonPrimitive.intOrNull ?: 0) !in 10..86400) return "渠道配置超出限制"
                continue
            }
            else -> continue
        }
        if (value.jsonPrimitive.content.length > limit) return "渠道配置超出限制"
    }
    if (secrets.any { (key, value) -> (value?.length ?: 0) > (if (key == "oauthAccessToken") 4096 else 512) }) return "凭证过长"
    return null
}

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
private fun ConnectorChoices(
    options: List<Pair<String, String>>, selected: String?, enabled: Boolean = true, choose: (String) -> Unit,
) {
    val palette = LocalOrbisPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        options.chunked(if (options.size == 9) 3 else 2).forEach { group ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                group.forEach { (id, label) ->
                    val active = id == selected
                    NeumorphSurface(
                        modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("connector-choice-$id").semantics { this.selected = active },
                        shape = RoundedCornerShape(12.dp), enabled = enabled, onClick = { choose(id) },
                        style = if (active) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                    ) {
                        Box(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(6.dp), contentAlignment = Alignment.Center) {
                            Text(L10n.tr(label), fontSize = 13.sp, fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (!enabled) palette.faint else if (active) palette.accent else palette.ink,
                                textAlign = TextAlign.Center, style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectorFeedback(state: RemoteState, model: RemoteViewModel, name: String) {
    val palette = LocalOrbisPalette.current
    val result = state.connectorTestResult
    if (!state.connectorTestBusy && result == null) return
    val tone = if (state.connectorTestBusy) palette.muted else if (result?.ok == true) palette.success else palette.danger
    Row(Modifier.fillMaxWidth().background(palette.material.lift, RoundedCornerShape(12.dp)).padding(12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        NeumorphStatusDot(tone, pulsing = state.connectorTestBusy)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(name, fontSize = 13.sp, color = palette.ink, fontWeight = FontWeight.SemiBold)
            if (state.connectorTestBusy) Text(L10n.tr("测试中…"), color = tone, fontSize = 13.sp)
            else result?.let {
                Text((if (it.ok) L10n.tr("连接测试通过") else L10n.tr("连接测试失败")) + "  ${it.latencyMs} ms",
                    color = tone, fontSize = 13.sp, style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                if (it.detail.isNotBlank()) Text(it.detail, color = tone, fontSize = 12.sp)
            }
        }
        if (!state.connectorTestBusy) NeumorphIconButton(model::clearConnectorTestResult, OrbisSymbols.Close, L10n.tr("关闭"))
    }
}

@Composable
internal fun BotConnectorsSection(state: RemoteState, model: RemoteViewModel, snap: HostBotSnapshotUi) {
    ProvideTextStyle(LocalTextStyle.current.copy(fontFeatureSettings = "tnum")) {
        ConnectorCard(state, model, snap)
    }
}

@Composable
private fun ConnectorCard(state: RemoteState, model: RemoteViewModel, snap: HostBotSnapshotUi) {
    val palette = LocalOrbisPalette.current
    val connectors = snap.connectors
    val ready = state.e2eReady && !state.botBusy && state.supportsHostBotConnectors
    var editorKind by remember(state.hostId, snap.botId) { mutableStateOf<String?>(null) }
    var editing by remember(state.hostId, snap.botId) { mutableStateOf<BotConnectorSummaryUi?>(null) }
    var pendingDelete by remember(state.hostId, snap.botId) { mutableStateOf<BotConnectorSummaryUi?>(null) }
    var testTarget by remember(state.hostId, snap.botId) { mutableStateOf<String?>(null) }
    fun open(kind: String, item: BotConnectorSummaryUi? = null) {
        testTarget = null
        model.clearConnectorTestResult()
        editing = item
        editorKind = kind
    }
    NeumorphSurface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(24.dp), contentPadding = 16.dp, contentInset = 8.dp) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(L10n.tr("工作渠道"), color = palette.ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Text("${connectors.count { it.enabled }}/${connectors.size}", fontSize = 13.sp, color = palette.muted,
                    style = LocalTextStyle.current.copy(fontFeatureSettings = "tnum"))
                Spacer(Modifier.weight(1f))
                if (state.supportsHostBotConnectors) NeumorphIconButton({ open("feishu") }, OrbisSymbols.Add,
                    L10n.tr("添加渠道"), enabled = ready, tint = palette.accent)
            }
            if (!state.supportsHostBotConnectors) {
                Text(L10n.tr("需升级宿主机以使用工作渠道"), fontSize = 13.sp, color = palette.muted)
            } else if (connectors.isEmpty()) {
                ConnectorChoices(CONNECTOR_KIND_OPTIONS, null, ready) { open(it) }
            } else connectors.forEach { item ->
                val status = if (item.enabled) item.status else "disabled"
                val tone = when (status) {
                    "connected" -> palette.success
                    "error" -> palette.danger
                    "connecting" -> palette.warning
                    else -> palette.muted
                }
                val direct = item.config["allowDirectSend"]?.jsonPrimitive?.booleanOrNull == true
                val everyone = "*" in item.access.whoCanAsk
                val safety = when {
                    item.kind == "email" -> if (direct) L10n.tr("允许直发") else L10n.tr("仅草稿")
                    everyone -> L10n.tr("全员可问")
                    item.access.whoCanAsk.isNotEmpty() -> L10n.tr("指定成员")
                    else -> L10n.tr("仅限本人")
                }
                val account = listOf("address", "appId", "botId", "clientId", "botUserId", "hookTokenId")
                    .firstNotNullOfOrNull { item.config[it]?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotBlank) }
                NeumorphSurface(Modifier.fillMaxWidth(), shape = RoundedCornerShape(16.dp), contentPadding = 12.dp, contentInset = 4.dp) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(when (item.kind) {
                                "email" -> OrbisSymbols.Description
                                "webhook" -> OrbisSymbols.Lan
                                else -> OrbisSymbols.ChatBubble
                            }, connectorKindLabel(item.kind), tint = palette.accent, modifier = Modifier.size(24.dp))
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(item.label, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = palette.ink)
                                Text(account ?: connectorKindLabel(item.kind), fontSize = 13.sp, color = palette.muted)
                            }
                            NeumorphSwitch(item.enabled, { checked ->
                                model.upsertBotConnector(expectedRevision = snap.revision, config = item.config,
                                    connectorId = item.id, label = item.label, enabled = checked, access = item.access)
                            }, Modifier.semantics { contentDescription = item.label }, enabled = ready)
                        }
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            NeumorphStatusDot(tone, pulsing = status == "connecting", idle = status == "idle" || status == "disabled")
                            Text(connectorStatusLabel(status), color = tone, fontSize = 13.sp)
                            Text(safety, color = if (direct || everyone) palette.warning else palette.muted, fontSize = 13.sp)
                        }
                        if (status == "error" && !item.statusMessage.isNullOrBlank()) Text(item.statusMessage, color = palette.danger, fontSize = 12.sp)
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            NeumorphTextButton(L10n.tr("测试"), {
                                testTarget = item.id
                                model.testBotConnector(connectorId = item.id)
                            }, enabled = ready && !state.connectorTestBusy, filled = true)
                            NeumorphTextButton(L10n.tr("编辑"), { open(item.kind, item) }, enabled = ready,
                                modifier = Modifier.testTag("connector-edit-${item.id}"))
                            Spacer(Modifier.weight(1f))
                            NeumorphIconButton({ pendingDelete = item }, OrbisSymbols.Delete, L10n.tr("删除渠道"),
                                enabled = ready, tint = palette.danger)
                        }
                    }
                }
                if (testTarget == item.id) ConnectorFeedback(state, model, item.label)
            }
        }
    }
    pendingDelete?.let { target ->
        NeumorphDialog(onDismissRequest = { pendingDelete = null },
            title = { Text(L10n.tr("删除渠道"), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = palette.ink) },
            text = { Text(L10n.tr("将移除「{0}」并清理已保存凭证。", target.label), color = palette.muted, fontSize = 15.sp) },
            confirmButton = { NeumorphTextButton(L10n.tr("确认删除"), {
                pendingDelete = null
                model.removeBotConnector(snap.revision, target.id)
            }, enabled = ready, danger = true) },
            dismissButton = { NeumorphTextButton(L10n.tr("取消"), { pendingDelete = null }) })
    }
    editorKind?.let { kind ->
        val draftRevision = remember { snap.revision }
        BotConnectorEditorDialog(state, model, draftRevision, editing, kind, onDismiss = {
            model.clearConnectorTestResult()
            editorKind = null
            editing = null
        })
    }
    state.generatedWebhookSecret?.let { secret ->
        val clipboard = LocalClipboardManager.current
        var copied by remember(secret) { mutableStateOf(false) }
        NeumorphDialog(onDismissRequest = model::dismissGeneratedWebhookSecret,
            properties = DialogProperties(dismissOnClickOutside = false, dismissOnBackPress = false),
            title = { Text(L10n.tr("签名密钥（仅显示一次）"), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = palette.ink) },
            text = { Text(secret, fontFamily = FontFamily.Monospace, color = palette.ink, fontSize = 13.sp,
                modifier = Modifier.fillMaxWidth().background(palette.material.lift, RoundedCornerShape(12.dp)).padding(12.dp)) },
            confirmButton = { NeumorphTextButton(if (copied) L10n.tr("已复制") else L10n.tr("复制密钥"), {
                clipboard.setText(AnnotatedString(secret)); copied = true
            }, copyFeedback = copied, filled = true, dismissOnClick = false) },
            dismissButton = { NeumorphTextButton(L10n.tr("关闭"), model::dismissGeneratedWebhookSecret) })
    }
}

@Composable
private fun ConnectorSetting(title: String, checked: Boolean? = null, hint: String? = null, change: (Boolean) -> Unit = {}) {
    val palette = LocalOrbisPalette.current
    var expanded by remember(title) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, Modifier.weight(1f), fontSize = 13.sp, color = palette.ink)
        if (hint != null) NeumorphIconButton({ expanded = !expanded }, OrbisSymbols.Info, L10n.tr("说明"))
        if (checked != null) NeumorphSwitch(checked, change, Modifier.semantics { contentDescription = title },
            enabled = LocalMotionActionsEnabled.current)
    }
    if (hint != null && expanded) Text(hint, color = palette.muted, fontSize = 12.sp)
}

@Composable
private fun ConnectorField(title: String, value: String, secret: Boolean = false, stored: Boolean = false, change: (String) -> Unit) {
    NeumorphTextField(value, change, Modifier.fillMaxWidth(), singleLine = true, enabled = LocalMotionActionsEnabled.current,
        label = { Text(title, fontSize = 13.sp) },
        placeholder = { if (stored) Text(L10n.tr("已保存（留空保持不变）"), fontSize = 13.sp) },
        textStyle = LocalTextStyle.current.copy(fontSize = 15.sp, fontFeatureSettings = "tnum"),
        visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None)
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BotConnectorEditorDialog(
    state: RemoteState,
    model: RemoteViewModel,
    expectedRevision: Int,
    initial: BotConnectorSummaryUi?,
    initialKind: String,
    onDismiss: () -> Unit,
) {
    val palette = LocalOrbisPalette.current
    val isEditing = initial != null
    val cfg = initial?.config ?: JsonObject(emptyMap())
    fun cfgStr(k: String): String = cfg[k]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull.orEmpty()
    fun cfgBool(k: String, default: Boolean): Boolean = cfg[k]?.jsonPrimitive?.booleanOrNull ?: default
    fun cfgIntStr(k: String): String = cfg[k]?.jsonPrimitive?.intOrNull?.toString().orEmpty()

    var kind by remember(initial) { mutableStateOf(initial?.kind ?: initialKind) }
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
    val emailKey = emailCredentialKey(cfgStr("authMethod"))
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

    fun accessPolicy() = BotConnectorAccessPolicyUi(parseCsvValues(ownerIds), parseCsvValues(whoCanAsk),
        parseCsvValues(allowedChats), decisionMode)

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
                if (listOf(emailImapPort, emailSmtpPort).any { it.isNotBlank() && (it.toIntOrNull() ?: 0) !in 1..65535 } ||
                    (emailPollMin.isNotBlank() && (emailPollMin.toIntOrNull() ?: 0) !in 1..1440)) {
                    validationError = "请检查端口与轮询间隔"; return null
                }
                if (emailPassword.isNotBlank()) secrets[emailKey] = emailPassword.trim()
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
        // Keep unedited protocol options but allow clearing any optional field in this form.
        val preserved = cfg.filterKeys { it in setOf("imapTls", "smtpTls", "authMethod", "displayName", "useIdle",
            "apiBaseUrl", "botOpenId", "botUserId", "replayWindowSeconds") }
        val config = JsonObject(preserved + configObj)
        validationError = connectorDraftError(label, config, accessPolicy(), secrets)
        return if (validationError == null) config to secrets else null
    }

    var pendingSave by remember { mutableStateOf<BotConnectorSave?>(null) }
    val saving = pendingSave != null
    val ready = !saving && state.e2eReady && !state.botBusy && state.supportsHostBotConnectors
    LaunchedEffect(pendingSave) {
        val save = pendingSave ?: return@LaunchedEffect
        val failure = save.awaitFailure()
        if (pendingSave?.requestId != save.requestId) return@LaunchedEffect
        pendingSave = null
        if (failure == null) onDismiss() else validationError = failure
    }
    var tested by remember(kind) { mutableStateOf(false) }
    NeumorphDialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(dismissOnBackPress = !saving, dismissOnClickOutside = !saving),
        shape = RoundedCornerShape(32.dp),
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                Text(if (isEditing) L10n.tr("编辑工作渠道") else L10n.tr("添加渠道"), Modifier.weight(1f),
                    fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = palette.ink)
                NeumorphSwitch(enabled, { enabled = it }, Modifier.semantics { contentDescription = L10n.tr("启用此渠道") },
                    enabled = !saving)
            }
        },
        text = {
            CompositionLocalProvider(LocalMotionActionsEnabled provides !saving) {
                Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (!isEditing) ConnectorChoices(CONNECTOR_KIND_OPTIONS, kind) {
                        if (kind != it) {
                            feishuAppSecret = ""; wecomBotSecret = ""; dingClientSecret = ""
                            emailPassword = ""; slackAppToken = ""; slackBotToken = ""
                        }
                        kind = it
                        validationError = null
                        model.clearConnectorTestResult()
                    }
                    ConnectorField(L10n.tr("显示名称（可选）"), label) { label = it }
                    when (kind) {
                        "feishu" -> {
                            ConnectorChoices(listOf("feishu" to "飞书", "lark" to "Lark"), feishuDomain) { feishuDomain = it }
                            ConnectorField("App ID", feishuAppId) { feishuAppId = it }
                            ConnectorField("App Secret", feishuAppSecret, true, hasKey("appSecret")) { feishuAppSecret = it }
                            ConnectorSetting(L10n.tr("群聊仅 @Bot 触发"), feishuMention) { feishuMention = it }
                        }
                        "wecom" -> {
                            ConnectorSetting(L10n.tr("企业微信"), hint = L10n.tr("使用官方微信插件可在个人微信中互通。"))
                            ConnectorField("Bot ID", wecomBotId) { wecomBotId = it }
                            ConnectorField("Bot Secret", wecomBotSecret, true, hasKey("botSecret")) { wecomBotSecret = it }
                            ConnectorSetting(L10n.tr("群聊仅 @Bot 触发"), wecomMention) { wecomMention = it }
                        }
                        "dingtalk" -> {
                            ConnectorField("Client ID (AppKey)", dingClientId) { dingClientId = it }
                            ConnectorField("Client Secret", dingClientSecret, true, hasKey("clientSecret")) { dingClientSecret = it }
                            ConnectorField("Robot Code", dingRobotCode) { dingRobotCode = it }
                            ConnectorSetting(L10n.tr("群聊仅 @Bot 触发"), dingMention) { dingMention = it }
                        }
                        "email" -> {
                            ConnectorChoices(EMAIL_PRESET_OPTIONS, emailPreset) {
                                emailPreset = it
                                if (it == "custom") showAdvanced = true
                            }
                            ConnectorField(L10n.tr("邮箱地址"), emailAddress) { emailAddress = it }
                            if (emailKey == "password" && isDomesticPreset(emailPreset)) ConnectorSetting(L10n.tr("如何获取授权码"),
                                hint = L10n.tr("QQ/163/126 及企业邮箱请使用在网页端开启 IMAP/SMTP 后生成的授权码，而非登录密码。"))
                            ConnectorField(if (emailKey == "password") L10n.tr("授权码 / 密码") else L10n.tr("OAuth 访问令牌"),
                                emailPassword, true, hasKey(emailKey)) { emailPassword = it }
                            ConnectorSetting(L10n.tr("自动检查未读邮件"), emailTriggerUnread) { emailTriggerUnread = it }
                            ConnectorSetting(L10n.tr("允许直发"), emailAllowDirectSend,
                                L10n.tr("开启后 Bot 可直接发信，关闭时只创建草稿。")) { emailAllowDirectSend = it }
                        }
                        "slack" -> {
                            ConnectorField("App Token (xapp-)", slackAppToken, true, hasKey("appToken")) { slackAppToken = it }
                            ConnectorField("Bot Token (xoxb-)", slackBotToken, true, hasKey("botToken")) { slackBotToken = it }
                            ConnectorSetting(L10n.tr("频道仅 @Bot 触发"), slackMention) { slackMention = it }
                        }
                        "webhook" -> {
                            ConnectorField("Hook Token ID", webhookTokenId) { webhookTokenId = it }
                            ConnectorField(L10n.tr("签名请求头"), webhookSigHeader) { webhookSigHeader = it }
                            ConnectorField(L10n.tr("事件提示"), webhookHint) { webhookHint = it }
                            ConnectorSetting(L10n.tr("强制 HMAC 签名校验"), webhookRequireSig) { webhookRequireSig = it }
                            if (isEditing) ConnectorSetting(L10n.tr("保存时轮换签名密钥"), rotateSecret) { rotateSecret = it }
                        }
                    }
                    if (kind == "email" || kind == "wecom") {
                        NeumorphTextButton(L10n.tr("高级设置"), { showAdvanced = !showAdvanced },
                            icon = if (showAdvanced) OrbisSymbols.KeyboardArrowDown else OrbisSymbols.ChevronRight)
                        if (showAdvanced && kind == "email") {
                            ConnectorField("IMAP Host", emailImapHost) { emailImapHost = it }
                            ConnectorField("IMAP Port", emailImapPort) { emailImapPort = it }
                            ConnectorField("SMTP Host", emailSmtpHost) { emailSmtpHost = it }
                            ConnectorField("SMTP Port", emailSmtpPort) { emailSmtpPort = it }
                            ConnectorField(L10n.tr("登录用户名"), emailUsername) { emailUsername = it }
                            ConnectorField(L10n.tr("收件箱"), emailMailbox) { emailMailbox = it }
                            ConnectorField(L10n.tr("草稿箱"), emailDrafts) { emailDrafts = it }
                            ConnectorField(L10n.tr("轮询间隔（分钟）"), emailPollMin) { emailPollMin = it }
                            ConnectorField(L10n.tr("发件人白名单"), emailAllowedSenders) { emailAllowedSenders = it }
                        } else if (showAdvanced) {
                            ConnectorField("WebSocket URL", wecomWsUrl) { wecomWsUrl = it }
                            ConnectorField(L10n.tr("进群欢迎语"), wecomWelcome) { wecomWelcome = it }
                        }
                    }
                    NeumorphTextButton(L10n.tr("谁可以提问"), { showAccess = !showAccess },
                        icon = if (showAccess) OrbisSymbols.KeyboardArrowDown else OrbisSymbols.ChevronRight)
                    if (showAccess) {
                        ConnectorField(L10n.tr("主人 ID（逗号分隔）"), ownerIds) { ownerIds = it }
                        ConnectorSetting(L10n.tr("允许提问的成员 ID"), hint = L10n.tr("多个 ID 用逗号分隔。成员留空仅限主人，填 * 允许全员提问。"))
                        ConnectorField(L10n.tr("成员 ID"), whoCanAsk) { whoCanAsk = it }
                        ConnectorField(L10n.tr("允许的群聊 / 会话 ID（逗号分隔）"), allowedChats) { allowedChats = it }
                        ConnectorChoices(listOf("manual" to "手动审批", "smart" to "智能分级"), decisionMode) { decisionMode = it }
                    }
                    // The action bar stays pinned while the editor scrolls. Reveal its response on short screens.
                    if (validationError != null || (tested && (state.connectorTestBusy || state.connectorTestResult != null))) {
                        val reveal = remember { BringIntoViewRequester() }
                        Box(Modifier.bringIntoViewRequester(reveal)) {
                            val message = validationError
                            if (message != null) Text(L10n.tr(message), color = palette.danger, fontSize = 13.sp)
                            else ConnectorFeedback(state, model, label.ifBlank { connectorKindLabel(kind) })
                        }
                        LaunchedEffect(validationError, state.connectorTestResult) { reveal.bringIntoView() }
                    }
                }
            }
        },
        dismissButton = { NeumorphTextButton(L10n.tr("取消"), onDismiss, enabled = !saving) },
        confirmButton = {
            NeumorphTextButton(L10n.tr("测试"), {
                val built = buildConfigAndSecrets() ?: return@NeumorphTextButton
                tested = true
                model.testBotConnector(initial?.id, built.first, built.second.takeIf { it.isNotEmpty() })
            }, enabled = ready && !state.connectorTestBusy, dismissOnClick = false)
            NeumorphTextButton(L10n.tr("保存"), {
                val built = buildConfigAndSecrets() ?: return@NeumorphTextButton
                pendingSave = model.upsertBotConnector(
                    expectedRevision = expectedRevision, config = built.first, connectorId = initial?.id,
                    label = label.trim().takeIf { it.isNotEmpty() }, enabled = enabled,
                    access = accessPolicy(),
                    secrets = built.second.takeIf { it.isNotEmpty() },
                    rotateSigningSecret = isEditing && kind == "webhook" && rotateSecret,
                )
                if (pendingSave == null) validationError = "发送渠道配置失败"
            }, enabled = ready, filled = true, dismissOnClick = false)
        },
    )
}
