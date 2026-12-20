// KL-3 — A KEPT RECORDING IS REPLAYED AUTOMATICALLY ONLY WITH THE ENGINE IT WAS
// RECORDED FOR. MOUNTED ON THE PAGE THAT SHOWS THE CARD.
//
// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.7, KL-3
//   lib/src/session/recovery_leg_engine.dart (the wait before the first byte)
//   lib/src/session/route_engine_watch.dart, lib/src/session/recording_route.dart
//   lib/src/audio/retained_audio_engine_stamp.dart (the live press's stamp)
//   test/support/rc3_rig.dart (the real chain, a scripted relay)
//
// THE CASES:
//   ① a live press records the engine its relay named;
//   ② a recording made for `sherpa-local`, the route now answers `soniox` ⇒
//     not one `audio:chunk` after the `audio:start`, the audio stays, no
//     failure is counted, the card says the engine changed and keeps the
//     press, and the next sweep opens nothing;
//   ③ CONTROL: the same recording, the route answers `sherpa-local` ⇒ fed;
//   ④ the route names no engine within the bound ⇒ ~~held the same way, the card
//     keeps its waiting sentence~~ (PH-5: a hold repeated for ever with nothing
//     on the card) nothing fed, one automatic failure counted (backoff written),
//     the card says the speech service did not answer;
//   ⑤ PH-5: the relay refuses the open (`STT_CONFIG_MISSING`) instead of naming
//     an engine ⇒ the refusal is recorded and the card says why, as before KL-3.
//
// MEASURED (reverse controls, 2026-12-16): with `_engineHolds` answering false,
// ② fails at 「not one byte reaches another engine」 (Actual: <10>) and ④ at
// 「no engine named, no byte sent」; with the stamp in ptt_inbound.dart
// skipped, ① fails at Expected: 'soniox' Actual: <null>; restored, all pass.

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
import 'package:flowmic/src/ui/pending_recovery_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart' show makePcm;
import 'support/rc3_rig.dart';

const String _id = 'run-1765900000000000-r1765900000000';
const int _bytes = 2 * 32000;

Future<void> _seed(Rc3Rig r, String engine) async {
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: r.store.dirPath,
    recordingId: _id,
    fs: r.fs,
    configSnapshot: <String, Object?>{
      kConfigSnapshotMode: 'realtime',
      kConfigSnapshotSourceLang: 'zh',
      kConfigSnapshotPrefsDigest: '',
      kConfigSnapshotRouteChannel: 'relay',
      kConfigSnapshotRouteEngine: engine,
    },
    commitInterval: const Duration(days: 1),
  );
  await j.appendPcm(Uint8List.fromList(makePcm(_bytes)));
  await j.close();
}

/// A relay that answers every recovery with words, so a fed attempt settles.
void _wordsRelay(Rc3Rig r) {
  r.relay.onStop = (Rc3Stop stop) {
    Future<void>.delayed(const Duration(milliseconds: 20), () {
      r.relay.pushIncoming(FlowMicEvents.sttFinal,
          r.relay.terminal(stop, text: '找回来的话', durationMs: stop.toMs - stop.fromMs));
    });
  };
}

Future<Rc3Rig> _held(WidgetTester tester,
    {required String? answers, String? refuse}) async {
  late final Rc3Rig r;
  await tester.runAsync(() async {
    r = await Rc3Rig.open(
        recoveryTimeouts: const RecoveryTimeouts(engineStatus: Duration(milliseconds: 400)));
    r.session.serverChannel.value = ServerChannel.cloudRelay;
    r.relay.recoveryEngine = answers;
    r.relay.refuseRecoveryStartWith = refuse;
    // A relay that refused the open has no session to answer a stop from.
    if (refuse == null) _wordsRelay(r);
    await _seed(r, 'sherpa-local');
    await r.controller.backfill.sweep(sourceLang: 'zh');
    await r.until(() => !r.controller.backfill.isBusy);
  });
  addTearDown(() => tester.runAsync(r.dispose));
  return r;
}

Future<void> _settle(WidgetTester tester) async {
  for (int i = 0; i < 20; i++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump();
  }
}

Future<void> _mount(WidgetTester tester, Rc3Rig r, AppStrings en) async {
  tester.view.physicalSize = const Size(1080, 2400);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    home: PendingRecoveryPage(source: pendingRecoveryOf(r.controller), strings: en),
  ));
  await _settle(tester);
}

void main() {
  testWidgets('① a live press records the engine its relay named', (WidgetTester tester) async {
    late final Rc3Rig r;
    await tester.runAsync(() async {
      r = await Rc3Rig.open();
      r.session.serverChannel.value = ServerChannel.cloudRelay;
      await r.begin();
      await r.feedMs(1000);
      await r.engine('ready');
      await r.feedMs(1000);
      await r.untilAsync(() async =>
          (await r.manifest())?.configSnapshot[kConfigSnapshotRouteEngine] != null,
          max: const Duration(seconds: 5));
    });
    addTearDown(() => tester.runAsync(r.dispose));
    final RecordingManifest m = (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(m.configSnapshot[kConfigSnapshotRouteEngine], 'soniox');
  });

  testWidgets(
      '🔴 PH-5 — a press whose own relay names no engine records none, even when '
      'this route answered with one earlier', (WidgetTester tester) async {
    late final Rc3Rig r;
    await tester.runAsync(() async {
      r = await Rc3Rig.open();
      r.session.serverChannel.value = ServerChannel.cloudRelay;
      // An earlier answer on this very route, in this app run.
      r.session.routeEngine.observe(
          const <String, Object?>{'provider': 'sherpa-local', 'status': 'ready'},
          channel: routeChannelWire(ServerChannel.cloudRelay),
          pc: r.session.pcMachineUid);
      await r.begin();
      await r.feedMs(2000);
      await r.untilAsync(() async => (await r.manifest()) != null,
          max: const Duration(seconds: 5));
    });
    addTearDown(() => tester.runAsync(r.dispose));
    final RecordingManifest m = (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(m.configSnapshot[kConfigSnapshotRouteChannel], 'relay',
        reason: 'premise: the press stamped its route');
    expect(m.configSnapshot.containsKey(kConfigSnapshotRouteEngine), isFalse,
        reason: 'last time\'s engine is a guess about this press, not a fact');
  });

  testWidgets(
      '🔴 ② recorded for sherpa-local, the route answers soniox ⇒ nothing fed, '
      'the card says the engine changed', (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    final Rc3Rig r = await _held(tester, answers: 'soniox');

    expect(r.relay.recoveryStarts, hasLength(1),
        reason: 'positive control: the attempt opened and asked the relay');
    expect(r.relay.chunks, 0, reason: 'not one byte reaches another engine');
    expect(r.pcmOf(_id), isTrue);
    final RecordingManifest m = (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(RecoveryJobStatus.fromManifest(m).failedAutoAttempts, 0,
        reason: 'a hold is not a failure');
    expect(m.settled, isFalse);

    // The next pass holds before opening anything.
    await tester.runAsync(() async {
      await r.controller.backfill.sweep(sourceLang: 'zh');
      await r.until(() => !r.controller.backfill.isBusy);
    });
    expect(r.relay.recoveryStarts, hasLength(1), reason: 'held before the wire');

    await _mount(tester, r, en);
    final PendingRecoveryItem item =
        (await tester.runAsync(() => pendingRecoveryOf(r.controller).list()))!.single;
    expect(item.routeHold, RecordingRouteHold.engineChanged);
    expect(find.textContaining(en.pendingRecoveryEngineChanged), findsOneWidget);
    expect(find.text(en.pendingRecoveryRetryNow), findsOneWidget,
        reason: 'a press is the user\'s consent to the current engine');
  });

  testWidgets('control ③: the route answers the engine it was recorded for ⇒ fed',
      (WidgetTester tester) async {
    final Rc3Rig r = await _held(tester, answers: 'sherpa-local');
    expect(r.relay.recoveryStarts, hasLength(1));
    expect(r.relay.chunks, greaterThan(0), reason: 'the same engine: fed as before');
    await tester.runAsync(() => r.untilAsync(() async => !r.pcmOf(_id),
        max: const Duration(seconds: 10)));
    expect(r.pcmOf(_id), isFalse, reason: 'settled on its words');
  });

  testWidgets(
      '🔴 ④ (PH-5) the route names no engine and refuses nothing within the bound '
      '⇒ nothing fed, one failure counted with its backoff, the card says the '
      'speech service did not answer', (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    final Rc3Rig r = await _held(tester, answers: null);

    expect(r.relay.recoveryStarts, hasLength(1));
    expect(r.relay.chunks, 0, reason: 'no engine named, no byte sent');
    expect(r.pcmOf(_id), isTrue);
    final RecordingManifest m = (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    final RecoveryJobStatus status = RecoveryJobStatus.fromManifest(m);
    expect(m.attempts.last.failureCode, kEngineNoAnswerCode);
    expect(status.failedAutoAttempts, 1,
        reason: 'a silent relay is a failed attempt, not a hold repeated for ever');
    expect(m.nextEligibleAtMs, isNotNull, reason: 'the sweeps back off');

    // The next pass inside the backoff opens nothing.
    await tester.runAsync(() async {
      await r.controller.backfill.sweep(sourceLang: 'zh');
      await r.until(() => !r.controller.backfill.isBusy);
    });
    expect(r.relay.recoveryStarts, hasLength(1), reason: 'backed off');

    await _mount(tester, r, en);
    final PendingRecoveryItem item =
        (await tester.runAsync(() => pendingRecoveryOf(r.controller).list()))!.single;
    expect(item.state, PendingRecoveryState.waitingAuto);
    expect(item.engineNoAnswer, isTrue);
    expect(find.textContaining(en.pendingRecoveryEngineNoAnswer), findsOneWidget);
    expect(find.text(en.pendingRecoveryRetryNow), findsOneWidget);
  });

  testWidgets(
      '🔴 ⑤ (PH-5) the relay refuses the open instead of naming an engine ⇒ its '
      'code is recorded and the card says why', (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    final Rc3Rig r = await _held(tester, answers: null, refuse: kSttConfigMissingCode);

    expect(r.relay.recoveryStarts, hasLength(1));
    final RecordingManifest m = (await tester.runAsync<RecordingManifest?>(r.manifest))!;
    expect(m.attempts.last.failureCode, kSttConfigMissingCode,
        reason: 'the relay\'s own code reaches the manifest, as before KL-3');
    expect(r.pcmOf(_id), isTrue);

    await _mount(tester, r, en);
    final PendingRecoveryItem item =
        (await tester.runAsync(() => pendingRecoveryOf(r.controller).list()))!.single;
    expect(item.routeHold, RecordingRouteHold.engineSetup);
    expect(find.textContaining(en.pendingRecoveryEngineSetup), findsOneWidget);
  });
}
