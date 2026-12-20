import 'dart:async' show unawaited;
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/link/pair_link_router.dart' show IncomingLinks;
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/connections_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart'
    show HealthReading, ServerChannel;
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flowmic/src/ui/connections_page.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/di.dart';
import 'support/fakes.dart';

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

const MobileSession _kPcA = MobileSession(
  token: 'tok-screen',
  endpoint: 'http://127.0.0.1:41879',
  channel: 'standalone',
  pcName: 'PC-A',
  pcId: 'pc-a',
  pcMachineUid: 'uid-a',
  pcInstanceId: 'standalone|uid-a',
);

const MobileSession _kPcB = MobileSession(
  token: 'tok-screen-b',
  endpoint: 'http://127.0.0.1:41880',
  channel: 'standalone',
  pcName: 'PC-B',
  pcId: 'pc-b',
  pcMachineUid: 'uid-b',
  pcInstanceId: 'standalone|uid-b',
);

class _Ref implements PickedImageRef {
  _Ref(this.id, this._bytes);

  final String id;
  final Uint8List _bytes;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    return _bytes;
  }
}

class _FakeIncomingLinks implements IncomingLinks {
  @override
  Stream<Uri> get stream => const Stream<Uri>.empty();

  @override
  Future<Uri?> initialLink() async => null;
}

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async =>
      nextRefs.isEmpty ? null : nextRefs.first.readBytes();

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async {
    if (nextRefs.length > limit) {
      throw ImagePickTooMany(pickedCount: nextRefs.length, limit: limit);
    }
    return nextRefs;
  }
}

class _NavRig {
  _NavRig._({
    required this.transport,
    required this.session,
    required this.store,
    required this.destination,
    required this.login,
    required this.connections,
    required this.controller,
    required this.picker,
    required this.appSettings,
  });

  static Future<_NavRig> create(
    WidgetTester tester, {
    Duration deliveryResultTimeout = const Duration(seconds: 2),
  }) async {
    tester.view.physicalSize = const Size(411 * 3, 900 * 3);
    tester.view.devicePixelRatio = 3.0;
    addTearDown(tester.view.reset);

    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    await appSettings.load();
    appSettings.setLocale(AppLocale.en);

    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final InMemoryTokenStorage tokenStorage = InMemoryTokenStorage();
    await tokenStorage.addOrUpdatePairing(_kPcA);
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      tokenStorage: tokenStorage,
    );
    session.healthReader = (Uri _, Duration _) async => HealthReading.offline;
    session.applyPairedIdentity(_kPcA);
    session.serverChannel.value = ServerChannel.cloudRelay;

    final TimelineStore store = newTestStore();
    final DestinationController destination = DestinationController();
    final LoginController login = newTestLogin(transport: transport);
    final ConnectionsController connections = ConnectionsController(
      session: session,
      login: login,
      healthReader: (Uri _, Duration _) async => HealthReading.offline,
    );
    final _Picker picker = _Picker();
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      appSettings: appSettings,
      accountIdentity: () => 'user-a@example.com',
      deliveryResultTimeout: deliveryResultTimeout,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);

    return _NavRig._(
      transport: transport,
      session: session,
      store: store,
      destination: destination,
      login: login,
      connections: connections,
      controller: controller,
      picker: picker,
      appSettings: appSettings,
    );
  }

  final FakeSocketTransport transport;
  final PttSession session;
  final TimelineStore store;
  final DestinationController destination;
  final LoginController login;
  final ConnectionsController connections;
  final ChatController controller;
  final _Picker picker;
  final AppSettingsController appSettings;

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  void pushVerdict(
    int index, {
    required bool ok,
    String mode = 'clipboard',
    String? error,
  }) {
    final Map<String, Object?> payload =
        Map<String, Object?>.from(injects[index].data! as Map);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': ok,
      'mode': mode,
      'request_id': payload['request_id'],
      'entry_id': payload['entry_id'],
      'error': ?error,
    });
  }

  Widget buildApp() => MaterialApp(
    home: ConnectionsPage(
      connections: connections,
      appSettings: appSettings,
      login: login,
      destination: destination,
      incomingLinks: _FakeIncomingLinks(),
      batchSummaryListenable: controller,
      batchSummary: () => controller.imageSend.batchSummaryForConnections,
      onDismissBatchSummary: controller.imageSend.dismissBatchSummary,
      chatPageBuilder: () => ChatFlowPage(
        controller: controller,
        appSettings: appSettings,
      ),
      settingsPageBuilder: () => const Scaffold(body: Text('SETTINGS')),
      historyPageBuilder: () => const Scaffold(body: Text('HISTORY')),
      updateListenable: ValueNotifier<bool>(false),
      hasUpdate: () => false,
    ),
  );

  Future<void> pushChat(WidgetTester tester) async {
    await tester.pumpWidget(buildApp());
    await tester.pump();
    final NavigatorState nav =
        tester.state<NavigatorState>(find.byType(Navigator));
    unawaited(
      nav.push<void>(
        MaterialPageRoute<void>(
          builder: (_) => ChatFlowPage(
            controller: controller,
            appSettings: appSettings,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Future<void> openPlusAndPick(WidgetTester tester) async {
    await tester.tap(find.byKey(const ValueKey<String>('compose.plus')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey<String>('plus.image.pick')));
    await tester.pump();
    await tester.pump();
  }

  Future<void> dispose(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    session.debugStopIdlePresencePoll();
    bool disposed = false;
    unawaited(
      Future<void>(() async {
        await controller.dispose();
        connections.dispose();
        login.dispose();
        destination.dispose();
        store.dispose();
        await session.dispose();
        await transport.close();
        appSettings.dispose();
      }).then((_) => disposed = true),
    );
    for (int i = 0; i < 60 && !disposed; i++) {
      await tester.pump(const Duration(milliseconds: 50));
      await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 5)),
      );
    }
    // Drain any FlowMicHaptics.injectFailure 140ms delay created when
    // HapticFeedback.lightImpact() resolves during runAsync.
    await tester.pump(const Duration(milliseconds: 200));
  }
}

void main() {
  testWidgets(
      'Android system Back does not dismiss focus-lost dialog or deadlock sending',
      (WidgetTester tester) async {
    final _NavRig r = await _NavRig.create(tester);
    r.picker.nextRefs = <_Ref>[_Ref('0', _kPng), _Ref('1', _kPng)];

    await tester.pumpWidget(
      MaterialApp(
        home: ChatFlowPage(
          controller: r.controller,
          appSettings: r.appSettings,
        ),
      ),
    );
    await tester.pump();
    await r.openPlusAndPick(tester);
    expect(r.injects, hasLength(1));

    r.pushVerdict(0, ok: false, error: 'INJECT_FOCUS_LOST');
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsOneWidget,
    );

    // Press Android system Back button.
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();

    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsOneWidget,
    );
    expect(r.controller.imageSend.isSending, isTrue);

    await tester.tap(
      find.byKey(const ValueKey<String>('image.batch.focus_lost.continue')),
    );
    await tester.pump();
    await tester.pumpAndSettle();
    expect(r.injects, hasLength(2));

    r.pushVerdict(1, ok: true);
    await tester.pump();
    await tester.pumpAndSettle();
    expect(r.controller.imageSend.isSending, isFalse);
    await r.dispose(tester);
  });

  testWidgets(
      'Closing ChatFlowPage mid-batch returns to ConnectionsPage with '
      'dismissible screenClosed batch summary banner',
      (WidgetTester tester) async {
    final _NavRig r = await _NavRig.create(tester);
    r.picker.nextRefs = <_Ref>[_Ref('0', _kPng), _Ref('1', _kPng)];

    await r.pushChat(tester);
    await r.openPlusAndPick(tester);
    expect(r.injects, hasLength(1));

    // Pop ChatFlowPage while #1 is in flight and #2 is unstarted.
    await tester.state<NavigatorState>(find.byType(Navigator)).maybePop();
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();

    expect(find.byType(ConnectionsPage), findsOneWidget);
    final ImageBatchSummary? connSummary =
        r.controller.imageSend.batchSummaryForConnections;
    expect(connSummary, isNotNull);
    expect(connSummary!.abortReason, ImageBatchAbortReason.screenClosed);

    final AppStrings strings = AppStrings(AppLocale.en);
    expect(
      find.byKey(const ValueKey<String>('connections.imageBatchSummary.slot')),
      findsOneWidget,
    );
    expect(
      find.text(strings.imageBatchSummaryMessage(connSummary)),
      findsOneWidget,
    );

    // Dismiss banner on ConnectionsPage.
    await tester.tap(find.byIcon(Icons.close));
    await tester.pumpAndSettle();
    expect(r.controller.imageSend.batchSummaryForConnections, isNull);
    expect(
      find.text(strings.imageBatchSummaryMessage(connSummary)),
      findsNothing,
    );
    await r.dispose(tester);
  });

  testWidgets(
      'Unmounting ChatFlowPage mid-batch beneath an active controller listener '
      'does not throw widget tree locked during dispose()',
      (WidgetTester tester) async {
    final _NavRig r = await _NavRig.create(tester);
    r.picker.nextRefs = <_Ref>[_Ref('0', _kPng), _Ref('1', _kPng)];
    bool showChat = true;

    await tester.pumpWidget(
      MaterialApp(
        home: StatefulBuilder(
          builder: (BuildContext _, StateSetter setOuter) => ListenableBuilder(
            listenable: r.controller,
            builder: (BuildContext _, _) => showChat
                ? ChatFlowPage(
                    controller: r.controller,
                    appSettings: r.appSettings,
                  )
                : const Scaffold(body: Text('HOME')),
          ),
        ),
      ),
    );
    await tester.pump();
    await r.openPlusAndPick(tester);
    expect(r.injects, hasLength(1));

    // Unmount ChatFlowPage directly while ListenableBuilder still listens.
    showChat = false;
    await tester.pumpWidget(
      MaterialApp(
        home: ListenableBuilder(
          listenable: r.controller,
          builder: (BuildContext _, _) => const Scaffold(body: Text('HOME')),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    await r.dispose(tester);
  });

  testWidgets(
      'Navigator.popUntil (capsuleTaken) while focus-lost dialog is open '
      'exits cleanly with no _debugLocked assertion and clears isSending',
      (WidgetTester tester) async {
    final _NavRig r = await _NavRig.create(tester);
    r.picker.nextRefs = <_Ref>[_Ref('0', _kPng), _Ref('1', _kPng)];

    await r.pushChat(tester);
    await r.openPlusAndPick(tester);
    expect(r.injects, hasLength(1));

    r.pushVerdict(0, ok: false, error: 'INJECT_FOCUS_LOST');
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsOneWidget,
    );

    // Server refuses reconnect with PC_BUSY -> capsuleTaken runs popUntil!
    r.transport.ackQueue.add(<String, Object?>{
      'error': 'PC_BUSY',
      'retryable': true,
    });
    await r.session.resumePairing(_kPcA);
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.byType(ConnectionsPage), findsOneWidget);
    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsNothing,
    );
    expect(r.controller.imageSend.isSending, isFalse);
    await r.dispose(tester);
  });

  testWidgets(
      'Switching PC while focus-lost dialog is open closes dialog cleanly and '
      'surfaces targetChanged summary without sending remaining items',
      (WidgetTester tester) async {
    final _NavRig r = await _NavRig.create(tester);
    final _Ref ref2 = _Ref('1', _kPng);
    r.picker.nextRefs = <_Ref>[_Ref('0', _kPng), ref2];

    await tester.pumpWidget(
      MaterialApp(
        home: ChatFlowPage(
          controller: r.controller,
          appSettings: r.appSettings,
        ),
      ),
    );
    await tester.pump();
    await r.openPlusAndPick(tester);
    expect(r.injects, hasLength(1));

    r.pushVerdict(0, ok: false, error: 'INJECT_FOCUS_LOST');
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsOneWidget,
    );

    r.session.applyPairedIdentity(_kPcB);
    await tester.pump();
    await tester.pump();
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(
      find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
      findsNothing,
    );
    expect(ref2.reads, 0);
    expect(r.injects, hasLength(1));
    expect(r.controller.imageSend.isSending, isFalse);
    expect(
      r.controller.imageSend.batchSummaryOnScreen?.abortReason,
      ImageBatchAbortReason.targetChanged,
    );
    await r.dispose(tester);
  });
}
