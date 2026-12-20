import 'dart:async';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart'
    show
        kConfigSnapshotMode,
        kConfigSnapshotPrefsDigest,
        kConfigSnapshotSourceLang;
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart' show makePcm;
import 'support/rc3_rig.dart';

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

List<Map<String, Object?>> _discardStopsOf(Rc3Rig r) => r.relay
    .emittedWhere(FlowMicEvents.audioStop)
    .map((e) => e.data)
    .whereType<Map<String, Object?>>()
    .where((Map<String, Object?> m) => m['discard'] == true)
    .toList();

void main() {
  test(
      'wrong engine (hold): abortBackfill sends audio:stop {discard: true} and '
      'fences late frames until ack', () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 120),
      ),
    );
    addTearDown(r.dispose);

    final Completer<void> allowAck = Completer<void>();
    final List<SttStall> stalls = <SttStall>[];
    final StreamSubscription<SttStall> stallSub =
        r.session.sttStalled.listen(stalls.add);
    addTearDown(stallSub.cancel);

    r.relay.onDiscard = (Map<String, Object?> start) async {
      // Simulate late frames emitted by the server session before discard stop arrived.
      r.relay.pushIncoming(FlowMicEvents.sttInterim, const <String, Object?>{
        'text': 'stale wrong-engine interim',
        'segment_idx': 0,
      });
      r.relay.pushIncoming(FlowMicEvents.sttError, const <String, Object?>{
        'code': 'STT_NETWORK_DROP',
        'message': 'late drop',
        'retryable': false,
      });
      await allowAck.future;
    };

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = 'soniox';
    await _seedRecording(r, 'run-abort-hold');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.relay.events,
      contains('discard-stop'),
      reason: 'abortBackfill after wrong engine must send audio:stop {discard: true}',
    );
    expect(r.session.fsm.session, SessionState.idle);

    // Before a new recording opens (while idle), untagged stale frames stay
    // fenced until discard stop ack arrives; on pttDown(), speech of the next
    // live recording must never be dropped even if discard ack is delayed.
    expect(r.session.articles.attempts.discardingYieldedFrames, isTrue);
    expect(stalls, isEmpty);
    expect(r.session.segments.unsettledJoined, isEmpty);

    expect(await r.session.pttDown(), isTrue);
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
    allowAck.complete();
    await pumpEventQueue();
    expect(_discardStopsOf(r), hasLength(1));
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
    expect(stalls, isEmpty);

    // Live frames work immediately on the next press even before/after ack.
    r.relay.pushIncoming(FlowMicEvents.sttInterim, const <String, Object?>{
      'text': 'live ok',
      'segment_idx': 0,
    });
    expect(r.session.segments.unsettledJoined, 'live ok');
    await r.session.pttCancel();
  });

  test(
      'noAnswer: abortBackfill sends audio:stop {discard: true} and fences late '
      'frames until ack', () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 80),
      ),
    );
    addTearDown(r.dispose);

    final Completer<void> allowAck = Completer<void>();
    r.relay.onDiscard = (Map<String, Object?> start) async {
      // Delayed stt:engine-status from the timed-out session arriving pre-ack.
      r.relay.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
        'provider': 'soniox',
        'status': 'ready',
      });
      r.relay.pushIncoming(FlowMicEvents.sttError, const <String, Object?>{
        'code': 'STT_ENGINE_TIMEOUT',
        'message': 'late timeout',
        'retryable': false,
      });
      await allowAck.future;
    };

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seedRecording(r, 'run-abort-noans');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.relay.events,
      contains('discard-stop'),
      reason: 'abortBackfill after noAnswer must send audio:stop {discard: true}',
    );

    // Pre-ack stale stt:engine-status and error pushed while idle were fenced.
    expect(r.session.articles.attempts.discardingYieldedFrames, isTrue);
    expect(
      r.session.routeEngine.providerNow(
        channel: routeChannelWire(ServerChannel.cloudRelay),
        pc: r.session.pcMachineUid,
      ),
      isNull,
    );

    // Next press opens cleanly and never inherits the unacked fence.
    expect(await r.session.pttDown(), isTrue);
    expect(r.session.fsm.session, SessionState.recording);
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
    allowAck.complete();
    await pumpEventQueue();
    expect(_discardStopsOf(r), hasLength(1));
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
    expect(r.session.fsm.session, SessionState.recording);

    await r.session.pttCancel();
  });

  test(
      'post-endBackfill abortBackfill does not send a second/discard audio:stop',
      () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 200),
        uploadProgress: Duration(milliseconds: 200),
        engineProgress: Duration(milliseconds: 120),
        noProgress: Duration(milliseconds: 120),
        totalBudgetBase: Duration(milliseconds: 150),
        totalBudgetPerAudioMinute: Duration.zero,
      ),
    );
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = 'sherpa-local';
    // Relay never sends terminal final so _awaitTerminal times out and calls
    // abortBackfill AFTER endBackfill has already sent audio:stop {}.
    r.relay.onStop = (_) {};
    await _seedRecording(r, 'run-after-end');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    final List<Object?> stops = r.relay
        .emittedWhere(FlowMicEvents.audioStop)
        .map((e) => e.data)
        .toList();
    expect(stops, hasLength(1),
        reason: 'only endBackfill audio:stop {} may be sent');
    expect(_discardStopsOf(r), isEmpty);
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
  });

  test(
      'abortBackfill while link is down or when audio:start never left does not '
      'send discard stop or arm fence', () async {
    final Rc3Rig r = await Rc3Rig.open();
    addTearDown(r.dispose);

    // Case 1: abortBackfill when no audio:start was sent.
    r.session.abortBackfill();
    await pumpEventQueue();
    expect(_discardStopsOf(r), isEmpty);
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);

    // Case 2: beginBackfill threw on emit(audio:start) -> nothing sent to server.
    r.relay.failEmits = true;
    expect(
      () => r.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
      throwsStateError,
    );
    r.relay.failEmits = false;
    r.session.abortBackfill();
    await pumpEventQueue();
    expect(_discardStopsOf(r), isEmpty);
    expect(r.session.fsm.session, SessionState.idle);

    // Case 3: audio:start left, then link died before abortBackfill.
    expect(
      r.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
      BackfillStart.started,
    );
    r.relay.pushStatus(SocketStatus.disconnected);
    r.session.abortBackfill();
    await pumpEventQueue();
    expect(_discardStopsOf(r), isEmpty);
    expect(r.session.articles.attempts.discardingYieldedFrames, isFalse);
  });
}
