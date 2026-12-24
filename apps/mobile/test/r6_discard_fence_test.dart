import 'dart:async';
import 'dart:io';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

class _ControllableAckTransport extends FakeSocketTransport {
  Completer<Object?>? nextDiscardAck;
  final List<Completer<Object?>> discardAcks = <Completer<Object?>>[];

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) {
    if (event == FlowMicEvents.audioStop &&
        payload is Map &&
        payload['discard'] == true) {
      final Completer<Object?> c = nextDiscardAck ?? Completer<Object?>();
      nextDiscardAck = null;
      discardAcks.add(c);
      return c.future.then((Object? v) => v as R);
    }
    return super.emitWithAck<R>(event, payload, timeout: timeout);
  }
}

void _openYieldableRecovery(PttSession s, String id) {
  final RecoveryIdentity recovery = RecoveryIdentity(
    recordingId: 'rec-$id',
    jobId: 'job-$id',
    attemptId: 'att-$id',
    operationId: 'op-$id',
    attemptKind: RecoveryAttemptKind.autoRetry,
    range: const RecoverySampleRange(0, 16000),
    audioFormatVersion: 1,
  );
  expect(
    s.beginBackfill(
      mode: FlowMode.realtime,
      sourceLang: 'zh',
      identity: recovery,
    ),
    BackfillStart.started,
  );
  s.articles.attempts.openedRecovery(
    attemptId: recovery.attemptId,
    recordingId: recovery.recordingId,
    rangeStartSample: 0,
    rangeEndSample: 16000,
    rangeMs: 1000,
  );
}

Future<RecordingManifest> _readManifest(Directory dir, String id) async {
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: dir.path,
    recordingId: id,
    commitInterval: const Duration(days: 1),
  );
  final RecordingManifest m = j.manifest;
  await j.close();
  return m;
}

void main() {
  test(
      'R6 #1a: relay that never acks + immediate cold-open refusal (continuous + PTT) '
      'surfaces refusal and leaves recording', () {
    // 1. Continuous recording: held stt:error replays on chunk 1, exiting recording.
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> sub = s.sttStalled.listen(stalls.add);

      _openYieldableRecovery(s, '1a-cont');
      s.beginContinuous(cap: const Duration(minutes: 5), onWarning: () {});

      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);
      expect(s.fsm.session, SessionState.recording);

      // Relay never acks discard stop; server immediately refuses live audio:start.
      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'failed',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_CONFIG_MISSING',
        'message': 'missing stt config',
        'retryable': false,
      });

      // Fence ends when first audio chunk goes out -> held frames replay in order.
      rec.feed(makePcm(6400));
      async.flushMicrotasks();

      expect(stalls.map((SttStall e) => e.code), contains('STT_CONFIG_MISSING'));
      expect(
        s.fsm.session,
        SessionState.idle,
        reason: 'continuous session must exit recording once held terminal error replays',
      );
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);

      unawaited(sub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });

    // 2. Ordinary PTT with zero chunks before release: pttUp replays held refusal
    //    BEFORE fsm.onPttUp so session skips 15s processing and sees STT_CONFIG_MISSING.
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> sub = s.sttStalled.listen(stalls.add);

      _openYieldableRecovery(s, '1a-ptt');

      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);

      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'failed',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_CONFIG_MISSING',
        'message': 'missing stt config',
        'retryable': false,
      });

      unawaited(s.pttUp());
      async.flushMicrotasks();

      expect(stalls.map((SttStall e) => e.code), contains('STT_CONFIG_MISSING'));
      expect(
        s.fsm.session,
        SessionState.idle,
        reason: 'PTT release must not get stuck in processing for 15s',
      );
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);

      unawaited(sub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R6 #1b: relay that never acks + immediate stt:engine-status ready '
      'records route_engine and preserves all live transcript text', () async {
    final Directory tmp = Directory.systemTemp.createTempSync('r6_fence_1b_');
    final _ControllableAckTransport transport = _ControllableAckTransport();
    final FakeAudioRecorder rec = FakeAudioRecorder();
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
    );
    final PttSession s = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: rec, spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    addTearDown(() async {
      await s.dispose();
      await spill.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });
    giveSessionAPairedIdentity(s);
    s.serverChannel.value = ServerChannel.cloudRelay;
    transport.pushStatus(SocketStatus.connected);

    _openYieldableRecovery(s, '1b');

    expect(await s.pttDown(), isTrue);
    final String? recId = spill.liveAttempt?.recordingId;
    expect(recId, isNotNull);

    // Immediate ready arrives before chunk 1 while unacked fence is up.
    transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
      'provider': 'deepgram',
      'status': 'ready',
    });

    // Live audio leaves -> fence ends -> held engine-status ready replays first.
    rec.feed(makePcm(6400));
    await pumpEventQueue();
    await spill.journalFlush();

    expect(
      s.routeEngine.providerNow(
        channel: routeChannelWire(ServerChannel.cloudRelay),
        pc: s.pcMachineUid,
      ),
      'deepgram',
      reason: 'held stt:engine-status ready must record route_engine',
    );

    // Transcript text (interim + terminal final even without attempt_id) is preserved.
    transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
      'text': 'live draft text',
      'segment_idx': 0,
    });
    await s.pttUp();
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': 'live final sentence',
      'confidence': 0.95,
      'language': 'zh',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 600,
    });
    await pumpEventQueue();
    await spill.journalFlush();

    expect(s.segments.unsettledJoined, 'live final sentence');
    final RecordingManifest m = await _readManifest(tmp, recId!);
    expect(
      m.configSnapshot[kConfigSnapshotRouteEngine],
      'deepgram',
      reason: 'manifest must stamp route_engine from held engine-status ready',
    );
  });

  test(
      'R6 #1c: late ack with old-stream error arriving before ack drops held error, '
      'logs it, and keeps live recording active', () {
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> sub = s.sttStalled.listen(stalls.add);
      DiagLog.instance.clear();

      _openYieldableRecovery(s, '1c');
      s.beginContinuous(cap: const Duration(minutes: 5), onWarning: () {});

      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);
      expect(transport.discardAcks, hasLength(1));

      // Old stream's error + failed engine-status arrive BEFORE the late discard ack.
      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'failed',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_ENGINE_TIMEOUT',
        'message': 'old yielded stream timed out',
        'retryable': false,
      });

      // Late ack arrives for the stopped stream -> held frames are dropped and logged.
      transport.discardAcks.single.complete(const <String, Object?>{'ok': true});
      async.flushMicrotasks();

      expect(
        s.fsm.session,
        SessionState.recording,
        reason: 'live continuous recording must not be stopped by old stream error before ack',
      );
      expect(stalls, isEmpty);
      expect(
        DiagLog.instance.snapshot().any(
              (String l) =>
                  l.contains('ptt.yielded.frame_dropped') &&
                  l.contains('held_until_ack=true'),
            ),
        isTrue,
        reason: 'dropping held frames on ack must be logged',
      );

      // Subsequent live recording transcript works normally.
      rec.feed(makePcm(6400));
      transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'live speech continues',
        'segment_idx': 0,
      });
      async.flushMicrotasks();
      expect(s.segments.unsettledJoined, 'live speech continues');

      unawaited(sub.cancel());
      unawaited(s.pttCancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R6 #1d: yieldRecoveryForAccountChange fence is never inherited by a later live press',
      () {
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      _openYieldableRecovery(s, '1d');
      unawaited(s.yieldRecoveryForAccountChange());
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      // Account change finishes without disconnect, and relay never acked stop.
      // Later live press must NOT inherit account-change fence.
      bool started = false;
      unawaited(s.pttDown().then((bool v) => started = v));
      async.flushMicrotasks();
      expect(started, isTrue);
      expect(
        s.articles.attempts.discardingYieldedFrames,
        isFalse,
        reason: 'account-change fence must not be inherited by later live press',
      );

      // Live interim even before chunk 1 works immediately.
      transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'fresh account live words',
        'segment_idx': 0,
      });
      expect(s.segments.unsettledJoined, 'fresh account live words');

      unawaited(s.pttCancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R6 #1e: fence ending via timeout or link-down hands held frames to normal path in order',
      () {
    // 1. Timeout (10 s) on unacking continuous press replays held refusal and stops recording.
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> sub = s.sttStalled.listen(stalls.add);
      final List<String> order = <String>[];
      final StreamSubscription<Object?> engineSub = s.routeEngine.frames.listen(
        (dynamic f) => order.add('engine:${f.provider}:${f.failed}'),
      );
      final StreamSubscription<SttStall> errSub =
          s.fsm.sttErrorImmediate.listen((SttStall e) => order.add('err:${e.code}'));

      _openYieldableRecovery(s, '1e-timeout');
      s.beginContinuous(cap: const Duration(minutes: 5), onWarning: () {});
      unawaited(s.pttDown());
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'deepgram',
        'status': 'loading',
      });
      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'deepgram',
        'status': 'failed',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'QUOTA_EXCEEDED',
        'message': 'quota reached',
        'retryable': false,
      });
      expect(s.fsm.session, SessionState.recording);
      expect(order, isEmpty);

      // Sub-chunk PCM keeps dead-capture watchdog (1.5s) from tripping while no chunk leaves.
      for (int sec = 0; sec < 11; sec++) {
        rec.feed(makePcm(100));
        async.elapse(const Duration(seconds: 1));
      }
      async.flushMicrotasks();

      expect(
        s.routeEngine.providerNow(
          channel: routeChannelWire(ServerChannel.cloudRelay),
          pc: s.pcMachineUid,
        ),
        'deepgram',
      );
      expect(
        order,
        <String>[
          'engine:deepgram:false',
          'engine:null:true',
          'err:QUOTA_EXCEEDED',
        ],
      );
      expect(stalls.map((SttStall e) => e.code), contains('QUOTA_EXCEEDED'));
      expect(s.fsm.session, SessionState.idle);

      unawaited(engineSub.cancel());
      unawaited(errSub.cancel());
      unawaited(sub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });

    // 2. Link down ends fence and hands held stt:error to normal path.
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> immediate = <SttStall>[];
      final StreamSubscription<SttStall> sub =
          s.fsm.sttErrorImmediate.listen(immediate.add);

      _openYieldableRecovery(s, '1e-linkdown');
      unawaited(s.pttDown());
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_AUTH_EXPIRED',
        'message': 'auth expired',
        'retryable': false,
      });
      expect(immediate, isEmpty);

      transport.pushStatus(SocketStatus.disconnected);
      async.flushMicrotasks();
      expect(immediate.map((SttStall e) => e.code), ['STT_AUTH_EXPIRED']);

      unawaited(sub.cancel());
      unawaited(s.pttCancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });

    // 3. Unacking relay + retainedAudio==null preserves untagged live transcript once audio flows.
    fakeAsync((FakeAsync async) {
      final _ControllableAckTransport transport = _ControllableAckTransport();
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      _openYieldableRecovery(s, '1e-text');
      unawaited(s.pttDown());
      async.flushMicrotasks();

      rec.feed(makePcm(6400));
      async.flushMicrotasks();
      transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'text': 'spoken draft',
        'segment_idx': 0,
      });
      unawaited(s.pttUp());
      async.flushMicrotasks();
      transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'spoken final without spill',
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 500,
      });
      async.flushMicrotasks();

      expect(s.segments.unsettledJoined, 'spoken final without spill');
      async.elapse(Duration.zero);
      expect(s.fsm.session, SessionState.idle);

      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R6 #1f: matched live stt:final releases fence and replays held control frames '
      'in order before that final', () async {
    final Directory tmp = Directory.systemTemp.createTempSync('r6_fence_1f_');
    final _ControllableAckTransport transport = _ControllableAckTransport();
    final FakeAudioRecorder rec = FakeAudioRecorder();
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
    );
    final PttSession s = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: rec, spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    addTearDown(() async {
      await s.dispose();
      await spill.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });
    giveSessionAPairedIdentity(s);
    s.serverChannel.value = ServerChannel.cloudRelay;
    transport.pushStatus(SocketStatus.connected);

    final List<String> order = <String>[];
    final StreamSubscription<Object?> engineSub = s.routeEngine.frames.listen(
      (dynamic f) => order.add('engine:${f.provider}'),
    );
    final StreamSubscription<Object?> finalSub = s.stt.finals.listen(
      (_) => order.add('final'),
    );
    addTearDown(() async {
      await finalSub.cancel();
      await engineSub.cancel();
    });

    _openYieldableRecovery(s, '1f');
    expect(await s.pttDown(), isTrue);
    // NR-385 — a microphone that works but has not filled its first 200 ms
    // chunk: 100 bytes, so nothing goes out and the fence stays up. With no byte
    // at all this was a dead microphone, and 1.5 s later the product ends such a
    // recording and clears its text (`AudioCapture.kDeadCaptureAfter`), which on
    // a slow machine came before the last expect below.
    rec.feed(makePcm(100));

    final String liveAttemptId = spill.liveAttempt!.attemptId;
    final String liveRecId = spill.liveAttempt!.recordingId;
    transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
      'provider': 'deepgram',
      'status': 'ready',
    });
    expect(s.articles.attempts.discardingYieldedFrames, isTrue);
    expect(order, isEmpty);

    // Fence is still up (no chunk / no pttUp yet); matched stt:final ends fence
    // and must replay held stt:engine-status BEFORE processing the final.
    transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
      'text': 'matched live final',
      'confidence': 0.9,
      'language': 'zh',
      'segment_idx': 0,
      'is_segment': true,
      'duration_ms': 400,
      'coverage_receipt_version': 1,
      'recording_id': liveRecId,
      'attempt_id': liveAttemptId,
      'range_start_sample': 0,
      'range_end_sample': 6400,
      'ended_normally': true,
      'fed_frames': 1,
      'seq_gaps': 0,
      'drops': 0,
      'engine_leg_rollovers': 0,
    });
    await pumpEventQueue();
    await spill.journalFlush();

    expect(s.articles.attempts.discardingYieldedFrames, isFalse);
    expect(order, <String>['engine:deepgram', 'final']);
    expect(s.segments.unsettledJoined, 'matched live final');
    await s.pttCancel();
    await spill.journalFlush();
  });
}
