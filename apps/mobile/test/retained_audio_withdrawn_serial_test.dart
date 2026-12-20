// PH-6 — the withdrawn-rows record (NR-137 round 10b,
// lib/src/audio/retained_audio_withdrawn.dart) is read, merged and renamed,
// like the covered-segments record next door. Two writers for one session can
// overlap (a late seal finishing unawaited after its press returned, and the
// next press of the same session), so the writes go one at a time through the
// same per-store chain: neither may drop the other's ids.
//
// The ids are read back through a SECOND store on the same directory: the
// first store keeps unwritten ids in memory (NR-160) and would write them
// again on read, which hides a loss that a process restart would not.

import 'dart:io';

import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('🔴 two overlapping writes for one session keep both writers\' ids on disk',
      () async {
    final Directory dir = await Directory.systemTemp.createTemp('ph6-withdrawn-');
    addTearDown(() => dir.delete(recursive: true));
    final RetainedAudioStore store = RetainedAudioStore(dir: dir, clock: () => 0);
    await store.open();
    final List<bool> wrote = await Future.wait(<Future<bool>>[
      store.recordWithdrawnRows('s1', <String>['a']),
      store.recordWithdrawnRows('s1', <String>['b']),
      store.recordWithdrawnRows('s1', <String>['c']),
    ]);
    final RetainedAudioStore restarted =
        RetainedAudioStore(dir: dir, clock: () => 0);
    await restarted.open();
    expect((await restarted.withdrawnRows('s1'))?.toSet(), <String>{'a', 'b', 'c'});
    expect(wrote, <bool>[true, true, true]);
  });

  test('a clear queued behind a write runs after it', () async {
    final Directory dir = await Directory.systemTemp.createTemp('ph6-withdrawn-');
    addTearDown(() => dir.delete(recursive: true));
    final RetainedAudioStore store = RetainedAudioStore(dir: dir, clock: () => 0);
    await store.open();
    await Future.wait(<Future<Object?>>[
      store.recordWithdrawnRows('s1', <String>['a']),
      store.clearWithdrawnRows('s1'),
    ]);
    final RetainedAudioStore restarted =
        RetainedAudioStore(dir: dir, clock: () => 0);
    await restarted.open();
    expect(await restarted.withdrawnRows('s1'), isEmpty);
    expect(await store.withdrawnRows('s1'), isEmpty);
  });
}
