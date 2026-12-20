import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:clock/clock.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/delivery_outbox.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_destination.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/pending_recovery.dart' show PendingRetryOutcome;
import 'package:flowmic/src/session/recording_route.dart' show routeChannelWire;
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode, InjectOrigin, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

class _RealHttpOverrides extends HttpOverrides {}

Future<T> _withRealHttp<T>(Future<T> Function() body) =>
    HttpOverrides.runWithHttpOverrides<Future<T>>(body, _RealHttpOverrides());

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => _kPng;
}

class _HangAckTransport extends FakeSocketTransport {
  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) =>
      Completer<R>().future;
}

class _ThrowOnceAudioRecorder extends FakeAudioRecorder {
  bool throwNextStart = false;

  @override
  Future<void> start({required int sampleRate, required int numChannels}) async {
    if (throwNextStart) {
      throwNextStart = false;
      throw StateError('mic start failed (test)');
    }
    return super.start(sampleRate: sampleRate, numChannels: numChannels);
  }
}

class _GatedOutboxStore extends InMemoryOutboxStore {
  bool Function(OutboxItem item)? shouldHoldUpsert;
  Completer<void>? upsertEntered;
  Completer<void>? upsertRelease;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (shouldHoldUpsert?.call(item) ?? false) {
      shouldHoldUpsert = null;
      upsertEntered?.complete();
      upsertEntered = null;
      await upsertRelease?.future;
    }
    return super.upsert(item);
  }
}

class _GateBlobStore extends InMemoryOutboxBlobStore {
  Completer<void>? putEntered;
  Completer<void>? putRelease;

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    putEntered?.complete();
    putEntered = null;
    final Completer<void>? g = putRelease;
    if (g != null) await g.future;
    return super.put(
      requestId: requestId,
      bytes: bytes,
      extension: extension,
    );
  }
}

class _HoldSendHost implements OutboxDrainHost {
  final List<String> sends = <String>[];
  Completer<bool>? sendGate;
  Completer<void>? sendEntered;

  @override
  LiveConnection get liveConnection => const LiveConnection(
        machineUid: 'machine-A',
        pairingIdentity: 'standalone|instance:inst-A',
        pcId: 'pc-A',
        channel: ServerChannel.lan,
      );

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
    sends.add(item.requestId);
    final Completer<bool>? g = sendGate;
    if (g != null) {
      sendGate = null;
      sendEntered?.complete();
      sendEntered = null;
      return g.future;
    }
    return true;
  }

  @override
  void onOutboxChanged() {}
}

class _TrackingLegacyStore extends RetainedAudioStore {
  _TrackingLegacyStore({required super.dir, required super.clock});
  int pendingSegmentsCalls = 0;

  @override
  Future<List<int>> pendingSegments({
    String? session,
    bool includeUnverified = false,
  }) {
    pendingSegmentsCalls++;
    return super.pendingSegments(
      session: session,
      includeUnverified: includeUnverified,
    );
  }
}

void main() {
  test(
      'A3/B2(a): after abortBackfill on an unacking relay, VERY FIRST pttDown '
      'receives live speech frames instead of dropping them for 10 s', () {
    fakeAsync((FakeAsync async) {
      final _HangAckTransport hang = _HangAckTransport();
      final PttSession s = newTestSession(
        transport: hang,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      hang.pushStatus(SocketStatus.connected);

      const RecoveryIdentity stopped = RecoveryIdentity(
        recordingId: 'rec-aborted',
        jobId: 'job-aborted',
        attemptId: 'att-aborted-1',
        operationId: 'op-aborted-1',
        attemptKind: RecoveryAttemptKind.autoRetry,
        range: RecoverySampleRange(0, 16000),
        audioFormatVersion: 1,
      );
      expect(
        s.beginBackfill(
          mode: FlowMode.realtime,
          sourceLang: 'zh',
          identity: stopped,
        ),
        BackfillStart.started,
      );
      s.articles.attempts.openedRecovery(
        attemptId: stopped.attemptId,
        recordingId: stopped.recordingId,
        rangeStartSample: 0,
        rangeEndSample: 16000,
        rangeMs: 1000,
      );
      s.abortBackfill();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      // Next live press opens even though discard stop was never acknowledged.
      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'first live recording must not be fenced behind unacked abort',
      );

      // Stale terminal final naming the stopped attempt IS still dropped.
      hang.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'stale aborted recovery words',
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 1000,
        'coverage_receipt_version': 1,
        'recording_id': stopped.recordingId,
        'attempt_id': stopped.attemptId,
        'range_start_sample': 0,
        'range_end_sample': 16000,
        'ended_normally': true,
        'fed_frames': 5,
        'seq_gaps': 0,
        'drops': 0,
        'engine_leg_rollovers': 0,
      });
      expect(s.segments.unsettledJoined, isEmpty);

      // Live speech frames (even without coverage/attempt_id) are NOT dropped.
      s.serverChannel.value = ServerChannel.cloudRelay;
      hang.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'ready',
      });
      expect(
        s.routeEngine.providerNow(
          channel: routeChannelWire(ServerChannel.cloudRelay),
          pc: s.pcMachineUid,
        ),
        'soniox',
      );
      hang.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'live hello',
        'segment_idx': 0,
      });
      expect(s.segments.unsettledJoined, 'live hello');

      unawaited(s.pttUp());
      async.flushMicrotasks();
      hang.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'live hello world',
        'confidence': 0.95,
        'language': 'en',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 500,
      });
      async.flushMicrotasks();
      async.elapse(const Duration(milliseconds: 1));
      expect(s.segments.unsettledJoined, 'live hello world');
      expect(s.fsm.session, SessionState.idle);

      unawaited(s.dispose());
      unawaited(hang.close());
      async.flushMicrotasks();
    });
  });

  test(
      'A3/B2(b): yieldRecoveryForLive followed by failing audio.start does not '
      'leak discard fence budget to a subsequent pttDown', () {
    fakeAsync((FakeAsync async) {
      final _HangAckTransport hang = _HangAckTransport();
      final _ThrowOnceAudioRecorder rec = _ThrowOnceAudioRecorder();
      final PttSession s = newTestSession(
        transport: hang,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      hang.pushStatus(SocketStatus.connected);

      const RecoveryIdentity recId = RecoveryIdentity(
        recordingId: 'rec-y1',
        jobId: 'job-y1',
        attemptId: 'att-y1',
        operationId: 'op-y1',
        attemptKind: RecoveryAttemptKind.autoRetry,
        range: RecoverySampleRange(0, 16000),
        audioFormatVersion: 1,
      );
      expect(
        s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh', identity: recId),
        BackfillStart.started,
      );
      s.articles.attempts.openedRecovery(
        attemptId: recId.attemptId,
        recordingId: recId.recordingId,
        rangeStartSample: 0,
        rangeEndSample: 16000,
        rangeMs: 1000,
      );

      // First pttDown yields recovery, then fails in audio.start().
      rec.throwNextStart = true;
      bool firstOk = true;
      unawaited(s.pttDown().then((bool v) => firstOk = v));
      async.flushMicrotasks();
      expect(firstOk, isFalse);

      // Second pttDown starts cleanly and must not inherit a stale yield fence.
      bool secondOk = false;
      unawaited(s.pttDown().then((bool v) => secondOk = v));
      async.flushMicrotasks();
      expect(secondOk, isTrue);
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      hang.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'second press ok',
        'segment_idx': 0,
      });
      expect(s.segments.unsettledJoined, 'second press ok');

      unawaited(s.pttCancel());
      unawaited(s.dispose());
      unawaited(hang.close());
      async.flushMicrotasks();
    });
  });

  test(
      'A3/B2(c): yieldRecoveryForLive on an unacking relay never drops live '
      'recording speech once live audio streams', () {
    fakeAsync((FakeAsync async) {
      final _HangAckTransport hang = _HangAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: hang,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      hang.pushStatus(SocketStatus.connected);

      const RecoveryIdentity yielding = RecoveryIdentity(
        recordingId: 'rec-y2',
        jobId: 'job-y2',
        attemptId: 'att-y2',
        operationId: 'op-y2',
        attemptKind: RecoveryAttemptKind.autoRetry,
        range: RecoverySampleRange(0, 16000),
        audioFormatVersion: 1,
      );
      expect(
        s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh', identity: yielding),
        BackfillStart.started,
      );
      s.articles.attempts.openedRecovery(
        attemptId: yielding.attemptId,
        recordingId: yielding.recordingId,
        rangeStartSample: 0,
        rangeEndSample: 16000,
        rangeMs: 1000,
      );

      bool ok = false;
      unawaited(s.pttDown().then((bool v) => ok = v));
      async.flushMicrotasks();
      expect(ok, isTrue);

      // User actually speaks -> audio:chunk goes on wire; relay never acks stop.
      rec.feed(makePcm(6400));
      async.flushMicrotasks();

      hang.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'spoken live',
        'segment_idx': 0,
      });
      expect(
        s.segments.unsettledJoined,
        'spoken live',
        reason: 'live speech after audio:chunk must never be dropped on unacking relay',
      );

      unawaited(s.pttCancel());
      unawaited(s.dispose());
      unawaited(hang.close());
      async.flushMicrotasks();
    });
  });

  test(
      'A7: BackfillRunner never cancels joined external retranscribe or '
      'false-positives on synchronous progress listener calls', () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-r5-a7-');
    final _TrackingLegacyStore store =
        _TrackingLegacyStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill =
        RetainedAudioSpill(store: store, retainFromFirstFrame: true);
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
    session.serverChannel.value = ServerChannel.lan;
    final TimelineStore timeline = newTestStore();
    final BackfillRunner runner = BackfillRunner(
      session: session,
      store: timeline,
      settleTimeout: const Duration(seconds: 2),
      sleep: (Duration _) async {},
    );
    expect(runner.journalLeg, isNotNull);
    transport.pushStatus(SocketStatus.connected);
    addTearDown(() async {
      runner.dispose();
      timeline.dispose();
      await spill.dispose();
      await session.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });

    // Part 2: synchronous progress listener calling await runner.sweep inside work()
    // must NOT trigger false-positive re-entrancy AssertionError/StateError.
    Object? listenerError;
    bool triggered = false;
    runner.progress.addListener(() {
      if (runner.progress.value.running && !triggered) {
        triggered = true;
        unawaited(
          runner.sweep(sourceLang: 'zh').then(
                (_) {},
                onError: (Object e) => listenerError = e,
              ),
        );
      }
    });
    await runner.sweep(sourceLang: 'zh');
    await pumpEventQueue();
    expect(triggered, isTrue);
    expect(listenerError, isNull);

    // Part 1: inside active pass (serialize), invoke retranscribe; external caller
    // joins the in-flight press; then inside pass awaits it (throws reentry error).
    // External caller MUST NOT be cancelled to PendingRetryOutcome.failed without running leg-1.
    store.beginSession('leg-1');
    await store.append(segmentIdx: 0, bytes: Uint8List(6400));
    store.endSession();
    await store.writeLegacyRetry(
      'leg-1',
      const LegacyRetryRecord(starts: 1, failedStarts: 1),
    );
    store.pendingSegmentsCalls = 0;
    final int beforeStarts =
        transport.emittedWhere(FlowMicEvents.audioStart).length;
    Future<PendingRetryOutcome>? externalFuture;
    await expectLater(
      session.articles.attempts.serialize(() async {
        final Future<PendingRetryOutcome> f = runner.retranscribe(
          recordingId: 'leg-1',
          sourceLang: 'zh',
          legacy: true,
        );
        // Schedule external caller outside active zone to join `f`.
        externalFuture = Zone.root.run(
          () => runner.retranscribe(
            recordingId: 'leg-1',
            sourceLang: 'zh',
            legacy: true,
          ),
        );
        await f;
      }),
      throwsA(anyOf(isA<AssertionError>(), isA<StateError>())),
    );
    // Feed stt:final once leg-1 sends audio:start.
    unawaited(() async {
      while (transport.emittedWhere(FlowMicEvents.audioStart).length <=
          beforeStarts) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'external retry ok',
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 400,
      });
    }());
    final PendingRetryOutcome ext = await externalFuture!;
    expect(ext, PendingRetryOutcome.done);
    expect(store.pendingSegmentsCalls, greaterThan(0));
  });

  test(
      'A8/B5: Resend joins claimed-unsent LAN HTTP send without bypassing to another '
      'PC; leaving LAN releases claim before draining once on Cloud Relay', () async {
    await _withRealHttp(() async {
      final HttpServer server1 =
          await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server1.close(force: true));

      final FakeSocketTransport transport = FakeSocketTransport()
        ..connectSucceeds = true;
      final PttSession session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      final InMemoryOutboxStore store = InMemoryOutboxStore();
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
        imagePicker: _FixedPicker(),
      );
      addTearDown(() async {
        await controller.dispose();
        dest.dispose();
        timeline.dispose();
        await session.dispose();
        await transport.close();
      });

      const MobileSession cloudA = MobileSession(
        token: 'tok-A-cloud-abcdefghijklmnopqrstuvwxyz',
        endpoint: 'wss://relay.example.com',
        channel: 'saas',
        pcInstanceId: 'inst-A-relay',
        pairingId: 'pair-A-relay',
        pcId: 'pc-A-relay',
        pcMachineUid: 'machine-uid-AAAA',
        pcName: 'Computer A',
      );
      final MobileSession lanA = MobileSession(
        token: 'tok-A-lan-abcdefghijklmnopqrstuvwxyz',
        endpoint: 'http://127.0.0.1:${server1.port}',
        channel: 'standalone',
        pcInstanceId: 'inst-A-lan',
        pairingId: 'pair-A-lan',
        pcId: 'pc-A-lan',
        pcMachineUid: 'machine-uid-AAAA',
        pcName: 'Computer A',
      );
      const MobileSession pcB = MobileSession(
        token: 'tok-B-cloud-abcdefghijklmnopqrstuvwxyz',
        endpoint: 'wss://relay-b.example.com',
        channel: 'saas',
        pcInstanceId: 'inst-B-relay',
        pairingId: 'pair-B-relay',
        pcId: 'pc-B-relay',
        pcMachineUid: 'machine-uid-BBBB',
        pcName: 'Computer B',
      );

      final Completer<HttpRequest> serverReq = Completer<HttpRequest>();
      unawaited(server1.forEach((HttpRequest req) async {
        await req.drain<void>();
        if (!serverReq.isCompleted) {
          serverReq.complete(req);
        }
      }));

      await controller.outbox.load();
      session.applyPairedIdentity(lanA);
      session.reconnect.configure(
        url: lanA.endpoint,
        token: lanA.token,
        replaceToken: true,
      );
      session.serverChannel.value = ServerChannel.lan;
      session.noteRoomJoined(atHomeNode: true);
      transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();

      DiagLog.instance.clear();
      final Future<ImageSendFailure?> sending = controller.sendImage();
      final HttpRequest req = await serverReq.future.timeout(
        const Duration(seconds: 5),
        onTimeout: () => fail('timed out waiting for HTTP upload on server1'),
      );

      final TimelineEntry row = timeline.entries.single;
      final String rid = row.clientId;

      // While sendImage holds the unsent first-frame claim over LAN HTTP,
      // Resend joins instead of starting a second send or bypassing the claim.
      controller.resendEntry(row);
      session.applyPairedIdentity(pcB);
      session.serverChannel.value = ServerChannel.cloudRelay;
      await controller.outbox
          .drain(userRequestedEntryIds: <String>{row.id})
          .timeout(
            const Duration(seconds: 5),
            onTimeout: () => fail('timed out draining while HTTP upload active'),
          );
      expect(
        transport.emittedWhere(FlowMicEvents.injectRequest),
        isEmpty,
        reason: 'claimed unsent HTTP send must join on Resend and emit nothing to pcB',
      );

      // Return to Computer A on Cloud Relay and drop the LAN socket.
      session.applyPairedIdentity(cloudA);
      session.reconnect.configure(
        url: cloudA.endpoint,
        token: cloudA.token,
        replaceToken: true,
      );
      session.serverChannel.value = ServerChannel.cloudRelay;
      final Socket sock = await req.response.detachSocket();
      sock.destroy();

      final ImageSendFailure? outcome = await sending.timeout(
        const Duration(seconds: 5),
        onTimeout: () => fail('sendImage timed out after LAN socket drop'),
      );
      expect(outcome, isNull);

      final DateTime deadline =
          DateTime.now().add(const Duration(seconds: 5));
      while (transport.emittedWhere(FlowMicEvents.injectRequest).isEmpty) {
        if (DateTime.now().isAfter(deadline)) {
          fail('timed out waiting for Cloud Relay inject:request after leaving LAN');
        }
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }

      final List<EventEnvelope> injects =
          transport.emittedWhere(FlowMicEvents.injectRequest);
      expect(
        injects,
        hasLength(1),
        reason: 'picture must emit once after claim release and LAN fallback',
      );
      final Map<String, Object?> payload =
          Map<String, Object?>.from(injects.single.data! as Map);
      expect(payload['request_id'], rid);
      expect(
        payload['target_pc_id'],
        'pc-A-relay',
        reason: 'picture must route to Computer A on Cloud Relay, never pcB',
      );
    });
  });

  test(
      'A9/B6: outboxArmItemWatchdog and outboxClaimFirstFrame do not leak timers '
      'when DeliveryOutbox is disposed during async work', () {
    fakeAsync((FakeAsync async) {
      final _HoldSendHost host = _HoldSendHost();
      final _GateBlobStore blobs = _GateBlobStore();
      final DeliveryOutbox box = DeliveryOutbox(
        store: InMemoryOutboxStore(),
        blobs: blobs,
        host: host,
        retryLinkUp: () => false,
        pcAway: (known: () => false, writeRows: (_) {}),
      );

      // Case 1: disposed while _host.send awaits -> outboxArmItemWatchdog must not leak.
      box.enqueueText(
        requestId: 'disp-1',
        entryId: 'loc-1',
        wireEntryId: 'loc-1',
        source: 'stt',
        text: 'hello',
        mode: 'realtime',
        createdAt: clock.now().toUtc(),
      );
      async.flushMicrotasks();

      final Completer<bool> sendGate = Completer<bool>();
      final Completer<void> sendEntered = Completer<void>();
      host.sendGate = sendGate;
      host.sendEntered = sendEntered;
      unawaited(box.drain());
      async.flushMicrotasks();
      expect(sendEntered.isCompleted, isTrue);

      box.dispose();
      sendGate.complete(true);
      async.flushMicrotasks();
      expect(
        async.pendingTimers,
        isEmpty,
        reason: 'arming watchdog after dispose must not create a timer',
      );

      // Case 2: disposed while _blobs.put awaits -> outboxClaimFirstFrame must not leak.
      final DeliveryOutbox box2 = DeliveryOutbox(
        store: InMemoryOutboxStore(),
        blobs: blobs,
        host: host,
        retryLinkUp: () => false,
        pcAway: (known: () => false, writeRows: (_) {}),
      );
      final Completer<void> putRelease = Completer<void>();
      final Completer<void> putEntered = Completer<void>();
      blobs.putEntered = putEntered;
      blobs.putRelease = putRelease;
      unawaited(
        box2.enqueueImage(
          requestId: 'disp-img',
          entryId: 'loc-img',
          bytes: _kPng,
          imageMime: 'image/png',
          extension: 'png',
          label: 'image',
          mode: 'realtime',
          createdAt: clock.now().toUtc(),
          firstFrameByCaller: true,
        ),
      );
      async.flushMicrotasks();
      expect(putEntered.isCompleted, isTrue);

      box2.dispose();
      putRelease.complete();
      async.flushMicrotasks();
      expect(
        async.pendingTimers,
        isEmpty,
        reason: 'claiming first frame after dispose must not create a timer',
      );
    });
  });

  test(
      'A2 & A4 (removed by Item 1): multi-owed-item verdicts never drop ok:true '
      'and >60s secure-input resend stays live during concurrent auto drain', () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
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
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await pumpEventQueue();

    // A2(a): Row e1 has old owed item u0, user calls reInject -> r0 in flight,
    // then u0's ok:true arrives -> u0 MUST settle delivered in outbox.
    await controller.outbox.enqueueText(
      requestId: 'u-old-1',
      entryId: 'loc-multi-1',
      wireEntryId: 'loc-multi-1',
      source: 'stt',
      text: 'old sentence',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc().subtract(const Duration(minutes: 5)),
      sendFirstFrame: () => false,
    );
    final TimelineEntry row1 = timeline.buildFromUtterance(
      clientId: 'u-old-1',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'edited sentence',
    );
    controller.reInject(row1);
    await pumpEventQueue();
    final String r0 = transport
        .emittedWhere(FlowMicEvents.injectRequest)
        .map((EventEnvelope e) => (e.data! as Map)['request_id']! as String)
        .last;
    expect(r0, isNot('u-old-1'));

    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'sendinput',
      'request_id': 'u-old-1',
      'entry_id': row1.id,
    });
    await pumpEventQueue();
    expect((await store.findByRequestId('u-old-1'))?.state,
        OutboxDeliveryState.delivered);
  });

  test(
      'A4 (removed by Item 1): >60 s secure-input resend stays live during '
      'concurrent auto drain', () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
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

    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await pumpEventQueue();

    final TimelineEntry aged = timeline.buildFromUtterance(
      clientId: 'u-aged-sec',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'old password line',
    );
    final DateTime fiveMinAgo =
        DateTime.now().toUtc().subtract(const Duration(minutes: 5));
    await store.upsert(OutboxItem(
      requestId: 'u-aged-sec',
      entryId: aged.id,
      wireEntryId: aged.id,
      coveredEntryIds: <String>[aged.id],
      kind: OutboxPayloadKind.text,
      source: 'stt',
      text: 'old password line',
      mode: 'realtime',
      createdAt: fiveMinAgo,
      enqueuedAt: fiveMinAgo,
      destinationMachineUid: session.pcMachineUid,
      destinationPairingIdentity: session.connectedInstanceId,
      enqueuedPcId: session.pcId,
      lastRefusalNote: 'INJECT_SECURE_INPUT_ACTIVE',
    ));
    await controller.outbox.load();

    final int beforeEmits =
        transport.emittedWhere(FlowMicEvents.injectRequest).length;
    controller.resendEntry(timeline.findById(aged.id)!);
    unawaited(controller.outbox.drain());
    await pumpEventQueue();
    final Map<Object?, Object?> emitted = transport
        .emittedWhere(FlowMicEvents.injectRequest)
        .last
        .data! as Map<Object?, Object?>;
    expect(
      transport.emittedWhere(FlowMicEvents.injectRequest).length,
      beforeEmits + 1,
    );
    expect(emitted['request_id'], 'u-aged-sec');
    expect(emitted['inject_origin'], 'live');
    expect(emitted['user_resend'], isTrue);
  });

  test(
      'A2(b) (removed by Item 1): r0 answer arriving after 20 s watchdog expires '
      'still settles both row and outbox item while u0 is owed', () {
    fakeAsync((FakeAsync async) {
      final FakeSocketTransport transport = FakeSocketTransport()
        ..connectSucceeds = true;
      final PttSession session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(session);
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
      unawaited(controller.outbox.load());
      transport.pushStatus(SocketStatus.connected);
      session.noteRoomJoined(atHomeNode: true);
      async.flushMicrotasks();

      unawaited(controller.outbox.enqueueText(
        requestId: 'u-old-2',
        entryId: 'loc-multi-2',
        wireEntryId: 'loc-multi-2',
        source: 'stt',
        text: 'old sentence 2',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 5)),
        sendFirstFrame: () => false,
      ));
      async.flushMicrotasks();
      final TimelineEntry row2 = timeline.buildFromUtterance(
        clientId: 'u-old-2',
        mode: FlowMode.realtime,
        delivery: Delivery.inject,
        text: 'edited 2',
      );
      expect(row2.id, isNot('loc-multi-2'));
      // Seed u-old-2 on row2.id too so outboxCurrentOwed would see multiple owed.
      unawaited(controller.outbox.enqueueText(
        requestId: 'u-old-2b',
        entryId: row2.id,
        wireEntryId: row2.id,
        source: 'stt',
        text: 'old 2b',
        mode: 'realtime',
        createdAt: clock.now().toUtc().subtract(const Duration(minutes: 5)),
        sendFirstFrame: () => false,
      ));
      async.flushMicrotasks();
      controller.reInject(row2);
      async.flushMicrotasks();
      final String r0 = transport
          .emittedWhere(FlowMicEvents.injectRequest)
          .map((EventEnvelope e) => (e.data! as Map)['request_id']! as String)
          .last;

      // Expire r0's 20 s row watchdog (before 45 s outbox watchdog).
      async.elapse(const Duration(seconds: 21));
      expect(timeline.findById(row2.id)!.status, EntryStatus.failed);

      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': true,
        'mode': 'sendinput',
        'request_id': r0,
        'entry_id': row2.id,
      });
      async.flushMicrotasks();
      expect(timeline.findById(row2.id)!.status, EntryStatus.injected);
      OutboxItem? settled;
      unawaited(store.findByRequestId(r0).then((OutboxItem? v) => settled = v));
      async.flushMicrotasks();
      expect(settled?.state, OutboxDeliveryState.delivered);

      unawaited(controller.dispose());
      dest.dispose();
      timeline.dispose();
      unawaited(session.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });
}
