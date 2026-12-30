import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart' show immutable, kIsWeb;
import 'package:flutter/services.dart';

/// Shared MethodChannel name between Dart (`FloatSurface`) and Android Kotlin.
/// Contract: `docs/strategy/2026-12-19-phone-floating-button-design.md` §3.3.
const String kFloatBubbleChannel = 'app.flowmic/float_bubble';

/// `PackageInstaller.PACKAGE_SOURCE_LOCAL_FILE` / `_DOWNLOADED_FILE`: the two
/// install sources whose special permissions Android holds back until the user
/// allows restricted settings. A store install is neither.
const Set<int> _kFileInstallSources = <int>{3, 4};

/// Android 15: the first version where that covers display over other apps.
const int _kOverlayRestrictedFromSdk = 35;

/// Snapshot returned by native `capabilities`.
@immutable
class FloatCapabilities {
  final int sdkInt;
  final bool overlaySupported;
  final bool overlayGranted;
  final bool notificationsGranted;
  final bool running;

  /// Android's `InstallSourceInfo.getPackageSource()`; 0 when unknown.
  final int packageSource;

  /// NR-367 — the overlay permission is off on an install where Android may be
  /// holding the switch back. "May": whether the user already allowed
  /// restricted settings cannot be read by the app.
  bool get overlayMayBeRestricted =>
      !overlayGranted &&
      sdkInt >= _kOverlayRestrictedFromSdk &&
      _kFileInstallSources.contains(packageSource);

  const FloatCapabilities({
    required this.sdkInt,
    required this.overlaySupported,
    required this.overlayGranted,
    required this.notificationsGranted,
    required this.running,
    this.packageSource = 0,
  });

  const FloatCapabilities.unsupported()
    : sdkInt = 0,
      overlaySupported = false,
      overlayGranted = false,
      notificationsGranted = false,
      running = false,
      packageSource = 0;

  @override
  bool operator ==(Object other) =>
      other is FloatCapabilities &&
      other.sdkInt == sdkInt &&
      other.overlaySupported == overlaySupported &&
      other.overlayGranted == overlayGranted &&
      other.notificationsGranted == notificationsGranted &&
      other.running == running &&
      other.packageSource == packageSource;

  @override
  int get hashCode => Object.hash(
    sdkInt,
    overlaySupported,
    overlayGranted,
    notificationsGranted,
    running,
    packageSource,
  );

  @override
  String toString() =>
      'FloatCapabilities(sdkInt: $sdkInt, overlaySupported: $overlaySupported, '
      'overlayGranted: $overlayGranted, notificationsGranted: '
      '$notificationsGranted, running: $running, '
      'packageSource: $packageSource)';
}

/// Parameters passed to native `start`. Native holds zero copy of its own;
/// every notification and pill label crosses from Dart here.
@immutable
class FloatStartConfig {
  final String notificationTitle;
  final String notificationText;
  final String channelName;
  final String openAppLabel;
  final String closeLabel;
  final String closedTitle;
  final String closedText;
  final bool sendToBack;

  const FloatStartConfig({
    required this.notificationTitle,
    required this.notificationText,
    required this.channelName,
    required this.openAppLabel,
    required this.closeLabel,
    required this.closedTitle,
    required this.closedText,
    this.sendToBack = true,
  });

  @override
  bool operator ==(Object other) =>
      other is FloatStartConfig &&
      other.notificationTitle == notificationTitle &&
      other.notificationText == notificationText &&
      other.channelName == channelName &&
      other.openAppLabel == openAppLabel &&
      other.closeLabel == closeLabel &&
      other.closedTitle == closedTitle &&
      other.closedText == closedText &&
      other.sendToBack == sendToBack;

  @override
  int get hashCode => Object.hash(
    notificationTitle,
    notificationText,
    channelName,
    openAppLabel,
    closeLabel,
    closedTitle,
    closedText,
    sendToBack,
  );
}

enum FloatStartFailureReason {
  overlayDenied,
  micDenied,
  serviceRefused,
  unsupported,
}

/// Typed result returned by `FloatBubblePlatform.start`.
@immutable
class FloatStartResult {
  final bool ok;
  final FloatStartFailureReason? reason;

  const FloatStartResult.ok() : ok = true, reason = null;

  const FloatStartResult.failure(FloatStartFailureReason this.reason)
    : ok = false;

  @override
  bool operator ==(Object other) =>
      other is FloatStartResult && other.ok == ok && other.reason == reason;

  @override
  int get hashCode => Object.hash(ok, reason);

  @override
  String toString() =>
      ok ? 'FloatStartResult.ok()' : 'FloatStartResult.failure($reason)';
}

enum FloatRenderPhase { idle, recording, working, result, blocked }

enum FloatRenderTone { neutral, ok, warn, error }

/// Typed payload passed to native `render`.
@immutable
class FloatRenderState {
  final FloatRenderPhase phase;
  final String text;
  final String status;
  final FloatRenderTone tone;

  const FloatRenderState({
    required this.phase,
    this.text = '',
    this.status = '',
    this.tone = FloatRenderTone.neutral,
  });

  const FloatRenderState.idle()
    : phase = FloatRenderPhase.idle,
      text = '',
      status = '',
      tone = FloatRenderTone.neutral;

  @override
  bool operator ==(Object other) =>
      other is FloatRenderState &&
      other.phase == phase &&
      other.text == text &&
      other.status == status &&
      other.tone == tone;

  @override
  int get hashCode => Object.hash(phase, text, status, tone);

  @override
  String toString() =>
      'FloatRenderState(phase: ${phase.name}, tone: ${tone.name}, '
      'status: "$status", text: "$text")';
}

enum FloatCloseReason { user, taskRemoved, overlayRevoked, serviceKilled }

/// Sealed hierarchy for all 6 native-to-Dart events on `app.flowmic/float_bubble`.
sealed class FloatBubbleEvent {
  const FloatBubbleEvent();
}

final class FloatPressDownEvent extends FloatBubbleEvent {
  const FloatPressDownEvent();
}

final class FloatPressUpEvent extends FloatBubbleEvent {
  const FloatPressUpEvent();
}

final class FloatPressCancelEvent extends FloatBubbleEvent {
  const FloatPressCancelEvent();
}

@immutable
final class FloatClosedEvent extends FloatBubbleEvent {
  final FloatCloseReason reason;

  const FloatClosedEvent(this.reason);

  @override
  bool operator ==(Object other) =>
      other is FloatClosedEvent && other.reason == reason;

  @override
  int get hashCode => reason.hashCode;
}

final class FloatScreenOffEvent extends FloatBubbleEvent {
  const FloatScreenOffEvent();
}

final class FloatScreenOnEvent extends FloatBubbleEvent {
  const FloatScreenOnEvent();
}

/// Platform seam for the floating talk bubble. Production uses
/// [MethodChannelFloatBubblePlatform]; tests pass an in-memory fake.
abstract class FloatBubblePlatform {
  Stream<FloatBubbleEvent> get events;

  Future<FloatCapabilities> capabilities();

  Future<void> openOverlaySettings();

  Future<FloatStartResult> start(FloatStartConfig config);

  Future<void> stop();

  Future<void> render(FloatRenderState state);

  Future<void> dispose() async {}
}

bool _defaultIsAndroid() => !kIsWeb && Platform.isAndroid;

/// Real `MethodChannel` implementation backed by `app.flowmic/float_bubble`.
class MethodChannelFloatBubblePlatform implements FloatBubblePlatform {
  MethodChannelFloatBubblePlatform({
    MethodChannel? channel,
    bool Function()? isAndroid,
  }) : _channel = channel ?? const MethodChannel(kFloatBubbleChannel),
       _isAndroid = isAndroid ?? _defaultIsAndroid {
    _events = StreamController<FloatBubbleEvent>.broadcast(
      onListen: _ensureHandlerRegistered,
    );
  }

  final MethodChannel _channel;
  final bool Function() _isAndroid;
  late final StreamController<FloatBubbleEvent> _events;
  bool _handlerRegistered = false;
  bool _disposed = false;

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  void _ensureHandlerRegistered() {
    if (_disposed || _handlerRegistered || !_isAndroid()) return;
    _handlerRegistered = true;
    _channel.setMethodCallHandler(_onMethodCall);
  }

  @override
  Future<FloatCapabilities> capabilities() async {
    if (!_isAndroid()) return const FloatCapabilities.unsupported();
    final Map<String, dynamic>? raw =
        await _channel.invokeMapMethod<String, dynamic>('capabilities');
    if (raw == null) return const FloatCapabilities.unsupported();
    return _capabilitiesFromMap(raw);
  }

  @override
  Future<void> openOverlaySettings() async {
    if (!_isAndroid()) return;
    await _channel.invokeMethod<void>('openOverlaySettings');
  }

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    if (!_isAndroid()) {
      return const FloatStartResult.failure(FloatStartFailureReason.unsupported);
    }
    final Map<String, dynamic>? raw = await _channel
        .invokeMapMethod<String, dynamic>('start', _configToMap(config));
    return _startResultFromMap(raw);
  }

  @override
  Future<void> stop() async {
    if (!_isAndroid()) return;
    await _channel.invokeMethod<void>('stop');
  }

  @override
  Future<void> render(FloatRenderState state) async {
    if (!_isAndroid()) return;
    await _channel.invokeMethod<void>('render', _renderToMap(state));
  }

  @override
  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    if (_handlerRegistered) {
      _channel.setMethodCallHandler(null);
      _handlerRegistered = false;
    }
    await _events.close();
  }

  Future<dynamic> _onMethodCall(MethodCall call) async {
    final FloatBubbleEvent? event = _eventFromMethodCall(call);
    if (event == null) {
      throw MissingPluginException('Unknown float_bubble event: ${call.method}');
    }
    if (!_events.isClosed) {
      _events.add(event);
    }
    return null;
  }
}

FloatCapabilities _capabilitiesFromMap(Map<String, dynamic> raw) =>
    FloatCapabilities(
      sdkInt: (raw['sdkInt'] as num?)?.toInt() ?? 0,
      overlaySupported: raw['overlaySupported'] == true,
      overlayGranted: raw['overlayGranted'] == true,
      notificationsGranted: raw['notificationsGranted'] == true,
      running: raw['running'] == true,
      packageSource: (raw['packageSource'] as num?)?.toInt() ?? 0,
    );

Map<String, dynamic> _configToMap(FloatStartConfig config) => <String, dynamic>{
  'notificationTitle': config.notificationTitle,
  'notificationText': config.notificationText,
  'channelName': config.channelName,
  'openAppLabel': config.openAppLabel,
  'closeLabel': config.closeLabel,
  'closedTitle': config.closedTitle,
  'closedText': config.closedText,
  'sendToBack': config.sendToBack,
};

FloatStartResult _startResultFromMap(Map<String, dynamic>? raw) {
  if (raw == null) {
    return const FloatStartResult.failure(FloatStartFailureReason.serviceRefused);
  }
  if (raw['ok'] == true) {
    return const FloatStartResult.ok();
  }
  final Object? reasonRaw = raw['reason'];
  final FloatStartFailureReason reason = switch (reasonRaw) {
    'overlay_denied' => FloatStartFailureReason.overlayDenied,
    'mic_denied' => FloatStartFailureReason.micDenied,
    'service_refused' => FloatStartFailureReason.serviceRefused,
    'unsupported' => FloatStartFailureReason.unsupported,
    _ => FloatStartFailureReason.serviceRefused,
  };
  return FloatStartResult.failure(reason);
}

Map<String, dynamic> _renderToMap(FloatRenderState state) => <String, dynamic>{
  'phase': _phaseWire(state.phase),
  'text': state.text,
  'status': state.status,
  'tone': _toneWire(state.tone),
};

String _phaseWire(FloatRenderPhase phase) => switch (phase) {
  FloatRenderPhase.idle => 'idle',
  FloatRenderPhase.recording => 'recording',
  FloatRenderPhase.working => 'working',
  FloatRenderPhase.result => 'result',
  FloatRenderPhase.blocked => 'blocked',
};

String _toneWire(FloatRenderTone tone) => switch (tone) {
  FloatRenderTone.neutral => 'neutral',
  FloatRenderTone.ok => 'ok',
  FloatRenderTone.warn => 'warn',
  FloatRenderTone.error => 'error',
};

FloatBubbleEvent? _eventFromMethodCall(MethodCall call) => switch (call.method) {
  'pressDown' => const FloatPressDownEvent(),
  'pressUp' => const FloatPressUpEvent(),
  'pressCancel' => const FloatPressCancelEvent(),
  'screenOff' => const FloatScreenOffEvent(),
  'screenOn' => const FloatScreenOnEvent(),
  'closed' => FloatClosedEvent(_parseCloseReason(call.arguments)),
  _ => null,
};

FloatCloseReason _parseCloseReason(dynamic args) {
  final Object? reason = args is Map ? args['reason'] : null;
  return switch (reason) {
    'user' => FloatCloseReason.user,
    'task_removed' => FloatCloseReason.taskRemoved,
    'overlay_revoked' => FloatCloseReason.overlayRevoked,
    'service_killed' => FloatCloseReason.serviceKilled,
    _ => FloatCloseReason.serviceKilled,
  };
}
