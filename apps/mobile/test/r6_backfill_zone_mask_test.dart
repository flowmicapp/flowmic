import 'dart:async';
import 'dart:io';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/rc3_rig.dart';

class _InMemLegacyStore extends RetainedAudioStore {
  _InMemLegacyStore({required super.dir});

  @override
  Future<List<String>> pendingSessions({bool includeUnverified = false}) async =>
      const <String>[];

  Future<int> deleteAll() async => 0;
}

void main() {
  test(
      'R6 #4a: BackfillRunner._setProgress keeps enclosing zone (custom value, '
      'error zone, and FakeAsync clock) while masking _chainZoneKey', () {
    fakeAsync((FakeAsync async) {
      final Object outerKey = Object();
      final List<Object?> seenOuterValues = <Object?>[];
      final List<Object> caughtErrors = <Object>[];
      final List<Object?> timerOuterValues = <Object?>[];

      final Directory tmp = Directory.systemTemp.createTempSync('r6_zone_mem_');
      final _InMemLegacyStore store = _InMemLegacyStore(dir: tmp);
      final FakeSocketTransport transport = FakeSocketTransport()
        ..connectSucceeds = true;
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);
      final TimelineStore timeline = newTestStore();
      final BackfillRunner runner = BackfillRunner(
        session: s,
        store: timeline,
        storeOf: () => store,
      );

      Object? listenerSweepError;
      bool triggeredNested = false;
      bool triggeredThrow = false;

      runner.progress.addListener(() {
        seenOuterValues.add(Zone.current[outerKey]);
        if (!triggeredNested && runner.progress.value.running) {
          triggeredNested = true;
          Timer(const Duration(milliseconds: 25), () {
            timerOuterValues.add(Zone.current[outerKey]);
          });
          unawaited(
            runner.sweep(sourceLang: 'zh').then(
                  (_) {},
                  onError: (Object e) => listenerSweepError = e,
                ),
          );
        } else if (!triggeredThrow && !runner.progress.value.running) {
          triggeredThrow = true;
          scheduleMicrotask(() => throw StateError('listener-err'));
        }
      });

      runZonedGuarded(
        () => unawaited(runner.sweep(sourceLang: 'zh')),
        (Object err, StackTrace _) => caughtErrors.add(err),
        zoneValues: <Object?, Object?>{outerKey: 'expected-outer-zone'},
      );

      async.elapse(const Duration(milliseconds: 100));
      async.flushMicrotasks();

      expect(seenOuterValues, isNotEmpty);
      expect(
        seenOuterValues,
        everyElement('expected-outer-zone'),
        reason: 'progress listeners must run in enclosing zone, not escape to Zone.root',
      );
      expect(timerOuterValues, <Object?>['expected-outer-zone']);
      expect(listenerSweepError, isNull);
      expect(
        caughtErrors.whereType<StateError>().map((StateError e) => e.message),
        contains('listener-err'),
        reason: 'errors in progress listeners must reach enclosing runZonedGuarded',
      );

      runner.dispose();
      timeline.dispose();
      unawaited(s.dispose());
      unawaited(transport.close());
      async.flushMicrotasks();
      if (tmp.existsSync()) tmp.deleteSync(recursive: true);
    });
  });

  test(
      'R6 #4b: TimelineStore listener running synchronously inside BackfillRunner '
      'work() sees _chainZoneKey masked while keeping enclosing zone',
      () async {
    final Object outerKey = Object();
    await runZoned(
      () async {
        final Rc3Rig r = await Rc3Rig.open();
        addTearDown(r.dispose);

        r.relay.onStop = (Rc3Stop stop) {
          if (!stop.recovery) {
            Future<void>.microtask(() {
              r.relay.pushIncoming(
                FlowMicEvents.sttFinal,
                r.relay.terminal(
                  stop,
                  text: 'tail',
                  durationMs: 20000,
                  segmentIdx: 2,
                ),
              );
            });
          } else {
            Future<void>.microtask(() {
              r.relay.pushIncoming(
                FlowMicEvents.sttFinal,
                r.relay.terminal(
                  stop,
                  text: 'hole-a',
                  durationMs: 1000,
                  segmentIdx: 0,
                )..['is_segment'] = true,
              );
              r.relay.pushIncoming(
                FlowMicEvents.sttFinal,
                r.relay.terminal(
                  stop,
                  text: 'recovered hole',
                  durationMs: 1000,
                  segmentIdx: 1,
                ),
              );
            });
          }
        };

        final List<Object?> seenInApplySpan = <Object?>[];
        final List<Object> listenerErrors = <Object>[];
        bool triggeredSweep = false;
        final Completer<void> sweepSettled = Completer<void>();

        void onTimeline() {
          // _fitRowsToFedAudio inside work() calls applyArticleSpan on the multi-row
          // recovery synchronously while backfill is actively running a sweep.
          final TimelineEntry? stretched = r.timeline.entries
              .cast<TimelineEntry?>()
              .firstWhere(
                (TimelineEntry? e) =>
                    e?.displayText == 'recovered hole' &&
                    e?.durationMs != null &&
                    e!.durationMs != 1000,
                orElse: () => null,
              );
          if (stretched != null && !triggeredSweep) {
            triggeredSweep = true;
            seenInApplySpan.add(Zone.current[outerKey]);
            unawaited(
              r.controller.backfill.sweep(sourceLang: 'zh').then(
                    (_) {},
                    onError: (Object e) => listenerErrors.add(e),
                  ).whenComplete(() {
                    if (!sweepSettled.isCompleted) sweepSettled.complete();
                  }),
            );
          }
        }

        r.timeline.addListener(onTimeline);
        addTearDown(() => r.timeline.removeListener(onTimeline));

        await r.begin();
        await r.feedMs(40000);
        await r.segment('part0', 0, 40000);
        await r.feedMs(5000);
        await r.engine('reconnecting');
        await r.feedMs(30000);
        await r.engine('ready', replayedMs: 12000);
        await r.feedMs(10000);
        await r.segment('part1', 1, 45000);
        await r.feedMs(20000);
        await r.session.pttUp();

        await r.recoveries(1);
        await sweepSettled.future;

        expect(triggeredSweep, isTrue);
        expect(seenInApplySpan, <Object?>['expected-outer-zone']);
        expect(
          listenerErrors,
          isEmpty,
          reason:
              'TimelineStore listener inside work() must have _chainZoneKey masked so sweep() queues cleanly instead of throwing AssertionError',
        );
      },
      zoneValues: <Object?, Object?>{outerKey: 'expected-outer-zone'},
    );
  });
}
