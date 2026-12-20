// NR-292, the last two beside-queue senders (PH-4). Contract: doc 15 §2.6-a
// 「仍开着」, the PH-4 correction. The spoken path is pinned in
// outbox_first_frame_out_test.dart; this file pins the resend and the picture
// through the real queue and the real socket, plus the CLAIMED stage a rejoin
// must not forget.

import 'dart:async' show Completer, unawaited;
import 'dart:convert';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart' show ImagePickerPort;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show InjectOrigin, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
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

/// Holds every write open until [gate] completes (null ⇒ writes pass).
class _GatedStore extends InMemoryOutboxStore {
  Completer<void>? gate;
  @override
  Future<void> upsert(OutboxItem item) async {
    final Completer<void>? g = gate;
    if (g != null) await g.future;
    return super.upsert(item);
  }
}

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => base64Decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
        'SUkJeJw9PL4AAAAASUVORK5CYII=',
      );
}

DeliveryOutbox _box(_Host host, {OutboxStore? store}) => DeliveryOutbox(
      store: store ?? InMemoryOutboxStore(),
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );

Future<OutboxItem?> _picture(DeliveryOutbox box, String id) => box.enqueueImage(
      requestId: id,
      entryId: 'loc_$id',
      bytes: Uint8List.fromList(<int>[1, 2, 3]),
      imageMime: 'image/png',
      extension: 'png',
      label: '🖼 PNG · 3 B',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      firstFrameByCaller: true,
    );

int _sendsOf(_Host h, String id) => h.sends.where((String s) => s == id).length;

void main() {
  group('🔴 NR-292 — a first frame the caller has CLAIMED but not sent yet', () {
    test('a picture still probing its link: drains skip it, and a rejoin does not '
        'release it (its caller sends it on the new connection)', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host);
        unawaited(_picture(box, 'pic'));
        async.flushMicrotasks();
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'pic'), 0, reason: 'the caller owns its first frame');
        box.forgetFramesOut();
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'pic'), 0,
            reason: 'a rejoin while the frame is unsent would send the picture twice');
        // The caller's frame left; a later rejoin means it rode a dead connection.
        box.firstFrameOutcome('pic', out: true);
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'pic'), 0);
        box.forgetFramesOut();
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'pic'), 1, reason: 'positive control: an OUT frame is re-sent');
        box.dispose();
      });
    });

    test('the caller reports its frame never left ⇒ the next drain sends it', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final DeliveryOutbox box = _box(host);
        unawaited(_picture(box, 'pic'));
        async.flushMicrotasks();
        box.firstFrameOutcome('pic', out: false);
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'pic'), 1);
        box.dispose();
      });
    });

    test('spoken path: a rejoin during the persist, before the emit, does not let '
        'the edge drain send a second copy', () {
      fakeAsync((FakeAsync async) {
        final _Host host = _Host();
        final _GatedStore store = _GatedStore()..gate = Completer<void>();
        final DeliveryOutbox box = _box(host, store: store);
        int emits = 0;
        unawaited(box.enqueueText(
          requestId: 'spoken',
          entryId: 'loc_spoken',
          wireEntryId: 'loc_spoken',
          source: 'stt',
          text: 'hello pc',
          mode: 'realtime',
          createdAt: DateTime.now().toUtc(),
          sendFirstFrame: () {
            emits++;
            return true;
          },
        ));
        async.flushMicrotasks();
        expect(emits, 0, reason: 'premise: the persist is still open');
        box.forgetFramesOut();
        store.gate!.complete();
        store.gate = null;
        async.flushMicrotasks();
        expect(emits, 1, reason: 'premise: the frame left after the rejoin');
        unawaited(box.drain());
        async.flushMicrotasks();
        expect(_sendsOf(host, 'spoken'), 0);
        box.dispose();
      });
    });
  });

  // ── the two stations, end to end ─────────────────────────────────────────
  Future<_Live> live(WidgetTester tester, {bool picker = false}) async {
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
      imagePicker: picker ? _FixedPicker() : null,
    );
    final _Live l = _Live(tester, transport, session, timeline, controller);
    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await l.flush();
    return l;
  }

  testWidgets('🔴 resend: the re-inject frame goes out once when a saved phrase is '
      'pressed 2 s later; a room rejoin re-sends it', (WidgetTester tester) async {
    final _Live l = await live(tester);
    // A typed row to resend (the ➤ press itself is one delivery, answered here).
    unawaited(l.controller.sendFavorite('要重发的那一句'));
    await l.flushUntil(() => l.injects().isNotEmpty);
    final Map<String, Object?> first = l.injects().single;
    l.answer(first);
    await l.flushUntil(() =>
        l.timeline.entries.isNotEmpty &&
        l.timeline.entries.single.status == EntryStatus.injected);

    l.controller.reInject(l.timeline.entries.single);
    await l.flushUntil(() => l.injects()
        .any((Map<String, Object?> p) => (p['request_id']! as String).startsWith('r')));
    final String rid = l.injects()
        .map((Map<String, Object?> p) => p['request_id']! as String)
        .singleWhere((String id) => id.startsWith('r'));
    expect(l.framesFor(rid), 1, reason: 'premise: the resend frame went out');

    await tester.pump(const Duration(seconds: 2));
    unawaited(l.controller.sendFavorite('再按一个常用语'));
    await l.flushUntil(() =>
        l.injects().where((Map<String, Object?> p) => p['request_id'] != rid).length >= 2);
    expect(l.injects().where((Map<String, Object?> p) => p['request_id'] != rid).length, 2,
        reason: 'premise: the press sent its own phrase');
    expect(l.framesFor(rid), 1,
        reason: 'the ➤ drain re-sent the resend whose frame was still out');

    l.session.noteRoomJoined(atHomeNode: true);
    await l.flushUntil(() => l.framesFor(rid) >= 2);
    expect(l.framesFor(rid), 2, reason: 'a rejoin re-sends a frame of unknown fate');
    await l.dispose();
  });

  testWidgets('🔴 picture: the image frame goes out once when a saved phrase is '
      'pressed 2 s later; a room rejoin re-sends it', (WidgetTester tester) async {
    final _Live l = await live(tester, picker: true);
    unawaited(l.controller.sendImage());
    await l.flushUntil(() =>
        l.injects().any((Map<String, Object?> p) => p['source'] == 'image'));
    final String rid = l.injects()
        .where((Map<String, Object?> p) => p['source'] == 'image')
        .single['request_id']! as String;
    expect(l.framesFor(rid), 1, reason: 'premise: the picture frame went out');

    await tester.pump(const Duration(seconds: 2));
    unawaited(l.controller.sendFavorite('再按一个常用语'));
    await l.flushUntil(() =>
        l.injects().where((Map<String, Object?> p) => p['request_id'] != rid).isNotEmpty);
    expect(l.injects().where((Map<String, Object?> p) => p['request_id'] != rid).length, 1,
        reason: 'premise: the press sent its own phrase');
    expect(l.framesFor(rid), 1,
        reason: 'the ➤ drain re-sent the picture whose frame was still out');

    l.session.noteRoomJoined(atHomeNode: true);
    await l.flushUntil(() => l.framesFor(rid) >= 2);
    expect(l.framesFor(rid), 2, reason: 'a rejoin re-sends a frame of unknown fate');
    await l.dispose();
  });
}

class _Live {
  _Live(this.tester, this.transport, this.session, this.timeline, this.controller);
  final WidgetTester tester;
  final FakeSocketTransport transport;
  final PttSession session;
  final TimelineStore timeline;
  final ChatController controller;

  Future<void> flush() async {
    for (int i = 0; i < 12; i++) {
      await tester.pump();
      await tester.runAsync(() => Future<void>.delayed(Duration.zero));
    }
  }

  Future<void> flushUntil(bool Function() ready, {int maxTurns = 200}) async {
    for (int i = 0; i < maxTurns && !ready(); i++) {
      await tester.pump();
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 5)));
    }
    await flush();
  }

  List<Map<String, Object?>> injects() => transport
      .emittedWhere(FlowMicEvents.injectRequest)
      .map((EventEnvelope e) => (e.data! as Map<Object?, Object?>).cast<String, Object?>())
      .toList();

  int framesFor(String rid) =>
      injects().where((Map<String, Object?> p) => p['request_id'] == rid).length;

  void answer(Map<String, Object?> frame) {
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'request_id': frame['request_id'],
      if (frame['entry_id'] != null) 'entry_id': frame['entry_id'],
      'mode': 'sendinput',
      'inject_target': <String, Object?>{
        'window_title': 'Untitled - gedit',
        'process_name': 'gedit',
        'injected_at': 'now',
      },
    });
  }

  Future<void> dispose() async {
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
  }
}
