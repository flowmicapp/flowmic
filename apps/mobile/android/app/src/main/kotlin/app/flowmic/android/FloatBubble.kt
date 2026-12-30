package app.flowmic.android

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.lang.ref.WeakReference

/**
 * Native side of the `app.flowmic/float_bubble` MethodChannel (design §3.3).
 *
 * Holds no user-visible strings and makes no product decisions: Dart supplies
 * every label, notification string, and rendered phase/text/status, and this
 * object only forwards commands to [FloatBubbleService] and relays touch/screen
 * events back to Dart on the main thread.
 */
object FloatBubble {
    const val CHANNEL = "app.flowmic/float_bubble"

    private val mainHandler = Handler(Looper.getMainLooper())

    private data class PendingStart(
        val seq: Long,
        val activityRef: WeakReference<Activity>,
        val sendToBack: Boolean,
        val result: MethodChannel.Result,
    )

    @Volatile
    private var channel: MethodChannel? = null

    private var pendingStart: PendingStart? = null
    private var resumedActivityRef: WeakReference<Activity>? = null
    private var nextStartSeq: Long = 0L

    fun attachChannel(methodChannel: MethodChannel) {
        channel = methodChannel
    }

    fun detachChannel(expected: MethodChannel?) {
        if (expected != null && channel !== expected) return
        channel = null
        // A pending `start` result cannot be answered once the engine is gone;
        // drop the reference so no leaked Activity/Result survives teardown.
        pendingStart = null
        FloatBubbleService.onChannelCleared()
    }

    fun setActivityResumed(activity: Activity, resumed: Boolean) {
        if (resumed) {
            resumedActivityRef = WeakReference(activity)
        } else if (resumedActivityRef?.get() === activity) {
            resumedActivityRef = null
        }
    }

    private fun isActivityResumed(activity: Activity): Boolean =
        resumedActivityRef?.get() === activity && !activity.isFinishing && !activity.isDestroyed

    fun hasChannel(): Boolean = channel != null

    /**
     * Invoke a callback on the Dart side on the main thread.
     *
     * Returns `true` if a live channel accepted the call, or `false` if the
     * channel holder has been cleared (in which case the service must tear
     * down rather than keep an orphaned overlay on screen).
     */
    fun emit(method: String, arguments: Any? = null): Boolean {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            val alive = channel != null
            mainHandler.post {
                if (!emitOnMain(method, arguments)) {
                    FloatBubbleService.onChannelCleared()
                }
            }
            return alive
        }
        return emitOnMain(method, arguments)
    }

    private fun emitOnMain(method: String, arguments: Any?): Boolean {
        val ch = channel ?: return false
        return try {
            ch.invokeMethod(method, arguments)
            true
        } catch (_: Throwable) {
            false
        }
    }

    internal fun completePendingStart(seq: Long, ok: Boolean, reason: String?) {
        val runnable = Runnable {
            val pending = pendingStart ?: return@Runnable
            if (pending.seq != seq) return@Runnable
            pendingStart = null
            if (ok && FloatBubbleService.isRunning()) {
                if (pending.sendToBack) {
                    pending.activityRef.get()?.moveTaskToBack(true)
                }
                pending.result.success(mapOf("ok" to true))
            } else {
                pending.result.success(
                    mapOf(
                        "ok" to false,
                        "reason" to (reason ?: "service_refused"),
                    ),
                )
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runnable.run()
        } else {
            mainHandler.post(runnable)
        }
    }

    fun handle(activity: Activity?, call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "capabilities" -> handleCapabilities(activity, result)
            "openOverlaySettings" -> handleOpenOverlaySettings(activity, result)
            "start" -> handleStart(activity, call, result)
            "stop" -> handleStop(result)
            "render" -> handleRender(call, result)
            else -> result.notImplemented()
        }
    }

    private fun handleCapabilities(activity: Activity?, result: MethodChannel.Result) {
        val ctx = activity?.applicationContext
        if (ctx == null) {
            result.error("NO_CONTEXT", "activity is unavailable", null)
            return
        }
        val sdkInt = Build.VERSION.SDK_INT
        result.success(
            mapOf(
                "sdkInt" to sdkInt,
                "overlaySupported" to (sdkInt >= Build.VERSION_CODES.O),
                "overlayGranted" to Settings.canDrawOverlays(ctx),
                "notificationsGranted" to areNotificationsGranted(ctx),
                "running" to FloatBubbleService.isRunning(),
                "packageSource" to packageSource(ctx),
            ),
        )
    }

    /** Where Android recorded this copy came from; 0 when it cannot say. */
    private fun packageSource(context: Context): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return 0
        return try {
            context.packageManager.getInstallSourceInfo(context.packageName).packageSource
        } catch (_: Throwable) {
            0
        }
    }

    private fun areNotificationsGranted(context: Context): Boolean {
        val enabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val perm = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            return perm && enabled
        }
        return enabled
    }

    private fun handleOpenOverlaySettings(activity: Activity?, result: MethodChannel.Result) {
        val ctx = activity
        if (ctx == null) {
            result.error("NO_CONTEXT", "activity is unavailable", null)
            return
        }
        val perAppIntent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:" + ctx.packageName),
        )
        try {
            ctx.startActivity(perAppIntent)
            result.success(null)
        } catch (_: Throwable) {
            val generalIntent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION)
            try {
                ctx.startActivity(generalIntent)
                result.success(null)
            } catch (e: Throwable) {
                result.error("NO_OVERLAY_SETTINGS", e.message ?: e.javaClass.name, null)
            }
        }
    }

    private fun handleStart(activity: Activity?, call: MethodCall, result: MethodChannel.Result) {
        val ctx = activity?.applicationContext
        if (ctx == null) {
            result.success(mapOf("ok" to false, "reason" to "service_refused"))
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            result.success(mapOf("ok" to false, "reason" to "unsupported"))
            return
        }
        if (!Settings.canDrawOverlays(ctx)) {
            FloatBubbleService.notifyOverlayRevokedIfRunning()
            result.success(mapOf("ok" to false, "reason" to "overlay_denied"))
            return
        }
        if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            result.success(mapOf("ok" to false, "reason" to "mic_denied"))
            return
        }

        val sendToBack = call.argument<Boolean>("sendToBack") ?: false

        if (FloatBubbleService.isRunning()) {
            if (sendToBack) {
                activity.moveTaskToBack(true)
            }
            result.success(mapOf("ok" to true))
            return
        }

        if (pendingStart != null) {
            result.success(mapOf("ok" to false, "reason" to "service_refused"))
            return
        }

        // Start via startService while the Activity is resumed (while-in-use state);
        // FloatBubbleService promotes itself with startForeground(MICROPHONE) in
        // onStartCommand. Using startForegroundService would force a foreground
        // promotion even when promotion throws (causing ForegroundServiceDidNotStartInTimeException).
        if (!isActivityResumed(activity)) {
            result.success(mapOf("ok" to false, "reason" to "service_refused"))
            return
        }

        val seq = ++nextStartSeq
        pendingStart = PendingStart(seq, WeakReference(activity), sendToBack, result)
        FloatBubbleService.markStartDispatched(seq)

        val serviceIntent = Intent(ctx, FloatBubbleService::class.java).apply {
            putExtra(FloatBubbleService.EXTRA_START_SEQ, seq)
            putExtra(FloatBubbleService.EXTRA_NOTIFICATION_TITLE, call.argument<String>("notificationTitle") ?: "")
            putExtra(FloatBubbleService.EXTRA_NOTIFICATION_TEXT, call.argument<String>("notificationText") ?: "")
            putExtra(FloatBubbleService.EXTRA_CHANNEL_NAME, call.argument<String>("channelName") ?: "")
            putExtra(FloatBubbleService.EXTRA_OPEN_APP_LABEL, call.argument<String>("openAppLabel") ?: "")
            putExtra(FloatBubbleService.EXTRA_CLOSE_LABEL, call.argument<String>("closeLabel") ?: "")
            putExtra(FloatBubbleService.EXTRA_CLOSED_TITLE, call.argument<String>("closedTitle") ?: "")
            putExtra(FloatBubbleService.EXTRA_CLOSED_TEXT, call.argument<String>("closedText") ?: "")
        }

        try {
            ctx.startService(serviceIntent)
        } catch (_: Throwable) {
            FloatBubbleService.markStartFailedToDispatch(seq)
            completePendingStart(seq, false, "service_refused")
        }
    }

    private fun handleStop(result: MethodChannel.Result) {
        val pending = pendingStart
        if (pending != null) {
            completePendingStart(pending.seq, false, "service_refused")
        }
        FloatBubbleService.stopFromDart()
        result.success(null)
    }

    private fun handleRender(call: MethodCall, result: MethodChannel.Result) {
        val phase = call.argument<String>("phase") ?: "idle"
        val text = call.argument<String>("text") ?: ""
        val status = call.argument<String>("status") ?: ""
        val tone = call.argument<String>("tone") ?: "neutral"
        FloatBubbleService.render(phase, text, status, tone)
        result.success(null)
    }
}
