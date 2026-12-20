// R5 Item 3 (replaces PH-4 conditional-write CAS tests): under serialized
// per-requestId sections (`_withItemSection`) and memory-first persistence, an
// answer that lands before or during another writer's section/disk await is
// never overwritten — including when disk writes fail.
// Contract: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.6-a
// rules 3 & 6 (R4 note).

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
import 'package:flowmic/src/timeline/timeline_sqlite.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _Host implements OutboxDrainHost {
  final List<String> sends = <String>[];
  Completer<bool>? ensureLinkGate;
  Completer<void>? ensureLinkEntered;

  @override
  LiveConnection get liveConnection => _onA;

  @override
  Future<bool> ensureLink() async {
    final Completer<bool>? g = ensureLinkGate;
    if (g != null) {
      ensureLinkGate = null;
      ensureLinkEntered?.complete();
      ensureLinkEntered = null;
      return g.future;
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

class _HookStore extends InMemoryOutboxStore {
  int failNextUpserts = 0;
  bool Function(OutboxItem item)? shouldHoldUpsert;
  Completer<void>? heldUpsertEntered;
  Completer<void>? heldUpsertRelease;
  bool throwHeldOnResume = false;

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
      if (throwHeldOnResume) {
        throwHeldOnResume = false;
        throw StateError('injected stalled upsert failure');
      }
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
      retryLinkUp: () => !pcAway,
      pcAway: (known: () => pcAway, writeRows: rowWrites.add),
    );
  }

  final FakeAsync fake;
  final _Host host = _Host();
  final _HookStore store = _HookStore();
  late final DeliveryOutbox box;
  bool pcAway = false;
  final List<OutboxItem> rowWrites = <OutboxItem>[];

  void enqueue(String id, {Duration age = Duration.zero}) {
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'manual',
      text: 'hello pc',
      mode: 'realtime',
      createdAt: clock.now().toUtc().subtract(age),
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
  group('R5 — an answer landing concurrently with queue writers is never overwritten', () {
    test(
        'computer-away promise racing a settle write (including throwing store): '
        'no promise, no row write, the item stays delivered', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.pcAway = true;
        rig.enqueue('t1', age: const Duration(minutes: 2));

        // Hold settle(ok: true) inside its store write while the 50 s away timer fires,
        // and fail its disk write on resume so memory-first non-reversion is also proven.
        final Completer<void> enter = Completer<void>();
        final Completer<void> release = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't1' && i.state == OutboxDeliveryState.delivered;
        rig.store.heldUpsertEntered = enter;
        rig.store.heldUpsertRelease = release;
        rig.store.throwHeldOnResume = true;

        unawaited(rig.box.settle(correlationId: 't1', ok: true));
        async.elapse(const Duration(seconds: 51));
        expect(enter.isCompleted, isTrue);

        release.complete();
        async.flushMicrotasks();

        // Memory copy is delivered even though disk failed and still holds queued.
        expect(rig.item('t1').state, OutboxDeliveryState.queued);
        expect(rig.rowWrites, isEmpty,
            reason: 'must never stamp pc-away rows over an answered item');
        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(rig.sendsOf('t1'), 0);

        // Reverse order: pcAway enters first and pauses mid-upsert while settle(ok: true) arrives.
        rig.enqueue('t2', age: const Duration(minutes: 2));
        final Completer<void> enterAway = Completer<void>();
        final Completer<void> releaseAway = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't2' && i.deferPromisedAt != null;
        rig.store.heldUpsertEntered = enterAway;
        rig.store.heldUpsertRelease = releaseAway;
        async.elapse(const Duration(seconds: 51));
        expect(enterAway.isCompleted, isTrue);

        unawaited(rig.box.settle(correlationId: 't2', ok: true));
        async.flushMicrotasks();
        releaseAway.complete();
        async.flushMicrotasks();

        expect(rig.item('t2').state, OutboxDeliveryState.delivered,
            reason: 'section must serialize pcAway before settle so disk never reverts to queued');
        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
        rig.box.dispose();
      });
    });

    test(
        'the inflight flip of a drain: settle arriving during ensureLink leaves '
        'item delivered and no frame goes out', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('t1');

        final Completer<void> linkEntered = Completer<void>();
        final Completer<bool> linkGate = Completer<bool>();
        rig.host.ensureLinkEntered = linkEntered;
        rig.host.ensureLinkGate = linkGate;

        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(linkEntered.isCompleted, isTrue);

        // Concurrent settle lands before _attempt enters _withItemSection.
        rig.store.failNextUpserts = 1;
        unawaited(rig.box.settle(correlationId: 't1', ok: true));
        async.flushMicrotasks();

        linkGate.complete(true);
        async.flushMicrotasks();

        expect(rig.sendsOf('t1'), 0,
            reason: 'a second frame for an answered delivery must never emit');
        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);

        // Reverse race: settle arrives while _attempt is paused mid-upsert(inflight).
        rig.enqueue('t2');
        final Completer<void> enterAtt = Completer<void>();
        final Completer<void> releaseAtt = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't2' && i.state == OutboxDeliveryState.inflight;
        rig.store.heldUpsertEntered = enterAtt;
        rig.store.heldUpsertRelease = releaseAtt;

        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(enterAtt.isCompleted, isTrue);

        unawaited(rig.box.settle(correlationId: 't2', ok: true));
        async.flushMicrotasks();
        releaseAtt.complete();
        async.flushMicrotasks();

        expect(rig.item('t2').state, OutboxDeliveryState.delivered,
            reason: 'section must serialize inflight write before settle(ok: true)');
        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
        rig.box.dispose();
      });
    });

    test(
        'the 45 s watchdog racing a settle write: the item stays delivered and is '
        'never re-sent', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('t1');
        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(rig.sendsOf('t1'), 1, reason: 'premise: the queue sent it');

        async.elapse(const Duration(seconds: 44));
        final Completer<void> enter = Completer<void>();
        final Completer<void> release = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't1' && i.state == OutboxDeliveryState.delivered;
        rig.store.heldUpsertEntered = enter;
        rig.store.heldUpsertRelease = release;

        unawaited(rig.box.settle(correlationId: 't1', ok: true));
        async.flushMicrotasks();
        expect(enter.isCompleted, isTrue);

        // Watchdog fires at 45 s while settle is still awaiting its disk write.
        async.elapse(const Duration(seconds: 2));
        release.complete();
        async.flushMicrotasks();

        expect(rig.item('t1').state, OutboxDeliveryState.delivered,
            reason: 'the watchdog must never requeue an answered delivery');
        async.elapse(const Duration(minutes: 5));
        expect(rig.sendsOf('t1'), 1);

        // Reverse race: 45 s watchdog enters first and pauses mid-upsert(queued) while settle(ok: true) arrives.
        rig.enqueue('t2');
        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(rig.sendsOf('t2'), 1);

        final Completer<void> enterWd = Completer<void>();
        final Completer<void> releaseWd = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't2' &&
            i.state == OutboxDeliveryState.queued &&
            i.attempts == 1;
        rig.store.heldUpsertEntered = enterWd;
        rig.store.heldUpsertRelease = releaseWd;

        async.elapse(const Duration(seconds: 46));
        expect(enterWd.isCompleted, isTrue);

        unawaited(rig.box.settle(correlationId: 't2', ok: true));
        async.flushMicrotasks();
        releaseWd.complete();
        async.flushMicrotasks();

        expect(rig.item('t2').state, OutboxDeliveryState.delivered,
            reason: 'section must serialize watchdog requeue before settle(ok: true)');
        async.elapse(const Duration(minutes: 2));
        expect(rig.sendsOf('t2'), 1);
        rig.box.dispose();
      });
    });

    test(
        'a retryable answer racing a success: serialized section leaves item '
        'delivered even when disk write is delayed or fails', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('t1');

        final Completer<void> enter = Completer<void>();
        final Completer<void> release = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't1' && i.state == OutboxDeliveryState.delivered;
        rig.store.heldUpsertEntered = enter;
        rig.store.heldUpsertRelease = release;
        rig.store.throwHeldOnResume = true;

        unawaited(rig.box.settle(correlationId: 't1', ok: true));
        async.flushMicrotasks();
        expect(enter.isCompleted, isTrue);

        unawaited(rig.box
            .settle(correlationId: 't1', ok: false, code: 'PC_UNREACHABLE'));
        release.complete();
        async.flushMicrotasks();

        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
        unawaited(rig.box.drain());
        async.flushMicrotasks();
        expect(rig.sendsOf('t1'), 0);

        // Reverse order: retryable ok:false enters first and pauses mid-upsert while ok:true arrives.
        rig.enqueue('t2');
        final Completer<void> enterFail = Completer<void>();
        final Completer<void> releaseFail = Completer<void>();
        rig.store.shouldHoldUpsert = (OutboxItem i) =>
            i.requestId == 't2' &&
            i.state == OutboxDeliveryState.queued &&
            i.lastRefusalNote == 'PC_UNREACHABLE';
        rig.store.heldUpsertEntered = enterFail;
        rig.store.heldUpsertRelease = releaseFail;

        unawaited(rig.box
            .settle(correlationId: 't2', ok: false, code: 'PC_UNREACHABLE'));
        async.flushMicrotasks();
        expect(enterFail.isCompleted, isTrue);

        unawaited(rig.box.settle(correlationId: 't2', ok: true));
        async.flushMicrotasks();
        releaseFail.complete();
        async.flushMicrotasks();

        expect(rig.item('t2').state, OutboxDeliveryState.delivered,
            reason: 'section must serialize retryable settle before ok:true');
        expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
        rig.box.dispose();
      });
    });
  });

  test(
      'a settle whose disk write throws degrades durability honestly via '
      'memory-first shadow: terminal stays settled and transient still retries', () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _Rig rig = _Rig(async);
      rig.enqueue('g1');
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 1,
          reason: 'premise: g1 is pending before settle');
      rig.store.failNextUpserts = 1;
      unawaited(rig.box.settle(correlationId: 'g1', ok: true));
      async.flushMicrotasks();

      expect(
        DiagLog.instance.snapshot().any(
              (String l) =>
                  l.contains('outbox.persist_degraded') &&
                  l.contains('request_id=g1'),
            ),
        isTrue,
        reason: 'a failed settle disk write must log outbox.persist_degraded',
      );
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0,
          reason: 'terminal delivered settles in memory immediately');
      async.elapse(const Duration(seconds: 51));
      expect(rig.sendsOf('g1'), 0,
          reason: 'terminal delivered item must never re-send');

      // Non-terminal requeue whose disk write throws still recovers and retries.
      rig.enqueue('g2');
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('g2'), 1);

      rig.store.failNextUpserts = 1;
      unawaited(rig.box.settle(
        correlationId: 'g2',
        ok: false,
        code: 'INJECT_PC_OFFLINE',
      ));
      async.flushMicrotasks();

      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 1);
      unawaited(rig.box.drain());
      async.flushMicrotasks();
      expect(rig.sendsOf('g2'), 2,
          reason: 'transient settle with failed disk write must still retry');

      // Section serialization prevents an in-flight watchdog write from overwriting
      // a concurrent settled item even after degraded recovery.
      final Completer<void> enterWd = Completer<void>();
      final Completer<void> releaseWd = Completer<void>();
      rig.store.shouldHoldUpsert = (OutboxItem i) =>
          i.requestId == 'g2' &&
          i.state == OutboxDeliveryState.queued &&
          i.attempts == 2;
      rig.store.heldUpsertEntered = enterWd;
      rig.store.heldUpsertRelease = releaseWd;

      async.elapse(const Duration(seconds: 46));
      expect(enterWd.isCompleted, isTrue);

      unawaited(rig.box.settle(correlationId: 'g2', ok: true));
      async.flushMicrotasks();
      releaseWd.complete();
      async.flushMicrotasks();

      expect(rig.item('g2').state, OutboxDeliveryState.delivered);
      expect(rig.box.pendingCountFor(_onA.pairingIdentity), 0);
      rig.box.dispose();
    });
  });

  group('serialized settlement on real SQL', () {
    setUpAll(sqfliteFfiInit);

    test('concurrent retryable verdict cannot overwrite delivered in SQLite',
        () async {
      SharedPreferences.setMockInitialValues(<String, Object>{});
      await databaseFactoryFfi.deleteDatabase(inMemoryDatabasePath);
      await openTimelinePersistence(
        prefs: await SharedPreferences.getInstance(),
        factory: databaseFactoryFfi,
        path: inMemoryDatabasePath,
      );
      final Database db =
          await databaseFactoryFfi.openDatabase(inMemoryDatabasePath);
      final SqfliteOutboxStore sqlStore = SqfliteOutboxStore(db);
      final Completer<void> enterFail = Completer<void>();
      final Completer<void> releaseFail = Completer<void>();
      final _SlowSqfliteStore store = _SlowSqfliteStore(
        sqlStore,
        holdWhen: (OutboxItem i) =>
            i.requestId == 'sql-cas' &&
            i.state == OutboxDeliveryState.queued &&
            i.lastRefusalNote == 'PC_UNREACHABLE',
        entered: enterFail,
        release: releaseFail,
      );
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: InMemoryOutboxBlobStore(),
        host: _Host(),
        retryLinkUp: () => false,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      await box.enqueueText(
        requestId: 'sql-cas',
        entryId: 'loc_sql-cas',
        wireEntryId: 'loc_sql-cas',
        source: 'manual',
        text: 'hello',
        mode: 'realtime',
        createdAt: DateTime.utc(2026, 12, 16),
      );
      final Future<void> firstFail = box.settle(
        correlationId: 'sql-cas',
        ok: false,
        code: 'PC_UNREACHABLE',
      );
      await enterFail.future;
      final Future<void> secondOk = box.settle(
        correlationId: 'sql-cas',
        ok: true,
      );
      await Future.any<void>(<Future<void>>[
        secondOk,
        Future<void>.delayed(const Duration(milliseconds: 100)),
      ]);
      releaseFail.complete();
      await Future.wait<void>(<Future<void>>[firstFail, secondOk]);
      expect(
        (await sqlStore.findByRequestId('sql-cas'))!.state,
        OutboxDeliveryState.delivered,
      );
      box.dispose();
      await db.close();
    });
  });
}

class _SlowSqfliteStore implements OutboxStore {
  _SlowSqfliteStore(
    this._inner, {
    required this.holdWhen,
    required this.entered,
    required this.release,
  });

  final OutboxStore _inner;
  bool Function(OutboxItem item)? holdWhen;
  final Completer<void> entered;
  final Completer<void> release;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (holdWhen?.call(item) ?? false) {
      holdWhen = null;
      entered.complete();
      await release.future;
    }
    return _inner.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() => _inner.loadPending();

  @override
  Future<List<OutboxItem>> loadAll() => _inner.loadAll();

  @override
  Future<OutboxItem?> findByRequestId(String requestId) =>
      _inner.findByRequestId(requestId);
}
