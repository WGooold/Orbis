package com.orbising.orbis

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.CopyOnWriteArraySet

class InteractionNotifier(private val context: Context) {
    private val notifications = context.getSystemService(NotificationManager::class.java)
    private val preferences = context.getSharedPreferences("orbis_reply_completion_receipts", Context.MODE_PRIVATE)
    private val replyReceipts = ReplyCompletionReceipts(preferences.getStringSet("seen", emptySet()).orEmpty())
    private val desktopDedupLock = Any()
    private val seenDesktopNotifications = LinkedHashSet<String>()
    private val liveActivityLock = Any()
    private val liveSnapshots = LinkedHashMap<String, LiveActivitySnapshot>()

    internal data class LiveActivitySnapshot(
        val hostId: String,
        val hostName: String,
        val runningCount: Int,
        val pendingCount: Int,
        val focusTitle: String,
        val focusSubtitle: String,
        val agentKind: String?,
        val openBot: Boolean,
    )

    init {
        instances.add(WeakReference(this))
        notifications?.createNotificationChannel(NotificationChannel(
            CHANNEL_ID,
            L10n.tr("Orbis 交互请求"),
            NotificationManager.IMPORTANCE_HIGH,
        ))
        notifications?.createNotificationChannel(NotificationChannel(
            REPLY_CHANNEL_ID,
            L10n.tr("回复完成"),
            NotificationManager.IMPORTANCE_DEFAULT,
        ))
        notifications?.createNotificationChannel(NotificationChannel(
            DESKTOP_NOTIFICATION_CHANNEL_ID,
            L10n.tr("电脑通知推送"),
            NotificationManager.IMPORTANCE_HIGH,
        ))
        notifications?.createNotificationChannel(NotificationChannel(
            LIVE_ACTIVITY_CHANNEL_ID,
            L10n.tr("Orbis 实时活动"),
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            setShowBadge(false)
        })
    }

    private fun hasNotificationPermission(): Boolean =
        notifications != null &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

    private fun buildMainPendingIntent(
        requestCode: Int,
        openBot: Boolean,
        workbench: Boolean = false,
        hostId: String? = null,
        openRemoteDesktop: Boolean = false,
    ): PendingIntent {
        val launchIntent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .apply {
                if (workbench) putExtra(EXTRA_OPEN_WORKBENCH, true)
                if (openBot) putExtra(EXTRA_OPEN_BOT, true)
                if (!hostId.isNullOrBlank()) putExtra(EXTRA_OPEN_HOST_ID, hostId)
                if (openRemoteDesktop) putExtra(EXTRA_OPEN_REMOTE_DESKTOP, true)
            }
        return PendingIntent.getActivity(
            context,
            requestCode,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    internal fun showReplyCompleted(reply: ConfirmedReplyCompletion, openBot: Boolean = false) {
        if (!replyReceipts.claim(reply.identity)) return
        preferences.edit().putStringSet("seen", replyReceipts.snapshot()).apply()
        if (!hasNotificationPermission()) return
        val intent = buildMainPendingIntent(if (openBot) 101 else 0, openBot)
        val badgeText = L10n.tr("回复完成")
        val builder = Notification.Builder(context, REPLY_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(badgeText)
            .setContentText(reply.runtimeName)
            .setCategory(Notification.CATEGORY_STATUS)
            .setGroup(GROUP_REPLIES)
            .setContentIntent(intent)
            .setAutoCancel(true)
        PorcelainNotificationRenderer.applyToBuilder(
            context = context,
            builder = builder,
            spec = PorcelainNotificationSpec(
                sourceLabel = "Orbis",
                badgeLabel = badgeText,
                title = reply.runtimeName.ifBlank { badgeText },
                body = badgeText,
                timeLabel = formatShortClock(System.currentTimeMillis()),
                kind = PorcelainNotificationKind.Completed,
            ),
        )
        notifications.notify(reply.identity, 0, builder.build())
    }

    fun show(runtimeName: String, request: PendingInteraction, openBot: Boolean = false) {
        if (!hasNotificationPermission()) return
        val intent = buildMainPendingIntent(request.requestId.hashCode(), openBot)
        val badgeText = L10n.tr("等待交互")
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(request.title)
            .setContentText(runtimeName)
            .setCategory(Notification.CATEGORY_CALL)
            .setGroup(GROUP_INTERACTIONS)
            .setContentIntent(intent)
            .setAutoCancel(true)
        PorcelainNotificationRenderer.applyToBuilder(
            context = context,
            builder = builder,
            spec = PorcelainNotificationSpec(
                sourceLabel = runtimeName.ifBlank { "Orbis" },
                badgeLabel = badgeText,
                title = request.title.ifBlank { badgeText },
                body = runtimeName,
                timeLabel = formatShortClock(System.currentTimeMillis()),
                kind = PorcelainNotificationKind.Attention,
            ),
        )
        notifications.notify(request.requestId.hashCode(), builder.build())
    }

    internal fun showBotNeedsYou(botName: String, itemId: String, requestId: String, summary: String) {
        if (!hasNotificationPermission()) return
        val tag = "bot-needs-you:$itemId:$requestId"
        val intent = buildMainPendingIntent(tag.hashCode(), openBot = true, workbench = true)
        val badgeText = L10n.tr("待确认")
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(botName)
            .setContentText(summary)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setGroup(GROUP_INTERACTIONS)
            .setContentIntent(intent)
            .setAutoCancel(true)
        PorcelainNotificationRenderer.applyToBuilder(
            context = context,
            builder = builder,
            spec = PorcelainNotificationSpec(
                sourceLabel = botName.ifBlank { "Orbis Bot" },
                badgeLabel = badgeText,
                title = summary.ifBlank { botName },
                body = botName,
                timeLabel = formatShortClock(System.currentTimeMillis()),
                kind = PorcelainNotificationKind.Attention,
            ),
        )
        notifications.notify(tag, 0, builder.build())
    }

    internal fun showDesktopNotification(
        hostId: String,
        hostName: String?,
        event: HostDesktopNotificationEvent,
    ) {
        val dedupKey = "$hostId\u0000${event.notificationId}"
        synchronized(desktopDedupLock) {
            if (!seenDesktopNotifications.add(dedupKey)) return
            while (seenDesktopNotifications.size > MAX_SEEN_DESKTOP_NOTIFICATIONS) {
                val oldest = seenDesktopNotifications.iterator()
                if (!oldest.hasNext()) break
                oldest.next()
                oldest.remove()
            }
        }
        if (!hasNotificationPermission()) return
        val cleanApp = event.appName?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTitle = event.title.trim()
        val cleanSubtitle = event.subtitle?.trim()?.takeIf { it.isNotEmpty() }
        val cleanBody = event.body?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedHost = hostName?.trim()?.takeIf { it.isNotEmpty() } ?: L10n.tr("电脑")
        val displayTitle = when {
            cleanApp != null && cleanTitle.isNotEmpty() && !cleanTitle.equals(cleanApp, ignoreCase = true) ->
                "$cleanApp · $cleanTitle"
            cleanTitle.isNotEmpty() -> cleanTitle
            cleanApp != null -> cleanApp
            else -> resolvedHost
        }
        val displayBody = listOfNotNull(cleanSubtitle, cleanBody)
            .joinToString("\n")
            .ifEmpty { cleanTitle }
        val tag = "desktop-notif:$hostId:${event.notificationId}"
        val pendingIntent = buildMainPendingIntent(
            requestCode = tag.hashCode(),
            openBot = false,
            hostId = hostId,
            openRemoteDesktop = true,
        )
        val whenMs = event.createdAt.takeIf { it > 0L } ?: System.currentTimeMillis()
        val builder = Notification.Builder(context, DESKTOP_NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(displayTitle)
            .setSubText(resolvedHost)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setGroup("orbis.desktop.$hostId")
            .setWhen(whenMs)
            .setShowWhen(true)
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
        if (displayBody.isNotEmpty()) {
            builder.setContentText(displayBody)
        }
        val customApplied = PorcelainNotificationRenderer.applyToBuilder(
            context = context,
            builder = builder,
            spec = PorcelainNotificationSpec(
                sourceLabel = resolvedHost,
                badgeLabel = cleanApp ?: L10n.tr("电脑"),
                title = cleanTitle.ifEmpty { displayTitle },
                body = displayBody.ifEmpty { resolvedHost },
                timeLabel = formatShortClock(whenMs),
                kind = PorcelainNotificationKind.Desktop,
            ),
        )
        if (!customApplied && displayBody.isNotEmpty()) {
            builder.setStyle(Notification.BigTextStyle().bigText(displayBody))
        }
        notifications.notify(tag, 0, builder.build())
    }

    /**
     * Projects active running & attention sessions into a silent, ongoing Tactile Porcelain & Cloud
     * Rhythm Live Activity notification card on Android (counterpart to iOS Live Activities),
     * automatically cancelling as soon as all tasks on that computer return to idle.
     */
    internal fun syncLiveActivity(
        hostId: String?,
        hostName: String?,
        state: RemoteState,
    ) {
        val cleanHostId = hostId?.trim()?.takeIf { it.isNotEmpty() } ?: return
        if (!state.e2eReady || state.runtimes.isEmpty()) {
            clearLiveActivity(cleanHostId)
            return
        }
        val activeRuntimes = state.runtimes.values.filter { rt ->
            val pendingInConv = state.conversations[rt.runtimeId]?.interactions?.values
                ?.count { isMobileSupportedInteractionKind(it.kind) } ?: 0
            val status = rt.presentationStatus
            pendingInConv > 0 || status in LIVE_ACTIVE_STATUSES
        }
        if (activeRuntimes.isEmpty()) {
            clearLiveActivity(cleanHostId)
            return
        }

        var runningCount = 0
        var pendingCount = 0
        var focusRuntime: RuntimeSummary? = null
        var focusPendingTitle: String? = null

        for (rt in activeRuntimes) {
            val requests = state.conversations[rt.runtimeId]?.interactions?.values
                ?.filter { isMobileSupportedInteractionKind(it.kind) }
                .orEmpty()
            val waitingStatus = rt.presentationStatus in LIVE_WAITING_STATUSES
            if (requests.isNotEmpty() || waitingStatus) {
                pendingCount += maxOf(1, requests.size)
                if (focusRuntime == null || focusPendingTitle == null) {
                    focusRuntime = rt
                    focusPendingTitle = requests.firstOrNull()?.title?.takeIf { it.isNotBlank() }
                        ?: L10n.tr("等待交互")
                }
            } else {
                runningCount += 1
                if (focusRuntime == null) {
                    focusRuntime = rt
                }
            }
        }

        val chosen = focusRuntime ?: activeRuntimes.first()
        val resolvedHost = hostName?.trim()?.takeIf { it.isNotEmpty() } ?: L10n.tr("电脑")
        val agentKind = chosen.agentKind ?: AgentCatalog.runtimeAgentKind(chosen.runtimeId)
        val sessionLabel = chosen.sessionName?.trim()?.takeIf { it.isNotEmpty() }
            ?: state.sessions[chosen.sessionId]?.name?.trim()?.takeIf { it.isNotEmpty() }
            ?: state.runtimeDisplayName(chosen)
        val subtitle = focusPendingTitle ?: agentTitle(agentKind)
        val snapshot = LiveActivitySnapshot(
            hostId = cleanHostId,
            hostName = resolvedHost,
            runningCount = runningCount,
            pendingCount = pendingCount,
            focusTitle = sessionLabel,
            focusSubtitle = subtitle,
            agentKind = agentKind,
            openBot = state.prefersBotHome(OrbisAppModeState.current),
        )

        val changed = synchronized(liveActivityLock) {
            val prev = liveSnapshots[cleanHostId]
            if (prev == snapshot) {
                false
            } else {
                liveSnapshots[cleanHostId] = snapshot
                true
            }
        }
        if (changed) {
            postLiveActivitySnapshot(snapshot)
        }
    }

    internal fun clearLiveActivity(hostId: String?) {
        val cleanHostId = hostId?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val removed = synchronized(liveActivityLock) {
            liveSnapshots.remove(cleanHostId) != null
        }
        if (removed) {
            runCatching { notifications?.cancel(liveActivityTag(cleanHostId), LIVE_ACTIVITY_NOTIFICATION_ID) }
        }
    }

    private fun refreshLiveActivities() {
        val active = synchronized(liveActivityLock) { liveSnapshots.values.toList() }
        for (snapshot in active) {
            postLiveActivitySnapshot(snapshot)
        }
    }

    private fun postLiveActivitySnapshot(snapshot: LiveActivitySnapshot) {
        if (!hasNotificationPermission()) return
        val dark = PorcelainNotificationRenderer.resolveDark(context)
        val isAttention = snapshot.pendingCount > 0
        val badgeText = when {
            snapshot.pendingCount > 0 && snapshot.runningCount > 0 ->
                L10n.tr("待处理 {0} 项", snapshot.pendingCount) + " · " +
                    L10n.tr("{0} 个运行中", snapshot.runningCount)
            snapshot.pendingCount > 0 ->
                L10n.tr("待处理 {0} 项", snapshot.pendingCount)
            snapshot.runningCount <= 1 ->
                L10n.tr("运行中")
            else ->
                L10n.tr("{0} 个运行中", snapshot.runningCount)
        }
        val (iconRes, tintIcon, tintOverride) = PorcelainNotificationRenderer.resolveAgentMedallionIcon(
            agentKind = snapshot.agentKind,
            dark = dark,
        )
        val tag = liveActivityTag(snapshot.hostId)
        val intent = buildMainPendingIntent(
            requestCode = tag.hashCode(),
            openBot = snapshot.openBot,
            hostId = snapshot.hostId,
        )
        val extras = Bundle().apply {
            // Android 15/16 Live Updates / OEM Ongoing Capsule promotion hint
            putBoolean("android.requestPromotedOngoing", true)
        }
        val builder = Notification.Builder(context, LIVE_ACTIVITY_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle("${snapshot.hostName} · $badgeText")
            .setContentText(snapshot.focusTitle)
            .setSubText(snapshot.hostName)
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setGroup("orbis.live_activity.${snapshot.hostId}")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .addExtras(extras)
            .setContentIntent(intent)

        PorcelainNotificationRenderer.applyToBuilder(
            context = context,
            builder = builder,
            spec = PorcelainNotificationSpec(
                sourceLabel = snapshot.hostName,
                badgeLabel = badgeText,
                title = snapshot.focusTitle,
                body = snapshot.focusSubtitle,
                kind = if (isAttention) PorcelainNotificationKind.Attention else PorcelainNotificationKind.Running,
                iconRes = iconRes,
                tintIcon = tintIcon,
                iconTintArgbOverride = tintOverride,
                showLeadingMedallion = iconRes != R.drawable.ic_stat_orbis,
            ),
        )
        notifications.notify(tag, LIVE_ACTIVITY_NOTIFICATION_ID, builder.build())
    }

    private fun liveActivityTag(hostId: String): String = "orbis-live-activity:$hostId"

    private fun formatShortClock(epochMillis: Long): String = runCatching {
        DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(epochMillis))
    }.getOrDefault("")

    companion object {
        const val EXTRA_OPEN_WORKBENCH = "com.orbising.orbis.EXTRA_OPEN_WORKBENCH"
        const val EXTRA_OPEN_BOT = "com.orbising.orbis.EXTRA_OPEN_BOT"
        const val EXTRA_OPEN_HOST_ID = "com.orbising.orbis.EXTRA_OPEN_HOST_ID"
        const val EXTRA_OPEN_REMOTE_DESKTOP = "com.orbising.orbis.EXTRA_OPEN_REMOTE_DESKTOP"
        // Stable Android channel ID preserves the user's existing notification settings.
        private const val CHANNEL_ID = "pi_remote_interactions"
        private const val REPLY_CHANNEL_ID = "orbis_reply_completion"
        private const val DESKTOP_NOTIFICATION_CHANNEL_ID = "orbis_desktop_notifications"
        private const val LIVE_ACTIVITY_CHANNEL_ID = "orbis_live_activity"
        private const val LIVE_ACTIVITY_NOTIFICATION_ID = 4102
        private const val GROUP_INTERACTIONS = "orbis.interactions"
        private const val GROUP_REPLIES = "orbis.replies"
        private const val MAX_SEEN_DESKTOP_NOTIFICATIONS = 256

        private val LIVE_WAITING_STATUSES = setOf(
            "waiting",
            "waiting_interaction",
            "waiting_local_interaction",
        )
        private val LIVE_ACTIVE_STATUSES = LIVE_WAITING_STATUSES + setOf(
            "running",
            "compacting",
            "starting",
            "background",
        )

        private val instances = CopyOnWriteArraySet<WeakReference<InteractionNotifier>>()

        internal fun refreshAllLiveActivities() {
            for (ref in instances) {
                val instance = ref.get()
                if (instance == null) {
                    instances.remove(ref)
                } else {
                    instance.refreshLiveActivities()
                }
            }
        }
    }
}
