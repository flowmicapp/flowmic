import 'dart:async';

import 'package:flutter/foundation.dart' show ChangeNotifier, Listenable;
import 'package:flutter/services.dart' show PlatformException;
import 'package:permission_handler/permission_handler.dart' as ph;

import '../auth/login_controller.dart' show LoginErrorCodes;
import '../permission/os_permission.dart';
import '../permission/platform_permission.dart';
import '../ptt/mic_permission.dart';
import '../ptt/ptt_session.dart';
import '../session/chat_controller.dart';
import '../session/pc_presence.dart' show PcPresence;
import '../settings/app_settings.dart';
import '../settings/app_strings.dart';
import '../signaling/album_away.dart';
import '../signaling/state_machine.dart';
import '../timeline/entry_never_sent.dart';
import '../timeline/timeline_entry.dart';
import '../ui/banner_queue.dart';
import '../ui/chat_banner_sources.dart';
import '../ui/status_badge.dart';
import 'float_bubble_channel.dart';

part 'float_surface_render.dart';
part 'float_surface_press.dart';

/// Bounds native `start` so an unanswered `onStartCommand` never wedges `enter()`.
const Duration kFloatStartTimeout = Duration(seconds: 6);

/// Bounds OS permission dialogs so a dropped Android callback never wedges `enter()`.
const Duration kFloatPermissionReplyTimeout = Duration(seconds: 30);

/// How long a return from the system settings waits for the connection that
/// Android cut while the app was behind them.
const Duration kFloatReconnectWait = Duration(seconds: 20);

/// Why the most recent [FloatSurface.enter] attempt did not enter floating mode.
enum FloatRefusal {
  unsupported,
  overlayDenied,
  micDenied,
  notificationsDenied,
  serviceRefused,
  continuousRecording,
  pttUnavailable,
  authExpired,
  pairingInvalid,
}

/// Controller-backed state holder for the Android floating talk button.
///
/// Design contract (`docs/strategy/2026-12-19-phone-floating-button-design.md`):
/// - Reuses [ChatController.pttDown] / [ChatController.pttUp] /
///   [ChatController.pttCancel] with no parallel speech pipeline.
/// - Pins utterances started from the bubble to [SendPolicy.direct].
/// - Maps settled row status via [deliveryFaceOf] and [deliveryFaceMeta], and
///   blocked reasons via the same sources the transcription screen renders.
class FloatSurface extends ChangeNotifier {
  FloatSurface({
    required ChatController controller,
    FloatBubblePlatform? platform,
    OsPermissionPort? notificationPermission,
    AppStrings Function()? strings,
    String? Function()? computerName,
    Duration resultDisplayDuration = const Duration(seconds: 3),
    Duration reconnectWait = kFloatReconnectWait,
  }) : _controller = controller,
       _platform = platform ?? MethodChannelFloatBubblePlatform(),
       _notificationPermission =
           notificationPermission ??
           const PlatformOsPermission(ph.Permission.notification),
       _stringsOverride = strings,
       _computerNameOverride = computerName,
       _resultDisplayDuration = resultDisplayDuration,
       _reconnectLimit = reconnectWait {
    _listenSources = <Listenable>[
      _controller,
      _controller.store,
      AlbumAway.instance,
      _controller.session.reconnect.reconnecting,
      _controller.session.micPermission.face,
      _controller.session.releaseCooldown.tick,
      _controller.session.pcPresence,
      ?_controller.appSettings,
    ];
    for (final Listenable source in _listenSources) {
      source.addListener(_onControllerChanged);
    }
    _controller.session.authValid.addListener(_onAuthValidChanged);
    _eventsSub = _platform.events.listen(_onPlatformEvent);
  }

  final ChatController _controller;
  final FloatBubblePlatform _platform;
  final OsPermissionPort _notificationPermission;
  final AppStrings Function()? _stringsOverride;
  final String? Function()? _computerNameOverride;
  final Duration _resultDisplayDuration;
  final Duration _reconnectLimit;

  late final List<Listenable> _listenSources;
  StreamSubscription<FloatBubbleEvent>? _eventsSub;

  bool _active = false;
  int? _inFlightEnterGen;
  int _exitingDepth = 0;
  int _enterGeneration = 0;
  bool _starting = false;
  bool _awaitingOverlayResume = false;

  /// Running while a return from the settings waits for the connection.
  Timer? _reconnectWait;
  bool _disposed = false;
  bool _syncScheduled = false;

  int _refusalTicket = 0;
  FloatRefusal? _lastRefusal;
  FloatCapabilities _capabilities = const FloatCapabilities.unsupported();
  FloatRenderState? _lastSentRender;

  // Utterance / press tracking state for the currently held or settling bubble press.
  bool _holding = false;
  bool _released = false;
  bool _trackingUtterance = false;
  bool _awaitingPttDownStart = false;
  bool _awaitingPttUpEnd = false;
  int _holdGen = 0;
  int? _openPressGen;
  int _completedPttDownGen = 0;
  final Set<int> _endedDuringStartGens = <int>{};
  bool _showBusyBlocked = false;
  String _lastHoldLiveText = '';
  String? _trackedClientId;
  String? _settledTimerForEntryId;
  Timer? _resultResetTimer;

  Future<void> _pressChain = Future<void>.value();
  Future<void> _lifecycleChain = Future<void>.value();
  Completer<void>? _enterWaitCanceller;
  Future<void> Function()? _onScreenOff;
  Future<void> Function()? _onScreenOn;

  bool get active => _active;
  bool get entering => _inFlightEnterGen == _enterGeneration;
  bool get _exiting => _exitingDepth > 0;
  bool get starting => _starting;
  int get refusalTicket => _refusalTicket;
  FloatRefusal? get lastRefusal => _lastRefusal;
  FloatCapabilities get capabilities => _capabilities;
  bool get overlaySupported => _capabilities.overlaySupported;
  bool get awaitingOverlayResume => _awaitingOverlayResume;
  void clearPendingOverlayResume() {
    _awaitingOverlayResume = false;
    _stopReconnectWait();
  }

  FloatRenderState? get lastRender => _lastSentRender;

  AppStrings _strings() =>
      _stringsOverride?.call() ??
      AppStrings.of(_controller.appSettings?.locale ?? kDefaultUiLocale);

  bool get _isContinuousRecording =>
      _controller.session.continuous.isActive ||
      _controller.session.continuousStillCapturing;

  bool get _canStartPress =>
      _controller.canPtt &&
      !_controller.session.pcBusyOnScreen(
        _controller.session.connectedInstanceId,
      ) &&
      !_controller.session.releaseCooldown.isOnScreen(
        _controller.session.scope.key,
      );

  /// Binds native `screenOff` / `screenOn` notifications to the lifecycle unit.
  void bindScreenEdges({
    required Future<void> Function()? onScreenOff,
    required Future<void> Function()? onScreenOn,
  }) {
    _onScreenOff = onScreenOff;
    _onScreenOn = onScreenOn;
  }

  /// Queries platform capabilities and notifies if [capabilities] changed.
  Future<FloatCapabilities> refreshCapabilities() async {
    if (_disposed) return _capabilities;
    final FloatCapabilities caps;
    try {
      caps = await _platform.capabilities();
    } on PlatformException {
      return _capabilities;
    }
    if (_disposed) return _capabilities;
    if (caps != _capabilities) {
      _capabilities = caps;
      notifyListeners();
    }
    return caps;
  }

  /// Human-facing sentence explaining [refusal] and where to grant the missing
  /// permission, reusing [MicStrings.micPermanentlyDenied] when applicable.
  String refusalMessage(FloatRefusal refusal, AppStrings s) => switch (refusal) {
    FloatRefusal.unsupported => s.floatRefusalUnsupported,
    FloatRefusal.continuousRecording => s.floatRefusalContinuousRecording,
    FloatRefusal.micDenied =>
      _controller.session.micPermission.face.value ==
              MicFlowFace.permanentlyDenied
          ? s.micPermanentlyDenied
          : s.floatRefusalMic,
    FloatRefusal.notificationsDenied => s.floatRefusalNotifications,
    FloatRefusal.overlayDenied => s.floatRefusalOverlay,
    FloatRefusal.serviceRefused => s.floatRefusalService,
    FloatRefusal.pttUnavailable =>
      _computeBlockedState(allowBusyWhenTracking: true)?.status ??
          s.pttDisabled,
    FloatRefusal.authExpired => s.loginError(LoginErrorCodes.tokenExpired),
    FloatRefusal.pairingInvalid => _isCloudChannel
        ? s.cloudError('AUTH_TOKEN_INVALID')
        : s.pairError('AUTH_TOKEN_INVALID'),
  };

  bool get _isCloudChannel =>
      _controller.session.isCloudChannel || _controller.noPcTarget;

  FloatRefusal _authRefusal() => _controller.session.authWasExpired
      ? FloatRefusal.authExpired
      : FloatRefusal.pairingInvalid;

  bool get _isScreenLeavingOnAuthLoss =>
      _controller.sessionLost ||
      _controller.connection != ConnectionState.connected ||
      _controller.session.authWasExpired;

  bool _abandonOnAuthInvalid() =>
      _isScreenLeavingOnAuthLoss ? false : _refuse(_authRefusal());

  void _cancelInFlightEnterWait() {
    final Completer<void>? c = _enterWaitCanceller;
    if (c != null && !c.isCompleted) c.complete();
  }

  Future<({T? value, bool timedOut})> _awaitWithDeadline<T>(
    Future<T> future,
    Duration timeout,
  ) async {
    final Completer<T?> race = Completer<T?>();
    final Completer<void> cancel = Completer<void>();
    _enterWaitCanceller = cancel;
    bool timedOut = false;
    final Timer timer = Timer(timeout, () {
      timedOut = true;
      if (!race.isCompleted) race.complete(null);
    });
    unawaited(
      cancel.future.then((_) {
        if (!race.isCompleted) race.complete(null);
      }),
    );
    unawaited(
      future.then(
        (T value) {
          if (!race.isCompleted) race.complete(value);
        },
        onError: (Object error, StackTrace stack) {
          if (!race.isCompleted) race.completeError(error, stack);
        },
      ),
    );
    try {
      return (value: await race.future, timedOut: timedOut);
    } finally {
      timer.cancel();
      if (identical(_enterWaitCanceller, cancel)) _enterWaitCanceller = null;
    }
  }

  Future<void> _stopBestEffort() async {
    try {
      await _platform.stop();
    } on PlatformException {
      // Ignore channel stop errors so controller state always resets.
    }
  }

  /// Enters floating mode after running all prerequisite gates in order:
  /// non-continuous -> capabilities -> mic gate -> Android 13+ notification
  /// permission -> overlay permission (opening Settings if missing) -> `start`.
  Future<bool> enter() {
    _stopReconnectWait();
    return _enqueueEnter(fromOverlayResume: false);
  }

  /// Called when FlowMic returns to the foreground; continues a pending [enter]
  /// automatically after visiting overlay settings without re-opening them.
  Future<bool> onAppResumed() {
    if (!_awaitingOverlayResume || _disposed || entering) {
      return Future<bool>.value(false);
    }
    _awaitingOverlayResume = false;
    return _enqueueEnter(fromOverlayResume: true);
  }

  bool get _linkDown =>
      _controller.connection != ConnectionState.connected;

  void _stopReconnectWait() {
    _reconnectWait?.cancel();
    _reconnectWait = null;
  }

  void _waitForConnection() {
    _stopReconnectWait();
    _reconnectWait = Timer(_reconnectLimit, () {
      _reconnectWait = null;
      if (!_disposed) _refuse(FloatRefusal.pttUnavailable);
    });
  }

  /// Decides once, the moment the connection is back: [_enterInternal] asks
  /// everything again, so a permission taken back or a recording that has begun
  /// meanwhile ends in its reason, not in a floating button.
  void _continueOnceConnected() {
    if (_disposed || _reconnectWait == null || _linkDown) return;
    _stopReconnectWait();
    unawaited(_enqueueEnter(fromOverlayResume: true));
  }

  /// The app was left again while waiting: the next return continues.
  void onAppHidden() {
    if (_disposed || _reconnectWait == null) return;
    _stopReconnectWait();
    _awaitingOverlayResume = true;
  }

  /// NR-367 — the refusal a user on such an install comes back with after the
  /// overlay settings page: the switch is still off and Android may be holding
  /// it back. False for the first refusal, raised while that page opens.
  bool get overlayRestrictionToExplain =>
      _lastRefusal == FloatRefusal.overlayDenied &&
      !_awaitingOverlayResume &&
      _capabilities.overlayMayBeRestricted;

  /// Opens this app's info page, where restricted settings are allowed. Coming
  /// back continues [enter], as it does from the overlay page.
  Future<void> openAppInfoForOverlay() async {
    if (_disposed) return;
    _awaitingOverlayResume = true;
    await _notificationPermission.openSettings();
  }

  Future<T> _serializeLifecycle<T>(Future<T> Function() action) {
    final Future<void> prev = _lifecycleChain;
    final Completer<void> gate = Completer<void>();
    _lifecycleChain = gate.future;
    Future<T> run() async {
      try {
        await prev;
        return await action();
      } finally {
        gate.complete();
      }
    }

    return run();
  }

  Future<bool> _enqueueEnter({required bool fromOverlayResume}) {
    if (_disposed) return Future<bool>.value(false);
    if (entering) return Future<bool>.value(false);
    if (_active && !_exiting) return Future<bool>.value(true);
    final int gen = _enterGeneration;
    _inFlightEnterGen = gen;
    _lastRefusal = null;
    return _serializeLifecycle<bool>(() async {
      try {
        return await _enterInternal(
          fromOverlayResume: fromOverlayResume,
          generation: gen,
        );
      } finally {
        if (_inFlightEnterGen == gen) {
          _inFlightEnterGen = null;
        }
      }
    });
  }

  Future<bool> _enterInternal({
    required bool fromOverlayResume,
    required int generation,
  }) async {
    bool cancelled() => _disposed || generation != _enterGeneration;
    if (cancelled()) return false;
    if (_active) return true;
    if (!_controller.session.authValid.value) {
      return _refuse(_authRefusal());
    }
    if (_isContinuousRecording) {
      return _refuse(FloatRefusal.continuousRecording);
    }
    // Back from the settings the connection is often still down; what the user
    // went there for is answered first (design §3.7).
    if (!_controller.canPtt && !(fromOverlayResume && _linkDown)) {
      return _refuse(FloatRefusal.pttUnavailable);
    }

    final FloatCapabilities caps;
    try {
      caps = await _platform.capabilities();
    } on PlatformException {
      if (cancelled()) return false;
      if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
      return _refuse(FloatRefusal.serviceRefused);
    }
    if (cancelled()) return false;
    if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
    _capabilities = caps;
    if (!caps.overlaySupported) {
      return _refuse(FloatRefusal.unsupported);
    }

    final bool micOk = await _controller.session.micPermission.gateForPtt();
    if (cancelled()) return false;
    if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
    if (!micOk) {
      return _refuse(FloatRefusal.micDenied);
    }

    if (caps.sdkInt >= 33 && !caps.notificationsGranted) {
      final OsPermissionProbe status = await _notificationPermission.status();
      if (cancelled()) return false;
      if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
      if (status != OsPermissionProbe.granted) {
        final ({OsPermissionProbe? value, bool timedOut}) asked =
            await _awaitWithDeadline<OsPermissionProbe>(
              _notificationPermission.request(),
              kFloatPermissionReplyTimeout,
            );
        if (cancelled()) return false;
        if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
        if (asked.timedOut || asked.value != OsPermissionProbe.granted) {
          return _refuse(FloatRefusal.notificationsDenied);
        }
      }
    }

    if (!caps.overlayGranted) {
      if (!fromOverlayResume) {
        try {
          await _platform.openOverlaySettings();
        } on PlatformException {
          if (cancelled()) return false;
          if (!_controller.session.authValid.value) {
            return _abandonOnAuthInvalid();
          }
          return _refuse(FloatRefusal.overlayDenied);
        }
        if (cancelled()) return false;
        if (!_controller.session.authValid.value) return _abandonOnAuthInvalid();
        _awaitingOverlayResume = true;
      }
      return _refuse(FloatRefusal.overlayDenied);
    }
    _awaitingOverlayResume = false;

    if (!_controller.session.authValid.value) {
      return _abandonOnAuthInvalid();
    }
    if (_isContinuousRecording) {
      return _refuse(FloatRefusal.continuousRecording);
    }
    if (fromOverlayResume && _linkDown) {
      _waitForConnection();
      return false;
    }
    if (!_controller.canPtt) {
      return _refuse(FloatRefusal.pttUnavailable);
    }

    final AppStrings s = _strings();
    _starting = true;
    notifyListeners();
    FloatRefusal? startRefusal;
    bool startedOk = false;
    try {
      final Future<FloatStartResult> startFuture = _platform.start(
        FloatStartConfig(
          notificationTitle: s.floatNotificationTitle,
          notificationText: s.floatNotificationText,
          channelName: s.floatChannelName,
          openAppLabel: s.floatOpenAppLabel,
          closeLabel: s.floatCloseLabel,
          closedTitle: s.floatClosedTitle,
          closedText: s.floatClosedText,
          sendToBack: true,
        ),
      );
      final ({FloatStartResult? value, bool timedOut}) awaited =
          await _awaitWithDeadline<FloatStartResult>(
            startFuture,
            kFloatStartTimeout,
          );
      if (awaited.timedOut) {
        unawaited(
          startFuture.then((FloatStartResult late) {
            if (late.ok &&
                !_active &&
                !_starting &&
                _inFlightEnterGen == null) {
              unawaited(_stopBestEffort().catchError((Object _) {}));
            }
          }, onError: (Object _) {}),
        );
        await _stopBestEffort();
        if (cancelled()) return false;
        startRefusal = _controller.session.authValid.value
            ? FloatRefusal.serviceRefused
            : (_isScreenLeavingOnAuthLoss ? null : _authRefusal());
      } else {
        final FloatStartResult? started = awaited.value;
        if (started == null || cancelled()) {
          if (started != null && started.ok) await _stopBestEffort();
          return false;
        }
        if (!_controller.session.authValid.value) {
          if (started.ok) await _stopBestEffort();
          if (cancelled()) return false;
          startRefusal = _isScreenLeavingOnAuthLoss ? null : _authRefusal();
        } else if (!started.ok) {
          startRefusal = _mapStartFailure(started.reason);
        } else {
          startedOk = true;
        }
      }
    } on PlatformException {
      if (cancelled()) return false;
      startRefusal = _controller.session.authValid.value
          ? FloatRefusal.serviceRefused
          : (_isScreenLeavingOnAuthLoss ? null : _authRefusal());
    } finally {
      _starting = false;
      if (!startedOk && startRefusal == null && !_disposed && !_active) {
        notifyListeners();
      }
    }
    if (startRefusal != null) return _refuse(startRefusal);
    if (!startedOk || cancelled()) {
      if (startedOk) await _stopBestEffort();
      return false;
    }

    _active = true;
    _lastRefusal = null;
    _lastSentRender = null;
    _showBusyBlocked = false;
    _controller.setFloatBubbleActive(true);
    notifyListeners();
    await _syncRender();
    return true;
  }

  /// Stops the floating bubble and clears active floating state.
  Future<void> exit() {
    if (_disposed) return Future<void>.value();
    final bool wasEntering = entering;
    _enterGeneration++;
    clearPendingOverlayResume();
    _cancelInFlightEnterWait();
    if (!wasEntering) {
      _active = false;
      _lastSentRender = null;
    }
    _exitingDepth++;
    return _serializeLifecycle<void>(() async {
      try {
        await _exitInternal();
      } finally {
        _exitingDepth--;
      }
    });
  }

  Future<void> _exitInternal() async {
    _active = false;
    _lastSentRender = null;
    try {
      await _enqueuePress(() async {
        final bool wasRecording = _holding && !_released;
        _clearUtteranceState();
        if (wasRecording) {
          await _controller.pttCancel();
        }
      });
    } finally {
      try {
        await _stopBestEffort();
      } finally {
        _controller.setFloatBubbleActive(false, notify: !_disposed);
        if (!_disposed) {
          notifyListeners();
        }
      }
    }
  }

  /// Handles a hold-to-talk press down from the floating bubble, pinning the
  /// utterance's send policy to [SendPolicy.direct].
  Future<bool> pressDown() {
    if (_disposed) return Future<bool>.value(false);
    // Supersede any uncompleted earlier pressDown before opening a new
    // generation; do not check _holding so a pressDown queued right after
    // pressUp still records.
    if (_openPressGen != null) {
      _consumeAbortedStartGen();
    }
    final int holdGen = ++_holdGen;
    _openPressGen = holdGen;
    bool result = false;
    final Future<void> step = _enqueuePress(() async {
      result = await _doPressDown(holdGen);
    });
    return step.then((_) => result);
  }

  /// Handles a hold-to-talk release from the floating bubble.
  Future<void> pressUp() {
    final int? abortedGen = _abortOpenStartOnRelease();
    return _enqueuePress(() => _doPressUp(abortedHoldGen: abortedGen));
  }

  /// Handles an interrupted/cancelled hold gesture from the floating bubble.
  Future<void> pressCancel() {
    final int? abortedGen = _abortOpenStartOnRelease();
    return _enqueuePress(() => _doPressCancel(abortedHoldGen: abortedGen));
  }

  int? _abortOpenStartOnRelease() {
    final int? abortedGen = _consumeAbortedStartGen();
    if (abortedGen != null && !_disposed && _active) {
      final FloatRenderState next =
          _computeBlockedState(allowBusyWhenTracking: false) ??
          const FloatRenderState.idle();
      unawaited(_sendRenderIfChanged(next, force: true));
    }
    return abortedGen;
  }

  int? _consumeAbortedStartGen() {
    final int? gen = _openPressGen;
    _openPressGen = null;
    if (gen != null && (_awaitingPttDownStart || gen > _completedPttDownGen)) {
      _endedDuringStartGens.add(gen);
      return gen;
    }
    return null;
  }

  void _handleNativeClosed() {
    if (_disposed) return;
    if (_starting) {
      _enterGeneration++;
    }
    _active = false;
    _lastSentRender = null;
    unawaited(_enqueuePress(() async {
      final bool wasHolding = _holding && !_released;
      _clearUtteranceState();
      if (wasHolding) {
        await _controller.pttCancel();
      }
    }));
    _controller.setFloatBubbleActive(false);
    notifyListeners();
  }

  void _onAuthValidChanged() {
    if (_disposed || _controller.session.authValid.value) return;
    if (!_active && !_awaitingOverlayResume && _reconnectWait == null) return;
    final FloatRefusal reason = _authRefusal();
    clearPendingOverlayResume();
    if (_active) {
      unawaited(_closeForAuthInvalid(reason));
    } else {
      scheduleMicrotask(() {
        if (_disposed || _active || _isScreenLeavingOnAuthLoss) return;
        _refuse(reason);
      });
    }
  }

  Future<void> _closeForAuthInvalid(FloatRefusal reason) async {
    await exit();
    if (_disposed || _active || _isScreenLeavingOnAuthLoss) return;
    _refuse(reason);
  }

  void _scheduleResultReset() {
    _resultResetTimer?.cancel();
    _resultResetTimer = Timer(_resultDisplayDuration, () {
      if (_disposed) return;
      _clearUtteranceState();
      if (_active) {
        unawaited(_syncRender());
      } else {
        _lastSentRender = null;
      }
      notifyListeners();
    });
  }

  bool _refuse(FloatRefusal reason) {
    _lastRefusal = reason;
    _refusalTicket++;
    notifyListeners();
    return false;
  }

  FloatRefusal _mapStartFailure(FloatStartFailureReason? reason) =>
      switch (reason) {
        FloatStartFailureReason.overlayDenied => FloatRefusal.overlayDenied,
        FloatStartFailureReason.micDenied => FloatRefusal.micDenied,
        FloatStartFailureReason.unsupported => FloatRefusal.unsupported,
        FloatStartFailureReason.serviceRefused ||
        null => FloatRefusal.serviceRefused,
      };

  @override
  void dispose() {
    if (_disposed) return;
    final bool wasActiveOrPending = _active || _starting || _exiting;
    _disposed = true;
    _enterGeneration++;
    clearPendingOverlayResume();
    _openPressGen = null;
    _endedDuringStartGens.clear();
    _cancelInFlightEnterWait();
    _resultResetTimer?.cancel();
    for (final Listenable source in _listenSources) {
      source.removeListener(_onControllerChanged);
    }
    _controller.session.authValid.removeListener(_onAuthValidChanged);
    _active = false;
    if (wasActiveOrPending) {
      _controller.setFloatBubbleActive(false, notify: false);
      unawaited(_platform.stop().catchError((Object _) {}));
    }
    unawaited(_eventsSub?.cancel());
    _eventsSub = null;
    super.dispose();
  }
}
