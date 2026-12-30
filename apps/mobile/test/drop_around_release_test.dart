// NR-479 / NR-480 - the line drops for a moment and the button is let go (or the
// press is swiped away) around it. The session, on the real chain.
//
// SPEC-REF: docs/rebuild/08-MOBILE-SPEC.md §2 (NR-480, NR-479 blocks);
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §3.2.
//
// What a person got before, per case, is in the `reason:` lines. The screen half
// is drop_around_release_screen_test.dart.

import 'dart:async';

import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';

/// The whole press: one second heard, one second spoken into the drop.
const String kWhole = 'heard 10 pieces';

void _drops(
  String name,
  Future<void> Function(DropRig d) body, {
  Duration net = const Duration(seconds: 15),
}) {
  for (final bool journal in <bool>[true, false]) {
    testWidgets('$name (recording kept on the phone: $journal)', (
      WidgetTester tester,
    ) async {
      await tester.runAsync(() async {
        final DropRig d = await DropRig.open(
          journal: journal,
          processingTimeout: net,
        );
        expect(await d.r.controller.pttDown(), isTrue);
        await d.feed(1000);
        expect(
          d.relay.heard.length,
          5,
          reason: 'positive control: the relay hears this phone',
        );
        await body(d);
        await d.dispose();
      });
    });
  }
}

SessionState _session(DropRig d) => d.r.session.fsm.session;

Future<void> _wholeSentenceTyped(DropRig d) async {
  await d.until(() => d.typed.isNotEmpty);
  expect(d.typed, <String>[kWhole], reason: d.relay.wire.join(' '));
  expect(_session(d), isNot(SessionState.recording));
  await d.until(() => sessionAcceptsPttDown(_session(d)));
  expect(await d.r.controller.pttDown(), isTrue, reason: 'the next press');
  expect(d.r.recorder.started, isTrue);
  await d.r.controller.pttCancel();
}

void main() {
  _drops('control: let go after the sound was re-sent', (DropRig d) async {
    d.relay.drop();
    await d.feed(1000);
    d.dialNow();
    await d.until(() => d.relay.heard.length == 10);
    await d.r.controller.pttUp();
    await _wholeSentenceTyped(d);
  });

  _drops('let go before the phone starts to dial', (DropRig d) async {
    d.relay.drop();
    await d.feed(1000);
    await d.r.controller.pttUp();
    expect(_session(d), SessionState.processing);
    d.dialNow();
    await _wholeSentenceTyped(d);
  });

  _drops('let go while the phone is dialling', (DropRig d) async {
    d.relay.holdDial = Completer<void>();
    d.relay.drop();
    await d.feed(1000);
    d.dialNow();
    await d.until(() => d.relay.wire.contains('dialling'));
    await d.r.controller.pttUp();
    d.relay.holdDial!.complete();
    await d.settle();
    expect(
      _session(d),
      isNot(SessionState.recording),
      reason:
          'the phone said "recording" with its microphone closed, and took '
          'no further press',
    );
    await _wholeSentenceTyped(d);
  });

  for (final bool letIn in <bool>[true, false]) {
    _drops('let go between the rejoin and its answer, let in already: $letIn', (
      DropRig d,
    ) async {
      d.relay.letInBeforeAnswer = letIn;
      d.relay.holdRejoin = Completer<void>();
      d.relay.drop();
      await d.feed(1000);
      d.dialNow();
      await d.until(() => d.relay.wire.contains('rejoin asked'));
      await d.r.controller.pttUp();
      await d.settle();
      expect(
        d.relay.wire.where((String w) => w.endsWith('audio:stop')),
        isEmpty,
        reason:
            'the stop went out in front of the missing sound: half a '
            'sentence was typed as if it were the whole one',
      );
      d.relay.holdRejoin!.complete();
      await _wholeSentenceTyped(d);
      final int stop = d.relay.wire.indexOf('audio:stop');
      expect(
        stop,
        greaterThan(d.relay.wire.lastIndexOf('chunk9')),
        reason: 'sound first, then the stop: ${d.relay.wire.join(' ')}',
      );
    });
  }

  _drops('the stop left just before the drop was noticed', (DropRig d) async {
    d.relay.deadFrom(<int>{0, 1, 2, 3, 4});
    await d.feed(1000);
    await d.r.controller.pttUp();
    expect(d.relay.wire.last, 'LOST:audio:stop');
    d.relay.drop();
    d.dialNow();
    await _wholeSentenceTyped(d);
  });

  _drops('a second drop while the first rejoin is still unanswered', (
    DropRig d,
  ) async {
    d.relay.holdRejoin = Completer<void>();
    d.relay.drop();
    await d.feed(1000);
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin asked'));
    await d.r.controller.pttUp();
    d.relay.drop();
    await d.settle();
    d.relay.holdRejoin = null;
    d.dialNow();
    await _wholeSentenceTyped(d);
  });

  _drops('the second socket is up before the first ask has given up', (
    DropRig d,
  ) async {
    d.relay.holdRejoin = Completer<void>();
    d.relay.askSurvivesRedial = true;
    d.relay.drop();
    await d.feed(1000);
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin asked'));
    await d.r.controller.pttUp();
    final Completer<void> first = d.relay.holdRejoin!;
    d.relay.holdRejoin = null;
    d.relay.drop();
    d.dialNow();
    await d.settle();
    first.complete();
    await d.settle(300);
    expect(
      d.relay.wire.where((String w) => w == 'rejoin asked'),
      hasLength(2),
      reason: 'the new socket is asked for at once, not at the next re-check',
    );
    await _wholeSentenceTyped(d);
  });

  _drops('the answer to the rejoin is lost', (DropRig d) async {
    d.relay.loseAcks = 1;
    d.relay.drop();
    await d.feed(1000);
    d.dialNow();
    await d.until(() => d.relay.wire.contains('ack lost'));
    await d.r.controller.pttUp();
    await _wholeSentenceTyped(d);
  });

  _drops(
    'the relay never answers the stop: the 15 s limit ends it',
    (DropRig d) async {
      d.relay.answersStop = false;
      d.relay.drop();
      await d.feed(1000);
      await d.r.controller.pttUp();
      d.dialNow();
      await d.until(() => d.relay.wire.contains('audio:stop'));
      expect(_session(d), SessionState.processing);
      await d.until(() => _session(d) == SessionState.idle);
      expect(d.r.controller.sttStalled?.reason, SttStallReason.timeout);
      expect(d.r.controller.canPtt, isTrue);
    },
    net: const Duration(milliseconds: 1200),
  );

  _drops(
    'the rejoin is refused: the 15 s limit ends it',
    (DropRig d) async {
      d.relay.refusals.add(<String, Object?>{'error': 'PC_BUSY'});
      d.relay.drop();
      await d.feed(1000);
      await d.r.controller.pttUp();
      d.dialNow();
      await d.until(() => _session(d) == SessionState.idle);
      expect(d.r.controller.sttStalled?.reason, SttStallReason.timeout);
    },
    net: const Duration(milliseconds: 1200),
  );

  for (final String when in <String>[
    'before the phone starts to dial',
    'while the phone is dialling',
    'between the rejoin and its answer',
  ]) {
    _drops('swiped away $when', (DropRig d) async {
      if (when.startsWith('while')) d.relay.holdDial = Completer<void>();
      if (when.startsWith('between')) d.relay.holdRejoin = Completer<void>();
      d.relay.drop();
      await d.feed(1000);
      if (when.startsWith('before')) await d.r.controller.pttCancel();
      d.dialNow();
      await d.settle();
      if (!when.startsWith('before')) await d.r.controller.pttCancel();
      d.relay.holdDial?.complete();
      d.relay.holdRejoin?.complete();
      await d.until(() => d.relay.wire.contains('rejoin answered'));
      await d.settle(200);
      expect(
        _session(d),
        SessionState.idle,
        reason: 'the press was thrown away; the phone went back to recording',
      );
      expect(
        d.relay.open,
        isFalse,
        reason:
            'the relay still held the thrown-away press, and the computer '
            'went on showing it: ${d.relay.wire.join(' ')}',
      );
      expect(d.relay.discarded, 1);
      expect(d.typed, isEmpty);
      expect(d.r.controller.sttStalled, isNull);
      expect(await d.r.controller.pttDown(), isTrue, reason: 'the next press');
      expect(d.relay.open, isTrue);
      await d.r.controller.pttCancel();
    });
  }

  _drops('swiped away, then the line flaps again before it is back', (
    DropRig d,
  ) async {
    d.relay.drop();
    await d.r.controller.pttCancel();
    d.relay.pushStatus(SocketStatus.connecting);
    d.relay.pushStatus(SocketStatus.error);
    d.dialNow();
    await d.until(() => _session(d) == SessionState.idle);
    expect(await d.r.controller.pttDown(), isTrue);
    await d.r.controller.pttCancel();
  });

  _drops('no answer about a recording: nothing is discarded', (
    DropRig d,
  ) async {
    // The swipe-up reached the relay; a later drop must not throw anything away.
    await d.r.controller.pttCancel();
    expect(d.relay.discarded, 1);
    d.relay.drop();
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin answered'));
    await d.settle();
    expect(d.relay.wire.where((String w) => w == 'discard').length, 1);
  });
}
