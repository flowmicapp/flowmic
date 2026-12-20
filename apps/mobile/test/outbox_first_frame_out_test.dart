// NR-292 — a whole-queue drain must not send a second copy of a spoken
// sentence whose live frame is still out. Contract: doc 15 §2.6-a 「仍开着」,
// 2026-12-16 correction.
//
// Reading first (the card asked for it): `_deliverDirect` leaves the item
// `queued` until the computer answers, and `_drainOnePass` picks every `queued`
// item. Two production drains reach it within seconds of speaking: the user's
// ➤ / saved phrase (`manual_delivery.dart` `deliverText` → whole-queue drain)
// and a presence edge `unknown → online` (`delivery_link_up.dart`). The second
// case below reproduces the first one end to end.

import 'dart:async' show unawaited;
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show InjectOrigin, SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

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
  Future<bool> send(OutboxItem item, String targetPcId,
      {required InjectOrigin origin, Uint8List? imageBytes}) async {
    sends.add(item.requestId);
    return true;
  }

  @override
  void onOutboxChanged() {}
}

class _Rig {
  _Rig(this.fake) {
    box = DeliveryOutbox(
      store: InMemoryOutboxStore(),
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
  }
  final FakeAsync fake;
  final _Host host = _Host();
  late final DeliveryOutbox box;

  /// [emitted] null ⇒ an ordinary enqueue (➤ / reinject / picture today);
  /// otherwise the spoken path, whose frame left (true) or not (false).
  void enqueue(String id, {bool? emitted}) {
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'stt',
      text: 'hello pc',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrame: emitted == null ? null : () => emitted,
    );
    fake.flushMicrotasks();
  }

  void drain({Set<String> userRequested = const <String>{}}) {
    box.drain(userRequestedEntryIds: userRequested);
    fake.flushMicrotasks();
  }

  int sendsOf(String id) => host.sends.where((String s) => s == id).length;
}

void main() {
  group('🔴 NR-292 — the queue knows the spoken frame is out', () {
    test('an automatic drain seconds after the live emit sends no second frame; '
        'positive control: an ordinary queued item in the same pass is sent', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('spoken', emitted: true);
        rig.enqueue('typed');
        async.elapse(const Duration(seconds: 2));
        rig.drain();
        expect(rig.sendsOf('typed'), 1, reason: 'premise: the drain ran and sent');
        expect(rig.sendsOf('spoken'), 0,
            reason: 'a second copy of a frame still out (the PC may judge it again)');
        // Not forgotten: its own 45 s budget re-sends it (rule 1).
        async.elapse(const Duration(seconds: 50));
        expect(rig.sendsOf('spoken'), 1);
        rig.box.dispose();
      });
    });

    test('a frame that never left (socket known down) is drained at the next edge, not 50 s later', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('offline', emitted: false);
        rig.drain();
        expect(rig.sendsOf('offline'), 1);
        rig.box.dispose();
      });
    });

    test("the user's own press on that row still sends it (L8)", () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('spoken', emitted: true);
        rig.drain(userRequested: <String>{'loc_spoken'});
        expect(rig.sendsOf('spoken'), 1);
        rig.box.dispose();
      });
    });

    test('the phone rejoined its room ⇒ the frame is of unknown fate and is sent again', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('spoken', emitted: true);
        rig.box.forgetFramesOut();
        rig.drain();
        expect(rig.sendsOf('spoken'), 1);
        rig.box.dispose();
      });
    });

    test('an answer drops the mark: a later requeue is drained normally', () {
      fakeAsync((FakeAsync async) {
        final _Rig rig = _Rig(async);
        rig.enqueue('spoken', emitted: true);
        rig.box.settle(correlationId: 'spoken', ok: false, code: 'PC_UNREACHABLE');
        async.flushMicrotasks();
        rig.drain();
        expect(rig.sendsOf('spoken'), 1);
        rig.box.dispose();
      });
    });
  });

  testWidgets('🔴 end to end: speak, then press a saved phrase 2 s later — the spoken request_id '
      'goes out once; a room rejoin then re-sends it', (WidgetTester tester) async {
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    final TimelineStore timeline = newTestStore();
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );
    Future<void> flush() async {
      for (int i = 0; i < 12; i++) {
        await tester.pump();
      }
    }

    int framesFor(String rid) => transport.emitted
        .where((EventEnvelope e) =>
            e.name == FlowMicEvents.injectRequest &&
            e.data is Map &&
            (e.data! as Map<Object?, Object?>)['request_id'] == rid)
        .length;

    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await flush();

    session.segments.clear();
    unawaited(controller.pttDown());
    unawaited(controller.pttUp());
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': '先说一句', 'confidence': 0.95, 'language': 'zh',
      'segment_idx': 0, 'is_segment': false, 'duration_ms': 1200,
    });
    await flush();
    final String spoken = timeline.entries.single.clientId;
    expect(framesFor(spoken), 1, reason: 'premise: the live frame went out');

    await tester.pump(const Duration(seconds: 2));
    final int before = transport.emittedWhere(FlowMicEvents.injectRequest).length;
    unawaited(controller.sendFavorite('再按一个常用语'));
    await flush();
    expect(transport.emittedWhere(FlowMicEvents.injectRequest).length, greaterThan(before),
        reason: 'premise: the press drained the queue and sent its own phrase');
    expect(framesFor(spoken), 1,
        reason: "the ➤ drain re-sent the sentence whose live frame was still out");

    // The phone got back into its room (a new connection): resend it.
    session.noteRoomJoined(atHomeNode: true);
    await flush();
    expect(framesFor(spoken), 2, reason: 'positive control: a rejoin still re-sends a frame of unknown fate');

    controller.outbox.debugCancelNoAnswerRetries();
    bool disposed = false;
    unawaited(() async {
      await controller.dispose();
      await session.dispose();
      timeline.dispose();
      await transport.close();
    }().then((_) => disposed = true));
    for (int i = 0; i < 200 && !disposed; i++) {
      await tester.pump(const Duration(seconds: 1));
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 5)));
    }
    expect(disposed, isTrue, reason: 'fixture: teardown finished');
  });
}
