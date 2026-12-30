// Part of float_surface.dart — render-state projection.
// Split verbatim out of float_surface.dart to stay comfortably under the
// 800-line file cap before applying FB-2 review fixes.

part of 'float_surface.dart';

extension _FloatSurfaceRender on FloatSurface {
  FloatRenderState _computeDesiredRender() {
    if (_showBusyBlocked) {
      if (!_canStartPress) {
        return _computeBlockedState(allowBusyWhenTracking: true) ??
            const FloatRenderState.idle();
      }
      _showBusyBlocked = false;
    }

    if (_trackingUtterance && !_released) {
      if (_awaitingPttDownStart) {
        return _computeBlockedState(allowBusyWhenTracking: false) ??
            const FloatRenderState.idle();
      }
      if (_controller.liveText.isNotEmpty) {
        _lastHoldLiveText = _controller.liveText;
      }
      final String? clientId = _trackedClientId;
      final TimelineEntry? entry = clientId == null
          ? null
          : _controller.store.findByClientId(clientId);
      if (entry != null) {
        _holding = false;
        _released = true;
      } else if (_controller.sessionState != SessionState.recording) {
        final FloatRenderState? blocked = _computeBlockedState(
          allowBusyWhenTracking: false,
        );
        if (blocked != null) {
          _clearUtteranceState();
          return blocked;
        }
        _holding = false;
        _released = true;
      } else {
        return FloatRenderState(
          phase: FloatRenderPhase.recording,
          text: _controller.liveText,
          status: '',
          tone: FloatRenderTone.neutral,
        );
      }
    }

    if (_trackingUtterance && _released) {
      if (_controller.session.pcBusyOnScreen(
            _controller.session.connectedInstanceId,
          ) ||
          _controller.session.releaseCooldown.isOnScreen(
            _controller.session.scope.key,
          )) {
        return _computeBlockedState(allowBusyWhenTracking: false)!;
      }
      final AppStrings s = _strings();
      final String? clientId = _trackedClientId;
      final TimelineEntry? entry = clientId == null
          ? null
          : _controller.store.findByClientId(clientId);
      final bool awaitingCompose =
          _controller.utteranceCompose.isRunning &&
          (entry == null ||
              _controller.utteranceCompose.activeEntryId == entry.id);
      if (awaitingCompose) {
        _resultResetTimer?.cancel();
        _resultResetTimer = null;
        _settledTimerForEntryId = null;
        final String working = _workingText();
        return FloatRenderState(
          phase: FloatRenderPhase.working,
          text: working.isNotEmpty || entry == null
              ? working
              : _entryOrHoldText(entry),
          status: s.pttProcessing,
          tone: FloatRenderTone.neutral,
        );
      }
      if (entry != null) {
        final DeliveryFace face = deliveryFaceOf(
          entry,
          queued: _controller.queuedEntryIds.contains(entry.id),
          owed: _controller.owedEntryIds.contains(entry.id),
        );
        final bool liveLinkToPc =
            _controller.connection == ConnectionState.connected &&
            _controller.session.pcPresence.value != PcPresence.offline;
        if (face == DeliveryFace.delivering ||
            (face == DeliveryFace.queued &&
                liveLinkToPc &&
                _controller.hasFirstFrameOut(entry.clientId))) {
          _resultResetTimer?.cancel();
          _resultResetTimer = null;
          _settledTimerForEntryId = null;
          return FloatRenderState(
            phase: FloatRenderPhase.working,
            text: _entryOrHoldText(entry),
            status: s.pttProcessing,
            tone: FloatRenderTone.neutral,
          );
        }
        final String label = deliveryFaceMeta(face, s).label;
        final String pcName =
            face == DeliveryFace.noted || entry.neverSent
                ? ''
                : _targetComputerName();
        final String status = pcName.isEmpty ? label : '$label · $pcName';
        final String timerKey = '${entry.id}:${face.name}';
        if (_settledTimerForEntryId != timerKey) {
          _settledTimerForEntryId = timerKey;
          _scheduleResultReset();
        }
        return FloatRenderState(
          phase: FloatRenderPhase.result,
          text: _entryOrHoldText(entry),
          status: status,
          tone: _toneForFace(face),
        );
      }

      final bool finalDelivered =
          _trackedClientId == null ||
          _controller.activeUtteranceClientId != _trackedClientId;
      final BannerItem? failure = _utteranceTerminalBanner(s);
      if (!_awaitingPttUpEnd &&
          ((sessionAcceptsPttDown(_controller.sessionState) &&
                  (finalDelivered || failure != null)) ||
              // NR-480 — and the notice that says what became of it is not
              // still being decided: closing here would drop it.
              (_controller.sessionState == SessionState.disconnected &&
                  (failure != null ||
                      !_controller.session.releasedPressVerdictPending)))) {
        if (failure != null) {
          if (_settledTimerForEntryId != failure.id) {
            _settledTimerForEntryId = failure.id;
            _scheduleResultReset();
          }
          return FloatRenderState(
            phase: FloatRenderPhase.result,
            text: _lastHoldLiveText,
            status: failure.message,
            tone: failure.severity == BannerSeverity.blocking
                ? FloatRenderTone.error
                : FloatRenderTone.warn,
          );
        }
        _clearUtteranceState();
        return _computeBlockedState(allowBusyWhenTracking: false) ??
            const FloatRenderState.idle();
      }

      _resultResetTimer?.cancel();
      _resultResetTimer = null;
      _settledTimerForEntryId = null;
      // NR-478 — a stretch is missing and the sentence is still to come. The
      // person looks at another app, so the notice has to be here too, and the
      // card keeps waiting: it must not end before the sentence does.
      final BannerItem? notice =
          _controller.sttStalled?.finalFollows ?? false ? failure : null;
      return FloatRenderState(
        phase: FloatRenderPhase.working,
        text: _workingText(),
        status: notice?.message ?? s.pttProcessing,
        tone: notice == null ? FloatRenderTone.neutral : FloatRenderTone.warn,
      );
    }

    return _computeBlockedState(allowBusyWhenTracking: false) ??
        const FloatRenderState.idle();
  }

  FloatRenderState? _computeBlockedState({
    required bool allowBusyWhenTracking,
  }) {
    final AppStrings s = _strings();
    if (_controller.session.pcBusyOnScreen(
      _controller.session.connectedInstanceId,
    )) {
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: s.capsuleTakenNotice,
        tone: FloatRenderTone.error,
      );
    }

    final cooldown = _controller.session.releaseCooldown;
    if (cooldown.isOnScreen(_controller.session.scope.key)) {
      final bool revoked = cooldown.latchedRevoked;
      final int rawSecs =
          ((cooldown.latchedRemaining()?.inMilliseconds ?? 0) / 1000).ceil();
      final int secs = rawSecs < 1 ? 1 : rawSecs;
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: revoked
            ? s.pcReleasedRevokedNotice
            : s.pcReleasedNotice(secs),
        tone: FloatRenderTone.error,
      );
    }

    final BannerQueue banners = chatBannerSources(
      controller: _controller,
      strings: s,
      onRetrySendFailure: null,
    );
    final BannerItem? micBanner = _findBanner(
      banners,
      BannerIds.micPermission,
    );
    if (micBanner != null) {
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: micBanner.message,
        tone: FloatRenderTone.error,
      );
    }

    if (_controller.articleFinishing) {
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: s.articleBusyFinishing,
        tone: FloatRenderTone.warn,
      );
    }

    if (_isContinuousRecording) {
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: s.floatRefusalContinuousRecording,
        tone: FloatRenderTone.warn,
      );
    }

    if (_controller.connection != ConnectionState.connected) {
      final BannerItem? linkBanner = _findBanner(banners, BannerIds.link);
      if (linkBanner != null) {
        return FloatRenderState(
          phase: FloatRenderPhase.blocked,
          status: linkBanner.message,
          tone: linkBanner.severity == BannerSeverity.blocking
              ? FloatRenderTone.error
              : FloatRenderTone.warn,
        );
      }
      final BannerItem? top = banners.top;
      if (top != null && top.severity == BannerSeverity.blocking) {
        return FloatRenderState(
          phase: FloatRenderPhase.blocked,
          status: top.message,
          tone: FloatRenderTone.error,
        );
      }
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: s.pttDisabled,
        tone: FloatRenderTone.error,
      );
    }

    if (!_controller.canPtt && (allowBusyWhenTracking || !_trackingUtterance)) {
      return FloatRenderState(
        phase: FloatRenderPhase.blocked,
        status: s.appendUnavailableBusy,
        tone: FloatRenderTone.warn,
      );
    }

    return null;
  }

  BannerItem? _utteranceTerminalBanner(AppStrings s) {
    final BannerQueue banners = chatBannerSources(
      controller: _controller,
      strings: s,
      onRetrySendFailure: null,
    );
    return _findBanner(banners, BannerIds.sttStall) ??
        _findBanner(banners, BannerIds.autoStop) ??
        _findBanner(banners, BannerIds.utteranceCompose) ??
        _findBanner(banners, BannerIds.aiCompose);
  }

  BannerItem? _findBanner(BannerQueue queue, String id) {
    for (final BannerItem item in queue.all) {
      if (item.id == id) return item;
    }
    return null;
  }

  String _workingText() =>
      _controller.liveText.isNotEmpty
          ? _controller.liveText
          : _lastHoldLiveText;

  String _entryOrHoldText(TimelineEntry entry) {
    if (entry.outputText.isNotEmpty) return entry.outputText;
    final String? src = entry.sourceText;
    if (src != null && src.isNotEmpty) return src;
    return _lastHoldLiveText;
  }

  String _targetComputerName() {
    final String? name =
        _computerNameOverride != null
            ? _computerNameOverride()
            : _controller.pcDisplayName;
    return name?.trim() ?? '';
  }

  FloatRenderTone _toneForFace(DeliveryFace face) => switch (face) {
    DeliveryFace.injected || DeliveryFace.noted => FloatRenderTone.ok,
    DeliveryFace.refused || DeliveryFace.failed => FloatRenderTone.error,
    DeliveryFace.unsent ||
    DeliveryFace.queued ||
    DeliveryFace.delivering ||
    DeliveryFace.undelivered ||
    DeliveryFace.noAnswerYet ||
    DeliveryFace.injectionUncertain ||
    DeliveryFace.noFocus ||
    DeliveryFace.deferredNotInjected ||
    DeliveryFace.deliveredNotInjected => FloatRenderTone.warn,
  };
}
