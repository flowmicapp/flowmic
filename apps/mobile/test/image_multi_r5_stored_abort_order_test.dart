import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show Delivery, FlowMode;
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
  Future<void> Function()? onPick;

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async {
    await onPick?.call();
    return nextRefs.isEmpty ? null : nextRefs.first.readBytes();
  }

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async {
    await onPick?.call();
    return nextRefs;
  }
}

class _GatedBlobStore extends InMemoryOutboxBlobStore {
  Completer<void>? readEntered;
  Completer<void>? readGate;

  @override
  Future<Uint8List?> read(String path) async {
    if (readEntered != null && !readEntered!.isCompleted) {
      readEntered!.complete();
    }
    if (readGate != null && !readGate!.isCompleted) {
      await readGate!.future;
    }
    return super.read(path);
  }
}

class _Harness {
  _Harness({bool fixedRecordOnly = false, _GatedBlobStore? blobStore}) {
    transport = FakeSocketTransport()..defaultAck = <String, Object?>{'ok': true};
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    blobs = blobStore ?? _GatedBlobStore();
    store = newTestStore();
    destination = DestinationController(fixedRecordOnly: fixedRecordOnly);
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: blobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => currentAccount,
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = ServerChannel.cloudRelay;
    if (!fixedRecordOnly) {
      session.applyPairedIdentity(_kPcA);
    }
    transport.pushStatus(SocketStatus.connected);
  }

  late final FakeSocketTransport transport;
  late final PttSession session;
  late final _GatedBlobStore blobs;
  late final TimelineStore store;
  late final DestinationController destination;
  final _Picker picker = _Picker();
  late final ChatController controller;
  String? currentAccount = 'user-a@example.com';

  Future<TimelineEntry> seedNote() async {
    const String noteId = 'note-r5-order';
    await blobs.put(requestId: noteId, bytes: _kPng, extension: 'png');
    return store.buildFromUtterance(
      clientId: noteId,
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'PNG · 77 B',
      origin: 'cloud',
      entryType: TimelineEntry.kImage,
      thumbB64: 'dGh1bWI=',
    );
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
    'Item 3a: sendStoredImage concurrent accountChange + noPcTarget flip during rowImageBytes reports accountChanged (not targetChanged)',
    () async {
      final _GatedBlobStore blobs = _GatedBlobStore();
      final _Harness h = _Harness(blobStore: blobs);
      addTearDown(h.dispose);
      final TimelineEntry note = await h.seedNote();

      blobs.readEntered = Completer<void>();
      blobs.readGate = Completer<void>();
      final Future<ImageSendFailure?> run =
          h.controller.imageSend.sendStoredImage(note);
      await blobs.readEntered!.future;

      h.controller.imageSend.abortForAccountChange();
      h.currentAccount = 'user-b@example.com';
      h.destination.configureFixed(fixedRecordOnly: true);
      h.session.clearConnectedInstance();

      blobs.readGate!.complete();
      expect(await run, isNull);

      final ImageBatchSummary? connSum =
          h.controller.imageSend.batchSummaryForConnections;
      expect(connSum, isNotNull);
      expect(connSum!.abortReason, ImageBatchAbortReason.accountChanged);
      expect(connSum.unstarted, 1);
    },
  );

  test(
    'Item 3b: sendStoredImage concurrent screenClosed + noPcTarget flip during rowImageBytes reports screenClosed (not targetChanged)',
    () async {
      final _GatedBlobStore blobs = _GatedBlobStore();
      final _Harness h = _Harness(blobStore: blobs);
      addTearDown(h.dispose);
      final TimelineEntry note = await h.seedNote();

      blobs.readEntered = Completer<void>();
      blobs.readGate = Completer<void>();
      final Future<ImageSendFailure?> run =
          h.controller.imageSend.sendStoredImage(note);
      await blobs.readEntered!.future;

      h.controller.imageSend.abortForScreenClose();
      h.destination.configureFixed(fixedRecordOnly: true);

      blobs.readGate!.complete();
      expect(await run, isNull);

      final ImageBatchSummary? connSum =
          h.controller.imageSend.batchSummaryForConnections;
      expect(connSum, isNotNull);
      expect(connSum!.abortReason, ImageBatchAbortReason.screenClosed);
      expect(connSum.unstarted, 1);
    },
  );

  test(
    'Item 3c: single Notes-mode pick aborted by targetChanged records localOnly == true',
    () async {
      final _Harness h = _Harness(fixedRecordOnly: true);
      addTearDown(h.dispose);
      final Completer<void> pickEntered = Completer<void>();
      final Completer<void> pickGate = Completer<void>();
      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];
      h.picker.onPick = () {
        if (!pickEntered.isCompleted) pickEntered.complete();
        return pickGate.future;
      };

      final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
      await pickEntered.future;

      h.destination.configureFixed(fixedRecordOnly: false);
      h.session.applyPairedIdentity(_kPcA);
      pickGate.complete();
      expect(await run, isNull);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(summary.localOnly, isTrue);
    },
  );
}
