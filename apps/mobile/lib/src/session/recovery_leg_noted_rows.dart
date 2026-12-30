// NR-362 — A RECOVERY SAYS THAT IT HAS PUT WORDS ON THE PAGE.
//
// A recovery can stop half way (a new press takes the line, the line drops, the
// app is killed) after the relay has already cut a sentence out, and that
// sentence is a row the user can send. The next pass transcribes the same
// recording WHOLE. Without this note its row would offer to send the first
// sentence a second time (doc 15 §2.8).
part of 'recovery_journal_leg.dart';

extension RecoveryJournalLegNotedRows on RecoveryJournalLeg {
  /// Written on this attempt's own handle, so there is never a second writer.
  /// [commit]: now, because nothing else writes before the attempt ends.
  void _noteWordsOnRows(RetainedAudioJournal j, {bool commit = false}) {
    if (recordedWithWordsOnRows(j.manifest.configSnapshot)) return;
    j.setConfigSnapshot(<String, Object?>{
      ...j.manifest.configSnapshot,
      kConfigSnapshotWordsOnRows: '1',
    });
    if (commit) unawaited(j.commit());
  }

  /// A late result became a row but does not settle the recording, which will
  /// therefore be transcribed again (`_settleLate`).
  Future<void> _noteLateRows(String recordingId) async {
    if (!await _fs.exists(_manifestPathOf(recordingId))) return;
    final RetainedAudioJournal j = await _openJournal(recordingId);
    try {
      _noteWordsOnRows(j);
    } finally {
      await j.close();
    }
  }
}
