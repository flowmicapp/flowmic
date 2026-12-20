import 'dart:async' show unawaited;
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/chat_flow_page.dart';
import 'package:flutter/material.dart' hide ConnectionState;
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'support/di.dart';
import 'support/fakes.dart';

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

Uint8List _sizedPng(int extraBytes) => Uint8List.fromList(<int>[
  ..._kPng,
  ...List<int>.filled(extraBytes, 0),
]);

class _ScreenRef implements PickedImageRef {
  _ScreenRef(this.id, this._bytes);

  final String id;
  final Uint8List _bytes;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    return _bytes;
  }
}

class _ScreenPicker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];
  int calls = 0;

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async {
    calls++;
    if (nextRefs.isEmpty) return null;
    return nextRefs.first.readBytes();
  }

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async {
    calls++;
    if (nextRefs.length > limit) {
      throw ImagePickTooMany(pickedCount: nextRefs.length, limit: limit);
    }
    return nextRefs;
  }
}

class _ScreenRig {
  _ScreenRig._({
    required this.transport,
    required this.session,
    required this.store,
    required this.destination,
    required this.controller,
    required this.picker,
    required this.appSettings,
  });

  static Future<_ScreenRig> create(
    WidgetTester tester, {
    bool cloudInstance = false,
    Duration deliveryResultTimeout = const Duration(milliseconds: 200),
  }) async {
    tester.view.physicalSize = const Size(411 * 3, 900 * 3);
    tester.view.devicePixelRatio = 3.0;
    addTearDown(tester.view.reset);

    SharedPreferences.setMockInitialValues(<String, Object>{});
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    final AppSettingsController appSettings = AppSettingsController(prefs: prefs);
    await appSettings.load();
    appSettings.setLocale(AppLocale.en);

    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    if (!cloudInstance) {
      session.applyPairedIdentity(
        const MobileSession(
          token: 'tok-screen',
          endpoint: 'http://127.0.0.1:41879',
          channel: 'standalone',
          pcName: 'PC-A',
          pcId: 'pc-a',
          pcMachineUid: 'uid-a',
          pcInstanceId: 'standalone|uid-a',
        ),
      );
      session.serverChannel.value = ServerChannel.cloudRelay;
    }
    final TimelineStore store = newTestStore();
    final DestinationController destination = DestinationController(
      fixedRecordOnly: cloudInstance,
    );
    final _ScreenPicker picker = _ScreenPicker();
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
      deliveryResultTimeout: deliveryResultTimeout,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    await controller.outbox.load();
    if (!cloudInstance) {
      transport.pushStatus(SocketStatus.connected);
      session.noteRoomJoined(atHomeNode: true);
    }
    return _ScreenRig._(
      transport: transport,
      session: session,
      store: store,
      destination: destination,
      controller: controller,
      picker: picker,
      appSettings: appSettings,
    );
  }

  final FakeSocketTransport transport;
  final PttSession session;
  final TimelineStore store;
  final DestinationController destination;
  final ChatController controller;
  final _ScreenPicker picker;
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

  Future<void> dispose(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    session.debugStopIdlePresencePoll();
    bool disposed = false;
    unawaited(
      Future<void>(() async {
        await controller.dispose();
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
  }
}

Future<void> _openPlusAndPickImages(WidgetTester tester) async {
  await tester.tap(find.byKey(const ValueKey<String>('compose.plus')));
  await tester.pumpAndSettle();
  await tester.tap(find.byKey(const ValueKey<String>('plus.image.pick')));
  await tester.pump();
  await tester.pump();
}

void main() {
  testWidgets(
      'ChatFlowPage + PlusPanel: 3-photo progress counter survives spoken '
      'receipt and shows no summary when all succeed', (
    WidgetTester tester,
  ) async {
    final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
    r.picker.nextRefs = <_ScreenRef>[
      _ScreenRef('0', _sizedPng(1)),
      _ScreenRef('1', _sizedPng(2)),
      _ScreenRef('2', _sizedPng(3)),
    ];

    await tester.pumpWidget(
      MaterialApp(
        home: ChatFlowPage(
          controller: r.controller,
          appSettings: r.appSettings,
        ),
      ),
    );
    await tester.pump();

    await _openPlusAndPickImages(tester);
    expect(r.injects, hasLength(1));
    expect(find.textContaining('Photo 1 of 3:'), findsOneWidget);

    // Spoken sentence receipt arrives while pic #1 waits -> bar stays 1 of 3!
    r.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'sendinput',
      'request_id': 'spoken-earlier',
      'entry_id': 'spoken-earlier',
    });
    await tester.pump();
    expect(find.textContaining('Photo 1 of 3:'), findsOneWidget);
    expect(r.injects, hasLength(1));

    // Pic #1 settles -> #2 starts with 2 of 3.
    // Let first PlusPanel route finish dismissing, then re-open + panel while
    // pic #1 is active -> tile shows busy & ignores second tap.
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(find.byKey(const ValueKey<String>('compose.plus')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    final AppStrings en = AppStrings.of(AppLocale.en);
    expect(find.text(en.imageSending), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>('plus.image.pick')));
    await tester.pump();
    expect(r.picker.calls, 1);
    Navigator.of(tester.element(find.byKey(const ValueKey<String>('plus.image.pick')))).pop();
    await tester.pump(const Duration(milliseconds: 300));

    r.pushVerdict(0, ok: true);
    await tester.pump();
    await tester.pump();
    expect(r.injects, hasLength(2));
    expect(find.textContaining('Photo 2 of 3:'), findsOneWidget);

    // Pic #2 settles -> #3 starts with 3 of 3.
    r.pushVerdict(1, ok: true);
    await tester.pump();
    await tester.pump();
    expect(r.injects, hasLength(3));
    expect(find.textContaining('Photo 3 of 3:'), findsOneWidget);

    // Pic #3 settles -> bar disappears and NO summary banner appears.
    r.pushVerdict(2, ok: true);
    await tester.pump();
    await tester.pump();
    expect(find.byIcon(Icons.image_outlined), findsNothing);
    expect(find.textContaining('sent'), findsNothing);
    expect(r.controller.imageBatchSummary, isNull);
    await r.dispose(tester);
  });

  testWidgets(
      'ChatFlowPage + PlusPanel: single photo keeps exact single-picture bar '
      'with no 1 of 1 prefix', (WidgetTester tester) async {
    final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
    r.picker.nextRefs = <_ScreenRef>[_ScreenRef('single', _sizedPng(1))];

    await tester.pumpWidget(
      MaterialApp(
        home: ChatFlowPage(
          controller: r.controller,
          appSettings: r.appSettings,
        ),
      ),
    );
    await tester.pump();

    await _openPlusAndPickImages(tester);
    final AppStrings en = AppStrings.of(AppLocale.en);
    expect(find.text(en.imageStageWaitingSocketAck), findsOneWidget);
    expect(find.textContaining('of 1'), findsNothing);

    r.pushVerdict(0, ok: true);
    await tester.pump();
    expect(find.text(en.imageStageWaitingSocketAck), findsNothing);
    await r.dispose(tester);
  });

  testWidgets(
      'ChatFlowPage + PlusPanel: partial failure renders one dismissible '
      'summary banner after rest succeed', (WidgetTester tester) async {
    final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
    final Uint8List tooBig = Uint8List.fromList(<int>[
      ..._kPng,
      ...List<int>.filled(kCloudImageBytesMax + 32, 1),
    ]);
    r.picker.nextRefs = <_ScreenRef>[
      _ScreenRef('0', _sizedPng(1)),
      _ScreenRef('1', tooBig),
      _ScreenRef('2', _sizedPng(2)),
    ];

    await tester.pumpWidget(
      MaterialApp(
        home: ChatFlowPage(
          controller: r.controller,
          appSettings: r.appSettings,
        ),
      ),
    );
    await tester.pump();

    await _openPlusAndPickImages(tester);
    expect(r.injects, hasLength(1));
    r.pushVerdict(0, ok: true);
    await tester.pump();
    await tester.pump();

    // #2 skipped locally for size -> #3 went out immediately.
    expect(r.injects, hasLength(2));
    r.pushVerdict(1, ok: true);
    await tester.pump();
    await tester.pump();

    expect(find.textContaining('Sent 2 of 3 photos. 1 failed.'), findsOneWidget);
    await tester.tap(find.byIcon(Icons.close).first);
    await tester.pump();
    expect(find.textContaining('Sent 2 of 3 photos. 1 failed.'), findsNothing);
    await r.dispose(tester);
  });

  testWidgets(
      'ChatFlowPage + PlusPanel: INJECT_FOCUS_LOST shows dialog with '
      'remaining count and handles Leave and Continue', (
    WidgetTester tester,
  ) async {
    // Branch A: Leave
    {
      final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
      final _ScreenRef ref3 = _ScreenRef('2', _sizedPng(3));
      r.picker.nextRefs = <_ScreenRef>[
        _ScreenRef('0', _sizedPng(1)),
        _ScreenRef('1', _sizedPng(2)),
        ref3,
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: ChatFlowPage(
            controller: r.controller,
            appSettings: r.appSettings,
          ),
        ),
      );
      await tester.pump();
      await _openPlusAndPickImages(tester);

      r.pushVerdict(0, ok: true);
      await tester.pump();
      await tester.pump();
      r.pushVerdict(1, ok: false, mode: 'cached', error: 'INJECT_FOCUS_LOST');
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
        findsOneWidget,
      );
      expect(find.textContaining('1 of 3 photos'), findsOneWidget);
      expect(ref3.reads, 0);

      await tester.tap(
        find.byKey(const ValueKey<String>('image.batch.focus_lost.leave')),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
        findsNothing,
      );
      expect(ref3.reads, 0);
      expect(
        find.textContaining('Sent 1 of 3 photos. 1 failed. 1 left on your phone'),
        findsOneWidget,
      );
      await r.dispose(tester);
    }

    // Branch B: Continue
    {
      final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
      final _ScreenRef ref3 = _ScreenRef('2', _sizedPng(3));
      r.picker.nextRefs = <_ScreenRef>[
        _ScreenRef('0', _sizedPng(1)),
        _ScreenRef('1', _sizedPng(2)),
        ref3,
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: ChatFlowPage(
            controller: r.controller,
            appSettings: r.appSettings,
          ),
        ),
      );
      await tester.pump();
      await _openPlusAndPickImages(tester);

      r.pushVerdict(0, ok: true);
      await tester.pump();
      await tester.pump();
      r.pushVerdict(1, ok: false, mode: 'cached', error: 'INJECT_FOCUS_LOST');
      await tester.pumpAndSettle();

      await tester.tap(
        find.byKey(const ValueKey<String>('image.batch.focus_lost.continue')),
      );
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 30));

      expect(ref3.reads, 1);
      expect(r.injects, hasLength(3));
      r.pushVerdict(2, ok: true);
      await tester.pump();
      await tester.pump();

      expect(find.textContaining('Sent 2 of 3 photos. 1 failed.'), findsOneWidget);
      await r.dispose(tester);
    }
  });

  testWidgets(
      'ChatFlowPage + PlusPanel: >5 picks shows loud banner, Notes mode saves '
      'multiple offline, and closing route aborts remaining items', (
    WidgetTester tester,
  ) async {
    // 6 chosen on real ChatFlowPage
    {
      final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
      r.picker.nextRefs = List<_ScreenRef>.generate(
        6,
        (int i) => _ScreenRef('$i', _sizedPng(i + 1)),
      );

      await tester.pumpWidget(
        MaterialApp(
          home: ChatFlowPage(
            controller: r.controller,
            appSettings: r.appSettings,
          ),
        ),
      );
      await tester.pump();
      await _openPlusAndPickImages(tester);

      expect(
        find.textContaining('up to 5 photos at once'),
        findsOneWidget,
      );
      expect(r.injects, isEmpty);
      await r.dispose(tester);
    }

    // Notes mode multi-pick through real ChatFlowPage + PlusPanel
    {
      final _ScreenRig r = await _ScreenRig.create(tester, cloudInstance: true);
      r.picker.nextRefs = <_ScreenRef>[
        _ScreenRef('0', _sizedPng(1)),
        _ScreenRef('1', _sizedPng(2)),
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: ChatFlowPage(
            controller: r.controller,
            appSettings: r.appSettings,
          ),
        ),
      );
      await tester.pump();
      await _openPlusAndPickImages(tester);
      await tester.pumpAndSettle();

      expect(r.store.entries, hasLength(2));
      expect(r.injects, isEmpty);
      expect(r.controller.imageBatchSummary, isNull);
      await r.dispose(tester);
    }

    // Route pop (screen closed) mid-batch stops unstarted items
    {
      final _ScreenRig r = await _ScreenRig.create(
      tester,
      deliveryResultTimeout: const Duration(seconds: 2),
    );
      final _ScreenRef ref2 = _ScreenRef('1', _sizedPng(2));
      r.picker.nextRefs = <_ScreenRef>[
        _ScreenRef('0', _sizedPng(1)),
        ref2,
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: Builder(
            builder: (BuildContext ctx) => Scaffold(
              body: ElevatedButton(
                onPressed: () {
                  Navigator.of(ctx).push<void>(
                    MaterialPageRoute<void>(
                      builder: (_) => ChatFlowPage(
                        controller: r.controller,
                        appSettings: r.appSettings,
                        onBack: () {},
                      ),
                    ),
                  );
                },
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();

      await _openPlusAndPickImages(tester);
      expect(r.injects, hasLength(1));
      expect(ref2.reads, 0);

      // Leave ChatFlowPage via real Navigator route pop
      Navigator.of(tester.element(find.byType(ChatFlowPage))).pop();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));

      expect(ref2.reads, 0);
      expect(r.controller.imageBatchSummary?.unstarted, 1);
      expect(r.injects, hasLength(1));
      await r.dispose(tester);
    }
  });
}
