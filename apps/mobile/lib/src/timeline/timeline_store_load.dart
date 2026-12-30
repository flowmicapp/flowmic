// The first page of the list, read from storage. Split out of
// timeline_store.dart at its line cap; `TimelineStore.load()` keeps the name.
part of 'timeline_store.dart';

/// Replace the list in memory with the newest page storage holds.
///
/// 🔴 The read takes time and the phone does not stop meanwhile. What changed
/// in memory since the read was asked for is NEWER than the page and stays:
///
///   · a row born while the page was read, or whose write was still under way
///     (NR-363: the sentence was saved and yet missing on the screen until the
///     next connection read the list again; the cloud sync asks for this read
///     whenever it merged something after a reconnection);
///   · a row that changed meanwhile keeps its present state;
///   · a row deleted meanwhile does not come back.
///
/// Everything else follows storage, as before. Rows are immutable
/// (`TimelineEntry.copyWith`), so 「changed」 is 「another object」.
Future<void> _loadFirstPage(TimelineStore store) async {
  final Map<String, TimelineEntry> asked = <String, TimelineEntry>{
    for (final TimelineEntry e in store._entries)
      if (!store._inFlightWrites.containsKey(e.id)) e.id: e,
  };
  final Set<String> askedIds = <String>{
    for (final TimelineEntry e in store._entries) e.id,
  };
  final List<TimelineEntry> loaded = await store._persistence.loadPage(
    limit: TimelineStore.pageSize,
  );
  // A changed row older than a full page is left to `loadMore`: kept here it
  // would be the last row held, and `loadMore` asks for what is older than that.
  final DateTime? pageEnd = loaded.length < TimelineStore.pageSize
      ? null
      : loaded.last.createdAt;
  final List<TimelineEntry> newer = store._entries
      .where(
        (TimelineEntry e) =>
            !identical(asked[e.id], e) &&
            (pageEnd == null || !e.createdAt.isBefore(pageEnd)),
      )
      .toList();
  final Set<String> newerIds = newer.map((TimelineEntry e) => e.id).toSet();
  final Set<String> heldIds = store._entries.map((TimelineEntry e) => e.id).toSet();
  final Set<String> goneMeanwhile = askedIds.difference(heldIds);
  final Set<String> loadedIds = loaded.map((TimelineEntry e) => e.id).toSet();
  final List<String> missing = heldIds
      .where((String id) => !loadedIds.contains(id) && !newerIds.contains(id))
      .toList();
  diag('timeline.replace_from_storage', <String, Object?>{
    'previous_rows': store._entries.length,
    'loaded_rows': loaded.length,
    'missing_rows': missing.length,
    if (newer.isNotEmpty) 'kept_newer_rows': newer.length,
    if (missing.isNotEmpty) 'missing_ids': boundedDiagnosticIds(missing),
  });
  store._entries
    ..clear()
    ..addAll(newer)
    ..addAll(
      loaded.where(
        (TimelineEntry e) =>
            !e.deleted &&
            !newerIds.contains(e.id) &&
            !goneMeanwhile.contains(e.id),
      ),
    );
  store.writeFailures.clearEntries();
  // Short page ⇒ that was everything. Judged on the RAW page length, not on
  // the filtered result: a page made entirely of soft-deleted rows still means
  // there is more above it.
  store._hasMore = loaded.length >= TimelineStore.pageSize;
  store._sort();
  store._announceLoad();
}
