import 'dart:async';
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show InjectOrigin;
import 'package:flutter_test/flutter_test.dart';

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _Host implements OutboxDrainHost {
  final List<String> sends = <String>[];
  Completer<bool>? holdSendCompleter;
  Completer<void>? sendEntered;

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
    final Completer<bool>? c = holdSendCompleter;
    if (c != null) {
      holdSendCompleter = null;
      sendEntered?.complete();
      sendEntered = null;
      return c.future;
    }
    return true;
  }

  @override
  void onOutboxChanged() {}
}

class _RaceStore extends InMemoryOutboxStore {
  bool throwOnNextAttemptUpsert = false;
  bool Function(OutboxItem item)? shouldHoldUpsert;
  Completer<void>? heldUpsertEntered;
  Completer<void>? heldUpsertRelease;
  bool throwWhenHeldUpsertResumes = false;

  Completer<void>? loadPendingGate;
  Completer<void>? loadPendingEntered;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (throwOnNextAttemptUpsert &&
        item.state == OutboxDeliveryState.inflight) {
      throwOnNextAttemptUpsert = false;
      throw StateError('injected attempt upsert failure');
    }
    if (shouldHoldUpsert?.call(item) ?? false) {
      shouldHoldUpsert = null;
      heldUpsertEntered?.complete();
      heldUpsertEntered = null;
      await heldUpsertRelease?.future;
      if (throwWhenHeldUpsertResumes) {
        throwWhenHeldUpsertResumes = false;
        throw StateError('stalled upsert failed');
      }
    }
    return super.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() async {
    final Completer<void>? g = loadPendingGate;
    if (g != null) {
      loadPendingGate = null;
      loadPendingEntered?.complete();
      loadPendingEntered = null;
      await g.future;
    }
    return super.loadPending();
  }
}

void main() {
  test(
      'A1(a): degraded-disk requeue throw during/after settle_delivered '
      'never resurrects queued or sends a delivered sentence twice', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _RaceStore store = _RaceStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(seconds: 5),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 50)],
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'a1a',
        entryId: 'loc-a1a',
        wireEntryId: 'loc-a1a',
        source: 'stt',
        text: 'never type twice',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();

      // Fail attempt write so item lives in shadow with state=inflight.
      store.throwOnNextAttemptUpsert = true;
      box.drain();
      async.flushMicrotasks();
      expect(store.throwOnNextAttemptUpsert, isFalse);
      expect(host.sends, <String>['a1a']);

      // Watchdog starts requeue and suspends inside upsert(queued).
      final Completer<void> reqEntered = Completer<void>();
      final Completer<void> reqRelease = Completer<void>();
      store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'a1a' &&
          i.state == OutboxDeliveryState.queued &&
          i.lastRefusalNote == 'INJECT_NO_RESULT';
      store.heldUpsertEntered = reqEntered;
      store.heldUpsertRelease = reqRelease;
      store.throwWhenHeldUpsertResumes = true;

      async.elapse(const Duration(seconds: 6));
      expect(reqEntered.isCompleted, isTrue);

      // While watchdog write is pending, settle arrives on a recovering disk.
      unawaited(box.settle(correlationId: 'a1a', ok: true));
      async.flushMicrotasks();

      // Stalled watchdog write wakes up and throws.
      reqRelease.complete();
      async.flushMicrotasks();

      expect(box.pendingCountFor(null), 0);
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(
        host.sends,
        <String>['a1a'],
        reason: 'delivered sentence must never be sent twice after catch rollback',
      );
      box.dispose();
    });
  });

  test(
      'A1(b): out-of-order requeue upsert completing after settle_delivered '
      'never rolls disk or memory back to queued', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _RaceStore store = _RaceStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(seconds: 5),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 50)],
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'a1b',
        entryId: 'loc-a1b',
        wireEntryId: 'loc-a1b',
        source: 'stt',
        text: 'once only',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();

      store.throwOnNextAttemptUpsert = true;
      box.drain();
      async.flushMicrotasks();
      expect(store.throwOnNextAttemptUpsert, isFalse);
      expect(host.sends, <String>['a1b']);

      final Completer<void> reqEntered = Completer<void>();
      final Completer<void> reqRelease = Completer<void>();
      store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'a1b' &&
          i.state == OutboxDeliveryState.queued &&
          i.lastRefusalNote == 'INJECT_NO_RESULT';
      store.heldUpsertEntered = reqEntered;
      store.heldUpsertRelease = reqRelease;
      store.throwWhenHeldUpsertResumes = false;

      async.elapse(const Duration(seconds: 6));
      expect(reqEntered.isCompleted, isTrue);

      unawaited(box.settle(correlationId: 'a1b', ok: true));
      async.flushMicrotasks();

      reqRelease.complete();
      async.flushMicrotasks();

      expect(box.pendingCountFor(null), 0);
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(
        host.sends,
        <String>['a1b'],
        reason: 'older upsert completing late must not roll back delivered',
      );
      box.dispose();
    });
  });

  test(
      'A9: _promiseIfPcAway never calls writeRows after outboxSettle has '
      'already settled the item', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _RaceStore store = _RaceStore();
      bool settleDone = false;
      final List<String> writesAfterSettle = <String>[];

      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(seconds: 10),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 50)],
        retryLinkUp: () => false,
        pcAway: (
          known: () => true,
          writeRows: (OutboxItem item) {
            if (settleDone) writesAfterSettle.add(item.requestId);
          },
        ),
      );

      box.enqueueText(
        requestId: 'r-away',
        entryId: 'loc-r-away',
        wireEntryId: 'loc-r-away',
        source: 'stt',
        text: 'old message',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> promEntered = Completer<void>();
      final Completer<void> promRelease = Completer<void>();
      store.shouldHoldUpsert = (OutboxItem i) => i.deferPromisedAt != null;
      store.heldUpsertEntered = promEntered;
      store.heldUpsertRelease = promRelease;

      async.elapse(const Duration(seconds: 11));
      expect(promEntered.isCompleted, isTrue);

      unawaited(box
          .settle(
            correlationId: 'r-away',
            ok: false,
            code: 'INJECT_NO_TEXT_TARGET',
          )
          .then((_) => settleDone = true));
      async.flushMicrotasks();

      promRelease.complete();
      async.flushMicrotasks();

      expect(
        writesAfterSettle,
        isEmpty,
        reason: 'pcAway.writeRows must never run after outboxSettle settled',
      );
      box.dispose();
    });
  });

  test(
      'A11(a): settle by entry_id fallback still protects requestId against '
      'watchdog overwrite on degraded disk', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _RaceStore store = _RaceStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(seconds: 5),
        noAnswerBackoff: const <Duration>[Duration(seconds: 20)],
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'e11-rid',
        entryId: 'loc-e11',
        wireEntryId: null,
        source: 'manual',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      box.drain();
      async.flushMicrotasks();
      expect(host.sends, <String>['e11-rid']);

      final Completer<void> findEntered = Completer<void>();
      final Completer<void> findRelease = Completer<void>();
      store.loadPendingEntered = findEntered;
      store.loadPendingGate = findRelease;

      unawaited(box.settle(correlationId: 'loc-e11', ok: true));
      async.flushMicrotasks();
      expect(findEntered.isCompleted, isTrue);

      final Completer<void> wdEntered = Completer<void>();
      final Completer<void> wdRelease = Completer<void>();
      bool isWatchdogRequeue(OutboxItem i) =>
          i.requestId == 'e11-rid' &&
          i.state == OutboxDeliveryState.queued &&
          i.lastRefusalNote == 'INJECT_NO_RESULT';
      store.shouldHoldUpsert = isWatchdogRequeue;
      store.heldUpsertEntered = wdEntered;
      store.heldUpsertRelease = wdRelease;
      store.throwWhenHeldUpsertResumes = true;

      async.elapse(const Duration(seconds: 6));
      expect(wdEntered.isCompleted, isTrue);

      findRelease.complete();
      async.flushMicrotasks();

      wdRelease.complete();
      async.flushMicrotasks();

      expect(box.pendingCountFor(null), 0);
      expect(async.pendingTimers, isEmpty);
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(host.sends, <String>['e11-rid']);
      box.dispose();
    });
  });

  test(
      'A11(b): post-send watchdog is not armed if settle already landed while '
      'send awaited, and overflow eviction cancels armed watchdogs', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _RaceStore store = _RaceStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        capacity: 1,
        inflightTimeout: const Duration(seconds: 5),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 50)],
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'slow-send',
        entryId: 'loc-slow',
        wireEntryId: 'loc-slow',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();

      final Completer<bool> sendCompleter = Completer<bool>();
      final Completer<void> sendEntered = Completer<void>();
      host.holdSendCompleter = sendCompleter;
      host.sendEntered = sendEntered;

      unawaited(box.drain());
      async.flushMicrotasks();
      expect(sendEntered.isCompleted, isTrue);

      // Answer arrives while host.send is still awaiting.
      unawaited(box.settle(correlationId: 'slow-send', ok: true));
      async.flushMicrotasks();

      // Send finishes returning true; must NOT leave an active watchdog timer.
      sendCompleter.complete(true);
      async.flushMicrotasks();
      expect(
        async.pendingTimers,
        isEmpty,
        reason: 'settled item must not arm a post-send watchdog timer',
      );

      // Inflight item evicted by overflow must have its watchdog cancelled.
      box.enqueueText(
        requestId: 'ov-0',
        entryId: 'loc-ov-0',
        wireEntryId: 'loc-ov-0',
        source: 'manual',
        text: 'victim',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      unawaited(box.drain());
      async.flushMicrotasks();

      box.enqueueText(
        requestId: 'ov-1',
        entryId: 'loc-ov-1',
        wireEntryId: 'loc-ov-1',
        source: 'manual',
        text: 'keeper',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      unawaited(box.settle(correlationId: 'ov-1', ok: true));
      async.flushMicrotasks();
      expect(
        async.pendingTimers,
        isEmpty,
        reason: 'overflow victim watchdog must be cancelled at eviction',
      );
      box.dispose();
    });
  });
}
