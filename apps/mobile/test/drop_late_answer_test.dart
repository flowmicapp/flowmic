// The line is back, but the relay's answer to the rejoin is late or lost while the
// relay has already let this phone in - and what the relay still holds for a press
// this phone has given up. Found against a real relay on a slow line.
//
// SPEC-REF: docs/rebuild/08-MOBILE-SPEC.md §2 (NR-480, NR-479 blocks).

import 'dart:async';

import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';

void _late(String name, Future<void> Function(DropRig d) body) {
  for (final bool journal in <bool>[true, false]) {
    testWidgets('$name (recording kept on the phone: $journal)', (
      WidgetTester tester,
    ) async {
      await tester.runAsync(() async {
        final DropRig d = await DropRig.open(journal: journal);
        expect(await d.r.controller.pttDown(), isTrue);
        await d.feed(1000);
        expect(d.relay.heard.length, 5, reason: 'positive control');
        await body(d);
        await d.dispose();
      });
    });
  }
}

/// Dropped, one second spoken into the drop, dialled again, let in; no answer yet.
Future<void> _letInUnanswered(DropRig d) async {
  d.relay.letInBeforeAnswer = true;
  d.relay.holdRejoin = Completer<void>();
  d.relay.drop();
  await d.feed(1000);
  d.dialNow();
  await d.until(() => d.relay.wire.contains('rejoin asked'));
}

/// The 5 s of the ask are over (`_emitMobileReconnect`).
Future<void> _askGivenUp(DropRig d) async {
  final Completer<void> ask = d.relay.holdRejoin!;
  d.relay.holdRejoin = null;
  ask.completeError(TimeoutException('ack timeout'));
  await d.settle();
}

/// The pieces in the order in which each was first heard.
List<int> _firstHeard(DropRig d) => <String>{
      for (final String w in d.relay.wire)
        if (w.startsWith('chunk')) w.substring(5),
    }.map(int.parse).toList();

void main() {
  _late('let go, let in, the first answer is lost', (DropRig d) async {
    await _letInUnanswered(d);
    await d.r.controller.pttUp();
    await _askGivenUp(d);
    await d.until(() => d.typed.isNotEmpty);
    expect(d.typed, <String>['heard 10 pieces'], reason: d.relay.wire.join(' '));
  });

  _late('swiped away, then let in, the first answer is lost', (DropRig d) async {
    d.relay.letInBeforeAnswer = true;
    d.relay.holdRejoin = Completer<void>();
    d.relay.drop();
    await d.r.controller.pttCancel();
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin asked'));
    await _askGivenUp(d);
    await d.until(() => !d.relay.open);
    expect(d.relay.open, isFalse, reason: d.relay.wire.join(' '));
    expect(d.typed, isEmpty);
  });

  _late('let go, back after the 3 s: the relay is told it is over', (
    DropRig d,
  ) async {
    d.relay.holdDial = Completer<void>();
    d.relay.drop();
    await d.feed(1000);
    await d.r.controller.pttUp();
    await d.until(() => d.r.session.fsm.session == SessionState.disconnected);
    d.relay.holdDial!.complete();
    d.relay.holdDial = null;
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin answered'));
    await d.settle(200);
    expect(d.relay.open, isFalse, reason: d.relay.wire.join(' '));
  });

  _late('still speaking when the line returns: the sound arrives in order', (
    DropRig d,
  ) async {
    await _letInUnanswered(d);
    await d.feed(400);
    d.relay.holdRejoin!.complete();
    await d.until(() => d.relay.heard.length >= 12);
    expect(_firstHeard(d), <int>[for (int i = 0; i < 12; i++) i]);
    await d.r.controller.pttUp();
    await d.until(() => d.typed.isNotEmpty);
    expect(d.typed, <String>['heard 12 pieces']);
  });

  // Between an answer that never came and the next ask nothing is 「pending」 any
  // more, and the relay has let us in: what is sent then really is heard. It is
  // whole because a press still held is re-sent from the ring on no answer too.
  _late('the first answer is lost, still speaking, let go before the second ask', (
    DropRig d,
  ) async {
    await _letInUnanswered(d);
    await _askGivenUp(d);
    await d.feed(400);
    await d.r.controller.pttUp();
    await d.until(() => d.typed.isNotEmpty);
    expect(d.typed, <String>['heard 12 pieces'], reason: d.relay.wire.join(' '));
    expect(_firstHeard(d), <int>[for (int i = 0; i < 12; i++) i]);
  });
}
