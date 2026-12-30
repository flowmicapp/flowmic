// NR-363 — a sentence written out after the connection came back is in the
// history of the screen that is open, at once and not after the next connection.
//
// The whole way (first case) was green before anything was repaired: the list
// does refresh. What was red is the second case. The list is read from storage
// again while the sentence is being written (the cloud sync asks for that when
// it merged something after a reconnection), and the page that comes back is
// older than the sentence: saved, and gone from the screen until the next
// reading.
//
// REVERSE CONTROL (seen red): `load()` as it was, replacing the list with the
// page and nothing else, turns every 🔴 case red.

import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/recovered_row_rig.dart';

void main() {
  testWidgets('the whole way: speak, lose the connection, come back — the open '
      'chat screen shows the sentence when the queue is done', (
    WidgetTester tester,
  ) async {
    late RecoveredRowRig rig;
    await tester.runAsync(() async => rig = await RecoveredRowRig.open());
    await mountChat(tester, rig);
    rig.transport.finalText = 'written out later';

    await tester.runAsync(rig.speakAndLoseTheConnection);
    await flush(tester);
    expect(rig.recoveries, isEmpty, reason: 'premise: nothing recovered yet');
    expect(find.text('written out later'), findsNothing);

    await tester.runAsync(rig.comeBackAndRecover);
    expect(rig.recoveries, isNotEmpty, reason: 'premise: the queue did it');
    await flush(tester);
    expect(find.text('written out later'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(rig.close);
  });

  testWidgets('🔴 the list is being read again (what a cloud sync does after a '
      'reconnection) while the sentence is written: it stays on the screen', (
    WidgetTester tester,
  ) async {
    late RecoveredRowRig rig;
    await tester.runAsync(() async => rig = await RecoveredRowRig.open());
    await mountChat(tester, rig);
    rig.transport.finalText = 'written out later';
    await tester.runAsync(rig.speakAndLoseTheConnection);

    await tester.runAsync(() async {
      final Future<void> asked = rig.rows.holdNextPage();
      final Future<void> read = rig.timeline.load();
      await asked;
      await rig.comeBackAndRecover();
      rig.rows.letPageGo();
      await read;
      // Positive control: storage does have it.
      expect((await rig.rows.loadAll()).map((e) => e.sourceText),
          contains('written out later'));
    });
    await flush(tester);
    expect(find.text('written out later'), findsOneWidget);

    await tester.pumpWidget(const SizedBox());
    await tester.runAsync(rig.close);
  });

  group('the page that was read is older than what happened meanwhile', () {
    late HeldPagePersistence rows;
    late TimelineStore store;
    setUp(() {
      rows = HeldPagePersistence();
      store = newTestStore(persistence: rows);
    });
    tearDown(() => store.dispose());

    Future<TimelineEntry> say(String text) async {
      final TimelineEntry e = store.buildFromUtterance(
        clientId: text,
        mode: FlowMode.realtime,
        delivery: Delivery.none,
        text: text,
      );
      await store.awaitPersisted(e.id);
      return e;
    }

    Future<void> loadWhile(Future<void> Function() happens) async {
      final Future<void> asked = rows.holdNextPage();
      final Future<void> read = store.load();
      await asked;
      await happens();
      rows.letPageGo();
      await read;
    }

    test('🔴 a row edited meanwhile keeps the edit', () async {
      final TimelineEntry e = await say('first');
      await loadWhile(() async {
        store.applyEdit(e.id, 'edited');
        await store.awaitPersisted(e.id);
      });
      expect(store.entries.single.displayText, 'edited');
    });

    test('🔴 a row deleted meanwhile does not come back', () async {
      final TimelineEntry e = await say('first');
      await say('second');
      await loadWhile(() async => store.deleteMany(<TimelineEntry>[e]));
      expect(store.entries.map((TimelineEntry e) => e.displayText), <String>[
        'second',
      ]);
    });

    test('an old row changed meanwhile does not hide the rows between it and '
        'the page from the next page', () async {
      final TimelineEntry oldest = await say('oldest');
      for (int i = 0; i < TimelineStore.pageSize + 5; i++) {
        await say('n$i');
      }
      await loadWhile(() async {
        store.applyEdit(oldest.id, 'edited');
        await store.awaitPersisted(oldest.id);
      });
      expect(store.entries, hasLength(TimelineStore.pageSize));
      await store.loadMore();
      expect(store.entries, hasLength(TimelineStore.pageSize + 6));
      expect(store.entries.last.displayText, 'edited');
    });
  });
}
