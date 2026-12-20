import 'dart:async';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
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

const LiveConnection _pcA = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'saas|instance:inst-A-relay',
  pcId: 'pc-A-relay',
  channel: ServerChannel.cloudRelay,
);

const LiveConnection _pcALan = LiveConnection(
  machineUid: 'machine-uid-AAAA',
  pairingIdentity: 'standalone|instance:inst-A-lan',
  pcId: 'pc-A-lan',
  channel: ServerChannel.lan,
);

const LiveConnection _pcB = LiveConnection(
  machineUid: 'machine-uid-BBBB',
  pairingIdentity: 'saas|instance:inst-B-relay',
  pcId: 'pc-B-relay',
  channel: ServerChannel.cloudRelay,
);

class _GatedReplaceStore implements OutboxStore {
  final InMemoryOutboxStore inner = InMemoryOutboxStore();
  Completer<void>? inflightEntered;
  Completer<void>? inflightGate;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (item.state == OutboxDeliveryState.inflight && inflightGate != null) {
      inflightEntered?.complete();
      inflightEntered = null;
      await inflightGate!.future;
    }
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

class _Host implements OutboxDrainHost {
  LiveConnection current = _pcA;
  final List<(String requestId, String targetPcId, int attempts)> sends =
      <(String, String, int)>[];
  final List<(String requestId, String targetPcId, InjectOrigin origin)>
      origins = <(String, String, InjectOrigin)>[];

  @override
  LiveConnection get liveConnection => current;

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
    sends.add((item.requestId, targetPcId, item.attempts));
    origins.add((item.requestId, targetPcId, origin));
    return true;
  }

  @override
  void onOutboxChanged() {}
}

void main() {
  test(
      'attempt re-resolves target after _persistItemIf(attempting): switch A->B '
      'during write sends nothing to B and puts item back to queued with 0 attempts spent',
      () async {
    final _GatedReplaceStore store = _GatedReplaceStore();
    final _Host host = _Host();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => false,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    addTearDown(box.dispose);

    await box.enqueueText(
      requestId: 'r-switch',
      entryId: 'loc-switch',
      wireEntryId: 'loc-switch',
      source: 'stt',
      text: 'secret for A',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    store.inflightEntered = entered;
    store.inflightGate = gate;

    final Future<OutboxDrainReport> draining = box.drain();
    await entered.future;

    // Computer changes to B while `_persistItemIf(attempting)` awaits disk!
    host.current = _pcB;
    gate.complete();
    store.inflightGate = null;

    final OutboxDrainReport report = await draining;
    expect(host.sends, isEmpty,
        reason: 'must not send A frame with A target_pc_id over B connection');
    expect(report.sent, 0);
    expect(report.held['r-switch'], OutboxAddressRefusal.differentMachine);

    final OutboxItem stored = (await store.findByRequestId('r-switch'))!;
    expect(stored.state, OutboxDeliveryState.queued);
    expect(stored.attempts, 0,
        reason: 'must put item back to queued without spending attempt');
    expect(stored.lastAttemptAt, isNull);

    // Returning to A delivers once with A target_pc_id and attempts == 1.
    host.current = _pcA;
    final OutboxDrainReport recoveryReport = await box.drain();
    expect(recoveryReport.sent, 1);
    expect(host.sends, <(String, String, int)>[('r-switch', 'pc-A-relay', 1)]);
  });

  test(
      'attempt re-resolves target after _persistItemIf(attempting): channel '
      'switch A-relay -> A-lan during write drops stale targetPcId and sends on A-lan with 1 attempt',
      () async {
    final _GatedReplaceStore store = _GatedReplaceStore();
    final _Host host = _Host();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => false,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    addTearDown(box.dispose);

    await box.enqueueText(
      requestId: 'r-chan',
      entryId: 'loc-chan',
      wireEntryId: 'loc-chan',
      source: 'stt',
      text: 'msg for A',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    store.inflightEntered = entered;
    store.inflightGate = gate;

    final Future<OutboxDrainReport> draining = box.drain();
    await entered.future;

    // A switches channel from relay to LAN during the write.
    host.current = _pcALan;
    gate.complete();
    store.inflightGate = null;

    await draining;
    expect(
      host.sends.where(((String, String, int) s) => s.$2 == 'pc-A-relay'),
      isEmpty,
      reason: 'must not send stale pc-A-relay after target changed during write',
    );
    expect(host.sends, <(String, String, int)>[('r-chan', 'pc-A-lan', 1)]);
  });

  test(
      'end-to-end ChatController drain -> outboxSend: switch A->B during '
      '_persistItemIf(attempting) emits zero inject:request frames on B socket',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _GatedReplaceStore store = _GatedReplaceStore();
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
    session.applyPairedIdentity(const MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'wss://relay.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-A-relay',
      pairingId: 'pair-A',
      pcId: 'pc-A-relay',
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    ));
    session.serverChannel.value = ServerChannel.cloudRelay;
    session.noteRoomJoined(atHomeNode: true);
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();

    await controller.outbox.enqueueText(
      requestId: 'r-e2e',
      entryId: 'loc-e2e',
      wireEntryId: 'loc-e2e',
      source: 'stt',
      text: 'e2e text',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    store.inflightEntered = entered;
    store.inflightGate = gate;

    final Future<OutboxDrainReport> draining = controller.outbox.drain();
    await entered.future;

    session.applyPairedIdentity(const MobileSession(
      token: 'tok-B-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'wss://relay-b.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-B-relay',
      pairingId: 'pair-B',
      pcId: 'pc-B-relay',
      pcMachineUid: 'machine-uid-BBBB',
      pcName: 'Computer B',
    ));
    gate.complete();
    store.inflightGate = null;

    await draining;
    expect(transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);
    final OutboxItem item = (await store.findByRequestId('r-e2e'))!;
    expect(item.state, OutboxDeliveryState.queued);
    expect(item.attempts, 0);
  });

  test(
      'A5(a) / B5: post-write targetPcId switch preserves userRequested and '
      'holdout override so manual Resend emits InjectOrigin.live on follow-up drain',
      () async {
    final _GatedReplaceStore store = _GatedReplaceStore();
    final _Host host = _Host();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      retryLinkUp: () => false,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    addTearDown(box.dispose);

    // Enqueue an old (>60s) item that also carries deferPromisedAt and an active holdout.
    await box.enqueueText(
      requestId: 'r-manual-old',
      entryId: 'loc-manual-old',
      wireEntryId: 'loc-manual-old',
      source: 'stt',
      text: 'old manual resend',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc().subtract(const Duration(minutes: 5)),
      sendFirstFrameWithTarget: (_) => false,
    );
    await box.drain();
    await box.settle(
      correlationId: 'r-manual-old',
      ok: false,
      code: 'INJECT_PC_OFFLINE',
      retryAfterMs: 60000,
    );
    host.origins.clear();
    expect((await store.findByRequestId('r-manual-old'))!.deferPromisedAt, isNotNull);

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    store.inflightEntered = entered;
    store.inflightGate = gate;

    final Future<OutboxDrainReport> draining = box.drain(
      userRequestedEntryIds: const <String>{'loc-manual-old'},
    );
    await entered.future;

    // Channel switches relay -> LAN during persist(attempting).
    host.current = _pcALan;
    gate.complete();
    store.inflightGate = null;
    await draining;

    expect(
      host.origins,
      <(String, String, InjectOrigin)>[
        ('r-manual-old', 'pc-A-lan', InjectOrigin.live),
      ],
      reason: 'userRequested and holdout override must survive post-write requeue',
    );
  });

  test(
      'A5(b): post-write targetPcId switch during scoped no-answer retry '
      'never widens follow-up drain to unrelated queued items', () async {
    final _GatedReplaceStore store = _GatedReplaceStore();
    final _Host host = _Host();
    final DeliveryOutbox box = DeliveryOutbox(
      store: store,
      blobs: InMemoryOutboxBlobStore(),
      host: host,
      inflightTimeout: const Duration(milliseconds: 150),
      noAnswerBackoff: const <Duration>[Duration(milliseconds: 20)],
      retryLinkUp: () => true,
      pcAway: (known: () => false, writeRows: (_) {}),
    );
    addTearDown(box.dispose);

    await box.enqueueText(
      requestId: 'r-one',
      entryId: 'loc-one',
      wireEntryId: 'loc-one',
      source: 'stt',
      text: 'first item',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );
    await box.drain();
    expect(host.sends, <(String, String, int)>[('r-one', 'pc-A-relay', 1)]);
    host.sends.clear();

    // Wait for watchdog (150 ms) to requeue r-one and arm no-answer retry (20 ms).
    await Future<void>.delayed(const Duration(milliseconds: 160));
    expect((await store.findByRequestId('r-one'))!.state, OutboxDeliveryState.queued);

    // Enqueue unrelated queued item r-two before no-answer retry fires.
    // Its own 170ms first-attempt guard won't fire inside the 20ms settle window.
    await box.enqueueText(
      requestId: 'r-two',
      entryId: 'loc-two',
      wireEntryId: 'loc-two',
      source: 'stt',
      text: 'unrelated item',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    store.inflightEntered = entered;
    store.inflightGate = gate;

    // Wait for scoped no-answer retry on r-one to enter persist(attempting).
    await entered.future.timeout(const Duration(seconds: 2));
    host.current = _pcALan;
    gate.complete();
    store.inflightGate = null;
    await pumpEventQueue();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    expect(
      host.sends.map(((String, String, int) s) => s.$1).toList(),
      <String>['r-one'],
      reason: 'scoped single-item retry must NEVER drain unrelated r-two',
    );
    expect((await store.findByRequestId('r-two'))!.state, OutboxDeliveryState.queued);
  });
}
