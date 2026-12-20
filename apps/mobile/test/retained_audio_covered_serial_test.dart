// PH-5 (independent review R-3, item 7) — the covered-segments record (NR-165,
// lib/src/audio/retained_audio_covered.dart) is read, merged and renamed. Two
// writers for one session can overlap (a late seal finishing unawaited after
// its press returned, and the next press of the same session), so the writes
// go one at a time: neither may drop the other's segments.

import 'dart:io';

import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('🔴 two overlapping writes for one session keep both writers\' segments',
      () async {
    final Directory dir = await Directory.systemTemp.createTemp('ph5-covered-');
    addTearDown(() => dir.delete(recursive: true));
    final RetainedAudioStore store = RetainedAudioStore(dir: dir, clock: () => 0);
    await store.open();
    final List<bool> wrote = await Future.wait(<Future<bool>>[
      store.recordCoveredSegments('s1', <int>[1]),
      store.recordCoveredSegments('s1', <int>[2]),
      store.recordCoveredSegments('s1', <int>[3]),
    ]);
    expect(wrote, <bool>[true, true, true]);
    expect(await store.coveredSegments('s1'), <int>{1, 2, 3});
  });

  test('a clear queued behind a write runs after it', () async {
    final Directory dir = await Directory.systemTemp.createTemp('ph5-covered-');
    addTearDown(() => dir.delete(recursive: true));
    final RetainedAudioStore store = RetainedAudioStore(dir: dir, clock: () => 0);
    await store.open();
    await Future.wait(<Future<Object?>>[
      store.recordCoveredSegments('s1', <int>[1]),
      store.clearCoveredSegments('s1'),
    ]);
    expect(await store.coveredSegments('s1'), isEmpty);
  });
}
