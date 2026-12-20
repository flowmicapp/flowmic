import 'dart:async';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

class _GatedOutboxStore implements OutboxStore {
  final InMemoryOutboxStore inner = InMemoryOutboxStore();
  Completer<void>? upsertEntered;
  Completer<void>? upsertGate;

  @override
  Future<void> upsert(OutboxItem item) async {
    upsertEntered?.complete();
    upsertEntered = null;
    final Completer<void>? g = upsertGate;
    if (g != null) await g.future;
    return inner.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() => inner.loadPending();

  @override
  Future<List<OutboxItem>> loadAll() => inner.loadAll();

  @override
  Future<OutboxItem?> findByRequestId(String requestId) =>
      inner.findByRequestId(requestId);
}

class _RejoinTransport extends FakeSocketTransport {
  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    if (ackQueue.isNotEmpty) {
      return await super.emitWithAck<R>(event, payload, timeout: timeout);
    }
    return <String, Object?>{'ok': true} as R;
  }
}

MobileSession _pcA({String? pcId = 'pc-A', String? machineUid = 'mach-A'}) =>
    MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: 'http://127.0.0.1:41879',
      channel: 'standalone',
      pcInstanceId: 'inst-A',
      pairingId: 'pair-A',
      pcId: pcId,
      pcMachineUid: machineUid,
      pcName: 'Computer A',
    );

MobileSession _pcB() => const MobileSession(
      token: 'tok-B-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: 'http://127.0.0.1:41880',
      channel: 'standalone',
      pcInstanceId: 'inst-B',
      pairingId: 'pair-B',
      pcId: 'pc-B',
      pcMachineUid: 'mach-B',
      pcName: 'Computer B',
    );

Future<void> _speak(ChatController c, FakeSocketTransport t, String text) async {
  expect(await c.pttDown(), isTrue);
  await c.pttUp();
  t.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
    'text': text,
    'confidence': 0.95,
    'language': 'zh',
    'segment_idx': 0,
    'is_segment': false,
    'duration_ms': 400,
  });
}

void main() {
  test(
      'pc_id learned on mobile:reconnect ack while link stays up populates '
      'session.pcId before roomJoins edge fires and drains held item', () async {
    final _RejoinTransport transport = _RejoinTransport()..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _GatedOutboxStore store = _GatedOutboxStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: store,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    transport.ackQueue.add(<String, Object?>{
      'ok': true,
      'pc_name': 'Computer A',
      'pc_instance_id': 'inst-A',
      'pc_online': true,
    });
    expect(await session.resumePairing(_pcA(pcId: null, machineUid: null)), isTrue);
    transport.pushStatus(SocketStatus.connected);

    await controller.outbox.enqueueText(
      requestId: 'held-legacy-1',
      entryId: 'loc-legacy-1',
      wireEntryId: 'loc-legacy-1',
      source: 'stt',
      text: '等学到pc_id再投',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
    );
    await controller.outbox.drain();
    expect(transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    String? pcIdAtEdge;
    String? machineAtEdge;
    session.roomJoins.addListener(() {
      pcIdAtEdge = session.pcId;
      machineAtEdge = session.pcMachineUid;
    });

    transport.ackQueue.add(<String, Object?>{
      'ok': true,
      'pc_id': 'pc-A-learned',
      'pc_machine_uid': 'mach-A',
      'pc_name': 'Computer A',
      'pc_online': true,
    });
    await session.retryUnansweredReconnect();
    await pumpEventQueue();

    expect(
      pcIdAtEdge,
      'pc-A-learned',
      reason: 'roomJoins listener must already observe the learned pc_id',
    );
    expect(
      machineAtEdge,
      'mach-A',
      reason: 'roomJoins listener must already observe pc_machine_uid',
    );
    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    expect(
      (injects.single.data! as Map<Object?, Object?>)['target_pc_id'],
      'pc-A-learned',
    );
  });

  test(
      'DeliveryLinkUp drain triggered while an earlier drain is holding an item '
      'runs a follow-up pass so switching A -> B -> A mid-drain still delivers',
      () async {
    final _RejoinTransport transport = _RejoinTransport()..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _GatedOutboxStore store = _GatedOutboxStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: store,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    session.applyPairedIdentity(_pcA());
    transport.pushStatus(SocketStatus.connected);
    await controller.outbox.enqueueText(
      requestId: 'for-A',
      entryId: 'loc-for-A',
      wireEntryId: 'loc-for-A',
      source: 'stt',
      text: '给A的话',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
    );

    // Switch to Computer B; start drain #1 and park inside hold_note persistence.
    session.applyPairedIdentity(_pcB());
    final Completer<void> holdEntered = Completer<void>();
    final Completer<void> holdGate = Completer<void>();
    store.upsertEntered = holdEntered;
    store.upsertGate = holdGate;

    final Future<void> drain1 = controller.outbox.drain();
    await holdEntered.future;
    expect(transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    // While drain #1 is mid-pass, user switches back to A and enters A's room.
    session.applyPairedIdentity(_pcA());
    session.noteRoomJoined(atHomeNode: true);

    holdGate.complete();
    store.upsertGate = null;
    await drain1;
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(
      injects,
      hasLength(1),
      reason: 'colliding DeliveryLinkUp drain must trigger a follow-up pass',
    );
    expect(
      (injects.single.data! as Map<Object?, Object?>)['target_pc_id'],
      'pc-A',
    );
  });

  test(
      'first frame held on noConnection (clearConnectedInstance during persist) '
      'drains on link up via resumePairing -> noteRoomJoined', () async {
    final _RejoinTransport transport = _RejoinTransport()..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _GatedOutboxStore store = _GatedOutboxStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: store,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    session.applyPairedIdentity(_pcA());
    transport.pushStatus(SocketStatus.connected);

    final Completer<void> upsertEntered = Completer<void>();
    final Completer<void> upsertGate = Completer<void>();
    store.upsertEntered = upsertEntered;
    store.upsertGate = upsertGate;

    await _speak(controller, transport, '断连暂存');
    await upsertEntered.future;

    session.clearConnectedInstance();
    upsertGate.complete();
    store.upsertGate = null;
    await pumpEventQueue();
    expect(transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    transport.ackQueue.add(<String, Object?>{
      'ok': true,
      'pc_id': 'pc-A',
      'pc_machine_uid': 'mach-A',
      'pc_name': 'Computer A',
      'pc_online': true,
    });
    expect(await session.resumePairing(_pcA()), isTrue);
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    expect((injects.single.data! as Map<Object?, Object?>)['target_pc_id'], 'pc-A');
  });

  test(
      'first frame held on differentMachine (A -> B during persist) drains '
      'when computer changes back to A via resumePairing -> noteRoomJoined', () async {
    final _RejoinTransport transport = _RejoinTransport()..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _GatedOutboxStore store = _GatedOutboxStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: store,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    session.applyPairedIdentity(_pcA());
    transport.pushStatus(SocketStatus.connected);

    final Completer<void> upsertEntered = Completer<void>();
    final Completer<void> upsertGate = Completer<void>();
    store.upsertEntered = upsertEntered;
    store.upsertGate = upsertGate;

    await _speak(controller, transport, '切机暂存');
    await upsertEntered.future;

    session.applyPairedIdentity(_pcB());
    upsertGate.complete();
    store.upsertGate = null;
    await pumpEventQueue();
    expect(transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    transport.ackQueue.add(<String, Object?>{
      'ok': true,
      'pc_id': 'pc-A-rejoin',
      'pc_machine_uid': 'mach-A',
      'pc_name': 'Computer A',
      'pc_online': true,
    });
    expect(await session.resumePairing(_pcA()), isTrue);
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    expect(
      (injects.single.data! as Map<Object?, Object?>)['target_pc_id'],
      'pc-A-rejoin',
    );
  });
}
