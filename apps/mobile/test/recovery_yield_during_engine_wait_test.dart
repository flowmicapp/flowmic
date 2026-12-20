import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_backoff.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart' show makePcm;
import 'support/rc3_rig.dart';

const String _id = 'run-1765910000000000-r1765910000000';

Future<void> _seed(Rc3Rig r) async {
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: r.store.dirPath,
    recordingId: _id,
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
      'pressing PTT during _engineCheck wait yields cleanly: noAnswer does not '
      'cost an automatic attempt or write a back-off', () async {
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 120),
      ),
    );
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seed(r);

    // Answer live stops with a normal terminal final and held recovery sweep
    // waits; recoveryEngine stays null so _engineCheck reaches noAnswer.
    r.relay.onStop = (Rc3Stop stop) {
      if (!stop.recovery) {
        Future<void>.delayed(const Duration(milliseconds: 15), () {
          r.relay.pushIncoming(
            FlowMicEvents.sttFinal,
            r.relay.terminal(stop, text: 'live speech', durationMs: 1000),
          );
        });
      }
    };

    final Future<void> sweepFuture = r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => r.relay.recoveryStarts.isNotEmpty);

    // Person presses PTT while recovery is waiting in _engineCheck.
    await r.controller.pttDown();
    r.recorder.feed(makePcm(3200));

    await sweepFuture;

    final RecordingManifest m = (await r.manifests())
        .firstWhere((RecordingManifest x) => x.recordingId == _id);
    expect(
      RecoveryJobStatus.fromManifest(m).failedAutoAttempts,
      0,
      reason: 'yielding to a live press during _engineCheck must not spend an attempt',
    );
    expect(
      m.nextEligibleAtMs,
      isNull,
      reason: 'yielding to a live press during _engineCheck must not write a backoff',
    );
    expect(
      m.attempts.where((JournalAttempt a) => a.failureCode == kEngineNoAnswerCode),
      isEmpty,
    );
    expect(r.pcmOf(_id), isTrue);

    // Finish the live utterance now that the engine is back on sherpa-local;
    // the held sweep runs after live settles and recovers cleanly.
    r.relay.recoveryEngine = 'sherpa-local';
    r.relay.onStop = (Rc3Stop stop) {
      Future<void>.delayed(const Duration(milliseconds: 15), () {
        r.relay.pushIncoming(
          FlowMicEvents.sttFinal,
          r.relay.terminal(
            stop,
            text: stop.recovery ? 'recovered' : 'live speech',
            durationMs: stop.recovery ? stop.toMs - stop.fromMs : 1000,
          ),
        );
      });
    };
    await r.controller.pttUp();
    await r.until(() => !r.controller.backfill.isBusy);
    await r.untilAsync(() async => !r.pcmOf(_id), max: const Duration(seconds: 5));
    expect(r.pcmOf(_id), isFalse);
  });
}
