import 'dart:async';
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
import 'package:flowmic/src/session/image_upload.dart' show ImageUploadPoster;
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/inbound_payloads.dart' show InjectResult;
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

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

class _DeliveredPauseStore extends InMemoryOutboxStore {
  String? pauseDeliveredForReqId;
  Completer<void>? deliveredEntered;
  Completer<void>? deliveredGate;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (item.state == OutboxDeliveryState.delivered &&
        item.requestId == pauseDeliveredForReqId) {
      pauseDeliveredForReqId = null;
      if (deliveredEntered != null && !deliveredEntered!.isCompleted) {
        deliveredEntered!.complete();
      }
      if (deliveredGate != null && !deliveredGate!.isCompleted) {
        await deliveredGate!.future;
      }
    }
    return super.upsert(item);
  }
}

class _Harness {
  _Harness({
    ServerChannel channel = ServerChannel.cloudRelay,
    _DeliveredPauseStore? storeOverride,
    ImageUploadPoster? httpPoster,
    Duration resultTimeout = const Duration(milliseconds: 50),
  }) {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController();
    outboxStore = storeOverride ?? _DeliveredPauseStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: InMemoryOutboxBlobStore(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => 'user-a@example.com',
      deliveryResultTimeout: resultTimeout,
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
  late final _DeliveredPauseStore outboxStore;
  final _Picker picker = _Picker();
  late final ChatController controller;

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  void pushVerdict({
    required String requestId,
    required String entryId,
    required bool ok,
    String mode = 'clipboard',
    String? error,
  }) {
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': ok,
      'mode': mode,
      'request_id': requestId,
      'entry_id': entryId,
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
    'Neon #1 Path A (2/2): abort during settleQueued(ok:true) on LAN HTTP never turns injected #2 into red failed banner',
    () async {
      final _DeliveredPauseStore pauseStore = _DeliveredPauseStore()
        ..deliveredEntered = Completer<void>()
        ..deliveredGate = Completer<void>();
      int call = 0;
      late final _Harness h;
      h = _Harness(
        channel: ServerChannel.lan,
        storeOverride: pauseStore,
        httpPoster: (Uri _, String _, Uint8List body, void Function(int, int)? _) async {
          call++;
          final Map<String, Object?> decoded =
              jsonDecode(utf8.decode(body)) as Map<String, Object?>;
          final Map<String, Object?> req =
              decoded['request']! as Map<String, Object?>;
          if (call == 2) {
            pauseStore.pauseDeliveredForReqId = req['request_id']! as String;
          }
          return (
            status: 200,
            body: jsonEncode(<String, Object?>{
              'ok': true,
              'mode': 'clipboard',
              'request_id': req['request_id'],
              'entry_id': req['entry_id'],
            }),
          );
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await pauseStore.deliveredEntered!.future;

      // User closes screen while photo #2's settleQueued(ok: true) is awaiting SQLite.
      h.controller.imageSend.abortForScreenClose();
      pauseStore.deliveredGate!.complete();
      await sendFut;
      // Wait longer than resultTimeout (50ms) so any armed in-flight timer would fire.
      await Future<void>.delayed(const Duration(milliseconds: 90));

      expect(h.store.entries, hasLength(2));
      expect(
        h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
        isTrue,
      );
      expect(h.controller.imageSend.batchSummaryForConnections, isNull);
      expect(h.controller.imageBatchSummary, isNull);
    },
  );

  test(
    'Neon #1 Path A (1/2): abort during settleQueued(ok:true) on #1 reports Sent 1 of 2 and 1 unstarted, never 1 failed',
    () async {
      final _DeliveredPauseStore pauseStore = _DeliveredPauseStore()
        ..deliveredEntered = Completer<void>()
        ..deliveredGate = Completer<void>();
      late final _Harness h;
      h = _Harness(
        channel: ServerChannel.lan,
        storeOverride: pauseStore,
        httpPoster: (Uri _, String _, Uint8List body, void Function(int, int)? _) async {
          final Map<String, Object?> decoded =
              jsonDecode(utf8.decode(body)) as Map<String, Object?>;
          final Map<String, Object?> req =
              decoded['request']! as Map<String, Object?>;
          pauseStore.pauseDeliveredForReqId = req['request_id']! as String;
          return (
            status: 200,
            body: jsonEncode(<String, Object?>{
              'ok': true,
              'mode': 'clipboard',
              'request_id': req['request_id'],
              'entry_id': req['entry_id'],
            }),
          );
        },
      );
      addTearDown(h.dispose);
      final _Ref ref2 = _Ref('2', _kPng);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), ref2];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await pauseStore.deliveredEntered!.future;

      h.controller.imageSend.abortForAccountChange();
      pauseStore.deliveredGate!.complete();
      await sendFut;
      await Future<void>.delayed(const Duration(milliseconds: 90));

      expect(ref2.reads, 0);
      final ImageBatchSummary? sum =
          h.controller.imageSend.batchSummaryForConnections;
      expect(sum, isNotNull);
      expect(sum!.succeeded, 1);
      expect(sum.failed, 0);
      expect(sum.inFlight, 0);
      expect(sum.unstarted, 1);
      expect(
        AppStrings(AppLocale.en).imageBatchSummaryMessage(sum),
        'Sent 1 of 2 photos. Stopped 1 remaining because the account changed.',
      );
    },
  );

  test(
    'Neon #1 Path B: Cloud socket ok:true followed by abort before waiter microtask never turns #2 into failed',
    () async {
      final _Harness h = _Harness(channel: ServerChannel.cloudRelay);
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(1));

      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(2));

      final Map<String, Object?> p2 =
          Map<String, Object?>.from(h.injects[1].data! as Map);
      final String req2 = p2['request_id']! as String;

      // Secondary listener on injectResults registered after ChatController
      // runs synchronously after ChatController settles #2, before the
      // await waiter continuation microtask resumes _executeBatchLoop.
      late final StreamSubscription<InjectResult> sub;
      sub = h.session.injectResults.listen((InjectResult r) {
        if (r.requestId == req2 && r.ok) {
          unawaited(sub.cancel());
          h.controller.imageSend.abortForScreenClose();
        }
      });

      h.pushVerdict(
        requestId: req2,
        entryId: p2['entry_id']! as String,
        ok: true,
      );
      await sendFut;
      await Future<void>.delayed(const Duration(milliseconds: 90));

      expect(h.store.entries, hasLength(2));
      expect(
        h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
        isTrue,
      );
      expect(h.controller.imageSend.batchSummaryForConnections, isNull);
      expect(h.controller.imageBatchSummary, isNull);
    },
  );
}
