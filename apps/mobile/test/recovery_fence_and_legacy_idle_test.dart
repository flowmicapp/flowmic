import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart'
    show
        kConfigSnapshotMode,
        kConfigSnapshotPrefsDigest,
        kConfigSnapshotSourceLang;
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/rc3_rig.dart';
import 'support/temp_teardown.dart';

class _ThrowLegacyStore extends RetainedAudioStore {
  _ThrowLegacyStore({required super.dir, required super.clock});

  void Function()? onPendingSegmentsCalled;
  void Function()? onUnverifiedSegmentsCalled;
  bool throwOnPendingSessions = false;

  @override
  Future<List<int>> pendingSegments({
    String? session,
    bool includeUnverified = false,
  }) async {
    onPendingSegmentsCalled?.call();
    return super.pendingSegments(
      session: session,
      includeUnverified: includeUnverified,
    );
  }

  @override
  Future<Set<int>> unverifiedSegments(String session) async {
    onUnverifiedSegmentsCalled?.call();
    return super.unverifiedSegments(session);
  }

  @override
  Future<List<String>> pendingSessions({bool includeUnverified = false}) async {
    if (throwOnPendingSessions) {
      throw StateError('pendingSessions threw inside _publish');
    }
    return super.pendingSessions(includeUnverified: includeUnverified);
  }
}

Future<void> _seedLegacy(RetainedAudioStore store, String key) async {
  store.beginSession(key);
  await store.append(segmentIdx: 0, bytes: Uint8List(6400));
  store.endSession();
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

class _HangAckTransport extends FakeSocketTransport {
  _HangAckTransport(this._hang);
  final Future<void> _hang;

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    await _hang;
    return <String, Object?>{'ok': true} as R;
  }
}

void main() {
  test(
      'A7 / B6 (_retranscribeLegacy): throwing during _publish(running: false) '
      'in finally never leaves BackfillRunner.progress.value.running stuck true',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-r4-a7-leg-');
    final _ThrowLegacyStore store = _ThrowLegacyStore(dir: tmp, clock: () => 0);
    await store.open();
    await _seedLegacy(store, 'legacy-1');

    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: false,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.lan;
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
      settleTimeout: const Duration(milliseconds: 50),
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

    final List<bool> history = <bool>[];
    runner.progress.addListener(() => history.add(runner.progress.value.running));

    await store.writeLegacyRetry(
      'legacy-1',
      const LegacyRetryRecord(starts: 1, failedStarts: 1),
    );
    // Throw during finally's _publish(running: false) after _publish(running: true) ran.
    int segCalls = 0;
    store.onPendingSegmentsCalled = () {
      segCalls++;
      if (segCalls >= 2) store.throwOnPendingSessions = true;
    };

    await runner.retranscribe(
      recordingId: 'legacy-1',
      sourceLang: 'zh',
      legacy: true,
    );

    expect(history, contains(true));
    expect(runner.progress.value.running, isFalse,
        reason:
            '_retranscribeLegacy must use _publishIdle so running never sticks true');
  });

  test(
      'A7 / B6 (_retranscribeLegacyKept): throwing during _publish(running: false) '
      'in finally never leaves BackfillRunner.progress.value.running stuck true',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-r4-a7-kept-');
    final _ThrowLegacyStore store = _ThrowLegacyStore(dir: tmp, clock: () => 0);
    await store.open();
    await _seedLegacy(store, 'kept-1');
    await store.markUnverified(0, session: 'kept-1');

    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: false,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.lan;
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
      settleTimeout: const Duration(milliseconds: 50),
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

    final List<bool> history = <bool>[];
    runner.progress.addListener(() => history.add(runner.progress.value.running));

    // Only arm failure after the kept path enters finally's unverified check.
    int calls = 0;
    store.onUnverifiedSegmentsCalled = () {
      calls++;
      if (calls >= 3) store.throwOnPendingSessions = true;
    };

    await runner.retranscribe(
      recordingId: 'kept-1',
      sourceLang: 'zh',
      legacy: true,
    );

    expect(history, contains(true));
    expect(runner.progress.value.running, isFalse,
        reason:
            '_retranscribeLegacyKept must use _publishIdle so running never sticks true');
  });

  test(
      'A8(a): abortBackfill discard fence on candidate 1 never drops '
      'candidate 2 frames in the same sweep when discard ack never arrives',
      () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 80),
      ),
    );
    addTearDown(r.dispose);

    // Older / stalled relay never acks audio:stop {discard: true}.
    final Completer<void> neverAck = Completer<void>();
    r.relay.onDiscard = (_) => neverAck.future;

    r.relay.onStop = (Rc3Stop stop) {
      if (stop.recovery) {
        Future<void>.microtask(() {
          r.relay.pushIncoming(
            FlowMicEvents.sttFinal,
            r.relay.terminal(
              stop,
              text: 'candidate two recovered',
              durationMs: 2000,
            ),
          );
        });
      }
    };

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    await _seedRecording(r, 'rec-a');
    await _seedRecording(r, 'rec-b');

    // Candidate 1 fails engineStatus (noAnswer) -> abortBackfill().
    // Candidate 2 opens cleanly with recoveryEngine = 'sherpa-local'.
    r.relay.recoveryEngine = null;
    unawaited(() async {
      await r.until(() => r.relay.recoveryStarts.length == 1);
      r.relay.recoveryEngine = 'sherpa-local';
    }());

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.relay.recoveryStarts,
      hasLength(2),
      reason: 'candidate 2 must run cleanly in the same sweep',
    );
    expect(
      r.timeline.entries.map((e) => e.displayText).toList(),
      contains('candidate two recovered'),
      reason: 'candidate 1 fence must never eat candidate 2 engineStatus or final',
    );
  });

  test(
      'A8(b): discard fence ends on disconnect, switch, timeout, and never '
      'eats frames of a later live recording', () {
    fakeAsync((FakeAsync async) {
      final Completer<void> blocker = Completer<void>();
      final _HangAckTransport hang = _HangAckTransport(blocker.future);
      final PttSession s = newTestSession(
        transport: hang,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      hang.pushStatus(SocketStatus.connected);

      // 1) Disconnect clears the fence immediately.
      expect(s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
          BackfillStart.started);
      s.abortBackfill();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      hang.pushStatus(SocketStatus.disconnected);
      async.flushMicrotasks();
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'socket disconnect must clear discard fence immediately',
      );

      // Reconnect: live speech works with no frames eaten.
      hang.pushStatus(SocketStatus.connected);
      async.flushMicrotasks();
      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);
      hang.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'after disconnect ok',
        'segment_idx': 0,
      });
      expect(s.segments.unsettledJoined, 'after disconnect ok');
      unawaited(s.pttCancel());
      async.flushMicrotasks();

      // 2) Identity/computer switch clears the fence immediately.
      expect(s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
          BackfillStart.started);
      s.abortBackfill();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      s.applyPairedIdentity(const MobileSession(
        token: 'tok-B-abcdefghijklmnopqrstuvwxyz01234',
        endpoint: 'wss://b.example.com',
        channel: 'saas',
        pcInstanceId: 'inst-B',
        pairingId: 'pair-B',
        pcId: 'pc-B',
        pcMachineUid: 'mach-B',
        pcName: 'B',
      ));
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'switching computer/pairing must clear discard fence',
      );

      // 3) Timeout clears the fence automatically.
      expect(s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
          BackfillStart.started);
      s.abortBackfill();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      async.elapse(const Duration(seconds: 11));
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'timeout must end the discard fence',
      );

      // 4) Un-acked fence cleared before a SECOND/later recording starts.
      expect(s.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
          BackfillStart.started);
      s.abortBackfill();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      unawaited(s.pttDown());
      async.flushMicrotasks();
      unawaited(s.pttUp());
      async.flushMicrotasks();
      s.fsm.releaseProcessing();
      unawaited(s.pttDown());
      async.flushMicrotasks();
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'later live recording must never inherit an un-acked fence',
      );
      hang.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'later press ok',
        'segment_idx': 0,
      });
      expect(s.segments.unsettledJoined, 'later press ok');

      unawaited(s.dispose());
      unawaited(hang.close());
      async.flushMicrotasks();
    });
  });
}
