// NR-362 — a sentence the phone wrote out later says that it did not reach the
// computer, and can be sent from right there. On the real chat screen, from
// the press that lost its connection to the frame that leaves the phone.
// Contract: docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.8.
//
// REVERSE CONTROLS (seen red):
//  ① `_settleSpan` without `keptUnsent:` — the row says 「record only」 again
//    and has no button: every 🔴 case red.
//  ② `recordedAsRecordOnly` always false — the record-only case red.
//  ③ `send: onRetry` in selection mode — the selection case red.

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_sqlite.dart'
    show TimelineStorageKind;
import 'package:flowmic/src/ui/chat_message_tile.dart';
import 'package:flowmic/src/ui/history_page.dart';
import 'package:flowmic/src/ui/status_badge.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/recovered_row_rig.dart';

const String _words = 'written out later';

Finder _button(TimelineEntry row) =>
    find.byKey(ValueKey<String>('entry.sendUnsent.${row.id}'));

/// The pill of the one row on the screen, as the user reads it.
Finder _pill(String word) =>
    find.descendant(
      of: find.byType(StatusPill),
      matching: find.textContaining(word),
    );

Future<RecoveredRowRig> _recovered(
  WidgetTester tester, {
  bool recordOnly = false,
}) async {
  late RecoveredRowRig rig;
  await tester.runAsync(() async => rig = await RecoveredRowRig.open());
  await mountChat(tester, rig);
  rig.transport.finalText = _words;
  if (recordOnly) rig.controller.destination.setRecordOnly();
  await tester.runAsync(rig.speakAndLoseTheConnection);
  // The choice is the one made at the press, not the one in force later.
  if (recordOnly) rig.controller.destination.setInject();
  await tester.runAsync(rig.comeBackAndRecover);
  await flush(tester);
  expect(find.text(_words), findsOneWidget, reason: 'premise: it is there');
  return rig;
}

Future<void> _close(WidgetTester tester, RecoveredRowRig rig) async {
  await tester.pumpWidget(const SizedBox());
  await tester.runAsync(rig.close);
}

void main() {
  final AppStrings s = AppStrings.of(AppLocale.zh);

  testWidgets('🔴 the row says it has not reached the computer, offers to send '
      'it, and nothing has left the phone by itself', (
    WidgetTester tester,
  ) async {
    final RecoveredRowRig rig = await _recovered(tester);
    final TimelineEntry row = rig.timeline.entries.single;

    expect(_pill(s.statusUnsent), findsOneWidget);
    expect(_pill(s.recordOnly), findsNothing);
    expect(_button(row), findsOneWidget);
    expect(tester.getSize(_button(row)).height, greaterThanOrEqualTo(48));
    expect(find.text(s.plusSelectionSend), findsOneWidget);
    expect(find.text(s.resendAction), findsNothing);

    // One more reconnection, one more pass of the queue: still nothing leaves.
    await tester.runAsync(() async {
      await rig.controller.backfill.sweep(sourceLang: 'zh');
      await rig.controller.outbox.drain();
      await rig.idle();
    });
    await flush(tester);
    expect(rig.injectFrames, 0);
    expect(rig.controller.outbox.queuedEntryIds, isEmpty);
    expect(_pill(s.statusUnsent), findsOneWidget);
    await _close(tester, rig);
  });

  testWidgets('🔴 one press sends it: saved in the queue, a delivery of its own '
      'that may be typed, and the row stops saying it stayed here', (
    WidgetTester tester,
  ) async {
    final RecoveredRowRig rig = await _recovered(tester);
    final TimelineEntry row = rig.timeline.entries.single;

    await tester.runAsync(() async {
      await tester.tap(_button(row));
      await rig.until(() => rig.injectFrames > 0, 'the frame leaves');
    });
    await flush(tester);

    final List<Map<String, Object?>> frames = rig.transport
        .emittedWhere(FlowMicEvents.injectRequest)
        .map((e) => (e.data! as Map<Object?, Object?>).cast<String, Object?>())
        .toList();
    expect(frames, hasLength(1));
    expect(frames.single['text'], _words);
    expect(frames.single['entry_id'], row.id);
    expect(frames.single['inject_origin'], 'live');
    expect(frames.single['request_id'], isNotNull);
    expect(rig.controller.outbox.owedEntryIds, contains(row.id),
        reason: 'the queue has it, so a restart does not lose the press');
    expect(_pill(s.statusUnsent), findsNothing);
    expect(_button(row), findsNothing);
    await _close(tester, rig);
  });

  testWidgets('🔴 the computer is not reachable: the row says so, and nothing '
      'is queued behind the user\'s back', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _recovered(tester);
    final TimelineEntry row = rig.timeline.entries.single;
    await tester.runAsync(() async {
      await rig.loseTheConnection();
      await tester.pump();
      await tester.tap(_button(row));
      await rig.idle();
    });
    await flush(tester);
    expect(rig.injectFrames, 0);
    expect(rig.controller.outbox.queuedEntryIds, isEmpty);
    expect(_pill(s.statusFailed), findsOneWidget);
    expect(find.text(s.resendAction), findsOneWidget);
    await _close(tester, rig);
  });

  testWidgets('the user had chosen record-only for that press: record only, no '
      'button', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _recovered(tester, recordOnly: true);
    expect(_pill(s.recordOnly), findsOneWidget);
    expect(_pill(s.statusUnsent), findsNothing);
    expect(_button(rig.timeline.entries.single), findsNothing);
    await _close(tester, rig);
  });

  testWidgets('🔴 it still says so after a restart: the fact is stored with the '
      'row', (WidgetTester tester) async {
    final RecoveredRowRig rig = await _recovered(tester);
    final TimelineEntry row = rig.timeline.entries.single;
    final TimelineEntry read = TimelineEntry.fromJson(row.toJson())!;
    expect(read.keptUnsent, isTrue);
    expect(
      deliveryFaceOf(read, queued: false),
      DeliveryFace.unsent,
    );
    await _close(tester, rig);
  });

  testWidgets('the page with the whole history says it too and offers no '
      'button', (WidgetTester tester) async {
    final store = newTestStore();
    addTearDown(store.dispose);
    store.buildFromUtterance(
      clientId: 'late',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: _words,
      keptUnsent: true,
    );
    await tester.pumpWidget(
      MaterialApp(
        home: HistoryPage(
          store: store,
          storageKind: TimelineStorageKind.sqlite,
          queue: emptyQueueRowFacts,
        ),
      ),
    );
    await tester.pump();
    expect(_pill(s.statusUnsent), findsOneWidget);
    expect(find.text(s.plusSelectionSend), findsNothing);
  });

  testWidgets('while rows are being ticked the button is not drawn', (
    WidgetTester tester,
  ) async {
    final store = newTestStore();
    addTearDown(store.dispose);
    final TimelineEntry row = store.buildFromUtterance(
      clientId: 'late',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: _words,
      keptUnsent: true,
    );
    Widget tile({VoidCallback? ticking}) => MaterialApp(
      home: Scaffold(
        body: ChatMessageTile(
          entry: row,
          strings: s,
          queued: false,
          canResendImage: false,
          onRetry: (_) {},
          onSelectToggle: ticking,
        ),
      ),
    );
    await tester.pumpWidget(tile());
    expect(_button(row), findsOneWidget, reason: 'positive control');
    await tester.pumpWidget(tile(ticking: () {}));
    expect(_button(row), findsNothing);
  });
}
