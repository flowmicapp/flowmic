import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/rc3_rig.dart';
import 'support/temp_teardown.dart';

class _PassStore implements OutboxStore {
  final InMemoryOutboxStore inner = InMemoryOutboxStore();
  Completer<void>? loadPendingEntered;
  Completer<void>? loadPendingGate;

  @override
  Future<void> upsert(OutboxItem item) => inner.upsert(item);

  @override
  Future<List<OutboxItem>> loadPending() async {
    loadPendingEntered?.complete();
    loadPendingEntered = null;
    final Completer<void>? g = loadPendingGate;
    if (g != null) await g.future;
    return inner.loadPending();
  }

  @override
  Future<List<OutboxItem>> loadAll() => inner.loadAll();

  @override
  Future<OutboxItem?> findByRequestId(String requestId) =>
      inner.findByRequestId(requestId);
}

Future<void> _seedRecording(Rc3Rig r, String id) async {
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: r.store.dirPath,
    recordingId: id,
    fs: r.fs,
    configSnapshot: const <String, Object?>{
      kConfigSnapshotMode: 'realtime',
      kConfigSnapshotSourceLang: 'zh',
      kConfigSnapshotPrefsDigest: '',
      kConfigSnapshotRouteChannel: 'relay',
      kConfigSnapshotRouteEngine: 'sherpa-local',
    },
    commitInterval: const Duration(days: 1),
  );
  await j.appendPcm(Uint8List.fromList(makePcm(32000)));
  await j.close();
}

void main() {
  test(
      'A10 / B8: awaiting sweep or retranscribe inside active _chain fails '
      'loudly without deadlocking, while unawaited(sweep) queues normally',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-r4-a10-');
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.reconnect.noteServerCapabilities(const <String, Object?>{
      'capabilities': <String>[
        kCapabilityCoverageReceipt,
        kCapabilityDeliveryNoneSafe,
        kCapabilityIdempotentOperation,
      ],
    });
    final TimelineStore timeline = newTestStore();
    final BackfillRunner runner = BackfillRunner(
      session: session,
      store: timeline,
      sleep: (Duration _) async {},
    );
    transport.pushStatus(SocketStatus.connected);
    addTearDown(() async {
      runner.dispose();
      timeline.dispose();
      await spill.dispose();
      await session.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });
    // Ensure journalLeg is initialized so serialize hook is active.
    expect(runner.journalLeg, isNotNull);

    // 1. Re-entrant await sweep() inside serialize() must throw, not hang.
    Object? caughtSweep;
    await expectLater(
      session.articles.attempts
          .serialize(() async {
            try {
              await runner.sweep(sourceLang: 'zh');
            } on Object catch (e) {
              caughtSweep = e;
              rethrow;
            }
          })
          .timeout(const Duration(seconds: 1)),
      throwsA(anyOf(isA<AssertionError>(), isA<StateError>())),
    );
    expect(caughtSweep, anyOf(isA<AssertionError>(), isA<StateError>()));
    await pumpEventQueue();
    expect(runner.isBusy, isFalse);

    // 2. Re-entrant await retranscribe() inside serialize() must also throw, not hang.
    Object? caughtRetry;
    await expectLater(
      session.articles.attempts
          .serialize(() async {
            try {
              await runner.retranscribe(
                  recordingId: 'missing', sourceLang: 'zh');
            } on Object catch (e) {
              caughtRetry = e;
              rethrow;
            }
          })
          .timeout(const Duration(seconds: 1)),
      throwsA(anyOf(isA<AssertionError>(), isA<StateError>())),
    );
    expect(caughtRetry, anyOf(isA<AssertionError>(), isA<StateError>()));
    await pumpEventQueue();
    expect(runner.isBusy, isFalse);

    // 3. unawaited(sweep) triggered from inside serialize() queues and runs after.
    await session.articles.attempts
        .serialize(() async {
          unawaited(runner.sweep(sourceLang: 'zh'));
        })
        .timeout(const Duration(seconds: 1));
    await runner.sweep(sourceLang: 'zh').timeout(const Duration(seconds: 1));
    expect(runner.isBusy, isFalse);
  });

  test(
      'A8(c): synchronous audio:start refusal (stt:error with no stt:engine-status) '
      'does not send audio:stop {discard: true} or arm discard fence', () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 200),
      ),
    );
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    r.relay.refuseRecoveryStartWith = kSttConfigMissingCode;
    await _seedRecording(r, 'run-sync-refusal');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    final List<Map<String, Object?>> discardStops = r.relay
        .emittedWhere(FlowMicEvents.audioStop)
        .map((e) => e.data)
        .whereType<Map<String, Object?>>()
        .where((Map<String, Object?> m) => m['discard'] == true)
        .toList();
    expect(discardStops, isEmpty,
        reason:
            'synchronous audio:start refusal never opened a session; sending discard stop could kill an unrelated flushing session');
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
    expect(r.session.fsm.session, SessionState.idle);
    expect((await r.manifest())!.attempts.single.failureCode,
        kSttConfigMissingCode);
  });

  test(
      'B2 check 2: noteRoomJoined firing while _admit awaits _enforceCapacity '
      'before _refreshDerived still schedules a drain for the admitted item',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    const MobileSession pcA = MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'wss://relay.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-A',
      pairingId: 'pair-A',
      pcId: 'pc-A-relay',
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );
    session.applyPairedIdentity(pcA);
    session.serverChannel.value = ServerChannel.cloudRelay;
    session.noteRoomJoined(atHomeNode: true);
    transport.pushStatus(SocketStatus.connected);

    final _PassStore store = _PassStore();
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
    await pumpEventQueue();
    expect(controller.outbox.pendingCountIsKnown, isTrue);
    expect(controller.outbox.pendingCountTotal, 0);

    // Park _admit inside _enforceCapacity (after persist + held first frame).
    transport.pushStatus(SocketStatus.disconnected);
    final Completer<void> inCap = Completer<void>();
    final Completer<void> releaseCap = Completer<void>();
    store.loadPendingEntered = inCap;
    store.loadPendingGate = releaseCap;

    final Future<OutboxItem?> enq = controller.outbox.enqueueText(
      requestId: 'r-cap-race',
      entryId: 'e-cap-race',
      wireEntryId: 'e-cap-race',
      source: 'stt',
      text: 'held during cap',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrameWithTarget: (_) => false,
    );
    await inCap.future;

    // Room joins for A BEFORE _refreshDerived runs -> pendingCountTotal is still 0.
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    releaseCap.complete();
    await enq;
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1),
        reason:
            'onDeliveryLinkUpRouted must not skip draining an item already in _memory during _enforceCapacity');
    expect((injects.single.data! as Map<Object?, Object?>)['request_id'],
        'r-cap-race');
  });
}
