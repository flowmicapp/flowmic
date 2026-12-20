import 'dart:async';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/rc3_rig.dart';

Future<void> _seedEngineRecording(Rc3Rig r, String id) async {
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
      'recovery_leg_wire hold: abortBackfill returns FSM to idle immediately without '
      'arming the 15 s processing watchdog, so a press starts at once', () async {
    final Rc3Rig r = await Rc3Rig.open(
      processingTimeout: const Duration(milliseconds: 250),
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 100),
      ),
    );
    addTearDown(r.dispose);

    final List<SttStall> stalls = <SttStall>[];
    final StreamSubscription<SttStall> sub = r.session.sttStalled.listen(stalls.add);
    addTearDown(sub.cancel);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = 'soniox';
    await _seedEngineRecording(r, 'run-hold-1');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.session.fsm.session,
      SessionState.idle,
      reason: 'hold must leave session idle instead of stuck in processing',
    );
    await Future<void>.delayed(const Duration(milliseconds: 350));
    expect(stalls, isEmpty);
    expect(
      await r.session.pttDown(),
      isTrue,
      reason: 'person must be able to record immediately after engine hold',
    );
    r.recorder.feed(makePcm(3200));
    await r.session.pttCancel();
  });

  test(
      'recovery_leg_wire noAnswer: abortBackfill returns FSM to idle immediately '
      'without arming the processing watchdog, so a press starts at once', () async {
    final Rc3Rig r = await Rc3Rig.open(
      processingTimeout: const Duration(milliseconds: 250),
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 80),
      ),
    );
    addTearDown(r.dispose);

    final List<SttStall> stalls = <SttStall>[];
    final StreamSubscription<SttStall> sub = r.session.sttStalled.listen(stalls.add);
    addTearDown(sub.cancel);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seedEngineRecording(r, 'run-noans-1');

    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.session.fsm.session,
      SessionState.idle,
      reason: 'noAnswer must leave session idle instead of stuck in processing',
    );
    await Future<void>.delayed(const Duration(milliseconds: 350));
    expect(
      stalls,
      isEmpty,
      reason: 'no processing watchdog stall may fire after engine noAnswer',
    );
    expect(
      await r.session.pttDown(),
      isTrue,
      reason: 'person must be able to record immediately after noAnswer',
    );
    r.recorder.feed(makePcm(3200));
    await r.session.pttUp();
  });

  test(
      'abortBackfill while recording mirrors _yieldRecovery: no 15 s watchdog '
      'and immediate transition back to idle', () {
    fakeAsync((FakeAsync async) {
      final FakeSocketTransport transport = FakeSocketTransport();
      final PttSession session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(
          processingTimeout: const Duration(seconds: 15),
          justDoneDuration: Duration.zero,
        ),
      );
      giveSessionAPairedIdentity(session);
      transport.pushStatus(SocketStatus.connected);

      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> sub = session.sttStalled.listen(stalls.add);

      expect(
        session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh'),
        BackfillStart.started,
      );
      session.abortBackfill();

      expect(session.fsm.session, SessionState.idle);
      async.elapse(const Duration(seconds: 16));
      expect(stalls, isEmpty);

      bool canRecord = false;
      session.pttDown().then((bool v) => canRecord = v);
      async.flushMicrotasks();
      expect(canRecord, isTrue);

      unawaited(sub.cancel());
      session.dispose();
    });
  });
}
