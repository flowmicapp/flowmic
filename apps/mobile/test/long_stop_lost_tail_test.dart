// NR-480 - a long recording was stopped with the line up, and the line went away for
// longer than the 3 s grace before its last words came back.
//
// Nobody owed those words: the manifest named no owed range, which the recovery
// reads as the WHOLE recording. The next press (nothing asked sooner) transcribed
// it from the start, and every sentence already on the page came back a second time.
//
// Reverse controls: without `_oweTailOfLostStop` nothing is asked for in the first
// case (red); with `noTailOwed` left out the second recording stays `pending`, which
// is the whole of it again (red); without `supersedeLive` the last words are there
// twice (red).

import 'dart:async';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/recovery_backoff.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';
import 'support/rc3_rig.dart';

/// [kOwedTailFinalGrace], held instead of slept; every other timer is real.
class _Grace implements Timer {
  _Grace(this._fire);
  final void Function() _fire;
  bool _done = false;
  void elapse() {
    if (_done) return;
    _done = true;
    _fire();
  }

  @override
  void cancel() => _done = true;
  @override
  bool get isActive => !_done;
  @override
  int get tick => 0;
}

Future<void> _withHeldGrace(
    WidgetTester tester, Future<void> Function(List<_Grace> graces) body) async {
  final List<_Grace> graces = <_Grace>[];
  await tester.runAsync(() => runZoned(
        () => body(graces),
        zoneSpecification: ZoneSpecification(
          createTimer: (Zone self, ZoneDelegate parent, Zone zone, Duration d, void Function() f) {
            if (d != kOwedTailFinalGrace) return parent.createTimer(zone, d, f);
            final _Grace g = _Grace(f);
            graces.add(g);
            return g;
          },
        ),
      ));
}

void main() {
  testWidgets('only what is not on the page yet is fetched, without another press',
      (WidgetTester tester) async {
    await _withHeldGrace(tester, (List<_Grace> graces) async {
      final DropRig d = await DropRig.open();
      await d.r.begin();
      await d.feed(4000);
      await d.r.segment('the first sentence', 0, 4000);
      await d.feed(2000);
      expect(d.r.rows, hasLength(1), reason: 'positive control');

      d.relay.answersStop = false;
      await d.r.controller.pttUp();
      expect(d.relay.wire.last, 'audio:stop', reason: 'positive control: the stop arrived');
      d.relay.holdDial = Completer<void>();
      d.relay.drop();
      await d.settle(3400);
      expect(d.r.session.fsm.session, SessionState.disconnected);
      d.relay.answersStop = true;
      d.relay.holdDial!.complete();
      d.dialNow();
      await d.until(() => sessionAcceptsPttDown(d.r.session.fsm.session));
      await d.settle(300);

      expect(d.relay.recoveryStarts, isEmpty);
      // The first one: the outbox arms another of the same length for the sentence.
      expect(graces.first.isActive, isTrue);
      graces.first.elapse();
      await d.until(() => d.relay.recoveryStarts.isNotEmpty);
      expect(d.relay.recoveryStarts.single['range_start_sample'], 4000 * 16,
          reason: 'the first sentence is on the page already');
      await d.until(() => d.r.rows.length == 2);
      expect(d.r.rows.first.sourceText, 'the first sentence');
      expect(<int?>[for (final TimelineEntry e in d.r.rows) e.articleOffsetMs], <int>[0, 4000]);
      expect(d.typed.toSet(), <String>{'the first sentence'}, reason: 'a recovery is never typed');
      await d.dispose();
    });
  });

  /// A long recording with one sentence on the page and [tailMs] of speech after
  /// it, stopped with the line up; the line is away for longer than the grace.
  Future<DropRig> lostStop(int tailMs) async {
    final DropRig d = await DropRig.open();
    await d.r.begin();
    await d.feed(4000);
    await d.r.segment('the first sentence', 0, 4000);
    if (tailMs > 0) await d.feed(tailMs);
    expect(d.r.rows, hasLength(1), reason: 'positive control');
    d.relay.answersStop = false;
    await d.r.controller.pttUp();
    d.relay.holdDial = Completer<void>();
    d.relay.drop();
    await d.settle(3400);
    expect(d.r.session.fsm.session, SessionState.disconnected);
    d.relay.answersStop = true;
    d.relay.holdDial!.complete();
    d.dialNow();
    await d.until(() => sessionAcceptsPttDown(d.r.session.fsm.session));
    await d.settle(300);
    return d;
  }

  testWidgets('the page already has everything: nothing is fetched again, now or later',
      (WidgetTester tester) async {
    await _withHeldGrace(tester, (List<_Grace> graces) async {
      final DropRig d = await lostStop(0);
      for (final _Grace g in List<_Grace>.of(graces)) {
        g.elapse();
      }
      await d.settle(500);
      final RecordingManifest m = (await d.r.manifest())!;
      expect(RecoveryQueueState.isTerminalSettle(m.recoveryState), isTrue,
          reason: 'no owed range reads as the WHOLE recording: ${m.recoveryState}');
      await d.dispose();
    });
  });

  testWidgets('the last words come after all, behind the line: on the page once',
      (WidgetTester tester) async {
    await _withHeldGrace(tester, (List<_Grace> graces) async {
      final DropRig d = await lostStop(2000);
      await d.r.push(FlowMicEvents.sttFinal,
          d.relay.terminal(Rc3Stop(d.relay.starts.last, 30),
              text: 'the last words', durationMs: 2000, segmentIdx: 1));
      await d.settle(300);
      for (final _Grace g in List<_Grace>.of(graces)) {
        g.elapse();
      }
      await d.until(() => d.r.rows.length == 2);
      await d.settle(300);
      expect(d.relay.recoveryStarts, hasLength(1), reason: 'positive control: fetched');
      expect(<String>[for (final TimelineEntry e in d.r.rows) '${e.sourceText}'],
          <String>['the first sentence', 'heard 10 pieces'],
          reason: 'the fetch has them; the late sentence beside it would be the same words twice');
      await d.dispose();
    });
  });
}
