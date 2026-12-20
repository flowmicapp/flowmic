import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/manual_delivery.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _BoxHost implements OutboxDrainHost {
  final List<String> sends = <String>[];
  int changes = 0;

  @override
  LiveConnection get liveConnection => _onA;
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
    sends.add(item.requestId);
    return true;
  }

  @override
  void onOutboxChanged() => changes++;
}

class _ThrowingGate extends ComposeGate {
  _ThrowingGate({required super.transport});

  @override
  bool emitInject(InjectRequestPayload payload) {
    throw StateError('inject serialization failed');
  }
}

class _ManualHost implements ManualDeliveryHost {
  _ManualHost({
    required this.store,
    required this.syncGate,
    required this.outbox,
  });

  @override
  final TimelineStore store;
  @override
  final TimelineSyncGate syncGate;
  @override
  final DeliveryOutbox outbox;

  int notifications = 0;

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
  LanImageIngress? get lanImageIngress => null;
  @override
  String? get pcDisplayName => 'PC-A';
  @override
  String? get targetPcId => _onA.pcId;
  @override
  String? get deliveryInstanceId => _onA.pairingIdentity;
  @override
  void deliveryNotify() => notifications++;
}

void main() {
  test(
      'sendFirstFrame throws: counts as not sent, finishes _admit '
      '(capacity + derived sets + change notify), and next drain sends it', () {
    fakeAsync((FakeAsync async) {
      final _BoxHost host = _BoxHost();
      final DeliveryOutbox box = DeliveryOutbox(
        store: InMemoryOutboxStore(),
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        capacity: 1,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'old1',
        entryId: 'loc_old1',
        wireEntryId: 'loc_old1',
        source: 'manual',
        text: 'older',
        mode: 'realtime',
        createdAt: DateTime.utc(2026, 12, 16),
      );
      async.flushMicrotasks();
      final int changesBefore = host.changes;

      Object? caught;
      OutboxItem? returned;
      box
          .enqueueText(
            requestId: 'spoken',
            entryId: 'loc_spoken',
            wireEntryId: 'loc_spoken',
            source: 'stt',
            text: 'hello',
            mode: 'realtime',
            createdAt: DateTime.utc(2026, 12, 16, 0, 0, 5),
            sendFirstFrame: () => throw StateError('emit blew up'),
          )
          .then((OutboxItem? value) {
        returned = value;
      }).catchError((Object e) {
        caught = e;
      });
      async.flushMicrotasks();

      expect(caught, isNull, reason: 'throw must count as not sent, not escape _admit');
      expect(returned, isNotNull);
      expect(
        box.owedEntryIds,
        contains('loc_spoken'),
        reason: '_refreshDerived must run after a throwing sendFirstFrame',
      );
      expect(box.queuedEntryIds, contains('loc_spoken'));
      expect(
        box.owedEntryIds,
        isNot(contains('loc_old1')),
        reason: '_enforceCapacity must run after a throwing sendFirstFrame',
      );
      expect(host.changes, greaterThan(changesBefore));

      box.drain();
      async.flushMicrotasks();
      expect(host.sends, <String>['spoken']);
      box.dispose();
    });
  });

  test(
      'end-to-end: resend after a throwing first-frame enqueue reuses the original '
      'request_id instead of minting a second one', () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
    );
    final TimelineStore store = newTestStore();
    final OutboxStore outboxStore = newTestOutboxStore();
    final ChatController controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.manual),
    );

    transport.ackQueue.add(<String, Object?>{
      'token': 'tok-item4-0000000000000000000000',
      'pc_name': 'Study PC',
      'pc_instance_id': 'inst-A',
      'pc_machine_uid': 'machine-uid-AAAA',
      'pc_id': 'pc-A-lan',
    });
    await session.pair(PairEntry.parse('1234'), endpoint: 'ws://192.0.2.5:41879');
    session.serverChannel.value = ServerChannel.lan;
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();

    final TimelineEntry row = store.buildFromUtterance(
      clientId: 'u-throw-1',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'never type twice',
    );

    try {
      await controller.outbox.enqueueText(
        requestId: row.clientId,
        entryId: row.id,
        wireEntryId: row.id,
        source: 'stt',
        text: row.displayText,
        mode: row.mode.name,
        createdAt: row.createdAt,
        sendFirstFrameWithTarget: (_) => throw StateError('emit blew up'),
      );
    } on Object {
      // Unfixed _admit throws here and leaves owedEntryIds stale.
    }

    controller.resendEntry(row);
    await pumpEventQueue();

    final List<OutboxItem> pending = await outboxStore.loadAll();
    expect(
      pending.map((OutboxItem i) => i.requestId).toList(),
      <String>['u-throw-1'],
      reason: 'owedEntryIds must contain the failed-emit row so resend reuses u-throw-1',
    );

    final List<String> sentRequestIds = transport.emitted
        .where((EventEnvelope e) => e.name == 'inject:request')
        .map((EventEnvelope e) => (e.data! as Map<Object?, Object?>)['request_id'] as String)
        .toList();
    expect(sentRequestIds, <String>['u-throw-1']);

    await controller.dispose();
    await session.dispose();
  });

  test(
      'ManualDelivery.reInject: throwing emitInject treats throw as failed emit '
      '(wireFailed), completes _admit, and populates owedEntryIds', () async {
    final _BoxHost boxHost = _BoxHost();
    final DeliveryOutbox box = DeliveryOutbox(
      store: InMemoryOutboxStore(),
      blobs: InMemoryOutboxBlobStore(),
      host: boxHost,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    transport.pushStatus(SocketStatus.connected);
    final TimelineStore store = newTestStore();
    final TimelineEntry row = store.buildFromUtterance(
      clientId: 'orig-1',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'resend me',
    );
    final _ManualHost manualHost = _ManualHost(
      store: store,
      syncGate: TimelineSyncGate(transport: transport),
      outbox: box,
    );
    final ManualDelivery manual = ManualDelivery(
      host: manualHost,
      gate: _ThrowingGate(transport: transport),
    );

    final ComposeSendFailure? failure = await manual.reInject(row);
    expect(failure, ComposeSendFailure.wireFailed);
    expect(manual.failure, ComposeSendFailure.wireFailed);
    expect(box.owedEntryIds, contains(row.id));

    manual.dispose();
    box.dispose();
  });
}
