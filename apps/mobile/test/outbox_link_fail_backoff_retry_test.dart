import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show InjectOrigin;
import 'package:flutter_test/flutter_test.dart';

const LiveConnection _pcA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

const LiveConnection _pcB = LiveConnection(
  machineUid: 'machine-uid-BBBB',
  pairingIdentity: 'standalone|instance:inst-B-lan',
  pcId: 'pc-B-lan',
  channel: ServerChannel.lan,
);

class _Host implements OutboxDrainHost {
  _Host(this.clock);
  final FakeAsync clock;
  LiveConnection current = _pcA;
  bool ensureResult = false;
  bool sendResult = true;
  int ensureCalls = 0;
  final List<(String requestId, Duration at)> sends =
      <(String, Duration)>[];

  @override
  LiveConnection get liveConnection => current;

  @override
  Future<bool> ensureLink() async {
    ensureCalls++;
    return ensureResult;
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
    sends.add((item.requestId, clock.elapsed));
    return sendResult;
  }

  @override
  void onOutboxChanged() {}
}

class _Rig {
  _Rig(this.clock) : host = _Host(clock) {
    box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => socketUp,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
  }

  final FakeAsync clock;
  final _Host host;
  final InMemoryOutboxStore store = InMemoryOutboxStore();
  late final DeliveryOutbox box;
  bool socketUp = true;

  void enqueueFor(String id, LiveConnection conn) {
    final LiveConnection prev = host.current;
    host.current = conn;
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'stt',
      text: 'msg-$id',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );
    clock.flushMicrotasks();
    host.current = prev;
  }

  void drain() {
    box.drain();
    clock.flushMicrotasks();
  }

  OutboxItem item(String id) {
    OutboxItem? out;
    store.findByRequestId(id).then((OutboxItem? v) => out = v);
    clock.flushMicrotasks();
    return out!;
  }
}

void main() {
  test(
      'ensureLink false while socket stays up: items of live PC retry with '
      'existing backoff and other-PC items are not armed', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueFor('item-B', _pcB);
      rig.enqueueFor('item-A', _pcA);
      rig.host.current = _pcA;
      rig.host.ensureResult = false;
      rig.socketUp = true;

      rig.drain();
      expect(rig.host.ensureCalls, 1);
      expect(rig.host.sends, isEmpty);

      // First backoff step = 5 s. Nothing before 5 s.
      async.elapse(const Duration(seconds: 4));
      expect(rig.host.ensureCalls, 1);
      async.elapse(const Duration(seconds: 1));
      expect(rig.host.ensureCalls, 2,
          reason: 'live-PC item must retry on existing first backoff step (5 s)');

      // Second backoff step = 15 s (not 5 s).
      async.elapse(const Duration(seconds: 14));
      expect(rig.host.ensureCalls, 2);
      async.elapse(const Duration(seconds: 1));
      expect(rig.host.ensureCalls, 3,
          reason: 'second backoff step must be 15 s');

      // Third backoff step = 30 s; make ensureLink recover now.
      rig.host.ensureResult = true;
      async.elapse(const Duration(seconds: 30));
      expect(rig.host.ensureCalls, 4);
      expect(rig.host.sends.map(((String, Duration) s) => s.$1).toList(),
          <String>['item-A']);
      expect(rig.item('item-A').state, OutboxDeliveryState.inflight);

      // Existing timer can be cancelled by debugCancelNoAnswerRetries, proving
      // no second timer mechanism was introduced; item-B (other PC) stayed queued.
      rig.box.debugCancelNoAnswerRetries();
      expect(rig.item('item-B').state, OutboxDeliveryState.queued);
      rig.box.dispose();
    });
  });

  test(
      'WIRE_EMIT_FAILED while socket stays up: retries item with existing '
      'backoff and delivers once socket accepts write', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueFor('wire-A', _pcA);
      rig.host.current = _pcA;
      rig.host.ensureResult = true;
      rig.host.sendResult = false;
      rig.socketUp = true;

      rig.drain();
      expect(rig.host.sends, hasLength(1));
      expect(rig.item('wire-A').state, OutboxDeliveryState.queued);
      expect(rig.item('wire-A').lastRefusalNote, 'WIRE_EMIT_FAILED');

      // First backoff step = 5 s -> retries and fails again.
      async.elapse(const Duration(seconds: 4));
      expect(rig.host.sends, hasLength(1));
      async.elapse(const Duration(seconds: 1));
      expect(rig.host.sends, hasLength(2),
          reason: 'WIRE_EMIT_FAILED while socket stays up must arm existing backoff retry');

      // Second backoff step = 15 s -> recovers!
      async.elapse(const Duration(seconds: 14));
      expect(rig.host.sends, hasLength(2));
      rig.host.sendResult = true;
      async.elapse(const Duration(seconds: 1));
      expect(rig.host.sends, hasLength(3));
      expect(rig.item('wire-A').state, OutboxDeliveryState.inflight);

      rig.box.settle(correlationId: 'wire-A', ok: true);
      async.flushMicrotasks();
      expect(rig.item('wire-A').state, OutboxDeliveryState.delivered);

      async.elapse(const Duration(minutes: 10));
      expect(rig.host.sends, hasLength(3));
      rig.box.dispose();
    });
  });

  test(
      'when socket is down during ensureLink false or WIRE_EMIT_FAILED, no '
      'backoff timer spins', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueFor('down-A', _pcA);
      rig.host.current = _pcA;
      rig.host.ensureResult = false;
      rig.socketUp = false;

      rig.drain();
      expect(rig.host.ensureCalls, 1);

      async.elapse(const Duration(hours: 1));
      expect(rig.host.ensureCalls, 1,
          reason: 'when socket is down, link-up edge owns retry instead of timer');

      rig.host.ensureResult = true;
      rig.host.sendResult = false;
      rig.drain();
      expect(rig.host.sends, hasLength(1));
      async.elapse(const Duration(hours: 1));
      expect(rig.host.sends, hasLength(1),
          reason: 'WIRE_EMIT_FAILED with socket down must not spin retry timer');
      rig.box.dispose();
    });
  });
}
