import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _ThrowingSendHost implements OutboxDrainHost {
  final Set<String> syncThrowIds = <String>{};
  final Set<String> asyncThrowIds = <String>{};
  final Map<String, Completer<bool>> asyncGates = <String, Completer<bool>>{};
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
  }) {
    if (syncThrowIds.remove(item.requestId)) {
      throw StateError('sync emit boom for ${item.requestId}');
    }
    if (asyncThrowIds.remove(item.requestId)) {
      return Future<bool>.error(
        StateError('async emit boom for ${item.requestId}'),
      );
    }
    final Completer<bool>? gate = asyncGates.remove(item.requestId);
    if (gate != null) {
      return gate.future;
    }
    sends.add(item.requestId);
    return Future<bool>.value(true);
  }

  @override
  void onOutboxChanged() => changes++;
}

void main() {
  test(
      'R6 #5a: synchronous throw from host.send is treated as failed send, '
      'does not strand item inflight, continues drain, and arms retry timer', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _ThrowingSendHost host = _ThrowingSendHost()
        ..syncThrowIds.add('req-sync');
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'req-sync',
        entryId: 'e-sync',
        wireEntryId: 'e-sync',
        source: 'voice',
        text: 'hello sync throw',
        mode: 'direct',
        createdAt: DateTime.utc(2026, 12, 17, 0, 0, 1),
      );
      box.enqueueText(
        requestId: 'req-next',
        entryId: 'e-next',
        wireEntryId: 'e-next',
        source: 'voice',
        text: 'following sentence',
        mode: 'direct',
        createdAt: DateTime.utc(2026, 12, 17, 0, 0, 2),
      );
      async.flushMicrotasks();

      late OutboxDrainReport report;
      box.drain().then((OutboxDrainReport r) => report = r);
      async.flushMicrotasks();

      expect(report.held['req-sync'], OutboxAddressRefusal.noConnection);
      expect(report.sent, 1);
      expect(host.sends, <String>['req-next']);
      expect(box.queuedEntryIds, contains('e-sync'));

      OutboxItem? stored;
      store.findByRequestId('req-sync').then((OutboxItem? i) => stored = i);
      async.flushMicrotasks();
      expect(stored?.state, OutboxDeliveryState.queued);
      expect(stored?.lastRefusalNote, 'WIRE_EMIT_FAILED');

      // Armed live retry timer fires and delivers req-sync on retry.
      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();
      expect(host.sends, contains('req-sync'));
    });
  });

  test(
      'R6 #5b: async Future.error from host.send is treated as failed send, '
      'does not strand item inflight, and arms retry timer', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _ThrowingSendHost host = _ThrowingSendHost()
        ..asyncThrowIds.add('req-async');
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'req-async',
        entryId: 'e-async',
        wireEntryId: 'e-async',
        source: 'voice',
        text: 'hello async throw',
        mode: 'direct',
        createdAt: DateTime.utc(2026, 12, 17, 0, 0, 1),
      );
      async.flushMicrotasks();

      late OutboxDrainReport report;
      box.drain().then((OutboxDrainReport r) => report = r);
      async.flushMicrotasks();

      expect(report.held['req-async'], OutboxAddressRefusal.noConnection);
      expect(report.sent, 0);
      expect(box.queuedEntryIds, contains('e-async'));

      OutboxItem? stored;
      store.findByRequestId('req-async').then((OutboxItem? i) => stored = i);
      async.flushMicrotasks();
      expect(stored?.state, OutboxDeliveryState.queued);
      expect(stored?.lastRefusalNote, 'WIRE_EMIT_FAILED');

      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();
      expect(host.sends, <String>['req-async']);
    });
  });

  test(
      'R6 #5c: if settle(ok: true) arrives before host.send rejects asynchronously, '
      'delivered state is never downgraded back to queued', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final Completer<bool> sendGate = Completer<bool>();
      final _ThrowingSendHost host = _ThrowingSendHost()
        ..asyncGates['req-race'] = sendGate;
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'req-race',
        entryId: 'e-race',
        wireEntryId: 'e-race',
        source: 'voice',
        text: 'raced sentence',
        mode: 'direct',
        createdAt: DateTime.utc(2026, 12, 17, 0, 0, 1),
      );
      async.flushMicrotasks();

      OutboxDrainReport? report;
      box.drain().then((OutboxDrainReport r) => report = r);
      async.flushMicrotasks();

      box.settle(correlationId: 'e-race', requestId: 'req-race', ok: true);
      async.flushMicrotasks();

      sendGate.completeError(StateError('late send rejection'));
      async.flushMicrotasks();

      expect(report, isNotNull);
      expect(box.queuedEntryIds, isEmpty);
      expect(box.owedEntryIds, isEmpty);

      OutboxItem? stored;
      store.findByRequestId('req-race').then((OutboxItem? i) => stored = i);
      async.flushMicrotasks();
      expect(stored?.state, OutboxDeliveryState.delivered);
    });
  });
}
