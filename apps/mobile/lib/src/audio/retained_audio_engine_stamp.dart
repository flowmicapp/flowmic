// KL-3 — THE LIVE PRESS RECORDS WHICH ENGINE IT WAS RECORDED FOR.
//
// A `part` of retained_audio_spill.dart (782 of its 800 lines), for the reason
// retained_audio_owed_after_stop.dart gives: it writes through the spill's
// journal queue, so it is never a second writer beside the open handle.
// Caller: ptt/ptt_inbound.dart (the `stt:engine-status` case). Contract:
// docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.7, KL-3.

part of 'retained_audio_spill.dart';

/// Spill → `<recording>|<key>` already written, so only the press's FIRST
/// engine-status writes (a re-dial of the same leg says nothing new).
final Expando<Set<String>> _liveEntriesNoted = Expando<Set<String>>();

extension RetainedAudioEngineStamp on RetainedAudioSpill {
  /// Write [key] = [value] into the open live recording's `configSnapshot`,
  /// once per recording and key, replacing what the press stamped at its start
  /// (`noteConfigSnapshot`). Nothing when no live journal is open.
  void noteLiveSnapshotEntryOnce(String key, String value) {
    final String? id = _liveAttempt?.recordingId;
    if (!_retainFromFirstFrame || id == null) return;
    final Set<String> noted = _liveEntriesNoted[this] ??= <String>{};
    noted.removeWhere((String e) => !e.startsWith('$id|')); // an earlier press
    if (!noted.add('$id|$key')) return;
    _enqueueJournal(() async {
      final RetainedAudioJournal? j = _journal;
      if (j == null || _recordingId != id) return;
      j.setConfigSnapshot(<String, Object?>{
        ...j.manifest.configSnapshot,
        key: value,
      });
      await j.commit();
    });
  }
}
