// KL-1 / PH-3 (b) — does a kept recording already have words the user can
// see? One answer for the automatic replay's silence verdict
// (`recovery_leg_silence.dart` `_hasWordsOnPage`) and for the pending card's
// sentence (`PendingRecoveryStore`, through `BackfillRunner.recordingsWithWords`).

import '../audio/retained_audio_journal.dart' show RecordingManifest;
import '../audio/retained_audio_spill.dart' show RetainedAudioSpill;
import '../timeline/timeline_entry.dart';
import '../timeline/timeline_store.dart';

/// True when [m] has a row a previous attempt wrote (`resultRef`), or its
/// article has a row with text, read from storage. A read that cannot be
/// proven complete counts as no words.
Future<bool> recordingHasWords(TimelineStore timeline, RecordingManifest m) async {
  if (m.resultRef != null) return true;
  final List<TimelineEntry>? rows = await articleMembersVerified(
      timeline, RetainedAudioSpill.sessionKeyOf(m.recordingId));
  return rows != null &&
      rows.any((TimelineEntry e) => e.displayText.trim().isNotEmpty);
}

/// Fail-closed check before cleanup: true if the manifest records word
/// progress or unrecovered stretches, or storage fails verification
/// (`rows == null`), or storage shows any row with non-empty text.
Future<bool> recordingMayHaveWords(
    TimelineStore timeline, RecordingManifest m) async {
  if (m.resultRef != null ||
      (m.liveCoveredBytes ?? 0) > 0 ||
      (m.transcribedPrefixBytes ?? 0) > 0 ||
      m.owedRanges.isNotEmpty) {
    return true;
  }
  final List<TimelineEntry>? rows = await articleMembersVerified(
      timeline, RetainedAudioSpill.sessionKeyOf(m.recordingId));
  if (rows == null) return true;
  return rows.any((TimelineEntry e) => e.displayText.trim().isNotEmpty);
}
