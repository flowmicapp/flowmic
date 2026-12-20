import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/discard_fence.dart';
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

/// Test transport that honours [timeout] on `emitWithAck` (or an explicit
/// shorter/longer ack timeout, sync throw, async error, or manual ack).
class _TimeoutHonouringAckTransport extends FakeSocketTransport {
  Duration? overrideTimeout;
  bool throwSyncOnce = false;
  Object? asyncErrorOnce;
  Completer<Object?>? manualNextAck;
  final List<Duration> observedTimeouts = <Duration>[];

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) {
    if (event == FlowMicEvents.audioStop &&
        payload is Map &&
        payload['discard'] == true) {
      observedTimeouts.add(timeout);
      if (throwSyncOnce) {
        throwSyncOnce = false;
        throw StateError('sync emitWithAck failure');
      }
      final Object? err = asyncErrorOnce;
      if (err != null) {
        asyncErrorOnce = null;
        return Future<R>.error(err);
      }
      final Completer<Object?> c = manualNextAck ?? Completer<Object?>();
      manualNextAck = null;
      final Duration effective = overrideTimeout ?? timeout;
      final Timer timer = Timer(effective, () {
        if (!c.isCompleted) {
          c.completeError(TimeoutException('ack timeout for $event', effective));
        }
      });
      return c.future.whenComplete(timer.cancel).then((Object? v) => v as R);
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

void main() {
  test(
      'R7 #1a: failed emitWithAck (async error and sync throw) replays held '
      'live frames in order and never drops them as acknowledged', () {
    for (final bool syncFail in <bool>[false, true]) {
      fakeAsync((FakeAsync async) {
        DiagLog.instance.clear();
        final _TimeoutHonouringAckTransport transport =
            _TimeoutHonouringAckTransport();
        if (syncFail) {
          transport.throwSyncOnce = true;
        } else {
          transport.asyncErrorOnce = StateError('transport disconnected during ack');
        }
        final PttSession s = newTestSession(
          transport: transport,
          audio: AudioCapture(recorder: FakeAudioRecorder()),
          stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
        );
        giveSessionAPairedIdentity(s);
        s.serverChannel.value = ServerChannel.cloudRelay;
        transport.pushStatus(SocketStatus.connected);

        final List<SttStall> immediateErrors = <SttStall>[];
        final StreamSubscription<SttStall> errSub =
            s.fsm.sttErrorImmediate.listen(immediateErrors.add);
        final List<SttStall> stalls = <SttStall>[];
        final StreamSubscription<SttStall> stallSub =
            s.sttStalled.listen(stalls.add);

        _openYieldableRecovery(s, '1a-$syncFail');
        bool downOk = false;
        unawaited(s.pttDown().then((bool v) => downOk = v));
        async.flushMicrotasks();
        expect(downOk, isTrue);

        transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
          'provider': 'soniox',
          'status': 'ready',
        });
        transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
          'code': 'STT_CONFIG_MISSING',
          'message': 'missing',
          'retryable': false,
        });
        unawaited(s.pttUp());
        async.flushMicrotasks();

        expect(s.articles.attempts.discardingYieldedFrames, isFalse);
        expect(
          immediateErrors.map((SttStall e) => e.code),
          contains('STT_CONFIG_MISSING'),
        );
        expect(
          stalls.map((SttStall e) => e.code),
          contains('STT_CONFIG_MISSING'),
        );
        expect(
          DiagLog.instance
              .snapshot()
              .any((String l) => l.contains('held_until_ack=true')),
          isFalse,
        );
        unawaited(errSub.cancel());
        unawaited(stallSub.cancel());
        unawaited(s.dispose());
        unawaited(transport.close());
        async.flushMicrotasks();
      });
    }
  });

  test(
      'R7 #1a-held: frames already held when emitWithAck rejects asynchronously '
      'replay cleanly instead of being dropped in finally', () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final Completer<Object?> ack = Completer<Object?>();
      final _TimeoutHonouringAckTransport transport =
          _TimeoutHonouringAckTransport()..manualNextAck = ack;
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      final List<String> order = <String>[];
      final StreamSubscription<Object?> engSub = s.routeEngine.frames.listen(
        (dynamic f) => order.add('engine:${f.provider}'),
      );
      final StreamSubscription<SttStall> errSub =
          s.fsm.sttErrorImmediate.listen((SttStall e) => order.add('err:${e.code}'));

      _openYieldableRecovery(s, '1a-held');
      unawaited(s.pttDown());
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'ready',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_CONFIG_MISSING',
        'message': 'missing',
        'retryable': false,
      });
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      expect(order, isEmpty);

      ack.completeError(StateError('socket teardown during emitWithAck'));
      async.flushMicrotasks();

      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      expect(order, <String>['engine:soniox', 'err:STT_CONFIG_MISSING']);
      expect(
        DiagLog.instance
            .snapshot()
            .any((String l) => l.contains('held_until_ack=true')),
        isFalse,
        reason: 'failed emitWithAck must replay held frames, never drop them',
      );

      unawaited(s.pttUp());
      async.flushMicrotasks();
      expect(s.fsm.session, isNot(SessionState.processing));

      unawaited(engSub.cancel());
      unawaited(errSub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R7 #1b: emitWithAck honouring a shorter timeout BEFORE DiscardFence timer '
      'replays held live frames instead of dropping them', () {
    fakeAsync((FakeAsync async) {
      DiagLog.instance.clear();
      final _TimeoutHonouringAckTransport transport =
          _TimeoutHonouringAckTransport()
            ..overrideTimeout = const Duration(seconds: 4);
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      final List<String> order = <String>[];
      final StreamSubscription<Object?> engSub = s.routeEngine.frames.listen(
        (dynamic f) => order.add('engine:${f.provider}'),
      );
      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> stallSub = s.sttStalled.listen((SttStall e) {
        stalls.add(e);
        order.add('stall:${e.code}');
      });

      _openYieldableRecovery(s, '1b');
      unawaited(s.pttDown());
      async.flushMicrotasks();
      rec.feed(Uint8List(100));

      expect(transport.observedTimeouts, hasLength(1));

      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'deepgram',
        'status': 'ready',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'QUOTA_EXCEEDED',
        'message': 'quota',
        'retryable': false,
      });

      async.elapse(const Duration(seconds: 3));
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      expect(order, isEmpty);

      // At 4 s transport emitWithAck times out BEFORE the 10 s fence timer.
      async.elapse(const Duration(seconds: 1));
      async.flushMicrotasks();

      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      expect(
        s.routeEngine.providerNow(
          channel: routeChannelWire(ServerChannel.cloudRelay),
          pc: s.pcMachineUid,
        ),
        'deepgram',
      );
      expect(
        DiagLog.instance
            .snapshot()
            .any((String l) => l.contains('held_until_ack=true')),
        isFalse,
      );

      unawaited(s.pttUp());
      async.flushMicrotasks();
      expect(stalls.map((SttStall e) => e.code), contains('QUOTA_EXCEEDED'));
      expect(s.fsm.session, SessionState.idle);

      unawaited(engSub.cancel());
      unawaited(stallSub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R7 #1c: emitWithAck timing out AFTER DiscardFence timer (and on equal '
      '10 s deadline) replays held frames once and never disturbs a newer fence', () {
    fakeAsync((FakeAsync async) {
      // Transport honours 15 s timeout (longer than 10 s fence timer).
      final _TimeoutHonouringAckTransport transport =
          _TimeoutHonouringAckTransport()
            ..overrideTimeout = const Duration(seconds: 15);
      final FakeAudioRecorder rec = FakeAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: rec),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> errs = <SttStall>[];
      final StreamSubscription<SttStall> sub =
          s.fsm.sttErrorImmediate.listen(errs.add);

      _openYieldableRecovery(s, '1c-first');
      unawaited(s.pttDown());
      async.flushMicrotasks();
      rec.feed(Uint8List(100));

      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_CONFIG_MISSING',
        'message': 'missing-1',
        'retryable': false,
      });

      // Fence timer fires at 10 s and replays the held error.
      async.elapse(const Duration(seconds: 10));
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      expect(errs.map((SttStall e) => e.code), <String?>['STT_CONFIG_MISSING']);

      // Settle first press and open a second recovery + second live yield at t=11s
      // whose emitWithAck stays pending past t=15s.
      unawaited(s.pttCancel());
      async.flushMicrotasks();
      transport.overrideTimeout = const Duration(seconds: 20);
      _openYieldableRecovery(s, '1c-second');
      unawaited(s.pttDown());
      async.flushMicrotasks();
      rec.feed(Uint8List(100));
      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'soniox',
        'status': 'ready',
      });
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      // At t=15s, first emitWithAck times out: must NOT release/drop the second fence!
      async.elapse(const Duration(seconds: 5));
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue,
          reason: 'late timeout of first stop must not clear second live fence');

      // Also test equal-deadline honouring (transport uses the passed timeout arg).
      unawaited(s.pttCancel());
      async.flushMicrotasks();
      transport.overrideTimeout = null;
      errs.clear();
      _openYieldableRecovery(s, '1c-equal');
      unawaited(s.pttDown());
      async.flushMicrotasks();
      rec.feed(Uint8List(100));
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_UNAVAILABLE',
        'message': 'eq',
        'retryable': false,
      });
      async.elapse(const Duration(seconds: 10));
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      expect(errs.map((SttStall e) => e.code), <String?>['STT_UNAVAILABLE']);

      unawaited(sub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R7 #1d: audio:auto-stopped while DiscardFence is holdingLive before chunk 1 '
      'replays held error before fsm.onPttUp and lets untagged live stt:final land', () {
    // 1. Terminal stt:error held + audio:auto-stopped -> immediate stall, no 15 s hang.
    fakeAsync((FakeAsync async) {
      final _TimeoutHonouringAckTransport transport =
          _TimeoutHonouringAckTransport();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      s.serverChannel.value = ServerChannel.cloudRelay;
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> stallSub =
          s.sttStalled.listen(stalls.add);

      _openYieldableRecovery(s, '1d-err');
      unawaited(s.pttDown());
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.sttEngineStatus, <String, Object?>{
        'provider': 'deepgram',
        'status': 'ready',
      });
      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'QUOTA_EXCEEDED',
        'message': 'quota reached',
        'retryable': false,
      });
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      // Before chunk 1 is sent, server auto-stops the session.
      transport.pushIncoming(FlowMicEvents.audioAutoStopped, <String, Object?>{
        'reason': 'quota',
      });
      async.flushMicrotasks();

      expect(s.articles.attempts.discardingYieldedFrames, isFalse);
      expect(
        s.fsm.session,
        SessionState.idle,
        reason: 'held terminal error must replay before onPttUp so session does not hang in processing',
      );
      expect(stalls.map((SttStall e) => e.code), <String?>['QUOTA_EXCEEDED']);
      expect(
        s.routeEngine.providerNow(
          channel: routeChannelWire(ServerChannel.cloudRelay),
          pc: s.pcMachineUid,
        ),
        'deepgram',
      );

      unawaited(stallSub.cancel());
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });

    // 2. Untagged stt:final following audio:auto-stopped is preserved, not dropped.
    fakeAsync((FakeAsync async) {
      final _TimeoutHonouringAckTransport transport =
          _TimeoutHonouringAckTransport();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);

      _openYieldableRecovery(s, '1d-final');
      unawaited(s.pttDown());
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.audioAutoStopped, <String, Object?>{
        'reason': 'hard_limit',
      });
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isFalse);

      transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'hard limit transcript',
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 1000,
      });
      async.flushMicrotasks();
      expect(s.segments.unsettledJoined, 'hard limit transcript');

      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
    });
  });

  test(
      'R7 #1e: only acknowledge() drops held frames during a session; release, '
      'arm, and new press replay in order while dispose() drops silently', () {
    fakeAsync((FakeAsync async) {
      final DiscardFence fence = DiscardFence();
      final List<String> replayed = <String>[];
      final List<String> dropped = <String>[];
      fence
        ..onReplay = ((Object f) => replayed.add(f as String))
        ..onDropHeld = ((List<Object> fs) => dropped.addAll(fs.cast<String>()));

      // 1. Ack drops held frames and does not replay them.
      final int t1 = fence.arm(
        forLive: true,
        timeout: const Duration(seconds: 10),
      );
      fence.onLiveStartSent();
      expect(fence.holdControlFrame('f1'), isTrue);
      expect(fence.holdControlFrame('f2'), isTrue);
      fence.acknowledge(t1);
      expect(dropped, <String>['f1', 'f2']);
      expect(replayed, isEmpty);

      // 2. Re-arming while holding replays held frames before new fence begins.
      dropped.clear();
      fence.arm(forLive: true, timeout: const Duration(seconds: 10));
      fence.onLiveStartSent();
      fence.holdControlFrame('old-1');
      fence.holdControlFrame('old-2');
      fence.arm(forLive: false, timeout: const Duration(seconds: 10));
      expect(replayed, <String>['old-1', 'old-2']);
      expect(dropped, isEmpty);

      // 3. New live press while holding replays before opening.
      replayed.clear();
      fence.arm(forLive: true, timeout: const Duration(seconds: 10));
      fence.onLiveStartSent();
      fence.holdControlFrame('prev-err');
      fence.onOpenedLive();
      expect(replayed, <String>['prev-err']);
      expect(dropped, isEmpty);

      // 4. Sole exception (R8 #2): dispose() drops held frames silently
      // without calling onReplay or onDropHeld.
      replayed.clear();
      fence.arm(forLive: true, timeout: const Duration(seconds: 10));
      fence.onLiveStartSent();
      fence.holdControlFrame('disp-1');
      fence.holdControlFrame('disp-2');
      fence.dispose();
      expect(replayed, isEmpty);
      expect(dropped, isEmpty);
    });
  });

  test(
      'R7 #1f: async emitWithAck honouring timeout preserves held live error on real async clock',
      () async {
    final _TimeoutHonouringAckTransport transport =
        _TimeoutHonouringAckTransport()..overrideTimeout = const Duration(milliseconds: 50);
    final PttSession s = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    addTearDown(() async {
      await s.dispose();
      await transport.close();
    });
    giveSessionAPairedIdentity(s);
    transport.pushStatus(SocketStatus.connected);

    final List<SttStall> stalls = <SttStall>[];
    final StreamSubscription<SttStall> sub = s.sttStalled.listen(stalls.add);
    addTearDown(sub.cancel);

    _openYieldableRecovery(s, '1f-real-timeout');
    expect(await s.pttDown(), isTrue);
    transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
      'code': 'STT_CONFIG_MISSING',
      'message': 'config missing',
      'retryable': false,
    });
    await Future<void>.delayed(const Duration(milliseconds: 80));
    await s.pttUp();
    expect(stalls.map((SttStall e) => e.code), <String?>['STT_CONFIG_MISSING']);
  });
}
