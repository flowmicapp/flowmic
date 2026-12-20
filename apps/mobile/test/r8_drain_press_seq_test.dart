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
    final Completer<bool>? gate = ensureLinkRelease;
    if (gate != null) {
      ensureLinkRelease = null;
      ensureLinkEntered?.complete();
      ensureLinkEntered = null;
      return gate.future;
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
      'R8 #1-PathA: Resend arriving during failing ensureLink() after an '
      'inflight item settles queued survives activeAtStart and sends live', () {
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

      // Put r1 in flight (aged so any fallback drain would classify it deferred).
      box.enqueueText(
        requestId: 'r1',
        entryId: 'e1',
        wireEntryId: 'e1',
        source: 'stt',
        text: 'path a item',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(host.sends, hasLength(1));
      host.sends.clear();

      // Add another queued item r0 so Pass 1 proceeds to await ensureLink().
      box.enqueueText(
        requestId: 'r0',
        entryId: 'e0',
        wireEntryId: 'e0',
        source: 'stt',
        text: 'other queued',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      // Press #1 on e1 while r1 is still inflight -> Pass 1 snapshots activeAtStart.
      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      // During ensureLink(), r1 settles back to queued, and user presses Resend (#2).
      unawaited(box.settle(
        correlationId: 'e1',
        requestId: 'r1',
        ok: false,
        code: 'INJECT_NO_CONNECTION',
      ));
      async.flushMicrotasks();

      OutboxDrainReport? press2Report;
      box
          .drain(
            userRequestedEntryIds: const <String>{'e1'},
            userResend: true,
          )
          .then((OutboxDrainReport r) => press2Report = r);
      async.flushMicrotasks();
      expect(press2Report?.busy, isTrue);

      // Stale ensureLink() returns false; link works on follow-up pass.
      host.nextEnsureLinkResult = true;
      linkRelease.complete(false);
      async.flushMicrotasks();

      final List<_RecordedSend> r1Sends =
          host.sends.where((_RecordedSend s) => s.item.requestId == 'r1').toList();
      expect(
        r1Sends,
        hasLength(1),
        reason: 'Press #2 on e1 must not be wiped by Press #1 activeAtStart',
      );
      expect(r1Sends.single.origin, InjectOrigin.live);
      expect(r1Sends.single.userResend, isTrue);
    });
  });

  test(
      'R8 #1-PathB: second Resend press on the same queued item arriving while '
      'Press #1 awaits failing ensureLink() is not wiped by activeAtStart', () {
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
        text: 'path b item',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      // Press #1 on queued e1 enters Pass 1 ensureLink().
      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      // User taps Resend (#2) again on the same e1 while Pass 1 still awaits ensureLink().
      OutboxDrainReport? press2Report;
      box
          .drain(
            userRequestedEntryIds: const <String>{'e1'},
            userResend: true,
          )
          .then((OutboxDrainReport r) => press2Report = r);
      async.flushMicrotasks();
      expect(press2Report?.busy, isTrue);

      // Pass 1 ensureLink() returns false -> Pass 2 must still run immediately and live.
      host.nextEnsureLinkResult = true;
      linkRelease.complete(false);
      async.flushMicrotasks();

      expect(
        host.sends,
        hasLength(1),
        reason: 'Press #2 on same entry must run Pass 2 instead of being wiped',
      );
      expect(host.sends.single.item.requestId, 'r1');
      expect(host.sends.single.origin, InjectOrigin.live);
      expect(host.sends.single.userResend, isTrue);
    });
  });

  test(
      'R8 #1-R8A3: Resend(userResend:true) upgrading an earlier userRequested '
      'press while Pass 1 awaits failing ensureLink() sends with userResend=true',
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
        requestId: 'r1',
        entryId: 'e1',
        wireEntryId: 'e1',
        source: 'stt',
        text: 'upgrade item',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      unawaited(box.drain(userRequestedEntryIds: const <String>{'e1'}));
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

      expect(host.sends, hasLength(1));
      expect(host.sends.single.item.requestId, 'r1');
      expect(host.sends.single.origin, InjectOrigin.live);
      expect(host.sends.single.userResend, isTrue);
    });
  });

  test(
      'R8 #1-Exit2-Timers: queued items left after failing ensureLink() keep '
      'bounded live retry timers even after Press #2 follow-up also fails', () {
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
        text: 'other',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      box.enqueueText(
        requestId: 'r1',
        entryId: 'e1',
        wireEntryId: 'e1',
        source: 'stt',
        text: 're-tapped',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 2)),
      );
      async.flushMicrotasks();

      final Completer<void> linkEntered = Completer<void>();
      final Completer<bool> linkRelease = Completer<bool>();
      host.ensureLinkEntered = linkEntered;
      host.ensureLinkRelease = linkRelease;

      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();
      expect(linkEntered.isCompleted, isTrue);

      unawaited(box.drain(
        userRequestedEntryIds: const <String>{'e1'},
        userResend: true,
      ));
      async.flushMicrotasks();

      // Both Pass 1 and Pass 2 fail ensureLink().
      linkRelease.complete(false);
      async.flushMicrotasks();
      expect(host.ensureLinkCalls, 2);
      expect(host.sends, isEmpty);

      // Link recovers: 5 s timer must deliver BOTH r0 and r1.
      host.nextEnsureLinkResult = true;
      async.elapse(const Duration(seconds: 6));
      async.flushMicrotasks();
      expect(
        host.sends.map((_RecordedSend s) => s.item.requestId),
        containsAll(<String>['r0', 'r1']),
      );
    });
  });
}
