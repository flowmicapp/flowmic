import 'dart:async' show unawaited;
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_inject_origin.dart'
    show kLiveDeliveryWindow;
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/pc_presence.dart';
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

const LiveConnection _onALan = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

const LiveConnection _onARelay = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'saas|instance:inst-A-relay',
  pcId: 'pc-A-relay',
  channel: ServerChannel.cloudRelay,
);

const LiveConnection _onBRelay = LiveConnection(
  machineUid: 'machine-uid-BBBB',
  pairingIdentity: 'saas|instance:inst-B-relay',
  pcId: 'pc-B-relay',
  channel: ServerChannel.cloudRelay,
);

class _Host implements OutboxDrainHost {
  LiveConnection current = _onALan;
  int ensureCalls = 0;
  final List<(String, String, InjectOrigin)> sends =
      <(String, String, InjectOrigin)>[];

  @override
  LiveConnection get liveConnection => current;

  @override
  Future<bool> ensureLink() async {
    ensureCalls++;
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
    sends.add((item.requestId, targetPcId, origin));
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

  void enqueueBeside(String id, {Duration age = Duration.zero}) {
    box.enqueueText(
      requestId: id,
      entryId: 'loc_$id',
      wireEntryId: 'loc_$id',
      source: 'stt',
      text: 'hello A',
      mode: 'realtime',
      createdAt: clock.now().toUtc().subtract(age),
      sendFirstFrameWithTarget: (_) => true,
    );
    fake.flushMicrotasks();
  }

  OutboxItem item(String id) {
    OutboxItem? out;
    store.findByRequestId(id).then((OutboxItem? i) => out = i);
    fake.flushMicrotasks();
    return out!;
  }
}

Future<void> _flush(WidgetTester tester) async {
  for (int i = 0; i < 12; i++) {
    await tester.pump();
  }
}

Future<void> _elapse(WidgetTester tester, Duration span) async {
  for (Duration t = Duration.zero; t < span; t += const Duration(seconds: 1)) {
    await tester.pump(const Duration(seconds: 1));
  }
  await _flush(tester);
}

void main() {
  test(
      'item for A whose retry timer fires while B is connected and away: '
      'does NOT write deferPromisedAt or pc-away row status onto A', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueBeside('t1');

      // Switch to Computer B, which is known away.
      async.elapse(const Duration(seconds: 10));
      rig.host.current = _onBRelay;
      rig.pcAway = true;

      // Pass both the 50 s first-attempt guard and the 60 s live window.
      async.elapse(const Duration(seconds: 120));

      expect(
        rig.rowWrites,
        isEmpty,
        reason: 'only B is known away — must not mark A\'s rows INJECT_PC_OFFLINE',
      );
      expect(
        rig.item('t1').deferPromisedAt,
        isNull,
        reason: 'must not stamp deferPromisedAt on A\'s item from B\'s away state',
      );
      expect(rig.host.sends, isEmpty);

      // Switching back to A while A is online drains cleanly.
      rig.host.current = _onALan;
      rig.pcAway = false;
      rig.box.drain();
      async.flushMicrotasks();
      expect(rig.host.sends, hasLength(1));
      expect(rig.host.sends.single.$2, 'pc-A-lan');

      rig.box.dispose();
    });
  });

  test(
      'item for A whose retry timer fires while B is connected and online: '
      'does not probe/drain B for A\'s item', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueBeside('t1');

      async.elapse(const Duration(seconds: 10));
      rig.host.current = _onBRelay;
      rig.pcAway = false;

      async.elapse(kOutboxInflightTimeout + kOutboxNoAnswerRetryBackoff.first + const Duration(seconds: 1));
      expect(rig.host.ensureCalls, 0);
      expect(rig.host.sends, isEmpty);

      rig.box.dispose();
    });
  });

  test(
      'POSITIVE CONTROL: Computer A reached over its second channel under another '
      'pc_id and known away DOES write pc-away promise for A\'s item', () {
    fakeAsync((FakeAsync async) {
      final _Rig rig = _Rig(async);
      rig.enqueueBeside('t1');

      // Same machine A over its second channel (relay), known away.
      async.elapse(const Duration(seconds: 10));
      rig.host.current = _onARelay;
      rig.pcAway = true;

      async.elapse(
        kLiveDeliveryWindow - const Duration(seconds: 10) + const Duration(seconds: 5),
      );

      expect(rig.item('t1').deferPromisedAt, isNotNull);
      expect(rig.rowWrites.map((OutboxItem i) => i.requestId), <String>['t1']);

      rig.box.dispose();
    });
  });

  testWidgets(
      'end-to-end: A\'s spoken row keeps no pc-away stamp when B is measured '
      'offline at retry time',
      (WidgetTester tester) async {
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    const MobileSession pcA = MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: 'wss://relay-a.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-A',
      pairingId: 'pair-A',
      pcId: 'pc-A',
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );
    const MobileSession pcB = MobileSession(
      token: 'tok-B-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: 'wss://relay-b.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-B',
      pairingId: 'pair-B',
      pcId: 'pc-B',
      pcMachineUid: 'machine-uid-BBBB',
      pcName: 'Computer B',
    );
    session.applyPairedIdentity(pcA);

    final InMemoryOutboxStore outboxStore = InMemoryOutboxStore();
    final TimelineStore timeline = newTestStore();
    final ChatController controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: DestinationController(),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );

    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await _flush(tester);

    // Speak on Computer A; live frame goes out, no answer.
    unawaited(controller.pttDown());
    unawaited(controller.pttUp());
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': 'spoken for A',
      'confidence': 0.95,
      'language': 'en',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 1000,
    });
    await _flush(tester);
    final TimelineEntry rowA = timeline.entries.single;
    expect(rowA.clientId, isNotEmpty);

    // Switch to Computer B, and B is reported offline by an unrelated delivery.
    await _elapse(tester, const Duration(seconds: 10));
    session.applyPairedIdentity(pcB);
    session.noteRoomJoined(atHomeNode: true);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': false,
      'mode': 'cached',
      'error': 'INJECT_PC_OFFLINE',
      'request_id': 'unrelated-on-b',
    });
    await _flush(tester);
    expect(session.pcPresence.value, PcPresence.offline);

    // Pass 50 s first-attempt guard + 60 s live window while on B.
    await _elapse(tester, const Duration(seconds: 65));

    final TimelineEntry afterRow = timeline.findById(rowA.id)!;
    expect(
      afterRow.failureReason,
      isNull,
      reason: 'A\'s row must not claim A is away just because B is offline',
    );
    final OutboxItem? afterItem = await outboxStore.findByRequestId(rowA.clientId);
    expect(afterItem, isNotNull);
    expect(
      afterItem!.deferPromisedAt,
      isNull,
      reason: 'A\'s outbox item must not get deferPromisedAt from B\'s offline state',
    );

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
    expect(disposed, isTrue);
  });
}
