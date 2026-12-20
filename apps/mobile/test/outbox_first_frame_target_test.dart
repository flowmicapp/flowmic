import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart' show ComposeSendFailure;
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/status_badge.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

class _RealHttpOverrides extends HttpOverrides {}

Future<T> _withRealHttp<T>(Future<T> Function() body) =>
    HttpOverrides.runWithHttpOverrides<Future<T>>(body, _RealHttpOverrides());

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => _kPng;
}

class _GatedOutboxStore implements OutboxStore {
  final InMemoryOutboxStore inner = InMemoryOutboxStore();
  Completer<void>? upsertGate;
  Completer<void>? upsertEntered;

  @override
  Future<void> upsert(OutboxItem item) async {
    upsertEntered?.complete();
    upsertEntered = null;
    final Completer<void>? g = upsertGate;
    if (g != null) await g.future;
    return inner.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() => inner.loadPending();

  @override
  Future<List<OutboxItem>> loadAll() => inner.loadAll();

  @override
  Future<OutboxItem?> findByRequestId(String requestId) =>
      inner.findByRequestId(requestId);
}

class _GatedBlobStore implements OutboxBlobStore {
  final InMemoryOutboxBlobStore inner = InMemoryOutboxBlobStore();
  Completer<void>? putGate;
  Completer<void>? putEntered;

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    putEntered?.complete();
    putEntered = null;
    final Completer<void>? g = putGate;
    if (g != null) await g.future;
    return inner.put(requestId: requestId, bytes: bytes, extension: extension);
  }

  @override
  Future<Uint8List?> read(String path) => inner.read(path);

  @override
  Future<void> discard(String path) => inner.discard(path);

  @override
  Future<String?> pathFor(String requestId) => inner.pathFor(requestId);

  @override
  Future<bool> exists(String path) => inner.exists(path);

  @override
  Future<int?> sizeOf(String path) => inner.sizeOf(path);
}

class _KickAwareTransport extends FakeSocketTransport {
  Completer<void>? disconnectEntered;
  Completer<void>? holdReconnect;

  @override
  Future<void> disconnect() async {
    pushStatus(SocketStatus.disconnected);
    disconnectEntered?.complete();
    disconnectEntered = null;
    final Completer<void>? g = holdReconnect;
    if (g != null) await g.future;
  }
}

MobileSession _pcA({
  String channel = 'saas',
  String endpoint = 'wss://relay.example.com',
  String pcId = 'pc-A-relay',
  String instanceId = 'inst-A-relay',
}) =>
    MobileSession(
      token: 'tok-A-$pcId-abcdefghijklmnopqrstuvwxyz',
      endpoint: endpoint,
      channel: channel,
      pcInstanceId: instanceId,
      pairingId: 'pair-A-$pcId',
      pcId: pcId,
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );

MobileSession _pcB({
  String channel = 'saas',
  String endpoint = 'wss://relay-b.example.com',
  String pcId = 'pc-B-relay',
  String instanceId = 'inst-B-relay',
}) =>
    MobileSession(
      token: 'tok-B-$pcId-abcdefghijklmnopqrstuvwxyz',
      endpoint: endpoint,
      channel: channel,
      pcInstanceId: instanceId,
      pairingId: 'pair-B-$pcId',
      pcId: pcId,
      pcMachineUid: 'machine-uid-BBBB',
      pcName: 'Computer B',
    );

class _Rig {
  _Rig({bool withPicker = false}) {
    transport = _KickAwareTransport()..connectSucceeds = true;
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    outboxStore = _GatedOutboxStore();
    blobs = _GatedBlobStore();
    timeline = newTestStore();
    destination = DestinationController();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
      session: session,
      store: timeline,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      imagePicker: withPicker ? _FixedPicker() : null,
    );
  }

  late final _KickAwareTransport transport;
  late final PttSession session;
  late final _GatedOutboxStore outboxStore;
  late final _GatedBlobStore blobs;
  late final TimelineStore timeline;
  late final DestinationController destination;
  late final ChatController controller;
  bool _disposed = false;

  Future<void> init() async {
    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
  }

  void switchTo(
    MobileSession target, {
    required ServerChannel channel,
  }) {
    session.applyPairedIdentity(target);
    session.reconnect.configure(
      url: target.endpoint,
      token: target.token,
      replaceToken: true,
    );
    session.serverChannel.value = channel;
    session.noteRoomJoined(atHomeNode: true);
  }

  List<Map<String, Object?>> get injects => transport
      .emittedWhere(FlowMicEvents.injectRequest)
      .map((EventEnvelope e) =>
          (e.data! as Map<Object?, Object?>).cast<String, Object?>())
      .toList();

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    await controller.dispose();
    destination.dispose();
    timeline.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  test(
      'text direct-send: switch A -> B during persist sends nothing to B, '
      'keeps item queued for A, releases claim, row says queued', () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    r.outboxStore.upsertEntered = entered;
    r.outboxStore.upsertGate = gate;

    await r.controller.pttDown();
    await r.controller.pttUp();
    r.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': 'hello computer A',
      'confidence': 0.95,
      'language': 'en',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 400,
    });
    await entered.future;
    expect(r.injects, isEmpty);

    // Switch to Computer B while _persistItem is suspended.
    r.switchTo(_pcB(), channel: ServerChannel.cloudRelay);
    gate.complete();
    r.outboxStore.upsertGate = null;
    await pumpEventQueue();

    expect(
      r.injects,
      isEmpty,
      reason: 'must not send A\'s sentence to Computer B',
    );
    final List<OutboxItem> all = await r.outboxStore.loadAll();
    expect(all, hasLength(1));
    expect(all.single.state, OutboxDeliveryState.queued);
    expect(all.single.destinationMachineUid, 'machine-uid-AAAA');

    final TimelineEntry row = r.timeline.entries.single;
    expect(row.status, EntryStatus.cached);
    expect(row.cachedByVerdict, isFalse);
    expect(
      deliveryFaceOf(
        row,
        queued: r.controller.outbox.queuedEntryIds.contains(row.id),
      ),
      DeliveryFace.queued,
    );

    // Claim was released: switching back to A triggers link-up drain and sends to A.
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);
    await pumpEventQueue();
    expect(r.injects, hasLength(1));
    expect(r.injects.single['target_pc_id'], 'pc-A-relay');
    expect(r.injects.single['text'], 'hello computer A');

    await r.dispose();
  });

  test(
      'resend (reInject): switch A -> B during persist sends nothing to B, '
      'keeps item queued for A, releases claim, row says queued', () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);

    final TimelineEntry oldRow = r.timeline.buildFromUtterance(
      clientId: 'u-old-a',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'resend to A',
    );
    r.timeline.applyInjectResult(
      correlationId: oldRow.id,
      ok: false,
      failureReason: 'INJECT_NO_RESULT',
    );

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    r.outboxStore.upsertEntered = entered;
    r.outboxStore.upsertGate = gate;

    final Future<ComposeSendFailure?> resent =
        r.controller.delivery.reInject(r.timeline.findById(oldRow.id)!);
    await entered.future;
    expect(r.injects, isEmpty);

    r.switchTo(_pcB(), channel: ServerChannel.cloudRelay);
    gate.complete();
    r.outboxStore.upsertGate = null;
    expect(await resent, isNull);
    await pumpEventQueue();

    expect(
      r.injects,
      isEmpty,
      reason: 'must not re-inject A\'s row onto B\'s socket',
    );
    final List<OutboxItem> all = await r.outboxStore.loadAll();
    expect(all, hasLength(1));
    expect(all.single.state, OutboxDeliveryState.queued);
    expect(all.single.destinationMachineUid, 'machine-uid-AAAA');

    final TimelineEntry afterRow = r.timeline.findById(oldRow.id)!;
    expect(afterRow.status, EntryStatus.cached);
    expect(afterRow.cachedByVerdict, isFalse);
    expect(r.controller.delivery.failure, isNull);
    expect(
      deliveryFaceOf(
        afterRow,
        queued: r.controller.outbox.queuedEntryIds.contains(afterRow.id),
      ),
      DeliveryFace.queued,
    );

    // Switch back to A -> link-up drain sends to A.
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);
    await pumpEventQueue();
    expect(r.injects, hasLength(1));
    expect(r.injects.single['target_pc_id'], 'pc-A-relay');

    await r.dispose();
  });

  test(
      'picture over LAN HTTP: switch A -> B during persist sends nothing over '
      'B\'s HTTP ingress, keeps item queued for A, releases claim', () async {
    final List<String> hitsB = <String>[];
    final HttpServer serverB = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => serverB.close(force: true));
    unawaited(serverB.forEach((HttpRequest req) async {
      hitsB.add(req.uri.path);
      final String body = await utf8.decoder.bind(req).join();
      final Map<String, Object?> sent =
          (jsonDecode(body) as Map).cast<String, Object?>();
      final Map<String, Object?> reqJson =
          (sent['request'] as Map).cast<String, Object?>();
      req.response
        ..statusCode = 200
        ..headers.contentType = ContentType.json
        ..write(jsonEncode(<String, Object?>{
          'ok': true,
          'mode': 'clipboard',
          'request_id': reqJson['request_id'],
          'entry_id': reqJson['entry_id'],
        }));
      await req.response.close();
    }));

    final List<String> hitsA = <String>[];
    final HttpServer serverA = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => serverA.close(force: true));
    unawaited(serverA.forEach((HttpRequest req) async {
      hitsA.add(req.uri.path);
      req.response.statusCode = 404;
      await req.response.close();
    }));

    await _withRealHttp(() async {
      final _Rig r = _Rig(withPicker: true);
      addTearDown(r.dispose);
      await r.init();
      r.switchTo(
        _pcA(
          channel: 'standalone',
          endpoint: 'ws://127.0.0.1:${serverA.port}',
          pcId: 'pc-A-lan',
          instanceId: 'inst-A-lan',
        ),
        channel: ServerChannel.lan,
      );

      final Completer<void> entered = Completer<void>();
      final Completer<void> gate = Completer<void>();
      r.outboxStore.upsertEntered = entered;
      r.outboxStore.upsertGate = gate;

      final Future<ImageSendFailure?> sending = r.controller.sendImage();
      await entered.future;

      // Switch to Computer B on LAN while persist is suspended.
      r.switchTo(
        _pcB(
          channel: 'standalone',
          endpoint: 'ws://127.0.0.1:${serverB.port}',
          pcId: 'pc-B-lan',
          instanceId: 'inst-B-lan',
        ),
        channel: ServerChannel.lan,
      );
      gate.complete();
      r.outboxStore.upsertGate = null;
      expect(await sending, isNull);
      await pumpEventQueue();

      expect(
        hitsB,
        isEmpty,
        reason: 'must not POST A\'s picture to B\'s LAN HTTP ingress',
      );
      expect(hitsA, isEmpty);
      expect(r.injects, isEmpty);

      final List<OutboxItem> all = await r.outboxStore.loadAll();
      expect(all, hasLength(1));
      expect(all.single.state, OutboxDeliveryState.queued);
      expect(all.single.destinationMachineUid, 'machine-uid-AAAA');

      final TimelineEntry row = r.timeline.entries.single;
      expect(row.status, EntryStatus.cached);
      expect(r.controller.imageFailure, isNull);
      expect(
        deliveryFaceOf(
          row,
          queued: r.controller.outbox.queuedEntryIds.contains(row.id),
        ),
        DeliveryFace.queued,
      );

      // Claim was released: switching back to A drains the picture to A.
      r.switchTo(
        _pcA(
          channel: 'standalone',
          endpoint: 'ws://127.0.0.1:${serverA.port}',
          pcId: 'pc-A-lan',
          instanceId: 'inst-A-lan',
        ),
        channel: ServerChannel.lan,
      );
      await pumpEventQueue();
      expect(r.injects, hasLength(1));
      expect(r.injects.single['target_pc_id'], 'pc-A-lan');

      await r.dispose();
    });
  });

  test(
      'picture over LAN HTTP: switch A -> B during blob write still freezes A '
      'and sends nothing to B', () async {
    final List<String> hitsB = <String>[];
    final HttpServer serverB = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => serverB.close(force: true));
    unawaited(serverB.forEach((HttpRequest req) async {
      hitsB.add(req.uri.path);
      req.response.statusCode = 500;
      await req.response.close();
    }));

    await _withRealHttp(() async {
      final _Rig r = _Rig(withPicker: true);
      addTearDown(r.dispose);
      await r.init();
      r.switchTo(
        _pcA(
          channel: 'standalone',
          endpoint: 'ws://127.0.0.1:41879',
          pcId: 'pc-A-lan',
          instanceId: 'inst-A-lan',
        ),
        channel: ServerChannel.lan,
      );

      final Completer<void> entered = Completer<void>();
      final Completer<void> gate = Completer<void>();
      r.blobs.putEntered = entered;
      r.blobs.putGate = gate;

      final Future<ImageSendFailure?> sending = r.controller.sendImage();
      await entered.future;

      r.switchTo(
        _pcB(
          channel: 'standalone',
          endpoint: 'ws://127.0.0.1:${serverB.port}',
          pcId: 'pc-B-lan',
          instanceId: 'inst-B-lan',
        ),
        channel: ServerChannel.lan,
      );
      gate.complete();
      r.blobs.putGate = null;
      expect(await sending, isNull);
      await pumpEventQueue();

      expect(hitsB, isEmpty);
      expect(r.injects, isEmpty);
      final List<OutboxItem> all = await r.outboxStore.loadAll();
      expect(all.single.destinationMachineUid, 'machine-uid-AAAA');
      expect(all.single.state, OutboxDeliveryState.queued);

      await r.dispose();
    });
  });

  test(
      'picture over relay: switch A -> B during persist sends nothing to B, '
      'keeps item queued for A, releases claim, row says queued', () async {
    final _Rig r = _Rig(withPicker: true);
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    r.outboxStore.upsertEntered = entered;
    r.outboxStore.upsertGate = gate;

    final Future<ImageSendFailure?> sending = r.controller.sendImage();
    await entered.future;

    r.switchTo(_pcB(), channel: ServerChannel.cloudRelay);
    gate.complete();
    r.outboxStore.upsertGate = null;
    expect(await sending, isNull);
    await pumpEventQueue();

    expect(
      r.injects,
      isEmpty,
      reason: 'must not send A\'s picture on B\'s relay socket',
    );
    final List<OutboxItem> all = await r.outboxStore.loadAll();
    expect(all.single.state, OutboxDeliveryState.queued);
    expect(all.single.destinationMachineUid, 'machine-uid-AAAA');

    final TimelineEntry row = r.timeline.entries.single;
    expect(row.status, EntryStatus.cached);
    expect(r.controller.imageFailure, isNull);
    expect(
      deliveryFaceOf(
        row,
        queued: r.controller.outbox.queuedEntryIds.contains(row.id),
      ),
      DeliveryFace.queued,
    );

    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);
    await pumpEventQueue();
    expect(r.injects, hasLength(1));
    expect(r.injects.single['target_pc_id'], 'pc-A-relay');

    await r.dispose();
  });

  test(
      'picture over relay: switch A -> B during ensureLink sends nothing on '
      'B\'s socket (avoids INJECT_PC_MISMATCH terminal refusal), keeps queued for A',
      () async {
    final _Rig r = _Rig(withPicker: true);
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);

    // First heartbeat misses ({}), causing ensureLink() to kickLink -> disconnect.
    r.transport.ackQueue.add(<String, Object?>{});
    final Completer<void> kicked = Completer<void>();
    final Completer<void> hold = Completer<void>();
    r.transport.disconnectEntered = kicked;
    r.transport.holdReconnect = hold;

    final Future<ImageSendFailure?> sending = r.controller.sendImage();
    await kicked.future;

    // During ensureLink(), user switches to Computer B and B connects.
    r.switchTo(_pcB(), channel: ServerChannel.cloudRelay);
    hold.complete();
    r.transport.holdReconnect = null;
    r.transport.pushStatus(SocketStatus.connected);

    expect(await sending, isNull);
    await pumpEventQueue();

    expect(
      r.injects,
      isEmpty,
      reason: 'emitting target_pc_id=pc-A-relay on B\'s socket would draw '
          'terminal INJECT_PC_MISMATCH',
    );
    final List<OutboxItem> all = await r.outboxStore.loadAll();
    expect(all.single.state, OutboxDeliveryState.queued);
    expect(all.single.destinationMachineUid, 'machine-uid-AAAA');

    final TimelineEntry row = r.timeline.entries.single;
    expect(row.status, EntryStatus.cached);
    expect(r.controller.imageFailure, isNull);
    expect(
      deliveryFaceOf(
        row,
        queued: r.controller.outbox.queuedEntryIds.contains(row.id),
      ),
      DeliveryFace.queued,
    );

    // Verify positive control: INJECT_PC_MISMATCH would have been terminal.
    expect(isTerminalRefusalCode('INJECT_PC_MISMATCH'), isTrue);

    // Back on A -> link-up drain sends picture to A and succeeds.
    r.switchTo(_pcA(), channel: ServerChannel.cloudRelay);
    await pumpEventQueue();
    expect(r.injects, hasLength(1));
    expect(r.injects.single['target_pc_id'], 'pc-A-relay');

    await r.dispose();
  });

  test(
      'POSITIVE CONTROL: Computer A reached over its second channel under a '
      'different pc_id still receives first frames (text & picture ensureLink) '
      'with the live channel\'s resolved target_pc_id', () async {
    final _Rig r = _Rig(withPicker: true);
    addTearDown(r.dispose);
    await r.init();
    // Channel 1 for Computer A (LAN socket).
    final MobileSession aLan = _pcA(
      channel: 'standalone',
      endpoint: 'ws://192.168.1.10:41879',
      pcId: 'pc-A-lan',
      instanceId: 'inst-A-lan',
    );
    // Channel 2 for the SAME Computer A (Cloud Relay under another pc_id).
    final MobileSession aRelay = _pcA(
      channel: 'saas',
      endpoint: 'wss://relay.example.com',
      pcId: 'pc-A-relay',
      instanceId: 'inst-A-relay',
    );

    // 1) Text direct-send switching A-LAN -> A-Relay during persist.
    r.switchTo(aLan, channel: ServerChannel.lan);
    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    r.outboxStore.upsertEntered = entered;
    r.outboxStore.upsertGate = gate;

    await r.controller.pttDown();
    await r.controller.pttUp();
    r.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': 'same machine second channel',
      'confidence': 0.95,
      'language': 'en',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 400,
    });
    await entered.future;

    r.switchTo(aRelay, channel: ServerChannel.cloudRelay);
    gate.complete();
    r.outboxStore.upsertGate = null;
    await pumpEventQueue();

    expect(r.injects, hasLength(1));
    expect(
      r.injects.single['target_pc_id'],
      'pc-A-relay',
      reason: 'target_pc_id must come from A\'s live channel, not enqueuedPcId',
    );
    // Settle the text item so no background link-up drain consumes the ackQueue below.
    r.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'request_id': r.injects.single['request_id'],
      'entry_id': r.injects.single['entry_id'],
      'mode': 'sendinput',
    });
    await pumpEventQueue();

    // 2) Picture switching A-Relay-1 -> A-Relay-2 during ensureLink.
    final MobileSession aRelay2 = _pcA(
      channel: 'saas',
      endpoint: 'wss://relay2.example.com',
      pcId: 'pc-A-relay-2',
      instanceId: 'inst-A-relay-2',
    );
    r.switchTo(aRelay, channel: ServerChannel.cloudRelay);
    await pumpEventQueue();
    r.transport.ackQueue.add(<String, Object?>{});
    final Completer<void> kicked = Completer<void>();
    final Completer<void> hold = Completer<void>();
    r.transport.disconnectEntered = kicked;
    r.transport.holdReconnect = hold;

    final Future<ImageSendFailure?> picSending = r.controller.sendImage();
    await kicked.future;
    // Confirm the picture was already enqueued under aRelay before switching.
    final List<OutboxItem> itemsBeforeSwitch = await r.outboxStore.loadAll();
    expect(
      itemsBeforeSwitch.where((OutboxItem i) => i.kind == OutboxPayloadKind.image).single.enqueuedPcId,
      'pc-A-relay',
    );

    r.switchTo(aRelay2, channel: ServerChannel.cloudRelay);
    hold.complete();
    r.transport.holdReconnect = null;
    r.transport.pushStatus(SocketStatus.connected);

    expect(await picSending, isNull);
    await pumpEventQueue();

    expect(r.injects, hasLength(2));
    expect(r.injects.last['source'], 'image');
    expect(
      r.injects.last['target_pc_id'],
      'pc-A-relay-2',
      reason: 'picture after ensureLink must stamp A\'s live channel pc_id, '
          'not the stale pc_id read before ensureLink',
    );

    await r.dispose();
  });
}
