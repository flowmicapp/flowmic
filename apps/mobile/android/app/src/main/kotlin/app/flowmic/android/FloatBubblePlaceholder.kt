package app.flowmic.android

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.provider.Settings
import android.view.View
import android.view.animation.AccelerateDecelerateInterpolator
import android.widget.LinearLayout

/**
 * Animated two-bar skeleton placeholder shown inside [FloatBubbleUi.cardRoot]
 * while speech text is pending after a hold or during an empty `recording`
 * render.
 */
internal class FloatBubblePlaceholder(uiContext: Context) {
    companion object {
        const val HOLD_TIMEOUT_MS = 1500L
        private const val LINE_1_WIDTH_DP = 132
        private const val LINE_2_WIDTH_DP = 84
        private const val LINE_2_RATIO = 0.64f
        private const val BAR_HEIGHT_DP = 10
        private const val BAR_GAP_DP = 8
        private const val COLOR_BAR = 0x52E6E9F2
        private const val ALPHA_HIGH = 1.0f
        private const val ALPHA_LOW = 0.38f
        private const val PULSE_HALF_PERIOD_MS = 1000L
    }

    private val bar1: View = View(uiContext).apply {
        background = barDrawable(uiContext)
    }
    private val bar2: View = View(uiContext).apply {
        background = barDrawable(uiContext)
    }

    val root: LinearLayout = LinearLayout(uiContext).apply {
        orientation = LinearLayout.VERTICAL
        visibility = View.GONE
        alpha = ALPHA_HIGH
        val barH = FloatBubbleLayout.dp(uiContext, BAR_HEIGHT_DP)
        addView(bar1, LinearLayout.LayoutParams(FloatBubbleLayout.dp(uiContext, LINE_1_WIDTH_DP), barH))
        addView(
            bar2,
            LinearLayout.LayoutParams(FloatBubbleLayout.dp(uiContext, LINE_2_WIDTH_DP), barH).apply {
                topMargin = FloatBubbleLayout.dp(uiContext, BAR_GAP_DP)
            },
        )
    }

    private var pulseAnimator: ValueAnimator? = null

    fun bind(uiContext: Context, maxContentWidthPx: Int) {
        val line1W = minOf(FloatBubbleLayout.dp(uiContext, LINE_1_WIDTH_DP), maxContentWidthPx).coerceAtLeast(1)
        val line2W = minOf(
            FloatBubbleLayout.dp(uiContext, LINE_2_WIDTH_DP),
            (line1W * LINE_2_RATIO).toInt().coerceAtLeast(1),
        )
        val barH = FloatBubbleLayout.dp(uiContext, BAR_HEIGHT_DP)
        updateSize(bar1, line1W, barH)
        updateSize(bar2, line2W, barH)
        root.visibility = View.VISIBLE
    }

    fun startPulseIfEnabled(uiContext: Context) {
        if (root.visibility != View.VISIBLE || !areAnimatorsEnabled(uiContext)) {
            stopPulse()
            return
        }
        if (pulseAnimator?.isStarted == true) return
        stopPulse()
        val animator = ValueAnimator.ofFloat(ALPHA_HIGH, ALPHA_LOW).apply {
            duration = PULSE_HALF_PERIOD_MS
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.REVERSE
            interpolator = AccelerateDecelerateInterpolator()
            addUpdateListener { anim ->
                if (pulseAnimator !== anim || root.visibility != View.VISIBLE) {
                    anim.cancel()
                    return@addUpdateListener
                }
                root.alpha = anim.animatedValue as Float
            }
        }
        pulseAnimator = animator
        animator.start()
    }

    fun hide() {
        stopPulse()
        root.visibility = View.GONE
    }

    private fun stopPulse() {
        val anim = pulseAnimator
        pulseAnimator = null
        if (anim != null) {
            anim.removeAllUpdateListeners()
            anim.removeAllListeners()
            anim.cancel()
        }
        root.alpha = ALPHA_HIGH
    }

    private fun areAnimatorsEnabled(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ValueAnimator.areAnimatorsEnabled()) {
            return false
        }
        val scale = try {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f,
            )
        } catch (_: Throwable) {
            1f
        }
        return scale > 0f
    }

    private fun barDrawable(uiContext: Context): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = FloatBubbleLayout.dp(uiContext, BAR_HEIGHT_DP) / 2f
            setColor(COLOR_BAR)
        }

    private fun updateSize(view: View, widthPx: Int, heightPx: Int) {
        val lp = view.layoutParams as LinearLayout.LayoutParams
        if (lp.width != widthPx || lp.height != heightPx) {
            lp.width = widthPx
            lp.height = heightPx
            view.layoutParams = lp
        }
    }
}
