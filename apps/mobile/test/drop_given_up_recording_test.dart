// A press this phone has given up (the line stayed away past the 3 s), seen from
// both ends at once: the person is told once, the recording the relay still holds
// is thrown away once, and neither of the two reaches the next press. And the
// recordings that are not this phone's to close: a recovery pass has its own end.
//
// SPEC-REF: docs/rebuild/08-MOBILE-SPEC.md §2 (NR-480).

import 'dart:async';

import 'package:flowmic/src/audio/local_stop_reasons.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/ptt/ptt_session.dart' show PttSessionBackfill, PttSessionResume;
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';

void _rig(String name, Future<void> Function(DropRig d, List<String> said) body) {
  testWidgets(name, (WidgetTester tester) async {
    await tester.runAsync(() async {
      final DropRig d = await DropRig.open();
      final List<String> said = <String>[];
      d.r.session.autoStopped.listen(said.add);
      await body(d, said);
      await d.dispose();
    });
  });
}

/// One second spoken, the line gone, let go, and the 3 s over.
Future<void> _givenUp(DropRig d) async {
  expect(await d.r.controller.pttDown(), isTrue);
  await d.feed(1000);
  d.relay.holdDial = Completer<void>();
  d.relay.drop();
  await d.feed(400);
  await d.r.controller.pttUp();
  await d.until(() => d.r.session.fsm.session == SessionState.disconnected);
  await d.settle(100);
}

void _lineBack(DropRig d) {
  d.relay.holdDial!.complete();
  d.relay.holdDial = null;
  d.dialNow();
}

/// The next press, spoken and let go, typed whole.
Future<void> _nextPress(DropRig d, {Future<void> Function()? whileHeld}) async {
  expect(await d.r.controller.pttDown(), isTrue);
  await d.feed(600);
  await whileHeld?.call();
  await d.feed(400);
  await d.r.controller.pttUp();
  await d.until(() => d.typed.isNotEmpty);
  expect(d.typed, <String>['heard 5 pieces'], reason: d.relay.wire.join(' '));
}

void main() {
  _rig('said once, thrown away once, and the next press is typed whole', (
    DropRig d,
    List<String> said,
  ) async {
    await _givenUp(d);
    expect(said, <String>[kLocalStopReasonReleasedLineLostWaiting]);
    expect(d.relay.discarded, 0, reason: 'nobody to tell yet');
    _lineBack(d);
    await d.until(() => d.relay.wire.contains('rejoin answered'));
    await d.settle(100);
    expect(d.relay.discarded, 1, reason: d.relay.wire.join(' '));
    expect(d.relay.open, isFalse);
    expect(d.relay.wire.last, 'discard', reason: 'its sound is not sent after it');
    await _nextPress(d);
    // A second drop: the one that was given up is not told again.
    d.relay.drop();
    d.dialNow();
    await d.until(() => d.relay.wire.where((String w) => w == 'rejoin answered').length == 2);
    await d.settle(100);
    expect(d.relay.discarded, 1, reason: d.relay.wire.join(' '));
    expect(said, hasLength(1));
  });

  _rig('the next press is quicker than the answer: that recording is not thrown away', (
    DropRig d,
    List<String> said,
  ) async {
    await _givenUp(d);
    d.relay.holdRejoin = Completer<void>(); // the relay has let us in, no answer yet
    _lineBack(d);
    await d.until(() => d.relay.wire.contains('rejoin asked'));
    await _nextPress(d, whileHeld: () async {
      d.relay.holdRejoin!.complete();
      d.relay.holdRejoin = null;
      await d.until(() => d.relay.wire.contains('rejoin answered'));
      await d.settle(100);
    });
    expect(d.relay.discarded, 0, reason: 'the new start replaced the old recording');
    expect(said, <String>[kLocalStopReasonReleasedLineLostWaiting]);
  });

  _rig('swiped away while the answer is pending, pressed again: nothing of the new '
      'press waits for an answer about the old one', (
    DropRig d,
    List<String> said,
  ) async {
    expect(await d.r.controller.pttDown(), isTrue);
    await d.feed(1000);
    d.relay.holdRejoin = Completer<void>();
    d.relay.drop();
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin asked'));
    await d.r.controller.pttCancel();
    await _nextPress(d, whileHeld: () async {
      d.relay.holdRejoin!.complete();
      d.relay.holdRejoin = null;
      await d.until(() => d.relay.wire.contains('rejoin answered'));
      await d.settle(100);
    });
    expect(d.relay.discarded, 1, reason: d.relay.wire.join(' '));
    expect(said, isEmpty);
  });

  _rig('the app was closed in mid-press and is opened again: thrown away as well', (
    DropRig d,
    List<String> said,
  ) async {
    await _givenUp(d);
    await d.r.session.reconnect.stop();
    d.relay.holdDial = null;
    expect(
      await d.r.session.resumePairing(const MobileSession(
        endpoint: 'ws://x',
        token: kDropToken,
        pcId: 'pc-1',
        pcName: 'Test PC',
      )),
      isTrue,
    );
    expect(d.relay.discarded, 1, reason: d.relay.wire.join(' '));
    await _nextPress(d);
    expect(d.relay.discarded, 1);
  });

  /// A recovery pass that has the session, all of its sound sent.
  Future<void> recovering(DropRig d) async {
    expect(d.r.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh').ok, isTrue);
    d.r.session.fsm.onPttUp(armNet: false);
    expect(d.relay.open, isTrue, reason: 'positive control');
  }

  bool closed(DropRig d) =>
      d.relay.wire.any((String w) => w.contains('audio:stop') || w.contains('discard'));

  _rig('a recovery pass the line came back to is not closed for it', (
    DropRig d,
    List<String> said,
  ) async {
    await recovering(d);
    d.relay.drop();
    d.dialNow();
    await d.until(() => d.relay.wire.contains('rejoin answered'));
    await d.settle(100);
    expect(d.r.session.fsm.session, SessionState.processing, reason: 'positive control');
    expect(closed(d), isFalse, reason: d.relay.wire.join(' '));
  });

  _rig('nor thrown away when the line stayed away past the 3 s', (
    DropRig d,
    List<String> said,
  ) async {
    await recovering(d);
    d.relay.holdDial = Completer<void>();
    d.relay.drop();
    await d.until(() => d.r.session.fsm.session == SessionState.disconnected);
    _lineBack(d);
    await d.until(() => d.relay.wire.contains('rejoin answered'));
    await d.settle(100);
    expect(d.r.session.fsm.session, SessionState.idle, reason: 'positive control');
    expect(closed(d), isFalse, reason: d.relay.wire.join(' '));
  });
}
