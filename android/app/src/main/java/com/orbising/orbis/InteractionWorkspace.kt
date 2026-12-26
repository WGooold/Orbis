package com.orbising.orbis

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ExperimentalMaterial3Api
import com.orbising.orbis.OrbisBottomSheet as ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Composable
@OptIn(ExperimentalMaterial3Api::class)
internal fun SessionControlDialog(title: String, onClose: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onClose, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        modifier = Modifier.fillMaxHeight(0.94f).testTag("session-control-sheet"), dragHandle = null,
        containerColor = MaterialTheme.colorScheme.surface, tonalElevation = 0.dp,
    ) {
        val closeSheet = sheetCloseAction(onClose)
        Column(Modifier.fillMaxWidth().weight(1f).padding(bottom = 12.dp)) {
            Row(Modifier.fillMaxWidth().then(sheetDragHandleModifier()).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(title, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
                NeumorphTextButton(L10n.tr("收起"), onClick = closeSheet)
            }
            content()
        }
    }
}

@Serializable
internal data class InteractionDraftValue(
    val input: String = "", val values: List<String> = emptyList(),
    val answers: Map<String, QuestionnaireDraft> = emptyMap(), val page: Int = 0,
)

internal class InteractionDraft(initial: InteractionDraftValue = InteractionDraftValue()) {
    var value by mutableStateOf(initial)
}

internal fun savableInteractionDraft(request: PendingInteraction, draft: InteractionDraftValue) = draft.copy(
    input = if (request.secret) "" else draft.input,
    answers = draft.answers.filterKeys { id -> request.questions.none { it.id == id && it.secret } },
)

/** Both agent backends use this workspace. Drafts live outside the dialog and survive collapse. */
@Composable
internal fun InteractionWorkspace(
    requests: List<PendingInteraction>, connected: Boolean,
    pendingCommands: Set<String>,
    respondConfirm: (PendingInteraction, Boolean) -> Unit,
    respondValue: (PendingInteraction, String) -> Unit,
    respondValues: (PendingInteraction, List<String>) -> Unit,
    respondQuestionnaire: (PendingInteraction, List<QuestionnaireAnswer>?) -> Unit,
    onCancel: (PendingInteraction) -> Unit,
    /** ADR-0049 §6.5：正在回答的请求立即收起（草稿保留），其他请求直接切到下一项。 */
    responding: Set<String> = emptySet(),
    /** 原位短状态，只在没有待展示的请求时使用。 */
    status: InteractionStatus? = null,
    availabilityHint: String? = null,
) {
    val allIds = requests.map { it.requestId }.toSet()
    @Suppress("NAME_SHADOWING") val requests = requests.filterNot { it.requestId in responding }
    val latestRequests by rememberUpdatedState(requests)
    val saver = remember {
        Saver<MutableMap<String, InteractionDraft>, String>(
            save = { drafts -> Json.encodeToString(latestRequests.associate { request ->
                request.requestId to savableInteractionDraft(request, drafts[request.requestId]?.value ?: InteractionDraftValue())
            }) },
            restore = { saved -> Json.decodeFromString<Map<String, InteractionDraftValue>>(saved)
                .mapValues { InteractionDraft(it.value) }.toMutableMap() },
        )
    }
    val drafts = rememberSaveable(saver = saver) { mutableMapOf<String, InteractionDraft>() }
    var open by rememberSaveable { mutableStateOf(false) }
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    var seenIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val ids = requests.map { it.requestId }
    // 单个确认或不支持的请求留在原位；只有可操作的新请求才自动打开面板。
    val inline = requests.singleOrNull()?.let { it.kind == "confirm" || !isMobileSupportedInteractionKind(it.kind) } == true
    LaunchedEffect(ids) {
        val newRequest = requests.firstOrNull { it.requestId !in seenIds && isMobileSupportedInteractionKind(it.kind) }?.requestId
        if (inline) open = false
        else if (newRequest != null) {
            if (!open) selectedId = newRequest
            open = true
        }
        seenIds = ids
        if (ids.isEmpty()) open = false
    }
    // 收起中的请求仍保留草稿：被拒绝后面板回到原位，答案还在。
    LaunchedEffect(allIds) { drafts.keys.retainAll(allIds) }
    // Observe even the empty state; mounting a chat with an existing approval must not replay it.
    val arrival = rememberCloudBeat(if (cloudMotionEnabled() && connected) inline && requests.singleOrNull()?.kind == "confirm" else null,
        CloudFeedback.handoffMs)
    val request = requests.find { it.requestId == selectedId } ?: requests.firstOrNull() ?: run {
        InteractionStatusView(status)
        return
    }
    if (inline) {
        val draft = drafts.getOrPut(request.requestId) { InteractionDraft() }
        InteractionPanel(
            request, request.responseCommandId in pendingCommands, respondConfirm = { respondConfirm(request, it) },
            respondValue = { respondValue(request, it) }, respondValues = { respondValues(request, it) },
            modifier = Modifier.fillMaxWidth().graphicsLayer {
                val p = cloudEase(arrival?.value ?: 1f)
                translationY = 5.dp.toPx() * (1f - p)
            }, connected = connected,
            error = request.responseError,
            draftState = draft, compact = true, availabilityHint = availabilityHint,
        )
        return
    }
    NeumorphTextButton(
        text = L10n.tr("待处理 {0} 项，{1}", requests.size, request.title), filled = true,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), onClick = { open = true },
    )
    if (open) SessionControlDialog(L10n.tr("待处理 {0} 项", requests.size), onClose = { open = false }) {
        if (requests.size > 1) Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            requests.forEachIndexed { index, item ->
                NeumorphTextButton("${index + 1}. ${item.title}", filled = item.requestId == request.requestId,
                    onClick = { selectedId = item.requestId })
            }
        }
        val submitting = request.responseCommandId in pendingCommands
        val message = request.responseError
        val draft = drafts.getOrPut(request.requestId) { InteractionDraft(InteractionDraftValue(input = request.initialValue.orEmpty())) }
        key(request.requestId) {
            if (request.kind == "questionnaire") QuestionnairePanel(
                request, submitting, message,
                onSubmit = { respondQuestionnaire(request, it) }, onCancel = { respondQuestionnaire(request, null) },
                modifier = Modifier.weight(1f), connected = connected, draftState = draft, availabilityHint = availabilityHint,
            ) else InteractionPanel(
                request, submitting, respondConfirm = { respondConfirm(request, it) },
                respondValue = { respondValue(request, it) }, respondValues = { respondValues(request, it) },
                modifier = Modifier.weight(1f), connected = connected, error = message, draftState = draft,
                onCancel = { onCancel(request) }, availabilityHint = availabilityHint,
            )
        }
    }
}

/** 原面板位置的覆盖式短状态（V06）：不插入消息行、不推动正文；确认前带轻量处理中标记，结算后约 2.5 秒消失（V16）。 */
@Composable
private fun InteractionStatusView(status: InteractionStatus?) {
    status ?: return
    NeumorphSurface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).testTag("interaction-status"),
        shape = RemoteUi.ControlShape, style = NeumorphStyle.Pressed,
    ) {
        Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).padding(horizontal = 14.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (status.pending) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            Text(status.text, style = MaterialTheme.typography.bodyMedium, maxLines = 2)
        }
    }
}
