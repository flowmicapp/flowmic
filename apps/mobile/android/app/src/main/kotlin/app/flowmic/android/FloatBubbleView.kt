package app.flowmic.android

import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.content.ComponentCallbacks
import android.content.Context
import android.content.res.Configuration
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.DisplayCutout
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator

/**
 * Overlay windows and touch/gesture controller for [FloatBubbleService].
 *
 * Manages three `TYPE_APPLICATION_OVERLAY` surfaces (all `FLAG_NOT_FOCUSABLE`
 * so the underlying app keeps input focus and IME control):
 *   1. The 56dp circular bubble (draggable, edge-snapping, hold-to-speak).
 *   2. An expandable two-button action row toggled by a short tap.
 *   3. A `FLAG_NOT_TOUCHABLE` text card rendered beside the bubble.
 */
internal class FloatBubbleView(
    private val service: Context,
    private val onPressDown: () -> Unit,
    private val onPressUp: () -> Unit,
    private val onPressCancel: () -> Unit,
    private val onOpenApp: () -> Unit,
    private val onCloseByUser: () -> Unit,
    private val onPositionCommitted: (isLeft: Boolean, yPx: Int) -> Unit,
    private val onOverlayFailed: () -> Unit,
) {
    private enum class GestureMode { IDLE, PENDING_HOLD, PRESSING, DRAGGING }

    private val uiContext: Context = FloatBubbleLayout.createOverlayContext(service)
    private val windowManager: WindowManager = uiContext.getSystemService(Context.WINDOW_SERVICE) as WindowManager
    private val handler = Handler(Looper.getMainLooper())
    private val touchSlopSq: Float = ViewConfiguration.get(uiContext).scaledTouchSlop.let { it.toFloat() * it.toFloat() }

    private val bubbleWindowSizePx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.BUBBLE_WINDOW_DP)
    private val bubbleCircleSizePx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.BUBBLE_DIAMETER_DP)
    private val cardMaxWidthPx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.CARD_MAX_WIDTH_DP)
    private val gapPx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.GAP_DP)
    private val edgeMarginPx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.EDGE_MARGIN_DP)
    private val safeMarginPx = FloatBubbleLayout.dp(uiContext, FloatBubbleLayout.SAFE_MARGIN_DP)

    private lateinit var ui: FloatBubbleUi
    private lateinit var sideWindows: FloatBubbleSideWindows

    private var bubbleAttached = false
    private var cardWanted = false
    private var expectingBubbleDetach = false
    private var componentCallbacksRegistered = false
    private var displayListener: DisplayManager.DisplayListener? = null
    private var bubbleAttachListener: View.OnAttachStateChangeListener? = null
    private var lastWindowCutout: DisplayCutout? = null
    private var lastWindowCutoutRotation: Int = -1
    private var lastScreenBounds: ScreenBounds? = null
    private var lastDisplayRotation: Int = -1

    private var currentPhase = "idle"
    private var currentText = ""
    private var currentStatus = ""
    private var currentTone = "neutral"
    private var holdPlaceholderActive = false
    private var renderPlaceholderActive = false
    private var renderSeq = 0

    private var gestureMode = GestureMode.IDLE
    private var activePointerId = MotionEvent.INVALID_POINTER_ID
    private var downRawX = 0f
    private var downRawY = 0f
    private var downWindowX = 0
    private var downWindowY = 0
    private var isLeftSide = false
    private var snapAnimator: ValueAnimator? = null

    private val overlayConfigCallbacks = object : ComponentCallbacks {
        override fun onConfigurationChanged(newConfig: Configuration) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                onScreenConfigChanged()
            } else {
                handler.post { onScreenConfigChanged() }
            }
        }

        override fun onLowMemory() = Unit
    }

    private val deferredConfigRunnable = Runnable { onScreenConfigChanged() }

    private val holdPlaceholderTimeoutRunnable = Runnable {
        if (!holdPlaceholderActive) return@Runnable
        if (bubbleAttached && gestureMode == GestureMode.PRESSING && currentPhase != "blocked") {
            armHoldPlaceholderTimeout()
        } else {
            holdPlaceholderActive = false
            reconcileCardAfterPlaceholderDismissed()
        }
    }

    private val holdRunnable = Runnable {
        if (!bubbleAttached || gestureMode != GestureMode.PENDING_HOLD) return@Runnable
        // Hide the action row before entering PRESSING so an overlay failure
        // here cannot emit pressCancel without a preceding pressDown.
        setActionRowVisible(false)
        if (!bubbleAttached || gestureMode != GestureMode.PENDING_HOLD) return@Runnable
        gestureMode = GestureMode.PRESSING
        ui.bubbleCircle.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        val seqBefore = renderSeq
        onPressDown()
        if (bubbleAttached && gestureMode == GestureMode.PRESSING && renderSeq == seqBefore && currentPhase != "blocked") {
            startHoldPlaceholder()
        }
    }

    val isAttached: Boolean
        get() = bubbleAttached

    init {
        ui = buildFloatBubbleUi(
            uiContext = uiContext,
            bubbleWindowSizePx = bubbleWindowSizePx,
            bubbleCircleSizePx = bubbleCircleSizePx,
            onBubbleTouch = { event -> handleBubbleTouch(event) },
            onOpenAppClick = {
                setActionRowVisible(false)
                onOpenApp()
            },
            onCloseClick = {
                setActionRowVisible(false)
                onCloseByUser()
            },
        )
        sideWindows = FloatBubbleSideWindows(
            uiContext = uiContext,
            windowManager = windowManager,
            ui = ui,
            bubbleWindowSizePx = bubbleWindowSizePx,
            cardMaxWidthPx = cardMaxWidthPx,
            gapPx = gapPx,
            safeMarginPx = safeMarginPx,
            currentScreenBounds = { currentScreenBounds() },
            isBubbleAttached = { bubbleAttached },
            isCardWanted = { cardWanted },
            onOverlayFailed = onOverlayFailed,
        )
    }

    fun ensureAttached(initialIsLeft: Boolean, initialY: Int?, openAppLabel: String, closeLabel: String): Boolean {
        ui.openAppButton.text = openAppLabel
        ui.closeButton.text = closeLabel

        if (!bubbleAttached) {
            val bounds = currentScreenBounds()
            val targetX = if (initialIsLeft) {
                FloatBubbleLayout.leftEdgeX(bounds, edgeMarginPx)
            } else {
                FloatBubbleLayout.rightEdgeX(bounds, bubbleWindowSizePx, edgeMarginPx)
            }
            val targetY = FloatBubbleLayout.clampBubbleY(
                initialY ?: (bounds.height * 0.35f).toInt(),
                bubbleWindowSizePx,
                bounds,
                safeMarginPx,
            )

            isLeftSide = initialIsLeft
            lastScreenBounds = bounds
            lastDisplayRotation = FloatBubbleLayout.displayRotation(uiContext)
            ui.bubbleParams.x = targetX
            ui.bubbleParams.y = targetY
            bubbleAttached = FloatBubbleLayout.addWindow(windowManager, ui.bubbleRoot, ui.bubbleParams)
            if (bubbleAttached) {
                registerBubbleAttachListener()
                registerApi28CutoutListenerIfNeeded()
                if (
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
                    uiContext !== service &&
                    !componentCallbacksRegistered
                ) {
                    uiContext.registerComponentCallbacks(overlayConfigCallbacks)
                    componentCallbacksRegistered = true
                }
                if (displayListener == null) {
                    displayListener = FloatBubbleLayout.registerDisplayListener(uiContext, handler) {
                        onScreenConfigChanged()
                        handler.removeCallbacks(deferredConfigRunnable)
                        handler.postDelayed(deferredConfigRunnable, 120L)
                    }
                }
            }
            return bubbleAttached
        }
        if (sideWindows.actionRowAttached) sideWindows.updateActionRowLayout()
        if (sideWindows.cardAttached) updateCardContentAndLayout()
        return bubbleAttached
    }

    fun render(phase: String, text: String, status: String, tone: String) {
        renderSeq++
        currentPhase = phase
        currentText = text
        currentStatus = status
        currentTone = tone

        ui.applyBubbleVisualState(uiContext, phase)
        val hasContent = hasCardContent()
        val keepTimed = holdPlaceholderActive && !hasContent && phase == "recording" && gestureMode != GestureMode.PRESSING
        if (!keepTimed) {
            handler.removeCallbacks(holdPlaceholderTimeoutRunnable)
            holdPlaceholderActive = false
        }
        renderPlaceholderActive = !hasContent && phase == "recording" && gestureMode == GestureMode.PRESSING
        cardWanted = hasContent || isPlaceholderWanted()
        if (!bubbleAttached) {
            ui.placeholder.hide()
            return
        }
        if (cardWanted) updateCardContentAndLayout() else sideWindows.detachCard()
    }

    fun onScreenConfigChanged() {
        if (!bubbleAttached) return
        val bounds = currentScreenBounds()
        val rotation = FloatBubbleLayout.displayRotation(uiContext)
        if (bounds == lastScreenBounds && rotation == lastDisplayRotation) return
        lastScreenBounds = bounds
        lastDisplayRotation = rotation
        snapAnimator?.cancel()
        snapAnimator = null
        if (gestureMode == GestureMode.DRAGGING) {
            handler.removeCallbacks(holdRunnable)
            activePointerId = MotionEvent.INVALID_POINTER_ID
            gestureMode = GestureMode.IDLE
            dismissPlaceholder()
        }
        ui.bubbleParams.x = if (isLeftSide) {
            FloatBubbleLayout.leftEdgeX(bounds, edgeMarginPx)
        } else {
            FloatBubbleLayout.rightEdgeX(bounds, bubbleWindowSizePx, edgeMarginPx)
        }
        ui.bubbleParams.y = FloatBubbleLayout.clampBubbleY(ui.bubbleParams.y, bubbleWindowSizePx, bounds, safeMarginPx)
        if (!sideWindows.safeUpdateViewLayout(ui.bubbleRoot, ui.bubbleParams)) return
        onPositionCommitted(isLeftSide, ui.bubbleParams.y)
        if (sideWindows.actionRowAttached) sideWindows.updateActionRowLayout()
        if (cardWanted) updateCardContentAndLayout()
    }

    /**
     * Clears any pending/active gesture state before window teardown and
     * reports whether a `pressDown` was still awaiting `pressUp`/`pressCancel`.
     */
    fun consumeActivePress(): Boolean {
        handler.removeCallbacks(holdRunnable)
        activePointerId = MotionEvent.INVALID_POINTER_ID
        val wasPressing = gestureMode == GestureMode.PRESSING
        gestureMode = GestureMode.IDLE
        dismissPlaceholder()
        return wasPressing
    }

    /**
     * Cancels an in-flight touch gesture (e.g. on screen-off or when a fresh
     * ACTION_DOWN arrives without the previous gesture ending).
     */
    fun cancelActiveGesture(snapToEdge: Boolean = true, animateSnap: Boolean = false) {
        handler.removeCallbacks(holdRunnable)
        activePointerId = MotionEvent.INVALID_POINTER_ID
        if (!animateSnap) {
            snapAnimator?.cancel()
            snapAnimator = null
        }
        val prev = gestureMode
        gestureMode = GestureMode.IDLE
        dismissPlaceholder()
        when (prev) {
            GestureMode.PRESSING -> {
                onPressCancel()
                if (snapToEdge) snapToEdgeIfNeeded(animate = animateSnap)
            }
            GestureMode.DRAGGING -> if (snapToEdge) snapToNearestEdge(animate = animateSnap)
            GestureMode.PENDING_HOLD, GestureMode.IDLE -> if (snapToEdge) snapToEdgeIfNeeded(animate = animateSnap)
        }
    }

    fun detachAll() {
        handler.removeCallbacksAndMessages(null)
        holdPlaceholderActive = false
        renderPlaceholderActive = false
        cardWanted = false
        ui.placeholder.hide()
        snapAnimator?.cancel()
        snapAnimator = null
        activePointerId = MotionEvent.INVALID_POINTER_ID
        gestureMode = GestureMode.IDLE
        FloatBubbleLayout.unregisterDisplayListener(uiContext, displayListener)
        displayListener = null
        lastWindowCutout = null
        lastWindowCutoutRotation = -1
        lastScreenBounds = null
        lastDisplayRotation = -1
        if (componentCallbacksRegistered) {
            try {
                uiContext.unregisterComponentCallbacks(overlayConfigCallbacks)
            } catch (_: Throwable) {
                // Context already torn down.
            }
            componentCallbacksRegistered = false
        }
        expectingBubbleDetach = true
        try {
            detachBubbleAttachListener(ui.bubbleRoot)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                ui.bubbleRoot.setOnApplyWindowInsetsListener(null)
            }
            sideWindows.detachActionRow()
            sideWindows.detachCard()
            if (bubbleAttached) {
                bubbleAttached = false
                FloatBubbleLayout.removeWindow(windowManager, ui.bubbleRoot)
            }
        } finally {
            expectingBubbleDetach = false
        }
    }

    private fun registerBubbleAttachListener() {
        if (bubbleAttachListener != null) return
        val root = ui.bubbleRoot
        val listener = object : View.OnAttachStateChangeListener {
            override fun onViewAttachedToWindow(v: View) = Unit

            override fun onViewDetachedFromWindow(v: View) {
                if (v !== ui.bubbleRoot || expectingBubbleDetach || !bubbleAttached) return
                val handleDetach = Runnable {
                    if (v !== ui.bubbleRoot || expectingBubbleDetach || !bubbleAttached) return@Runnable
                    bubbleAttached = false
                    handler.removeCallbacks(holdPlaceholderTimeoutRunnable)
                    holdPlaceholderActive = false
                    renderPlaceholderActive = false
                    cardWanted = false
                    ui.placeholder.hide()
                    snapAnimator?.cancel()
                    snapAnimator = null
                    detachBubbleAttachListener(v)
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                        v.setOnApplyWindowInsetsListener(null)
                    }
                    sideWindows.detachActionRow()
                    sideWindows.detachCard()
                    onOverlayFailed()
                }
                if (Looper.myLooper() == Looper.getMainLooper()) {
                    handleDetach.run()
                } else {
                    handler.post(handleDetach)
                }
            }
        }
        bubbleAttachListener = listener
        root.addOnAttachStateChangeListener(listener)
    }

    private fun detachBubbleAttachListener(view: View) {
        val listener = bubbleAttachListener ?: return
        view.removeOnAttachStateChangeListener(listener)
        bubbleAttachListener = null
    }

    private fun registerApi28CutoutListenerIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P || Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return
        }
        ui.bubbleRoot.setOnApplyWindowInsetsListener { view, insets ->
            val cutout = insets.displayCutout
            val rotation = FloatBubbleLayout.displayRotation(uiContext)
            if (cutout != null && (cutout != lastWindowCutout || rotation != lastWindowCutoutRotation)) {
                lastWindowCutout = cutout
                lastWindowCutoutRotation = rotation
                handler.post { onScreenConfigChanged() }
            }
            view.onApplyWindowInsets(insets)
        }
    }

    private fun currentScreenBounds(): ScreenBounds {
        val cutout = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P && Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val rotation = FloatBubbleLayout.displayRotation(uiContext)
            val cached = if (lastWindowCutoutRotation == rotation) lastWindowCutout else null
            cached ?: ui.bubbleRoot.rootWindowInsets?.displayCutout
        } else {
            null
        }
        return FloatBubbleLayout.screenBounds(uiContext, windowManager, cutout)
    }

    private fun handleBubbleTouch(event: MotionEvent): Boolean {
        if (!bubbleAttached) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (gestureMode != GestureMode.IDLE) {
                    cancelActiveGesture(snapToEdge = false)
                    if (!bubbleAttached) return false
                }
                snapAnimator?.cancel()
                snapAnimator = null
                handler.removeCallbacks(holdRunnable)
                activePointerId = event.getPointerId(0)
                downRawX = pointerRawX(event, 0)
                downRawY = pointerRawY(event, 0)
                downWindowX = ui.bubbleParams.x
                downWindowY = ui.bubbleParams.y
                gestureMode = GestureMode.PENDING_HOLD
                handler.postDelayed(holdRunnable, FloatBubbleLayout.HOLD_DELAY_MS)
                return true
            }
            MotionEvent.ACTION_POINTER_DOWN -> return true
            MotionEvent.ACTION_MOVE -> {
                val ptrIndex = event.findPointerIndex(activePointerId)
                if (ptrIndex < 0) return true
                val dx = pointerRawX(event, ptrIndex) - downRawX
                val dy = pointerRawY(event, ptrIndex) - downRawY
                when (gestureMode) {
                    GestureMode.PENDING_HOLD -> if (dx * dx + dy * dy > touchSlopSq) {
                        handler.removeCallbacks(holdRunnable)
                        gestureMode = GestureMode.DRAGGING
                        dismissPlaceholder()
                        setActionRowVisible(false)
                        if (bubbleAttached) {
                            moveBubbleTo((downWindowX + dx).toInt(), (downWindowY + dy).toInt())
                        }
                    }
                    GestureMode.DRAGGING -> moveBubbleTo((downWindowX + dx).toInt(), (downWindowY + dy).toInt())
                    GestureMode.PRESSING, GestureMode.IDLE -> Unit
                }
                return true
            }
            MotionEvent.ACTION_POINTER_UP -> {
                val liftedIndex = event.actionIndex
                if (event.getPointerId(liftedIndex) == activePointerId) {
                    val newIndex = if (liftedIndex == 0) 1 else 0
                    if (newIndex < event.pointerCount) {
                        activePointerId = event.getPointerId(newIndex)
                        downRawX = pointerRawX(event, newIndex)
                        downRawY = pointerRawY(event, newIndex)
                        downWindowX = ui.bubbleParams.x
                        downWindowY = ui.bubbleParams.y
                    } else {
                        activePointerId = MotionEvent.INVALID_POINTER_ID
                    }
                }
                return true
            }
            MotionEvent.ACTION_UP -> {
                handler.removeCallbacks(holdRunnable)
                activePointerId = MotionEvent.INVALID_POINTER_ID
                val prev = gestureMode
                gestureMode = GestureMode.IDLE
                when (prev) {
                    GestureMode.PRESSING -> {
                        if (isPlaceholderWanted()) armHoldPlaceholderTimeout()
                        onPressUp()
                        snapToEdgeIfNeeded()
                    }
                    GestureMode.DRAGGING -> {
                        dismissPlaceholder()
                        snapToNearestEdge()
                    }
                    GestureMode.PENDING_HOLD -> {
                        setActionRowVisible(!sideWindows.actionRowAttached)
                        snapToEdgeIfNeeded()
                    }
                    GestureMode.IDLE -> {
                        dismissPlaceholder()
                        snapToEdgeIfNeeded()
                    }
                }
                return true
            }
            MotionEvent.ACTION_CANCEL -> {
                handler.removeCallbacks(holdRunnable)
                activePointerId = MotionEvent.INVALID_POINTER_ID
                val prev = gestureMode
                gestureMode = GestureMode.IDLE
                dismissPlaceholder()
                when (prev) {
                    GestureMode.PRESSING -> {
                        onPressCancel()
                        snapToEdgeIfNeeded()
                    }
                    GestureMode.DRAGGING -> snapToNearestEdge()
                    GestureMode.PENDING_HOLD, GestureMode.IDLE -> snapToEdgeIfNeeded()
                }
                return true
            }
        }
        return false
    }

    private fun moveBubbleTo(rawX: Int, rawY: Int) {
        val bounds = currentScreenBounds()
        val leftX = FloatBubbleLayout.leftEdgeX(bounds, edgeMarginPx)
        val rightX = FloatBubbleLayout.rightEdgeX(bounds, bubbleWindowSizePx, edgeMarginPx)
        ui.bubbleParams.x = rawX.coerceIn(leftX, rightX)
        ui.bubbleParams.y = FloatBubbleLayout.clampBubbleY(rawY, bubbleWindowSizePx, bounds, safeMarginPx)
        if (!sideWindows.safeUpdateViewLayout(ui.bubbleRoot, ui.bubbleParams)) return
        if (sideWindows.cardAttached) sideWindows.updateCardPosition(bounds)
    }

    private fun snapToEdgeIfNeeded(animate: Boolean = true) {
        if (!bubbleAttached) return
        val bounds = currentScreenBounds()
        val leftX = FloatBubbleLayout.leftEdgeX(bounds, edgeMarginPx)
        val rightX = FloatBubbleLayout.rightEdgeX(bounds, bubbleWindowSizePx, edgeMarginPx)
        if (ui.bubbleParams.x != leftX && ui.bubbleParams.x != rightX) {
            snapToNearestEdge(animate = animate)
        }
    }

    private fun snapToNearestEdge(animate: Boolean = true) {
        if (!bubbleAttached) return
        val bounds = currentScreenBounds()
        lastScreenBounds = bounds
        val startX = ui.bubbleParams.x
        val leftX = FloatBubbleLayout.leftEdgeX(bounds, edgeMarginPx)
        val rightX = FloatBubbleLayout.rightEdgeX(bounds, bubbleWindowSizePx, edgeMarginPx)
        val isLeft = (startX - leftX) <= (rightX - startX)
        val targetX = if (isLeft) leftX else rightX
        val clampedY = FloatBubbleLayout.clampBubbleY(ui.bubbleParams.y, bubbleWindowSizePx, bounds, safeMarginPx)
        ui.bubbleParams.y = clampedY
        isLeftSide = isLeft
        onPositionCommitted(isLeft, clampedY)

        snapAnimator?.cancel()
        snapAnimator = null

        if (!animate || startX == targetX) {
            ui.bubbleParams.x = targetX
            if (!sideWindows.safeUpdateViewLayout(ui.bubbleRoot, ui.bubbleParams)) return
            if (sideWindows.actionRowAttached) sideWindows.updateActionRowLayout()
            if (cardWanted) updateCardContentAndLayout()
            return
        }

        val animator = ValueAnimator.ofInt(startX, targetX).apply {
            duration = FloatBubbleLayout.SNAP_DURATION_MS
            interpolator = DecelerateInterpolator()
            var cancelled = false
            addUpdateListener { anim ->
                if (snapAnimator !== anim || !bubbleAttached) {
                    anim.cancel()
                    return@addUpdateListener
                }
                ui.bubbleParams.x = anim.animatedValue as Int
                if (sideWindows.safeUpdateViewLayout(ui.bubbleRoot, ui.bubbleParams)) {
                    if (sideWindows.actionRowAttached) sideWindows.updateActionRowLayout()
                    if (sideWindows.cardAttached) sideWindows.updateCardPosition(bounds)
                }
            }
            addListener(object : AnimatorListenerAdapter() {
                override fun onAnimationCancel(animation: Animator) {
                    cancelled = true
                }

                override fun onAnimationEnd(animation: Animator) {
                    if (snapAnimator === animation) {
                        snapAnimator = null
                    }
                    if (!cancelled && bubbleAttached) {
                        if (ui.bubbleParams.x != targetX) {
                            ui.bubbleParams.x = targetX
                            sideWindows.safeUpdateViewLayout(ui.bubbleRoot, ui.bubbleParams)
                        }
                        if (sideWindows.actionRowAttached) sideWindows.updateActionRowLayout()
                        if (cardWanted) updateCardContentAndLayout()
                    }
                }
            })
        }
        snapAnimator = animator
        animator.start()
    }

    private fun setActionRowVisible(visible: Boolean) {
        if (visible) {
            dismissPlaceholder()
            sideWindows.updateActionRowLayout()
        } else {
            sideWindows.detachActionRow()
        }
        if (cardWanted) updateCardContentAndLayout()
    }

    private fun updateCardContentAndLayout() {
        if (!bubbleAttached || !cardWanted) return
        val bounds = currentScreenBounds()
        val placeRight = FloatBubbleLayout.shouldPlaceSideOnRight(
            bounds,
            ui.bubbleParams.x,
            bubbleWindowSizePx,
            gapPx,
            safeMarginPx,
        )
        val availSide = FloatBubbleLayout.availableSideWidth(
            uiContext,
            bounds,
            placeRight,
            ui.bubbleParams.x,
            bubbleWindowSizePx,
            gapPx,
            safeMarginPx,
        )
        val maxCardW = minOf(cardMaxWidthPx, availSide)
        if (isPlaceholderWanted()) {
            ui.bindCardPlaceholder(uiContext, maxCardW)
        } else {
            ui.placeholder.hide()
            if (!ui.bindCardContent(uiContext, maxCardW, currentText, currentStatus, currentTone)) {
                sideWindows.detachCard()
                return
            }
        }

        sideWindows.updateCardPosition(bounds, placeRight, maxCardW)
        if (bubbleAttached && sideWindows.cardAttached && isPlaceholderWanted()) {
            ui.placeholder.startPulseIfEnabled(uiContext)
        }
    }

    private fun hasCardContent(): Boolean = currentText.isNotEmpty() || currentStatus.isNotEmpty()

    private fun isPlaceholderWanted(): Boolean = holdPlaceholderActive || renderPlaceholderActive

    private fun armHoldPlaceholderTimeout() {
        holdPlaceholderActive = true
        renderPlaceholderActive = false
        cardWanted = true
        handler.removeCallbacks(holdPlaceholderTimeoutRunnable)
        handler.postDelayed(holdPlaceholderTimeoutRunnable, FloatBubblePlaceholder.HOLD_TIMEOUT_MS)
    }

    private fun startHoldPlaceholder() {
        armHoldPlaceholderTimeout()
        updateCardContentAndLayout()
    }

    private fun dismissPlaceholder() {
        handler.removeCallbacks(holdPlaceholderTimeoutRunnable)
        val hadPlaceholder = holdPlaceholderActive || renderPlaceholderActive
        holdPlaceholderActive = false
        renderPlaceholderActive = false
        ui.placeholder.hide()
        if (hadPlaceholder) reconcileCardAfterPlaceholderDismissed()
    }

    private fun reconcileCardAfterPlaceholderDismissed() {
        cardWanted = hasCardContent() || isPlaceholderWanted()
        if (bubbleAttached && cardWanted) updateCardContentAndLayout() else sideWindows.detachCard()
    }
}
