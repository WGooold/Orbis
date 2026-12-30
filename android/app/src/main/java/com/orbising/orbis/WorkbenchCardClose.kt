package com.orbising.orbis

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

/** Keep the released row just for its exit, even if a local Host replies in one frame. */
private data class LeavingCard<T>(val row: T, val index: Int)

private data class LeavingGroup(
    val card: BotWorkbenchGroup,
    val targets: Set<WorkbenchCloseTarget>,
    val index: Int,
)

private data class PendingWorkbenchReview(
    val targets: Set<WorkbenchCloseTarget>,
    val animate: Boolean,
)

private fun <T> List<T>.presented(
    leaving: Map<WorkbenchCloseTarget, LeavingCard<T>>,
    pending: Set<WorkbenchCloseTarget>,
    target: (T) -> WorkbenchCloseTarget?,
): List<T> {
    if (leaving.isEmpty() && pending.isEmpty()) return this
    // Keep only one copy of the row even if the worker changed status during its exit.
    val leavingIds = leaving.keys.mapTo(mutableSetOf()) { it.itemId }
    val rows = filterTo(mutableListOf()) { row ->
        val key = target(row)
        key !in pending && key?.itemId !in leavingIds
    }
    for (exit in leaving.values.sortedBy { it.index }) rows.add(exit.index.coerceAtMost(rows.size), exit.row)
    return rows
}

private fun List<BotWorkbenchGroup>.presentedGroups(
    leavingGroups: Map<String, LeavingGroup>,
    leavingItems: Map<WorkbenchCloseTarget, LeavingCard<BotDispatchItemUi>>,
    pending: Set<WorkbenchCloseTarget>,
): List<BotWorkbenchGroup> {
    if (leavingGroups.isEmpty() && leavingItems.isEmpty() && pending.isEmpty()) return this
    val rows = mutableListOf<BotWorkbenchGroup>()
    for (card in this) {
        val gid = card.group.groupId
        if (gid in leavingGroups) continue
        val targets = card.closeTargets()
        if (targets.isNotEmpty() && pending.containsAll(targets)) continue
        val members = card.members.presented(leavingItems, pending) { it.closeTarget() }
        rows.add(if (members === card.members) card else BotWorkbenchGroup(card.group, members))
    }
    for (exit in leavingGroups.values.sortedBy { it.index }) {
        rows.add(exit.index.coerceAtMost(rows.size), exit.card)
    }
    return rows
}

internal class WorkbenchCardActions(
    val items: List<BotDispatchItemUi>,
    val groups: List<BotWorkbenchGroup>,
    val records: List<BotSettledRecordUi>,
    val receiptCount: Int,
    val eligible: Set<WorkbenchCloseTarget>,
    val selected: Set<WorkbenchCloseTarget>,
    val departing: Set<WorkbenchCloseTarget>,
    val departingGroupIds: Set<String>,
    val onDeparted: (WorkbenchCloseTarget) -> Unit,
    val onGroupDeparted: (String) -> Unit,
    val toggle: (WorkbenchCloseTarget) -> Unit,
    val toggleGroup: (Set<WorkbenchCloseTarget>) -> Unit,
    val clear: () -> Unit,
    val clearReceipts: () -> Unit,
    val close: (Set<WorkbenchCloseTarget>) -> Boolean,
    val closeImmediate: (Set<WorkbenchCloseTarget>) -> Boolean,
) {
    val selecting get() = selected.isNotEmpty()
    fun canClose(target: WorkbenchCloseTarget): Boolean = target in eligible
    fun canClose(targets: Set<WorkbenchCloseTarget>): Boolean = targets.isNotEmpty() && eligible.containsAll(targets)
}

@Composable
internal fun rememberWorkbenchActions(
    state: RemoteState,
    board: BotWorkbench,
    onClose: (WorkbenchCloseRequest) -> Boolean,
): WorkbenchCardActions {
    val host = state.hostId
    val snap = state.botSnapshot
    val bot = snap?.botId
    val active = LocalPageActive.current
    val haptic = LocalHapticFeedback.current
    val receipts = snap?.settledRecords.orEmpty()
    val records = remember(receipts) { receipts.takeLast(6) }
    val pending = remember(state.pendingWorkbenchCloses, bot) { state.closingWorkbenchCards(bot.orEmpty()) }
    var leavingItems by remember(host, bot) { mutableStateOf(emptyMap<WorkbenchCloseTarget, LeavingCard<BotDispatchItemUi>>()) }
    var leavingGroups by remember(host, bot) { mutableStateOf(emptyMap<String, LeavingGroup>()) }
    var leavingRecords by remember(host, bot) { mutableStateOf(emptyMap<WorkbenchCloseTarget, LeavingCard<BotSettledRecordUi>>()) }
    val departingGroupTargets = remember(leavingGroups) {
        leavingGroups.values.flatMapTo(mutableSetOf()) { it.targets }
    }
    val departing = leavingItems.keys + leavingRecords.keys + departingGroupTargets
    val eligible = remember(board, records, pending, departing) { board.closeTargets(records) - pending - departing }
    var selection by remember(host, bot, active, state.e2eReady) { mutableStateOf(emptySet<WorkbenchCloseTarget>()) }
    var review by remember(host, bot, active, state.e2eReady) { mutableStateOf<PendingWorkbenchReview?>(null) }
    val selected = selection.intersect(eligible)
    SelectionBackPriority(selected.isNotEmpty()) { selection = emptySet() }
    LaunchedEffect(eligible) {
        selection = selection.intersect(eligible)
        if (!eligible.containsAll(review?.targets.orEmpty())) review = null
    }

    fun submit(targets: Set<WorkbenchCloseTarget>, animate: Boolean): Boolean {
        if (host == null || bot == null || !active || targets.isEmpty() || !eligible.containsAll(targets)) return false
        if (!onClose(WorkbenchCloseRequest(host, bot, targets))) return false
        selection -= targets
        if (!animate) return true
        val wholeGroups = board.groups.mapIndexedNotNull { index, card ->
            val groupTargets = card.closeTargets()
            if (groupTargets.isNotEmpty() && targets.containsAll(groupTargets)) {
                card.group.groupId to LeavingGroup(card, groupTargets, index)
            } else null
        }
        val wholeGroupIds = wholeGroups.mapTo(mutableSetOf()) { it.first }
        leavingGroups = leavingGroups + wholeGroups
        val memberDepartures = board.groups.filterNot { it.group.groupId in wholeGroupIds }.flatMap { card ->
            card.members.mapIndexedNotNull { index, row ->
                row.closeTarget()?.takeIf { it in targets }?.let { it to LeavingCard(row, index) }
            }
        }
        leavingItems = leavingItems + board.items.mapIndexedNotNull { index, row ->
            row.closeTarget()?.takeIf { it in targets }?.let { it to LeavingCard(row, index) }
        } + memberDepartures
        leavingRecords = leavingRecords + records.mapIndexedNotNull { index, row ->
            row.closeTarget().takeIf { it in targets }?.let { it to LeavingCard(row, index) }
        }
        return true
    }
    // Dialog actions run after the shared dismiss animation. Never reinterpret the
    // reviewed IDs against a later selection or newly started worker.
    val submitCurrent by rememberUpdatedState<(Set<WorkbenchCloseTarget>, Boolean) -> Boolean>({ targets, animate ->
        submit(targets, animate)
    })
    review?.takeIf { eligible.containsAll(it.targets) }?.let { pendingReview ->
        NeumorphDialog(
            onDismissRequest = { review = null },
            title = { Text(L10n.tr("关闭工作台卡片？")) },
            text = { Text(L10n.tr("将停止其中仍在运行或等待处理的任务。跟踪的会话只取消跟踪，历史记录和代码会保留。")) },
            dismissButton = { NeumorphTextButton(L10n.tr("取消"), { review = null }) },
            confirmButton = {
                NeumorphTextButton(L10n.tr("停止并关闭"), {
                    review = null
                    submitCurrent(pendingReview.targets, pendingReview.animate)
                }, danger = true)
            },
        )
    }
    fun requestClose(targets: Set<WorkbenchCloseTarget>, animate: Boolean): Boolean {
        if (targets.isEmpty() || !eligible.containsAll(targets)) return false
        return if (targets.any { it.kind == WorkbenchCloseKind.Stop }) {
            review = PendingWorkbenchReview(targets, animate)
            false
        } else submit(targets, animate)
    }
    return WorkbenchCardActions(
        items = board.items.presented(leavingItems, pending) { it.closeTarget() },
        groups = board.groups.presentedGroups(leavingGroups, leavingItems, pending),
        records = records.presented(leavingRecords, pending) { it.closeTarget() },
        receiptCount = receipts.size,
        eligible = eligible,
        selected = selected,
        departing = departing,
        departingGroupIds = leavingGroups.keys,
        onDeparted = { leavingItems -= it; leavingRecords -= it },
        onGroupDeparted = { leavingGroups -= it },
        toggle = { target ->
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            selection = if (target in selected) selected - target else selected + target
        },
        toggleGroup = { targets ->
            val valid = targets.intersect(eligible)
            if (valid.isNotEmpty()) {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                selection = if (selected.containsAll(valid)) selected - valid else selected + valid
            }
        },
        clear = { selection = emptySet() },
        clearReceipts = { selection = selection.filterNot { it.kind == WorkbenchCloseKind.Settled }.toSet() },
        close = { targets -> requestClose(targets, animate = true) },
        closeImmediate = { targets -> requestClose(targets, animate = false) },
    )
}

/** No fake tap action for cards without an original session. Their long press and
 * accessibility close action are still available, just like the expanded receipts. */
@Composable
internal fun ClosableWorkbenchCard(
    tag: String,
    target: WorkbenchCloseTarget?,
    actions: WorkbenchCardActions,
    onOpen: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    if (target == null) {
        BotWorkbenchCard(Modifier.testTag(tag), onOpen.takeUnless { actions.selecting }, spacing = 6.dp, content = content)
        return
    }
    val leaving = target in actions.departing
    val checked = target in actions.selected
    val selecting = actions.selecting
    val toggle by rememberUpdatedState({ actions.toggle(target) })
    val select = { if (!checked) toggle() }
    SwipeCloseBox(
        modifier = Modifier.fillMaxWidth().then(if (leaving) Modifier.clearAndSetSemantics {} else Modifier),
        enabled = !leaving, selecting = selecting, identity = target, progressTag = "$tag-close-progress",
        departure = target.takeIf { leaving }, onDeparted = { actions.onDeparted(target) },
        onClose = { actions.close(setOf(target)) }, needsReview = { target.kind == WorkbenchCloseKind.Stop },
    ) { swipe, dragging ->
        val card = swipe.testTag(tag).semantics {
            selected = checked
            if (!selecting) {
                onLongClick(L10n.tr("选择卡片")) { select(); true }
                customActions = listOf(CustomAccessibilityAction(L10n.tr("关闭")) { actions.close(setOf(target)); true })
            } else onClick(L10n.tr("选择卡片"), action = null)
        }
        val longPressOnly = if (onOpen == null && !selecting && !leaving) Modifier.pointerInput(target) {
            detectTapGestures(onLongPress = { toggle() })
        } else Modifier
        BotWorkbenchCard(
            modifier = card.then(longPressOnly),
            onOpen = when {
                leaving -> null
                selecting -> toggle
                onOpen != null -> { { if (!dragging) onOpen() } }
                else -> null
            },
            onLongClick = if (!selecting && !leaving) select else null,
            selectionMode = selecting, selectionSelected = checked,
            spacing = 6.dp, contentPadding = if (target.kind == WorkbenchCloseKind.Settled) 12.dp else 16.dp,
            content = content,
        )
    }
}
