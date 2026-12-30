// NR-362 — the relay cut a sentence out of the press and the computer typed
// it; then the connection dropped and the phone wrote the WHOLE recording out
// again. That row must not say 「not sent to the computer」 nor offer to send
// it: its first words are on the computer already (doc 15 §2.8).
//
// REVERSE CONTROL (seen red): `recordedWithWordsOnRows` left out of
// `openedRecovery(recordOnly:)` and `_withRows` out of the ledger — the row says
// it again and the press types 「first sentence.」 a second time. Either of the
// two alone keeps this file green: one is for this process, one for after a
// restart.
//
// And a sentence spoken in translate mode: while the translation is running the
// row holds the words as spoken, and pressing the button then types those.
// REVERSE CONTROL (seen red): `onRetry: controller.resendEntry` whatever runs.

import 'dart:async';
import 'dart:io';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flowmic/src/ui/chat_message_tile.dart';
import 'package:flowmic/src/ui/status_badge.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart';
import 'support/recovered_row_rig.dart';

const String _all = 'first sentence. second sentence.';

Finder _sendButtons() => find.byWidgetPredicate((Widget w) {
  final Key? k = w.key;
  return k is ValueKey<String> && k.value.startsWith('entry.sendUnsent.');
});

/// The button on the row that says [words].
Finder _buttonOn(String words) => find.descendant(
  of: find.ancestor(
    of: find.text(words),
    matching: find.byType(ChatMessageTile),
  ),
  matching: _sendButtons(),
);

Future<void> _speak(RecoveredRowRig rig, int frames) async {
  for (int i = 0; i < frames; i++) {
    rig.recorder.feed(makePcm(6400));
    await Future<void>.delayed(const Duration(milliseconds: 2));
  }
}

/// Press, speak, optionally have one sentence cut out and typed, then lose
/// the connection and let the phone write the whole recording out.
Future<RecoveredRowRig> _run(WidgetTester tester, {required bool cut}) async {
  final RecoveredRowRig rig = await _open(tester);
  await tester.runAsync(() async {
    await rig.controller.pttDown();
    await _speak(rig, 5);
    if (cut) {
      rig.transport.pushSoftSegment('first sentence.');
      await rig.until(() => rig.injectFrames > 0, 'the first part leaves');
      _answerTyped(rig);
      await pumpEventQueue();
    }
    await _speak(rig, 5);
    final Future<String> ended = rig.session.autoStopped.first;
    await rig.loseTheConnection();
    await ended.timeout(const Duration(seconds: 20));
    await rig.controller.pttUp();
    await rig.spill.flush();
    await rig.idle();
    // The fact is on disk, so a restart in between changes nothing.
    final String kept =
        _manifests(rig).map((File f) => f.readAsStringSync()).join();
    expect(kept.contains('"wordsOnRows":"1"'), cut);
    await rig.comeBackAndRecover();
  });
  await flush(tester);
  expect(find.text(_all), findsOneWidget, reason: 'premise: written out');
  return rig;
}

Iterable<File> _manifests(RecoveredRowRig rig) => rig.tmp
    .listSync(recursive: true)
    .whereType<File>()
    .where((File f) => f.path.endsWith('.json'));

Future<RecoveredRowRig> _open(WidgetTester tester) async {
  late RecoveredRowRig rig;
  await tester.runAsync(() async => rig = await RecoveredRowRig.open());
  await mountChat(tester, rig);
  rig.transport.finalText = _all;
  return rig;
}

/// The computer answers the last frame: typed.
void _answerTyped(RecoveredRowRig rig) {
  final Map<Object?, Object?> f =
      rig.transport.emittedWhere(FlowMicEvents.injectRequest).last.data!
          as Map<Object?, Object?>;
  rig.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
    'ok': true,
    'mode': 'injected',
    'request_id': f['request_id'],
    'entry_id': f['entry_id'],
  });
}

Future<void> _close(WidgetTester tester, RecoveredRowRig rig) async {
  await tester.pumpWidget(const SizedBox());
  await tester.runAsync(rig.close);
}

void main() {
  final AppStrings s = AppStrings.of(AppLocale.zh);
  Finder pill(String word) => find.descendant(
    of: find.byType(StatusPill),
    matching: find.textContaining(word),
  );

  testWidgets('🔴 part of it was typed already: no 「not sent」, no button, '
      'nothing typed twice', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _run(tester, cut: true);
    expect(_sendButtons(), findsNothing);
    expect(pill(s.statusUnsent), findsNothing);
    expect(pill(s.recordOnly), findsOneWidget);
    expect(rig.injectFrames, 1);
    await _close(tester, rig);
  });

  testWidgets('nothing of it had left the phone: the row says so and can be '
      'sent', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _run(tester, cut: false);
    expect(_sendButtons(), findsOneWidget);
    expect(pill(s.statusUnsent), findsOneWidget);
    expect(rig.injectFrames, 0);
    await _close(tester, rig);
  });

  testWidgets('🔴 spoken in translate mode: the button comes with the '
      'translation, not before it', (WidgetTester tester) async {
    late RecoveredRowRig rig;
    await tester.runAsync(() async => rig = await RecoveredRowRig.open());
    rig.controller.setMode(FlowMode.translate);
    await mountChat(tester, rig);
    rig.transport.finalText = 'as spoken';
    await tester.runAsync(rig.speakAndLoseTheConnection);
    await tester.runAsync(rig.comeBackAndRecover);
    await flush(tester);
    expect(find.text('as spoken'), findsOneWidget, reason: 'premise');
    expect(_sendButtons(), findsNothing);

    final Map<Object?, Object?> asked =
        rig.transport.emittedWhere(FlowMicEvents.composeStart).last.data!
            as Map<Object?, Object?>;
    await tester.runAsync(() async {
      rig.transport.pushIncoming(FlowMicEvents.composeDone, <String, Object?>{
        'request_id': asked['request_id'],
        'output_text': 'translated',
      });
      await pumpEventQueue();
    });
    await flush(tester);
    await tester.runAsync(() async {
      await tester.tap(_sendButtons());
      await rig.until(() => rig.injectFrames > 0, 'the frame leaves');
    });
    final Map<Object?, Object?> sent =
        rig.transport.emittedWhere(FlowMicEvents.injectRequest).single.data!
            as Map<Object?, Object?>;
    expect(sent['text'], 'translated');
    await _close(tester, rig);
  });

  // From here on: the other ways a second writing of the same recording comes
  // about. In each of them at most ONE row may offer to send any given words.

  testWidgets('🔴 a recording made by 0.5.13 does not say what was chosen: '
      '「record only」, no button', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _open(tester);
    await tester.runAsync(() async {
      await rig.speakAndLoseTheConnection();
      int changed = 0;
      for (final File f in _manifests(rig)) {
        final String was = f.readAsStringSync();
        final String now = was.replaceAll(RegExp('"delivery":"inject",?'), '');
        if (now != was) changed++;
        f.writeAsStringSync(now);
      }
      expect(changed, greaterThan(0), reason: 'premise: the note was there');
      await rig.comeBackAndRecover();
    });
    await flush(tester);
    expect(find.text(_all), findsOneWidget, reason: 'premise: written out');
    expect(_sendButtons(), findsNothing);
    expect(pill(s.statusUnsent), findsNothing);
    expect(pill(s.recordOnly), findsOneWidget);
    await _close(tester, rig);
  });

  testWidgets('🔴 the sentence was cut out and typed after the release, then '
      'the line went: no button', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _open(tester);
    await tester.runAsync(() async {
      rig.transport.holdTerminalFinal = true;
      await rig.controller.pttDown();
      await _speak(rig, 10);
      await rig.controller.pttUp();
      await rig.spill.flush(); // the recording's file is closed
      rig.transport.pushSoftSegment('first sentence.');
      await rig.until(() => rig.injectFrames > 0, 'the first part leaves');
      _answerTyped(rig);
      await pumpEventQueue();
      rig.transport.holdTerminalFinal = false;
      await rig.loseTheConnection();
      await rig.spill.flush();
      await rig.idle();
      // What 30 s do on a phone: the file stops saying that the press's own
      // last words are about to come.
      int held = 0;
      for (final File f in _manifests(rig)) {
        final String was = f.readAsStringSync();
        final String now = was.replaceAll(
            RegExp(r'"liveSettlePendingAtMs":\d+'), '"liveSettlePendingAtMs":1');
        if (now != was) held++;
        f.writeAsStringSync(now);
      }
      expect(held, 1, reason: 'premise: it was let go, not cut');
      await rig.comeBackAndRecover();
    });
    await flush(tester);
    expect(find.text(_all), findsOneWidget, reason: 'premise: written out');
    expect(_sendButtons(), findsNothing);
    expect(pill(s.statusUnsent), findsNothing);
    expect(rig.injectFrames, 1);
    await _close(tester, rig);
  });

  testWidgets('🔴 a new press takes the line from a recovery that had written '
      'one sentence: written out whole later, and only that one sentence can '
      'be sent', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _open(tester);
    await tester.runAsync(() async {
      await rig.speakAndLoseTheConnection();
      rig.transport.holdTerminalFinal = true;
      final int before = rig.transport.starts.length;
      rig.transport.pushStatus(SocketStatus.connected);
      rig.session.noteRoomJoined(atHomeNode: true);
      await pumpEventQueue();
      rig.session.articles.attempts.liveSettled();
      unawaited(rig.controller.backfill.sweep(sourceLang: 'zh'));
      await rig.until(() => rig.transport.starts.length > before, 'it opens');
      rig.transport.pushSoftSegment('first sentence.');
      await rig.until(() => rig.timeline.entries.isNotEmpty, 'its first row');
      rig.transport.holdTerminalFinal = false;
      rig.transport.finalText = 'the next thing said';
      await rig.controller.pttDown();
      await _speak(rig, 5);
      await rig.controller.pttUp();
      await rig.until(() => rig.injectFrames > 0, 'the new press is sent');
      rig.transport.finalText = _all;
      await rig.idle();
      await rig.controller.backfill.sweep(sourceLang: 'zh');
      await rig.idle();
    });
    await flush(tester);
    expect(find.text('first sentence.'), findsOneWidget, reason: 'premise');
    expect(find.text(_all), findsOneWidget, reason: 'premise: written out');
    expect(_sendButtons(), findsOneWidget);
    expect(_buttonOn('first sentence.'), findsOneWidget,
        reason: 'that sentence can be sent, not the whole');
    expect(rig.injectFrames, 1);
    await _close(tester, rig);
  });

  testWidgets('🔴 the last words of an earlier press come after the next one '
      'began, and its recording is written out later: one of the two rows can '
      'be sent, not both', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _open(tester);
    await tester.runAsync(() async {
      rig.transport.holdTerminalFinal = true;
      await rig.controller.pttDown();
      await _speak(rig, 5);
      final Map<String, Object?> first = rig.transport.starts.last;
      final Future<String> ended = rig.session.autoStopped.first;
      await rig.loseTheConnection();
      await ended.timeout(const Duration(seconds: 20));
      await rig.controller.pttUp();
      await rig.spill.flush();
      await rig.idle();
      rig.transport.pushStatus(SocketStatus.connected);
      rig.session.noteRoomJoined(atHomeNode: true);
      await rig.idle();
      rig.transport.holdTerminalFinal = false;
      rig.transport.finalText = 'the next thing said';
      await rig.controller.pttDown();
      await _speak(rig, 5);
      expect(rig.transport.starts.last['recording_id'],
          isNot(first['recording_id']), reason: 'premise: the next press');
      rig.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
        'text': 'first sentence.',
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 1000,
        'coverage_receipt_version': 1,
        'fed_frames': 3, // not all of it: the recording stays owed
        'seq_gaps': 0,
        'drops': 0,
        'engine_leg_rollovers': 0,
        'ended_normally': true,
        'recording_id': first['recording_id'],
        'attempt_id': first['attempt_id'],
        'range_start_sample': first['range_start_sample'],
        'range_end_sample': first['range_end_sample'],
      });
      await rig.until(() => rig.timeline.entries.isNotEmpty, 'its row');
      await rig.controller.pttUp();
      await rig.until(() => rig.injectFrames > 0, 'the next press is sent');
      rig.transport.finalText = _all;
      await rig.idle();
      await rig.controller.backfill.sweep(sourceLang: 'zh');
      await rig.idle();
    });
    await flush(tester);
    expect(find.text('first sentence.'), findsOneWidget, reason: 'premise');
    expect(find.text(_all), findsOneWidget, reason: 'premise: written out');
    expect(_sendButtons(), findsOneWidget);
    expect(_buttonOn('first sentence.'), findsOneWidget);
    expect(rig.injectFrames, 1);
    await _close(tester, rig);
  });
}
