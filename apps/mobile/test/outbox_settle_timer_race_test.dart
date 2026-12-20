import 'dart:async';
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/diag/diag_log.dart';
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
  Completer<void>? ensureLinkGate;
  Completer<void>? ensureLinkEntered;
  @override
  LiveConnection get liveConnection => _onA;
  @override
  Future<bool> ensureLink() async {
    ensureLinkEntered?.complete();
    ensureLinkEntered = null;
    final Completer<void>? g = ensureLinkGate;
    if (g != null) {
      ensureLinkGate = null;
      await g.future;
    }
    return true;
  }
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
  void onOutboxChanged() {}
}

class _ControllableStore extends InMemoryOutboxStore {
  bool throwOnWrite = false;
  bool throwOnRead = false;
  Completer<void>? nextWriteGate;
  Completer<void>? nextWriteEntered;

  bool holdAfterUpsert = false;
  Completer<void>? afterUpsertEntered;
  Completer<void>? afterUpsertGate;

  @override
  Future<void> upsert(OutboxItem item) async {
    nextWriteEntered?.complete();
    nextWriteEntered = null;
    final Completer<void>? g = nextWriteGate;
    if (g != null) {
      nextWriteGate = null;
      await g.future;
    }
    if (throwOnWrite) throw StateError('injected disk write failure');
    await super.upsert(item);
    if (holdAfterUpsert) {
      holdAfterUpsert = false;
      afterUpsertEntered?.complete();
      afterUpsertEntered = null;
      final Completer<void>? ag = afterUpsertGate;
      if (ag != null) {
        afterUpsertGate = null;
        await ag.future;
      }
    }
  }

  @override
  Future<OutboxItem?> findByRequestId(String requestId) async {
    if (throwOnRead) throw StateError('injected disk read failure');
    return super.findByRequestId(requestId);
  }
}

void main() {
  test(
      '1a+1b (broken disk): watchdog firing during settle_delivered await '
      'does not overwrite delivered shadow with queued or resend on broken disk',
      () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _ControllableStore store = _ControllableStore();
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
        requestId: 'r-disk',
        entryId: 'loc-r-disk',
        wireEntryId: 'loc-r-disk',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      box.drain();
      async.flushMicrotasks();
      expect(host.sends, <String>['r-disk']);

      // Settle suspends on upsert and then disk throws.
      final Completer<void> entered = Completer<void>();
      final Completer<void> gate = Completer<void>();
      store.nextWriteEntered = entered;
      store.nextWriteGate = gate;
      store.throwOnWrite = true;

      unawaited(box.settle(correlationId: 'r-disk', ok: true));
      async.flushMicrotasks();
      expect(entered.isCompleted, isTrue);

      // Watchdog expires while settle's write is in flight.
      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();

      // Now settle's write throws -> lands in _unpersisted; advance past retry backoff.
      gate.complete();
      async.flushMicrotasks();
      async.elapse(const Duration(milliseconds: 200));
      async.flushMicrotasks();

      expect(
        host.sends,
        <String>['r-disk'],
        reason: 'delivered item must not be requeued by watchdog or re-sent',
      );
      expect(box.owedEntryIds, isEmpty);
      box.dispose();
    });
  });

  test(
      '1a+1c (healthy disk): retry timer firing during settle_delivered await '
      'does not arm another retry timer after settle completes', () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _Host host = _Host();
      final _ControllableStore store = _ControllableStore();
      bool linkUp = false;
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(milliseconds: 20),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 20)],
        retryLinkUp: () => linkUp,
        pcAway: (known: () => true, writeRows: (_) {}),
      );

      // Direct-send style queued item with live first-attempt guard (40 ms).
      box.enqueueText(
        requestId: 'r-healthy',
        entryId: 'loc-r-healthy',
        wireEntryId: 'loc-r-healthy',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
        sendFirstFrame: () => true,
      );
      async.flushMicrotasks();

      // Advance so first-attempt guard fires at 40 ms while settle holds the lock.
      final Completer<void> writeEntered = Completer<void>();
      final Completer<void> writeGate = Completer<void>();
      store.nextWriteEntered = writeEntered;
      store.nextWriteGate = writeGate;
      unawaited(box.settle(correlationId: 'r-healthy', ok: true));
      async.flushMicrotasks();
      expect(writeEntered.isCompleted, isTrue);

      async.elapse(const Duration(milliseconds: 45));
      async.flushMicrotasks();

      writeGate.complete();
      async.flushMicrotasks();
      linkUp = true;
      async.elapse(const Duration(seconds: 70));
      async.flushMicrotasks();

      expect(
        DiagLog.instance.snapshot().where((String l) =>
            l.contains('outbox.pc_away_promise_waits') ||
            l.contains('outbox.no_answer_retry_armed')),
        isEmpty,
        reason: 'settled item must not re-arm a retry timer on healthy disk',
      );
      expect(host.sends, isEmpty);
      box.dispose();
    });
  });

  test(
      '1b: outboxPersistItem never overwrites a delivered memory copy even '
      'on a failing disk', () async {
    final _Host host = _Host();
    final _ControllableStore store = _ControllableStore();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    await box.enqueueText(
      requestId: 'r-cas',
      entryId: 'loc-r-cas',
      wireEntryId: 'loc-r-cas',
      source: 'stt',
      text: 'hello',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
    );
    await box.drain();
    final OutboxItem expectedInflight = (await store.findByRequestId('r-cas'))!;
    expect(expectedInflight.state, OutboxDeliveryState.inflight);

    store.throwOnWrite = true;
    await box.settle(correlationId: 'r-cas', ok: true);

    await outboxPersistItem(
      box,
      expectedInflight.copyWith(
        state: OutboxDeliveryState.queued,
        lastRefusalNote: 'INJECT_NO_RESULT',
      ),
      op: 'stale_watchdog',
    );
    expect(box.owedEntryIds, isEmpty);
    expect(box.pendingCountTotal, 0);
    await box.drain();
    expect(host.sends, <String>['r-cas']);
    box.dispose();
  });

  test(
      '1c: _onNoAnswerRetryDue returns early without acting when item is not queued',
      () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _Host host = _Host();
      final _ControllableStore store = _ControllableStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        inflightTimeout: const Duration(seconds: 5),
        noAnswerBackoff: const <Duration>[Duration(milliseconds: 20)],
        retryLinkUp: () => false,
        pcAway: (known: () => true, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'r-nonq',
        entryId: 'loc-r-nonq',
        wireEntryId: 'loc-r-nonq',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      // Drain moves item to inflight (no longer queued); simulate a still-live
      // retry timer firing while state is inflight.
      box.drain();
      async.flushMicrotasks();
      expect(host.sends, <String>['r-nonq']);
      outboxArmNoAnswerRetry(box, 'r-nonq');

      async.elapse(const Duration(milliseconds: 30));
      async.flushMicrotasks();

      expect(
        DiagLog.instance.snapshot().where(
            (String l) => l.contains('outbox.no_answer_retry_skipped')),
        isEmpty,
        reason: 'non-queued item must return before link/away handling',
      );
      box.dispose();
    });
  });

  test(
      '1d: _holdOutUntil is enforced before settle_requeued write completes and '
      'rechecked inside _attempt so retry_after_ms is honoured', () {
    fakeAsync((FakeAsync async) {
      final _Host host = _Host();
      final _ControllableStore store = _ControllableStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      box.enqueueText(
        requestId: 'r-hold',
        entryId: 'loc-r-hold',
        wireEntryId: 'loc-r-hold',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      box.drain();
      async.flushMicrotasks();
      expect(host.sends, <String>['r-hold']);

      // settle_requeued writes `queued` to store and suspends before returning.
      final Completer<void> afterEntered = Completer<void>();
      final Completer<void> afterGate = Completer<void>();
      store.holdAfterUpsert = true;
      store.afterUpsertEntered = afterEntered;
      store.afterUpsertGate = afterGate;
      unawaited(box.settle(
        correlationId: 'r-hold',
        ok: false,
        code: 'INJECT_CLOUD_IMAGE_QUOTA_EXCEEDED',
        retryAfterMs: 60000,
      ));
      async.flushMicrotasks();
      expect(afterEntered.isCompleted, isTrue);

      // Concurrent drain fires after `queued` is on disk while settle_requeued is still awaiting return!
      unawaited(box.drain());
      async.flushMicrotasks();
      afterGate.complete();
      async.flushMicrotasks();

      expect(
        host.sends,
        <String>['r-hold'],
        reason: 'holdOutUntil must already be active before settle_requeued returns',
      );

      // Also verify _attempt rechecks _holdOutUntil when settle_requeued lands
      // while a drain is already paused inside ensureLink() after loading queued.
      unawaited(box.enqueueText(
        requestId: 'r-hold2',
        entryId: 'loc-r-hold2',
        wireEntryId: 'loc-r-hold2',
        source: 'stt',
        text: 'hello2',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      ));
      async.flushMicrotasks();
      final Completer<void> linkEntered = Completer<void>();
      final Completer<void> linkGate = Completer<void>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkGate = linkGate;
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      unawaited(box.settle(
        correlationId: 'r-hold2',
        ok: false,
        code: 'INJECT_CLOUD_IMAGE_QUOTA_EXCEEDED',
        retryAfterMs: 60000,
      ));
      async.flushMicrotasks();
      linkGate.complete();
      async.flushMicrotasks();
      expect(
        host.sends,
        <String>['r-hold'],
        reason: '_attempt must recheck _holdOutUntil before resending',
      );
      box.dispose();
    });
  });
}
