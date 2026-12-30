// A press given up over a drop: the line comes back while the recording still
// carries the "its live settle is coming" stamp (30 s). The pass the line-up edge
// starts skips it, and nothing used to ask again until the next press, the next
// drop or a restart - while the screen said it was waiting to be transcribed.
//
// Reverse controls: without the settle-hold branch in
// `RecoveryRetryTimer.earliestDueMs` no attempt ever starts (red); the earlier of
// the two due times instead of the later, or only what the scan still calls held,
// turns the group red; without `noteHeldSweep` in `BackfillRunner._onRetryDue` the
// last case never fetches (red).

import 'dart:async';
import 'dart:io';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/recovery_backoff.dart' show RecoveryQueueState;
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_journal_leg.dart';
import 'package:flowmic/src/session/recovery_retry_timer.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show EventEnvelope, SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/rc3_rig.dart';
import 'support/temp_teardown.dart';

void main() {
  test('a pass inside the settle hold comes back by itself when the hold ends', () async {
    final Directory tmp = await Directory.systemTemp.createTemp('flowmic-hold-');
    final RetainedAudioStore store = RetainedAudioStore(dir: tmp, clock: () => 0);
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
    session.reconnect.noteServerCapabilities(<String, Object?>{
      'capabilities': <String>[
        kCapabilityCoverageReceipt,
        kCapabilityDeliveryNoneSafe,
        kCapabilityIdempotentOperation,
      ],
    });
    final TimelineStore timeline = newTestStore();
    final List<Duration> armed = <Duration>[];
    void Function()? due;
    final BackfillRunner runner = BackfillRunner(
      session: session,
      store: timeline,
      retryTimer: (Duration d, void Function() cb) {
        armed.add(d);
        due = cb;
        return Timer(const Duration(days: 1), () {});
      },
    );
    addTearDown(() async {
      runner.dispose();
      timeline.dispose();
      await session.dispose();
      await spill.dispose();
      await store.dispose();
      await removeTempDir(tmp);
    });
    transport.pushStatus(SocketStatus.connected);
    // Let go 28 s ago, never settled: 2 s of the hold are left.
    final RetainedAudioJournal j = await RetainedAudioJournal.open(
      dirPath: tmp.path,
      recordingId: 'rec-held',
      configSnapshot: const <String, Object?>{
        kConfigSnapshotMode: 'realtime',
        kConfigSnapshotSourceLang: 'zh',
        kConfigSnapshotPrefsDigest: '',
      },
      commitInterval: const Duration(days: 1),
    );
    await j.appendPcm(makePcm(kRecoveryReadBlockBytes));
    j.markLiveSettlePending(
        DateTime.now().millisecondsSinceEpoch - kLiveSettlePendingGraceMs + 2000);
    await j.close();
    int starts() =>
        transport.emitted.where((EventEnvelope e) => e.name == FlowMicEvents.audioStart).length;

    await runner.sweep(sourceLang: 'zh');
    expect(starts(), 0, reason: 'positive control: still held');
    expect(armed, hasLength(1), reason: 'nothing else asks again on a quiet line');
    expect(armed.single.inMilliseconds, inInclusiveRange(1, 2000));

    await Future<void>.delayed(armed.single + const Duration(milliseconds: 20));
    due!();
    for (int i = 0; i < 100 && starts() == 0; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
    expect(starts(), 1);
  });

  group('when the end of the hold is due', () {
    late Directory tmp;
    late RetainedAudioStore store;
    late RetainedAudioSpill spill;
    setUp(() async {
      tmp = await Directory.systemTemp.createTemp('flowmic-hold-due-');
      store = RetainedAudioStore(dir: tmp, clock: () => 0);
      await store.open();
      spill = RetainedAudioSpill(store: store, retainFromFirstFrame: true);
    });
    tearDown(() async {
      await spill.dispose();
      await store.dispose();
      await removeTempDir(tmp);
    });
    Future<void> kept(String id, {required int stampMs, int? backoffUntilMs}) async {
      final RetainedAudioJournal j = await RetainedAudioJournal.open(
          dirPath: tmp.path, recordingId: id, commitInterval: const Duration(days: 1));
      await j.appendPcm(makePcm(kRecoveryReadBlockBytes));
      j.markLiveSettlePending(stampMs);
      if (backoffUntilMs != null) {
        j.setRecoveryState(RecoveryQueueState.pending, nextEligibleAtMs: backoffUntilMs);
      }
      await j.close();
    }

    test('with a backoff beside it, the later of the two', () async {
      final int now = DateTime.now().millisecondsSinceEpoch;
      final int end = now + kLiveSettlePendingGraceMs;
      await kept('rec-late-backoff', stampMs: now, backoffUntilMs: end + 60000);
      expect(await RecoveryRetryTimer.earliestDueMs(spill, now), end + 60000,
          reason: 'at the end of the hold it may not be tried yet, and nothing would ask again');
      await kept('rec-early-backoff', stampMs: now, backoffUntilMs: now + 5000);
      expect(await RecoveryRetryTimer.earliestDueMs(spill, now), end,
          reason: 'five seconds from now it is still held');
    });

    test('the hold ends while the pass is busy with another recording', () async {
      final int now = DateTime.now().millisecondsSinceEpoch;
      final int passStarted = now - 20000;
      final int stamp = now - kLiveSettlePendingGraceMs - 1000;
      await kept('rec-ended-meanwhile', stampMs: stamp);
      expect(await RecoveryRetryTimer.earliestDueMs(spill, passStarted),
          stamp + kLiveSettlePendingGraceMs,
          reason: 'that pass had skipped it');
      expect(await RecoveryRetryTimer.earliestDueMs(spill, now), isNull,
          reason: 'control: a pass that began after the hold has tried it');
    });
  });

  testWidgets('the hold ends while the next press waits for its words: fetched after them',
      (WidgetTester tester) async {
    await tester.runAsync(() async {
      void Function()? due;
      final Rc3Rig r = await Rc3Rig.open(recoveryRetryTimer: (Duration d, void Function() cb) {
        due = cb;
        return Timer(const Duration(days: 1), () {});
      });
      final RetainedAudioJournal j = await RetainedAudioJournal.open(
        dirPath: r.store.dirPath,
        recordingId: 'rec-held',
        fs: r.fs,
        configSnapshot: const <String, Object?>{
          kConfigSnapshotMode: 'realtime',
          kConfigSnapshotSourceLang: 'zh',
          kConfigSnapshotPrefsDigest: '',
        },
        commitInterval: const Duration(days: 1),
      );
      await j.appendPcm(makePcm(kRecoveryReadBlockBytes));
      j.markLiveSettlePending(
          DateTime.now().millisecondsSinceEpoch - kLiveSettlePendingGraceMs + 1500);
      await j.close();

      await r.controller.pttDown();
      await r.feedMs(1000);
      await r.controller.pttUp();
      await r.until(() => due != null);
      expect(r.session.fsm.session, SessionState.processing, reason: 'its words are awaited');
      await Future<void>.delayed(const Duration(milliseconds: 1600));
      due!();
      await pumpEventQueue();
      expect(r.relay.recoveryStarts, isEmpty, reason: 'the line belongs to the press');
      await r.push(FlowMicEvents.sttFinal,
          r.relay.terminal(Rc3Stop(r.relay.starts.last, 5), text: 'the next words', durationMs: 1000));
      await r.until(() => r.relay.recoveryStarts.isNotEmpty, max: const Duration(seconds: 5));
      expect(r.relay.recoveryStarts, hasLength(1));
      expect(r.relay.recoveryStarts.single['recording_id'], 'rec-held');
      await r.dispose();
    });
  });
}
