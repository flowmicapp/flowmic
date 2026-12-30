// NR-362 — the last words of a press reach the phone late, when a recovery of
// the same recording is on the line or has just finished. Both put the same
// words on a row; only one of the two may offer to send them (doc 15 §2.8).
//
// REVERSE CONTROL (seen red): without `recoveryOffersWordsOf` and the marking
// in `noteWordsOnRows` both rows are kept unsent, in the first two cases.
//
// The last two cases are the other direction: words must not end up on the page
// with no button on any row. REVERSE CONTROL (seen red): `sendable` ignored in
// `noteWordsOnRows`, so that any row silences the others.

import 'dart:async';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart';
import 'support/recovered_row_rig.dart';

Future<RecoveredRowRig> _open() async {
  final RecoveredRowRig rig = await RecoveredRowRig.open();
  addTearDown(rig.close);
  rig.transport.holdTerminalFinal = true;
  return rig;
}

/// The connection is back and the recovery of the whole recording is on the
/// line; its own terminal final is held when [hold].
Future<void> _openRecovery(RecoveredRowRig rig, {required bool hold}) async {
  rig.transport.holdTerminalFinal = hold;
  rig.transport.pushStatus(SocketStatus.connected);
  rig.session.noteRoomJoined(atHomeNode: true);
  await rig.idle();
  rig.session.articles.attempts.liveSettled();
  final int stops = _stops(rig);
  final int rows = rig.timeline.entries.length;
  unawaited(rig.controller.backfill.sweep(sourceLang: 'zh'));
  await rig.until(() => rig.recoveries.isNotEmpty, 'the recovery opens');
  await rig.until(() => _stops(rig) > stops, 'all of it is on the line');
  if (hold) return;
  await rig.until(() => rig.timeline.entries.length > rows, 'its row');
  await rig.idle();
}

int _stops(RecoveredRowRig rig) =>
    rig.transport.emittedWhere(FlowMicEvents.audioStop).length;

/// The last words of [press] arrive now, with that press's own receipt.
Future<void> _lateWords(
    RecoveredRowRig rig, Map<String, Object?> press, String text) async {
  final int before = rig.timeline.entries.length;
  rig.transport.pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
    'text': text,
    'confidence': 0.9,
    'language': 'zh',
    'segment_idx': 0,
    'is_segment': false,
    'duration_ms': 1000,
    'coverage_receipt_version': 1,
    'fed_frames': 5,
    'seq_gaps': 0,
    'drops': 0,
    'engine_leg_rollovers': 0,
    'ended_normally': true,
    'recording_id': press['recording_id'],
    'attempt_id': press['attempt_id'],
    'range_start_sample': press['range_start_sample'],
    'range_end_sample': press['range_end_sample'],
  });
  await rig.until(() => rig.timeline.entries.length > before, 'the late row');
}

/// The words of the rows that can be sent.
List<String> _offered(RecoveredRowRig rig) => <String>[
      for (final TimelineEntry e in rig.timeline.entries)
        if (e.keptUnsent) e.outputText,
    ];

void main() {
  for (final bool during in <bool>[true, false]) {
    test('🔴 they arrive ${during ? 'while the recovery is on the line' : 'after it finished'}: '
        'one row can be sent, not two', () async {
      final RecoveredRowRig rig = await _open();
      rig.transport.finalText = 'all the words.';
      await rig.speakAndLoseTheConnection();
      final Map<String, Object?> press = rig.transport.starts.last;
      await _openRecovery(rig, hold: during);
      await _lateWords(rig, press, 'all the words.');
      rig.transport.releaseTerminalFinal();
      await rig.until(() => rig.timeline.entries.length == 2, 'both rows');
      await rig.idle();
      expect(_offered(rig), hasLength(1));
      expect(rig.injectFrames, 0);
    });
  }

  test('🔴 the recovery already offers its first sentence: the late row offers '
      'nothing, and the rest of the recovery still does', () async {
    final RecoveredRowRig rig = await _open();
    rig.transport.finalText = 'second sentence.';
    await rig.speakAndLoseTheConnection();
    final Map<String, Object?> press = rig.transport.starts.last;
    await _openRecovery(rig, hold: true);
    rig.transport.pushSoftSegment('first sentence.');
    await rig.until(() => rig.timeline.entries.length == 1, 'its first row');
    await _lateWords(rig, press, 'first sentence. second sentence.');
    rig.transport.releaseTerminalFinal();
    await rig.until(() => rig.timeline.entries.length == 3, 'all rows');
    await rig.idle();
    expect(_offered(rig),
        unorderedEquals(<String>['first sentence.', 'second sentence.']));
    expect(rig.injectFrames, 0);
  });

  test('🔴 the first sentence was typed, so the recovery offers nothing: the '
      'late rest can be sent', () async {
    final RecoveredRowRig rig = await _open();
    rig.transport.finalText = 'first sentence. second sentence.';
    await rig.controller.pttDown();
    await _speak(rig);
    rig.transport.pushSoftSegment('first sentence.');
    await rig.until(() => rig.injectFrames > 0, 'the first part leaves');
    // Answered, or the outbox rightly sends the same frame again on return.
    final Map<Object?, Object?> sent =
        rig.transport.emittedWhere(FlowMicEvents.injectRequest).single.data!
            as Map<Object?, Object?>;
    rig.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'injected',
      'request_id': sent['request_id'],
      'entry_id': sent['entry_id'],
    });
    await _speak(rig);
    final Future<String> ended = rig.session.autoStopped.first;
    await rig.loseTheConnection();
    await ended.timeout(const Duration(seconds: 20));
    await rig.controller.pttUp();
    await rig.spill.flush();
    await rig.idle();
    final Map<String, Object?> press = rig.transport.starts.last;
    await _openRecovery(rig, hold: false);
    expect(_offered(rig), isEmpty, reason: 'premise: the whole text does not');
    await _lateWords(rig, press, 'second sentence.');
    await rig.idle();
    expect(_offered(rig), <String>['second sentence.']);
    expect(rig.injectFrames, 1);
  });
}

Future<void> _speak(RecoveredRowRig rig) async {
  for (int i = 0; i < 5; i++) {
    rig.recorder.feed(makePcm(6400));
    await Future<void>.delayed(const Duration(milliseconds: 2));
  }
}
