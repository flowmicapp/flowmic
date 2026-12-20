// NR-298 — a no-answer retry that comes due while the computer is KNOWN away
// writes the computer-away promise once the item is past the live window, as a
// local fact (no frame). Contract: doc 15
// `15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md` §2.6-a rule 3, 2026-12-16
// addition. The rendered row on the mounted chat screen is pinned by
// test/chat_pc_away_promise_screen_test.dart.
//
// Ages are measured on `package:clock` (the code under test reads
// `clock.now()`), so fakeAsync moves them.

import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_inject_origin.dart'
    show kLiveDeliveryWindow;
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
  final List<(String, InjectOrigin)> sends = <(String, InjectOrigin)>[];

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
    sends.add((item.requestId, origin));
    return true;
  }

  @override
  void onOutboxChanged() {}
}

class _Rig {
  _Rig(this.fake) {
    box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => socketUp && !pcAway,
      pcAway: (
        known: () => pcAway,
        writeRows: (OutboxItem item) => rowWrites.add(item),
      ),
    );
  }
  final FakeAsync fake;
  final _Host host = _Host();
  final InMemoryOutboxStore store = InMemoryOutboxStore();
  late final DeliveryOutbox box;
  bool socketUp = true;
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

  void drain() {
    box.drain();
    fake.flushMicrotasks();
  }

  OutboxItem item(String id) {
    OutboxItem? out;
    store.findByRequestId(id).then((OutboxItem? i) => out = i);
    fake.flushMicrotasks();
    return out!;
  }

  int sendsOf(String id) =>
      host.sends.where(((String, InjectOrigin) s) => s.$1 == id).length;
}

void main() {
  test('🔴 computer away for 160 s: past the live window the row is told once, no frame, '
      'then the computer comes back and its answer wins', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueue('t1');
      rig.drain(); // typed words: the queue's own attempt
      expect(rig.sendsOf('t1'), 1, reason: 'premise: the first attempt went out');
      async.elapse(const Duration(seconds: 10));
      rig.pcAway = true; // measured away (presence poll / another item's refusal)

      // 45 s watchdog, 50 s retry: skipped, and the item is only 50 s old.
      async.elapse(const Duration(seconds: 40));
      expect(rig.rowWrites, isEmpty,
          reason: 'at 50 s the sentence would still be typed live; nothing is promised yet');
      expect(rig.item('t1').deferPromisedAt, isNull);

      // One tick past the live window: the promise is written, item first.
      async.elapse(kLiveDeliveryWindow - const Duration(seconds: 50) + const Duration(milliseconds: 2));
      expect(rig.item('t1').deferPromisedAt, isNotNull,
          reason: 'the item must carry the promise before any row says it (NR-279 S4a)');
      expect(rig.rowWrites, hasLength(1),
          reason: 'the computer was known away and the row kept saying 「no answer」');
      expect(rig.rowWrites.single.coveredEntryIds, <String>['loc_t1']);
      expect(rig.item('t1').state, OutboxDeliveryState.queued, reason: 'still owed');

      // The rest of the 160 s outage: no frame, no second write.
      async.elapse(const Duration(seconds: 100));
      expect(rig.sendsOf('t1'), 1, reason: 'a local fact, never a frame');
      expect(rig.rowWrites, hasLength(1), reason: 'written once, not on every tick');

      // The computer is back: the link-up edge drains it — deferred, because
      // the row now says it will not be typed in on its own.
      rig.pcAway = false;
      rig.drain();
      expect(rig.host.sends.last, ('t1', InjectOrigin.deferred));
      rig.box.settle(correlationId: 't1', ok: true);
      async.flushMicrotasks();
      expect(rig.item('t1').state, OutboxDeliveryState.delivered,
          reason: "the computer's answer wins over the local promise");
      rig.box.dispose();
    });
  });

  test('an item already past the window when its retry is skipped is told at that moment', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueue('old', age: const Duration(minutes: 3));
      rig.drain();
      rig.pcAway = true;
      async.elapse(const Duration(seconds: 51));
      expect(rig.rowWrites.map((OutboxItem i) => i.requestId), <String>['old']);
      rig.box.dispose();
    });
  });

  test('control: the computer comes back before the window ends ⇒ re-sent live, nothing promised', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueue('young');
      rig.drain();
      rig.pcAway = true;
      async.elapse(const Duration(seconds: 51)); // retry skipped, re-check armed for 60 s
      rig.pcAway = false;
      async.elapse(const Duration(seconds: 10));
      expect(rig.rowWrites, isEmpty);
      expect(rig.item('young').deferPromisedAt, isNull);
      expect(rig.sendsOf('young'), 2,
          reason: 'the window re-check found the link up and retried like any due retry');
      rig.box.dispose();
    });
  });

  test('control: socket down but the computer not known away ⇒ rule 3 unchanged, nothing written', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueue('s1', age: const Duration(minutes: 3));
      rig.drain();
      rig.socketUp = false;
      async.elapse(const Duration(minutes: 5));
      expect(rig.rowWrites, isEmpty,
          reason: 'only a measured absence of the computer may put that sentence on the row');
      expect(rig.item('s1').deferPromisedAt, isNull);
      expect(rig.sendsOf('s1'), 1);
      rig.box.dispose();
    });
  });
}
