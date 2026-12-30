// Part of float_surface.dart — press serialization, platform events, and render dispatch.
// Split verbatim out of float_surface.dart to stay under the 800-line cap.

part of 'float_surface.dart';

extension _FloatSurfacePress on FloatSurface {
  Future<void> _enqueuePress(Future<void> Function() action) {
    final Future<void> next = _pressChain.then((_) {
      if (_disposed) return null;
      return action();
    });
    _pressChain = next.catchError((Object _) {});
    return next;
  }

  Future<bool> _doPressDown(int holdGen) async {
    if (_disposed || !_active) {
      if (_openPressGen == holdGen) _openPressGen = null;
      _completedPttDownGen = holdGen;
      _endedDuringStartGens.remove(holdGen);
      return false;
    }
    if (_endedDuringStartGens.remove(holdGen)) {
      if (_openPressGen == holdGen) _openPressGen = null;
      _completedPttDownGen = holdGen;
      await _sendRenderIfChanged(_computeDesiredRender(), force: true);
      return false;
    }
    if (!_canStartPress) {
      if (_openPressGen == holdGen) _openPressGen = null;
      _completedPttDownGen = holdGen;
      _endedDuringStartGens.remove(holdGen);
      _resultResetTimer?.cancel();
      _resultResetTimer = null;
      _showBusyBlocked = true;
      final FloatRenderState next =
          _computeBlockedState(allowBusyWhenTracking: true) ??
          const FloatRenderState.idle();
      await _sendRenderIfChanged(next, force: true);
      return false;
    }

    _showBusyBlocked = false;
    _resultResetTimer?.cancel();
    _resultResetTimer = null;
    _settledTimerForEntryId = null;
    _holding = true;
    _released = false;
    _trackingUtterance = true;
    _awaitingPttDownStart = true;
    _lastHoldLiveText = '';
    _trackedClientId = null;

    final bool started;
    bool endedDuringStart = false;
    try {
      started = await _controller.pttDown(forceDirect: true);
    } finally {
      _awaitingPttDownStart = false;
      _completedPttDownGen = holdGen;
      if (_openPressGen == holdGen) _openPressGen = null;
      endedDuringStart = _endedDuringStartGens.remove(holdGen);
    }
    if (_disposed) return false;
    final bool blockedDuringStart =
        _controller.session.pcBusyOnScreen(
          _controller.session.connectedInstanceId,
        ) ||
        _controller.session.releaseCooldown.isOnScreen(
          _controller.session.scope.key,
        );
    if (!_active || endedDuringStart || blockedDuringStart) {
      _clearUtteranceState();
      if (started) {
        await _controller.pttCancel();
      }
      if ((endedDuringStart || blockedDuringStart) && !_disposed && _active) {
        await _sendRenderIfChanged(_computeDesiredRender(), force: true);
      }
      return false;
    }
    if (!started) {
      _holding = false;
      _trackingUtterance = false;
      final FloatRenderState? blocked = _computeBlockedState(
        allowBusyWhenTracking: true,
      );
      _showBusyBlocked = blocked != null;
      await _sendRenderIfChanged(
        blocked ?? const FloatRenderState.idle(),
        force: true,
      );
      return false;
    }

    _trackedClientId = _controller.activeUtteranceClientId;
    if (_controller.liveText.isNotEmpty) {
      _lastHoldLiveText = _controller.liveText;
    }
    await _syncRender();
    return true;
  }

  Future<void> _doPressUp({int? abortedHoldGen}) async {
    if (abortedHoldGen != null || _disposed || !_active || !_holding) return;
    if (_controller.liveText.isNotEmpty) {
      _lastHoldLiveText = _controller.liveText;
    }
    _holding = false;
    _released = true;
    _awaitingPttUpEnd = true;
    await _syncRender();
    try {
      await _controller.pttUp();
    } finally {
      _awaitingPttUpEnd = false;
    }
    if (_disposed || !_active) return;
    await _syncRender();
  }

  Future<void> _doPressCancel({int? abortedHoldGen}) async {
    if (abortedHoldGen != null || _disposed || !_active || !_holding) return;
    _clearUtteranceState();
    await _controller.pttCancel();
    if (_disposed || !_active) return;
    await _syncRender();
  }

  void _onPlatformEvent(FloatBubbleEvent event) {
    if (_disposed) return;
    switch (event) {
      case FloatPressDownEvent():
        unawaited(pressDown());
      case FloatPressUpEvent():
        unawaited(pressUp());
      case FloatPressCancelEvent():
        unawaited(pressCancel());
      case FloatClosedEvent():
        _handleNativeClosed();
      case FloatScreenOffEvent():
        final Future<void> Function()? cb = _onScreenOff;
        if (cb != null) unawaited(cb());
      case FloatScreenOnEvent():
        final Future<void> Function()? cb = _onScreenOn;
        if (cb != null) unawaited(cb());
    }
  }

  void _onControllerChanged() {
    _continueOnceConnected();
    if (_disposed || !_active) return;
    if (_syncScheduled) return;
    _syncScheduled = true;
    scheduleMicrotask(() {
      _syncScheduled = false;
      if (_disposed || !_active) return;
      unawaited(_syncRender());
    });
  }

  Future<void> _syncRender() async {
    if (_disposed || !_active) return;
    final FloatRenderState next = _computeDesiredRender();
    await _sendRenderIfChanged(next);
  }

  Future<void> _sendRenderIfChanged(
    FloatRenderState next, {
    bool force = false,
  }) async {
    if (_disposed || !_active || (!force && next == _lastSentRender)) return;
    _lastSentRender = next;
    try {
      await _platform.render(next);
    } on PlatformException {
      // Render updates are best-effort over the channel.
    }
  }

  void _clearUtteranceState() {
    _resultResetTimer?.cancel();
    _resultResetTimer = null;
    _holding = false;
    _released = false;
    _trackingUtterance = false;
    _awaitingPttUpEnd = false;
    _showBusyBlocked = false;
    _lastHoldLiveText = '';
    _trackedClientId = null;
    _settledTimerForEntryId = null;
  }
}
