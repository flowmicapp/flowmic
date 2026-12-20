import 'dart:async';

import 'package:fake_async/fake_async.dart';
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
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show FlowMode, PairEntry, SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/status_badge.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

class _FakeFloatPlatform extends FloatBubblePlatform {
  FloatCapabilities caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  FloatStartResult nextStartResult = const FloatStartResult.ok();

  int capabilitiesCalls = 0;
  int openOverlaySettingsCalls = 0;
  int stopCalls = 0;
  bool throwOnOpenOverlaySettings = false;
  Completer<FloatCapabilities>? capabilitiesCompleter;
  final List<FloatStartConfig> startConfigs = <FloatStartConfig>[];
  final List<FloatRenderState> renders = <FloatRenderState>[];

  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  void emit(FloatBubbleEvent event) => _events.add(event);

  @override
  Future<FloatCapabilities> capabilities() async {
    capabilitiesCalls++;
    final Completer<FloatCapabilities>? c = capabilitiesCompleter;
    if (c != null) return c.future;
    return caps;
  }

  @override
  Future<void> openOverlaySettings() async {
    openOverlaySettingsCalls++;
    if (throwOnOpenOverlaySettings) {
      throw StateError('no overlay settings activity');
    }
  }

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    startConfigs.add(config);
    if (nextStartResult.ok) {
      caps = FloatCapabilities(
        sdkInt: caps.sdkInt,
        overlaySupported: caps.overlaySupported,
        overlayGranted: caps.overlayGranted,
        notificationsGranted: caps.notificationsGranted,
        running: true,
      );
    }
    return nextStartResult;
  }

  @override
  Future<void> stop() async {
    stopCalls++;
    caps = FloatCapabilities(
      sdkInt: caps.sdkInt,
      overlaySupported: caps.overlaySupported,
      overlayGranted: caps.overlayGranted,
      notificationsGranted: caps.notificationsGranted,
      running: false,
    );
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

class _FakeNotificationPermission implements OsPermissionPort {
  _FakeNotificationPermission({
    this.probe = OsPermissionProbe.granted,
    this.requestAnswer,
  });

  OsPermissionProbe probe;
  OsPermissionProbe? requestAnswer;
  int statusCalls = 0;
  int requestCalls = 0;

  @override
  Future<OsPermissionProbe> status() async {
    statusCalls++;
    return probe;
  }

  @override
  Future<OsPermissionProbe> request() async {
    requestCalls++;
    final OsPermissionProbe? next = requestAnswer;
    if (next != null) probe = next;
    return probe;
  }

  @override
  Future<void> openSettings() async {}
}

class _PausableMicPort extends FakeMicPermissionPort {
  _PausableMicPort(super.current);

  Completer<MicPermissionProbe>? statusCompleter;

  @override
  Future<MicPermissionProbe> status() async {
    statusCalls++;
    final Completer<MicPermissionProbe>? c = statusCompleter;
    if (c != null) return c.future;
    return current;
  }
}

class _SurfaceHarness {
  _SurfaceHarness({
    MicPermissionProbe micInitial = MicPermissionProbe.granted,
    _PausableMicPort? micPortOverride,
    OsPermissionProbe notifInitial = OsPermissionProbe.granted,
    OsPermissionProbe? notifRequestAnswer,
    FloatCapabilities? caps,
    FlowmicStateMachine? stateMachine,
    Duration resultDisplayDuration = const Duration(seconds: 3),
  }) : micPort = micPortOverride ?? FakeMicPermissionPort(micInitial),
       notifPort = _FakeNotificationPermission(
         probe: notifInitial,
         requestAnswer: notifRequestAnswer,
       ),
       platform = _FakeFloatPlatform() {
    if (caps != null) platform.caps = caps;
    transport = FakeSocketTransport();
    recorder = FakeAudioRecorder();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder),
      stateMachine:
          stateMachine ?? FlowmicStateMachine(justDoneDuration: Duration.zero),
      micPermission: MicPermissionFlow(
        port: micPort,
        asked: InMemoryMicAskedStore(),
      ),
    );
    giveSessionAPairedIdentity(session);
    store = newTestStore(owner: SessionOwnerProbe(session));
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
    );
    surface = FloatSurface(
      controller: controller,
      platform: platform,
      notificationPermission: notifPort,
      resultDisplayDuration: resultDisplayDuration,
    );
  }

  final FakeMicPermissionPort micPort;
  final _FakeNotificationPermission notifPort;
  final _FakeFloatPlatform platform;
  late final FakeSocketTransport transport;
  late final FakeAudioRecorder recorder;
  late final PttSession session;
  late final TimelineStore store;
  late final ChatController controller;
  late final FloatSurface surface;

  final AppStrings strings = AppStrings.of(AppLocale.en);
  String get audioStateForTest => session.audio.currentState.name;

  void connect() => transport.pushStatus(SocketStatus.connected);

  Future<void> connectPaired({String pcName = 'Test PC'}) async {
    transport.connectSucceeds = true;
    transport.ackQueue.add(<String, Object?>{
      'token': 'tok-float-0000000000000000000000',
      'pc_name': pcName,
      'pc_instance_id': 'inst-test-1',
    });
    await session.pair(
      PairEntry.parse('1234'),
      endpoint: 'ws://192.0.2.5:41879',
    );
    transport.pushStatus(SocketStatus.connected);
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

  group('FloatBubblePlatform channel contract', () {
    test('non-Android capabilities returns unsupported without invoking channel',
        () async {
      int channelCalls = 0;
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
        const MethodChannel(kFloatBubbleChannel),
        (MethodCall call) async {
          channelCalls++;
          return <String, Object?>{'overlaySupported': true};
        },
      );
      addTearDown(
        () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(
          const MethodChannel(kFloatBubbleChannel),
          null,
        ),
      );

      final MethodChannelFloatBubblePlatform platform =
          MethodChannelFloatBubblePlatform(isAndroid: () => false);
      final FloatCapabilities caps = await platform.capabilities();
      expect(caps, const FloatCapabilities.unsupported());
      expect(channelCalls, 0);
      await platform.dispose();
    });

    test('typed encode/decode for all 5 calls and 6 native events on Android',
        () async {
      final List<MethodCall> calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(
        const MethodChannel(kFloatBubbleChannel),
        (MethodCall call) async {
          calls.add(call);
          switch (call.method) {
            case 'capabilities':
              return <String, Object?>{
                'sdkInt': 35,
                'overlaySupported': true,
                'overlayGranted': false,
                'notificationsGranted': true,
                'running': false,
              };
            case 'start':
              return <String, Object?>{'ok': false, 'reason': 'service_refused'};
            default:
              return null;
          }
        },
      );
      addTearDown(
        () => TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(
          const MethodChannel(kFloatBubbleChannel),
          null,
        ),
      );

      final MethodChannelFloatBubblePlatform platform =
          MethodChannelFloatBubblePlatform(isAndroid: () => true);
      final List<FloatBubbleEvent> received = <FloatBubbleEvent>[];
      final StreamSubscription<FloatBubbleEvent> sub =
          platform.events.listen(received.add);

      final FloatCapabilities caps = await platform.capabilities();
      expect(
        caps,
        const FloatCapabilities(
          sdkInt: 35,
          overlaySupported: true,
          overlayGranted: false,
          notificationsGranted: true,
          running: false,
        ),
      );

      await platform.openOverlaySettings();
      final FloatStartResult startRes = await platform.start(
        const FloatStartConfig(
          notificationTitle: 'Title',
          notificationText: 'Text',
          channelName: 'Chan',
          openAppLabel: 'Open',
          closeLabel: 'Close',
          closedTitle: 'Closed',
          closedText: 'Reopen',
          sendToBack: true,
        ),
      );
      expect(
        startRes,
        const FloatStartResult.failure(FloatStartFailureReason.serviceRefused),
      );
      await platform.render(
        const FloatRenderState(
          phase: FloatRenderPhase.result,
          text: 'hello',
          status: 'Injected',
          tone: FloatRenderTone.ok,
        ),
      );
      await platform.stop();

      expect(
        calls.map((MethodCall c) => c.method).toList(),
        <String>[
          'capabilities',
          'openOverlaySettings',
          'start',
          'render',
          'stop',
        ],
      );
      expect(calls[2].arguments, <String, Object?>{
        'notificationTitle': 'Title',
        'notificationText': 'Text',
        'channelName': 'Chan',
        'openAppLabel': 'Open',
        'closeLabel': 'Close',
        'closedTitle': 'Closed',
        'closedText': 'Reopen',
        'sendToBack': true,
      });
      expect(calls[3].arguments, <String, Object?>{
        'phase': 'result',
        'text': 'hello',
        'status': 'Injected',
        'tone': 'ok',
      });

      const MethodCodec codec = StandardMethodCodec();
      Future<void> dispatchNative(String method, [Object? args]) async {
        await TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .handlePlatformMessage(
          kFloatBubbleChannel,
          codec.encodeMethodCall(MethodCall(method, args)),
          (_) {},
        );
      }

      await dispatchNative('pressDown');
      await dispatchNative('pressUp');
      await dispatchNative('pressCancel');
      await dispatchNative('closed', <String, Object?>{'reason': 'overlay_revoked'});
      await dispatchNative('screenOff');
      await dispatchNative('screenOn');

      expect(received, <FloatBubbleEvent>[
        const FloatPressDownEvent(),
        const FloatPressUpEvent(),
        const FloatPressCancelEvent(),
        const FloatClosedEvent(FloatCloseReason.overlayRevoked),
        const FloatScreenOffEvent(),
        const FloatScreenOnEvent(),
      ]);

      await sub.cancel();
      await platform.dispose();
    });
  });

  group('FloatSurface over real ChatController', () {
    test(
      'press down/up runs pttDown/pttUp and emits recording -> working -> result -> idle renders',
      () async {
        final _SurfaceHarness h = _SurfaceHarness();
        await h.connectPaired(pcName: 'Test PC');

        expect(await h.surface.enter(), isTrue);
        expect(h.surface.active, isTrue);
        expect(h.platform.startConfigs.single.sendToBack, isTrue);
        expect(h.platform.renders.single, const FloatRenderState.idle());

        // Duplicate notifications do not resend unchanged idle render.
        h.controller.notifyUi();
        await pumpEventQueue();
        expect(h.platform.renders, hasLength(1));

        // Press down -> audio:start and recording render.
        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(1));

        h.transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
          'text': 'hello float',
          'confidence': 0.8,
          'language': 'en',
          'segment_idx': 0,
        });
        await pumpEventQueue();
        expect(
          h.platform.renders.last,
          const FloatRenderState(
            phase: FloatRenderPhase.recording,
            text: 'hello float',
            status: '',
            tone: FloatRenderTone.neutral,
          ),
        );

        // Press up -> audio:stop and working render with processing word.
        h.platform.emit(const FloatPressUpEvent());
        await pumpEventQueue();
        expect(h.transport.emittedWhere(FlowMicEvents.audioStop), hasLength(1));
        expect(h.audioStateForTest, 'stopped', reason: 'audio stopped after #1 pressUp');
        expect(
          h.platform.renders.last,
          FloatRenderState(
            phase: FloatRenderPhase.working,
            text: 'hello float',
            status: h.strings.pttProcessing,
            tone: FloatRenderTone.neutral,
          ),
        );

        // Terminal final lands -> inject:request sent, still working until verdict.
        h.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'hello float',
          'confidence': 0.95,
          'language': 'en',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 900,
        });
        await pumpEventQueue();
        expect(
          h.platform.renders.last.phase,
          FloatRenderPhase.working,
          reason: 'must stay working after sttFinal until inject:result verdict arrives',
        );
        final Map<String, Object?> injectReq =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data
                as Map<String, Object?>;

        // Inject verdict lands -> settled row status via deliveryFaceMeta + PC name.
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': injectReq['request_id'],
          'ok': true,
          'mode': 'sendinput',
        });
        await pumpEventQueue();

        final String expectedLabel =
            deliveryFaceMeta(DeliveryFace.injected, h.strings).label;
        expect(
          h.platform.renders.last,
          FloatRenderState(
            phase: FloatRenderPhase.result,
            text: 'hello float',
            status: '$expectedLabel · Test PC',
            tone: FloatRenderTone.ok,
          ),
        );

        // Second press works cleanly after first utterance settled.
        h.session.fsm.onJustDoneTimeout();
        expect(h.controller.canPtt, isTrue);
        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(2));
        h.platform.emit(const FloatPressUpEvent());
        await pumpEventQueue();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'second',
          'confidence': 0.95,
          'language': 'en',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 400,
        });
        await pumpEventQueue();
        final Map<String, Object?> req2 =
            h.transport.emittedWhere(FlowMicEvents.injectRequest).last.data
                as Map<String, Object?>;
        h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
          'request_id': req2['request_id'],
          'ok': false,
          'mode': 'cached',
        });
        await pumpEventQueue();
        final String undeliveredLabel =
            deliveryFaceMeta(DeliveryFace.undelivered, h.strings).label;
        expect(
          h.platform.renders.last,
          FloatRenderState(
            phase: FloatRenderPhase.result,
            text: 'second',
            status: '$undeliveredLabel · Test PC',
            tone: FloatRenderTone.warn,
          ),
        );

        await h.dispose();
      },
    );

    test('settled result returns to idle after 3 seconds unless a new press starts',
        () {
      fakeAsync((FakeAsync async) {
        final _SurfaceHarness h = _SurfaceHarness();
        h.connect();
        h.session.connectedDeviceName.value = 'Test PC';
        async.flushMicrotasks();
        expect(h.surface.enter(), completion(isTrue));
        async.flushMicrotasks();

        // Simulate settled row directly in store to verify 3s idle timer cleanly under FakeAsync.
        unawaited(h.surface.pressDown());
        async.flushMicrotasks();
        unawaited(h.surface.pressUp());
        async.flushMicrotasks();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'timer test',
          'confidence': 0.95,
          'language': 'en',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 500,
        });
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
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);

        async.elapse(const Duration(seconds: 2));
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        async.elapse(const Duration(seconds: 1));
        async.flushMicrotasks();
        expect(h.platform.renders.last, const FloatRenderState.idle());

        unawaited(h.dispose());
        async.flushMicrotasks();
      });
    });

    test('new press within 3 seconds cancels idle reset timer', () async {
      final _SurfaceHarness h = _SurfaceHarness(
        resultDisplayDuration: const Duration(milliseconds: 60),
      );
      await h.connectPaired(pcName: 'Test PC');
      expect(await h.surface.enter(), isTrue);

      await h.surface.pressDown();
      await h.surface.pressUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'first',
        'confidence': 0.95,
        'language': 'en',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 400,
      });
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
      expect(h.platform.renders.last.phase, FloatRenderPhase.result);

      // Start new press before resultDisplayDuration expires -> stays recording.
      h.session.fsm.onJustDoneTimeout();
      expect(await h.surface.pressDown(), isTrue);
      await Future<void>.delayed(const Duration(milliseconds: 90));
      await pumpEventQueue();
      expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

      await h.surface.pressCancel();
      await h.dispose();
    });

    test(
      'bubble press pins SendPolicy.direct even when user setting is manual',
      () async {
        final _SurfaceHarness h = _SurfaceHarness();
        h.connect();
        await pumpEventQueue();
        await h.controller.setSendPolicy(SendPolicy.manual);
        expect(h.controller.sendPolicy, SendPolicy.manual);

        // Mutual exclusivity assertion between foldIntoBuffer and forceDirect.
        expect(
          () => h.controller.pttDown(foldIntoBuffer: true, forceDirect: true),
          throwsAssertionError,
        );

        expect(await h.surface.enter(), isTrue);
        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();

        final Map<String, Object?> startPayload =
            h.transport.emittedWhere(FlowMicEvents.audioStart).single.data
                as Map<String, Object?>;
        // REVERSE CONTROL: without pttDown(forceDirect: true), this sends 'manual'
        // and the utterance folds into controller.buffer instead of injecting.
        expect(startPayload['send_policy'], 'direct');

        h.platform.emit(const FloatPressUpEvent());
        await pumpEventQueue();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'ship directly',
          'confidence': 0.95,
          'language': 'en',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 800,
        });
        await pumpEventQueue();

        expect(h.transport.emittedWhere(FlowMicEvents.injectRequest), hasLength(1));
        expect(h.controller.buffer, isEmpty);
        await h.dispose();
      },
    );

    test(
      'press while !canPtt starts nothing and renders blocked with chat screen reason',
      () async {
        final _SurfaceHarness h = _SurfaceHarness();
        h.connect();
        await pumpEventQueue();
        expect(await h.surface.enter(), isTrue);

        h.transport.pushStatus(SocketStatus.disconnected);
        await pumpEventQueue();
        expect(h.controller.canPtt, isFalse);

        final int rendersBeforePress = h.platform.renders.length;
        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();

        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty);
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.bannerLinkDown);
        // Refused press always delivers a render so native drops any placeholder bars.
        expect(h.platform.renders.length, rendersBeforePress + 1);

        // Also busy while connected (processing previous utterance) blocks new press.
        h.connect();
        await pumpEventQueue();
        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();
        h.platform.emit(const FloatPressUpEvent());
        await pumpEventQueue();
        expect(h.controller.canPtt, isFalse);
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(1));

        h.platform.emit(const FloatPressDownEvent());
        await pumpEventQueue();
        expect(h.transport.emittedWhere(FlowMicEvents.audioStart), hasLength(1));
        expect(h.platform.renders.last.phase, FloatRenderPhase.blocked);
        expect(h.platform.renders.last.status, h.strings.appendUnavailableBusy);

        await h.dispose();
      },
    );

    test('pressCancel calls pttCancel and returns render to idle', () async {
      final _SurfaceHarness h = _SurfaceHarness();
      h.connect();
      await pumpEventQueue();
      expect(await h.surface.enter(), isTrue);

      h.platform.emit(const FloatPressDownEvent());
      await pumpEventQueue();
      expect(h.platform.renders.last.phase, FloatRenderPhase.recording);

      h.platform.emit(const FloatPressCancelEvent());
      await pumpEventQueue();
      expect(h.transport.emittedWhere(FlowMicEvents.audioStop), hasLength(1));
      expect(h.platform.renders.last, const FloatRenderState.idle());
      await h.dispose();
    });

    test('enter refusals: continuous, mic gate, notificationsDenied, overlay resume, closed & exit',
        () async {
      // 1. Continuous recording refused without touching platform.start.
      final _SurfaceHarness contH = _SurfaceHarness();
      contH.connect();
      await pumpEventQueue();
      contH.session.beginContinuous(cap: const Duration(minutes: 10), onWarning: () {});
      expect(await contH.surface.enter(), isFalse);
      expect(contH.surface.lastRefusal, FloatRefusal.continuousRecording);
      expect(contH.platform.startConfigs, isEmpty);
      await contH.dispose();

      // 2. Mic permission checked via gateForPtt only (never request()).
      final _SurfaceHarness micH = _SurfaceHarness(
        micInitial: MicPermissionProbe.denied,
      );
      micH.connect();
      await pumpEventQueue();
      expect(await micH.surface.enter(), isFalse);
      expect(micH.surface.lastRefusal, FloatRefusal.micDenied);
      expect(micH.micPort.statusCalls, greaterThanOrEqualTo(1));
      expect(micH.micPort.requestCalls, 0);
      await micH.dispose();

      // 3. Android 13+ notification permission refused -> notificationsDenied.
      final _SurfaceHarness notifH = _SurfaceHarness(
        notifInitial: OsPermissionProbe.denied,
        notifRequestAnswer: OsPermissionProbe.denied,
        caps: const FloatCapabilities(
          sdkInt: 33,
          overlaySupported: true,
          overlayGranted: true,
          notificationsGranted: false,
          running: false,
        ),
      );
      notifH.connect();
      await pumpEventQueue();
      expect(await notifH.surface.enter(), isFalse);
      expect(notifH.notifPort.requestCalls, 1);
      expect(notifH.surface.lastRefusal, FloatRefusal.notificationsDenied);
      await notifH.dispose();

      // 4. Overlay missing opens settings, then onAppResumed auto-starts once granted.
      final _SurfaceHarness overlayH = _SurfaceHarness(
        caps: const FloatCapabilities(
          sdkInt: 34,
          overlaySupported: true,
          overlayGranted: false,
          notificationsGranted: true,
          running: false,
        ),
      );
      overlayH.connect();
      await pumpEventQueue();
      expect(await overlayH.surface.enter(), isFalse);
      expect(overlayH.surface.lastRefusal, FloatRefusal.overlayDenied);
      expect(overlayH.platform.openOverlaySettingsCalls, 1);
      expect(overlayH.surface.active, isFalse);

      overlayH.platform.caps = const FloatCapabilities(
        sdkInt: 34,
        overlaySupported: true,
        overlayGranted: true,
        notificationsGranted: true,
        running: false,
      );
      expect(await overlayH.surface.onAppResumed(), isTrue);
      expect(overlayH.surface.active, isTrue);

      // closed from native sets active false without calling stop.
      overlayH.platform.emit(const FloatClosedEvent(FloatCloseReason.user));
      await pumpEventQueue();
      expect(overlayH.surface.active, isFalse);
      expect(overlayH.platform.stopCalls, 0);

      // exit() calls stop and clears active.
      expect(await overlayH.surface.enter(), isTrue);
      await overlayH.surface.exit();
      expect(overlayH.surface.active, isFalse);
      expect(overlayH.platform.stopCalls, 1);
      await overlayH.dispose();
    });

    test('press events are ignored when inactive and exit during awaiting pttDown leaves no recording', () async {
      final _PausableMicPort mic = _PausableMicPort(MicPermissionProbe.granted);
      final _SurfaceHarness h = _SurfaceHarness(micPortOverride: mic);
      h.connect();
      await pumpEventQueue();

      expect(h.surface.active, isFalse);
      expect(await h.surface.pressDown(), isFalse);
      expect(h.transport.emittedWhere(FlowMicEvents.audioStart), isEmpty,
          reason: 'inactive pressDown must start nothing');
      expect(h.recorder.started, isFalse);

      expect(await h.surface.enter(), isTrue);
      mic.statusCompleter = Completer<MicPermissionProbe>();
      final Future<bool> downFuture = h.surface.pressDown();
      await pumpEventQueue();
      final Future<void> exitFuture = h.surface.exit();
      mic.statusCompleter!.complete(MicPermissionProbe.granted);
      await Future.wait(<Future<void>>[downFuture, exitFuture]);

      expect(h.surface.active, isFalse);
      expect(h.session.fsm.session, isNot(SessionState.recording),
          reason: 'exit during awaiting pttDown must leave no recording running');
      expect(h.recorder.started, isFalse);
      await h.dispose();
    });

    test('stray pressUp and pressCancel never stop a main-screen, continuous, or recovery recording', () async {
      final _SurfaceHarness h = _SurfaceHarness();
      h.connect();
      await pumpEventQueue();
      expect(await h.surface.enter(), isTrue);

      // 1. Main-screen recording.
      expect(await h.controller.pttDown(), isTrue);
      expect(h.session.fsm.session, SessionState.recording);
      await h.surface.pressUp();
      expect(h.session.fsm.session, SessionState.recording,
          reason: 'stray bubble pressUp must not stop main-screen recording');
      await h.surface.pressCancel();
      expect(h.session.fsm.session, SessionState.recording,
          reason: 'stray bubble pressCancel must not cancel main-screen recording');
      await h.controller.pttCancel();

      // 2. Continuous (long) recording.
      h.session.beginContinuous(cap: const Duration(minutes: 10), onWarning: () {});
      expect(await h.controller.pttDown(), isTrue);
      await h.surface.pressUp();
      expect(h.session.continuous.isActive, isTrue);
      expect(h.session.fsm.session, SessionState.recording);
      await h.surface.pressCancel();
      expect(h.session.fsm.session, SessionState.recording);
      await h.controller.pttUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('', ms: 100));
      await pumpEventQueue();
      h.session.fsm.onJustDoneTimeout();

      // 3. Recovery pass.
      h.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'en');
      expect(h.session.recoveryOwnsSession, isTrue);
      expect(h.session.fsm.session, SessionState.recording);
      await h.surface.pressUp();
      expect(h.session.fsm.session, SessionState.recording);
      await h.surface.pressCancel();
      expect(h.session.fsm.session, SessionState.recording);
      h.session.endBackfill();
      h.session.fsm.onSttFinal();
      h.session.fsm.onJustDoneTimeout();
      await h.dispose();
    });

    test('translate/organize record-only delays settled status and 3s timer until compose finishes', () {
      fakeAsync((FakeAsync async) {
        final _SurfaceHarness h = _SurfaceHarness();
        h.connect();
        async.flushMicrotasks();

        h.controller.destination.toggle();
        expect(h.controller.destination.isRecordOnly, isTrue);
        h.controller.setMode(FlowMode.translate);
        async.flushMicrotasks();
        expect(h.surface.enter(), completion(isTrue));
        async.flushMicrotasks();

        unawaited(h.surface.pressDown());
        async.flushMicrotasks();
        unawaited(h.surface.pressUp());
        async.flushMicrotasks();
        h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('你好世界', ms: 700));
        async.flushMicrotasks();

        expect(h.controller.utteranceCompose.isRunning, isTrue);
        expect(h.platform.renders.any((FloatRenderState r) => r.phase == FloatRenderPhase.result), isFalse,
            reason: 'record-only translate must not emit result before compose finishes');
        expect(h.platform.renders.last.phase, FloatRenderPhase.working);

        final String reqId = (h.transport.emittedWhere(FlowMicEvents.composeStart).single.data as Map<String, Object?>)['request_id'] as String;
        h.transport.pushIncoming(FlowMicEvents.composeChunk, <String, Object?>{'request_id': reqId, 'delta': 'Hel'});
        async.flushMicrotasks();
        expect(h.platform.renders.last, FloatRenderState(
          phase: FloatRenderPhase.working, text: 'Hel', status: h.strings.pttProcessing, tone: FloatRenderTone.neutral,
        ));

        async.elapse(const Duration(seconds: 4));
        async.flushMicrotasks();
        expect(h.platform.renders.last.phase, FloatRenderPhase.working);

        h.transport.pushIncoming(FlowMicEvents.composeDone, <String, Object?>{'request_id': reqId, 'output_text': 'Hello world', 'task': 'translate'});
        async.flushMicrotasks();
        expect(h.platform.renders.last.phase, FloatRenderPhase.result);
        expect(h.platform.renders.last.text, 'Hello world');
        expect(h.platform.renders.last.tone, FloatRenderTone.ok);

        async.elapse(const Duration(seconds: 3));
        async.flushMicrotasks();
        expect(h.platform.renders.last, const FloatRenderState.idle());

        unawaited(h.dispose());
        async.flushMicrotasks();
      });
    });

    test('translate/organize PC delivery streams partial LLM output instead of raw transcript', () async {
      final _SurfaceHarness h = _SurfaceHarness();
      await h.connectPaired(pcName: 'Test PC');
      h.controller.setMode(FlowMode.translate);
      expect(await h.surface.enter(), isTrue);

      await h.surface.pressDown();
      await h.surface.pressUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('原句', ms: 600));
      await pumpEventQueue();

      final String reqId = (h.transport.emittedWhere(FlowMicEvents.composeStart).single.data as Map<String, Object?>)['request_id'] as String;
      h.transport.pushIncoming(FlowMicEvents.composeChunk, <String, Object?>{'request_id': reqId, 'delta': 'Streamed'});
      await pumpEventQueue();
      expect(h.platform.renders.last, FloatRenderState(
        phase: FloatRenderPhase.working, text: 'Streamed', status: h.strings.pttProcessing, tone: FloatRenderTone.neutral,
      ), reason: 'PC delivery translate must stream partial LLM text while working');

      h.transport.pushIncoming(FlowMicEvents.composeDone, <String, Object?>{'request_id': reqId, 'output_text': 'Streamed full', 'task': 'translate'});
      await pumpEventQueue();
      final Map<String, Object?> injectReq = h.transport.emittedWhere(FlowMicEvents.injectRequest).single.data as Map<String, Object?>;
      h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{'request_id': injectReq['request_id'], 'ok': true, 'mode': 'sendinput'});
      await pumpEventQueue();
      expect(h.platform.renders.last.phase, FloatRenderPhase.result);
      expect(h.platform.renders.last.text, 'Streamed full');
      await h.dispose();
    });

    test('thrown openOverlaySettings does not leave awaitingOverlayResume stuck and re-entrant enter clears stale refusal', () async {
      final _SurfaceHarness h = _SurfaceHarness(caps: const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: false, notificationsGranted: true, running: false,
      ));
      h.connect();
      await pumpEventQueue();
      h.platform.throwOnOpenOverlaySettings = true;
      await expectLater(h.surface.enter(), throwsStateError);
      expect(h.surface.awaitingOverlayResume, isFalse,
          reason: 'thrown openOverlaySettings must not leave awaitingOverlayResume stuck');
      expect(await h.surface.onAppResumed(), isFalse);

      h.platform.throwOnOpenOverlaySettings = false;
      expect(await h.surface.enter(), isFalse);
      expect(h.surface.lastRefusal, FloatRefusal.overlayDenied);

      h.platform.capabilitiesCompleter = Completer<FloatCapabilities>();
      final Future<bool> first = h.surface.enter();
      expect(await h.surface.enter(), isFalse);
      expect(h.surface.lastRefusal, isNull,
          reason: 're-entrant enter must clear stale lastRefusal immediately');
      h.platform.capabilitiesCompleter!.complete(const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: true, notificationsGranted: true, running: false,
      ));
      expect(await first, isTrue);
      await h.dispose();
    });

    test('empty transcript and silent tail exit working at justDone without 1.5s wait and record-only omits PC name', () async {
      final _SurfaceHarness h = _SurfaceHarness(
        stateMachine: FlowmicStateMachine(), // real 1500ms justDoneDuration
      );
      await h.connectPaired(pcName: 'Test PC');
      expect(await h.surface.enter(), isTrue);

      // 1. Empty transcript enters justDone immediately -> stall error, not working.
      await h.surface.pressDown();
      await h.surface.pressUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('', ms: 200));
      await pumpEventQueue();
      expect(h.session.fsm.session, SessionState.justDone);
      expect(h.platform.renders.last.phase, FloatRenderPhase.result,
          reason: 'empty transcript must show stall error at justDone without waiting 1.5s');
      expect(h.platform.renders.last.tone, FloatRenderTone.error);
      expect(h.platform.renders.last.status,
          h.strings.sttStallBannerMessage(const SttStall(SttStallReason.emptyTranscript)));

      // 2. Silent terminal tail after soft segment -> idle immediately at justDone.
      h.session.fsm.onJustDoneTimeout();
      await h.surface.pressDown();
      h.transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'first span', 'confidence': 0.9, 'language': 'en', 'segment_idx': 0,
      });
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('first span', segment: true));
      await pumpEventQueue();
      await h.surface.pressUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('', idx: 1, ms: 100));
      await pumpEventQueue();
      expect(h.session.fsm.session, SessionState.justDone);
      expect(h.platform.renders.last, const FloatRenderState.idle(),
          reason: 'silent tail must leave working at justDone without 1.5s delay');

      // 3. Record-Only utterance on a paired PC must not name the PC.
      h.session.fsm.onJustDoneTimeout();
      h.controller.destination.toggle();
      expect(h.controller.destination.isRecordOnly, isTrue);
      await h.surface.pressDown();
      await h.surface.pressUp();
      h.transport.pushIncoming(FlowMicEvents.sttFinal, _sttFinal('kept on phone', ms: 500));
      await pumpEventQueue();
      final String notedLabel = deliveryFaceMeta(DeliveryFace.noted, h.strings).label;
      expect(h.platform.renders.last, FloatRenderState(
        phase: FloatRenderPhase.result, text: 'kept on phone', status: notedLabel, tone: FloatRenderTone.ok,
      ));
      expect(h.platform.renders.last.status, isNot(contains('Test PC')));

      await h.dispose();
    });
  });
}
