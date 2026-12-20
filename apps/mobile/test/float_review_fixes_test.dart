import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/pc_presence.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show FlowMode, PairEntry;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/status_badge.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

class _TestFloatPlatform extends FloatBubblePlatform {
  FloatCapabilities caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  Object? capabilitiesError;
  Object? openOverlaySettingsError;
  Object? startError;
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
    return const FloatStartResult.ok();
  }

  @override
  Future<void> stop() async {
    stopCalls++;
  }

  @override
  Future<void> render(FloatRenderState state) async {
    renders.add(state);
  }

  @override
  Future<void> dispose() async {
    await _events.close();
  }
}

class _GrantedNotifPort implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;

  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;

  @override
  Future<void> openSettings() async {}
}

class _SlowStartAudioRecorder extends FakeAudioRecorder {
  Completer<void>? startGate;
  int startCalls = 0;

  @override
  Future<void> start({required int sampleRate, required int numChannels}) async {
    startCalls++;
    final Completer<void>? gate = startGate;
    if (gate != null) {
      await gate.future;
    }
    await super.start(sampleRate: sampleRate, numChannels: numChannels);
  }
}

class _Harness {
  _Harness({
    Duration sessionLostAfter = const Duration(milliseconds: 40),
    Duration resultDisplayDuration = const Duration(seconds: 3),
    FlowmicStateMachine? stateMachine,
    _SlowStartAudioRecorder? recorderOverride,
  }) : platform = _TestFloatPlatform(),
       recorder = recorderOverride ?? _SlowStartAudioRecorder() {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder),
      stateMachine:
          stateMachine ?? FlowmicStateMachine(justDoneDuration: Duration.zero),
      micPermission: MicPermissionFlow(
        port: FakeMicPermissionPort(MicPermissionProbe.granted),
        asked: InMemoryMicAskedStore(),
      ),
    );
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
      notificationPermission: _GrantedNotifPort(),
      resultDisplayDuration: resultDisplayDuration,
    );
  }

  final _TestFloatPlatform platform;
  late final FakeSocketTransport transport;
  final _SlowStartAudioRecorder recorder;
  late final PttSession session;
  late final TimelineStore store;
  late final ChatController controller;
  late final FloatSurface surface;
  final AppStrings strings = AppStrings.of(AppLocale.en);

  Future<void> pairAndConnect({
    String channel = 'standalone',
    String pcName = 'Test PC',
    bool? pcOnline,
  }) async {
    transport.connectSucceeds = true;
    transport.ackQueue.add(<String, Object?>{
      'token': 'tok-review-000000000000000000000',
      'pc_name': pcName,
      'pc_instance_id': 'inst-review-1',
      'pc_id': 'pc-review-1',
      'pc_machine_uid': 'mach-review-1',
      'channel': channel,
      'pc_online': ?pcOnline,
    });
    await session.pair(
      PairEntry.parse('1234'),
      endpoint: 'ws://192.0.2.5:41879',
    );
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    transport.connectSucceeds = false;
  }

  Future<void> losePastGiveUp() async {
    transport.pushStatus(SocketStatus.disconnected);
    await pumpEventQueue();
    await Future<void>.delayed(const Duration(milliseconds: 70));
    for (int i = 0; i < kLinkRetryBudget; i++) {
      transport.pushStatus(SocketStatus.connecting);
      await pumpEventQueue();
      transport.pushStatus(SocketStatus.disconnected);
      await pumpEventQueue();
    }
  }

  Future<void> dispose() async {
    surface.dispose();
    await platform.dispose();
    await controller.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

Map<String, Object?> _sttFinal(
  String text, {
  int idx = 0,
  bool segment = false,
  int ms = 400,
}) => <String, Object?>{
  'text': text,
  'confidence': 0.95,
  'language': 'en',
  'segment_idx': idx,
  'is_segment': segment,
  'duration_ms': ms,
};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('D1: hold reconnect ladder while floating button is active', () {
    test(
      '(i)+(ii) bubble active holds reconnect past give-up, shows blocked, heals to idle and accepts next press',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        await h.losePastGiveUp();

        expect(h.controller.sessionLost, isTrue);
        expect(
          h.session.reconnect.isRunning,
          isTrue,
          reason: 'D1(i): reconnect ladder must keep running while bubble is active',
        );
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);

        // (ii) Link returns -> sessionLost clears, card goes idle, next press works.
        h.transport.pushStatus(SocketStatus.connected);
        await pumpEventQueue();

        expect(h.controller.sessionLost, isFalse);
        expect(h.platform.renders.last, const FloatRenderState.idle());
        expect(
          await h.surface.pressDown(),
          isTrue,
          reason: 'D1(ii): press must succeed after link heals',
        );
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(1));
        await h.surface.pressCancel();

        // Later closing the bubble on a healthy link leaves reconnect running.
        await h.surface.exit();
        expect(h.session.reconnect.isRunning, isTrue);
        await h.dispose();
      },
    );

    test(
      '(iii) closing bubble while link is still lost pays the postponed ladder stop',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        await h.losePastGiveUp();
        expect(h.session.reconnect.isRunning, isTrue);

        h.platform.emit(const FloatClosedEvent(FloatCloseReason.user));
        await pumpEventQueue();

        expect(h.surface.active, isFalse);
        expect(
          h.session.reconnect.isRunning,
          isFalse,
          reason: 'D1(iii): postponed stop must run when bubble closes while still lost',
        );
        await h.dispose();
      },
    );

    test('(iv) no floating button: give-up stops reconnect identically to today', () async {
      final _Harness h = _Harness();
      await h.pairAndConnect();
      expect(h.surface.active, isFalse);

      await h.losePastGiveUp();

      expect(h.controller.sessionLost, isTrue);
      expect(h.session.reconnect.isRunning, isFalse);
      await h.dispose();
    });
  });

  group('D2: working between final transcript and computer answer; queued when waiting', () {
    test(
      'live link stays working past 3s until inject:result arrives, then shows verdict for full 3s',
      () {
        fakeAsync((FakeAsync async) {
          final _Harness h = _Harness(
            sessionLostAfter: const Duration(minutes: 5),
          );
          h.transport.connectSucceeds = true;
          h.transport.ackQueue.add(<String, Object?>{
            'token': 'tok-d2-00000000000000000000000',
            'pc_name': 'Test PC',
            'pc_instance_id': 'inst-d2',
            'pc_id': 'pc-d2',
            'pc_machine_uid': 'mach-d2',
          });
          unawaited(
            h.session.pair(
              PairEntry.parse('1234'),
              endpoint: 'ws://192.0.2.5:41879',
            ),
          );
          async.flushMicrotasks();
          h.transport.pushStatus(SocketStatus.connected);
          h.session.noteRoomJoined(atHomeNode: true);
          async.flushMicrotasks();

          expect(h.surface.enter(), completion(isTrue));
          async.flushMicrotasks();

          unawaited(h.surface.pressDown());
          async.flushMicrotasks();
          unawaited(h.surface.pressUp());
          async.flushMicrotasks();
          h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('live window'));
          async.flushMicrotasks();

          expect(
            h.platform.renders.last.phase,
            FloatRenderPhase.working,
            reason: 'D2: must NOT flash Queued while first frame is out on live link',
          );
          expect(
            h.platform.renders.any((FloatRenderState r) => r.phase == FloatRenderPhase.result),
            isFalse,
          );

          // Even >3 s later before verdict arrives, card remains working.
          async.elapse(const Duration(seconds: 4));
          async.flushMicrotasks();
          expect(h.platform.renders.last.phase, FloatRenderPhase.working);

          final Map<String, Object?> req =
              h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                  as Map<String, Object?>;
          h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
            'request_id': req['request_id'],
            'ok': true,
            'mode': 'sendinput',
          });
          async.flushMicrotasks();

          final String injectedLabel =
              deliveryFaceMeta(DeliveryFace.injected, h.strings).label;
          expect(
            h.platform.renders.last,
            FloatRenderState(
              phase: FloatRenderPhase.result,
              text: 'live window',
              status: '$injectedLabel · Test PC',
              tone: FloatRenderTone.ok,
            ),
          );

          // Full 3s display time after verdict arrives.
          async.elapse(const Duration(seconds: 2));
          async.flushMicrotasks();
          expect(h.platform.renders.last.phase, FloatRenderPhase.result);
          async.elapse(const Duration(seconds: 1));
          async.flushMicrotasks();
          expect(h.platform.renders.last, const FloatRenderState.idle());

          unawaited(h.dispose());
          async.flushMicrotasks();
        });
      },
    );

    test(
      'waiting message (link down or PC offline) shows queued, and later verdict gets its own full 3s',
      () {
        fakeAsync((FakeAsync async) {
          final _Harness h = _Harness(
            sessionLostAfter: const Duration(minutes: 5),
          );
          h.transport.connectSucceeds = true;
          h.transport.ackQueue.add(<String, Object?>{
            'token': 'tok-d2b-0000000000000000000000',
            'pc_name': 'Test PC',
            'pc_instance_id': 'inst-d2b',
            'pc_id': 'pc-d2b',
            'pc_machine_uid': 'mach-d2b',
            'pc_online': false,
          });
          unawaited(
            h.session.pair(
              PairEntry.parse('1234'),
              endpoint: 'ws://192.0.2.5:41879',
            ),
          );
          async.flushMicrotasks();
          h.transport.pushStatus(SocketStatus.connected);
          async.flushMicrotasks();
          expect(h.session.pcPresence.value, PcPresence.offline);

          expect(h.surface.enter(), completion(isTrue));
          async.flushMicrotasks();

          unawaited(h.surface.pressDown());
          async.flushMicrotasks();
          unawaited(h.surface.pressUp());
          async.flushMicrotasks();
          h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('offline wait'));
          async.flushMicrotasks();

          final String queuedLabel =
              deliveryFaceMeta(DeliveryFace.queued, h.strings).label;
          expect(
            h.platform.renders.last,
            FloatRenderState(
              phase: FloatRenderPhase.result,
              text: 'offline wait',
              status: '$queuedLabel · Test PC',
              tone: FloatRenderTone.warn,
            ),
            reason: 'D2: truly waiting message when PC offline must show queued',
          );

          // 2s into queued face, PC returns and answers inject:result -> replaces face with full 3s.
          async.elapse(const Duration(seconds: 2));
          async.flushMicrotasks();
          final Map<String, Object?> req =
              h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                  as Map<String, Object?>;
          h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
            'request_id': req['request_id'],
            'ok': true,
            'mode': 'sendinput',
          });
          async.flushMicrotasks();

          final String injectedLabel =
              deliveryFaceMeta(DeliveryFace.injected, h.strings).label;
          expect(
            h.platform.renders.last,
            FloatRenderState(
              phase: FloatRenderPhase.result,
              text: 'offline wait',
              status: '$injectedLabel · Test PC',
              tone: FloatRenderTone.ok,
            ),
          );

          // At +2s after verdict (4s total), must STILL show injected (not truncated to 1s!).
          async.elapse(const Duration(seconds: 2));
          async.flushMicrotasks();
          expect(h.platform.renders.last.phase, FloatRenderPhase.result);
          expect(h.platform.renders.last.status, '$injectedLabel · Test PC');

          async.elapse(const Duration(seconds: 1));
          async.flushMicrotasks();
          expect(h.platform.renders.last, const FloatRenderState.idle());

          unawaited(h.dispose());
          async.flushMicrotasks();
        });
      },
    );
  });

  group('D3: self-ended capture while finger still down', () {
    test(
      'captureDead while holding treats press as released, shows stall error past 4s banner auto-hide, and pressUp is safe',
      () {
        fakeAsync((FakeAsync async) {
          final _Harness h = _Harness();
          h.transport.pushStatus(SocketStatus.connected);
          async.flushMicrotasks();
          expect(h.surface.enter(), completion(isTrue));
          async.flushMicrotasks();

          unawaited(h.surface.pressDown());
          async.flushMicrotasks();
          h.transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
            'text': 'spoken before mic died',
            'confidence': 0.8,
            'language': 'en',
            'segment_idx': 0,
          });
          async.flushMicrotasks();
          expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

          // Mic dies while finger is still down.
          h.session.fsm.onCaptureDead();
          async.flushMicrotasks();

          expect(
            h.platform.renders.last.phase,
            FloatRenderPhase.result,
            reason: 'D3: card must not vanish to idle on captureDead mid-hold',
          );
          expect(h.platform.renders.last.tone, FloatRenderTone.error);
          expect(
            h.platform.renders.last.status,
            h.strings.sttStallBannerMessage(
              const SttStall(SttStallReason.captureDead),
            ),
          );

          // Holding past 4s banner auto-hide must still have shown the failure; later pressUp is inert.
          async.elapse(kBannerAutoHideAfter + const Duration(seconds: 1));
          async.flushMicrotasks();
          unawaited(h.surface.pressUp());
          async.flushMicrotasks();
          expect(h.platform.renders.last, const FloatRenderState.idle());

          unawaited(h.dispose());
          async.flushMicrotasks();
        });
      },
    );

    test(
      'audio:auto-stopped while holding enters working then shows terminal autoStop state after empty tail',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        expect(await h.surface.pressDown(), isTrue);
        h.transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
          'text': 'segment one',
          'confidence': 0.9,
          'language': 'en',
          'segment_idx': 0,
        });
        h.transport.pushIncoming(
          FlowMicEvents.sttFinal,
          _sttFinal('segment one', segment: true),
        );
        await pumpEventQueue();
        final Map<String, Object?> req =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': req['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();

        // Server auto-stops while user is still holding finger down.
        h.transport.pushIncoming(
          FlowMicEvents.audioAutoStopped,
          const <String, Object?>{'reason': 'hard_limit'},
        );
        await pumpEventQueue();

        expect(
          h.platform.renders.last.phase,
          FloatRenderPhase.working,
          reason: 'D3: card must transition to working on audio:auto-stopped mid-hold',
        );

        // Silent terminal tail after soft segment -> autoStop banner shown as terminal state.
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('', idx: 1, ms: 100));
        await pumpEventQueue();

        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.tone, FloatRenderTone.warn);
        expect(
          h.platform.renders.last.status,
          h.strings.recordingAutoStoppedMessage('hard_limit'),
        );

        await h.surface.pressUp();
        await h.dispose();
      },
    );
  });

  group('D5: auth:expired closes active bubble and ends D1 held ladder', () {
    test(
      'auth:expired while bubble active closes bubble, ends D1 held ladder without duplicate refusal toast, and later enter() refuses with login-expired',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        // Hold ladder via D1 outage first, then auth:expired arrives.
        await h.losePastGiveUp();
        expect(h.session.reconnect.isRunning, isTrue);

        h.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();

        expect(
          h.surface.active,
          isFalse,
          reason: 'D5: bubble must close when login expires',
        );
        expect(h.platform.stopCalls, greaterThanOrEqualTo(1));
        expect(
          h.session.reconnect.isRunning,
          isFalse,
          reason: 'D5: held reconnect ladder must stop on auth:expired',
        );
        expect(h.controller.linkRetry.ladderHeldForRecording, isFalse);
        expect(
          h.surface.lastRefusal,
          isNull,
          reason: 'P3: active-close must not duplicate the screen exit message',
        );

        // Refusing a subsequent enter() attempt surfaces the login-expired refusal.
        expect(await h.surface.enter(), isFalse);
        expect(h.surface.lastRefusal, isNotNull);
        expect(
          h.surface.refusalMessage(h.surface.lastRefusal!, h.strings),
          h.strings.loginError(LoginErrorCodes.tokenExpired),
        );
        await h.dispose();
      },
    );
  });

  group('D6: refuse enter when canPtt is false', () {
    test('enter() refuses without calling capabilities or start when disconnected', () async {
      final _Harness h = _Harness();
      h.transport.pushStatus(SocketStatus.disconnected);
      await pumpEventQueue();
      expect(h.controller.canPtt, isFalse);

      expect(await h.surface.enter(), isFalse);
      expect(h.platform.openOverlaySettingsCalls, 0);
      expect(h.platform.startCalls, 0);
      expect(h.surface.lastRefusal, isNotNull);
      await h.dispose();
    });
  });

  group('D7: releaseCooldown.tick and edited translate/organize row', () {
    test(
      'releaseCooldown.tick renders pcReleasedNotice before socket disconnects',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        h.transport.pushIncoming(FlowMicEvents.mobileReleased, <String, Object?>{
          'retry_after_ms': 30000,
          'revoked': false,
        });
        await pumpEventQueue();

        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(
          h.platform.renders.last.status,
          h.strings.pcReleasedNotice(30),
        );
        await h.dispose();
      },
    );

    test(
      'stale translate row without processedText does not wedge awaitingCompose in working forever',
      () async {
        final _Harness h = _Harness();
        h.transport.pushStatus(SocketStatus.connected);
        await pumpEventQueue();
        h.controller.destination.toggle();
        h.controller.setMode(FlowMode.translate);
        expect(await h.surface.enter(), isTrue);

        expect(await h.surface.pressDown(), isTrue);
        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('raw words'));
        await pumpEventQueue();
        expect(h.platform.renders.last.phase, FloatRenderPhase.working);

        // Compose ends with a non-terminal code (INJECT_NOT_PRIMARY -> EntryStatus.cached),
        // leaving processedText == null, status != failed, and !isHandedOff while
        // utteranceCompose.isRunning drops to false.
        final String reqId =
            (h.transport.emittedWhere(FlowMicEvents.composeStart).single.data
                as Map<String, Object?>)['request_id'] as String;
        h.transport.pushIncoming(FlowMicEvents.composeError, <String, Object?>{
          'request_id': reqId,
          'code': 'INJECT_NOT_PRIMARY',
          'message': 'Busy on PC',
        });
        await pumpEventQueue();

        final TimelineEntry row = h.store.entries.single;
        expect(row.processedText, isNull);
        expect(row.status, isNot(EntryStatus.failed));
        expect(row.isHandedOff, isFalse);
        expect(h.controller.utteranceCompose.isRunning, isFalse);

        h.store.applyEdit(row.id, 'human edited');
        await pumpEventQueue();

        expect(
          h.platform.renders.last.phase,
          FloatRenderPhase.result,
          reason: 'D7: card must settle instead of sticking in working forever',
        );
        expect(h.platform.renders.last.text, 'human edited');
        await h.dispose();
      },
    );
  });

  group('D9: PlatformException ends as refusal', () {
    test('PlatformException from openOverlaySettings returns overlayDenied refusal', () async {
      final _Harness h = _Harness();
      h.transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();
      h.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: false,
        notificationsGranted: true,
        running: false,
      );
      h.platform.openOverlaySettingsError = PlatformException(
        code: 'NO_OVERLAY_SETTINGS',
        message: 'No settings activity',
      );

      expect(await h.surface.enter(), isFalse);
      expect(h.surface.lastRefusal, FloatRefusal.overlayDenied);
      expect(h.surface.awaitingOverlayResume, isFalse);
      await h.dispose();
    });

    test('PlatformException from start returns serviceRefused refusal', () async {
      final _Harness h = _Harness();
      h.transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();
      h.platform.startError = PlatformException(
        code: 'START_FAILED',
        message: 'Service failed',
      );

      expect(await h.surface.enter(), isFalse);
      expect(h.surface.lastRefusal, FloatRefusal.serviceRefused);
      expect(h.surface.starting, isFalse);
      expect(h.surface.active, isFalse);
      await h.dispose();
    });

    test('PlatformException from capabilities returns serviceRefused refusal and refreshCapabilities is safe', () async {
      final _Harness h = _Harness();
      h.transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();
      h.platform.capabilitiesError = PlatformException(
        code: 'CAPS_FAILED',
        message: 'No activity',
      );

      await h.surface.refreshCapabilities();
      expect(await h.surface.enter(), isFalse);
      expect(h.surface.lastRefusal, FloatRefusal.serviceRefused);
      await h.dispose();
    });
  });

  group('FB-10 D1: refused press delivers render even when unchanged', () {
    test(
      'second press on unchanged blocked state makes platform receive a render while ordinary renders still deduplicate',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        h.transport.pushStatus(SocketStatus.disconnected);
        await pumpEventQueue();
        final FloatRenderState expectedBlocked = h.platform.renders.last;
        expect(expectedBlocked.phase, FloatRenderPhase.blocked);
        final int afterDisconnect = h.platform.renders.length;

        // Ordinary notifications with the same state remain deduplicated.
        h.controller.notifyUi();
        await pumpEventQueue();
        expect(h.platform.renders.length, afterDisconnect);

        expect(await h.surface.pressDown(), isFalse);
        expect(h.platform.renders.length, afterDisconnect + 1);
        expect(h.platform.renders.last, expectedBlocked);

        expect(await h.surface.pressDown(), isFalse);
        expect(h.platform.renders.length, afterDisconnect + 2);
        expect(h.platform.renders.last, expectedBlocked);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty);

        await h.dispose();
      },
    );
  });

  group('FB-10 D2: release or cancel while pttDown is pending cancels cleanly', () {
    test(
      'pressUp while pttDown future is pending cancels once, never calls pttUp, never renders recording, and a queued second hold works normally',
      () async {
        final _SlowStartAudioRecorder rec = _SlowStartAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> startGate = Completer<void>();
        rec.startGate = startGate;

        final Future<bool> down1 = h.surface.pressDown();
        await pumpEventQueue();
        expect(rec.startCalls, 1);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty);

        // Finger lifts while pttDown is still awaiting mic open; second hold is
        // also queued behind the first before the mic open completes.
        final Future<void> up1 = h.surface.pressUp();
        rec.startGate = null;
        final Future<bool> down2 = h.surface.pressDown();

        startGate.complete();
        expect(await down1, isFalse);
        await up1;
        expect(await down2, isTrue);

        // Hold 1 emitted 1 audio:start and exactly 1 pttCancel (discard: true), 0 pttUp.
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(2));
        final List<Map<String, Object?>> stopsAfterFirst = h.transport
            .emittedWhere(FlowMicEvents.audioStop)
            .map((e) => e.data as Map<String, Object?>)
            .toList();
        expect(stopsAfterFirst, hasLength(1));
        expect(stopsAfterFirst.single, <String, Object?>{'discard': true});

        // No recording render occurred before Hold 2 started; Hold 2 is now recording.
        final List<FloatRenderState> recordingRenders = h.platform.renders
            .where((FloatRenderState r) => r.phase == FloatRenderPhase.recording)
            .toList();
        expect(recordingRenders, hasLength(1));
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

        // Finish Hold 2 normally -> pttUp (no discard) -> working -> result.
        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('second hold ok'));
        await pumpEventQueue();
        final Map<String, Object?> injectReq =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();

        final List<Map<String, Object?>> allStops = h.transport
            .emittedWhere(FlowMicEvents.audioStop)
            .map((e) => e.data as Map<String, Object?>)
            .toList();
        expect(allStops, hasLength(2));
        expect(allStops[0], <String, Object?>{'discard': true});
        expect(allStops[1], isEmpty);
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.text, 'second hold ok');
        await h.dispose();
      },
    );

    test(
      'pressCancel while pttDown future is pending cancels once, ends idle without recording render, and next hold works normally',
      () async {
        final _SlowStartAudioRecorder rec = _SlowStartAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> startGate = Completer<void>();
        rec.startGate = startGate;

        final Future<bool> down1 = h.surface.pressDown();
        await pumpEventQueue();
        final Future<void> cancel1 = h.surface.pressCancel();

        rec.startGate = null;
        startGate.complete();
        expect(await down1, isFalse);
        await cancel1;

        final List<Map<String, Object?>> stops = h.transport
            .emittedWhere(FlowMicEvents.audioStop)
            .map((e) => e.data as Map<String, Object?>)
            .toList();
        expect(stops, <Map<String, Object?>>[
          <String, Object?>{'discard': true},
        ]);
        expect(
          h.platform.renders.any((FloatRenderState r) => r.phase == FloatRenderPhase.recording),
          isFalse,
        );
        expect(h.platform.renders.last, const FloatRenderState.idle());
        expect(h.session.fsm.session, SessionState.idle);

        // Following hold records and sends normally.
        expect(await h.surface.pressDown(), isTrue);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);
        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('after cancel'));
        await pumpEventQueue();
        final Map<String, Object?> injectReq =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.text, 'after cancel');
        await h.dispose();
      },
    );
  });

  group('FB-10 D3: pcBusyOnScreen and releaseCooldown refuse pressDown', () {
    test(
      'with pcBusyOnScreen true, press calls no pttDown, opens no mic, and forces capsuleTakenNotice render',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        h.transport.connectSucceeds = true;
        h.transport.ackQueue.add(<String, Object?>{
          'error': 'PC_BUSY',
          'retryable': true,
        });
        await h.session.resumePairing(
          const MobileSession(
            token: 'tok-review-000000000000000000000',
            endpoint: 'ws://192.0.2.5:41879',
          ),
        );
        await pumpEventQueue();
        expect(h.controller.canPtt, isTrue);
        expect(
          h.session.pcBusyOnScreen(h.session.connectedInstanceId),
          isTrue,
        );
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.capsuleTakenNotice);
        final int rendersBefore = h.platform.renders.length;

        expect(await h.surface.pressDown(), isFalse);
        expect(h.recorder.startCalls, 0);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty);
        expect(h.platform.renders.length, rendersBefore + 1);
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.capsuleTakenNotice);
        await h.dispose();
      },
    );

    test(
      'pcBusyOnScreen during settled result renders capsuleTakenNotice and keeps refusing press across notifies',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        expect(await h.surface.pressDown(), isTrue);
        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('settled'));
        await pumpEventQueue();
        final Map<String, Object?> injectReq =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);

        // PC_BUSY arrives while 3s result timer is still active.
        h.transport.connectSucceeds = true;
        h.transport.ackQueue.add(<String, Object?>{
          'error': 'PC_BUSY',
          'retryable': true,
        });
        await h.session.resumePairing(
          const MobileSession(
            token: 'tok-review-000000000000000000000',
            endpoint: 'ws://192.0.2.5:41879',
          ),
        );
        await pumpEventQueue();
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.capsuleTakenNotice);

        expect(await h.surface.pressDown(), isFalse);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(1));
        h.controller.notifyUi();
        await pumpEventQueue();
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.capsuleTakenNotice);
        await h.dispose();
      },
    );

    test(
      'with releaseCooldown.isOnScreen true before disconnect, press calls no pttDown and forces pcReleasedNotice render',
      () async {
        final _Harness h = _Harness();
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        h.transport.pushIncoming(FlowMicEvents.mobileReleased, <String, Object?>{
          'retry_after_ms': 30000,
          'revoked': false,
        });
        await pumpEventQueue();
        expect(h.controller.canPtt, isTrue);
        final int rendersBefore = h.platform.renders.length;

        expect(await h.surface.pressDown(), isFalse);
        expect(h.recorder.startCalls, 0);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty);
        expect(h.platform.renders.length, rendersBefore + 1);
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.pcReleasedNotice(30));
        await h.dispose();
      },
    );
  });
}
