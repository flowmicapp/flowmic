// NR-480 - the button is let go, the line is away, and it stays away past the 3 s
// grace. Until this the phone said nothing at all, whether the words were kept on
// it or gone. Driven on the two places the person looks at: the talk screen and
// the floating button's card (the second also with no page of ours on screen).

import 'dart:async';

import 'package:flowmic/src/audio/local_stop_reasons.dart';
import 'package:flowmic/src/audio/retained_audio_manifest.dart';
import 'package:flowmic/src/float/float_bubble_channel.dart';
import 'package:flowmic/src/ptt/ptt_session.dart' show PttSessionBackfill;
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show FlowMode;
import 'package:flowmic/src/ui/banner_slot.dart';
import 'package:flutter/widgets.dart' show Text;
import 'package:flutter_test/flutter_test.dart';

import 'support/drop_rig.dart';
import 'support/drop_screen.dart';

/// The line goes away and nobody gets through until [_back].
void _lineAway(DropRig d) {
  d.relay.holdDial = Completer<void>();
  d.relay.drop();
}

void _back(DropRig d) {
  d.relay.holdDial!.complete();
  d.relay.holdDial = null;
  d.dialNow();
}

bool _ended(DropRig d) => d.r.session.fsm.session == SessionState.disconnected;

/// The first line of the banner slot, whatever it says.
String _slot(DropScreen s) => s.t
    .widgetList<Text>(find.descendant(of: find.byType(BannerSlot), matching: find.byType(Text)))
    .map((Text w) => w.data ?? '')
    .firstOrNull ??
    '';

final String _reconnecting = kPageCopy.bannerReconnecting.substring(0, 4);

void main() {
  for (final bool kept in <bool>[true, false]) {
    final String what = kept ? 'kept on this phone' : 'not kept';
    final String page =
        kept ? kPageCopy.pendingRecoveryEntryWaiting(1) : kPageCopy.sttStallNetworkDrop;
    final String card =
        kept ? kCardCopy.pendingRecoveryEntryWaiting(1) : kCardCopy.sttStallNetworkDrop;

    dropScreen('talk screen, $what: "reconnecting" keeps its place, the sentence is '
        'read when the line is back, and it goes by itself', journal: kept, (DropScreen s) async {
      final TestGesture g = await s.hold();
      await s.d.feed(1000);
      _lineAway(s.d);
      await s.d.feed(400);
      await g.up();
      await s.pump();
      expect(find.text(page), findsNothing, reason: 'positive control for the finder');
      await s.until(() => _ended(s.d));
      await s.pump(200);
      expect(_slot(s), startsWith(_reconnecting));
      expect(s.said(page), findsNothing, reason: 'it may not cover "reconnecting"');
      expect(s.said(kPageCopy.bannerMore(1)), findsOneWidget);
      // Longer than an event notice lives: nobody has been able to read it yet.
      await s.pump(kBannerAutoHideAfter.inMilliseconds + 500);
      expect(_slot(s), startsWith(_reconnecting));
      _back(s.d);
      await s.until(() => s.d.r.session.fsm.session == SessionState.idle);
      expect(s.said(page), findsOneWidget);
      expect(find.text(page), findsOneWidget, reason: 'once, not twice');
      expect(s.d.typed, isEmpty);
      await s.pump(kBannerAutoHideAfter.inMilliseconds + 500);
      expect(s.said(page), findsNothing);
    });

    for (final bool open in <bool>[true, false]) {
      dropScreen('floating card, $what, ${open ? 'our page behind it' : 'no page of ours'}: '
          'the sentence, then "reconnecting"', journal: kept, page: open, (DropScreen s) async {
        expect(await s.surface.enter(), isTrue);
        s.bubble.press();
        await s.until(() => s.d.r.controller.isRecording);
        await s.d.feed(1000);
        _lineAway(s.d);
        await s.d.feed(400);
        s.bubble.release();
        await s.until(() => _ended(s.d));
        await s.pump(200);
        expect(s.bubble.renders.map((FloatRenderState r) => r.status), contains(card));
        expect(s.bubble.shown.phase, FloatRenderPhase.result);
        expect(s.bubble.shown.status, card);
        final int from = s.bubble.renders.length;
        await s.pump(3300);
        expect(s.bubble.shown.phase, FloatRenderPhase.blocked);
        expect(s.bubble.shown.status, startsWith(kCardCopy.bannerReconnecting.substring(0, 8)));
        _back(s.d);
        await s.until(() => s.d.relay.wire.contains('rejoin answered'));
        await s.pump(300);
        expect(s.bubble.renders.skip(from).map((FloatRenderState r) => r.status),
            isNot(contains(card)), reason: 'said once');
      });
    }
  }

  dropScreen('a kept recording whose notice waited past the point where the row '
      'under it speaks: the notice ends by itself', (DropScreen s) async {
    final TestGesture g = await s.hold();
    await s.d.feed(1000);
    _lineAway(s.d);
    await g.up();
    await s.until(() => _ended(s.d));
    await s.pump(200);
    expect(s.d.r.controller.autoStopReason, kLocalStopReasonReleasedLineLostWaiting);
    expect(_waits, contains(const Duration(milliseconds: kLiveSettlePendingGraceMs)));
    for (final void Function() f in _elapse) {
      f();
    }
    await s.pump();
    expect(s.d.r.controller.autoStopReason, isNull);
    expect(_slot(s), startsWith(_reconnecting));
    expect(s.said(kPageCopy.bannerMore(1)), findsNothing);
  }, zone: _holdRowGrace);

  group('what is said, case by case:', () {
    Future<List<String>> run(WidgetTester t,
        Future<void> Function(DropRig d) body, {bool journal = true}) async {
      final List<String> said = <String>[];
      await t.runAsync(() async {
        final DropRig d = await DropRig.open(journal: journal);
        d.r.session.autoStopped.listen(said.add);
        await d.r.controller.pttDown();
        await d.feed(1000);
        await body(d);
        await d.settle(200);
        expect(d.r.session.releasedPressVerdictPending, isFalse);
        await d.dispose();
      });
      return said;
    }

    Future<void> dropPastGrace(DropRig d) async {
      _lineAway(d);
      await d.until(() => _ended(d));
      await d.settle(100);
    }

    testWidgets('let go first, the line went before the answer', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        d.relay.answersStop = false;
        await d.r.controller.pttUp();
        await d.settle();
        expect(d.relay.wire, contains('audio:stop'), reason: 'positive control');
        await dropPastGrace(d);
      }), <String>[kLocalStopReasonReleasedLineLostWaiting]);
    });

    testWidgets('this phone could not write it down: it is not called kept',
        (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        d.r.fs.onRename = (String a, String b) async => throw StateError('refused');
        _lineAway(d);
        await d.r.controller.pttUp();
        await d.until(() => _ended(d));
        await d.settle(100);
      }), <String>[kLocalStopReasonReleasedLineLost]);
    });

    testWidgets('kept, but this server cannot take it back: no word about '
        'transcribing', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        d.r.session.reconnect.noteServerCapabilities(<String, Object?>{'ok': true});
        _lineAway(d);
        await d.r.controller.pttUp();
        await d.until(() => _ended(d));
        await d.settle(100);
      }), <String>[kLocalStopReasonLinkLossKept]);
    });

    testWidgets('still holding: the sentence it always had, once', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        await dropPastGrace(d);
        await d.r.controller.pttUp();
      }), <String>[kLocalStopReasonLinkLossKept]);
    });

    testWidgets('back within the grace: nothing', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        d.relay.drop();
        await d.r.controller.pttUp();
        await d.until(() => d.typed.isNotEmpty);
        await d.settle(3200);
      }), isEmpty);
    });

    testWidgets('swiped away: nothing', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        _lineAway(d);
        await d.r.controller.pttCancel();
        await d.settle(3300);
      }), isEmpty);
    });

    testWidgets('signed out while waiting: nothing about the line', (WidgetTester t) async {
      expect(await run(t, (DropRig d) async {
        d.relay.answersStop = false;
        await d.r.controller.pttUp();
        d.r.session.fsm.onAuthExpired();
        await d.settle(100);
      }), isEmpty);
    });

    testWidgets('a long recording waiting for its last words: not this sentence, its '
        'rows are on screen already', (WidgetTester t) async {
      await t.runAsync(() async {
        final DropRig d = await DropRig.open();
        final List<String> said = <String>[];
        d.r.session.autoStopped.listen(said.add);
        d.relay.answersStop = false;
        await d.r.begin();
        await d.feed(1000);
        await d.r.controller.pttUp();
        expect(d.r.session.fsm.session, SessionState.processing, reason: 'positive control');
        await dropPastGrace(d);
        await d.settle(100);
        expect(said, isEmpty);
        await d.dispose();
      });
    });

    testWidgets('a recovery pass whose line went: nothing, it has its own page',
        (WidgetTester t) async {
      await t.runAsync(() async {
        final DropRig d = await DropRig.open();
        final List<String> said = <String>[];
        d.r.session.autoStopped.listen(said.add);
        // After an ordinary press whose sentence was kept, so that a stale
        // answer from that one is there to be said by mistake.
        await d.r.controller.pttDown();
        await d.feed(1000);
        await d.r.controller.pttUp();
        await d.until(() => sessionAcceptsPttDown(d.r.session.fsm.session));
        expect(d.r.session.beginBackfill(mode: FlowMode.realtime, sourceLang: 'zh').ok, isTrue);
        d.r.session.fsm.onPttUp(armNet: false);
        expect(d.r.session.fsm.session, SessionState.processing, reason: 'positive control');
        _lineAway(d);
        await d.until(() => _ended(d));
        await d.settle(200);
        expect(said, isEmpty);
        await d.dispose();
      });
    });
  });

  test('the two sentences exist in every language and are not each other', () {
    for (final AppLocale l in AppLocale.values) {
      final AppStrings s = AppStrings.of(l);
      expect(s.recordingAutoStoppedMessage(kLocalStopReasonReleasedLineLost),
          s.sttStallNetworkDrop);
      expect(s.recordingAutoStoppedMessage(kLocalStopReasonReleasedLineLostWaiting),
          s.pendingRecoveryEntryWaiting(1));
    }
  });
}

/// Timers of exactly [kLiveSettlePendingGraceMs] are held, so that the 30 s need
/// not be waited out.
final List<Duration> _waits = <Duration>[];
final List<void Function()> _elapse = <void Function()>[];
final ZoneSpecification _holdRowGrace = ZoneSpecification(
  createTimer: (Zone self, ZoneDelegate parent, Zone zone, Duration d, void Function() f) {
    if (d.inMilliseconds == kLiveSettlePendingGraceMs) {
      _waits.add(d);
      _elapse.add(f);
      return parent.createTimer(zone, const Duration(days: 1), () {});
    }
    return parent.createTimer(zone, d, f);
  },
);
