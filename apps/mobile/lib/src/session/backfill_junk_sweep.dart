// Card RECL — startup junk cleanup serialized behind BackfillRunner after
// TimelineStore is open so `recordingMayHaveWords` checks real timeline rows.

part of 'backfill_runner.dart';

extension BackfillJunkSweep on BackfillRunner {
  /// Injected clock (or null in production for wall-clock reads).
  int Function()? get clock => _clock;

  /// Fail-closed word-progress lookup for journal scanning.
  Future<bool> mayHaveWords(RecordingManifest m) =>
      recordingMayHaveWords(_timeline, m);

  /// Schedule startup junk cleanup once per runner on the next microtask so
  /// synchronous test teardowns that immediately dispose skip disk I/O cleanly.
  void scheduleStartupJunkSweep() {
    if (_disposed || _startupJunkSweepScheduled) return;
    _startupJunkSweepScheduled = true;
    scheduleMicrotask(() {
      if (!_disposed) unawaited(sweepStartupJunk());
    });
  }

  /// Sweep `cancelled` and `< 2 s` silent `emptyResult` / `emptyConfirmed`
  /// without words, serialized behind [_chain].
  Future<int> sweepStartupJunk() async {
    if (_disposed) return 0;
    int deletedCount = 0;
    await _chain('startup_junk_sweep', () async {
      if (_disposed) return;
      final RetainedAudioStore? store = _storeOf();
      if (store == null) return;
      final RetainedAudioSpill? spill = _session.audio.retainedAudio;
      await spill?.journalFlush();
      final int deletedBefore = spill?.deletedRecordings.length ?? 0;
      bool changed = false;
      deletedCount = await store.sweepJunk(
        deleted: spill?.deletedRecordings,
        hasWords: mayHaveWords,
        shouldSkip: (String recordingId) =>
            spill != null &&
            (spill.currentRecordingId == recordingId ||
                spill.unpublishedManifestIds.contains(recordingId)),
        journalFs: spill?.journalFs,
        onDiskChange: () => changed = true,
      );
      final bool markedAfter =
          (spill?.deletedRecordings.length ?? 0) > deletedBefore;
      final RecoveryJournalLeg? leg = journalLeg;
      if ((deletedCount > 0 || changed || markedAfter) && !_disposed) {
        if (leg != null) {
          _lastLegOutcome = await leg.tallyOnly();
        }
        if (!_disposed) {
          await _publishIdle(store);
        }
      }
    });
    return deletedCount;
  }
}
