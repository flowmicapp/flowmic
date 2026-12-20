import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_backoff.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/ui/pending_recovery_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart' show makePcm;
import 'support/rc3_rig.dart';

Future<void> _seed(Rc3Rig r, String id) async {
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

Future<void> _settle(WidgetTester tester) async {
  for (int i = 0; i < 15; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
  }
}

void main() {
  testWidgets(
      'server failed open order (stt:engine-status failed then stt:error): '
      'waits for code, keeps engineSetup hold on card, and spends no further auto attempts',
      (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    const String id = 'run-failed-open-then-error';
    late final Rc3Rig r;

    await tester.runAsync(() async {
      r = await Rc3Rig.open(
        recoveryTimeouts: const RecoveryTimeouts(
          engineStatus: Duration(seconds: 5),
        ),
      );
      r.session.serverChannel.value = ServerChannel.cloudRelay;
      r.relay.recoveryEngine = null;
      await _seed(r, id);

      final Future<void> sweepFuture = r.controller.backfill.sweep(sourceLang: 'zh');
      await r.until(() => r.relay.recoveryStarts.isNotEmpty);

      // Frame 1: server orchestrator cold-open catch / engine-session failTerminal.
      r.relay.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
        'provider': 'unknown',
        'status': 'failed',
      });

      // Frame 2 arrives shortly after as a separate wire event.
      await Future<void>.delayed(const Duration(milliseconds: 25));
      r.relay.pushIncoming(FlowMicEvents.sttError, const <String, Object?>{
        'code': kSttConfigMissingCode,
        'message': 'STT config missing',
        'retryable': false,
      });

      await sweepFuture;
      await r.until(() => !r.controller.backfill.isBusy);

      // A subsequent automatic sweep must see the engineSetup hold and open
      // nothing more (0 extra attempts spent).
      await r.controller.backfill.sweep(sourceLang: 'zh');
      await r.until(() => !r.controller.backfill.isBusy);
    });
    addTearDown(() => tester.runAsync(r.dispose));

    expect(r.relay.chunks, 0,
        reason: 'must feed nothing while waiting for error code after failed');
    expect(r.relay.recoveryStarts.length, 1,
        reason: 'engineSetup hold must stop subsequent automatic sweeps');
    expect(r.session.fsm.session, SessionState.idle);

    final RecordingManifest m =
        (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(m.attempts.length, 1);
    expect(m.attempts.single.failureCode, kSttConfigMissingCode);

    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 3.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      home: PendingRecoveryPage(
        source: pendingRecoveryOf(r.controller),
        strings: en,
      ),
    ));
    await _settle(tester);

    final PendingRecoveryItem item =
        (await tester.runAsync(() => pendingRecoveryOf(r.controller).list()))!
            .single;
    expect(item.routeHold, RecordingRouteHold.engineSetup);
    expect(find.textContaining(en.pendingRecoveryEngineSetup), findsOneWidget);
  });

  test(
      'stt:engine-status failed with no following stt:error waits a bounded ~1 s '
      '(not 10 s), feeds nothing, and falls back to stall_engineError',
      () async {
    const String id = 'run-failed-open-no-error';
    final Rc3Rig r = await Rc3Rig.open();
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seed(r, id);

    final Stopwatch sw = Stopwatch()..start();
    final Future<void> sweepFuture = r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => r.relay.recoveryStarts.isNotEmpty);

    r.relay.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
      'provider': 'unknown',
      'status': 'failed',
    });

    await sweepFuture;
    await r.until(() => !r.controller.backfill.isBusy);
    sw.stop();

    expect(r.relay.chunks, 0);
    expect(sw.elapsedMilliseconds, greaterThanOrEqualTo(850),
        reason: 'must wait bounded ~1 s for stt:error after status:failed');
    expect(sw.elapsedMilliseconds, lessThan(4000),
        reason: 'must use short bounded ~1 s timeout, not full 10 s engineStatus');
    expect(r.session.fsm.session, SessionState.idle);

    final RecordingManifest m = (await r.manifest())!;
    expect(m.attempts.single.failureCode, 'stall_engineError');
    expect(RecoveryJobStatus.fromManifest(m).failedAutoAttempts, 1);
  });

  test(
      'yielding to live speech during the post-failed error wait is a gate '
      'refusal: spends no automatic attempt and writes no backoff', () async {
    const String id = 'run-failed-open-yield';
    final Rc3Rig r = await Rc3Rig.open();
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seed(r, id);

    r.relay.onStop = (Rc3Stop stop) {
      if (!stop.recovery) {
        Future<void>.delayed(const Duration(milliseconds: 15), () {
          r.relay.pushIncoming(
            FlowMicEvents.sttFinal,
            r.relay.terminal(stop, text: 'live', durationMs: 400),
          );
        });
      }
    };

    final Future<void> sweepFuture = r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => r.relay.recoveryStarts.isNotEmpty);

    // Server sends status:failed first, and user presses PTT while waiting for error code.
    r.relay.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
      'provider': 'unknown',
      'status': 'failed',
    });
    await Future<void>.delayed(const Duration(milliseconds: 40));

    final Stopwatch sw = Stopwatch()..start();
    await r.controller.pttDown();
    r.recorder.feed(makePcm(3200));
    await sweepFuture;
    sw.stop();

    expect(sw.elapsedMilliseconds, lessThan(600),
        reason: 'yield during post-failed wait should resolve as gate refusal immediately');
    expect(r.relay.chunks, 0);

    final RecordingManifest m = (await r.manifest())!;
    expect(RecoveryJobStatus.fromManifest(m).failedAutoAttempts, 0);
    expect(m.nextEligibleAtMs, isNull);
    expect(
        m.attempts.where((JournalAttempt a) => a.failureCode != null), isEmpty);

    await r.controller.pttUp();
    await r.until(() => r.session.fsm.session == SessionState.idle);
  });
}
