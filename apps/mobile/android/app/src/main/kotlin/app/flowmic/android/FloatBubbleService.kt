package app.flowmic.android

import android.Manifest
import android.app.AppOpsManager
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Foreground microphone service hosting the floating talk button overlay windows.
 *
 * Returns [START_NOT_STICKY] so Android never resurrects an orphaned bubble
 * after the Flutter engine is gone, and tears down cleanly with an ordinary
 * notification whenever the task is removed or the channel holder clears.
 */
class FloatBubbleService : Service() {
    companion object {
        const val EXTRA_START_SEQ = "startSeq"
        const val EXTRA_NOTIFICATION_TITLE = "notificationTitle"
        const val EXTRA_NOTIFICATION_TEXT = "notificationText"
        const val EXTRA_CHANNEL_NAME = "channelName"
        const val EXTRA_OPEN_APP_LABEL = "openAppLabel"
        const val EXTRA_CLOSE_LABEL = "closeLabel"
        const val EXTRA_CLOSED_TITLE = "closedTitle"
        const val EXTRA_CLOSED_TEXT = "closedText"

        private const val CHANNEL_ID = "flowmic_float_bubble"
        private const val FOREGROUND_NOTIFICATION_ID = 4101
        private const val CLOSED_NOTIFICATION_ID = 4102

        private const val PREFS_NAME = "flowmic_float_bubble"
        private const val KEY_IS_LEFT = "is_left"
        private const val KEY_Y_PX = "y_px"

        @Volatile
        private var activeInstance: FloatBubbleService? = null

        private var latestDispatchedSeq: Long = 0L
        private var stopUpToSeq: Long = 0L

        fun isRunning(): Boolean = activeInstance?.isOverlayActive() == true

        fun markStartDispatched(seq: Long) {
            latestDispatchedSeq = seq
        }

        fun markStartFailedToDispatch(seq: Long) {
            if (stopUpToSeq < seq) {
                stopUpToSeq = seq
            }
        }

        /**
         * Stops an active service immediately, or marks any in-flight start
         * so [onStartCommand] calls `startForeground` first and stops cleanly
         * without triggering `ForegroundServiceDidNotStartInTimeException`.
         */
        fun stopFromDart() {
            if (latestDispatchedSeq > stopUpToSeq) {
                stopUpToSeq = latestDispatchedSeq
            }
            activeInstance?.stopCleanly()
        }

        fun notifyOverlayRevokedIfRunning() {
            activeInstance?.handleOverlayRevoked()
        }

        fun render(phase: String, text: String, status: String, tone: String) {
            activeInstance?.applyRender(phase, text, status, tone)
        }

        fun onChannelCleared() {
            activeInstance?.handleEngineChannelCleared()
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    private var bubbleView: FloatBubbleView? = null
    private var screenReceiverRegistered = false
    private var overlayOpsWatcherRegistered = false
    private var screenOffPendingOn = false
    private var startedSuccessfully = false
    private var terminated = false
    private var closedEmitted = false
    private var activeStartSeq: Long = 0L
    private var latestStartId: Int = -1

    private var channelName: String = ""
    private var closedTitle: String = ""
    private var closedText: String = ""

    private var lastPhase: String = "idle"
    private var lastText: String = ""
    private var lastStatus: String = ""
    private var lastTone: String = "neutral"

    private val overlayOpsListener = AppOpsManager.OnOpChangedListener { op, pkg ->
        if (op != null && op != AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW) return@OnOpChangedListener
        if (pkg != null && pkg != packageName) return@OnOpChangedListener
        val check = Runnable {
            if (terminated || !overlayOpsWatcherRegistered) {
                return@Runnable
            }
            if (!Settings.canDrawOverlays(this@FloatBubbleService)) {
                handleOverlayRevoked()
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            check.run()
        } else {
            mainHandler.post(check)
        }
    }

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (terminated) return
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> {
                    bubbleView?.cancelActiveGesture(snapToEdge = true, animateSnap = false)
                    if (!screenOffPendingOn) {
                        screenOffPendingOn = true
                        emitOrTeardown("screenOff")
                    }
                }
                Intent.ACTION_SCREEN_ON -> {
                    if (screenOffPendingOn && !isKeyguardLocked()) {
                        emitScreenOnOnce()
                    }
                }
                Intent.ACTION_USER_PRESENT -> {
                    if (screenOffPendingOn) {
                        emitScreenOnOnce()
                    }
                }
            }
        }
    }

    private fun isKeyguardLocked(): Boolean {
        val km = getSystemService(KeyguardManager::class.java) ?: return false
        return km.isKeyguardLocked
    }

    private fun emitScreenOnOnce() {
        screenOffPendingOn = false
        if (!Settings.canDrawOverlays(this@FloatBubbleService)) {
            handleOverlayRevoked()
        } else {
            emitOrTeardown("screenOn")
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        latestStartId = startId
        if (intent == null) {
            if (!isOverlayActive()) {
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        val startSeq = intent.getLongExtra(EXTRA_START_SEQ, -1L)
        val notificationTitle = intent.getStringExtra(EXTRA_NOTIFICATION_TITLE) ?: ""
        val notificationText = intent.getStringExtra(EXTRA_NOTIFICATION_TEXT) ?: ""
        val nextChannelName = intent.getStringExtra(EXTRA_CHANNEL_NAME) ?: ""
        val openAppLabel = intent.getStringExtra(EXTRA_OPEN_APP_LABEL) ?: ""
        val closeLabel = intent.getStringExtra(EXTRA_CLOSE_LABEL) ?: ""
        val nextClosedTitle = intent.getStringExtra(EXTRA_CLOSED_TITLE) ?: ""
        val nextClosedText = intent.getStringExtra(EXTRA_CLOSED_TEXT) ?: ""

        if (startSeq in 1..stopUpToSeq) {
            if (latestDispatchedSeq <= stopUpToSeq && !isOverlayActive()) {
                terminated = true
                closedEmitted = true
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            }
            FloatBubble.completePendingStart(startSeq, false, "service_refused")
            if (!isOverlayActive()) {
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        if (!FloatBubble.hasChannel()) {
            terminated = true
            closedEmitted = true
            startedSuccessfully = false
            if (activeInstance === this) {
                activeInstance = null
            }
            unregisterTeardownWatchers()
            bubbleView?.detachAll()
            bubbleView = null
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            FloatBubble.completePendingStart(startSeq, false, "service_refused")
            stopSelf(startId)
            return START_NOT_STICKY
        }

        // Accept this start and clear any state left behind by an earlier stop
        // on the same Service instance before onDestroy ran.
        activeStartSeq = startSeq
        terminated = false
        closedEmitted = false
        startedSuccessfully = false
        resetLastRenderState()
        channelName = nextChannelName
        closedTitle = nextClosedTitle
        closedText = nextClosedText

        ensureNotificationChannel(channelName)
        cancelClosedNotification()

        val foregroundNotification = buildNotification(
            title = notificationTitle,
            text = notificationText,
            ongoing = true,
        )

        try {
            // API 30 added FOREGROUND_SERVICE_TYPE_MICROPHONE; passing 0 on API 29
            // avoids an unrecognized-bit exception on Android 10 while keeping the
            // 3-arg API 29+ path via ServiceCompat.
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            } else {
                0
            }
            ServiceCompat.startForeground(
                this,
                FOREGROUND_NOTIFICATION_ID,
                foregroundNotification,
                fgsType,
            )
        } catch (_: Throwable) {
            if (activeStartSeq == startSeq && latestDispatchedSeq <= startSeq) {
                terminated = true
                closedEmitted = true
                startedSuccessfully = false
                if (activeInstance === this) {
                    activeInstance = null
                }
                unregisterTeardownWatchers()
                bubbleView?.detachAll()
                bubbleView = null
            }
            FloatBubble.completePendingStart(startSeq, false, "service_refused")
            if (!isOverlayActive()) {
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        registerScreenReceiverIfNeeded()
        registerOverlayOpsWatcherIfNeeded()

        val controller = bubbleView ?: FloatBubbleView(
            service = this,
            onPressDown = { emitOrTeardown("pressDown") },
            onPressUp = { emitOrTeardown("pressUp") },
            onPressCancel = { emitOrTeardown("pressCancel") },
            onOpenApp = { bringMainActivityToFront() },
            onCloseByUser = { handleUserClose() },
            onPositionCommitted = { isLeft, yPx -> savePosition(isLeft, yPx) },
            onOverlayFailed = { handleOverlayRevoked() },
        ).also { bubbleView = it }

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val savedIsLeft = prefs.getBoolean(KEY_IS_LEFT, false)
        val savedY = if (prefs.contains(KEY_Y_PX)) prefs.getInt(KEY_Y_PX, 0) else null

        val attached = controller.ensureAttached(
            initialIsLeft = savedIsLeft,
            initialY = savedY,
            openAppLabel = openAppLabel,
            closeLabel = closeLabel,
        )
        if (!attached) {
            failStartBeforeReady(startSeq, startId, controller)
            return START_NOT_STICKY
        }

        controller.render(lastPhase, lastText, lastStatus, lastTone)
        if (!controller.isAttached || terminated) {
            failStartBeforeReady(startSeq, startId, controller)
            return START_NOT_STICKY
        }

        activeInstance = this
        startedSuccessfully = true
        FloatBubble.completePendingStart(startSeq, true, null)
        return START_NOT_STICKY
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        bubbleView?.onScreenConfigChanged()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (terminated) return
        terminated = true
        cancelPressBeforeTeardown()
        if (startedSuccessfully) {
            emitClosedOnce("task_removed")
            teardownAndNotifyClosed()
        } else {
            closedEmitted = true
            if (latestDispatchedSeq > stopUpToSeq) {
                stopUpToSeq = latestDispatchedSeq
            }
            unregisterTeardownWatchers()
            FloatBubble.completePendingStart(latestDispatchedSeq, false, "service_refused")
            stopSelfForLatestStart()
        }
    }

    override fun onDestroy() {
        val wasTerminated = terminated
        val shouldEmitKill = startedSuccessfully && !wasTerminated
        terminated = true
        if (shouldEmitKill) {
            cancelPressBeforeTeardown()
            emitClosedOnce("service_killed")
        } else if (!startedSuccessfully && !wasTerminated && latestDispatchedSeq > 0) {
            if (latestDispatchedSeq > stopUpToSeq) {
                stopUpToSeq = latestDispatchedSeq
            }
            FloatBubble.completePendingStart(latestDispatchedSeq, false, "service_refused")
        }
        unregisterTeardownWatchers()
        bubbleView?.detachAll()
        bubbleView = null
        if (activeInstance === this) {
            activeInstance = null
        }
        super.onDestroy()
    }

    private fun failStartBeforeReady(startSeq: Long, startId: Int, controller: FloatBubbleView) {
        val reason = if (!Settings.canDrawOverlays(this)) "overlay_denied" else "service_refused"
        if (activeStartSeq == startSeq) {
            terminated = true
            closedEmitted = true
            startedSuccessfully = false
            if (activeInstance === this) {
                activeInstance = null
            }
            unregisterTeardownWatchers()
            controller.detachAll()
            bubbleView = null
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        }
        FloatBubble.completePendingStart(startSeq, false, reason)
        if (!isOverlayActive()) {
            stopSelf(startId)
        }
    }

    private fun isOverlayActive(): Boolean =
        startedSuccessfully && !terminated && bubbleView?.isAttached == true

    private fun applyRender(phase: String, text: String, status: String, tone: String) {
        if (terminated) return
        if (!Settings.canDrawOverlays(this)) {
            handleOverlayRevoked()
            return
        }
        lastPhase = phase
        lastText = text
        lastStatus = status
        lastTone = tone
        bubbleView?.render(phase, text, status, tone)
    }

    private fun emitOrTeardown(method: String, arguments: Any? = null) {
        if (terminated) return
        if (!FloatBubble.emit(method, arguments)) {
            handleEngineChannelCleared()
        }
    }

    private fun cancelPressBeforeTeardown() {
        val view = bubbleView ?: return
        if (view.consumeActivePress() && FloatBubble.hasChannel()) {
            FloatBubble.emit("pressCancel")
        }
    }

    private fun emitClosedOnce(reason: String) {
        if (closedEmitted) return
        closedEmitted = true
        if (FloatBubble.hasChannel()) {
            FloatBubble.emit("closed", mapOf("reason" to reason))
        }
    }

    private fun handleEngineChannelCleared() {
        if (terminated) return
        terminated = true
        closedEmitted = true
        teardownAndNotifyClosed()
    }

    private fun handleOverlayRevoked() {
        if (terminated) return
        terminated = true
        cancelPressBeforeTeardown()
        if (startedSuccessfully) {
            emitClosedOnce("overlay_revoked")
            teardownAndNotifyClosed()
        } else {
            closedEmitted = true
            unregisterTeardownWatchers()
            bubbleView?.detachAll()
            bubbleView = null
        }
    }

    private fun handleUserClose() {
        if (terminated) return
        terminated = true
        cancelPressBeforeTeardown()
        emitClosedOnce("user")
        stopCleanlyInternal()
    }

    private fun stopCleanly() {
        if (terminated) return
        terminated = true
        closedEmitted = true
        cancelPressBeforeTeardown()
        stopCleanlyInternal()
    }

    private fun stopCleanlyInternal() {
        if (activeInstance === this) {
            activeInstance = null
        }
        startedSuccessfully = false
        resetLastRenderState()
        unregisterTeardownWatchers()
        bubbleView?.detachAll()
        bubbleView = null
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelfForLatestStart()
    }

    private fun teardownAndNotifyClosed() {
        if (activeInstance === this) {
            activeInstance = null
        }
        startedSuccessfully = false
        resetLastRenderState()
        unregisterTeardownWatchers()
        bubbleView?.detachAll()
        bubbleView = null
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        postClosedNotification()
        stopSelfForLatestStart()
    }

    private fun stopSelfForLatestStart() {
        val startId = latestStartId
        if (startId > 0) {
            stopSelf(startId)
        } else {
            stopSelf()
        }
    }

    private fun resetLastRenderState() {
        screenOffPendingOn = false
        lastPhase = "idle"
        lastText = ""
        lastStatus = ""
        lastTone = "neutral"
    }

    private fun savePosition(isLeft: Boolean, yPx: Int) {
        getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_IS_LEFT, isLeft)
            .putInt(KEY_Y_PX, yPx)
            .apply()
    }

    private fun bringMainActivityToFront() {
        val intent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        try {
            startActivity(intent)
        } catch (_: Throwable) {
            // Activity launch failed; leave the overlay undisturbed.
        }
    }

    private fun registerScreenReceiverIfNeeded() {
        if (screenReceiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        // RECEIVER_EXPORTED is required on Android 14+ because ACTION_USER_PRESENT
        // is broadcast by com.android.systemui (non-system uid).
        ContextCompat.registerReceiver(
            this,
            screenReceiver,
            filter,
            ContextCompat.RECEIVER_EXPORTED,
        )
        screenReceiverRegistered = true
    }

    private fun registerOverlayOpsWatcherIfNeeded() {
        if (overlayOpsWatcherRegistered) return
        val mgr = getSystemService(AppOpsManager::class.java) ?: return
        try {
            mgr.startWatchingMode(
                AppOpsManager.OPSTR_SYSTEM_ALERT_WINDOW,
                packageName,
                overlayOpsListener,
            )
            overlayOpsWatcherRegistered = true
        } catch (_: Throwable) {
            // Some OEM builds restrict AppOps mode watching; detach/render checks still guard.
        }
    }

    private fun unregisterOverlayOpsWatcherIfNeeded() {
        mainHandler.removeCallbacksAndMessages(null)
        if (!overlayOpsWatcherRegistered) return
        try {
            getSystemService(AppOpsManager::class.java)?.stopWatchingMode(overlayOpsListener)
        } catch (_: Throwable) {
            // Already unregistered or unavailable during teardown.
        }
        overlayOpsWatcherRegistered = false
    }

    private fun unregisterTeardownWatchers() {
        unregisterScreenReceiverIfNeeded()
        unregisterOverlayOpsWatcherIfNeeded()
    }

    private fun unregisterScreenReceiverIfNeeded() {
        if (!screenReceiverRegistered) return
        try {
            unregisterReceiver(screenReceiver)
        } catch (_: IllegalArgumentException) {
            // Already unregistered.
        }
        screenReceiverRegistered = false
    }

    private fun ensureNotificationChannel(name: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val mgr = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            name,
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            setShowBadge(false)
        }
        mgr.createNotificationChannel(channel)
    }

    private fun mainActivityPendingIntent(): PendingIntent {
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_MAIN
            addCategory(Intent.CATEGORY_LAUNCHER)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }
        return PendingIntent.getActivity(
            this,
            0,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun buildNotification(title: String, text: String, ongoing: Boolean): Notification {
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(mainActivityPendingIntent())
            .setOngoing(ongoing)
            .setAutoCancel(!ongoing)
            .setOnlyAlertOnce(ongoing)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun postClosedNotification() {
        if (closedTitle.isEmpty() && closedText.isEmpty()) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val notification = buildNotification(
            title = closedTitle,
            text = closedText,
            ongoing = false,
        )
        try {
            NotificationManagerCompat.from(this).notify(CLOSED_NOTIFICATION_ID, notification)
        } catch (_: SecurityException) {
            // Permission revoked concurrently; nothing else to do during teardown.
        }
    }

    private fun cancelClosedNotification() {
        try {
            NotificationManagerCompat.from(this).cancel(CLOSED_NOTIFICATION_ID)
        } catch (_: Throwable) {
            // Best-effort cleanup.
        }
    }
}
