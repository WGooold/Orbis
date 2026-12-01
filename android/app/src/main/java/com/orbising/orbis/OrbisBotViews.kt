package com.orbising.orbis

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.orbising.orbis.NeumorphDialog as AlertDialog

internal fun botStatusSummary(snap: HostBotSnapshotUi?): String {
    if (snap == null) return L10n.tr("空闲")
    if (snap.needsYouCount > 0) return L10n.tr("{0} 个等待审批", snap.needsYouCount)
    if (snap.runningCount > 0) return L10n.tr("{0} 个运行中", snap.runningCount)
    if (snap.status == "running") return L10n.tr("运行中")
    return snap.agentKind ?: L10n.tr("空闲")
}

@Composable
private fun OrbisBotStatusDot(status: String, palette: OrbisPalette) {
    val dotColor = when (status) {
        "needs_you" -> palette.warning
        "running", "completed" -> palette.success
        "failed" -> palette.danger
        else -> palette.faint
    }
    val hollow = status == "idle" || status == "offline"
    Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
        Canvas(Modifier.size(8.dp)) {
            if (hollow) drawCircle(color = dotColor, style = Stroke(width = 1.5.dp.toPx()))
            else drawCircle(color = dotColor)
        }
    }
}

@Composable
internal fun OrbisBotHomeCard(
    state: RemoteState,
    onOpenBot: () -> Unit,
    onOpenRuntime: (String) -> Unit,
    onOpenSettings: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    NeumorphSurface(modifier = modifier.fillMaxWidth().testTag("orbis-bot-card"), shape = RemoteUi.CardShape, contentPadding = 16.dp) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(
                    modifier = Modifier.weight(1f).heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-open").clickable(
                        enabled = state.e2eReady && !state.botBusy,
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null, role = Role.Button,
                    ) {
                        val rid = snap?.runtimeId
                        if (rid != null && rid in state.runtimes) onOpenRuntime(rid) else onOpenBot()
                    },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    OrbisBotStatusDot(status = snap?.status ?: "idle", palette = palette)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(snap?.name ?: L10n.tr("电脑总管"), style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold, color = palette.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(botStatusSummary(snap), style = MaterialTheme.typography.labelLarge.copy(fontFeatureSettings = "tnum"), color = if (snap?.status == "needs_you" || (snap?.needsYouCount ?: 0) > 0) palette.warning else palette.muted, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                NeumorphIconButton(
                    onClick = onOpenSettings,
                    icon = OrbisSymbols.Tune,
                    contentDescription = L10n.tr("总管设置"),
                    enabled = state.e2eReady,
                    compact = true,
                    modifier = Modifier.testTag("orbis-bot-settings"),
                )
            }
            val items = snap?.items.orEmpty()
            if (items.isNotEmpty()) {
                Column(Modifier.fillMaxWidth().background(palette.material.lift, RoundedCornerShape(12.dp))) {
                    items.take(4).forEach { item ->
                        val targetRid = item.runtimeId?.takeIf { it in state.runtimes }
                        Row(
                            modifier = Modifier.fillMaxWidth().heightIn(min = RemoteUi.TouchTarget)
                                .testTag("orbis-bot-item-${item.id}")
                                .then(if (targetRid != null) Modifier.clickable(role = Role.Button) { onOpenRuntime(targetRid) } else Modifier)
                                .padding(horizontal = 12.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OrbisBotStatusDot(status = item.status, palette = palette)
                            Text(item.title, modifier = Modifier.weight(1f), style = MaterialTheme.typography.labelLarge, color = palette.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(if (item.status == "needs_you") L10n.tr("等待审批") else if (item.status == "running") L10n.tr("运行中") else item.agentKind,
                                style = MaterialTheme.typography.bodySmall, color = if (item.status == "needs_you") palette.warning else palette.muted, maxLines = 1)
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun OrbisBotSettingsSheet(state: RemoteState, model: RemoteViewModel, onDismiss: () -> Unit) {
    val palette = LocalOrbisPalette.current
    val snap = state.botSnapshot
    var selectedAgent by rememberSaveable { mutableStateOf("") }
    var allowApprovalDelegation by rememberSaveable { mutableStateOf(false) }
    var soulText by rememberSaveable { mutableStateOf("") }
    var memoryText by rememberSaveable { mutableStateOf("") }
    var loadedRevision by rememberSaveable { mutableIntStateOf(-1) }
    var pendingSaveFromRevision by rememberSaveable { mutableIntStateOf(-1) }
    var confirmResetOpen by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(state.hostId, state.e2eReady, state.supportsHostBot) {
        if (state.e2eReady && state.supportsHostBot && snap == null) model.refreshHostBot()
    }
    LaunchedEffect(snap?.revision) {
        if (snap != null) {
            if (pendingSaveFromRevision >= 0 && snap.revision > pendingSaveFromRevision) {
                pendingSaveFromRevision = -1
                onDismiss()
                return@LaunchedEffect
            }
            if (snap.revision != loadedRevision) {
                selectedAgent = snap.agentKind ?: snap.availableAgents.firstOrNull().orEmpty()
                allowApprovalDelegation = snap.allowApprovalDelegation
                soulText = snap.soul; memoryText = snap.memory; loadedRevision = snap.revision
            }
        }
    }
    if (confirmResetOpen) {
        AlertDialog(
            onDismissRequest = { confirmResetOpen = false },
            title = { Text(snap?.name ?: L10n.tr("电脑总管"), fontWeight = FontWeight.SemiBold) },
            text = { Text(L10n.tr("要开启新的总管对话吗？当前对话仍保留在会话目录中。")) },
            confirmButton = {
                TextButton(
                    onClick = { confirmResetOpen = false; model.resetHostBotSession() },
                    modifier = Modifier.testTag("orbis-bot-reset-confirm"),
                ) { Text(L10n.tr("开启新对话")) }
            },
            dismissButton = {
                TextButton(onClick = { confirmResetOpen = false }) { Text(L10n.tr("取消")) }
            },
        )
    }
    OrbisBottomSheet(onDismissRequest = onDismiss, maxHeightFraction = 0.92f) {
        Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 24.dp).testTag("orbis-bot-settings-sheet"), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(L10n.tr("总管设置"), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold, color = palette.ink, modifier = Modifier.weight(1f))
                NeumorphIconButton(onClick = onDismiss, icon = OrbisSymbols.Close, contentDescription = L10n.tr("关闭"), compact = true)
            }
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                val agents = snap?.availableAgents.orEmpty()
                if (agents.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(L10n.tr("承载 Agent"), style = MaterialTheme.typography.labelLarge, color = palette.muted)
                        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            agents.forEach { kind ->
                                val chosen = selectedAgent == kind
                                NeumorphSurface(
                                    Modifier.heightIn(min = RemoteUi.TouchTarget).testTag("orbis-bot-agent-$kind").semantics { selected = chosen },
                                    shape = RemoteUi.ControlShape, style = if (chosen) NeumorphStyle.Pressed else NeumorphStyle.Raised,
                                    shadowScale = 0.45f, onClick = { selectedAgent = kind },
                                ) {
                                    Box(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), contentAlignment = Alignment.Center) {
                                        Text(kind, style = MaterialTheme.typography.labelLarge, fontWeight = if (chosen) FontWeight.SemiBold else FontWeight.Normal, color = if (chosen) palette.accent else palette.muted)
                                    }
                                }
                            }
                        }
                    }
                }
                NeumorphSurface(modifier = Modifier.fillMaxWidth(), shape = RemoteUi.ControlShape, contentPadding = 14.dp) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(L10n.tr("允许总管代批权限"), style = MaterialTheme.typography.labelLarge, color = palette.ink)
                            Text(L10n.tr("开启后，总管可替子会话单次批准权限请求；你仍可在手机端亲自拍板。"), style = MaterialTheme.typography.bodySmall, color = palette.muted)
                        }
                        androidx.compose.material3.Switch(
                            checked = allowApprovalDelegation,
                            onCheckedChange = { allowApprovalDelegation = it },
                            modifier = Modifier.testTag("orbis-bot-approval-delegation"),
                        )
                    }
                }
                NeumorphTextField(soulText, { soulText = it }, modifier = Modifier.testTag("orbis-bot-soul-input"), label = { Text(L10n.tr("行事准则")) }, minLines = 4, maxLines = 8, enabled = state.e2eReady && !state.botBusy)
                NeumorphTextField(memoryText, { memoryText = it }, modifier = Modifier.testTag("orbis-bot-memory-input"), label = { Text(L10n.tr("长期记忆")) }, minLines = 4, maxLines = 8, enabled = state.e2eReady && !state.botBusy)
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End)) {
                    NeumorphTextButton(
                        L10n.tr("开启新对话"),
                        { confirmResetOpen = true },
                        modifier = Modifier.testTag("orbis-bot-reset"),
                        enabled = state.e2eReady && !state.botBusy && snap != null,
                        dismissOnClick = false,
                    )
                    NeumorphTextButton(
                        L10n.tr("保存总管设置"),
                        {
                            snap?.let {
                                pendingSaveFromRevision = it.revision
                                model.configureHostBot(it.revision, selectedAgent.ifBlank { null }, soulText, memoryText, allowApprovalDelegation)
                            }
                        },
                        modifier = Modifier.testTag("orbis-bot-save"),
                        enabled = state.e2eReady && !state.botBusy && snap != null,
                        filled = true,
                        dismissOnClick = false,
                    )
                }
            }
        }
    }
}
