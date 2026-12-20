import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_downscale.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_thumbnail.dart';
import 'package:flowmic/src/session/image_upload.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter/foundation.dart' show FlutterError, FlutterErrorDetails;
import 'package:flutter_test/flutter_test.dart';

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

class _TrackedRef implements PickedImageRef {
  _TrackedRef(this.id, this._bytes);

  final String id;
  final Uint8List _bytes;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    return _bytes;
  }
}

class _MutablePicker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];
  Future<List<PickedImageRef>> Function()? asyncPick;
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
    if (asyncPick != null) return asyncPick!();
    if (nextRefs.length > limit) {
      throw ImagePickTooMany(pickedCount: nextRefs.length, limit: limit);
    }
    return nextRefs;
  }
}

class _DelayedOutboxBlobStore extends InMemoryOutboxBlobStore {
  Completer<void>? gate;
  Completer<void>? putEntered;

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    final Completer<void>? entered = putEntered;
    if (entered != null && !entered.isCompleted) {
      entered.complete();
    }
    final Completer<void>? g = gate;
    if (g != null && !g.isCompleted) {
      await g.future;
    }
    return super.put(requestId: requestId, bytes: bytes, extension: extension);
  }
}

class _R2Harness {
  _R2Harness({
    bool cloudInstance = false,
    ServerChannel channel = ServerChannel.cloudRelay,
    ImageUploadPoster? httpPoster,
    ImageDownscaler? downscaler,
    ThumbnailEncoder? thumbnailEncoder,
    _DelayedOutboxBlobStore? blobStore,
  }) {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController(fixedRecordOnly: cloudInstance);
    prefs = InMemoryLocalPrefs();
    gate = TimelineSyncGate(transport: transport);
    picker = _MutablePicker();
    outboxStore = newTestOutboxStore();
    outboxBlobs = blobStore ?? InMemoryOutboxBlobStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: outboxBlobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: gate,
      localPrefs: prefs,
      imagePicker: picker,
      accountIdentity: () => currentAccount,
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: thumbnailEncoder ?? (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: downscaler ?? (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    if (!cloudInstance) {
      session.applyPairedIdentity(_kPcA);
      if (channel == ServerChannel.lan) {
        session.reconnect.configure(
          url: _kPcA.endpoint,
          token: _kPcA.token,
          replaceToken: true,
        );
      }
    }
  }

  late final FakeSocketTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  late final InMemoryLocalPrefs prefs;
  late final TimelineSyncGate gate;
  late final _MutablePicker picker;
  late final OutboxStore outboxStore;
  late final InMemoryOutboxBlobStore outboxBlobs;
  late final ChatController controller;
  String? currentAccount = 'user-a@example.com';

  void connect() => transport.pushStatus(SocketStatus.connected);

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
  test('batch target switch PC-A -> PC-B during downscaleToBudget never sends to PC-B',
      () async {
    final Completer<void> downscaleEntered = Completer<void>();
    final Completer<Uint8List?> downscaleRelease = Completer<Uint8List?>();
    final _R2Harness h = _R2Harness(
      channel: ServerChannel.lan,
      downscaler: (Uint8List bytes, int edge) async {
        if (!downscaleEntered.isCompleted) downscaleEntered.complete();
        return downscaleRelease.future;
      },
    );
    h.connect();
    final _TrackedRef ref2 = _TrackedRef('1', _sizedPng(10));
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(kInjectImageB64Budget)),
      ref2,
    ];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await downscaleEntered.future;

    // Switch computer while downscaleToBudget is awaiting.
    h.session.applyPairedIdentity(_kPcB);
    downscaleRelease.complete(_sizedPng(500));
    await run;

    expect(h.injects, isEmpty);
    expect(ref2.reads, 0);
    expect(await h.outboxStore.loadAll(), isEmpty);
    expect(
      h.controller.imageSend.batchSummaryOnScreen?.abortReason,
      ImageBatchAbortReason.targetChanged,
    );
    await h.dispose();
  });

  test('batch channel switch LAN -> Cloud during downscaleToBudget refuses >1 MiB Cloud send',
      () async {
    final Completer<void> downscaleEntered = Completer<void>();
    final Completer<Uint8List?> downscaleRelease = Completer<Uint8List?>();
    final _R2Harness h = _R2Harness(
      channel: ServerChannel.lan,
      downscaler: (Uint8List bytes, int edge) async {
        if (!downscaleEntered.isCompleted) downscaleEntered.complete();
        return downscaleRelease.future;
      },
    );
    h.connect();
    final _TrackedRef ref2 = _TrackedRef('1', _sizedPng(10));
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(kInjectImageB64Budget)),
      ref2,
    ];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await downscaleEntered.future;

    h.session.serverChannel.value = ServerChannel.cloudRelay;
    downscaleRelease.complete(_sizedPng(kCloudImageBytesMax + 200000));
    await run;

    expect(h.injects, isEmpty);
    expect(ref2.reads, 0);
    expect(
      h.controller.imageSend.batchSummaryOnScreen?.abortReason,
      ImageBatchAbortReason.targetChanged,
    );
    await h.dispose();
  });

  test('single-picture send stops on PC switch while picker open or during downscaleToBudget',
      () async {
    // 1a: switch while picker is open
    {
      final Completer<void> pickOpened = Completer<void>();
      final Completer<List<PickedImageRef>> pickDone =
          Completer<List<PickedImageRef>>();
      final _R2Harness h = _R2Harness(channel: ServerChannel.cloudRelay);
      h.connect();
      final _TrackedRef single = _TrackedRef('0', _sizedPng(10));
      h.picker.asyncPick = () {
        if (!pickOpened.isCompleted) pickOpened.complete();
        return pickDone.future;
      };

      final Future<ImageSendFailure?> run = h.controller.sendImage();
      await pickOpened.future;
      h.session.applyPairedIdentity(_kPcB);
      pickDone.complete(<PickedImageRef>[single]);
      await run;

      expect(single.reads, 0);
      expect(h.injects, isEmpty);
      expect(await h.outboxStore.loadAll(), isEmpty);
      await h.dispose();
    }

    // 1b: switch while single-picture downscaleToBudget awaits
    {
      final Completer<void> downscaleEntered = Completer<void>();
      final Completer<Uint8List?> downscaleDone = Completer<Uint8List?>();
      final _R2Harness h = _R2Harness(
        channel: ServerChannel.lan,
        downscaler: (Uint8List _, int _) {
          if (!downscaleEntered.isCompleted) downscaleEntered.complete();
          return downscaleDone.future;
        },
      );
      h.connect();
      h.picker.nextRefs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(kInjectImageB64Budget)),
      ];

      final Future<ImageSendFailure?> run = h.controller.sendImage();
      await downscaleEntered.future;
      h.session.applyPairedIdentity(_kPcB);
      downscaleDone.complete(_sizedPng(500));
      await run;

      expect(h.injects, isEmpty);
      expect(await h.outboxStore.loadAll(), isEmpty);
      await h.dispose();
    }
  });

  test('screen close mid-LAN-HTTP reports inFlight=1 and prevents concurrent Batch 2 clobbering',
      () async {
    final Completer<void> http1Started = Completer<void>();
    final Completer<({int status, String body})> http1Result =
        Completer<({int status, String body})>();
    int uploadCount = 0;
    String? req1Id;
    String? entry1Id;

    final _R2Harness h = _R2Harness(
      channel: ServerChannel.lan,
      httpPoster: (
        Uri url,
        String token,
        Uint8List body,
        ImageUploadProgress? onProgress, {
        String? pin,
      }) {
        uploadCount++;
        final Map<String, Object?> decoded =
            (jsonDecode(utf8.decode(body)) as Map).cast<String, Object?>();
        final Map<String, Object?> req =
            (decoded['request'] as Map).cast<String, Object?>();
        final String reqId = req['request_id']! as String;
        final String entryId = req['entry_id']! as String;
        if (uploadCount == 1) {
          req1Id = reqId;
          entry1Id = entryId;
          onProgress?.call(1, 1);
          if (!http1Started.isCompleted) http1Started.complete();
          return http1Result.future;
        }
        return Future<({int status, String body})>.value((
          status: 200,
          body: jsonEncode(<String, Object?>{
            'ok': true,
            'mode': 'clipboard',
            'request_id': reqId,
            'entry_id': entryId,
          }),
        ));
      },
    );
    h.connect();
    final _TrackedRef b1Ref2 = _TrackedRef('b1-2', _sizedPng(2));
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('b1-1', _sizedPng(1)),
      b1Ref2,
    ];

    final Future<ImageSendFailure?> run1 = h.controller.sendImage();
    await http1Started.future;

    // Close screen while HTTP #1 is actively on the wire.
    h.controller.imageSend.abortForScreenClose();
    final ImageBatchSummary? midAbortSummary = h.controller.imageBatchSummary;
    expect(midAbortSummary?.total, 2);
    expect(midAbortSummary?.succeeded, 0);
    expect(midAbortSummary?.failed, 0);
    expect(midAbortSummary?.inFlight, 1);
    expect(midAbortSummary?.unstarted, 1);
    expect(midAbortSummary?.abortReason, ImageBatchAbortReason.screenClosed);
    expect(h.controller.imageSend.isSending, isTrue);

    // Second batch tap while HTTP #1 still runs must not start a concurrent batch.
    final _TrackedRef b2Ref1 = _TrackedRef('b2-1', _sizedPng(3));
    final _TrackedRef b2Ref2 = _TrackedRef('b2-2', _sizedPng(4));
    h.picker.nextRefs = <_TrackedRef>[b2Ref1, b2Ref2];
    expect(await h.controller.sendImage(), isNull);
    expect(b2Ref1.reads, 0);
    expect(b2Ref2.reads, 0);
    expect(h.picker.calls, 1);

    // Finish HTTP #1 cleanly -> summary updates and Batch 2 can now run unimpeded.
    http1Result.complete((
      status: 200,
      body: jsonEncode(<String, Object?>{
        'ok': true,
        'mode': 'clipboard',
        'request_id': req1Id,
        'entry_id': entry1Id,
      }),
    ));
    await run1;
    expect(b1Ref2.reads, 0);
    expect(h.controller.imageSend.isSending, isFalse);
    final ImageBatchSummary? postHttpSummary = h.controller.imageBatchSummary;
    expect(postHttpSummary?.total, 2);
    expect(postHttpSummary?.succeeded, 1);
    expect(postHttpSummary?.failed, 0);
    expect(postHttpSummary?.inFlight, 0);
    expect(postHttpSummary?.unstarted, 1);
    expect(postHttpSummary?.abortReason, ImageBatchAbortReason.screenClosed);

    // Start Batch 2 now that Batch 1 exited cleanly -> runs cleanly in sequence.
    await h.controller.sendImage();
    expect(b2Ref1.reads, 1);
    expect(b2Ref2.reads, 1);
    expect(uploadCount, 3);
    expect(h.controller.imageBatchSummary, isNull);
    await h.dispose();
  });

  test('account change mid-enqueueImage emits zero frames and writes no queued outbox item',
      () async {
    final _DelayedOutboxBlobStore delayedBlobs = _DelayedOutboxBlobStore()
      ..gate = Completer<void>()
      ..putEntered = Completer<void>();
    final _R2Harness h = _R2Harness(
      channel: ServerChannel.cloudRelay,
      blobStore: delayedBlobs,
    );
    h.connect();
    final _TrackedRef ref2 = _TrackedRef('1', _sizedPng(2));
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1)),
      ref2,
    ];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await delayedBlobs.putEntered!.future;

    h.currentAccount = 'user-b@example.com';
    unawaited(h.controller.stopRecordingForAccountChange());
    delayedBlobs.gate!.complete();
    await run;

    expect(h.injects, isEmpty);
    expect(ref2.reads, 0);
    expect(await h.outboxStore.loadAll(), isEmpty);
    final ImageBatchSummary? accSummary = h.controller.imageBatchSummary;
    expect(accSummary?.total, 2);
    expect(accSummary?.succeeded, 0);
    expect(accSummary?.failed, 0);
    expect(accSummary?.inFlight, 0);
    expect(accSummary?.unstarted, 2);
    expect(accSummary?.abortReason, ImageBatchAbortReason.accountChanged);
    await h.dispose();
  });

  test('controller dispose mid-batch never throws ValueNotifier used after being disposed',
      () async {
    final _DelayedOutboxBlobStore delayedBlobs = _DelayedOutboxBlobStore()
      ..gate = Completer<void>()
      ..putEntered = Completer<void>();
    final _R2Harness h = _R2Harness(
      channel: ServerChannel.cloudRelay,
      blobStore: delayedBlobs,
    );
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1)),
      _TrackedRef('1', _sizedPng(2)),
    ];

    final List<Object> errors = <Object>[];
    final void Function(FlutterErrorDetails)? origOnError = FlutterError.onError;
    FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
    try {
      final Future<ImageSendFailure?> run = h.controller.sendImage();
      await delayedBlobs.putEntered!.future;

      await h.dispose();
      delayedBlobs.gate!.complete();
      expect(await run, isNull);
      await pumpEventQueue();
    } finally {
      FlutterError.onError = origOnError;
    }

    expect(errors, isEmpty);
    expect(h.store.entries, isEmpty);
  });

  test('Notes mode ignores serverChannel flips, allows >1 MiB single note, and stored send clears batch summary',
      () async {
    // Notes mode channel flip during thumbnail + >1 MiB single note
    {
      final Completer<void> thumbEntered = Completer<void>();
      final Completer<String?> thumbDone = Completer<String?>();
      final _R2Harness h = _R2Harness(
        cloudInstance: true,
        thumbnailEncoder: (Uint8List _) {
          if (!thumbEntered.isCompleted) thumbEntered.complete();
          return thumbDone.future;
        },
      );
      h.picker.nextRefs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1)),
        _TrackedRef('1', _sizedPng(2)),
      ];

      final Future<ImageSendFailure?> run = h.controller.sendImage();
      await thumbEntered.future;
      h.session.serverChannel.value = ServerChannel.lan;
      thumbDone.complete('dGh1bWI=');
      await run;

      expect(h.store.entries, hasLength(2));
      expect(h.controller.imageBatchSummary, isNull);

      // Single >1 MiB picture in Notes mode also saves cleanly.
      final _R2Harness hSingle = _R2Harness(cloudInstance: true);
      hSingle.picker.nextRefs = <_TrackedRef>[
        _TrackedRef('big', _sizedPng(kCloudImageBytesMax + 2000)),
      ];
      expect(await hSingle.controller.sendImage(), isNull);
      expect(hSingle.store.entries, hasLength(1));
      expect(hSingle.store.entries.single.delivery, Delivery.none);
      await hSingle.dispose();
      await h.dispose();
    }

    // Stored-image send clears previous batch summary
    {
      final _R2Harness h = _R2Harness(channel: ServerChannel.cloudRelay);
      h.connect();
      h.picker.nextRefs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1)),
        _TrackedRef('bad', Uint8List.fromList(<int>[1, 2, 3, 4])),
      ];
      final Future<ImageSendFailure?> batch = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await batch;
      expect(h.controller.imageBatchSummary, isNotNull);

      const String noteReqId = 'stored-note-1';
      await h.outboxBlobs.put(
        requestId: noteReqId,
        bytes: _kPng,
        extension: 'png',
      );
      final TimelineEntry note = h.store.buildFromUtterance(
        clientId: noteReqId,
        mode: h.controller.mode,
        delivery: Delivery.none,
        text: 'PNG',
        origin: 'cloud',
        entryType: TimelineEntry.kImage,
        thumbB64: 'dGh1bWI=',
      );
      unawaited(h.controller.imageSend.sendStoredImage(note));
      expect(h.controller.imageBatchSummary, isNull);
      await h.dispose();
    }
  });
}
