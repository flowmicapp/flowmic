package app.flowmic.android

import android.content.Context
import android.os.Build
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager

/**
 * Side-window (action row and text card) attachment, placement, and layout
 * helpers split verbatim out of [FloatBubbleView] to stay under the
 * 800-line source cap.
 */
internal class FloatBubbleSideWindows(
    private val uiContext: Context,
    private val windowManager: WindowManager,
    private val ui: FloatBubbleUi,
    private val bubbleWindowSizePx: Int,
    private val cardMaxWidthPx: Int,
    private val gapPx: Int,
    private val safeMarginPx: Int,
    private val currentScreenBounds: () -> ScreenBounds,
    private val isBubbleAttached: () -> Boolean,
    private val isCardWanted: () -> Boolean,
    private val onOverlayFailed: () -> Unit,
) {
    var cardAttached = false
        private set
    var actionRowAttached = false
        private set

    fun updateActionRowLayout() {
        if (!isBubbleAttached()) return
        val bounds = currentScreenBounds()
        val placeRight = FloatBubbleLayout.shouldPlaceSideOnRight(
            bounds,
            ui.bubbleParams.x,
            bubbleWindowSizePx,
            gapPx,
            safeMarginPx,
        )
        val availWidth = FloatBubbleLayout.availableSideWidth(
            uiContext,
            bounds,
            placeRight,
            ui.bubbleParams.x,
            bubbleWindowSizePx,
            gapPx,
            safeMarginPx,
        )
        val eachButtonMax = ((availWidth - FloatBubbleLayout.dp(uiContext, 18)) / 2).coerceAtLeast(1)
        ui.openAppButton.maxWidth = eachButtonMax
        ui.closeButton.maxWidth = eachButtonMax
        ui.actionRowRoot.maxWidthPx = availWidth
        ui.actionRowRoot.measure(
            View.MeasureSpec.makeMeasureSpec(availWidth, View.MeasureSpec.AT_MOST),
            View.MeasureSpec.makeMeasureSpec(bounds.height, View.MeasureSpec.AT_MOST),
        )
        val rowW = ui.actionRowRoot.measuredWidth
        val rowH = ui.actionRowRoot.measuredHeight
        val desiredX = if (placeRight) {
            ui.bubbleParams.x + bubbleWindowSizePx + gapPx
        } else {
            ui.bubbleParams.x - gapPx - rowW
        }
        ui.actionRowParams.x = FloatBubbleLayout.clampHorizontal(desiredX, rowW, bounds, safeMarginPx)
        ui.actionRowParams.y = FloatBubbleLayout.clampVertical(
            ui.bubbleParams.y + (bubbleWindowSizePx - rowH) / 2,
            rowH,
            bounds,
            safeMarginPx,
        )

        if (actionRowAttached) {
            safeUpdateViewLayout(ui.actionRowRoot, ui.actionRowParams)
        } else {
            actionRowAttached = FloatBubbleLayout.addWindow(windowManager, ui.actionRowRoot, ui.actionRowParams)
            if (!actionRowAttached) onOverlayFailed()
        }
    }

    fun detachActionRow() {
        if (!actionRowAttached) return
        actionRowAttached = false
        FloatBubbleLayout.removeWindow(windowManager, ui.actionRowRoot)
    }

    fun updateCardPosition(
        bounds: ScreenBounds,
        placeRight: Boolean = FloatBubbleLayout.shouldPlaceSideOnRight(
            bounds,
            ui.bubbleParams.x,
            bubbleWindowSizePx,
            gapPx,
            safeMarginPx,
        ),
        maxCardW: Int = minOf(
            cardMaxWidthPx,
            FloatBubbleLayout.availableSideWidth(
                uiContext,
                bounds,
                placeRight,
                ui.bubbleParams.x,
                bubbleWindowSizePx,
                gapPx,
                safeMarginPx,
            ),
        ),
    ) {
        if (!isBubbleAttached() || !isCardWanted()) return
        ui.cardRoot.minimumWidth = minOf(FloatBubbleLayout.dp(uiContext, 72), maxCardW)
        ui.cardRoot.maxWidthPx = maxCardW
        ui.cardRoot.measure(
            View.MeasureSpec.makeMeasureSpec(maxCardW, View.MeasureSpec.AT_MOST),
            View.MeasureSpec.makeMeasureSpec(bounds.height, View.MeasureSpec.AT_MOST),
        )
        val cardW = ui.cardRoot.measuredWidth
        val cardH = ui.cardRoot.measuredHeight

        val desiredX = if (placeRight) {
            ui.bubbleParams.x + bubbleWindowSizePx + gapPx
        } else {
            ui.bubbleParams.x - gapPx - cardW
        }
        ui.cardParams.x = FloatBubbleLayout.clampHorizontal(desiredX, cardW, bounds, safeMarginPx)
        val gap = FloatBubbleLayout.dp(uiContext, 6)
        val desiredY = if (actionRowAttached) {
            val belowY = ui.actionRowParams.y + ui.actionRowRoot.measuredHeight + gap
            val maxY = bounds.height - bounds.bottomSafe - safeMarginPx - cardH
            if (belowY <= maxY) belowY else ui.actionRowParams.y - gap - cardH
        } else {
            ui.bubbleParams.y + (bubbleWindowSizePx - cardH) / 2
        }
        ui.cardParams.y = FloatBubbleLayout.clampVertical(desiredY, cardH, bounds, safeMarginPx)

        if (cardAttached) {
            safeUpdateViewLayout(ui.cardRoot, ui.cardParams)
        } else {
            cardAttached = FloatBubbleLayout.addWindow(windowManager, ui.cardRoot, ui.cardParams)
            if (!cardAttached) onOverlayFailed()
        }
    }

    fun detachCard() {
        ui.placeholder.hide()
        if (!cardAttached) return
        cardAttached = false
        FloatBubbleLayout.removeWindow(windowManager, ui.cardRoot)
    }

    fun safeUpdateViewLayout(view: View, params: WindowManager.LayoutParams): Boolean {
        return try {
            windowManager.updateViewLayout(view, params)
            true
        } catch (_: Throwable) {
            onOverlayFailed()
            false
        }
    }
}

internal fun pointerRawX(event: MotionEvent, pointerIndex: Int): Float =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        event.getRawX(pointerIndex)
    } else {
        event.getX(pointerIndex) + (event.rawX - event.getX(0))
    }

internal fun pointerRawY(event: MotionEvent, pointerIndex: Int): Float =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        event.getRawY(pointerIndex)
    } else {
        event.getY(pointerIndex) + (event.rawY - event.getY(0))
    }
