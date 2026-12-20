import 'dart:async';
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show InjectOrigin;
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';

class _RecordedSend {
  _RecordedSend({
    required this.item,
    required this.origin,
    required this.userResend,
  });

  final OutboxItem item;
  final InjectOrigin origin;
  final bool userResend;
}

class _GatedLinkHost implements OutboxDrainHost {
  DeliveryOutbox? box;
  final List<_RecordedSend> sends = <_RecordedSend>[];
  Completer<void>? ensureLinkEntered;
  Completer<bool>? ensureLinkRelease;
  bool nextEnsureLinkResult = true;
  int ensureLinkCalls = 0;

  @override
  LiveConnection get liveConnection => const LiveConnection(
        machineUid: 'mach-A',
        pairingIdentity: 'standalone|instance:inst-A',
        pcId: 'pc-A',
        channel: ServerChannel.lan,
      );

  @override
  Future<bool> ensureLink() async {
    ensureLinkCalls++;
    final Completer<bool>? g = ensureLinkRelease;
    if (g != null) {
      ensureLinkRelease = null;
      ensureLinkEntered?.complete();
      ensureLinkEntered = null;
      return g.future;
    }
    return nextEnsureLinkResult;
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
    final bool userResend = box!.consumeUserResend(item.requestId);
    sends.add(_RecordedSend(item: item, origin: origin, userResend: userResend));
    return true;
  }

  @override
  void onOutboxChanged() {}
}

void main() {
  test(
      'R7 #3a-PathA: new manual user-requested item arriving during Pass 1 '
      'failing ensureLink() runs follow-up pass and stays InjectOrigin.live', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _GatedLinkHost host = _GatedLinkHost();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      host.box = box;
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'r0',
        entryId: 'e0',
        wireEntryId: 'e0',
        source: 'stt',
        text: 'old queued',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      OutboxDrainReport? autoReport;
      box.drain().then((OutboxDrainReport r) => autoReport = r);
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      // While automatic Pass 1 awaits ensureLink(), user presses ➤ for an
      // aged buffered item r2 -> drain merges and returns busy: true.
      box.enqueueText(
        requestId: 'r2',
        entryId: 'e2',
        wireEntryId: 'e2',
        source: 'manual',
        text: 'user send',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      late OutboxDrainReport userBusyReport;
      box
          .drain(userRequestedEntryIds: const <String>{'e2'})
          .then((OutboxDrainReport r) => userBusyReport = r);
      async.flushMicrotasks();
      expect(userBusyReport.busy, isTrue);

      // Stale Pass 1 ensureLink() returns false; link is healthy on Pass 2.
      host.nextEnsureLinkResult = true;
      linkRelease.complete(false);
      async.flushMicrotasks();

      expect(autoReport?.linkOk, isFalse);
      final List<_RecordedSend> r2Sends =
          host.sends.where((_RecordedSend s) => s.item.requestId == 'r2').toList();
      expect(
        r2Sends,
        hasLength(1),
        reason: 'new user-requested item arriving during Pass 1 ensureLink() must run follow-up pass',
      );
      expect(r2Sends.single.origin, InjectOrigin.live);
    });
  });

  test(
      'R7 #3a-PathA2: if Pass 2 ensureLink() also returns false, newly arrived '
      'item gets bounded live retry timer instead of sitting for 50 s', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _GatedLinkHost host = _GatedLinkHost()..nextEnsureLinkResult = false;
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      host.box = box;
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'r0',
        entryId: 'e0',
        wireEntryId: 'e0',
        source: 'stt',
        text: 'existing',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      unawaited(box.drain());
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      box.enqueueText(
        requestId: 'r2',
        entryId: 'e2',
        wireEntryId: 'e2',
        source: 'manual',
        text: 'new manual',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();
      unawaited(box.drain(userRequestedEntryIds: const <String>{'e2'}));
      async.flushMicrotasks();

      // Both Pass 1 and Pass 2 fail ensureLink().
      linkRelease.complete(false);
      async.flushMicrotasks();
      expect(host.ensureLinkCalls, 2);
      expect(host.sends, isEmpty);

      // Link recovers: the 5 s retry timer must fire for r2 too (well before 50 s guard).
      host.nextEnsureLinkResult = true;
      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();
      expect(
        host.sends.map((_RecordedSend s) => s.item.requestId),
        containsAll(<String>['r0', 'r2']),
      );
    });
  });

  test(
      'R7 #3a-PathB: Resend on held-out item arriving during Pass 1 failing '
      'ensureLink() is not wiped and runs follow-up pass with user_resend: true',
      () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _GatedLinkHost host = _GatedLinkHost();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      host.box = box;
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'r0',
        entryId: 'e0',
        wireEntryId: 'e0',
        source: 'stt',
        text: 'normal',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      box.enqueueText(
        requestId: 'r1',
        entryId: 'e1',
        wireEntryId: 'e1',
        source: 'stt',
        text: 'held out item',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      // Hold r1 out for 60 s so Pass 1 excludes it from queued.
      unawaited(box.settle(
        correlationId: 'e1',
        requestId: 'r1',
        ok: false,
        code: 'INJECT_NO_CONNECTION',
        retryAfterMs: 60000,
      ));
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      unawaited(box.drain());
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      // User taps Resend on held-out r1 during Pass 1's ensureLink().
      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();

      host.nextEnsureLinkResult = true;
      linkRelease.complete(false);
      async.flushMicrotasks();

      final List<_RecordedSend> r1Sends =
          host.sends.where((_RecordedSend s) => s.item.requestId == 'r1').toList();
      expect(
        r1Sends,
        hasLength(1),
        reason: 'user Resend on held-out r1 during failing ensureLink() must run follow-up pass',
      );
      expect(r1Sends.single.origin, InjectOrigin.live);
      expect(r1Sends.single.userResend, isTrue);
    });
  });

  test(
      'R7 #3a-PathC: Resend on aged queued item arriving during Pass 1 failing '
      'ensureLink() is not downgraded to deferred / userResend=false', () {
    fakeAsync((FakeAsync async) {
      final InMemoryOutboxStore store = InMemoryOutboxStore();
      final _GatedLinkHost host = _GatedLinkHost();
      final DeliveryOutbox box = DeliveryOutbox(
        store: store,
        blobs: newTestOutboxBlobs(),
        host: host,
        retryLinkUp: () => true,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      host.box = box;
      addTearDown(box.dispose);

      box.enqueueText(
        requestId: 'r1',
        entryId: 'e1',
        wireEntryId: 'e1',
        source: 'stt',
        text: 'aged item',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      unawaited(box.drain());
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();

      host.nextEnsureLinkResult = true;
      linkRelease.complete(false);
      async.flushMicrotasks();
      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();

      final List<_RecordedSend> r1Sends =
          host.sends.where((_RecordedSend s) => s.item.requestId == 'r1').toList();
      expect(r1Sends, hasLength(1));
      expect(
        r1Sends.single.origin,
        InjectOrigin.live,
        reason: 'user Resend arriving during stale ensureLink() must stay live, never deferred',
      );
      expect(r1Sends.single.userResend, isTrue);
    });
  });
}
