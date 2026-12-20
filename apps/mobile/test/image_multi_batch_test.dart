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

class _TrackedRef implements PickedImageRef {
  _TrackedRef(this.id, this._bytes, this.events);

  final String id;
  final Uint8List _bytes;
  final List<String> events;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    events.add('read:$id');
    return _bytes;
  }
}

class _FakeMultiPicker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];
  Object? error;
  int calls = 0;

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async {
    calls++;
    if (error != null) throw error!;
    if (nextRefs.isEmpty) return null;
    return nextRefs.first.readBytes();
  }

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async {
    calls++;
    if (error != null) throw error!;
    if (nextRefs.length > limit) {
      throw ImagePickTooMany(pickedCount: nextRefs.length, limit: limit);
    }
    return nextRefs;
  }
}

class _BatchHarness {
  _BatchHarness({
    bool cloudInstance = false,
    Duration resultTimeout = const Duration(milliseconds: 120),
    ImageUploadPoster? httpPoster,
    ServerChannel channel = ServerChannel.cloudRelay,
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
    picker = _FakeMultiPicker();
    outboxStore = newTestOutboxStore();
    outboxBlobs = newTestOutboxBlobs();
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
      deliveryResultTimeout: resultTimeout,
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    if (!cloudInstance) {
      session.applyPairedIdentity(
        const MobileSession(
          token: 'tok-a',
          endpoint: 'http://127.0.0.1:41879',
          channel: 'standalone',
          pcName: 'PC-A',
          pcId: 'pc-a',
          pcMachineUid: 'uid-a',
          pcInstanceId: 'standalone|uid-a',
        ),
      );
      if (channel == ServerChannel.lan) {
        session.reconnect.configure(
          url: 'http://127.0.0.1:41879',
          token: 'tok-a',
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
  late final _FakeMultiPicker picker;
  late final OutboxStore outboxStore;
  late final OutboxBlobStore outboxBlobs;
  late final ChatController controller;
  ImageSendController get imageSend => controller.imageSend;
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
  test('3 pictures over LAN HTTP go sequentially in picker order with no summary',
      () async {
    final List<String> events = <String>[];
    final List<String> postedReqIds = <String>[];
    final _BatchHarness h = _BatchHarness(
      channel: ServerChannel.lan,
      httpPoster: (
        Uri url,
        String token,
        Uint8List body,
        ImageUploadProgress? onProgress, {
        String? pin,
      }) async {
        final Map<String, Object?> decoded =
            (jsonDecode(utf8.decode(body)) as Map).cast<String, Object?>();
        final Map<String, Object?> req =
            (decoded['request'] as Map).cast<String, Object?>();
        final String reqId = req['request_id']! as String;
        events.add('http:${postedReqIds.length}');
        postedReqIds.add(reqId);
        onProgress?.call(1, 1);
        return (
          status: 200,
          body: jsonEncode(<String, Object?>{
            'ok': true,
            'mode': 'clipboard',
            'request_id': reqId,
            'entry_id': req['entry_id'],
            'saved': true,
          }),
        );
      },
    );
    h.connect();
    final List<_TrackedRef> refs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
      _TrackedRef('2', _sizedPng(3), events),
    ];
    h.picker.nextRefs = refs;

    final List<ImageSendProgress?> seenProgress = <ImageSendProgress?>[];
    h.imageSend.progress.addListener(
      () => seenProgress.add(h.imageSend.progress.value),
    );

    expect(await h.controller.sendImage(), isNull);
    expect(events, <String>[
      'read:0',
      'http:0',
      'read:1',
      'http:1',
      'read:2',
      'http:2',
    ]);
    expect(postedReqIds.toSet(), hasLength(3));
    expect(h.store.entries, hasLength(3));
    expect(
      h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
      isTrue,
    );
    expect(
      seenProgress.any((ImageSendProgress? p) => p?.index == 1 && p?.total == 3),
      isTrue,
    );
    expect(
      seenProgress.any((ImageSendProgress? p) => p?.index == 2 && p?.total == 3),
      isTrue,
    );
    expect(
      seenProgress.any((ImageSendProgress? p) => p?.index == 3 && p?.total == 3),
      isTrue,
    );
    expect(h.imageSend.progress.value, isNull);
    expect(h.controller.imageBatchSummary, isNull);
    expect(h.controller.imageFailure, isNull);
    await h.dispose();
  });

  test(
      '3 pictures over Cloud socket: 2nd neither reads nor emits before 1st '
      'gets inject:result; spoken sentence receipt neither clears progress nor advances batch',
      () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(
      channel: ServerChannel.cloudRelay,
      resultTimeout: const Duration(seconds: 5),
    );
    h.connect();
    final List<_TrackedRef> refs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
      _TrackedRef('2', _sizedPng(3), events),
    ];
    h.picker.nextRefs = refs;

    final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    // Frame 1 emitted; ref 1 & 2 have NOT even been read yet.
    expect(h.injects, hasLength(1));
    expect(refs[0].reads, 1);
    expect(refs[1].reads, 0);
    expect(refs[2].reads, 0);
    expect(h.imageSend.progressOnScreen?.stage, ImageSendStage.waitingSocketAck);
    expect(h.imageSend.progressOnScreen?.index, 1);
    expect(h.imageSend.progressOnScreen?.total, 3);

    // Unrelated spoken-sentence inject:result arrives -> must NOT clear bar or start #2!
    h.pushVerdict(requestId: 'spoken-1', entryId: 'spoken-1', ok: true);
    await pumpEventQueue();
    expect(h.imageSend.progressOnScreen?.stage, ImageSendStage.waitingSocketAck);
    expect(h.imageSend.progressOnScreen?.index, 1);
    expect(h.injects, hasLength(1));
    expect(refs[1].reads, 0);

    // Answer #1 -> #2 reads & emits.
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects[0].data! as Map);
    h.pushVerdict(
      requestId: p1['request_id']! as String,
      entryId: p1['entry_id']! as String,
      ok: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(h.injects, hasLength(2));
    expect(refs[1].reads, 1);
    expect(refs[2].reads, 0);
    expect(h.imageSend.progressOnScreen?.index, 2);

    // Answer #2 -> #3 reads & emits.
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p2['request_id']! as String,
      entryId: p2['entry_id']! as String,
      ok: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(h.injects, hasLength(3));
    expect(refs[2].reads, 1);
    expect(h.imageSend.progressOnScreen?.index, 3);

    // Answer #3 -> batch ends cleanly with no failure summary.
    final Map<String, Object?> p3 =
        Map<String, Object?>.from(h.injects[2].data! as Map);
    h.pushVerdict(
      requestId: p3['request_id']! as String,
      entryId: p3['entry_id']! as String,
      ok: true,
    );
    expect(await runFuture, isNull);
    expect(h.controller.imageBatchSummary, isNull);
    expect(h.imageSend.progress.value, isNull);
    expect(h.store.entries, hasLength(3));
    await h.dispose();
  });

  test('Cloud socket timeout on #1 advances to #2 after watchdog expires',
      () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(
      channel: ServerChannel.cloudRelay,
      resultTimeout: const Duration(milliseconds: 40),
    );
    h.connect();
    final List<_TrackedRef> refs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
    ];
    h.picker.nextRefs = refs;

    final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
    await Future<void>.delayed(const Duration(milliseconds: 15));
    expect(h.injects, hasLength(1));
    expect(refs[1].reads, 0);

    // Wait past 40ms timeout for #1 -> #2 must start cleanly.
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(h.injects, hasLength(2));
    expect(refs[1].reads, 1);
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p2['request_id']! as String,
      entryId: p2['entry_id']! as String,
      ok: true,
    );
    await runFuture;
    expect(
      h.controller.imageBatchSummary,
      ImageBatchSummary(
        total: 2,
        succeeded: 1,
        failed: 1,
        unstarted: 0,
        instanceId: h.session.connectedInstanceId,
      ),
    );
    await h.dispose();
  });

  test('2nd too big for cloud fails alone; 1st and 3rd still send and settle',
      () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(
      channel: ServerChannel.cloudRelay,
      resultTimeout: const Duration(seconds: 5),
    );
    h.connect();
    final Uint8List tooBig = Uint8List.fromList(<int>[
      ..._kPng,
      ...List<int>.filled(kCloudImageBytesMax + 64, 1),
    ]);
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', tooBig, events),
      _TrackedRef('2', _sizedPng(2), events),
    ];

    final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(h.injects, hasLength(1));
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects[0].data! as Map);
    h.pushVerdict(
      requestId: p1['request_id']! as String,
      entryId: p1['entry_id']! as String,
      ok: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 30));

    // #2 rejected without sending -> #3 goes right out.
    expect(h.injects, hasLength(2));
    final Map<String, Object?> p3 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p3['request_id']! as String,
      entryId: p3['entry_id']! as String,
      ok: true,
    );
    await runFuture;
    expect(h.store.entries, hasLength(2));
    expect(
      h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
      isTrue,
    );
    expect(
      h.controller.imageBatchSummary,
      ImageBatchSummary(
        total: 3,
        succeeded: 2,
        failed: 1,
        unstarted: 0,
        instanceId: h.session.connectedInstanceId,
      ),
    );
    await h.dispose();
  });

  test(
      'INJECT_FOCUS_LOST at 2nd pauses batch, keeps 3rd unread and out of outbox '
      'across drain, and honours both Leave it and Continue', () async {
    // ── Branch A: Leave it ───────────────────────────────────────────────────
    {
      final List<String> events = <String>[];
      final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
      h.connect();
      final List<_TrackedRef> refs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1), events),
        _TrackedRef('1', _sizedPng(2), events),
        _TrackedRef('2', _sizedPng(3), events),
      ];
      h.picker.nextRefs = refs;

      final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p2 =
          Map<String, Object?>.from(h.injects[1].data! as Map);
      h.pushVerdict(
        requestId: p2['request_id']! as String,
        entryId: p2['entry_id']! as String,
        ok: false,
        mode: 'cached',
        error: 'INJECT_FOCUS_LOST',
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(
        h.controller.imageBatchFocusLostPrompt,
        ImageBatchFocusLostPrompt(
          remainingCount: 1,
          total: 3,
          errorCode: 'INJECT_FOCUS_LOST',
          instanceId: h.session.connectedInstanceId,
        ),
      );
      expect(refs[2].reads, 0);
      expect(h.injects, hasLength(2));
      expect(h.controller.outbox.pendingCountTotal, 0);
      // Automatic drain while stopped cannot send #3 because it was never queued.
      await h.controller.outbox.drain();
      expect(h.injects, hasLength(2));
      expect(refs[2].reads, 0);
      // Double-tap while paused starts no second batch.
      expect(await h.controller.sendImage(), isNull);
      expect(h.picker.calls, 1);

      h.controller.resolveImageBatchFocusLost(continueBatch: false);
      await runFuture;
      await h.controller.outbox.drain();
      expect(h.injects, hasLength(2));
      expect(refs[2].reads, 0);
      expect(
        h.controller.imageBatchSummary,
        ImageBatchSummary(
          total: 3,
          succeeded: 1,
          failed: 1,
          unstarted: 1,
          abortReason: ImageBatchAbortReason.focusLostLeft,
          instanceId: h.session.connectedInstanceId,
        ),
      );
      await h.dispose();
    }

    // ── Branch B: Continue sends 3rd (and tests INJECT_SELF_WINDOW_NO_INPUT) ─
    {
      final List<String> events = <String>[];
      final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
      h.connect();
      final List<_TrackedRef> refs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1), events),
        _TrackedRef('1', _sizedPng(2), events),
        _TrackedRef('2', _sizedPng(3), events),
      ];
      h.picker.nextRefs = refs;

      final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p2 =
          Map<String, Object?>.from(h.injects[1].data! as Map);
      h.pushVerdict(
        requestId: p2['request_id']! as String,
        entryId: p2['entry_id']! as String,
        ok: false,
        mode: 'cached',
        error: 'INJECT_SELF_WINDOW_NO_INPUT',
      );
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(h.controller.imageBatchFocusLostPrompt?.remainingCount, 1);
      h.controller.resolveImageBatchFocusLost(continueBatch: true);
      await Future<void>.delayed(const Duration(milliseconds: 20));
      expect(refs[2].reads, 1);
      expect(h.injects, hasLength(3));
      final Map<String, Object?> p3 =
          Map<String, Object?>.from(h.injects[2].data! as Map);
      h.pushVerdict(
        requestId: p3['request_id']! as String,
        entryId: p3['entry_id']! as String,
        ok: true,
      );
      await runFuture;
      expect(
        h.controller.imageBatchSummary,
        ImageBatchSummary(
          total: 3,
          succeeded: 2,
          failed: 1,
          unstarted: 0,
          instanceId: h.session.connectedInstanceId,
        ),
      );
      await h.dispose();
    }
  });

  test('Computer, channel, or account switched after 1st never sends rest there',
      () async {
    // Computer switched after #1.
    {
      final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
      h.connect();
      final List<String> events = <String>[];
      final List<_TrackedRef> refs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1), events),
        _TrackedRef('1', _sizedPng(2), events),
      ];
      h.picker.nextRefs = refs;
      final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.session.applyPairedIdentity(
        const MobileSession(
          token: 'tok-b',
          endpoint: 'http://127.0.0.1:41880',
          channel: 'standalone',
          pcName: 'PC-B',
          pcId: 'pc-b',
          pcMachineUid: 'uid-b',
          pcInstanceId: 'standalone|uid-b',
        ),
      );
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await runFuture;
      expect(refs[1].reads, 0);
      expect(h.injects, hasLength(1));
      h.session.applyPairedIdentity(
        const MobileSession(
          token: 'tok-a',
          endpoint: 'http://127.0.0.1:41879',
          channel: 'standalone',
          pcName: 'PC-A',
          pcId: 'pc-a',
          pcMachineUid: 'uid-a',
          pcInstanceId: 'standalone|uid-a',
        ),
      );
      expect(
        h.controller.imageBatchSummary,
        ImageBatchSummary(
          total: 2,
          succeeded: 1,
          failed: 0,
          unstarted: 1,
          abortReason: ImageBatchAbortReason.targetChanged,
          instanceId: h.session.connectedInstanceId,
        ),
      );
      await h.dispose();
    }

    // Channel switched after #1.
    {
      final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
      h.connect();
      final List<String> events = <String>[];
      final List<_TrackedRef> refs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1), events),
        _TrackedRef('1', _sizedPng(2), events),
      ];
      h.picker.nextRefs = refs;
      final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.session.serverChannel.value = ServerChannel.lan;
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await runFuture;
      expect(refs[1].reads, 0);
      expect(h.injects, hasLength(1));
      expect(
        h.controller.imageBatchSummary?.abortReason,
        ImageBatchAbortReason.targetChanged,
      );
      await h.dispose();
    }

    // Account switched after #1.
    {
      final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
      h.connect();
      final List<String> events = <String>[];
      final List<_TrackedRef> refs = <_TrackedRef>[
        _TrackedRef('0', _sizedPng(1), events),
        _TrackedRef('1', _sizedPng(2), events),
      ];
      h.picker.nextRefs = refs;
      final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
      await Future<void>.delayed(const Duration(milliseconds: 20));
      final Map<String, Object?> p1 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.currentAccount = 'user-b@example.com';
      h.pushVerdict(
        requestId: p1['request_id']! as String,
        entryId: p1['entry_id']! as String,
        ok: true,
      );
      await runFuture;
      expect(refs[1].reads, 0);
      expect(h.injects, hasLength(1));
      expect(
        h.controller.imageBatchSummary?.abortReason,
        ImageBatchAbortReason.accountChanged,
      );
      await h.dispose();
    }
  });

  test('6 chosen refuses loudly with zero reads; cancel is quiet', () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
    h.connect();
    final List<_TrackedRef> six = List<_TrackedRef>.generate(
      6,
      (int i) => _TrackedRef('$i', _sizedPng(i + 1), events),
    );
    h.picker.nextRefs = six;

    expect(await h.controller.sendImage(), ImageSendFailure.tooManyPicked);
    expect(
      h.controller.imageFailure,
      const ImageSendOutcome(reason: ImageSendFailure.tooManyPicked, detail: '6'),
    );
    expect(events, isEmpty);
    expect(h.injects, isEmpty);

    h.controller.dismissImageFailure();
    h.picker.nextRefs = const <PickedImageRef>[];
    expect(await h.controller.sendImage(), isNull);
    expect(h.controller.imageFailure, isNull);
    expect(h.controller.imageBatchSummary, isNull);
    await h.dispose();
  });

  test('Notes mode saves multiple pictures sequentially offline with no frames',
      () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(cloudInstance: true);
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
      _TrackedRef('2', _sizedPng(3), events),
    ];

    expect(await h.controller.sendImage(), isNull);
    expect(events, <String>['read:0', 'read:1', 'read:2']);
    expect(h.injects, isEmpty);
    expect(h.store.entries, hasLength(3));
    expect(
      h.store.entries.every((TimelineEntry e) => e.delivery == Delivery.none),
      isTrue,
    );
    expect(h.controller.imageBatchSummary, isNull);
    await h.dispose();
  });

  test('Screen closed or controller disposed mid-batch never enqueues unstarted items',
      () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
    h.connect();
    final List<_TrackedRef> refs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
      _TrackedRef('2', _sizedPng(3), events),
    ];
    h.picker.nextRefs = refs;

    final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(h.injects, hasLength(1));

    // Close screen while #1 is waiting in-flight and #2/#3 have not started.
    h.imageSend.abortForScreenClose();
    await runFuture;
    await h.controller.outbox.drain();

    expect(refs[1].reads, 0);
    expect(refs[2].reads, 0);
    expect(h.injects, hasLength(1));
    expect(
      h.controller.imageBatchSummary,
      ImageBatchSummary(
        total: 3,
        succeeded: 0,
        failed: 0,
        unstarted: 2,
        inFlight: 1,
        abortReason: ImageBatchAbortReason.screenClosed,
        instanceId: h.session.connectedInstanceId,
      ),
    );
    await h.dispose();
  });

  test('Double tap starts only one batch while first is running', () async {
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(channel: ServerChannel.cloudRelay);
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
    ];

    final Future<ImageSendFailure?> first = h.controller.sendImage();
    final Future<ImageSendFailure?> second = h.controller.sendImage();
    expect(await second, isNull);
    expect(h.picker.calls, 1);

    await Future<void>.delayed(const Duration(milliseconds: 20));
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects[0].data! as Map);
    h.pushVerdict(
      requestId: p1['request_id']! as String,
      entryId: p1['entry_id']! as String,
      ok: true,
    );
    await Future<void>.delayed(const Duration(milliseconds: 20));
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p2['request_id']! as String,
      entryId: p2['entry_id']! as String,
      ok: true,
    );
    await first;
    expect(h.injects, hasLength(2));
    await h.dispose();
  });

  test('LAN HTTP INJECT_FOCUS_LOST pauses before next picture and stops cleanly on Leave',
      () async {
    int count = 0;
    final List<String> events = <String>[];
    final _BatchHarness h = _BatchHarness(
      channel: ServerChannel.lan,
      httpPoster: (
        Uri url,
        String token,
        Uint8List body,
        ImageUploadProgress? onProgress, {
        String? pin,
      }) async {
        count++;
        final Map<String, Object?> decoded =
            (jsonDecode(utf8.decode(body)) as Map).cast<String, Object?>();
        final Map<String, Object?> req =
            (decoded['request'] as Map).cast<String, Object?>();
        final String reqId = req['request_id']! as String;
        onProgress?.call(1, 1);
        final bool ok = count != 2;
        return (
          status: 200,
          body: jsonEncode(<String, Object?>{
            'ok': ok,
            'mode': ok ? 'clipboard' : 'cached',
            'request_id': reqId,
            'entry_id': req['entry_id'],
            if (!ok) 'error': 'INJECT_FOCUS_LOST',
          }),
        );
      },
    );
    h.connect();
    final List<_TrackedRef> refs = <_TrackedRef>[
      _TrackedRef('0', _sizedPng(1), events),
      _TrackedRef('1', _sizedPng(2), events),
      _TrackedRef('2', _sizedPng(3), events),
    ];
    h.picker.nextRefs = refs;

    final Future<ImageSendFailure?> runFuture = h.controller.sendImage();
    await Future<void>.delayed(const Duration(milliseconds: 30));

    expect(count, 2);
    expect(refs[2].reads, 0);
    expect(h.controller.imageBatchFocusLostPrompt?.remainingCount, 1);

    h.controller.resolveImageBatchFocusLost(continueBatch: false);
    await runFuture;
    expect(count, 2);
    expect(refs[2].reads, 0);
    expect(
      h.controller.imageBatchSummary,
      ImageBatchSummary(
        total: 3,
        succeeded: 1,
        failed: 1,
        unstarted: 1,
        abortReason: ImageBatchAbortReason.focusLostLeft,
        instanceId: h.session.connectedInstanceId,
      ),
    );
    await h.dispose();
  });
}
