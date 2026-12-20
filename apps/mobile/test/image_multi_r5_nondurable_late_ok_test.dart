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
import 'package:flowmic/src/settings/local_prefs.dart';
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
  _Ref(this._bytes);

  final Uint8List _bytes;

  @override
  Future<Uint8List> readBytes() async => _bytes;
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

class _FailingBlobStore extends InMemoryOutboxBlobStore {
  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async => null;
}

class _Harness {
  _Harness({
    ServerChannel channel = ServerChannel.cloudRelay,
    ImageUploadPoster? httpPoster,
    Duration resultTimeout = const Duration(milliseconds: 40),
  }) {
    transport = FakeSocketTransport()..defaultAck = <String, Object?>{'ok': true};
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController();
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: _FailingBlobStore(),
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
  final _Picker picker = _Picker();
  late final ChatController controller;

  List<EventEnvelope> get injects => transport.emitted
      .where((EventEnvelope e) => e.name == FlowMicEvents.injectRequest)
      .toList();

  void pushVerdict(String reqId, String entryId, {required bool ok}) {
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'request_id': reqId,
      'entry_id': entryId,
      'ok': ok,
      if (ok) 'mode': 'clipboard',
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
    'Neon #4a: non-durable Cloud socket batch photo #2 timeout followed by late ok:true clears red failure banner',
    () async {
      final _Harness h = _Harness(channel: ServerChannel.cloudRelay);
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(Duration.zero);
      // Answer photo #1 ok: true as soon as its inject leaves.
      while (h.injects.isEmpty) {
        await Future<void>.delayed(Duration.zero);
      }
      final Map<String, Object?> p1 =
          h.injects[0].data! as Map<String, Object?>;
      h.pushVerdict(
        p1['request_id'] as String,
        p1['entry_id'] as String,
        ok: true,
      );
      while (h.injects.length < 2) {
        await Future<void>.delayed(Duration.zero);
      }
      // Let photo #2 time out at 40 ms without an answer.
      expect(await run, isNull);
      expect(h.controller.imageBatchSummary?.succeeded, 1);
      expect(h.controller.imageBatchSummary?.failed, 1);

      // Late inject:result(ok: true) arrives for photo #2.
      final Map<String, Object?> p2 =
          h.injects[1].data! as Map<String, Object?>;
      h.pushVerdict(
        p2['request_id'] as String,
        p2['entry_id'] as String,
        ok: true,
      );
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(
        h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
        isTrue,
      );
      expect(h.controller.imageBatchSummary, isNull);
    },
  );

  test(
    'Neon #4b: non-durable Cloud socket aborted in-flight timeout reconciles failed -> succeeded on late ok:true',
    () async {
      final _Harness h = _Harness(channel: ServerChannel.cloudRelay);
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
      while (h.injects.isEmpty) {
        await Future<void>.delayed(Duration.zero);
      }
      h.controller.imageSend.abortForScreenClose();
      expect(await run, isNull);

      // Wait past 40 ms aborted in-flight timeout so summary flips inFlight -> failed.
      await Future<void>.delayed(const Duration(milliseconds: 80));
      expect(h.controller.imageSend.batchSummaryForConnections?.failed, 1);
      expect(h.controller.imageSend.batchSummaryForConnections?.unstarted, 1);

      final Map<String, Object?> p1 =
          h.injects[0].data! as Map<String, Object?>;
      h.pushVerdict(
        p1['request_id'] as String,
        p1['entry_id'] as String,
        ok: true,
      );
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      final ImageBatchSummary? reconciled =
          h.controller.imageSend.batchSummaryForConnections;
      expect(reconciled, isNotNull);
      expect(reconciled!.succeeded, 1);
      expect(reconciled.failed, 0);
      expect(reconciled.unstarted, 1);
    },
  );

  test(
    'Neon #4c: non-durable LAN HTTP noAnswer followed by socket mirror ok:true clears red failure banner',
    () async {
      int httpCall = 0;
      late final Map<String, Object?> secondHttpReq;
      final _Harness h = _Harness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List body, void Function(int, int)? _) async {
          httpCall++;
          if (httpCall == 1) {
            return (status: 200, body: '{"ok":true,"mode":"clipboard"}');
          }
          final Map<String, Object?> decoded =
              jsonDecode(utf8.decode(body)) as Map<String, Object?>;
          secondHttpReq = decoded['request'] as Map<String, Object?>;
          return (status: 200, body: '{"ok":false,"error":"INJECT_RESULT_TIMEOUT"}');
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      expect(await h.controller.imageSend.pickAndSend(), isNull);
      expect(h.controller.imageBatchSummary?.succeeded, 1);
      expect(h.controller.imageBatchSummary?.failed, 1);

      h.pushVerdict(
        secondHttpReq['request_id'] as String,
        secondHttpReq['entry_id'] as String,
        ok: true,
      );
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(
        h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
        isTrue,
      );
      expect(h.controller.imageBatchSummary, isNull);
    },
  );
}
