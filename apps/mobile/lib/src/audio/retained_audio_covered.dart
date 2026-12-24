// NR-165 — LEGACY SEGMENTS A RE-TRANSCRIBED NOTE ALREADY HOLDS, a `part` of
// retained_audio_store.dart (same shape as retained_audio_withdrawn.dart).
//
// A kept-words press whose release took effect but could not delete every
// segment (`backfill_legacy_kept.dart`, the late-seal path) leaves segments
// whose words are in the note. Fed again, they would make a second note of
// the same words, so they are recorded here and are never fed again: the
// list offers only Delete for them (`legacyUncoveredKept`).
//
// The file is invisible to the store's parsers for the same reasons as the
// withdrawn-rows record (not `seg-<n>.pcm`, not a tomb, not a manifest).
// 🔴 UNREADABLE IS NOT EMPTY: it answers null and the caller feeds nothing.

part of 'retained_audio_store.dart';

/// Follows the session separator: `<session>__covered-segments.json`.
const String _coveredSuffix = 'covered-segments.json';

File _coveredFile(RetainedAudioStore store, String session) =>
    File('${store._dir.path}${Platform.pathSeparator}'
        '${RetainedAudioStore._sanitise(session)}'
        '${RetainedAudioStore._sessionSep}$_coveredSuffix');

Future<Set<int>?> _coveredSegments(RetainedAudioStore store, String session) async {
  final File f = _coveredFile(store, session);
  try {
    final FileSystemEntityType type = await FileSystemEntity.type(f.path);
    if (type == FileSystemEntityType.notFound) return const <int>{};
    if (type != FileSystemEntityType.file) {
      throw FileSystemException('not a file ($type)', f.path);
    }
    final Object? json = jsonDecode(await f.readAsString());
    if (json is List && json.every((Object? x) => x is int)) {
      return json.cast<int>().toSet();
    }
  } on Object catch (e) {
    diag('audio.retained.covered_unreadable',
        <String, Object?>{'session': session, 'error': diagFault(e)});
    return null;
  }
  diag('audio.retained.covered_unparseable', <String, Object?>{'session': session});
  return null;
}

/// PH-5 — the record's writers, one at a time per store. Two can overlap:
/// a kept-words press whose deletes outlast `kLegacySealWait` finishes them
/// unawaited (`backfill_legacy_kept.dart`, the `kept_words_release_slow`
/// branch: `_finishLateSeal`, then `_clearKeptSessionIfEmpty`) after the
/// press has returned, so the next press of the same session can write
/// meanwhile. Unserialised, both read the same record and the later rename
/// drops the other's segments (which would then be offered for another
/// press of words the note already holds). The store has no shared queue of
/// its own (the journal's `_serial` is per recording), hence this one.
///
/// PH-6 — the withdrawn-rows record (retained_audio_withdrawn.dart) has the
/// same writers and the same read-merge-rename, so it uses this chain too.
final Expando<Future<void>> _recordFileWrites =
    Expando<Future<void>>('recordFileWrites');

/// 🔴 [op] must not call another serialised writer and await it: it would
/// wait behind itself.
Future<T> _recordFileSerialised<T>(
    RetainedAudioStore store, Future<T> Function() op) {
  final Future<T> run =
      (_recordFileWrites[store] ?? Future<void>.value()).then((_) => op());
  _recordFileWrites[store] = run.then((_) {}, onError: (Object _) {});
  return run;
}

/// Add [idxs] to [session]'s record: temp file, flush, rename. False (after
/// a diag line) when it did not reach disk or the existing record is
/// unreadable.
Future<bool> _recordCoveredSegments(
        RetainedAudioStore store, String session, Iterable<int> idxs) =>
    _recordFileSerialised(store, () => _recordCoveredNow(store, session, idxs));

Future<bool> _recordCoveredNow(
    RetainedAudioStore store, String session, Iterable<int> idxs) async {
  final Set<int>? earlier = await _coveredSegments(store, session);
  if (earlier == null) return false;
  final File f = _coveredFile(store, session);
  final File tmp = File('${f.path}.tmp');
  try {
    await tmp.writeAsString(jsonEncode(<int>{...earlier, ...idxs}.toList()),
        flush: true);
    await tmp.rename(f.path);
    return true;
  } on Object catch (e) {
    diag('audio.retained.covered_write_failed',
        <String, Object?>{'session': session, 'error': diagFault(e)});
    return false;
  }
}

Future<void> _clearCoveredSegments(RetainedAudioStore store, String session) =>
    _recordFileSerialised(store, () => _clearCoveredNow(store, session));

Future<void> _clearCoveredNow(RetainedAudioStore store, String session) async {
  final File f = _coveredFile(store, session);
  for (final File x in <File>[f, File('${f.path}.tmp')]) {
    try {
      if (await x.exists()) await x.delete();
    } on Object catch (e) {
      diag('audio.retained.covered_clear_failed',
          <String, Object?>{'session': session, 'error': diagFault(e)});
    }
  }
}
