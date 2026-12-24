import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException;
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_downscale.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_thumbnail.dart';
import 'package:flowmic/src/session/image_upload.dart';
import 'package:flowmic/src/session/manual_delivery.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/inbound_payloads.dart' show InjectResult;
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/banner_queue.dart' show BannerIds;
import 'package:flowmic/src/ui/chat_banner_sources.dart';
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

class _TrackedRef implements PickedImageRef {
  _TrackedRef(this.id, this._bytes, {this.onRead});

  final String id;
  final Uint8List _bytes;
  final Future<void> Function()? onRead;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    if (onRead != null) await onRead!();
    return _bytes;
  }
}

class _MutablePicker implements ImagePickerPort, ImageMultiPickerPort {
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

/// NR-385 — wait for the step itself, not for a number of milliseconds: these
/// cases used to sleep 20-80 ms and look, and on a loaded machine the send had
/// not got there yet. The limit is only for a run in which it never does.
Future<void> _until(bool Function() done, String what) async {
  final Stopwatch waited = Stopwatch()..start();
  while (!done()) {
    if (waited.elapsed > const Duration(seconds: 20)) {
      fail('never happened: $what');
    }
    await Future<void>.delayed(const Duration(milliseconds: 1));
  }
}

class _SyncResultTransport extends FakeSocketTransport {
  void Function(_SyncResultTransport self, EventEnvelope env)? onInjectEmit;

  @override
  void emit(String event, Object? payload) {
    super.emit(event, payload);
    if (event == FlowMicEvents.injectRequest && onInjectEmit != null) {
      onInjectEmit!(this, emitted.last);
    }
  }
}

class _OutcomeHarness {
  _OutcomeHarness({
    FakeSocketTransport? transport,
    ServerChannel channel = ServerChannel.cloudRelay,
    Duration resultTimeout = const Duration(milliseconds: 120),
    ImageUploadPoster? httpPoster,
    ImageDownscaler? downscaler,
    ThumbnailEncoder? thumbnailEncoder,
  }) {
    this.transport = transport ?? FakeSocketTransport();
    session = newTestSession(
      transport: this.transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController();
    prefs = InMemoryLocalPrefs();
    gate = TimelineSyncGate(transport: this.transport);
    picker = _MutablePicker();
    outboxStore = newTestOutboxStore();
    outboxBlobs = InMemoryOutboxBlobStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: outboxBlobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: gate,
      localPrefs: prefs,
      imagePicker: picker,
      accountIdentity: () => 'user-a@example.com',
      deliveryResultTimeout: resultTimeout,
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder:
          thumbnailEncoder ?? (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: downscaler ?? (Uint8List _, int _) async => null,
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

  void connect() => transport.pushStatus(SocketStatus.connected);

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  void pushVerdict({
    String? requestId,
    required String entryId,
    required bool ok,
    String mode = 'clipboard',
    String? error,
  }) {
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': ok,
      'mode': mode,
      'request_id': ?requestId,
      'entry_id': entryId,
      'error': ?error,
    });
  }

  /// The PC's ok to the next photo sent, one event-loop turn after it leaves.
  ///
  /// NR-385 — for the cases whose OTHER photo has to time out, so the timeout is
  /// short (60 ms): an answer the test body sends has to win a race against it.
  /// A zero timer set at the moment of sending is due before the 60 ms one
  /// whatever the machine does.
  void answerNextSend(_SyncResultTransport t) {
    t.onInjectEmit = (_SyncResultTransport self, EventEnvelope env) {
      self.onInjectEmit = null;
      final Map<String, Object?> req = Map<String, Object?>.from(env.data! as Map);
      Timer.run(() => pushVerdict(
            requestId: req['request_id']! as String,
            entryId: req['entry_id']! as String,
            ok: true,
          ));
    };
  }

  Future<void> dispose() async {
    await controller.dispose();
    destination.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

class _DirectNoConnHost implements ManualDeliveryHost, OutboxDrainHost {
  _DirectNoConnHost({
    required this.store,
    required this.syncGate,
    required this.outboxStore,
    required this.outboxBlobs,
    required SocketTransport transport,
  }) {
    outbox = DeliveryOutbox(
      store: outboxStore,
      blobs: outboxBlobs,
      host: this,
      retryLinkUp: () => canCompose,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    gate = ComposeGate(transport: transport);
    delivery = ManualDelivery(host: this, gate: gate);
  }

  @override
  final TimelineStore store;
  @override
  final TimelineSyncGate syncGate;
  final OutboxStore outboxStore;
  final InMemoryOutboxBlobStore outboxBlobs;
  @override
  late final DeliveryOutbox outbox;
  late final ComposeGate gate;
  late final ManualDelivery delivery;

  bool dropPairing = false;

  @override
  bool get canCompose => true;
  @override
  bool get noPcTarget => false;
  @override
  FlowMode get mode => FlowMode.realtime;
  @override
  Future<void> kickLink() async {}
  @override
  Future<bool> awaitLinkUp(Duration timeout) async => true;
  @override
  LanImageIngress? get lanImageIngress => const LanImageIngress(
        endpoint: 'http://127.0.0.1:41879',
        token: 'tok-a',
      );
  @override
  String? get pcDisplayName => 'PC-A';
  @override
  String? get targetPcId => 'pc-a';
  @override
  String? get deliveryInstanceId => 'standalone|uid-a';
  @override
  void deliveryNotify() {}

  @override
  LiveConnection get liveConnection {
    if (dropPairing) {
      return const LiveConnection(
        machineUid: 'uid-a',
        pairingIdentity: null,
        pcId: null,
        channel: ServerChannel.lan,
      );
    }
    return const LiveConnection(
      machineUid: 'uid-a',
      pairingIdentity: 'standalone|uid-a',
      pcId: 'pc-a',
      channel: ServerChannel.lan,
    );
  }

  @override
  Future<bool> ensureLink() async => true;
  @override
  Future<void> reseedDestination() async {}

  @override
  Future<bool> send(
    OutboxItem item,
    String targetPcId, {
    required InjectOrigin origin,
    Uint8List? imageBytes,
  }) async {
    final bool ok = gate.emitInject(
      InjectRequestPayload(
        text: '',
        source: InjectSource.image,
        injectOrigin: origin,
        requestId: item.requestId,
        entryId: item.entryId,
        imageB64: base64Encode(imageBytes!),
        imageMime: item.imageMime!,
        mode: FlowMode.realtime,
        createdAt: item.createdAt,
        targetPcId: targetPcId,
      ),
    );
    if (ok) delivery.armOutboxSend(item.requestId, item.coveredEntryIds);
    return ok;
  }

  @override
  void onOutboxChanged() {}
}

void main() {
  test(
      'noConnection hold in _imageResolveFirstFrameTarget is NOT counted as '
      'succeeded and retires when late ok arrives', () async {
    final FakeSocketTransport transport = FakeSocketTransport();
    final TimelineStore store = newTestStore();
    final TimelineSyncGate gate = TimelineSyncGate(transport: transport);
    final _DirectNoConnHost host = _DirectNoConnHost(
      store: store,
      syncGate: gate,
      outboxStore: newTestOutboxStore(),
      outboxBlobs: InMemoryOutboxBlobStore(),
      transport: transport,
    );
    final _MutablePicker picker = _MutablePicker();
    int httpPosts = 0;
    final ImageSendController imageSend = ImageSendController(
      host: host,
      gate: host.gate,
      delivery: host.delivery,
      picker: picker,
      rowImages: host.outboxBlobs,
      liveChannel: () => ServerChannel.lan,
      liveConnection: () => const LiveConnection(
        machineUid: 'uid-a',
        pairingIdentity: 'standalone|uid-a',
        pcId: 'pc-a',
        channel: ServerChannel.lan,
      ),
      accountIdentity: () => 'user-a@example.com',
      thumbnailEncoder: (Uint8List _) async {
        // After first photo succeeds, drop pairing for #2's preCheck so
        // _imageResolveFirstFrameTarget holds it with noConnection.
        if (httpPosts == 1) {
          host.dropPairing = true;
        }
        return 'dGh1bWI=';
      },
      downscaler: (Uint8List _, int _) async => null,
      uploadPoster: (Uri _, String _, Uint8List body, ImageUploadProgress? _) async {
        httpPosts++;
        final Map<String, Object?> decoded =
            jsonDecode(utf8.decode(body)) as Map<String, Object?>;
        final Map<String, Object?> req =
            decoded['request']! as Map<String, Object?>;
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
    picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    await imageSend.pickAndSend();
    expect(httpPosts, 1);
    final ImageBatchSummary? summary = imageSend.batchSummaryOnScreen;
    expect(summary, isNotNull);
    expect(summary!.succeeded, 1);
    expect(summary.failed, 1);

    // Late drain delivers #2 and retires the failure summary.
    host.dropPairing = false;
    await host.outbox.drain();
    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(injects.single.data! as Map);
    final InjectResult r2 = InjectResult.tryFromJson(<String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'request_id': p2['request_id'],
      'entry_id': p2['entry_id'],
    })!;
    host.delivery.applyInjectResult(r2, store);
    imageSend.onInjectSettled(r2, host.delivery, 5);

    expect(imageSend.batchSummaryOnScreen, isNull);
    imageSend.dispose();
    host.delivery.dispose();
    host.outbox.dispose();
    store.dispose();
    await transport.close();
  });

  test(
      'Cloud socket synchronous inject:result(ok: false, INJECT_FAILED) inside '
      'emitInject counts failure, waits no timeout, and never restores waiting progress',
      () async {
    final _SyncResultTransport transport = _SyncResultTransport();
    final _OutcomeHarness h = _OutcomeHarness(
      transport: transport,
      // Longer than [_until] waits: #2 can only have started because #1 was
      // settled, never because #1 timed out.
      resultTimeout: const Duration(minutes: 1),
    );
    h.connect();
    late final void Function() checkAfterFirst;
    transport.onInjectEmit = (_SyncResultTransport self, EventEnvelope env) {
      self.onInjectEmit = null;
      final Map<String, Object?> req =
          Map<String, Object?>.from(env.data! as Map);
      final InjectResult r = InjectResult.tryFromJson(<String, Object?>{
        'ok': false,
        'mode': 'clipboard',
        'request_id': req['request_id'],
        'entry_id': req['entry_id'],
        'error': 'INJECT_FAILED',
      })!;
      h.controller.delivery.applyInjectResult(r, h.store);
      h.controller.imageSend.onInjectSettled(r, h.controller.delivery, 0);
      // Right after synchronous settlement, progress must already be cleared
      // and stay cleared once emitInject returns.
      scheduleMicrotask(checkAfterFirst);
    };
    ImageSendStage? stageSeenRightAfterFirstEmit;
    checkAfterFirst = () {
      stageSeenRightAfterFirstEmit =
          h.controller.imageSend.progress.value?.stage;
    };
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await _until(() => h.injects.length == 2, 'photo #2 leaves');

    // Must have moved to #2 without waiting out #1's timeout AND must not have
    // restored waitingSocketAck after #1 already settled synchronously.
    expect(h.injects, hasLength(2));
    expect(stageSeenRightAfterFirstEmit, isNot(ImageSendStage.waitingSocketAck));
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p2['request_id']! as String,
      entryId: p2['entry_id']! as String,
      ok: true,
    );
    await run;

    final ImageBatchSummary? summary =
        h.controller.imageSend.batchSummaryOnScreen;
    expect(summary, isNotNull);
    expect(summary!.succeeded, 1);
    expect(summary.failed, 1);
    expect(h.controller.imageSend.progress.value, isNull);
    await h.dispose();
  });

  test(
      'LAN HTTP settledAlready with INJECT_FOCUS_LOST before noAnswer pauses '
      'batch instead of counting succeeded', () async {
    late final _OutcomeHarness h;
    final _TrackedRef ref2 = _TrackedRef('1', _kPng);
    h = _OutcomeHarness(
      channel: ServerChannel.lan,
      httpPoster: (Uri _, String _, Uint8List body, _) async {
        final Map<String, Object?> decoded =
            jsonDecode(utf8.decode(body)) as Map<String, Object?>;
        final Map<String, Object?> req =
            decoded['request']! as Map<String, Object?>;
        // Mirror socket arrives BEFORE HTTP completes with noAnswer.
        h.pushVerdict(
          requestId: req['request_id']! as String,
          entryId: req['entry_id']! as String,
          ok: false,
          error: 'INJECT_FOCUS_LOST',
        );
        await Future<void>.delayed(Duration.zero);
        return (
          status: 200,
          body: jsonEncode(<String, Object?>{'error': 'INJECT_RESULT_TIMEOUT'}),
        );
      },
    );
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[_TrackedRef('0', _kPng), ref2];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await _until(
        () =>
            h.controller.imageSend.focusLostPromptOnScreen != null ||
            ref2.reads > 0,
        'the batch pauses on the prompt (or wrongly goes on to photo #2)');
    await pumpEventQueue();

    expect(ref2.reads, 0);
    expect(
      h.controller.imageSend.focusLostPromptOnScreen?.errorCode,
      'INJECT_FOCUS_LOST',
    );

    h.controller.resolveImageBatchFocusLost(continueBatch: false);
    await run;
    final ImageBatchSummary? summary =
        h.controller.imageSend.batchSummaryOnScreen;
    expect(summary, isNotNull);
    expect(summary!.succeeded, 0);
    expect(summary.failed, 1);
    expect(summary.unstarted, 1);
    expect(summary.abortReason, ImageBatchAbortReason.focusLostLeft);
    await h.dispose();
  });

  test(
      'Malformed HTTP verdict (null verdictJson / parse fail) with ok:true '
      'counts as failed, not succeeded', () async {
    int count = 0;
    final _OutcomeHarness h = _OutcomeHarness(
      channel: ServerChannel.lan,
      httpPoster: (Uri _, String _, Uint8List body, _) async {
        count++;
        final Map<String, Object?> decoded =
            jsonDecode(utf8.decode(body)) as Map<String, Object?>;
        final Map<String, Object?> req =
            decoded['request']! as Map<String, Object?>;
        if (count == 1) {
          // Schema-invalid verdict payload -> InjectResult.tryFromJson is null.
          return (status: 200, body: 'not-json');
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
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    await h.controller.sendImage();
    final ImageBatchSummary? summary =
        h.controller.imageSend.batchSummaryOnScreen;
    expect(summary, isNotNull);
    expect(summary!.total, 2);
    expect(summary.succeeded, 1);
    expect(summary.failed, 1);
    expect(h.store.entries.last.status, EntryStatus.failed);
    expect(h.store.entries.first.status, EntryStatus.injected);
    await h.dispose();
  });

  test(
      'Mismatched non-empty request_id with matching entry_id does NOT clear '
      'waiting progress or settle active waiter', () async {
    final _OutcomeHarness h = _OutcomeHarness(
      resultTimeout: const Duration(minutes: 1), // no timeout plays a part here
    );
    h.connect();
    final _TrackedRef ref2 = _TrackedRef('1', _kPng);
    h.picker.nextRefs = <_TrackedRef>[_TrackedRef('0', _kPng), ref2];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await _until(
        () =>
            h.controller.imageSend.progressOnScreen?.stage ==
            ImageSendStage.waitingSocketAck,
        'photo #1 waits for its verdict');
    expect(h.injects, hasLength(1));
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects[0].data! as Map);
    final String req1 = p1['request_id']! as String;
    final String entry1 = p1['entry_id']! as String;

    expect(
      h.controller.imageSend.progressOnScreen?.stage,
      ImageSendStage.waitingSocketAck,
    );

    // Push verdict with SAME entry_id but DIFFERENT non-empty request_id.
    h.pushVerdict(
      requestId: 'stale-different-req',
      entryId: entry1,
      ok: true,
    );
    await pumpEventQueue();

    expect(
      h.controller.imageSend.progressOnScreen?.stage,
      ImageSendStage.waitingSocketAck,
    );
    expect(h.injects, hasLength(1));
    expect(ref2.reads, 0);

    // Now push the real request_id for #1, then answer #2.
    h.pushVerdict(requestId: req1, entryId: entry1, ok: true);
    await _until(() => h.injects.length == 2, 'photo #2 leaves');
    expect(h.injects, hasLength(2));
    final Map<String, Object?> p2 =
        Map<String, Object?>.from(h.injects[1].data! as Map);
    h.pushVerdict(
      requestId: p2['request_id']! as String,
      entryId: p2['entry_id']! as String,
      ok: true,
    );
    await run;
    expect(h.controller.imageSend.batchSummaryOnScreen, isNull);
    await h.dispose();
  });

  test(
      'Cloud socket timeout on #1 followed by late ok:true mid-batch reconciles '
      'failed -> succeeded with no false summary', () async {
    final _SyncResultTransport transport = _SyncResultTransport();
    final _OutcomeHarness h = _OutcomeHarness(
      transport: transport,
      resultTimeout: const Duration(milliseconds: 60),
    );
    h.connect();
    final Completer<void> pauseRef2 = Completer<void>();
    final _TrackedRef ref2 =
        _TrackedRef('1', _kPng, onRead: () => pauseRef2.future);
    h.picker.nextRefs = <_TrackedRef>[_TrackedRef('0', _kPng), ref2];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    // #1 gets no answer. #2 is read only once #1 has timed out, and then waits
    // on pauseRef2.
    await _until(() => ref2.reads == 1, 'photo #1 times out, #2 is read');
    expect(h.injects, hasLength(1));
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects[0].data! as Map);

    // Late ok for #1 arrives while batch is still in progress on #2.
    h.pushVerdict(
      requestId: p1['request_id']! as String,
      entryId: p1['entry_id']! as String,
      ok: true,
    );
    await pumpEventQueue();
    h.answerNextSend(transport);
    pauseRef2.complete();
    await run;
    expect(h.injects, hasLength(2));

    expect(
      h.store.entries.every((TimelineEntry e) => e.status == EntryStatus.injected),
      isTrue,
    );
    expect(h.controller.imageSend.batchSummaryOnScreen, isNull);
    await h.dispose();
  });

  test(
      'LAN HTTP unreachable (durable) finishes with failed:1, then post-batch '
      'outbox.drain() + ok:true retires batchSummaryOnScreen', () async {
    int count = 0;
    final _OutcomeHarness h = _OutcomeHarness(
      channel: ServerChannel.lan,
      httpPoster: (Uri _, String _, Uint8List body, _) async {
        count++;
        final Map<String, Object?> decoded =
            jsonDecode(utf8.decode(body)) as Map<String, Object?>;
        final Map<String, Object?> req =
            decoded['request']! as Map<String, Object?>;
        if (count <= 2) {
          throw const SocketException('unreachable');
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
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    await h.controller.sendImage();
    final ImageBatchSummary? beforeDrain =
        h.controller.imageSend.batchSummaryOnScreen;
    expect(beforeDrain, isNotNull);
    expect(beforeDrain!.succeeded, 1);
    expect(beforeDrain.failed, 1);

    // Outbox drains #1 over socket and PC acknowledges it.
    await h.controller.outbox.drain();
    expect(h.injects, hasLength(1));
    final Map<String, Object?> p1 =
        Map<String, Object?>.from(h.injects.single.data! as Map);
    h.pushVerdict(
      requestId: p1['request_id']! as String,
      entryId: p1['entry_id']! as String,
      ok: true,
    );
    await pumpEventQueue();

    expect(h.controller.imageSend.batchSummaryOnScreen, isNull);
    await h.dispose();
  });

  test(
      'Cloud socket final-photo timeout shows BannerIds.imageBatchSummary on '
      'top without ComposeSendFailure.noResult shadowing it', () async {
    final _SyncResultTransport transport = _SyncResultTransport();
    final _OutcomeHarness h = _OutcomeHarness(
      transport: transport,
      resultTimeout: const Duration(milliseconds: 60),
    );
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    h.answerNextSend(transport); // #1 only
    // Let #2 time out completely.
    await h.controller.sendImage();
    expect(h.injects, hasLength(2));
    await Future<void>.delayed(const Duration(milliseconds: 30));

    expect(h.controller.sendFailure, isNull);
    final top = chatBannerSources(
      controller: h.controller,
      strings: AppStrings(AppLocale.en),
      onRetrySendFailure: null,
    ).top;
    expect(top?.id, BannerIds.imageBatchSummary);
    await h.dispose();
  });

  test(
      'LAN HTTP pcOffline arriving after mid-batch screenClosed abort moves '
      'inFlight:1 -> 0, failed:1 without stacking single-image banner',
      () async {
    final Completer<void> httpEntered = Completer<void>();
    final Completer<({int status, String body})> httpRelease =
        Completer<({int status, String body})>();
    final _OutcomeHarness h = _OutcomeHarness(
      channel: ServerChannel.lan,
      httpPoster: (Uri _, String _, Uint8List _, _) {
        if (!httpEntered.isCompleted) httpEntered.complete();
        return httpRelease.future;
      },
    );
    h.connect();
    h.picker.nextRefs = <_TrackedRef>[
      _TrackedRef('0', _kPng),
      _TrackedRef('1', _kPng),
    ];

    final Future<ImageSendFailure?> run = h.controller.sendImage();
    await httpEntered.future;
    h.controller.imageSend.abortForScreenClose();

    expect(h.controller.imageSend.batchSummaryForConnections?.inFlight, 1);
    expect(h.controller.imageSend.batchSummaryForConnections?.unstarted, 1);

    httpRelease.complete((
      status: 200,
      body: jsonEncode(<String, Object?>{'error': 'INJECT_PC_OFFLINE'}),
    ));
    await run;

    final ImageBatchSummary? summary =
        h.controller.imageSend.batchSummaryForConnections;
    expect(summary, isNotNull);
    expect(summary!.inFlight, 0);
    expect(summary.failed, 1);
    expect(summary.unstarted, 1);
    expect(h.controller.imageFailure, isNull);
    await h.dispose();
  });
}
