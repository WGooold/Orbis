package com.orbising.orbis

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat

class InteractionNotifier(private val context: Context) {
    private val notifications = context.getSystemService(NotificationManager::class.java)
    private val preferences = context.getSharedPreferences("orbis_reply_completion_receipts", Context.MODE_PRIVATE)
    private val replyReceipts = ReplyCompletionReceipts(preferences.getStringSet("seen", emptySet()).orEmpty())
    private val desktopDedupLock = Any()
    private val seenDesktopNotifications = LinkedHashSet<String>()

    init {
        notifications.createNotificationChannel(NotificationChannel(
            CHANNEL_ID,
            L10n.tr("Orbis 交互请求"),
            NotificationManager.IMPORTANCE_HIGH,
        ))
        notifications.createNotificationChannel(NotificationChannel(
            REPLY_CHANNEL_ID, L10n.tr("回复完成"), NotificationManager.IMPORTANCE_DEFAULT,
        ))
        notifications.createNotificationChannel(NotificationChannel(
            DESKTOP_NOTIFICATION_CHANNEL_ID,
            L10n.tr("电脑通知推送"),
            NotificationManager.IMPORTANCE_HIGH,
        ))
    }

    private fun buildMainPendingIntent(requestCode: Int, openBot: Boolean, workbench: Boolean = false): PendingIntent {
        val launchIntent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .apply {
                if (workbench) putExtra(EXTRA_OPEN_WORKBENCH, true)
                if (openBot) putExtra(EXTRA_OPEN_BOT, true)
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
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val intent = buildMainPendingIntent(if (openBot) 101 else 0, openBot)
        notifications.notify(reply.identity, 0, Notification.Builder(context, REPLY_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis).setContentTitle(L10n.tr("回复完成"))
            .setContentText(reply.runtimeName).setContentIntent(intent).setAutoCancel(true).build())
    }

    fun show(runtimeName: String, request: PendingInteraction, openBot: Boolean = false) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        val intent = buildMainPendingIntent(request.requestId.hashCode(), openBot)
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(request.title)
            .setContentText(runtimeName)
            .setContentIntent(intent)
            .setAutoCancel(true)
            .build()
        notifications.notify(request.requestId.hashCode(), notification)
    }

    internal fun showBotNeedsYou(botName: String, itemId: String, requestId: String, summary: String) {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        val tag = "bot-needs-you:$itemId:$requestId"
        val intent = buildMainPendingIntent(tag.hashCode(), openBot = true, workbench = true)
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(botName)
            .setContentText(summary)
            .setContentIntent(intent)
            .setAutoCancel(true)
            .build()
        notifications.notify(tag, 0, notification)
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
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return
        }
        val cleanApp = event.appName?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTitle = event.title.trim()
        val cleanSubtitle = event.subtitle?.trim()?.takeIf { it.isNotEmpty() }
        val cleanBody = event.body?.trim()?.takeIf { it.isNotEmpty() }
        val displayTitle = when {
            cleanApp != null && cleanTitle.isNotEmpty() && !cleanTitle.equals(cleanApp, ignoreCase = true) ->
                "$cleanApp · $cleanTitle"
            cleanTitle.isNotEmpty() -> cleanTitle
            cleanApp != null -> cleanApp
            else -> hostName?.trim()?.takeIf { it.isNotEmpty() } ?: L10n.tr("电脑")
        }
        val displayBody = listOfNotNull(cleanSubtitle, cleanBody)
            .joinToString("\n")
            .ifEmpty { cleanTitle }
        val tag = "desktop-notif:$hostId:${event.notificationId}"
        val launchIntent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_OPEN_HOST_ID, hostId)
            .putExtra(EXTRA_OPEN_REMOTE_DESKTOP, true)
        val pendingIntent = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val subText = hostName?.trim()?.takeIf { it.isNotEmpty() } ?: L10n.tr("电脑")
        val builder = Notification.Builder(context, DESKTOP_NOTIFICATION_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_orbis)
            .setContentTitle(displayTitle)
            .setSubText(subText)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setWhen(event.createdAt.takeIf { it > 0L } ?: System.currentTimeMillis())
            .setShowWhen(true)
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
        if (displayBody.isNotEmpty()) {
            builder.setContentText(displayBody)
            builder.setStyle(Notification.BigTextStyle().bigText(displayBody))
        }
        notifications.notify(tag, 0, builder.build())
    }

    companion object {
        const val EXTRA_OPEN_WORKBENCH = "com.orbising.orbis.EXTRA_OPEN_WORKBENCH"
        const val EXTRA_OPEN_BOT = "com.orbising.orbis.EXTRA_OPEN_BOT"
        const val EXTRA_OPEN_HOST_ID = "com.orbising.orbis.EXTRA_OPEN_HOST_ID"
        const val EXTRA_OPEN_REMOTE_DESKTOP = "com.orbising.orbis.EXTRA_OPEN_REMOTE_DESKTOP"
        // Stable Android channel ID preserves the user's existing notification settings.
        private const val CHANNEL_ID = "pi_remote_interactions"
        private const val REPLY_CHANNEL_ID = "orbis_reply_completion"
        private const val DESKTOP_NOTIFICATION_CHANNEL_ID = "orbis_desktop_notifications"
        private const val MAX_SEEN_DESKTOP_NOTIFICATIONS = 256
    }
}
