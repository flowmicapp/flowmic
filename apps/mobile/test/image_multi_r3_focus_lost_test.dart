import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_upload.dart' show ImageUploadPoster;
import 'package:flowmic/src/session/instance_probe.dart'
    show HealthReading, ServerChannel;
import 'package:flowmic/src/settings/app_settings.dart';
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

const MobileSession _kPcA = MobileSession(
  token: 'tok-a',
  endpoint: 'http://127.0.0.1:41879',
  channel: 'standalone',
  pcName: 'PC-A',
  pcId: 'pc-a',
  pcMachineUid: 'uid-a',
  pcInstanceId: 'standalone|uid-a',
);

const MobileSession _kPcB = MobileSession(
  token: 'tok-b',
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

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async =>
      nextRefs.isEmpty ? null : nextRefs.first.readBytes();

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async => nextRefs;
}

class _SessionHarness {
  _SessionHarness({
    ServerChannel? channel = ServerChannel.cloudRelay,
    ImageUploadPoster? httpPoster,
  }) {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController();
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => 'user-a@example.com',
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    session.applyPairedIdentity(_kPcA);
    if (channel == ServerChannel.lan) {
      session.reconnect.configure(
        url: _kPcA.endpoint,
        token: _kPcA.token,
        replaceToken: true,
      );
    }
    transport.pushStatus(SocketStatus.connected);
  }

  late final FakeSocketTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  final _Picker picker = _Picker();
  late final ChatController controller;

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  void pushVerdict(int index, {required bool ok, String? error}) {
    final Map<String, Object?> payload =
        Map<String, Object?>.from(injects[index].data! as Map);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': ok,
      'mode': 'clipboard',
      'request_id': payload['request_id'],
      'entry_id': payload['entry_id'],
      'error': ?error,
    });
  }

  Future<void> dispose() async {
    await controller.dispose();
    destination.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  test(
    'Cloud socket INJECT_FOCUS_LOST after mid-batch PC-A -> PC-B switch aborts instead of deadlocking',
    () async {
      final _SessionHarness h = _SessionHarness();
      addTearDown(h.dispose);

      final _Ref ref1 = _Ref('1', _kPng);
      final _Ref ref2 = _Ref('2', _kPng);
      h.picker.nextRefs = <_Ref>[ref1, ref2];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(1));

      h.session.applyPairedIdentity(_kPcB);
      h.pushVerdict(0, ok: false, error: 'INJECT_FOCUS_LOST');

      await sendFut.timeout(const Duration(seconds: 2));
      expect(h.controller.imageSend.isSending, isFalse);
      expect(h.controller.imageBatchFocusLostPrompt, isNull);
      expect(ref2.reads, 0);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(summary.failed, 1);
      expect(summary.unstarted, 1);
    },
  );

  test(
    'LAN HTTP INJECT_FOCUS_LOST after mid-batch PC-A -> PC-B switch aborts cleanly without hanging',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      final _SessionHarness h = _SessionHarness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      addTearDown(h.dispose);

      final _Ref ref1 = _Ref('1', _kPng);
      final _Ref ref2 = _Ref('2', _kPng);
      h.picker.nextRefs = <_Ref>[ref1, ref2];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await httpEntered.future;

      h.session.applyPairedIdentity(_kPcB);
      httpGate.complete((
        status: 200,
        body: '{"ok":false,"error":"INJECT_FOCUS_LOST"}',
      ));

      await sendFut.timeout(const Duration(seconds: 2));
      expect(h.controller.imageSend.isSending, isFalse);
      expect(h.controller.imageBatchFocusLostPrompt, isNull);
      expect(ref2.reads, 0);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(summary.failed, 1);
      expect(summary.unstarted, 1);
    },
  );

  testWidgets(
    'clearConnectedInstance during focus-lost dialog with null serverChannel aborts and unlocks isSending',
    (WidgetTester tester) async {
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
      // Leave serverChannel == null so clearConnectedInstance triggers no channel ValueNotifier change.
      session.serverChannel.value = null;

      final TimelineStore store = newTestStore();
      final DestinationController destination = DestinationController();
      final LoginController login = newTestLogin(transport: transport);
      final _Picker picker = _Picker();
      final _Ref ref1 = _Ref('1', _kPng);
      final _Ref ref2 = _Ref('2', _kPng);
      picker.nextRefs = <_Ref>[ref1, ref2];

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
        deliveryResultTimeout: const Duration(seconds: 2),
        imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
        imageDownscaler: (Uint8List _, int _) async => null,
      );
      await controller.outbox.load();
      transport.pushStatus(SocketStatus.connected);
      session.noteRoomJoined(atHomeNode: true);

      await tester.pumpWidget(
        MaterialApp(
          home: ChatFlowPage(
            controller: controller,
            appSettings: appSettings,
          ),
        ),
      );
      await tester.pump();

      await tester.tap(find.byKey(const ValueKey<String>('compose.plus')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey<String>('plus.image.pick')));
      await tester.pump();
      await tester.pump();

      final List<EventEnvelope> injects =
          transport.emittedWhere(FlowMicEvents.injectRequest);
      expect(injects, hasLength(1));
      final Map<String, Object?> payload =
          Map<String, Object?>.from(injects[0].data! as Map);
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'clipboard',
        'request_id': payload['request_id'],
        'entry_id': payload['entry_id'],
        'error': 'INJECT_FOCUS_LOST',
      });
      await tester.pump();
      await tester.pump();
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
        findsOneWidget,
      );
      expect(controller.imageSend.isSending, isTrue);

      // Leave/clear the connected PC while the focus-lost dialog is open.
      session.clearConnectedInstance();
      transport.pushStatus(SocketStatus.disconnected);
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey<String>('image.batch.focus_lost_dialog')),
        findsNothing,
      );
      expect(controller.imageSend.isSending, isFalse);
      expect(ref2.reads, 0);

      final ImageBatchSummary? summary = controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(summary.unstarted, 1);

      await tester.pumpWidget(const SizedBox());
      await tester.pump();
      session.debugStopIdlePresencePoll();
      bool disposed = false;
      unawaited(
        Future<void>(() async {
          await controller.dispose();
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
      await tester.pump(const Duration(milliseconds: 200));
    },
  );
}
