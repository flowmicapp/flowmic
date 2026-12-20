import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show PairEntry;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

class _TestFloatPlatform extends FloatBubblePlatform {
  final FloatCapabilities caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  Object? nextRenderError;
  final List<FloatRenderState> renders = <FloatRenderState>[];
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  @override
  Future<FloatCapabilities> capabilities() async => caps;

  @override
  Future<void> openOverlaySettings() async {}

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async =>
      const FloatStartResult.ok();

  @override
  Future<void> stop() async {}

  @override
  Future<void> render(FloatRenderState state) async {
    renders.add(state);
    final Object? err = nextRenderError;
    if (err != null) {
      nextRenderError = null;
      throw err;
    }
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

class _GateAudioRecorder extends FakeAudioRecorder {
  Completer<void>? startGate;
  final List<Completer<void>> startGates = <Completer<void>>[];
  Completer<void>? stopGate;
  int startCalls = 0;
  int stopCalls = 0;

  @override
  Future<void> start({required int sampleRate, required int numChannels}) async {
    startCalls++;
    final Completer<void>? gate =
        startGates.isNotEmpty ? startGates.removeAt(0) : startGate;
    if (gate != null) {
      await gate.future;
    }
    await super.start(sampleRate: sampleRate, numChannels: numChannels);
  }

  @override
  Future<void> stop() async {
    stopCalls++;
    final Completer<void>? gate = stopGate;
    if (gate != null) {
      await gate.future;
    }
    await super.stop();
  }
}

class _Harness {
  _Harness({
    Duration sessionLostAfter = const Duration(milliseconds: 40),
    Duration resultDisplayDuration = const Duration(seconds: 3),
    FlowmicStateMachine? stateMachine,
    _GateAudioRecorder? recorderOverride,
  }) : platform = _TestFloatPlatform(),
       recorder = recorderOverride ?? _GateAudioRecorder() {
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
  final _GateAudioRecorder recorder;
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

  group('FB-12 regression: quick second press while first release is queued', () {
    test(
      'pressDown, completes, pressUp called, pressDown called before the up step ran still records the second hold',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        expect(await h.surface.pressDown(), isTrue);
        expect(rec.startCalls, 1);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

        final Completer<void> stopGate = Completer<void>();
        rec.stopGate = stopGate;

        // Call pressUp, then call pressDown immediately before the queued
        // _doPressUp step runs (while _holding is still true).
        final Future<void> up1 = h.surface.pressUp();
        final Future<bool> down2 = h.surface.pressDown();
        await pumpEventQueue();

        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('first'));
        await pumpEventQueue();
        final Map<String, Object?> injectReq1 =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq1['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();

        rec.stopGate = null;
        stopGate.complete();
        await up1;
        expect(await down2, isTrue);
        expect(rec.startCalls, 2);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('second'));
        await pumpEventQueue();
        final Map<String, Object?> injectReq2 =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).last.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq2['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();

        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.text, 'second');
        await h.dispose();
      },
    );
  });

  group('FB-12 A1: hold that already ended does not open the microphone', () {
    test(
      'chain busy with pending pttUp: pressDown then pressUp before previous step completes makes 0 pttDown calls for second hold and renders no recording',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        expect(await h.surface.pressDown(), isTrue);
        expect(rec.startCalls, 1);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

        final Completer<void> stopGate = Completer<void>();
        rec.stopGate = stopGate;
        final Future<void> up1 = h.surface.pressUp();
        await pumpEventQueue();

        // Settle Hold 1's transcript while pttUp is still inside audio.stop()
        // so controller.canPtt is true when the queued second step runs.
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('hold1'));
        await pumpEventQueue();
        expect(h.controller.canPtt, isTrue);

        final int startsBeforeHold2 = rec.startCalls;
        final int audioStartsBeforeHold2 =
            h.transport.emittedWhere(FlowMicEvents.audioStart).length;
        final int rendersBeforeHold2 = h.platform.renders.length;

        final Future<bool> down2 = h.surface.pressDown();
        final Future<void> up2 = h.surface.pressUp();

        rec.stopGate = null;
        stopGate.complete();
        await up1;
        expect(await down2, isFalse);
        await up2;

        expect(rec.startCalls - startsBeforeHold2, 0);
        expect(
          h.transport.emittedWhere(FlowMicEvents.audioStart).length -
              audioStartsBeforeHold2,
          0,
        );
        expect(
          h.platform.renders
              .skip(rendersBeforeHold2)
              .where((FloatRenderState r) => r.phase == FloatRenderPhase.recording),
          isEmpty,
        );
        await h.dispose();
      },
    );
  });

  group('FB-12 A2: drop bars immediately at release when start was aborted', () {
    test(
      'pressDown then pressUp while pttDown is pending immediately renders non-recording non-working before pttDown completes',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> startGate = Completer<void>();
        rec.startGate = startGate;

        final Future<bool> down = h.surface.pressDown();
        await pumpEventQueue();
        expect(rec.startCalls, 1);

        final int rendersBeforeUp = h.platform.renders.length;
        final Future<void> up = h.surface.pressUp();

        expect(h.platform.renders.length, greaterThan(rendersBeforeUp));
        expect(
          h.platform.renders.last.phase,
          isNot(FloatRenderPhase.recording),
        );
        expect(
          h.platform.renders.last.phase,
          isNot(FloatRenderPhase.working),
        );
        expect(h.platform.renders.last, const FloatRenderState.idle());

        rec.startGate = null;
        startGate.complete();
        expect(await down, isFalse);
        await up;
        expect(
          h.platform.renders.length,
          greaterThanOrEqualTo(rendersBeforeUp + 2),
        );
        expect(h.platform.renders.last, const FloatRenderState.idle());
        await h.dispose();
      },
    );

    test(
      'pressDown then pressCancel while pttDown is pending immediately renders non-recording non-working and swallows PlatformException',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> startGate = Completer<void>();
        rec.startGate = startGate;

        final Future<bool> down = h.surface.pressDown();
        await pumpEventQueue();
        expect(rec.startCalls, 1);

        final int rendersBeforeCancel = h.platform.renders.length;
        h.platform.nextRenderError = PlatformException(
          code: 'RENDER_ERR',
          message: 'dead binder',
        );
        final Future<void> cancel = h.surface.pressCancel();

        expect(h.platform.renders.length, greaterThan(rendersBeforeCancel));
        expect(
          h.platform.renders.last.phase,
          isNot(FloatRenderPhase.recording),
        );
        expect(
          h.platform.renders.last.phase,
          isNot(FloatRenderPhase.working),
        );
        expect(h.platform.renders.last, const FloatRenderState.idle());

        rec.startGate = null;
        startGate.complete();
        expect(await down, isFalse);
        await cancel;
        expect(h.platform.renders.last, const FloatRenderState.idle());
        await h.dispose();
      },
    );

    test(
      'when blocked during pending pttDown, pressUp immediately sends blocked state (not idle, recording, or working)',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> startGate = Completer<void>();
        rec.startGate = startGate;

        final Future<bool> down = h.surface.pressDown();
        await pumpEventQueue();

        h.transport.pushStatus(SocketStatus.disconnected);
        await pumpEventQueue();

        final int rendersBeforeUp = h.platform.renders.length;
        final Future<void> up = h.surface.pressUp();

        expect(h.platform.renders.length, greaterThan(rendersBeforeUp));
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);

        rec.startGate = null;
        startGate.complete();
        expect(await down, isFalse);
        await up;
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        await h.dispose();
      },
    );
  });

  group('FB-12 A3: new pressDown supersedes unfinished earlier pressDown', () {
    test(
      'pressDown (pending), pressDown again, pressUp, complete both starts with true: every started recording is closed, no recording render remains, and later hold records and releases',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> gate1 = Completer<void>();
        final Completer<void> gate2 = Completer<void>();
        rec.startGates.addAll(<Completer<void>>[gate1, gate2]);

        final Future<bool> down1 = h.surface.pressDown();
        await pumpEventQueue();
        expect(rec.startCalls, 1);

        final Future<bool> down2 = h.surface.pressDown();
        final Future<void> up = h.surface.pressUp();

        gate1.complete();
        gate2.complete();
        expect(await down1, isFalse);
        expect(await down2, isFalse);
        await up;

        final int startedCount =
            h.transport.emittedWhere(FlowMicEvents.audioStart).length;
        final int stoppedCount =
            h.transport.emittedWhere(FlowMicEvents.audioStop).length;
        expect(startedCount, greaterThanOrEqualTo(1));
        expect(stoppedCount, startedCount);
        expect(
          h.platform.renders.last.phase,
          isNot(FloatRenderPhase.recording),
        );
        expect(h.session.fsm.session, SessionState.idle);

        // Later pressDown + pressUp pair records and releases normally.
        expect(await h.surface.pressDown(), isTrue);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);
        await h.surface.pressUp();
        h.transport.pushIncoming(
          FlowMicEvents.sttFinal,
          _sttFinal('later hold ok'),
        );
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
        expect(h.platform.renders.last.text, 'later hold ok');
        await h.dispose();
      },
    );

    test(
      'pressDown (pending), pressDown again, complete both starts while still holding: first cancels and second records and releases on pressUp',
      () async {
        final _GateAudioRecorder rec = _GateAudioRecorder();
        final _Harness h = _Harness(recorderOverride: rec);
        await h.pairAndConnect();
        expect(await h.surface.enter(), isTrue);

        final Completer<void> gate1 = Completer<void>();
        final Completer<void> gate2 = Completer<void>();
        rec.startGates.addAll(<Completer<void>>[gate1, gate2]);

        final Future<bool> down1 = h.surface.pressDown();
        await pumpEventQueue();
        final Future<bool> down2 = h.surface.pressDown();

        gate1.complete();
        gate2.complete();
        expect(await down1, isFalse);
        expect(await down2, isTrue);
        expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

        await h.surface.pressUp();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('held2'));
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

        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(2));
        final List<Map<String, Object?>> stops = h.transport
            .emittedWhere(FlowMicEvents.audioStop)
            .map((e) => e.data as Map<String, Object?>)
            .toList();
        expect(stops, <Map<String, Object?>>[
          <String, Object?>{'discard': true},
          <String, Object?>{},
        ]);
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.text, 'held2');
        await h.dispose();
      },
    );
  });
}
