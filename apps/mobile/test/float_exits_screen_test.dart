import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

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
import 'package:flowmic/src/ui/app_lifecycle_bridge.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';

import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';
import 'support/mic_permission_fakes.dart';

class _ScreenFloatPlatform extends FloatBubblePlatform {
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

  FloatCapabilities caps = const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );
  Completer<FloatCapabilities>? capabilitiesCompleter;
  Completer<FloatStartResult>? startCompleter;
  Future<void> Function()? onOpenOverlaySettings;
  Future<FloatStartResult> Function(FloatStartConfig)? onStart;

  int startCalls = 0;
  int stopCalls = 0;
  final List<FloatRenderState> renders = <FloatRenderState>[];

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  @override
  Future<FloatCapabilities> capabilities() async {
    final Completer<FloatCapabilities>? c = capabilitiesCompleter;
    if (c != null) return c.future;
    return caps;
  }

  @override
  Future<void> openOverlaySettings() async {
    final Future<void> Function()? cb = onOpenOverlaySettings;
    if (cb != null) await cb();
  }

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    startCalls++;
    final Future<FloatStartResult> Function(FloatStartConfig)? cb = onStart;
    if (cb != null) return cb(config);
    final Completer<FloatStartResult>? c = startCompleter;
    if (c != null) return c.future;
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

class _ScreenNotifPort implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;

  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;

  @override
  Future<void> openSettings() async {}
}

const Key _rootListKey = Key('test.secondPass.rootList');
const String _demoQuery =
    'endpoint=wss://relay.flowmic.app&code=4831&channel=saas&pcid=930582147&v=1';
const String _demoLink = 'https://flowmic.app/go/demo?$_demoQuery';

class _ScreenRig {
  _ScreenRig._({
    required this.appSettings,
    required this.platform,
    required this.transport,
    required this.session,
    required this.store,
    required this.controller,
    required this.surface,
    required this.coordinator,
  });

  static Future<_ScreenRig> create({
    bool withFloat = true,
    bool pairSession = true,
    bool cloud = false,
    bool ephemeral = false,
    Duration sessionLostAfter = const Duration(milliseconds: 30),
  }) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    appSettings.setLocale(AppLocale.en);

    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      micPermission: MicPermissionFlow(
        port: FakeMicPermissionPort(MicPermissionProbe.granted),
        asked: InMemoryMicAskedStore(),
      ),
    );
    session.healthReader = (Uri _, Duration _) async => HealthReading.offline;
    if (pairSession) {
      transport.connectSucceeds = true;
      transport.ackQueue.add(<String, Object?>{
        'ok': true,
        'token': 'tok-screen-0000000000000000000000',
        'pc_name': cloud ? '' : 'Study PC',
        'pc_instance_id': 'inst-screen-2',
        'pc_id': 'pc-screen-2',
        'pc_machine_uid': cloud ? null : 'mach-screen-2',
      });
      await session.pair(
        ephemeral
            ? PairEntry.parse(_demoLink)
            : cloud
            ? PairEntry.cloud(endpoint: 'https://relay.flowmic.app')
            : PairEntry.parse('1234'),
        endpoint: (ephemeral || cloud)
            ? 'https://relay.flowmic.app'
            : 'ws://192.0.2.5:41879',
        jwt: cloud ? 'jwt-screen-1' : null,
      );
      transport.connectSucceeds = false;
    } else {
      giveSessionAPairedIdentity(session);
    }
    final TimelineStore store = newTestStore(owner: SessionOwnerProbe(session));
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: DestinationController(fixedRecordOnly: cloud),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      appSettings: appSettings,
      sessionLostAfter: sessionLostAfter,
    );
    final _ScreenFloatPlatform platform = _ScreenFloatPlatform();
    final FloatSurface? surface = withFloat
        ? FloatSurface(
            controller: controller,
            platform: platform,
            notificationPermission: _ScreenNotifPort(),
          )
        : null;
    final FloatLifecycleCoordinator coordinator = FloatLifecycleCoordinator(
      pauseCapture: session.pauseCapture,
      resumeCapture: session.resumeCapture,
      onForegroundResumed: surface?.onAppResumed,
    );
    if (surface != null) {
      coordinator.bindFloatSurface(surface);
    }
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    return _ScreenRig._(
      appSettings: appSettings,
      platform: platform,
      transport: transport,
      session: session,
      store: store,
      controller: controller,
      surface: surface,
      coordinator: coordinator,
    );
  }

  final AppSettingsController appSettings;
  final _ScreenFloatPlatform platform;
  final FakeSocketTransport transport;
  final PttSession session;
  final TimelineStore store;
  final ChatController controller;
  final FloatSurface? surface;
  final FloatLifecycleCoordinator coordinator;

  void cleanupTimersSync() {
    session.debugStopIdlePresencePoll();
    debugCancelBannerAutoHideTimers(controller);
  }

  Future<void> dispose() async {
    cleanupTimersSync();
    coordinator.dispose();
    surface?.dispose();
    await platform.dispose();
    await controller.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
    appSettings.dispose();
  }
}

Future<void> _pushChatScreen(WidgetTester tester, _ScreenRig rig) async {
  tester.view.physicalSize = const Size(800, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  await tester.pumpWidget(
    AppLifecycleBridge(
      key: ObjectKey(rig),
      onBackground: rig.coordinator.onAppBackground,
      onForeground: rig.coordinator.onAppForeground,
      child: MaterialApp(
        home: Builder(
          builder: (BuildContext context) => Scaffold(
            key: _rootListKey,
            body: TextButton(
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => ChatFlowPage(
                    controller: rig.controller,
                    appSettings: rig.appSettings,
                    isCloudInstance: rig.controller.noPcTarget,
                    floatSurface: rig.surface,
                  ),
                ),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
  expect(find.byType(ChatFlowPage), findsOneWidget);
}

Future<void> _losePastGiveUpInScreen(WidgetTester tester, _ScreenRig rig) async {
  await tester.runAsync(() async {
    rig.transport.pushStatus(SocketStatus.disconnected);
    await Future<void>.delayed(const Duration(milliseconds: 60));
    for (int i = 0; i < kLinkRetryBudget; i++) {
      rig.transport.pushStatus(SocketStatus.connecting);
      await pumpEventQueue();
      rig.transport.pushStatus(SocketStatus.disconnected);
      await pumpEventQueue();
    }
  });
  await tester.pump();
  await tester.pump();
}

/// Pumps across the SnackBar queue timeline and records every distinct SnackBar
/// widget shown along with its rendered text.
Future<List<String>> _collectShownSnackBars(WidgetTester tester) async {
  final Set<SnackBar> seen = Set<SnackBar>.identity();
  final List<String> messages = <String>[];

  void recordVisible() {
    for (final Element el in tester.elementList(find.byType(SnackBar))) {
      final SnackBar bar = el.widget as SnackBar;
      if (seen.add(bar)) {
        final Widget content = bar.content;
        messages.add(content is Text ? (content.data ?? '') : '');
      }
    }
  }

  for (int i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 50));
    recordVisible();
  }
  for (int i = 0; i < 16; i++) {
    await tester.pump(const Duration(milliseconds: 500));
    recordVisible();
  }
  await tester.pumpAndSettle();
  recordVisible();
  await tester.pump(Duration.zero);
  await tester.runAsync(() => pumpEventQueue());
  await tester.pump(Duration.zero);
  return messages;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  final AppStrings strings = AppStrings.of(AppLocale.en);

  group('P1 + P5: non-bubble mounted ChatFlowPage exits match pre-ddab25e36', () {
    testWidgets('network sessionLost pops with sessionLostToast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await _losePastGiveUpInScreen(tester, rig);

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('ephemeral session lost pops with ephemeralSessionEnded', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false, ephemeral: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(bars, <String>[strings.ephemeralSessionEnded]);
      rig.cleanupTimersSync();
    });

    testWidgets('login expired (auth:expired) without bubble pops with sessionLostToast (never loginError)', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        bars,
        <String>[strings.sessionLostToast],
        reason: 'P1: non-bubble users must still get sessionLostToast, not loginError',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('cloud AUTH_TOKEN_INVALID without bubble pops with sessionLostToast (never pairError)', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.session.reconnect.lagWindow.close();
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'https://relay.flowmic.app',
            channel: 'saas',
          ),
        );
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        bars,
        <String>[strings.sessionLostToast],
        reason: 'P1/Finding 3: cloud AUTH_TOKEN_INVALID must never show PC pairError',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('computer taken (PC_BUSY) without bubble pops with capsuleTakenNotice', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'PC_BUSY', 'retryable': true});
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'ws://192.0.2.5:41879',
          ),
        );
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(bars, <String>[strings.capsuleTakenNotice]);
      rig.cleanupTimersSync();
    });

    testWidgets('computer released (mobile:released) without bubble pops with pcReleasedNotice', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
          'retry_after_ms': 60000,
          'revoked': false,
        });
        rig.transport.pushStatus(SocketStatus.disconnected);
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(bars, <String>[strings.pcReleasedNotice(60)]);
      rig.cleanupTimersSync();
    });
  });

  group('P2 + P5: PC_BUSY and mobile:released exits WITH floating button active', () {
    testWidgets('PC_BUSY while bubble is active exits ChatFlowPage, closes bubble, and emits 1 message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await tester.pump();
      expect(rig.surface!.active, isTrue);
      expect(rig.controller.isLinkWatched, isTrue);

      await tester.runAsync(() async {
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'PC_BUSY', 'retryable': true});
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'ws://192.0.2.5:41879',
          ),
        );
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        rig.surface!.active,
        isFalse,
        reason: 'P2(a): bubble must close when ChatFlowPage exits on PC_BUSY',
      );
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(rig.controller.isLinkWatched, isFalse);
      expect(bars, <String>[strings.capsuleTakenNotice]);
      rig.cleanupTimersSync();
    });

    testWidgets('PC_BUSY with sessionLost held by D1 exits cleanly, closes bubble, stops ladder, and emits NO spurious sessionLostToast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await tester.pump();

      // Deliver PC_BUSY (latching _capsuleTakenHandled and queuing post-frame pop),
      // then lose the link past give-up while sessionLost == true and call
      // surface.exit() before pumping the frame so controller.notifyUi() runs
      // with both sessionLost and _capsuleTakenHandled active.
      await tester.runAsync(() async {
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'PC_BUSY', 'retryable': true});
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'ws://192.0.2.5:41879',
          ),
        );
        rig.transport.connectSucceeds = false;
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 60));
        for (int i = 0; i < kLinkRetryBudget; i++) {
          rig.transport.pushStatus(SocketStatus.connecting);
          await pumpEventQueue();
          rig.transport.pushStatus(SocketStatus.disconnected);
          await pumpEventQueue();
        }
        expect(rig.controller.sessionLost, isTrue);
        expect(rig.controller.linkRetry.ladderHeld, isTrue);
        expect(rig.session.reconnect.isRunning, isTrue);
        await rig.surface!.exit();
      });

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(rig.surface!.active, isFalse);
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.controller.linkRetry.ladderHeld, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(
        bars,
        <String>[strings.capsuleTakenNotice],
        reason: 'P2(b): no spurious sessionLostToast after capsuleTakenNotice',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('mobile:released while bubble is active exits ChatFlowPage, closes bubble, stops ladder, and emits 1 message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await tester.pump();

      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
          'retry_after_ms': 60000,
          'revoked': false,
        });
        rig.transport.pushStatus(SocketStatus.disconnected);
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        rig.surface!.active,
        isFalse,
        reason: 'P2(a): bubble must close when ChatFlowPage exits on mobile:released',
      );
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(bars, <String>[strings.pcReleasedNotice(60)]);
      rig.cleanupTimersSync();
    });

    testWidgets('mobile:released after sessionLost was held by D1 closes bubble and emits NO spurious sessionLostToast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await _losePastGiveUpInScreen(tester, rig);
      expect(rig.controller.sessionLost, isTrue);

      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
          'retry_after_ms': 60000,
          'revoked': false,
        });
        rig.transport.pushStatus(SocketStatus.disconnected);
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(rig.surface!.active, isFalse);
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(
        bars,
        <String>[strings.pcReleasedNotice(60)],
        reason: 'P2(b): no spurious sessionLostToast after pcReleasedNotice',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('P2(b): controller notify after pcReleasedHandled and before post-frame pop emits NO spurious sessionLostToast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await _losePastGiveUpInScreen(tester, rig);
      expect(rig.controller.sessionLost, isTrue);

      // mobile:released arrives and latches _pcReleasedHandled with a queued
      // post-frame pop. Before the frame renders, closing the floating button
      // notifies the controller while the page is still mounted.
      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.mobileReleased, const <String, Object?>{
          'retry_after_ms': 60000,
          'revoked': false,
        });
        rig.transport.pushStatus(SocketStatus.disconnected);
        await rig.surface!.exit();
      });

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(rig.surface!.active, isFalse);
      expect(rig.controller.isLinkWatched, isFalse);
      expect(
        bars,
        <String>[strings.pcReleasedNotice(60)],
        reason: 'P2(b): once pcReleasedHandled is latched, closing the float before pop must not queue sessionLostToast',
      );
      rig.cleanupTimersSync();
    });
  });

  group('P3 + P5: auth expiry/rejection while bubble active shows at most ONE message', () {
    testWidgets('auth:expired with sessionLost ALREADY true closes bubble, releases held ladder, stops dial, and shows ONE message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await _losePastGiveUpInScreen(tester, rig);
      expect(rig.controller.sessionLost, isTrue);
      expect(rig.controller.linkRetry.ladderHeld, isTrue);
      expect(rig.session.reconnect.isRunning, isTrue);

      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
      });

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.controller.linkRetry.ladderHeld, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        bars,
        <String>[strings.sessionLostToast],
        reason: 'P3: user must receive at most one message when auth expires with sessionLost already true',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('auth:expired with sessionLost NOT yet true closes bubble, stops dial, and shows ONE message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await tester.pump();
      expect(rig.controller.sessionLost, isFalse);

      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(find.byKey(_rootListKey), findsOneWidget);
      expect(
        bars,
        <String>[strings.sessionLostToast],
        reason: 'P3: user must receive at most one message when auth expires before sessionLost',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('AUTH_TOKEN_INVALID rejection while bubble active closes bubble, stops dial, and shows ONE message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await tester.pump();

      await tester.runAsync(() async {
        rig.session.reconnect.lagWindow.close();
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'https://relay.flowmic.app',
            channel: 'saas',
          ),
        );
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.session.reconnect.isRunning, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(
        bars,
        <String>[strings.sessionLostToast],
        reason: 'P3: rejected reconnect while bubble active must yield one message',
      );
      rig.cleanupTimersSync();
    });

    testWidgets('AUTH_TOKEN_INVALID on reconnect with sessionLost ALREADY true closes bubble, clears isLinkWatched, stops further dials, and yields ONE message', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isTrue);
      });
      await _losePastGiveUpInScreen(tester, rig);
      expect(rig.controller.sessionLost, isTrue);
      expect(rig.controller.linkRetry.ladderHeld, isTrue);
      expect(rig.session.reconnect.isRunning, isTrue);

      await tester.runAsync(() async {
        rig.session.reconnect.lagWindow.close();
        rig.transport.connectSucceeds = false;
        rig.transport.setLastConnectError('AUTH_TOKEN_INVALID');
        final int callsBefore = rig.transport.connectCalls;
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'https://relay.flowmic.app',
            channel: 'saas',
          ),
        );
        await pumpEventQueue();
        expect(rig.surface!.active, isFalse);
        expect(rig.controller.isLinkWatched, isFalse);
        expect(rig.controller.linkRetry.ladderHeld, isFalse);
        await Future<void>.delayed(const Duration(milliseconds: 1100));
        expect(
          rig.transport.connectCalls,
          callsBefore + 1,
          reason: 'Q1: no further dial attempt after invalid-token rejection',
        );
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.controller.isLinkWatched, isFalse);
      expect(rig.controller.linkRetry.ladderHeld, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('Q1: non-button AUTH_TOKEN_INVALID ack keeps reconnect.isRunning untouched until disconnect and makes no further dial', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: false, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.session.reconnect.lagWindow.close();
        rig.transport.connectSucceeds = true;
        rig.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        final int callsBefore = rig.transport.connectCalls;
        await rig.session.resumePairing(
          const MobileSession(
            token: 'tok-screen-0000000000000000000000',
            endpoint: 'https://relay.flowmic.app',
            channel: 'saas',
          ),
        );
        expect(
          rig.session.reconnect.isRunning,
          isTrue,
          reason: 'Q1: non-button users keep 4b68c9919 behavior until disconnect',
        );
        rig.transport.pushStatus(SocketStatus.disconnected);
        await Future<void>.delayed(const Duration(milliseconds: 1100));
        expect(rig.transport.connectCalls, callsBefore + 1);
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });
  });

  group('Q5: login invalid mid-enter or waiting for overlay return shows exactly ONE message on screen', () {
    testWidgets('auth:expired mid-enter() during capabilities() abandons entry and shows 1 exit toast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.platform.capabilitiesCompleter = Completer<FloatCapabilities>();
        final Future<bool> enterF = rig.surface!.enter();
        await pumpEventQueue();
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
        rig.platform.capabilitiesCompleter!.complete(rig.platform.caps);
        expect(await enterF, isFalse);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.platform.startCalls, 0);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('auth:expired mid-enter() during start() stops native bubble and shows 1 exit toast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        rig.platform.startCompleter = Completer<FloatStartResult>();
        final Future<bool> enterF = rig.surface!.enter();
        await pumpEventQueue();
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
        rig.platform.startCompleter!.complete(const FloatStartResult.ok());
        expect(await enterF, isFalse);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.active, isFalse);
      expect(rig.platform.stopCalls, greaterThanOrEqualTo(1));
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('auth:expired during openOverlaySettings() clears resume flag and shows 1 exit toast', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      rig.platform.caps = const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: false, notificationsGranted: true, running: false,
      );
      rig.platform.onOpenOverlaySettings = () async {
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await pumpEventQueue();
      };
      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isFalse);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.awaitingOverlayResume, isFalse);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('auth:expired while awaitingOverlayResume shows 1 exit toast and never starts on resume', (WidgetTester tester) async {
      late _ScreenRig rig;
      await tester.runAsync(() async {
        rig = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig.dispose));

      rig.platform.caps = const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: false, notificationsGranted: true, running: false,
      );
      await _pushChatScreen(tester, rig);
      await tester.runAsync(() async {
        expect(await rig.surface!.enter(), isFalse);
      });
      await tester.pump();
      expect(await _collectShownSnackBars(tester), <String>[strings.floatRefusalOverlay]);
      expect(rig.surface!.awaitingOverlayResume, isTrue);

      await tester.runAsync(() async {
        rig.transport.pushIncoming(FlowMicEvents.authExpired, const <String, Object?>{});
        await Future<void>.delayed(const Duration(milliseconds: 60));
        rig.platform.caps = const FloatCapabilities(
          sdkInt: 34, overlaySupported: true, overlayGranted: true, notificationsGranted: true, running: false,
        );
        expect(await rig.surface!.onAppResumed(), isFalse);
      });
      await tester.pump();
      await tester.pump();

      final List<String> bars = await _collectShownSnackBars(tester);
      expect(rig.surface!.awaitingOverlayResume, isFalse);
      expect(rig.platform.startCalls, 0);
      expect(find.byType(ChatFlowPage), findsNothing);
      expect(bars, <String>[strings.sessionLostToast]);
      rig.cleanupTimersSync();
    });

    testWidgets('disconnecting AUTH_TOKEN_INVALID mid-enter() and while awaitingOverlayResume shows 1 exit toast', (WidgetTester tester) async {
      // Mid-enter().
      late _ScreenRig rig1;
      await tester.runAsync(() async {
        rig1 = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig1.dispose));
      await _pushChatScreen(tester, rig1);
      await tester.runAsync(() async {
        rig1.platform.onStart = (_) async {
          rig1.session.reconnect.lagWindow.close();
          rig1.transport.connectSucceeds = false;
          rig1.transport.setLastConnectError('AUTH_TOKEN_INVALID');
          await rig1.session.resumePairing(
            const MobileSession(token: 'tok-screen-0000000000000000000000', endpoint: 'https://relay.flowmic.app', channel: 'saas'),
          );
          return const FloatStartResult.ok();
        };
        expect(await rig1.surface!.enter(), isFalse);
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();
      expect(await _collectShownSnackBars(tester), <String>[strings.sessionLostToast]);
      expect(find.byType(ChatFlowPage), findsNothing);
      rig1.cleanupTimersSync();

      // While awaitingOverlayResume.
      late _ScreenRig rig2;
      await tester.runAsync(() async {
        rig2 = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig2.dispose));
      rig2.platform.caps = const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: false, notificationsGranted: true, running: false,
      );
      await _pushChatScreen(tester, rig2);
      await tester.runAsync(() async {
        expect(await rig2.surface!.enter(), isFalse);
      });
      await tester.pump();
      expect(await _collectShownSnackBars(tester), <String>[strings.floatRefusalOverlay]);
      await tester.runAsync(() async {
        rig2.session.reconnect.lagWindow.close();
        rig2.transport.connectSucceeds = false;
        rig2.transport.setLastConnectError('AUTH_TOKEN_INVALID');
        await rig2.session.resumePairing(
          const MobileSession(token: 'tok-screen-0000000000000000000000', endpoint: 'https://relay.flowmic.app', channel: 'saas'),
        );
        await Future<void>.delayed(const Duration(milliseconds: 60));
      });
      await tester.pump();
      await tester.pump();
      expect(rig2.surface!.awaitingOverlayResume, isFalse);
      expect(await _collectShownSnackBars(tester), <String>[strings.sessionLostToast]);
      expect(find.byType(ChatFlowPage), findsNothing);
      rig2.cleanupTimersSync();
    });

    testWidgets('non-disconnecting ack AUTH_TOKEN_INVALID mid-enter(), awaitingOverlayResume, and active shows 1 button refusal', (WidgetTester tester) async {
      // 1. Mid-enter() during start() while socket stays connected.
      late _ScreenRig rig1;
      await tester.runAsync(() async {
        rig1 = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig1.dispose));
      await _pushChatScreen(tester, rig1);
      await tester.runAsync(() async {
        rig1.platform.onStart = (_) async {
          rig1.session.reconnect.lagWindow.close();
          rig1.transport.connectSucceeds = true;
          rig1.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
          await rig1.session.resumePairing(
            const MobileSession(token: 'tok-screen-0000000000000000000000', endpoint: 'https://relay.flowmic.app', channel: 'saas'),
          );
          return const FloatStartResult.ok();
        };
        expect(await rig1.surface!.enter(), isFalse);
      });
      await tester.pump();
      expect(find.byType(ChatFlowPage), findsOneWidget);
      expect(await _collectShownSnackBars(tester), <String>[strings.cloudError('AUTH_TOKEN_INVALID')]);
      rig1.cleanupTimersSync();

      // 2. While awaitingOverlayResume on connected socket.
      late _ScreenRig rig2;
      await tester.runAsync(() async {
        rig2 = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig2.dispose));
      rig2.platform.caps = const FloatCapabilities(
        sdkInt: 34, overlaySupported: true, overlayGranted: false, notificationsGranted: true, running: false,
      );
      await _pushChatScreen(tester, rig2);
      await tester.runAsync(() async {
        expect(await rig2.surface!.enter(), isFalse);
      });
      await tester.pump();
      expect(await _collectShownSnackBars(tester), <String>[strings.floatRefusalOverlay]);
      await tester.runAsync(() async {
        rig2.session.reconnect.lagWindow.close();
        rig2.transport.connectSucceeds = true;
        rig2.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        await rig2.session.resumePairing(
          const MobileSession(token: 'tok-screen-0000000000000000000000', endpoint: 'https://relay.flowmic.app', channel: 'saas'),
        );
        await pumpEventQueue();
      });
      await tester.pump();
      expect(find.byType(ChatFlowPage), findsOneWidget);
      expect(await _collectShownSnackBars(tester), <String>[strings.cloudError('AUTH_TOKEN_INVALID')]);
      rig2.cleanupTimersSync();

      // 3. While active on connected socket (no disconnect).
      late _ScreenRig rig3;
      await tester.runAsync(() async {
        rig3 = await _ScreenRig.create(withFloat: true, cloud: true);
      });
      addTearDown(() => tester.runAsync(rig3.dispose));
      await _pushChatScreen(tester, rig3);
      await tester.runAsync(() async {
        expect(await rig3.surface!.enter(), isTrue);
        rig3.session.reconnect.lagWindow.close();
        rig3.transport.connectSucceeds = true;
        rig3.transport.ackQueue.add(<String, Object?>{'error': 'AUTH_TOKEN_INVALID'});
        await rig3.session.resumePairing(
          const MobileSession(token: 'tok-screen-0000000000000000000000', endpoint: 'https://relay.flowmic.app', channel: 'saas'),
        );
        await pumpEventQueue();
      });
      await tester.pump();
      expect(rig3.surface!.active, isFalse);
      expect(find.byType(ChatFlowPage), findsOneWidget);
      expect(await _collectShownSnackBars(tester), <String>[strings.cloudError('AUTH_TOKEN_INVALID')]);
      rig3.cleanupTimersSync();
    });
  });
}
