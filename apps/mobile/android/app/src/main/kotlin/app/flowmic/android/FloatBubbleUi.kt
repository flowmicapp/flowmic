package app.flowmic.android

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Outline
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewOutlineProvider
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Overlay view hierarchy and WindowManager params held by [FloatBubbleView].
 *
 * Split out of [FloatBubbleView] to keep source files within the repository
 * line cap.
 */
internal class FloatBubbleUi(
    val bubbleRoot: FrameLayout,
    val bubbleCircle: FrameLayout,
    val bubbleBackground: GradientDrawable,
    val recordingTintView: View,
    val bubbleParams: WindowManager.LayoutParams,
    val cardRoot: BoundedLinearLayout,
    val placeholder: FloatBubblePlaceholder,
    val cardTextView: TextView,
    val cardStatusView: TextView,
    val cardParams: WindowManager.LayoutParams,
    val actionRowRoot: BoundedLinearLayout,
    val openAppButton: TextView,
    val closeButton: TextView,
    val actionRowParams: WindowManager.LayoutParams,
) {
    fun applyBubbleVisualState(uiContext: Context, phase: String) {
        when (phase) {
            "recording" -> {
                bubbleBackground.setStroke(FloatBubbleLayout.dp(uiContext, 3), FloatBubbleLayout.COLOR_RECORDING_RING)
                recordingTintView.visibility = View.VISIBLE
                bubbleCircle.alpha = 1.0f
                bubbleCircle.scaleX = 1.06f
                bubbleCircle.scaleY = 1.06f
            }
            "blocked" -> {
                bubbleBackground.setStroke(FloatBubbleLayout.dp(uiContext, 1.5f), FloatBubbleLayout.COLOR_IDLE_RING)
                recordingTintView.visibility = View.GONE
                bubbleCircle.alpha = 0.45f
                bubbleCircle.scaleX = 1.0f
                bubbleCircle.scaleY = 1.0f
            }
            else -> {
                bubbleBackground.setStroke(FloatBubbleLayout.dp(uiContext, 1.5f), FloatBubbleLayout.COLOR_IDLE_RING)
                recordingTintView.visibility = View.GONE
                bubbleCircle.alpha = 1.0f
                bubbleCircle.scaleX = 1.0f
                bubbleCircle.scaleY = 1.0f
            }
        }
    }

    fun bindCardPlaceholder(uiContext: Context, maxCardW: Int) {
        cardRoot.minimumWidth = minOf(FloatBubbleLayout.dp(uiContext, 72), maxCardW)
        cardRoot.maxWidthPx = maxCardW
        cardTextView.visibility = View.GONE
        cardTextView.text = ""
        cardStatusView.visibility = View.GONE
        cardStatusView.text = ""
        val maxContentWidth = (maxCardW - cardRoot.paddingLeft - cardRoot.paddingRight).coerceAtLeast(1)
        placeholder.bind(uiContext, maxContentWidth)
    }

    fun bindCardContent(
        uiContext: Context,
        maxCardW: Int,
        text: String,
        status: String,
        tone: String,
    ): Boolean {
        placeholder.hide()
        val hasText = text.isNotEmpty()
        val hasStatus = status.isNotEmpty()
        if (!hasText && !hasStatus) return false

        cardRoot.minimumWidth = minOf(FloatBubbleLayout.dp(uiContext, 72), maxCardW)
        cardRoot.maxWidthPx = maxCardW

        if (hasText) {
            cardTextView.visibility = View.VISIBLE
            val maxTextWidth = (maxCardW - cardRoot.paddingLeft - cardRoot.paddingRight).coerceAtLeast(1)
            cardTextView.text = FloatBubbleLayout.fitTailLines(text, maxTextWidth, cardTextView)
        } else {
            cardTextView.visibility = View.GONE
            cardTextView.text = ""
        }

        if (hasStatus) {
            cardStatusView.visibility = View.VISIBLE
            cardStatusView.text = status
            cardStatusView.setTextColor(FloatBubbleLayout.toneColor(tone))
            val lp = cardStatusView.layoutParams as LinearLayout.LayoutParams
            lp.topMargin = if (cardTextView.visibility == View.VISIBLE) FloatBubbleLayout.dp(uiContext, 4) else 0
            cardStatusView.layoutParams = lp
        } else {
            cardStatusView.visibility = View.GONE
            cardStatusView.text = ""
        }
        return true
    }
}

@SuppressLint("ClickableViewAccessibility")
internal fun buildFloatBubbleUi(
    uiContext: Context,
    bubbleWindowSizePx: Int,
    bubbleCircleSizePx: Int,
    onBubbleTouch: (MotionEvent) -> Boolean,
    onOpenAppClick: () -> Unit,
    onCloseClick: () -> Unit,
): FloatBubbleUi {
    val bubbleRoot = FrameLayout(uiContext)
    val bubbleBackground = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(FloatBubbleLayout.COLOR_ICON_BG)
        setStroke(FloatBubbleLayout.dp(uiContext, 1.5f), FloatBubbleLayout.COLOR_IDLE_RING)
    }
    val bubbleCircle = FrameLayout(uiContext).apply {
        background = bubbleBackground
        elevation = FloatBubbleLayout.dp(uiContext, 6).toFloat()
        isHapticFeedbackEnabled = true
        outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(view: View, outline: Outline) {
                outline.setOval(0, 0, view.width, view.height)
            }
        }
        clipToOutline = true
    }
    val iconView = ImageView(uiContext).apply {
        setImageResource(R.mipmap.ic_launcher_foreground)
        scaleType = ImageView.ScaleType.CENTER_INSIDE
        scaleX = 1.2f
        scaleY = 1.2f
    }
    val recordingTintView = View(uiContext).apply {
        setBackgroundColor(FloatBubbleLayout.COLOR_RECORDING_TINT)
        visibility = View.GONE
    }
    val match = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    bubbleCircle.addView(iconView, match)
    bubbleCircle.addView(recordingTintView, FrameLayout.LayoutParams(match))
    bubbleRoot.addView(bubbleCircle, FrameLayout.LayoutParams(bubbleCircleSizePx, bubbleCircleSizePx, Gravity.CENTER))
    bubbleCircle.setOnTouchListener { _, event -> onBubbleTouch(event) }
    val bubbleParams = FloatBubbleLayout.overlayParams(bubbleWindowSizePx, bubbleWindowSizePx, touchable = true)

    val cardRoot = BoundedLinearLayout(uiContext).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(
            FloatBubbleLayout.dp(uiContext, 14),
            FloatBubbleLayout.dp(uiContext, 10),
            FloatBubbleLayout.dp(uiContext, 14),
            FloatBubbleLayout.dp(uiContext, 10),
        )
        background = FloatBubbleLayout.roundedRect(
            uiContext,
            FloatBubbleLayout.dp(uiContext, 14),
            FloatBubbleLayout.COLOR_CARD_BG,
            FloatBubbleLayout.COLOR_CARD_BORDER,
        )
        minimumWidth = FloatBubbleLayout.dp(uiContext, 72)
    }
    val cardTextView = TextView(uiContext).apply {
        setTextColor(FloatBubbleLayout.COLOR_TEXT_PRIMARY)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        maxLines = 3
        includeFontPadding = false
    }
    val cardStatusView = TextView(uiContext).apply {
        setTextColor(FloatBubbleLayout.COLOR_TONE_NEUTRAL)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        typeface = Typeface.DEFAULT_BOLD
        maxLines = 3
        ellipsize = TextUtils.TruncateAt.END
        includeFontPadding = false
    }
    val placeholder = FloatBubblePlaceholder(uiContext)
    cardRoot.addView(placeholder.root, FloatBubbleLayout.wrapParams())
    cardRoot.addView(cardTextView, FloatBubbleLayout.wrapParams())
    cardRoot.addView(
        cardStatusView,
        FloatBubbleLayout.wrapParams().apply { topMargin = FloatBubbleLayout.dp(uiContext, 4) },
    )
    val cardParams = FloatBubbleLayout.overlayParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        touchable = false,
    ).apply { alpha = FloatBubbleLayout.CARD_WINDOW_ALPHA }

    val actionRowRoot = BoundedLinearLayout(uiContext).apply {
        orientation = LinearLayout.HORIZONTAL
        val pad = FloatBubbleLayout.dp(uiContext, 6)
        setPadding(pad, pad, pad, pad)
        elevation = FloatBubbleLayout.dp(uiContext, 6).toFloat()
        background = FloatBubbleLayout.roundedRect(
            uiContext,
            FloatBubbleLayout.dp(uiContext, 20),
            FloatBubbleLayout.COLOR_ROW_BG,
            FloatBubbleLayout.COLOR_ROW_BORDER,
        )
    }
    val openAppButton = FloatBubbleLayout.buildRowButton(
        uiContext,
        FloatBubbleLayout.COLOR_OPEN_BTN_BG,
        FloatBubbleLayout.COLOR_TEXT_PRIMARY,
        onOpenAppClick,
    )
    val closeButton = FloatBubbleLayout.buildRowButton(
        uiContext,
        FloatBubbleLayout.COLOR_CLOSE_BTN_BG,
        FloatBubbleLayout.COLOR_CLOSE_BTN_TEXT,
        onCloseClick,
    )
    actionRowRoot.addView(openAppButton, FloatBubbleLayout.wrapParams())
    actionRowRoot.addView(
        closeButton,
        FloatBubbleLayout.wrapParams().apply { marginStart = FloatBubbleLayout.dp(uiContext, 6) },
    )
    val actionRowParams = FloatBubbleLayout.overlayParams(
        WindowManager.LayoutParams.WRAP_CONTENT,
        WindowManager.LayoutParams.WRAP_CONTENT,
        touchable = true,
    )

    return FloatBubbleUi(
        bubbleRoot = bubbleRoot,
        bubbleCircle = bubbleCircle,
        bubbleBackground = bubbleBackground,
        recordingTintView = recordingTintView,
        bubbleParams = bubbleParams,
        cardRoot = cardRoot,
        placeholder = placeholder,
        cardTextView = cardTextView,
        cardStatusView = cardStatusView,
        cardParams = cardParams,
        actionRowRoot = actionRowRoot,
        openAppButton = openAppButton,
        closeButton = closeButton,
        actionRowParams = actionRowParams,
    )
}
