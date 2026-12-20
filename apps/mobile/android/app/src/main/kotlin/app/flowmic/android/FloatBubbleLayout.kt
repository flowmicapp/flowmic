package app.flowmic.android

import android.content.Context
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.text.StaticLayout
import android.text.TextUtils
import android.util.DisplayMetrics
import android.util.TypedValue
import android.view.Display
import android.view.DisplayCutout
import android.view.Gravity
import android.view.Surface
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.TextView

internal data class ScreenBounds(
    val width: Int,
    val height: Int,
    val leftSafe: Int,
    val topSafe: Int,
    val rightSafe: Int,
    val bottomSafe: Int,
)

internal class BoundedLinearLayout(context: Context) : LinearLayout(context) {
    var maxWidthPx: Int = Int.MAX_VALUE

    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val mode = MeasureSpec.getMode(widthMeasureSpec)
        val size = MeasureSpec.getSize(widthMeasureSpec)
        val bounded = if (maxWidthPx < Int.MAX_VALUE && (mode == MeasureSpec.UNSPECIFIED || size > maxWidthPx)) {
            MeasureSpec.makeMeasureSpec(maxWidthPx, MeasureSpec.AT_MOST)
        } else {
            widthMeasureSpec
        }
        super.onMeasure(bounded, heightMeasureSpec)
    }
}

/**
 * Pure layout, metrics, styling, and WindowManager helpers split out of
 * [FloatBubbleView] to stay under the source-file line limit.
 */
internal object FloatBubbleLayout {
    const val HOLD_DELAY_MS = 150L
    const val SNAP_DURATION_MS = 180L
    const val BUBBLE_DIAMETER_DP = 56
    const val BUBBLE_WINDOW_DP = 64
    const val CARD_MAX_WIDTH_DP = 280
    const val GAP_DP = 8
    const val EDGE_MARGIN_DP = 2
    const val SAFE_MARGIN_DP = 8

    // Cap below Android 12+'s 0.80 maximum obscuring opacity threshold so
    // touches landing over the non-touchable card pass straight through.
    const val CARD_WINDOW_ALPHA = 0.78f

    const val COLOR_ICON_BG = 0xFF0B1020.toInt()
    const val COLOR_CARD_BG = 0xFF12151F.toInt()
    const val COLOR_CARD_BORDER = 0x44343B52
    const val COLOR_ROW_BG = 0xEB12151F.toInt()
    const val COLOR_ROW_BORDER = 0x33FFFFFF
    const val COLOR_IDLE_RING = 0x38FFFFFF
    const val COLOR_RECORDING_RING = 0xFFF87171.toInt()
    const val COLOR_RECORDING_TINT = 0x38F87171
    const val COLOR_TEXT_PRIMARY = 0xFFE6E9F2.toInt()
    const val COLOR_TONE_NEUTRAL = 0xFF9AA1B5.toInt()
    const val COLOR_TONE_OK = 0xFF4ADE80.toInt()
    const val COLOR_TONE_WARN = 0xFFFBBF24.toInt()
    const val COLOR_TONE_ERROR = 0xFFF87171.toInt()
    const val COLOR_OPEN_BTN_BG = 0x1FFFFFFF
    const val COLOR_CLOSE_BTN_BG = 0x2EF87171
    const val COLOR_CLOSE_BTN_TEXT = 0xFFFCA5A5.toInt()

    fun overlayParams(width: Int, height: Int, touchable: Boolean): WindowManager.LayoutParams {
        var flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
        if (!touchable) flags = flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        return WindowManager.LayoutParams(
            width,
            height,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            flags,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.LEFT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                // Lay out in full-display coordinates so ScreenBounds insets are applied once.
                fitInsetsTypes = 0
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
    }

    fun wrapParams(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT)

    fun roundedRect(context: Context, radiusPx: Int, fill: Int, stroke: Int): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = radiusPx.toFloat()
            setColor(fill)
            setStroke(dp(context, 1), stroke)
        }

    fun buildRowButton(context: Context, bgColor: Int, textColor: Int, onClick: () -> Unit): TextView {
        return TextView(context).apply {
            setTextColor(textColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            setPadding(dp(context, 12), dp(context, 8), dp(context, 12), dp(context, 8))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(context, 14).toFloat()
                setColor(bgColor)
            }
            setOnClickListener { onClick() }
        }
    }

    fun addWindow(windowManager: WindowManager, view: View, params: WindowManager.LayoutParams): Boolean {
        return try {
            windowManager.addView(view, params)
            true
        } catch (_: Throwable) {
            false
        }
    }

    fun removeWindow(windowManager: WindowManager, view: View) {
        try {
            windowManager.removeViewImmediate(view)
        } catch (_: Throwable) {
            // View already detached by system.
        }
    }

    fun fitTailLines(text: String, maxTextWidth: Int, view: TextView): String {
        if (text.isEmpty() || maxTextWidth <= 0) return text
        val fullLayout = measureTextLayout(text, maxTextWidth, view)
        if (fullLayout.lineCount <= 3) return text

        var offset = fullLayout.getLineStart(fullLayout.lineCount - 3)
        var attempts = 0
        while (offset < text.length && attempts < 24) {
            val tail = "\u2026" + text.substring(offset).trimStart('\n', '\r', ' ')
            if (measureTextLayout(tail, maxTextWidth, view).lineCount <= 3) return tail
            offset += 1
            attempts += 1
        }
        return "\u2026" + text.substring(offset.coerceAtMost(text.length)).trimStart('\n', '\r', ' ')
    }

    private fun measureTextLayout(text: CharSequence, width: Int, view: TextView): StaticLayout {
        return StaticLayout.Builder.obtain(text, 0, text.length, view.paint, width)
            .setIncludePad(view.includeFontPadding)
            .setLineSpacing(view.lineSpacingExtra, view.lineSpacingMultiplier)
            .setBreakStrategy(view.breakStrategy)
            .setHyphenationFrequency(view.hyphenationFrequency)
            .build()
    }

    fun toneColor(tone: String): Int = when (tone) {
        "ok" -> COLOR_TONE_OK
        "warn" -> COLOR_TONE_WARN
        "error" -> COLOR_TONE_ERROR
        else -> COLOR_TONE_NEUTRAL
    }

    fun shouldPlaceSideOnRight(
        bounds: ScreenBounds,
        bubbleX: Int,
        bubbleWindowSizePx: Int,
        gapPx: Int,
        safeMarginPx: Int,
    ): Boolean {
        val spaceRight = (bounds.width - bounds.rightSafe - safeMarginPx) - (bubbleX + bubbleWindowSizePx + gapPx)
        val spaceLeft = (bubbleX - gapPx) - (bounds.leftSafe + safeMarginPx)
        return spaceRight >= spaceLeft
    }

    fun usableWidth(bounds: ScreenBounds, safeMarginPx: Int): Int =
        (bounds.width - bounds.leftSafe - bounds.rightSafe - 2 * safeMarginPx).coerceAtLeast(1)

    fun availableSideWidth(
        context: Context,
        bounds: ScreenBounds,
        placeRight: Boolean,
        bubbleX: Int,
        bubbleWindowSizePx: Int,
        gapPx: Int,
        safeMarginPx: Int,
    ): Int {
        val raw = if (placeRight) {
            (bounds.width - bounds.rightSafe - safeMarginPx) - (bubbleX + bubbleWindowSizePx + gapPx)
        } else {
            (bubbleX - gapPx) - (bounds.leftSafe + safeMarginPx)
        }
        val minFloor = minOf(dp(context, 120), usableWidth(bounds, safeMarginPx))
        return raw.coerceAtLeast(minFloor)
    }

    fun clampHorizontal(x: Int, viewWidth: Int, bounds: ScreenBounds, safeMarginPx: Int): Int {
        val minX = bounds.leftSafe + safeMarginPx
        val maxX = (bounds.width - bounds.rightSafe - safeMarginPx - viewWidth).coerceAtLeast(minX)
        return x.coerceIn(minX, maxX)
    }

    fun leftEdgeX(bounds: ScreenBounds, edgeMarginPx: Int): Int = bounds.leftSafe + edgeMarginPx

    fun rightEdgeX(bounds: ScreenBounds, bubbleWindowSizePx: Int, edgeMarginPx: Int): Int =
        (bounds.width - bounds.rightSafe - bubbleWindowSizePx - edgeMarginPx).coerceAtLeast(
            leftEdgeX(bounds, edgeMarginPx),
        )

    fun clampBubbleY(y: Int, bubbleWindowSizePx: Int, bounds: ScreenBounds, safeMarginPx: Int): Int =
        clampVertical(y, bubbleWindowSizePx, bounds, safeMarginPx)

    fun clampVertical(y: Int, viewHeight: Int, bounds: ScreenBounds, safeMarginPx: Int): Int {
        val minY = bounds.topSafe + safeMarginPx
        val maxY = (bounds.height - bounds.bottomSafe - safeMarginPx - viewHeight).coerceAtLeast(minY)
        return y.coerceIn(minY, maxY)
    }

    fun screenBounds(
        uiContext: Context,
        windowManager: WindowManager,
        viewCutout: DisplayCutout? = null,
    ): ScreenBounds {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val metrics = windowManager.currentWindowMetrics
            val b = metrics.bounds
            val insets = metrics.windowInsets.getInsetsIgnoringVisibility(
                WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
            )
            return ScreenBounds(b.width(), b.height(), insets.left, insets.top, insets.right, insets.bottom)
        }
        @Suppress("DEPRECATION")
        val display = windowManager.defaultDisplay
        val realDm = DisplayMetrics()
        @Suppress("DEPRECATION")
        display?.getRealMetrics(realDm)
        val appDm = DisplayMetrics()
        @Suppress("DEPRECATION")
        display?.getMetrics(appDm)
        val fallback = uiContext.resources.displayMetrics
        val w = if (realDm.widthPixels > 0) realDm.widthPixels else fallback.widthPixels
        val h = if (realDm.heightPixels > 0) realDm.heightPixels else fallback.heightPixels
        val usableW = if (appDm.widthPixels > 0) appDm.widthPixels else w
        val usableH = if (appDm.heightPixels > 0) appDm.heightPixels else h
        val diffW = (w - usableW).coerceAtLeast(0)
        val diffH = (h - usableH).coerceAtLeast(0)
        val rotation = display?.rotation ?: Surface.ROTATION_0
        val cutout = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> display?.cutout ?: viewCutout
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.P -> viewCutout
            else -> null
        }
        val cutoutLeft = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cutout?.safeInsetLeft ?: 0 else 0
        val cutoutTop = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cutout?.safeInsetTop ?: 0 else 0
        val cutoutRight = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cutout?.safeInsetRight ?: 0 else 0
        val cutoutBottom = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cutout?.safeInsetBottom ?: 0 else 0

        val statusBarH = dimenPx(uiContext, "status_bar_height", dp(uiContext, 24))
        val topSafe = maxOf(statusBarH, cutoutTop)
        val bottomSafe = maxOf(cutoutBottom, (diffH - cutoutTop).coerceAtLeast(0))

        val leftSafe: Int
        val rightSafe: Int
        if (w > h) {
            if (cutout != null || Build.VERSION.SDK_INT != Build.VERSION_CODES.P) {
                if (rotation == Surface.ROTATION_270) {
                    leftSafe = maxOf(cutoutLeft, (diffW - cutoutRight).coerceAtLeast(0))
                    rightSafe = cutoutRight
                } else {
                    leftSafe = cutoutLeft
                    rightSafe = maxOf(cutoutRight, (diffW - cutoutLeft).coerceAtLeast(0))
                }
            } else {
                // On API 28 without Display.getCutout(), if rootWindowInsets has no cutout yet,
                // split diffW between side nav bar (navigation_bar_width) and opposite-edge cutout.
                val navW = if (diffH == 0) {
                    dimenPx(uiContext, "navigation_bar_width", dimenPx(uiContext, "navigation_bar_height", 0))
                        .coerceAtMost(diffW)
                } else {
                    0
                }
                if (navW in 1..diffW) {
                    if (rotation == Surface.ROTATION_270) {
                        leftSafe = navW
                        rightSafe = diffW - navW
                    } else {
                        leftSafe = diffW - navW
                        rightSafe = navW
                    }
                } else if (rotation == Surface.ROTATION_90) {
                    leftSafe = diffW
                    rightSafe = 0
                } else if (rotation == Surface.ROTATION_270) {
                    leftSafe = 0
                    rightSafe = diffW
                } else {
                    leftSafe = diffW
                    rightSafe = diffW
                }
            }
        } else {
            leftSafe = cutoutLeft
            rightSafe = cutoutRight
        }
        return ScreenBounds(w, h, leftSafe, topSafe, rightSafe, bottomSafe)
    }

    private fun dimenPx(uiContext: Context, name: String, fallback: Int): Int {
        val id = uiContext.resources.getIdentifier(name, "dimen", "android")
        return if (id > 0) uiContext.resources.getDimensionPixelSize(id) else fallback
    }

    fun createOverlayContext(base: Context): Context {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val dm = base.getSystemService(DisplayManager::class.java)
            val display = dm?.getDisplay(Display.DEFAULT_DISPLAY)
            if (display != null) {
                return try {
                    base.createDisplayContext(display)
                        .createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
                } catch (_: Throwable) {
                    base
                }
            }
        }
        return base
    }

    fun displayRotation(context: Context): Int {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            context.display?.let { return it.rotation }
        }
        val dm = context.getSystemService(DisplayManager::class.java)
        return dm?.getDisplay(Display.DEFAULT_DISPLAY)?.rotation ?: 0
    }

    fun registerDisplayListener(
        context: Context,
        handler: Handler,
        onChanged: () -> Unit,
    ): DisplayManager.DisplayListener? {
        val dm = context.getSystemService(DisplayManager::class.java) ?: return null
        val listener = object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) = Unit
            override fun onDisplayRemoved(displayId: Int) = Unit
            override fun onDisplayChanged(displayId: Int) {
                if (displayId == Display.DEFAULT_DISPLAY) onChanged()
            }
        }
        dm.registerDisplayListener(listener, handler)
        return listener
    }

    fun unregisterDisplayListener(context: Context, listener: DisplayManager.DisplayListener?) {
        if (listener == null) return
        context.getSystemService(DisplayManager::class.java)?.unregisterDisplayListener(listener)
    }

    fun dp(context: Context, value: Int): Int = dp(context, value.toFloat())

    fun dp(context: Context, value: Float): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, context.resources.displayMetrics).toInt()
}
