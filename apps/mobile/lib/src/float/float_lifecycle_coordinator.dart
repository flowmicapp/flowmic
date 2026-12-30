import 'dart:async';

import 'package:flutter/foundation.dart' show VoidCallback;

import 'float_surface.dart';

/// Enforces the floating-button lifecycle exception (design §3.4,
/// `docs/rebuild/08-MOBILE-SPEC.md` §3 & §8):
///
/// While [FloatSurface.active] is true, sending the FlowMic UI to the
/// background does NOT pause capture or tell the computer the phone is paused,
/// EXCEPT:
///   (a) when the screen turns off (`screenOff`, undone on `screenOn`), or
///   (b) immediately when the floating bubble closes while the app is not
///       visible.
///
/// Pause and resume stay strictly paired: a resume is emitted if and only if
/// a matching pause was actually sent, never after a skipped background.
class FloatLifecycleCoordinator {
  FloatLifecycleCoordinator({
    required Future<void> Function() pauseCapture,
    required Future<void> Function() resumeCapture,
    Future<void> Function()? onForegroundResumed,
  }) : _pauseCapture = pauseCapture,
       _resumeCapture = resumeCapture,
       _onForegroundResumed = onForegroundResumed;

  final Future<void> Function() _pauseCapture;
  final Future<void> Function() _resumeCapture;
  final Future<void> Function()? _onForegroundResumed;

  bool _appInBackground = false;
  bool _bubbleActive = false;
  bool _bubbleStarting = false;
  bool _screenOff = false;
  bool _sessionPaused = false;
  Future<void> _chain = Future<void>.value();
  FloatSurface? _boundSurface;
  VoidCallback? _surfaceListener;
  bool _disposed = false;

  bool get appInBackground => _appInBackground;
  bool get bubbleActive => _bubbleActive;
  bool get screenOff => _screenOff;
  bool get isSessionPaused => _sessionPaused;

  /// Desired pause state under the floating-button rule: screen-off always
  /// pauses; background pauses only when the floating bubble is inactive.
  bool get shouldBePaused =>
      _screenOff || (_appInBackground && !_bubbleActive && !_bubbleStarting);

  /// Waits for all queued pause/resume transitions to complete.
  Future<void> get settled => _chain;

  /// Connects this coordinator to [surface] so bubble activation/close and
  /// native `screenOff`/`screenOn` events update lifecycle pause state.
  void bindFloatSurface(FloatSurface surface) {
    _unbindSurface();
    _boundSurface = surface;
    _bubbleActive = surface.active;
    _bubbleStarting = surface.starting;
    void listener() {
      if (_disposed) return;
      _onBubbleStateChanged(active: surface.active, starting: surface.starting);
    }

    _surfaceListener = listener;
    surface.addListener(listener);
    surface.bindScreenEdges(onScreenOff: onScreenOff, onScreenOn: onScreenOn);
  }

  Future<void> onAppBackground() {
    _appInBackground = true;
    _boundSurface?.onAppHidden();
    return _reconcile();
  }

  Future<void> onAppForeground() {
    _appInBackground = false;
    _screenOff = false;
    return _enqueue(() async {
      await _applyDesiredPauseState();
      final Future<void> Function()? onResumed = _onForegroundResumed;
      if (onResumed != null) {
        await onResumed();
      }
    });
  }

  Future<void> onBubbleActiveChanged(bool active) =>
      _onBubbleStateChanged(active: active, starting: _bubbleStarting);

  Future<void> _onBubbleStateChanged({
    required bool active,
    required bool starting,
  }) {
    if (_bubbleActive == active && _bubbleStarting == starting) return _chain;
    _bubbleActive = active;
    _bubbleStarting = starting;
    return _reconcile();
  }

  Future<void> onScreenOff() {
    if (_screenOff) return _chain;
    _screenOff = true;
    return _reconcile();
  }

  Future<void> onScreenOn() {
    if (!_screenOff) return _chain;
    _screenOff = false;
    return _reconcile();
  }

  Future<void> _reconcile() => _enqueue(_applyDesiredPauseState);

  Future<void> _enqueue(Future<void> Function() step) {
    final Future<void> next = _chain.then((_) {
      if (_disposed) return null;
      return step();
    });
    _chain = next.catchError((Object _) {});
    return next;
  }

  Future<void> _applyDesiredPauseState() async {
    final bool targetPaused = shouldBePaused;
    if (targetPaused == _sessionPaused) return;
    _sessionPaused = targetPaused;
    if (targetPaused) {
      await _pauseCapture();
    } else {
      await _resumeCapture();
    }
  }

  void _unbindSurface() {
    final FloatSurface? surface = _boundSurface;
    final VoidCallback? listener = _surfaceListener;
    if (surface != null && listener != null) {
      surface.removeListener(listener);
      surface.bindScreenEdges(onScreenOff: null, onScreenOn: null);
    }
    _boundSurface = null;
    _surfaceListener = null;
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _unbindSurface();
  }
}
