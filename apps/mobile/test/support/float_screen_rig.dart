// The chat screen with the floating button, over a fake native side. Shared by
// the tests of what the button says when it cannot appear.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_lifecycle_coordinator.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/mic_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show PairEntry;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/app_lifecycle_bridge.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';

import 'article_rig.dart' show SessionOwnerProbe;
import 'di.dart';
import 'fakes.dart';
import 'mic_permission_fakes.dart';

class ScreenFakeFloatPlatform extends FloatBubblePlatform {
  ScreenFakeFloatPlatform(this.caps);

  FloatCapabilities caps;
  int openOverlaySettingsCalls = 0;
  int startCalls = 0;
  int stopCalls = 0;
  Completer<FloatCapabilities>? capabilitiesCompleter;
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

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
    openOverlaySettingsCalls++;
  }

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async {
    startCalls++;
    return const FloatStartResult.ok();
  }

  @override
  Future<void> stop() async {
    stopCalls++;
  }

  @override
  Future<void> render(FloatRenderState state) async {}

  @override
  Future<void> dispose() async {
    await _events.close();
  }
}

class GrantedNotifPort implements OsPermissionPort {
  @override
  Future<OsPermissionProbe> status() async => OsPermissionProbe.granted;

  @override
  Future<OsPermissionProbe> request() async => OsPermissionProbe.granted;

  int openSettingsCalls = 0;

  @override
  Future<void> openSettings() async {
    openSettingsCalls++;
  }
}

class FloatScreenRig {
  FloatScreenRig._({
    required this.notificationPort,
    required this.appSettings,
    required this.platform,
    required this.micPort,
    required this.transport,
    required this.session,
    required this.store,
    required this.controller,
    required this.surface,
    required this.coordinator,
  });

  static Future<FloatScreenRig> create({
    required FloatCapabilities caps,
    Duration sessionLostAfter = ChatController.kSessionLostAfter,
    bool pairSession = false,
    Duration reconnectWait = kFloatReconnectWait,
  }) async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    appSettings.setLocale(AppLocale.en);

    final FakeMicPermissionPort micPort = FakeMicPermissionPort(
      MicPermissionProbe.granted,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      micPermission: MicPermissionFlow(
        port: micPort,
        asked: InMemoryMicAskedStore(),
      ),
    );
    if (pairSession) {
      transport.connectSucceeds = true;
      transport.ackQueue.add(<String, Object?>{
        'token': 'tok-float-screen-00000000000000000',
        'pc_name': 'Study PC',
        'pc_instance_id': 'inst-screen-1',
      });
      await session.pair(
        PairEntry.parse('1234'),
        endpoint: 'ws://192.0.2.5:41879',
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
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      appSettings: appSettings,
      sessionLostAfter: sessionLostAfter,
    );
    final ScreenFakeFloatPlatform platform = ScreenFakeFloatPlatform(caps);
    final GrantedNotifPort notificationPort = GrantedNotifPort();
    final FloatSurface surface = FloatSurface(
      controller: controller,
      platform: platform,
      notificationPermission: notificationPort,
      reconnectWait: reconnectWait,
    );
    late final FloatScreenRig rig;
    final FloatLifecycleCoordinator coordinator = FloatLifecycleCoordinator(
      pauseCapture: session.pauseCapture,
      resumeCapture: () async {
        final Completer<void>? gate = rig.resumeCaptureGate;
        if (gate != null) await gate.future;
        await session.resumeCapture();
      },
      onForegroundResumed: surface.onAppResumed,
    )..bindFloatSurface(surface);
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    rig = FloatScreenRig._(
      notificationPort: notificationPort,
      appSettings: appSettings,
      platform: platform,
      micPort: micPort,
      transport: transport,
      session: session,
      store: store,
      controller: controller,
      surface: surface,
      coordinator: coordinator,
    );
    return rig;
  }

  final GrantedNotifPort notificationPort;
  final AppSettingsController appSettings;
  final ScreenFakeFloatPlatform platform;
  final FakeMicPermissionPort micPort;
  final FakeSocketTransport transport;
  final PttSession session;
  final TimelineStore store;
  final ChatController controller;
  final FloatSurface surface;
  final FloatLifecycleCoordinator coordinator;
  Completer<void>? resumeCaptureGate;

  Future<void> dispose() async {
    coordinator.dispose();
    surface.dispose();
    await platform.dispose();
    await controller.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
    appSettings.dispose();
  }
}

Future<void> mountFloatChatScreen(WidgetTester tester, FloatScreenRig rig) async {
  tester.view.physicalSize = const Size(800, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    AppLifecycleBridge(
      onBackground: rig.coordinator.onAppBackground,
      onForeground: rig.coordinator.onAppForeground,
      child: MaterialApp(
        home: ChatFlowPage(
          controller: rig.controller,
          appSettings: rig.appSettings,
          floatSurface: rig.surface,
        ),
      ),
    ),
  );
  await tester.runAsync(() => pumpEventQueue());
  await tester.pump();
}
