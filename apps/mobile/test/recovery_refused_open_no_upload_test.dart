import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/session/recording_route.dart';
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

const int _twoMb = 1920000;

Future<void> _seedLargeRecording(Rc3Rig r, String id) async {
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
  await j.appendPcm(Uint8List.fromList(makePcm(_twoMb)));
  await j.close();
}

Future<void> _settle(WidgetTester tester) async {
  for (int i = 0; i < 20; i++) {
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump();
  }
}

void main() {
  testWidgets(
      'STT_CONFIG_MISSING refuses open: stops at once without uploading 1.6 MB '
      'and shows engine setup reason on the card', (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    const String id = 'run-cfg-missing-2mb';
    late final Rc3Rig r;
    await tester.runAsync(() async {
      r = await Rc3Rig.open(
        recoveryTimeouts: const RecoveryTimeouts(
          engineStatus: Duration(milliseconds: 300),
          uploadProgress: Duration(milliseconds: 100),
          engineProgress: Duration(milliseconds: 100),
          noProgress: Duration(milliseconds: 100),
          totalBudgetBase: Duration(milliseconds: 200),
          totalBudgetPerAudioMinute: Duration.zero,
        ),
      );
      r.session.serverChannel.value = ServerChannel.cloudRelay;
      r.relay.recoveryEngine = null;
      r.relay.refuseRecoveryStartWith = kSttConfigMissingCode;
      await _seedLargeRecording(r, id);
      await r.controller.backfill.sweep(sourceLang: 'zh');
      await r.until(() => !r.controller.backfill.isBusy);
    });
    addTearDown(() => tester.runAsync(r.dispose));

    expect(
      r.relay.chunks,
      0,
      reason: 'refused open must stop at once, not upload up to 1.6 MB',
    );
    expect(r.session.fsm.session, SessionState.idle);

    final RecordingManifest m =
        (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(m.attempts.last.failureCode, kSttConfigMissingCode);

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
      'QUOTA_EXCEEDED refuses open and transport subsequently drops: stops at once '
      'with 0 chunks uploaded and preserves QUOTA_EXCEEDED', () async {
    const String id = 'run-quota-drop';
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 300),
      ),
    );
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    r.relay.refuseRecoveryStartWith = 'QUOTA_EXCEEDED';
    await _seedLargeRecording(r, id);

    // If _streamRange still runs after the refused open, failEmits makes
    // framesEmitted == 0 -> linkLost path used to lose the refusal code!
    r.relay.onStop = (_) {};
    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);

    expect(
      r.relay.chunks,
      0,
      reason: 'quota refusal must stop before uploading any audio',
    );
    final RecordingManifest m = (await r.manifest())!;
    expect(m.attempts.last.failureCode, 'QUOTA_EXCEEDED');
  });

  test(
      'AUTH_REQUIRED refuses open after stt:error while framesEmitted stays 0: '
      'preserves AUTH_REQUIRED without uploading audio', () async {
    const String id = 'run-auth-refused';
    final Rc3Rig r = await Rc3Rig.open(
      recoveryTimeouts: const RecoveryTimeouts(
        engineStatus: Duration(milliseconds: 300),
      ),
    );
    addTearDown(r.dispose);

    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = null;
    await _seedLargeRecording(r, id);

    final Future<void> sweepFuture = r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => r.relay.recoveryStarts.isNotEmpty);

    // Relay refuses open with sign-in error, and link drops before chunks send.
    r.relay.pushIncoming(FlowMicEvents.sttError, const <String, Object?>{
      'code': 'AUTH_REQUIRED',
      'message': 'Sign in required',
      'retryable': false,
    });
    r.relay.failEmits = true;

    await sweepFuture;
    await r.until(() => !r.controller.backfill.isBusy);

    expect(r.relay.chunks, 0);
    final RecordingManifest m = (await r.manifest())!;
    expect(
      m.attempts.last.failureCode,
      'AUTH_REQUIRED',
      reason: 'refusal code must not be lost when 0 frames upload',
    );
  });
}
