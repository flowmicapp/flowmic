// Card KL-4 (2026-12-16) — the 「N recording(s) waiting」 row on the
// light-record screen, after a live-settle stamp expires.
//
// THE DEFECT. `PendingRecoveryStore.list` holds back a recording whose
// manifest carries a live-settle stamp younger than `kLiveSettlePendingGraceMs`
// (`RecordingScan.liveSettlePending`). The stamp leaves by clock alone. The
// row (`PendingRecoveryEntry`) re-read the list only on a backfill progress
// publish or on a return from the page, so when the settle never came
// (process killed) the recording became a debt the page listed while the row
// stayed absent until something unrelated published progress.
//
// THE CASE mounts the production row (`pendingRecoveryEntryFor`) over the
// production store, with a recording whose stamp expires a few seconds after
// the first read, and no sweep in between. The row must appear on its own.
// A freshly mounted row is the control that the list really has the
// recording by then (so a red here is the old row, not an unread list).

import 'dart:typed_data';

import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/ui/pending_recovery_entry.dart';
import 'package:flowmic/src/ui/pending_recovery_route.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart' show makePcm;
import 'support/rc3_rig.dart';

const String _id = 'run-1765900000000000-r1765900000000';

/// A kept recording whose live-settle stamp leaves the window [remainingMs]
/// from now. Returns the wall-clock millisecond it leaves.
Future<int> _seedStamped(Rc3Rig r, {required int remainingMs}) async {
  final int expiresAt = DateTime.now().millisecondsSinceEpoch + remainingMs;
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: r.store.dirPath,
    recordingId: _id,
    fs: r.fs,
    configSnapshot: <String, Object?>{
      kConfigSnapshotMode: 'realtime',
      kConfigSnapshotSourceLang: 'zh',
      kConfigSnapshotPrefsDigest: '',
      kConfigSnapshotRouteChannel: 'relay',
    },
    commitInterval: const Duration(days: 1),
  );
  await j.appendPcm(Uint8List.fromList(makePcm(2 * 32000)));
  j.markLiveSettlePending(expiresAt - kLiveSettlePendingGraceMs);
  await j.close();
  return expiresAt;
}

/// One step of the harness's loop: real time for the I/O, then a pump (with a
/// little fake time) for the continuations. A list read is many sequential
/// I/O hops and each needs a step, so callers loop on a condition.
Future<void> _step(WidgetTester tester) async {
  await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
  await tester.pump(const Duration(milliseconds: 20));
}

Future<bool> _until(WidgetTester tester, bool Function() done, {int max = 400}) async {
  for (int i = 0; i < max && !done(); i++) {
    await _step(tester);
  }
  return done();
}

void main() {
  testWidgets(
      '🔴 KL-4: a recording held back for a live settle that never came shows '
      'on the row once the stamp expires, with no sweep in between',
      (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    final Finder row = find.byKey(const Key('pendingRecovery.entry'));
    late final Rc3Rig r;
    late final int expiresAt;
    await tester.runAsync(() async {
      r = await Rc3Rig.open();
      expiresAt = await _seedStamped(r, remainingMs: 8000);
    });
    addTearDown(() => tester.runAsync(r.dispose));

    // The production row (`pendingRecoveryEntryFor` passes these three), over
    // a source this case can look at.
    final PendingRecoverySource src = pendingRecoveryOf(r.controller);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PendingRecoveryEntry(
          source: src,
          strings: en,
          backfill: r.controller.backfill.progress,
        ),
      ),
    ));
    expect(await _until(tester, () => src.nextListChangeAtMs != null), isTrue,
        reason: "positive control: the row's own read finished and was held back");
    expect(src.nextListChangeAtMs, expiresAt,
        reason: 'the store names the moment the hold ends');
    expect(DateTime.now().millisecondsSinceEpoch, lessThan(expiresAt),
        reason: 'the row was read inside the window');
    expect(row, findsNothing, reason: 'held back while a settle is coming');

    // Real time past the bound, then fake time for the row's timer.
    final int wait = expiresAt - DateTime.now().millisecondsSinceEpoch + 300;
    await tester.runAsync(() => Future<void>.delayed(Duration(milliseconds: wait)));
    await tester.pump(const Duration(seconds: 1));
    final bool oldRowShows = await _until(tester, () => row.evaluate().isNotEmpty);

    // Control: the list has the recording now (a fresh read shows it).
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(key: UniqueKey(), body: pendingRecoveryEntryFor(r.controller, en)),
    ));
    expect(
        await _until(tester,
            () => find.text(en.pendingRecoveryEntryWaiting(1)).evaluate().isNotEmpty),
        isTrue,
        reason: 'control: a fresh read lists the recording once the stamp expired');

    expect(oldRowShows, isTrue,
        reason: 'the row mounted before the stamp expired re-reads by itself');
    expect(find.text(en.pendingRecoveryEntryWaiting(1)), findsOneWidget);
  });

  testWidgets(
      '🔴 RECL: a cancelled recording never shows on or raises the count of '
      'PendingRecoveryEntry', (WidgetTester tester) async {
    final AppStrings en = AppStrings(AppLocale.en);
    final Finder row = find.byKey(const Key('pendingRecovery.entry'));
    late final Rc3Rig r;
    await tester.runAsync(() async {
      r = await Rc3Rig.open();
      final RetainedAudioJournal j = await RetainedAudioJournal.open(
        dirPath: r.store.dirPath,
        recordingId: 'run-1765900000000001-r1765900000001',
        fs: r.fs,
        configSnapshot: <String, Object?>{
          kConfigSnapshotMode: 'realtime',
          kConfigSnapshotSourceLang: 'zh',
          kConfigSnapshotPrefsDigest: '',
          kConfigSnapshotRouteChannel: 'relay',
        },
        commitInterval: const Duration(days: 1),
      );
      await j.appendPcm(Uint8List.fromList(makePcm(16000)));
      j.markCancelled();
      await j.close();
    });
    addTearDown(() => tester.runAsync(r.dispose));

    final PendingRecoverySource src = pendingRecoveryOf(r.controller);
    late List<PendingRecoveryItem> listed;
    await tester.runAsync(() async {
      listed = await src.list();
    });
    expect(listed, isEmpty);

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: pendingRecoveryEntryFor(r.controller, en)),
    ));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump();
    expect(row, findsNothing);

    await tester.runAsync(() async {
      final RetainedAudioJournal kept = await RetainedAudioJournal.open(
        dirPath: r.store.dirPath,
        recordingId: 'run-1765900000000002-r1765900000002',
        fs: r.fs,
        configSnapshot: <String, Object?>{
          kConfigSnapshotMode: 'realtime',
          kConfigSnapshotSourceLang: 'zh',
          kConfigSnapshotPrefsDigest: '',
          kConfigSnapshotRouteChannel: 'relay',
        },
        commitInterval: const Duration(days: 1),
      );
      await kept.appendPcm(Uint8List.fromList(makePcm(32000)));
      await kept.close();
    });

    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        key: UniqueKey(),
        body: pendingRecoveryEntryFor(r.controller, en),
      ),
    ));
    expect(
        await _until(
            tester,
            () => find
                .text(en.pendingRecoveryEntryWaiting(1))
                .evaluate()
                .isNotEmpty),
        isTrue);
    expect(find.text(en.pendingRecoveryEntryWaiting(2)), findsNothing);
  });
}
