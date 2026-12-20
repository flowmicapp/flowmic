// Card RECL — pure manifest predicates shared by the journal scanner and the
// startup junk sweep so crash-partial junk states and live sweep selection use
// one definition.

import 'pcm_frame_level.dart' show kShortEmptySilenceMaxDurationMs;
import 'retained_audio_manifest.dart';

/// Shared classification result for a junk manifest eligible for deletion or
/// crash-partial release.
class JunkManifestVerdict {
  const JunkManifestVerdict({required this.state, required this.reason});

  final String state;
  final String reason;
}

/// True when [m]'s final attempt closed as `emptyResult` without an error on
/// that attempt and with an explicit silence/no-words `empty_reason`.
bool lastAttemptHasExplicitSilenceEmptyReason(RecordingManifest m) {
  if (m.attempts.isEmpty) return false;
  final JournalAttempt last = m.attempts.last;
  return last.outcome == JournalAttempt.outcomeSettledUnverified &&
      last.failureCode == JournalAttempt.failureCodeEmptyResult &&
      !last.sawError &&
      RecordingManifest.isExplicitSilenceEmptyReason(last.emptyReason);
}

/// True when [m] carries no persisted or owed word progress.
bool manifestHasNoWordProgress(RecordingManifest m) =>
    m.resultRef == null &&
    (m.liveCoveredBytes ?? 0) == 0 &&
    (m.transcribedPrefixBytes ?? 0) == 0 &&
    m.owedRanges.isEmpty;

/// Shared manifest predicate used by both the startup junk sweep and the
/// journal scanner's absent-`.pcm` branch.
///
/// Requires [durationMs] computed from `max(committedClaimBytes, pcmLength)`
/// (or `committedClaimBytes` when the `.pcm` file is already absent).
JunkManifestVerdict? classifyJunkManifest(
  RecordingManifest m, {
  required int durationMs,
}) {
  if (m.settled || !m.matchesCurrentFormat) return null;
  if (m.cancelled) {
    return const JunkManifestVerdict(state: 'cancelled', reason: 'cancelled');
  }
  if (m.recoveryState != RecordingManifest.recoveryStateSettledUnverified) {
    return null;
  }
  if (m.committedClaimBytes <= 0) return null;
  if (!lastAttemptHasExplicitSilenceEmptyReason(m)) return null;
  if (!manifestHasNoWordProgress(m)) return null;
  if (durationMs >= kShortEmptySilenceMaxDurationMs) return null;
  final String state = m.attempts.last.kind == JournalAttempt.kindUserRetranscribe
      ? 'emptyConfirmed'
      : 'emptyResult';
  return JunkManifestVerdict(
    state: state,
    reason: 'short_silence_empty_result',
  );
}
