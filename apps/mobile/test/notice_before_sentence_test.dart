// NR-478 - "a stretch was not transcribed" arrives before the sentence itself.
// The phone says it at once and goes on waiting for the sentence: in 0.5.13 the
// button opened, and pressing it turned the first sentence into a "record only"
// row that never reached the computer. The relay may send the notice early or
// directly in front of the sentence; the phone must be right with both.
//
// SPEC-REF: docs/rebuild/15-TRANSCRIPTION-FINALS.md (NR-478 block);
//   docs/rebuild/08-MOBILE-SPEC.md §2.

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';
import 'support/rc3_rig.dart' show Rc3Stop;

const String kNotice = 'STT_SEGMENT_NOT_TRANSCRIBED';

Future<void> _error(DropRig d, [String code = kNotice]) => d.r.push(
    FlowMicEvents.sttError,
    <String, Object?>{'code': code, 'message': 'x', 'retryable': false});

Future<void> _final(DropRig d, String text, {String? emptyReason}) => d.r.push(
      FlowMicEvents.sttFinal,
      <String, Object?>{
        ...d.relay.sentence(Rc3Stop(d.relay.starts.last, 5), text: text),
        'empty_reason': ?emptyReason,
      },
    );

void _press(String name, Future<void> Function(DropRig d) body,
    {Duration net = const Duration(seconds: 15), FlowMode mode = FlowMode.realtime}) {
  for (final bool journal in <bool>[true, false]) {
    testWidgets('$name (recording kept on the phone: $journal)',
        (WidgetTester tester) async {
      await tester.runAsync(() async {
        final DropRig d = await DropRig.open(journal: journal, processingTimeout: net);
        d.relay.answersStop = false;
        d.r.controller.setMode(mode);
        expect(await d.r.controller.pttDown(), isTrue);
        await d.feed(1000);
        await body(d);
        await d.dispose();
      });
    });
  }
}

SessionState _session(DropRig d) => d.r.session.fsm.session;

/// What the user has while the sentence is still to come.
Future<void> _waiting(DropRig d) async {
  expect(d.r.controller.sttStalled?.code, kNotice, reason: 'said at once');
  expect(_session(d), SessionState.processing);
  expect(d.r.controller.canPtt, isFalse);
  final int starts = d.relay.starts.length;
  expect(await d.r.controller.pttDown(), isFalse,
      reason: 'a press here filed the first sentence as record only');
  expect(d.relay.starts.length, starts);
}

void main() {
  _press('the notice long before the sentence', (DropRig d) async {
    await d.r.controller.pttUp();
    await _error(d);
    await _waiting(d);
    await d.settle(300);
    await _waiting(d);
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.']);
    expect(d.r.controller.sttStalled?.code, kNotice, reason: 'the notice stays');
    expect(await d.r.controller.pttDown(), isTrue);
    await d.r.controller.pttUp();
    await _final(d, 'The second one.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.', 'The second one.']);
    expect(d.rows.where((String r) => r.endsWith('none')), isEmpty,
        reason: 'no "record only" row: ${d.rows}');
  });

  _press('what is on the screen of the sentence so far stays there', (DropRig d) async {
    await d.r.push(FlowMicEvents.sttInterim, <String, Object?>{
      'text': 'The first sen', 'segment_idx': 0,
    });
    await d.settle();
    expect(d.r.controller.liveText, isNotEmpty, reason: 'positive control');
    final String draft = d.r.controller.liveText;
    await d.r.controller.pttUp();
    await _error(d);
    await _waiting(d);
    expect(d.r.controller.liveText, draft);
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.']);
  });

  // Kept on the phone, its stretch is owed and the notice is not shown at all
  // (`_oweUnheardTail`; article_unheard_tail_banner_test.dart). This is the other
  // case, which has always ended the wait.
  testWidgets('a long recording that is not kept: the notice ends the wait, as before',
      (WidgetTester tester) async {
    await tester.runAsync(() async {
      final DropRig d = await DropRig.open(journal: false);
      d.relay.answersStop = false;
      await d.r.begin();
      await d.feed(1000);
      await d.r.controller.pttUp();
      expect(_session(d), SessionState.processing, reason: 'positive control');
      await _error(d);
      expect(_session(d), SessionState.idle);
      expect(d.r.controller.sttStalled?.code, kNotice);
      expect(d.r.controller.sttStalled?.finalFollows, isFalse);
      await d.dispose();
    });
  });

  _press('the notice directly in front of the sentence', (DropRig d) async {
    await d.r.controller.pttUp();
    await d.settle(100);
    await _error(d);
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.']);
    expect(d.r.controller.sttStalled?.code, kNotice);
    expect(d.r.controller.canPtt, isTrue);
  });

  _press('the notice while he still speaks', (DropRig d) async {
    await _error(d);
    expect(_session(d), SessionState.recording);
    expect(d.r.controller.sttStalled, isNull, reason: 'not in mid-sentence, as before');
    await d.r.controller.pttUp();
    await _waiting(d);
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.']);
    expect(d.r.controller.sttStalled?.code, kNotice);
  });

  _press('the notice while he speaks, then the relay ends the press', (DropRig d) async {
    await _error(d);
    await d.r.push(FlowMicEvents.audioAutoStopped, <String, Object?>{'reason': 'hard_limit'});
    await _waiting(d);
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(d.typed, <String>['The first sentence.']);
  });

  _press('an empty sentence does not replace the notice', (DropRig d) async {
    await d.r.controller.pttUp();
    await _error(d);
    await _final(d, '', emptyReason: 'no_speech');
    await d.settle();
    expect(d.r.controller.sttStalled?.code, kNotice);
    expect(d.r.controller.canPtt, isTrue);
    expect(d.typed, isEmpty);
  });

  _press('no sentence ever comes: the limit counts from the release', (DropRig d) async {
    final Stopwatch since = Stopwatch()..start();
    await d.r.controller.pttUp();
    await d.settle(600);
    await _error(d);
    await _waiting(d);
    await d.until(() => _session(d) == SessionState.idle);
    expect(since.elapsedMilliseconds, inInclusiveRange(950, 1500),
        reason: 'the notice must not start the wait again');
    expect(d.r.controller.sttStalled?.reason, SttStallReason.timeout);
    expect(d.r.controller.canPtt, isTrue);
  }, net: const Duration(milliseconds: 1000));

  _press('another verdict still ends the press at once', (DropRig d) async {
    await d.r.controller.pttUp();
    await _error(d, 'STT_CONFIG_MISSING');
    expect(_session(d), SessionState.idle);
    expect(d.r.controller.canPtt, isTrue);
  });

  _press('a verdict that ended the run is not softened by the notice', (DropRig d) async {
    await _error(d, 'STT_CONFIG_MISSING');
    await _error(d);
    await d.r.controller.pttUp();
    expect(_session(d), SessionState.idle);
    expect(d.r.controller.sttStalled?.code, 'STT_CONFIG_MISSING');
  });

  _press('swiped away after the notice: nothing is said, nothing is typed',
      (DropRig d) async {
    await _error(d);
    await d.r.controller.pttCancel();
    await _final(d, 'The first sentence.');
    await d.settle();
    expect(_session(d), SessionState.idle);
    expect(d.r.controller.sttStalled, isNull);
    expect(d.typed, isEmpty);
  });

  for (final FlowMode mode in <FlowMode>[FlowMode.translate, FlowMode.organize]) {
    _press('${mode.name}: the notice, then the sentence goes through the model',
        (DropRig d) async {
      await d.r.controller.pttUp();
      await _error(d);
      await _waiting(d);
      await _final(d, 'The first sentence.');
      await d.settle();
      expect(d.relay.emittedWhere(FlowMicEvents.composeStart).length, 1);
      expect(d.typed, isEmpty);
      await d.r.push(FlowMicEvents.composeDone, <String, Object?>{
        'output_text': 'Out.',
        'request_id': d.r.timeline.entries.first.clientId,
      });
      await d.settle();
      expect(d.typed, <String>['Out.']);
    }, mode: mode);
  }
}
