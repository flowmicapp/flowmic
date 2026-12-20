// NR-249 — the spoken frame leaves as soon as its queue item is on disk; the
// capacity scan and the derived refresh (each a full `loadPending`) run after
// it, in the same order as before. Contract: doc 15 §2.6 transition table, the
// `_admit` row (NR-249 note).
//
// Two halves: the queue's own order under a store whose `loadPending` is held,
// and a measured run through the real `_deliverDirect` reading the production
// timing marks (`utt.timing`: persisted → inject_emit) on a store whose every
// `loadPending` costs 300 ms.

import 'dart:async';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/diag/utterance_timing.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show InjectOrigin, SendPolicy;
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

/// [InMemoryOutboxStore] whose `loadPending` waits on [gate] (when set) or
/// [delay] — the two full-table reads `_admit` makes after the persist.
class _SlowStore implements OutboxStore {
  final InMemoryOutboxStore inner = InMemoryOutboxStore();
  Completer<void>? gate;
  Duration delay = Duration.zero;
  int loads = 0;

  @override
  Future<void> upsert(OutboxItem item) => inner.upsert(item);

  @override
  Future<List<OutboxItem>> loadPending() async {
    loads++;
    final Completer<void>? g = gate;
    if (g != null) await g.future;
    if (delay > Duration.zero) await Future<void>.delayed(delay);
    return inner.loadPending();
  }

  @override
  Future<List<OutboxItem>> loadAll() => inner.loadAll();

  @override
  Future<OutboxItem?> findByRequestId(String requestId) =>
      inner.findByRequestId(requestId);
}

const LiveConnection _onA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

class _Host implements OutboxDrainHost {
  @override
  LiveConnection get liveConnection => _onA;
  @override
  Future<bool> ensureLink() async => true;
  @override
  Future<void> reseedDestination() async {}
  @override
  Future<bool> send(OutboxItem item, String targetPcId,
          {required InjectOrigin origin, Uint8List? imageBytes}) async =>
      true;
  @override
  void onOutboxChanged() {}
}

int _mark(String line, String name) =>
    int.parse(RegExp(' ${name}_ms=(-?[0-9]+)').firstMatch(line)!.group(1)!);

void main() {
  test('🔴 the first frame is sent after the persist and before either full-table read finishes', () async {
    final _SlowStore store = _SlowStore()..gate = Completer<void>();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: _Host(),
      retryLinkUp: () => false,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    final List<String> order = <String>[];
    bool persistedAtSend = false;
    final Future<OutboxItem?> enqueued = box.enqueueText(
      requestId: 'r1',
      entryId: 'loc_r1',
      wireEntryId: 'loc_r1',
      source: 'stt',
      text: 'hello pc',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrame: () {
        order.add('send');
        // Checked synchronously: the persist (RV-60) must already be done.
        store.inner.findByRequestId('r1').then((OutboxItem? i) => persistedAtSend = i != null);
        return true;
      },
    );
    await pumpEventQueue();
    expect(order, <String>['send'],
        reason: 'the frame waited for the capacity scan / derived refresh to read the whole queue');
    expect(store.loads, 1, reason: 'premise: the capacity scan is the one being held');
    expect(persistedAtSend, isTrue, reason: 'RV-60: the item is on disk before the frame leaves');
    store.gate!.complete();
    final OutboxItem? item = await enqueued;
    expect(item, isNotNull);
    expect(store.loads, 2, reason: 'the capacity scan and the refresh still both run, after it');
    expect(box.pendingCountTotal, 1);
    box.dispose();
  });

  testWidgets('measured: utt.timing persisted → inject_emit no longer pays for two full-table reads',
      (WidgetTester tester) async {
    const Duration loadCost = Duration(milliseconds: 300);
    late FakeSocketTransport transport;
    late PttSession session;
    late ChatController controller;
    final _SlowStore outboxStore = _SlowStore();
    final DestinationController destination = DestinationController();
    final timeline = newTestStore();
    await tester.runAsync(() async {
      transport = FakeSocketTransport();
      session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
      );
      session.timings.frameHook = UtteranceTiming.scheduleFrame;
      giveSessionAPairedIdentity(session);
      controller = ChatController(
        session: session,
        store: timeline,
        destination: destination,
        outboxStore: outboxStore,
        outboxBlobs: newTestOutboxBlobs(),
        syncGate: TimelineSyncGate(transport: transport),
        localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      );
    });
    await tester.pumpWidget(const MaterialApp(home: SizedBox()));
    DiagLog.instance.clear();
    await tester.runAsync(() async {
      transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();
      outboxStore.delay = loadCost;
      expect(await controller.pttDown(), isTrue);
      await controller.pttUp();
      transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'SYNTHETIC_249',
        'confidence': .95,
        'language': 'en',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 500,
        'utterance_id': '249abc0123456789',
        'polish': 'applied',
      });
      for (int i = 0; i < 100 && transport.emittedWhere(FlowMicEvents.injectRequest).isEmpty; i++) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      expect(transport.emittedWhere(FlowMicEvents.injectRequest), hasLength(1));
      // Let `_admit` finish its two reads before the receipt closes the line.
      await Future<void>.delayed(loadCost * 3);
      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'request_id': timeline.entries.single.clientId,
        'ok': true,
      });
      await pumpEventQueue();
    });
    await tester.pump();
    final String line = DiagLog.instance
        .snapshot()
        .where((String s) => s.contains('utt.timing'))
        .single;
    final int persistedToEmit = _mark(line, 'inject_emit') - _mark(line, 'persisted');
    final int persistedToDone = _mark(line, 'enqueue_done') - _mark(line, 'persisted');
    // ignore: avoid_print
    print('NR-249 measured (loadPending = ${loadCost.inMilliseconds} ms): '
        'persisted→inject_emit=$persistedToEmit ms, persisted→enqueue_done=$persistedToDone ms');
    expect(persistedToEmit, lessThan(loadCost.inMilliseconds),
        reason: 'the spoken frame waited for the capacity scan and the derived refresh');
    expect(persistedToDone, greaterThanOrEqualTo(2 * loadCost.inMilliseconds),
        reason: 'positive control: both full-table reads still ran inside the enqueue');
    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(() async {
      await controller.dispose();
      await session.dispose();
    });
    timeline.dispose();
    destination.dispose();
  });
}
