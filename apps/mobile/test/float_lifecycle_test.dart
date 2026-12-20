import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/float/float_lifecycle_coordinator.dart';
import 'package:flowmic/src/float/float_surface.dart';
import 'package:flowmic/src/mcp/mcp_channel.dart';
import 'package:flowmic/src/mcp/mcp_secrets.dart';
import 'package:flowmic/src/mcp/mcp_service.dart';
import 'package:flowmic/src/permission/os_permission.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_sqlite.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/app_lifecycle_bridge.dart';
import 'package:flowmic/src/ui/app_lifecycle_edges.dart';

import 'mcp_client_test.dart' show ReplayTransport;
import 'support/article_rig.dart' show SessionOwnerProbe;
import 'support/di.dart';
import 'support/fakes.dart';

class _FakeFloatPlatform extends FloatBubblePlatform {
  final StreamController<FloatBubbleEvent> _events =
      StreamController<FloatBubbleEvent>.broadcast();

  Future<FloatStartResult> Function(FloatStartConfig config)? onStart;

  @override
  Stream<FloatBubbleEvent> get events => _events.stream;

  void emit(FloatBubbleEvent event) => _events.add(event);

  @override
  Future<FloatCapabilities> capabilities() async => const FloatCapabilities(
    sdkInt: 34,
    overlaySupported: true,
    overlayGranted: true,
    notificationsGranted: true,
    running: false,
  );

  @override
  Future<void> openOverlaySettings() async {}

  @override
  Future<FloatStartResult> start(FloatStartConfig config) async =>
      onStart != null ? onStart!(config) : const FloatStartResult.ok();

  @override
  Future<void> stop() async {}

  @override
  Future<void> render(FloatRenderState state) async {}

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

class _LifecycleRig {
  _LifecycleRig() {
    transport = FakeSocketTransport();
    recorder = FakeAudioRecorder();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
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
    platform = _FakeFloatPlatform();
    surface = FloatSurface(
      controller: controller,
      platform: platform,
      notificationPermission: _GrantedNotifPort(),
    );
    coordinator = FloatLifecycleCoordinator(
      pauseCapture: () => onAppBackground(session),
      resumeCapture: session.resumeCapture,
      onForegroundResumed: surface.onAppResumed,
    )..bindFloatSurface(surface);
    transport.pushStatus(SocketStatus.connected);
  }

  late final FakeSocketTransport transport;
  late final FakeAudioRecorder recorder;
  late final PttSession session;
  late final TimelineStore store;
  late final ChatController controller;
  late final _FakeFloatPlatform platform;
  late final FloatSurface surface;
  late final FloatLifecycleCoordinator coordinator;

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
  group('FloatLifecycleCoordinator + real PttSession', () {
    testWidgets(
      'bubble active skips background pause and paired return skips resume',
      (WidgetTester tester) async {
        late _LifecycleRig rig;
        await tester.runAsync(() async {
          rig = _LifecycleRig();
          await pumpEventQueue();
          expect(await rig.surface.enter(), isTrue);
        });
        addTearDown(() => tester.runAsync(rig.dispose));

        await tester.pumpWidget(
          AppLifecycleBridge(
            onBackground: rig.coordinator.onAppBackground,
            onForeground: rig.coordinator.onAppForeground,
            child: const SizedBox.shrink(),
          ),
        );

        await tester.runAsync(() async {
          tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
          await pumpEventQueue();
          await rig.coordinator.settled;
        });

        // REVERSE CONTROL: removing `&& !_bubbleActive` from
        // FloatLifecycleCoordinator.shouldBePaused fails this assertion because
        // backgrounding with an active bubble sends audioPause to the PC.
        expect(
          rig.transport.emittedWhere(FlowMicEvents.audioPause),
          isEmpty,
          reason: 'computer must NOT receive pause while bubble is active',
        );
        expect(rig.coordinator.isSessionPaused, isFalse);

        // Returning to foreground must not emit an unpaired resume.
        await tester.runAsync(() async {
          tester.binding.handleAppLifecycleStateChanged(
            AppLifecycleState.resumed,
          );
          await pumpEventQueue();
          await rig.coordinator.settled;
        });
        expect(
          rig.transport.emittedWhere(FlowMicEvents.audioResume),
          isEmpty,
          reason: 'must never emit resume for a pause that was skipped',
        );
      },
    );

    test('screenOff pauses while active in background and screenOn undoes it',
        () async {
      final _LifecycleRig rig = _LifecycleRig();
      await pumpEventQueue();
      expect(await rig.surface.enter(), isTrue);

      await rig.coordinator.onAppBackground();
      expect(rig.transport.emittedWhere(FlowMicEvents.audioPause), isEmpty);

      rig.platform.emit(const FloatScreenOffEvent());
      await pumpEventQueue();
      await rig.coordinator.settled;
      expect(rig.transport.emittedWhere(FlowMicEvents.audioPause), hasLength(1));
      expect(rig.coordinator.isSessionPaused, isTrue);

      rig.platform.emit(const FloatScreenOnEvent());
      await pumpEventQueue();
      await rig.coordinator.settled;
      expect(
        rig.transport.emittedWhere(FlowMicEvents.audioResume),
        hasLength(1),
      );
      expect(rig.coordinator.isSessionPaused, isFalse);

      // Foregrounding afterwards does not emit a duplicate resume.
      await rig.coordinator.onAppForeground();
      expect(
        rig.transport.emittedWhere(FlowMicEvents.audioResume),
        hasLength(1),
      );

      await rig.dispose();
    });

    test('stopping bubble while backgrounded pauses at once and pairs resume',
        () async {
      final _LifecycleRig rig = _LifecycleRig();
      await pumpEventQueue();
      expect(await rig.surface.enter(), isTrue);

      await rig.coordinator.onAppBackground();
      expect(rig.transport.emittedWhere(FlowMicEvents.audioPause), isEmpty);

      // Bubble closes while app is still in background -> pause immediately.
      rig.platform.emit(const FloatClosedEvent(FloatCloseReason.user));
      await pumpEventQueue();
      await rig.coordinator.settled;
      expect(rig.surface.active, isFalse);
      expect(rig.transport.emittedWhere(FlowMicEvents.audioPause), hasLength(1));
      expect(rig.coordinator.isSessionPaused, isTrue);

      // When user brings app back to foreground, resume fires once to pair.
      await rig.coordinator.onAppForeground();
      expect(
        rig.transport.emittedWhere(FlowMicEvents.audioResume),
        hasLength(1),
      );
      expect(rig.coordinator.isSessionPaused, isFalse);

      await rig.dispose();
    });

    test(
      'screenOff + bubble close in background stays paused across screenOn until foreground',
      () async {
        int pauses = 0;
        int resumes = 0;
        final FloatLifecycleCoordinator coord = FloatLifecycleCoordinator(
          pauseCapture: () async => pauses++,
          resumeCapture: () async => resumes++,
        );

        await coord.onBubbleActiveChanged(true);
        await coord.onAppBackground();
        expect(<int>[pauses, resumes], <int>[0, 0]);

        await coord.onScreenOff();
        expect(<int>[pauses, resumes], <int>[1, 0]);

        await coord.onBubbleActiveChanged(false);
        expect(<int>[pauses, resumes], <int>[1, 0]);

        // Screen turns on while app is still hidden & bubble is already gone:
        // must remain paused until app returns to foreground.
        await coord.onScreenOn();
        expect(<int>[pauses, resumes], <int>[1, 0]);

        await coord.onAppForeground();
        expect(<int>[pauses, resumes], <int>[1, 1]);
        coord.dispose();
      },
    );

    test(
      'screenOff then bubble close before screenOn still resumes on foreground',
      () async {
        final _LifecycleRig rig = _LifecycleRig();
        await pumpEventQueue();
        expect(await rig.surface.enter(), isTrue);

        await rig.coordinator.onAppBackground();
        rig.platform.emit(const FloatScreenOffEvent());
        await pumpEventQueue();
        await rig.coordinator.settled;
        expect(
          rig.transport.emittedWhere(FlowMicEvents.audioPause),
          hasLength(1),
        );
        expect(rig.coordinator.isSessionPaused, isTrue);

        // Native service is killed while screen is off, so screenOn never arrives.
        rig.platform.emit(const FloatClosedEvent(FloatCloseReason.serviceKilled));
        await pumpEventQueue();
        await rig.coordinator.settled;
        expect(rig.surface.active, isFalse);

        // User turns screen on and opens FlowMic -> must resume paired pause.
        await rig.coordinator.onAppForeground();
        await rig.coordinator.settled;
        expect(
          rig.coordinator.isSessionPaused,
          isFalse,
          reason: 'foreground return after screenOff+close must clear _screenOff',
        );
        expect(
          rig.transport.emittedWhere(FlowMicEvents.audioResume),
          hasLength(1),
        );

        await rig.dispose();
      },
    );

    test(
      'background edge during start(sendToBack: true) never pauses PC, and failed start reverts suppression',
      () async {
        final _LifecycleRig rig = _LifecycleRig();
        await pumpEventQueue();
        rig.platform.onStart = (_) async {
          // Simulate moveTaskToBack(true) pausing the Activity during start().
          await rig.coordinator.onAppBackground();
          return const FloatStartResult.ok();
        };

        expect(await rig.surface.enter(), isTrue);
        await rig.coordinator.settled;
        expect(
          rig.transport.emittedWhere(FlowMicEvents.audioPause),
          isEmpty,
          reason: 'moveTaskToBack during start must never tell PC paused',
        );
        expect(rig.transport.emittedWhere(FlowMicEvents.audioResume), isEmpty);
        expect(rig.coordinator.isSessionPaused, isFalse);
        await rig.dispose();

        // If start() fails after app went to background, suppression must revert.
        final _LifecycleRig failRig = _LifecycleRig();
        await pumpEventQueue();
        failRig.platform.onStart = (_) async {
          await failRig.coordinator.onAppBackground();
          return const FloatStartResult.failure(
            FloatStartFailureReason.serviceRefused,
          );
        };
        expect(await failRig.surface.enter(), isFalse);
        await failRig.coordinator.settled;
        expect(
          failRig.transport.emittedWhere(FlowMicEvents.audioPause),
          hasLength(1),
          reason: 'failed start while backgrounded must revert suppression and pause',
        );
        expect(failRig.coordinator.isSessionPaused, isTrue);
        await failRig.dispose();
      },
    );

    test(
      'D4: McpService follows FloatLifecycleCoordinator phone-present edges and drains while bubble is active in background',
      () async {
        sqfliteFfiInit();
        final Directory folder = await Directory.systemTemp.createTemp('float-mcp-d4-');
        SharedPreferences.setMockInitialValues(<String, Object>{});
        FlutterSecureStorage.setMockInitialValues(<String, String>{});
        final SqfliteTimelinePersistence persistence =
            (await openTimelinePersistence(
              prefs: await SharedPreferences.getInstance(),
              factory: databaseFactoryFfi,
              path: '${folder.path}/timeline.db',
            )).persistence as SqfliteTimelinePersistence;
        final TimelineStore timeline = newTestStore(persistence: persistence);
        final ReplayTransport mcpTransport = ReplayTransport(<String>[
          'modern-discover',
          'modern-tools',
          'modern-tools',
          'modern-success',
          'modern-tools',
          'modern-success',
        ]);
        final _SpyMcpService mcp = _SpyMcpService(
          store: persistence.mcp,
          transport: mcpTransport,
        );
        final StreamController<void> netReturned = StreamController<void>.broadcast();
        mcp.attach(networkReturned: netReturned.stream);

        final Map<dynamic, dynamic> result =
            (jsonDecode(mcpTransport.fixtures['modern-tools']!['body']! as String)
                as Map)['result'] as Map;
        final McpChannel channel = await mcp.configure(
          name: 'fixture',
          tool: 'submit',
          schema: (((result['tools'] as List).first as Map)['inputSchema'] as Map)
              .cast<String, Object?>(),
          mapping: <String, Object?>{
            '/payload/text': <String, Object?>{'source': 'outputText'},
            '/kind': <String, Object?>{'source': 'fixed', 'value': 'record'},
          },
          credential: McpSecrets(
            endpoint: Uri.parse('https://fixture.invalid/secret'),
            token: null,
            fixed: <String, Object?>{},
          ),
        );
        expect((await mcp.testChannel(channel.id)).succeeded, isTrue);
        await mcp.enable(channel.id);

        final _LifecycleRig rig = _LifecycleRig();
        final FloatLifecycleCoordinator coord = FloatLifecycleCoordinator(
          pauseCapture: () {
            mcp.background();
            return onAppBackground(rig.session);
          },
          resumeCapture: () {
            mcp.foreground();
            return rig.session.resumeCapture();
          },
          onForegroundResumed: rig.surface.onAppResumed,
        )..bindFloatSurface(rig.surface);

        addTearDown(() async {
          coord.dispose();
          await rig.dispose();
          mcp.dispose();
          await netReturned.close();
          timeline.dispose();
          await persistence.close();
          await folder.delete(recursive: true);
        });

        // 1. Without floating button: background calls mcp.background(), foreground calls mcp.foreground().
        await coord.onAppBackground();
        expect(mcp.backgroundCalls, 1);
        expect(mcp.foregroundCalls, 0);
        await coord.onAppForeground();
        expect(mcp.backgroundCalls, 1);
        expect(mcp.foregroundCalls, 1);

        // 2. With floating button active: background does NOT call mcp.background()
        //    and an authorized MCP submission drains immediately instead of stalling.
        expect(await rig.surface.enter(), isTrue);
        await coord.onAppBackground();
        expect(mcp.backgroundCalls, 1,
            reason: 'bubble active means phone is present — MCP must stay foreground');

        final TimelineEntry row = timeline.buildFromUtterance(
          clientId: 'mcp-float-d4',
          mode: FlowMode.realtime,
          delivery: Delivery.none,
          text: 'deliver via bubble',
          origin: 'cloud',
          mcpContentReady: true,
        );
        await timeline.awaitPersisted(row.id);
        await pumpEventQueue();
        await mcp.settled();
        await mcp.drain();
        await mcp.settled();
        expect(
          mcpTransport.methods.where((String s) => s == 'tools/call'),
          hasLength(1),
          reason: 'authorized MCP submission must drain while bubble is active in background',
        );

        // 3. Screen off / bubble close in background calls mcp.background(); screenOn / foreground restores.
        rig.platform.emit(const FloatScreenOffEvent());
        await pumpEventQueue();
        await coord.settled;
        expect(mcp.backgroundCalls, 2);

        rig.platform.emit(const FloatScreenOnEvent());
        await pumpEventQueue();
        await coord.settled;
        expect(mcp.foregroundCalls, 2);

        rig.platform.emit(const FloatClosedEvent(FloatCloseReason.user));
        await pumpEventQueue();
        await coord.settled;
        expect(mcp.backgroundCalls, 3);

        await coord.onAppForeground();
        expect(mcp.foregroundCalls, 3);
      },
    );
  });
}

class _SpyMcpService extends McpService {
  _SpyMcpService({required super.store, required super.transport});

  int backgroundCalls = 0;
  int foregroundCalls = 0;
  Future<void>? _lastDrain;

  @override
  Future<void> drain() {
    final Future<void> f = super.drain();
    _lastDrain = f;
    return f;
  }

  Future<void> settled() async {
    while (_lastDrain != null) {
      final Future<void> f = _lastDrain!;
      _lastDrain = null;
      await f;
    }
  }

  @override
  void background() {
    backgroundCalls++;
    super.background();
  }

  @override
  void foreground() {
    foregroundCalls++;
    super.foreground();
  }
}
