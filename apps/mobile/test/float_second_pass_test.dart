import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_lifecycle_coordinator.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show HealthReading;
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show PairEntry;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/app_lifecycle_edges.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

class _TestPlatform extends FloatBubblePlatform {
  FloatCapabilities caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  Completer<FloatCapabilities>? capabilitiesCompleter;
  Completer<FloatStartResult>? startCompleter;
  Completer<void>? stopCompleter;
  Completer<void>? renderCompleter;
  Object? capabilitiesError;
  Object? openOverlaySettingsError;
  Object? startError;
  Object? stopError;
  Object? renderError;
  Future<FloatStartResult> Function(FloatStartConfig)? onStart;

  int startCalls = 0;
  int stopCalls = 0;
  int openOverlaySettingsCalls = 0;
  final List<FloatRenderState> renders = <FloatRenderState>[];
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  void emit(FloatBubbleEvent event) => _events.add(event);

  @override
  Future<FloatCapabilities> capabilities() async {
    final Object? err = capabilitiesError;
    if (err != null) throw err;
    final Completer<FloatCapabilities>? c = capabilitiesCompleter;
    if (c != null) return c.future;
    return caps;
  }

  @override
  Future<void> openOverlaySettings() async {
    openOverlaySettingsCalls++;
    final Object? err = openOverlaySettingsError;
    if (err != null) throw err;
  }

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    startCalls++;
    final Object? err = startError;
    if (err != null) throw err;
    final Future<FloatStartResult> Function(FloatStartConfig)? cb = onStart;
    if (cb != null) return cb(config);
    final Completer<FloatStartResult>? c = startCompleter;
    if (c != null) return c.future;
    return const FloatStartResult.ok();
  }

  @override
  Future<void> stop() async {
    stopCalls++;
    final Object? err = stopError;
    if (err != null) throw err;
    final Completer<void>? c = stopCompleter;
    if (c != null) return c.future;
  }

  @override
  Future<void> render(FloatRenderState state) async {
    final Object? err = renderError;
    if (err != null) throw err;
    final Completer<void>? c = renderCompleter;
    if (c != null) await c.future;
    renders.add(state);
  }

  @override
  Future<void> dispose() async {
    await _events.close();
  }
}

class _ConfigurableNotifPort implements OsPermissionPort {
  Object? statusError;
  Object? requestError;
  Completer<OsPermissionProbe>? requestCompleter;
  OsPermissionProbe statusAnswer = OsPermissionProbe.granted;
  OsPermissionProbe requestAnswer = OsPermissionProbe.granted;

  @override
  Future<OsPermissionProbe> status() async {
    final Object? err = statusError;
    if (err != null) throw err;
    return statusAnswer;
  }

  @override
  Future<OsPermissionProbe> request() async {
    final Object? err = requestError;
    if (err != null) throw err;
    final Completer<OsPermissionProbe>? c = requestCompleter;
    if (c != null) return c.future;
    return requestAnswer;
  }

  @override
  Future<void> openSettings() async {}
}

class _ThrowingMicPort implements MicPermissionPort {
  Object? error;
  MicPermissionProbe probe = MicPermissionProbe.granted;

  @override
  Future<MicPermissionProbe> status() async {
    final Object? err = error;
    if (err != null) throw err;
    return probe;
  }

  @override
  Future<MicPermissionProbe> request() async {
    final Object? err = error;
    if (err != null) throw err;
    return probe;
  }

  @override
  Future<bool> openSettings() async => false;
}

class _CompletingMicPort implements MicPermissionPort {
  Completer<void>? gate;

  @override
  Future<MicPermissionProbe> status() async {
    final Completer<void>? g = gate;
    if (g != null) await g.future;
    return MicPermissionProbe.granted;
  }

  @override
  Future<MicPermissionProbe> request() async => MicPermissionProbe.granted;

  @override
  Future<bool> openSettings() async => false;
}

class _ThrowingFenceAudioCapture extends AudioCapture {
  _ThrowingFenceAudioCapture({required super.recorder});

  bool throwOnFence = false;

  @override
  void fenceAndStop({String reason = 'cancelled'}) {
    if (throwOnFence) throw StateError('fenceAndStop boom');
    super.fenceAndStop(reason: reason);
  }
}

class _UnitHarness {
  _UnitHarness({
    Duration sessionLostAfter = const Duration(milliseconds: 30),
    MicPermissionPort? micPort,
    _ThrowingFenceAudioCapture? audio,
  }) : platform = _TestPlatform(),
       notifPort = _ConfigurableNotifPort(),
       recorder = FakeAudioRecorder() {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: audio ?? AudioCapture(recorder: recorder),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      micPermission: MicPermissionFlow(
        port: micPort ?? FakeMicPermissionPort(MicPermissionProbe.granted),
        asked: InMemoryMicAskedStore(),
      ),
    );
    session.healthReader = (Uri _, Duration _) async => HealthReading.offline;
    store = newTestStore(owner: SessionOwnerProbe(session));
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      sessionLostAfter: sessionLostAfter,
    );
    surface = FloatSurface(
      controller: controller,
      platform: platform,
      notificationPermission: notifPort,
    );
    coordinator = FloatLifecycleCoordinator(
      pauseCapture: () => onAppBackground(session),
      resumeCapture: () async {},
      onForegroundResumed: surface.onAppResumed,
    )..bindFloatSurface(surface);
  }

  final _TestPlatform platform;
  final _ConfigurableNotifPort notifPort;
  final FakeAudioRecorder recorder;
  late final FakeSocketTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final ChatController controller;
  late final FloatSurface surface;
  late final FloatLifecycleCoordinator coordinator;
  final AppStrings strings = AppStrings.of(AppLocale.en);

  Future<void> pairAndConnect({bool cloud = false}) async {
    transport.connectSucceeds = true;
    transport.ackQueue.add(<String, Object?>{
      'token': 'tok-p4-0000000000000000000000000',
      'pc_name': cloud ? '' : 'Study PC',
      'pc_instance_id': 'inst-p4-1',
      'pc_id': 'pc-p4-1',
      'pc_machine_uid': cloud ? null : 'mach-p4-1',
      'channel': cloud ? 'saas' : 'standalone',
    });
    await session.pair(
      cloud
          ? PairEntry.cloud(endpoint: 'https://relay.invalid')
          : PairEntry.parse('1234'),
      endpoint: cloud ? 'https://relay.invalid' : 'ws://192.0.2.5:41879',
      jwt: cloud ? 'jwt-cloud-1' : null,
    );
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    transport.connectSucceeds = false;
  }

  Future<void> losePastGiveUp() async {
    transport.pushStatus(SocketStatus.disconnected);
    await pumpEventQueue();
    await Future<void>.delayed(const Duration(milliseconds: 60));
    for (int i = 0; i < kLinkRetryBudget; i++) {
      transport.pushStatus(SocketStatus.connecting);
      await pumpEventQueue();
      transport.pushStatus(SocketStatus.disconnected);
      await pumpEventQueue();
    }
  }

  Future<void> dispose() async {
    coordinator.dispose();
    surface.dispose();
    await platform.dispose();
    await controller.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('P3: channel-aware AUTH_TOKEN_INVALID refusal on enter()', () {
    test('enter() refusal for AUTH_TOKEN_INVALID uses cloudError on cloud channel and pairError on LAN channel', () async {
      // Cloud channel.
      final _UnitHarness cloudH = _UnitHarness();
      await cloudH.pairAndConnect(cloud: true);
      cloudH.session.reconnect.lagWindow.close();
      cloudH.transport.connectSucceeds = true;
      cloudH.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
      await cloudH.session.resumePairing(
        const MobileSession(
          token: 'tok-p4-0000000000000000000000000',
          endpoint: 'https://relay.invalid',
          channel: 'saas',
        ),
      );
      expect(await cloudH.surface.enter(), isFalse);
      expect(cloudH.surface.lastRefusal, isNotNull);
      expect(
        cloudH.surface.refusalMessage(cloudH.surface.lastRefusal!, cloudH.strings),
        cloudH.strings.cloudError('AUTH_TOKEN_INVALID'),
      );
      expect(
        cloudH.surface.refusalMessage(cloudH.surface.lastRefusal!, cloudH.strings),
        isNot(cloudH.strings.pairError('AUTH_TOKEN_INVALID')),
      );
      await cloudH.dispose();

      // LAN pairing channel.
      final _UnitHarness lanH = _UnitHarness();
      await lanH.pairAndConnect(cloud: false);
      lanH.session.reconnect.lagWindow.close();
      lanH.transport.connectSucceeds = true;
      lanH.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
      await lanH.session.resumePairing(
        const MobileSession(
          token: 'tok-p4-0000000000000000000000000',
          endpoint: 'ws://192.0.2.5:41879',
          channel: 'standalone',
        ),
      );
      expect(await lanH.surface.enter(), isFalse);
      expect(lanH.surface.lastRefusal, isNotNull);
      expect(
        lanH.surface.refusalMessage(lanH.surface.lastRefusal!, lanH.strings),
        lanH.strings.pairError('AUTH_TOKEN_INVALID'),
      );
      await lanH.dispose();
    });
  });

  group('P4: FloatSurface.exit() and enter() throw points and serialised interleavings', () {
    test('throw point: _platform.stop() throwing PlatformException in exit() clears bubble flag and allows give-up stop', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);
      expect(h.controller.isLinkWatched, isTrue);

      h.platform.stopError = PlatformException(code: 'STOP_ERR', message: 'boom');
      await h.surface.exit();

      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('throw point: _platform.stop() throwing StateError in exit() still clears bubble flag and allows give-up stop', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);

      h.platform.stopError = StateError('unexpected stop error');
      await expectLater(h.surface.exit(), throwsStateError);

      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('throw point: _platform.stop() throwing PlatformException in enter() authValid guard clears _starting and flag', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      h.platform.stopError = PlatformException(code: 'STOP_ERR', message: 'boom');
      h.platform.onStart = (_) async {
        h.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
        return const FloatStartResult.ok();
      };

      expect(await h.surface.enter(), isFalse);
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      expect(h.session.reconnect.isRunning, isFalse);

      // Coordinator must also not stay stuck thinking bubbleStarting is true.
      await h.coordinator.onAppBackground();
      expect(h.coordinator.isSessionPaused, isTrue);
      await h.dispose();
    });

    test('throw point: _platform.stop() throwing StateError in enter() authValid guard clears _starting and flag', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      h.platform.stopError = StateError('stop exploded');
      h.platform.onStart = (_) async {
        h.session.authValid.value = false;
        return const FloatStartResult.ok();
      };

      await expectLater(h.surface.enter(), throwsStateError);
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('throw point: _platform.start() throwing StateError clears _starting, flag, and stops give-up ladder', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      h.platform.startError = StateError('start exploded');

      await expectLater(h.surface.enter(), throwsStateError);
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.coordinator.onAppBackground();
      expect(h.coordinator.isSessionPaused, isTrue);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('throw point: _platform.capabilities(), mic, notification, openOverlaySettings throws leave flag false and stop give-up', () async {
      // capabilities() throw.
      final _UnitHarness capH = _UnitHarness();
      await capH.pairAndConnect();
      capH.platform.capabilitiesError = StateError('caps boom');
      await expectLater(capH.surface.enter(), throwsStateError);
      expect(capH.surface.active, isFalse);
      expect(capH.surface.starting, isFalse);
      expect(capH.controller.isLinkWatched, isFalse);
      await capH.losePastGiveUp();
      expect(capH.session.reconnect.isRunning, isFalse);
      await capH.dispose();

      // micPermission throw.
      final _ThrowingMicPort micPort = _ThrowingMicPort()
        ..error = StateError('mic boom');
      final _UnitHarness micH = _UnitHarness(micPort: micPort);
      await micH.pairAndConnect();
      await expectLater(micH.surface.enter(), throwsStateError);
      expect(micH.surface.active, isFalse);
      expect(micH.surface.starting, isFalse);
      expect(micH.controller.isLinkWatched, isFalse);
      await micH.losePastGiveUp();
      expect(micH.session.reconnect.isRunning, isFalse);
      await micH.dispose();

      // notificationPermission throw.
      final _UnitHarness notifH = _UnitHarness();
      await notifH.pairAndConnect();
      notifH.platform.caps = const FloatCapabilities(
        sdkInt: 33,
        overlaySupported: true,
        overlayGranted: true,
        notificationsGranted: false,
        running: false,
      );
      notifH.notifPort.statusError = StateError('notif boom');
      await expectLater(notifH.surface.enter(), throwsStateError);
      expect(notifH.surface.active, isFalse);
      expect(notifH.surface.starting, isFalse);
      expect(notifH.controller.isLinkWatched, isFalse);
      await notifH.losePastGiveUp();
      expect(notifH.session.reconnect.isRunning, isFalse);
      await notifH.dispose();

      // openOverlaySettings throw.
      final _UnitHarness ovH = _UnitHarness();
      await ovH.pairAndConnect();
      ovH.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: false,
        notificationsGranted: true,
        running: false,
      );
      ovH.platform.openOverlaySettingsError = StateError('settings boom');
      await expectLater(ovH.surface.enter(), throwsStateError);
      expect(ovH.surface.active, isFalse);
      expect(ovH.surface.starting, isFalse);
      expect(ovH.surface.awaitingOverlayResume, isFalse);
      expect(ovH.controller.isLinkWatched, isFalse);
      await ovH.losePastGiveUp();
      expect(ovH.session.reconnect.isRunning, isFalse);
      await ovH.dispose();
    });

    test('throw point: _platform.render() throwing PlatformException after start() keeps active and flag true', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      h.platform.renderError = PlatformException(code: 'RENDER_ERR');

      expect(await h.surface.enter(), isTrue);
      expect(h.surface.active, isTrue);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isTrue);
      await h.dispose();
    });

    test('interleaving: enter() called while exit() is awaiting _platform.stop() serialises and ends active with flag true', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);

      h.platform.stopCompleter = Completer<void>();
      final Future<void> exitF = h.surface.exit();
      await pumpEventQueue();

      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(
        h.platform.startCalls,
        1,
        reason: 'P4: re-enter must wait for in-flight exit() before calling start()',
      );

      h.platform.stopCompleter!.complete();
      await exitF;
      expect(await enterF, isTrue);

      expect(h.surface.active, isTrue);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isTrue);
      expect(h.platform.startCalls, 2);

      // Give-up keeps reconnect running because the bubble is genuinely shown.
      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isTrue);
      await h.dispose();
    });

    test('interleaving: enter() called while exit() is awaiting _enqueuePress serialises and ends active with flag true', () async {
      final _CompletingMicPort pausingPort = _CompletingMicPort();
      final _UnitHarness h = _UnitHarness(micPort: pausingPort);
      await h.pairAndConnect();

      expect(await h.surface.enter(), isTrue);
      final Completer<void> micGate = Completer<void>();
      pausingPort.gate = micGate;
      final Future<bool> downF = h.surface.pressDown();
      await pumpEventQueue();

      final Future<void> exitF = h.surface.exit();
      await pumpEventQueue();
      pausingPort.gate = null;
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();

      micGate.complete();
      expect(await downF, isFalse);
      await exitF;
      expect(await enterF, isTrue);

      expect(h.surface.active, isTrue);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isTrue);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isTrue);
      await h.dispose();
    });

    test('throw point: failing press inside _enqueuePress during exit() still calls stop(), clears flag, and stops give-up ladder', () async {
      final _CompletingMicPort failingPort = _CompletingMicPort();
      final _UnitHarness h = _UnitHarness(micPort: failingPort);
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);

      final Completer<void> micGate = Completer<void>();
      failingPort.gate = micGate;
      final Future<bool> downF = h.surface.pressDown();
      await pumpEventQueue();
      final Future<void> exitF = h.surface.exit();
      micGate.completeError(StateError('mic status failed'));
      await expectLater(downF, throwsStateError);
      await exitF;

      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('throw point: throwing pttCancel inside exit() _enqueuePress still calls stop(), clears flag, and stops give-up ladder', () async {
      final _ThrowingFenceAudioCapture audio = _ThrowingFenceAudioCapture(
        recorder: FakeAudioRecorder(),
      );
      final _UnitHarness h = _UnitHarness(audio: audio);
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);

      h.transport.connectSucceeds = true;
      expect(await h.surface.pressDown(), isTrue);
      audio.throwOnFence = true;

      await expectLater(h.surface.exit(), throwsStateError);
      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      h.transport.connectSucceeds = false;
      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('interleaving: exit() called while enter() is awaiting capabilities() cancels enter, ends inactive, and stops give-up ladder', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.capabilitiesCompleter = Completer<FloatCapabilities>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();

      final Future<void> exitF = h.surface.exit();
      h.platform.capabilitiesCompleter!.complete(h.platform.caps);
      expect(await enterF, isFalse);
      await exitF;

      expect(h.platform.startCalls, 0);
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('interleaving: exit() called while enter() is awaiting _platform.start() stops bubble, clears flag, and stops give-up ladder', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.startCompleter = Completer<FloatStartResult>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(h.surface.starting, isTrue);

      final Future<void> exitF = h.surface.exit();
      h.platform.startCompleter!.complete(const FloatStartResult.ok());
      await enterF;
      await exitF;

      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('interleaving: exit() during enter() start() followed by second enter() ends active with flag true', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.startCompleter = Completer<FloatStartResult>();
      final Future<bool> enter1 = h.surface.enter();
      await pumpEventQueue();

      final Future<void> exit1 = h.surface.exit();
      final Future<bool> enter2 = h.surface.enter();
      h.platform.startCompleter!.complete(const FloatStartResult.ok());

      expect(await enter1, isFalse);
      await exit1;
      expect(await enter2, isTrue);

      expect(h.surface.active, isTrue);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isTrue);
      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isTrue);
      await h.dispose();
    });
  });

  group('Q1: AUTH_TOKEN_INVALID does not stop reconnect eagerly nor dial with invalid auth', () {
    test('ack-level AUTH_TOKEN_INVALID keeps reconnect.isRunning untouched until disconnect and never dials after timer when authValid is false', () {
      fakeAsync((FakeAsync async) {
        final _UnitHarness h = _UnitHarness();
        h.transport.connectSucceeds = true;
        h.transport.ackQueue.add(<String, Object?>{
          'token': 'tok-q1-00000000000000000000000000',
          'pc_name': 'Study PC',
          'pc_instance_id': 'inst-q1-1',
          'pc_id': 'pc-q1-1',
          'pc_machine_uid': 'mach-q1-1',
          'channel': 'standalone',
        });
        unawaited(h.session.pair(PairEntry.parse('1234'), endpoint: 'ws://192.0.2.5:41879'));
        async.flushMicrotasks();
        h.transport.pushStatus(SocketStatus.connected);
        async.flushMicrotasks();

        // Arm a 1s backoff timer on drop, then get AUTH_TOKEN_INVALID (sessionLost=false).
        h.transport.connectSucceeds = false;
        h.transport.pushStatus(SocketStatus.disconnected);
        async.flushMicrotasks();
        final int callsBefore = h.transport.connectCalls;

        h.session.reconnect.lagWindow.close();
        h.transport.connectSucceeds = true;
        h.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        unawaited(
          h.session.resumePairing(
            const MobileSession(
              token: 'tok-q1-00000000000000000000000000',
              endpoint: 'ws://192.0.2.5:41879',
              channel: 'standalone',
            ),
          ),
        );
        async.flushMicrotasks();

        expect(h.session.authValid.value, isFalse);
        expect(
          h.session.reconnect.isRunning,
          isTrue,
          reason: 'Q1: onRejected must not eagerly call reconnect.stop() before disconnect',
        );

        // Elapsing past the armed 1s backoff must NOT dial with invalid auth.
        async.elapse(const Duration(seconds: 2));
        expect(
          h.transport.connectCalls,
          callsBefore + 1,
          reason: 'Q1: coordinator must refuse to dial once authValid is false',
        );

        unawaited(h.dispose());
        async.flushMicrotasks();
      });
    });
  });

  group('Q2: enter() deadlines and non-blocking exit() cancellation', () {
    test('start() timeout at 6s calls stop(), clears _starting, refuses with serviceRefused, and stops late ok() start', () {
      fakeAsync((FakeAsync async) {
        final _UnitHarness h = _UnitHarness();
        h.transport.pushStatus(SocketStatus.connected);
        async.flushMicrotasks();
        h.platform.startCompleter = Completer<FloatStartResult>();

        bool? enterResult;
        unawaited(h.surface.enter().then((bool v) => enterResult = v));
        async.flushMicrotasks();
        expect(h.surface.starting, isTrue);

        async.elapse(const Duration(seconds: 5));
        expect(enterResult, isNull);
        expect(h.surface.starting, isTrue);
        expect(h.platform.stopCalls, 0);

        async.elapse(const Duration(seconds: 1));
        expect(enterResult, isFalse);
        expect(h.platform.stopCalls, 1);
        expect(h.surface.starting, isFalse);
        expect(h.surface.active, isFalse);
        expect(h.surface.lastRefusal, FloatRefusal.serviceRefused);
        expect(h.controller.isLinkWatched, isFalse);

        // Background pause still works because _starting is cleared.
        unawaited(h.coordinator.onAppBackground());
        async.flushMicrotasks();
        expect(h.coordinator.isSessionPaused, isTrue);

        // Late ok() from the timed-out start() must also stop native bubble.
        h.platform.startCompleter!.complete(const FloatStartResult.ok());
        async.flushMicrotasks();
        expect(h.platform.stopCalls, 2);
        expect(h.surface.active, isFalse);

        unawaited(h.dispose());
        async.flushMicrotasks();
      });
    });

    test('exit() while start() is hanging completes both enter() and exit() immediately without waiting for start reply', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      // startCompleter is intentionally NEVER completed.
      h.platform.startCompleter = Completer<FloatStartResult>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(h.surface.starting, isTrue);

      final Future<void> exitF = h.surface.exit();
      expect(await enterF, isFalse);
      await exitF;

      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.starting, isFalse);
      expect(h.surface.active, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });

    test('exit() while notificationPermission.request() is hanging completes both futures immediately', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      h.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: true,
        notificationsGranted: false,
        running: false,
      );
      h.notifPort.statusAnswer = OsPermissionProbe.denied;
      h.notifPort.requestCompleter = Completer<OsPermissionProbe>();

      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();

      final Future<void> exitF = h.surface.exit();
      expect(await enterF, isFalse);
      await exitF;

      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      await h.dispose();
    });

    test('notificationPermission.request() timeout ends as notificationsDenied and unwedges enter()', () {
      fakeAsync((FakeAsync async) {
        final _UnitHarness h = _UnitHarness();
        h.transport.pushStatus(SocketStatus.connected);
        async.flushMicrotasks();
        h.platform.caps = const FloatCapabilities(
          sdkInt: 34,
          overlaySupported: true,
          overlayGranted: true,
          notificationsGranted: false,
          running: false,
        );
        h.notifPort.statusAnswer = OsPermissionProbe.denied;
        h.notifPort.requestCompleter = Completer<OsPermissionProbe>();

        bool? enterResult;
        unawaited(h.surface.enter().then((bool v) => enterResult = v));
        async.flushMicrotasks();
        expect(enterResult, isNull);

        async.elapse(const Duration(seconds: 30));
        expect(enterResult, isFalse);
        expect(h.surface.lastRefusal, FloatRefusal.notificationsDenied);
        expect(h.surface.active, isFalse);

        // Next enter() works once permission resolves.
        h.notifPort.requestCompleter = null;
        h.notifPort.requestAnswer = OsPermissionProbe.granted;
        bool? secondResult;
        unawaited(h.surface.enter().then((bool v) => secondResult = v));
        async.flushMicrotasks();
        expect(secondResult, isTrue);

        unawaited(h.dispose());
        async.flushMicrotasks();
      });
    });
  });

  group('Q3: FloatClosedEvent mid-start stops succeeded native start', () {
    test('FloatClosedEvent during in-flight start() followed by ok() calls stop() and leaves Dart/controller off', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.startCompleter = Completer<FloatStartResult>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(h.surface.starting, isTrue);

      h.platform.emit(const FloatClosedEvent(FloatCloseReason.user));
      await pumpEventQueue();
      h.platform.startCompleter!.complete(const FloatStartResult.ok());

      expect(await enterF, isFalse);
      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.surface.starting, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      await h.losePastGiveUp();
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });
  });

  group('Q4: dispose() during enter() or exit() hides native button without touching disposed notifier', () {
    test('dispose() while exit() awaits _enqueuePress with latched releaseCooldown stops native and avoids repoll() on disposed tick', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);

      // Latch releaseCooldown for this scope.key so repoll() would touch tick.value!
      h.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
        'retry_after_ms': 60000,
        'revoked': false,
      });
      await pumpEventQueue();

      // Hold _enqueuePress inside _platform.render() after pttDown() finishes.
      final Completer<void> renderGate = Completer<void>();
      h.platform.renderCompleter = renderGate;
      final Future<bool> downF = h.surface.pressDown();
      await pumpEventQueue();

      final Future<void> exitF = h.surface.exit();
      // Dispose surface, controller, and session BEFORE _exitInternal reaches finally!
      h.coordinator.dispose();
      h.surface.dispose();
      await h.controller.dispose();
      await h.session.dispose();

      h.platform.renderCompleter = null;
      renderGate.complete();
      await downF;
      await exitF;

      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      await h.platform.dispose();
      h.store.dispose();
      await h.transport.close();
    });

    test('dispose() while active during _syncRender calls stop() and clears flag', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.renderCompleter = Completer<void>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(h.surface.active, isTrue);
      expect(h.controller.isLinkWatched, isTrue);

      h.coordinator.dispose();
      h.surface.dispose();
      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.controller.isLinkWatched, isFalse);

      h.platform.renderCompleter!.complete();
      await enterF;
      await h.platform.dispose();
      await h.controller.dispose();
      h.store.dispose();
      await h.session.dispose();
      await h.transport.close();
    });

    test('dispose() after controller.dispose() with latched releaseCooldown clears flag without notifying or calling repoll()', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();
      expect(await h.surface.enter(), isTrue);
      h.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
        'retry_after_ms': 60000,
        'revoked': false,
      });
      await pumpEventQueue();

      h.coordinator.dispose();
      await h.controller.dispose();
      await h.session.dispose();
      // Must not throw "used after being disposed" on controller or releaseCooldown.tick.
      h.surface.dispose();

      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.active, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      await h.platform.dispose();
      h.store.dispose();
      await h.transport.close();
    });

    test('dispose() while enter() awaits start() completes enter(), hides native, and clears flag', () async {
      final _UnitHarness h = _UnitHarness();
      await h.pairAndConnect();

      h.platform.startCompleter = Completer<FloatStartResult>();
      final Future<bool> enterF = h.surface.enter();
      await pumpEventQueue();
      expect(h.surface.starting, isTrue);

      h.coordinator.dispose();
      h.surface.dispose();

      expect(await enterF, isFalse);
      expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(h.surface.starting, isFalse);
      expect(h.surface.active, isFalse);
      expect(h.controller.isLinkWatched, isFalse);
      await h.dispose();
    });
  });
}
