package app.flowmic.android

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    private var floatBubbleChannel: MethodChannel? = null

    // owner 2026-07-27 image copy: the one native channel this app owns. Everything
    // else goes through a pub plugin; putting an IMAGE on the clipboard has no
    // Flutter API at all, so it gets 80 lines of Kotlin instead of a dependency.
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, ImageClipboard.CHANNEL)
            .setMethodCallHandler { call, result ->
                ImageClipboard.handle(applicationContext, call, result)
            }
        // owner 2026-07-27 phone naming: Build.MODEL + ANDROID_ID. Also no plugin —
        // Dart owns every naming rule, this just reads three fields.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, DeviceInfo.CHANNEL)
            .setMethodCallHandler { call, result ->
                DeviceInfo.handle(applicationContext, call, result)
            }
        // Card UP-2b in-app update: handing a verified .apk to the system package
        // installer needs a FileProvider URI + ACTION_VIEW, neither of which
        // Flutter exposes. Same shape as the two above — Dart owns every
        // decision (what to download, whether the hash matched); this only
        // performs the hand-off and names what the OS said.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, UpdateInstaller.CHANNEL)
            .setMethodCallHandler { call, result ->
                UpdateInstaller.handle(applicationContext, call, result)
            }
        // Card CR-2 continuous transcription: keep the screen awake for the
        // length of a long recording. Same shape as the three above — no Flutter
        // API, so a few lines of Kotlin instead of a dependency.
        //
        // 🔴 `this` (the Activity), NOT `applicationContext`, and it is the one
        // difference worth reading twice: window flags belong to a window and
        // only the Activity has one. An application context would compile and
        // do nothing, and a wake that silently is not one looks exactly like a
        // wake that is.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, ScreenWake.CHANNEL)
            .setMethodCallHandler { call, result ->
                ScreenWake.handle(this, call, result)
            }
        // Card FB-1 floating talk button: passes `this` (the Activity) because
        // `start` needs moveTaskToBack(true), and stores the live MethodChannel
        // so FloatBubbleService can invoke press/closed/screen events on Dart.
        val bubbleChannel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, FloatBubble.CHANNEL)
        floatBubbleChannel = bubbleChannel
        FloatBubble.attachChannel(bubbleChannel)
        bubbleChannel.setMethodCallHandler { call, result ->
            FloatBubble.handle(this, call, result)
        }
    }

    override fun onResume() {
        FloatBubble.setActivityResumed(this, true)
        super.onResume()
    }

    override fun onPause() {
        FloatBubble.setActivityResumed(this, false)
        super.onPause()
    }

    override fun onDestroy() {
        FloatBubble.setActivityResumed(this, false)
        super.onDestroy()
    }

    override fun cleanUpFlutterEngine(flutterEngine: FlutterEngine) {
        FloatBubble.setActivityResumed(this, false)
        floatBubbleChannel?.setMethodCallHandler(null)
        FloatBubble.detachChannel(floatBubbleChannel)
        floatBubbleChannel = null
        super.cleanUpFlutterEngine(flutterEngine)
    }
}
