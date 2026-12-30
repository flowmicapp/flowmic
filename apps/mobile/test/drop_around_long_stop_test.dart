// NR-480, the long recording's half - it is stopped while the line is away, or
// back but not yet let in.
//
// SPEC-REF: docs/rebuild/08-MOBILE-SPEC.md §2 (NR-480 block).
//
// The rule for its words is not changed here: a long recording stopped without a
// relay ends on the phone, says so, and what the relay never answered is owed to
// the later recovery ([kOwedTailFinalGrace] after the stop). What was broken is the END: stopped inside the 3 s grace
// the phone went back to 「recording」 with its microphone off; stopped between
// the redial and the relay's answer the microphone stayed ON with the recording
// already over.

import 'dart:async';

import 'package:flowmic/src/audio/audio_capture.dart' show RecorderState;
import 'package:flowmic/src/audio/local_stop_reasons.dart';
import 'package:flowmic/src/audio/retained_audio_manifest.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';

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
  for (final (String, int, bool, bool) at in <(String, int, bool, bool)>[
    ('offline, back within the grace', 0, false, false),
    ('offline, back after the grace', 3400, false, false),
    ('back after the grace, before the answer', 3400, true, false),
    ('back after the grace, and refused', 3400, false, true),
  ]) {
    final (String name, int away, bool asked, bool refused) = at;
    testWidgets('a long recording stopped: $name', (WidgetTester tester) async {
      await _withHeldGrace(tester, (List<_Grace> graces) async {
        final DropRig d = await DropRig.open();
        await d.r.begin();
        await d.feed(1000);
        expect(d.relay.heard.length, 5, reason: 'positive control');

        if (asked) d.relay.holdRejoin = Completer<void>();
        if (refused) {
          d.relay.refusals.add(<String, Object?>{'ok': false, 'error': 'PC_BUSY'});
        }
        d.relay.drop();
        await d.feed(1000);
        if (away > 0) {
          d.relay.holdDial = Completer<void>();
          await d.settle(away);
          expect(d.r.session.fsm.session, SessionState.disconnected);
        }
        if (!asked && !refused) await d.r.controller.pttUp();
        d.relay.holdDial?.complete();
        d.dialNow();
        await d.until(() => d.relay.wire.contains('rejoin asked'));
        await d.settle();
        if (asked || refused) {
          expect(d.r.recorder.started, isTrue, reason: 'positive control: still recording');
          await d.r.controller.pttUp();
        }
        d.relay.holdRejoin?.complete();
        await d.settle(300);

        expect(d.r.recorder.started, isFalse,
            reason: 'he pressed stop and the microphone stayed on');
        expect(d.r.session.audio.currentState, RecorderState.stopped);
        expect(d.r.session.fsm.session, SessionState.idle,
            reason: 'the phone went on saying "recording" for a recording that is over');
        expect(d.r.controller.canPtt, isTrue);
        expect(d.r.controller.autoStopReason, kLocalStopReasonLinkLossKept,
            reason: 'the existing sentence: it ended, and it is kept on this phone');
        final RecordingManifest? m = await d.r.manifest();
        expect(m?.owedRanges, isNotEmpty,
            reason: 'nobody answered this audio, so it must be owed to the recovery');

        // Not let in: nothing can be sent, and the recording stays kept.
        if (refused) return d.dispose();
        expect(graces.where((_Grace g) => g.isActive), hasLength(1),
            reason: 'nobody was going to transcribe what is kept on this phone');
        graces.last.elapse();
        await d.until(() => d.rows.any((String r) => r.startsWith('heard 10 pieces')));
        expect(d.relay.recoveryStarts, hasLength(1));
        expect(d.typed, isEmpty, reason: 'a recovery is never typed by itself');
        await d.until(() => sessionAcceptsPttDown(d.r.session.fsm.session));

        // The next long recording on this connection is an ordinary one.
        await d.r.begin();
        expect(d.r.session.continuousOffline, ContinuousOffline.none,
            reason: 'the line is up; it was told that it is offline');
        await d.feed(1000);
        final int before = d.relay.wire.length;
        await d.r.controller.pttUp();
        expect(d.relay.wire.sublist(before), contains('audio:stop'));
        await d.until(() => sessionAcceptsPttDown(d.r.session.fsm.session));
        await d.dispose();
      });
    });
  }
}
