// R5 Item 3 (replaces R1/R3 again() CAS-retry recovery tests): under serialized
// per-requestId sections (`_withItemSection`) and memory-first persistence
// (`_unpersisted` shadow), degraded disk writes keep watchdog/retry recovery
// working for pending items while terminal delivered verdicts never roll back.
// Contract: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.6-a
// rules 6 & 7.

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
  void onOutboxChanged() {}
}

class _DegradingStore extends InMemoryOutboxStore {
  int failNextUpserts = 0;
  bool Function(OutboxItem item)? shouldHoldUpsert;
  Completer<void>? heldUpsertEntered;
  Completer<void>? heldUpsertRelease;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (failNextUpserts > 0) {
      failNextUpserts--;
      throw StateError('injected upsert failure');
    }
    if (shouldHoldUpsert?.call(item) ?? false) {
      shouldHoldUpsert = null;
      heldUpsertEntered?.complete();
      heldUpsertEntered = null;
      await heldUpsertRelease?.future;
      heldUpsertRelease = null;
    }
    return super.upsert(item);
  }
}

class _Rig {
  _Rig(this.fake) {
    box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
  }

  final FakeAsync fake;
  final _Host host = _Host();
  final _DegradingStore store = _DegradingStore();
  late final DeliveryOutbox box;

  void enqueue(String id) {
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'manual',
      text: 'hello',
      mode: 'realtime',
      createdAt: clock.now().toUtc(),
    );
    fake.flushMicrotasks();
  }

  OutboxItem item(String id) {
    OutboxItem? out;
    store.findByRequestId(id).then((OutboxItem? i) => out = i);
    fake.flushMicrotasks();
    return out!;
  }

  int sendsOf(String id) => host.sends.where((String s) => s == id).length;
}

void main() {
  test(
      'degraded-disk attempt & watchdog keep recovering pending items while '
      'degraded-disk delivered settle stops watchdog without re-send', () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _Rig rig = _Rig(async);
      rig.enqueue('inf1');

      // Fail attempt write (inflight lives in _memory/_unpersisted), then fail
      // the 45 s watchdog requeue write too: recovery must still arm backoff and resend.
      rig.store.failNextUpserts = 2;
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('inf1'), 1);

      async.elapse(const Duration(seconds: 46));
      expect(
        DiagLog.instance.snapshot().any(
              (String l) =>
                  l.contains('outbox.persist_degraded') &&
                  l.contains('request_id=inf1'),
            ),
        isTrue,
      );
      async.elapse(const Duration(seconds: 6));
      expect(rig.sendsOf('inf1'), 2,
          reason: 'degraded watchdog write must still re-drain pending item');

      // Now delivered settle lands on a failing disk: cancels watchdog and never re-sends.
      async.elapse(const Duration(seconds: 2));
      rig.store.failNextUpserts = 1;
      unawaited(rig.box.settle(correlationId: 'inf1', ok: true));
      async.flushMicrotasks();

      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
      async.elapse(const Duration(minutes: 2));
      expect(rig.sendsOf('inf1'), 2);

      // Watchdog requeue write racing concurrent settle(ok: true) stays delivered on disk.
      rig.enqueue('inf1_race');
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('inf1_race'), 1);

      final Completer<void> enterWd = Completer<void>();
      final Completer<void> releaseWd = Completer<void>();
      rig.store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'inf1_race' &&
          i.state == OutboxDeliveryState.queued &&
          i.attempts == 1;
      rig.store.heldUpsertEntered = enterWd;
      rig.store.heldUpsertRelease = releaseWd;

      async.elapse(const Duration(seconds: 46));
      expect(enterWd.isCompleted, isTrue);

      unawaited(rig.box.settle(correlationId: 'inf1_race', ok: true));
      async.flushMicrotasks();
      releaseWd.complete();
      async.flushMicrotasks();

      expect(rig.item('inf1_race').state, OutboxDeliveryState.delivered,
          reason: 'section must serialize watchdog requeue before settle(ok: true)');
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
      async.elapse(const Duration(minutes: 2));
      expect(rig.sendsOf('inf1_race'), 1);
      rig.box.dispose();
    });
  });

  test(
      'inflight item racing concurrent settle or degraded attempt write never '
      'stays stranded in inflight', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueue('inf2');

      // Case 1: degraded attempt write + degraded watchdog still re-sends at 52 s.
      rig.store.failNextUpserts = 2;
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('inf2'), 1);

      async.elapse(const Duration(seconds: 52));
      expect(rig.sendsOf('inf2'), 2,
          reason: 'inflight item on degraded disk must recover via watchdog');

      // Case 2: retryable settle racing _attempt's stalled inflight write settles
      // back to queued both in memory and on disk.
      rig.enqueue('inf3');
      final Completer<void> enter = Completer<void>();
      final Completer<void> release = Completer<void>();
      rig.store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'inf3' && i.state == OutboxDeliveryState.inflight;
      rig.store.heldUpsertEntered = enter;
      rig.store.heldUpsertRelease = release;

      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(enter.isCompleted, isTrue);

      unawaited(rig.box.settle(
        correlationId: 'inf3',
        ok: false,
        code: 'INJECT_PC_OFFLINE',
      ));
      async.flushMicrotasks();
      release.complete();
      async.flushMicrotasks();

      expect(rig.item('inf3').state, OutboxDeliveryState.queued,
          reason: 'concurrent retryable settle must serialize after attempt and persist queued');
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 2);
      expect(rig.sendsOf('inf3'), 1);
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('inf3'), 2,
          reason: 'concurrent retryable settle must keep item queued, not inflight');

      // Degraded settle after inflight still stays queued in memory and retries.
      rig.store.failNextUpserts = 1;
      unawaited(rig.box.settle(
        correlationId: 'inf3',
        ok: false,
        code: 'INJECT_PC_OFFLINE',
      ));
      async.flushMicrotasks();
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 2);
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('inf3'), 3);
      rig.box.dispose();
    });
  });

  test(
      'degraded retryable settle clears active no-answer retry per rule 7, '
      'concurrent retry racing ok:true never re-sends, and terminal cancels timers',
      () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _Rig rig = _Rig(async);
      rig.enqueue('ret1');
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('ret1'), 1);

      // Watchdog fires at 45 s -> queued, arms 5 s backoff retry timer.
      async.elapse(const Duration(seconds: 46));
      expect(rig.item('ret1').state, OutboxDeliveryState.queued);

      // Retryable PC answer on a throwing disk still applies in memory and clears
      // the active no-answer retry timer per doc 15 rule 7 (does not fire at 5 s).
      rig.store.failNextUpserts = 1;
      unawaited(rig.box.settle(
        correlationId: 'ret1',
        ok: false,
        code: 'INJECT_PC_OFFLINE',
      ));
      async.flushMicrotasks();
      expect(
        DiagLog.instance.snapshot().any(
              (String l) =>
                  l.contains('outbox.persist_degraded') &&
                  l.contains('request_id=ret1'),
            ),
        isTrue,
      );
      async.elapse(const Duration(seconds: 10));
      expect(rig.sendsOf('ret1'), 1);

      // Re-drain puts ret1 inflight (attempt 2), then watchdog arms 5 s retry.
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('ret1'), 2);
      async.elapse(const Duration(seconds: 49));

      // At 4 s into the 5 s retry, start ok:true held inside store.upsert; retry
      // fires during the await and must NOT send after ok:true completes.
      final Completer<void> enter = Completer<void>();
      final Completer<void> release = Completer<void>();
      rig.store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'ret1' && i.state == OutboxDeliveryState.delivered;
      rig.store.heldUpsertEntered = enter;
      rig.store.heldUpsertRelease = release;

      unawaited(rig.box.settle(correlationId: 'ret1', ok: true));
      async.flushMicrotasks();
      expect(enter.isCompleted, isTrue);

      async.elapse(const Duration(seconds: 2));
      release.complete();
      async.flushMicrotasks();

      expect(rig.item('ret1').state, OutboxDeliveryState.delivered);
      async.elapse(const Duration(minutes: 2));
      expect(rig.sendsOf('ret1'), 2);

      // Concurrent 5 s retry attempt paused mid-upsert(inflight) racing ok:true stays delivered on disk.
      rig.enqueue('ret2');
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('ret2'), 1);
      async.elapse(const Duration(seconds: 46));

      final Completer<void> enterRetryAtt = Completer<void>();
      final Completer<void> releaseRetryAtt = Completer<void>();
      rig.store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'ret2' &&
          i.state == OutboxDeliveryState.inflight &&
          i.attempts == 2;
      rig.store.heldUpsertEntered = enterRetryAtt;
      rig.store.heldUpsertRelease = releaseRetryAtt;

      async.elapse(const Duration(seconds: 6));
      expect(enterRetryAtt.isCompleted, isTrue);

      unawaited(rig.box.settle(correlationId: 'ret2', ok: true));
      async.flushMicrotasks();
      releaseRetryAtt.complete();
      async.flushMicrotasks();

      expect(rig.item('ret2').state, OutboxDeliveryState.delivered,
          reason: 'section must serialize retry attempt before settle(ok: true)');
      async.elapse(const Duration(minutes: 2));
      expect(rig.sendsOf('ret2'), 2);
      rig.box.dispose();
    });
  });
}
