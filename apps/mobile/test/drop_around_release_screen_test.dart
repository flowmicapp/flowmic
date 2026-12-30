// NR-478 / NR-479 / NR-480 - what the PERSON sees and can do: the talk screen and
// the floating button's card, driven with a real finger on the real button. The
// session half, case by case: drop_around_release_test.dart and
// notice_before_sentence_test.dart.

import 'dart:async';

import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/ui/ptt_bar.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_screen.dart';

void main() {
  dropScreen('let go while the phone is dialling: the button leaves "recording", '
      'the whole sentence is on the screen and goes to the computer', (DropScreen s) async {
    final TestGesture g = await s.hold();
    expect(s.bar, PttVisual.recording);
    await s.d.feed(1000);
    s.d.relay.holdDial = Completer<void>();
    s.d.relay.drop();
    await s.d.feed(1000);
    s.d.dialNow();
    await s.until(() => s.d.relay.wire.contains('dialling'));
    await g.up();
    await s.pump();
    s.d.relay.flush = const Duration(milliseconds: 400);
    s.d.relay.holdDial!.complete();
    await s.until(() => s.d.relay.wire.contains('audio:stop'));
    expect(s.bar, PttVisual.processing);
    await s.until(() => s.d.typed.isNotEmpty);
    expect(s.d.typed, <String>['heard 10 pieces']);
    expect(find.textContaining('heard 10 pieces'), findsOneWidget);
    await s.nextPressWorks();
  });

  dropScreen('swiped away while the phone is dialling: the button is ready again',
      (DropScreen s) async {
    final TestGesture g = await s.hold();
    await s.d.feed(1000);
    s.d.relay.holdDial = Completer<void>();
    s.d.relay.drop();
    s.d.dialNow();
    await s.until(() => s.d.relay.wire.contains('dialling'));
    await g.moveBy(const Offset(0, -200));
    await g.up();
    await s.pump();
    s.d.relay.holdDial!.complete();
    await s.until(() => s.d.relay.wire.contains('rejoin answered'));
    expect(s.bar, PttVisual.idle);
    expect(s.d.relay.discarded, 1);
    await s.nextPressWorks();
    expect(s.d.typed, isEmpty);
  });

  dropScreen('let go before the relay has answered: the whole sentence, not half of it',
      (DropScreen s) async {
    final TestGesture g = await s.hold();
    await s.d.feed(1000);
    s.d.relay.holdRejoin = Completer<void>();
    s.d.relay.drop();
    await s.d.feed(1000);
    s.d.dialNow();
    await s.until(() => s.d.relay.wire.contains('rejoin asked'));
    await g.up();
    await s.pump(200);
    expect(s.bar, PttVisual.processing);
    s.d.relay.holdRejoin!.complete();
    await s.until(() => s.d.typed.isNotEmpty);
    expect(s.d.typed, <String>['heard 10 pieces']);
    expect(find.textContaining('heard 5 pieces'), findsNothing);
    await s.nextPressWorks();
  });

  dropScreen('a long recording stopped while the line is away: the screen does not go '
      'back to "recording" when the line returns', (DropScreen s) async {
    await s.d.r.begin();
    await s.d.feed(1000);
    await s.pump();
    expect(s.bar, PttVisual.recording, reason: 'positive control');
    s.d.relay.drop();
    await s.d.feed(1000);
    await s.d.r.controller.pttUp();
    s.d.dialNow();
    await s.until(() => s.d.relay.wire.contains('rejoin answered'));
    expect(s.bar, PttVisual.idle);
    expect(s.d.r.recorder.started, isFalse);
    await s.nextPressWorks();
  });

  dropScreen('the notice first: shown, the button stays closed, both sentences go to '
      'the computer', (DropScreen s) async {
    s.d.relay.answersStop = false;
    final TestGesture g = await s.hold();
    await s.d.feed(1000);
    await g.up();
    await s.pump();
    expect(s.notice, findsNothing, reason: 'positive control for the finder');
    await s.error();
    await s.pump();
    expect(s.notice, findsOneWidget);
    expect(s.bar, PttVisual.processing);
    // He presses again, as the person who reported it did.
    final TestGesture early = await s.hold();
    expect(s.bar, PttVisual.processing);
    expect(s.d.relay.starts.length, 1);
    await early.up();
    await s.pump();
    await s.sentence('The first sentence.');
    await s.pump();
    expect(find.textContaining('The first sentence.'), findsOneWidget);
    expect(s.notice, findsOneWidget, reason: 'the notice outlives the sentence');
    await s.until(() => s.d.r.controller.canPtt);
    final TestGesture second = await s.hold();
    expect(s.bar, PttVisual.recording);
    await s.d.feed(1000);
    await second.up();
    await s.pump();
    await s.sentence('The second one.');
    await s.pump();
    expect(s.d.typed, <String>['The first sentence.', 'The second one.']);
    expect(s.d.rows.map((String r) => r.split(' / ').last), everyElement('inject'),
        reason: 'no "record only" row');
  });

  dropScreen('floating button: a drop around the release ends in the sentence, not in '
      '"recording"', (DropScreen s) async {
    expect(await s.surface.enter(), isTrue);
    s.bubble.press();
    await s.until(() => s.d.r.controller.isRecording);
    await s.d.feed(1000);
    await s.pump();
    expect(s.bubble.shown.phase, FloatRenderPhase.recording);
    s.d.relay.holdDial = Completer<void>();
    s.d.relay.drop();
    await s.d.feed(1000);
    s.d.dialNow();
    await s.until(() => s.d.relay.wire.contains('dialling'));
    s.bubble.release();
    await s.pump();
    final int from = s.bubble.renders.length;
    s.d.relay.holdDial!.complete();
    await s.until(() => s.d.typed.isNotEmpty);
    expect(s.d.typed, <String>['heard 10 pieces']);
    expect(
        s.bubble.renders.skip(from).map((FloatRenderState r) => r.phase),
        isNot(contains(FloatRenderPhase.recording)));
    expect(s.bubble.shown.text, 'heard 10 pieces');
    s.bubble.press();
    await s.until(() => s.d.relay.starts.length == 2);
    s.bubble.release();
    await s.pump();
  });

  dropScreen('floating button: the notice is on the card while the sentence is awaited',
      (DropScreen s) async {
    s.d.relay.answersStop = false;
    expect(await s.surface.enter(), isTrue);
    s.bubble.press();
    await s.until(() => s.d.r.controller.isRecording);
    await s.d.feed(1000);
    s.bubble.release();
    await s.pump();
    expect(s.bubble.shown.status, kCardCopy.pttProcessing);
    await s.error();
    await s.pump();
    expect(s.bubble.shown.phase, FloatRenderPhase.working,
        reason: 'the card ended before the sentence did');
    expect(s.bubble.shown.status, kCardCopy.sttStallSegmentNotTranscribed);
    expect(s.bubble.shown.tone, FloatRenderTone.warn);
    s.bubble.press();
    await s.pump(200);
    expect(s.d.relay.starts.length, 1, reason: 'the button is closed while waiting');
    s.bubble.release();
    await s.sentence('The first sentence.');
    await s.pump();
    expect(s.d.typed, <String>['The first sentence.']);
    expect(s.bubble.shown.text, 'The first sentence.');
  });
}
