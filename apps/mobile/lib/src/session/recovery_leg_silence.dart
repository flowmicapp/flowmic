// KL-1 / KL-2 / KL-2b — WHEN AN AUTOMATIC REPLAY MAY TAKE THE RELAY'S WORD FOR SILENCE.
//
// A `part` of recovery_journal_leg.dart, beside recovery_leg_settle.dart
// (782 of its 800 lines). Contract: docs/rebuild/15-TRANSCRIPTION-FINALS.md,
// the RC6 F3 corrections of 2026-12-16 (KL-1, KL-2, KL-2b).

part of 'recovery_journal_leg.dart';

extension RecoveryJournalLegSilence on RecoveryJournalLeg {
  /// Automatic empty-final silence release (REC, 2026-12-18): removes the old
  /// prior-words requirement (KL-1) when explicit [emptyReason] is
  /// `'no_voice'` (any length) or `'heard_no_words'` under 2000 ms, format
  /// matches the probe, and phone-side PCM shows no speech-like level
  /// ([hasSpeechLikeAudio], fail-closed on read problems).
  Future<bool> _silenceMayRelease(
    RecoveryIdentity identity,
    _Candidate c,
    String? emptyReason,
  ) async {
    if (!c.manifest.matchesCurrentFormat) return false;
    final int durationMs = pcmBytesDurationMs(
      c.range.length,
      sampleRate: c.manifest.format.sampleRate,
      bytesPerFrame: c.manifest.format.bytesPerFrame,
    );
    if (!silenceEmptyReasonMayCheckPcm(emptyReason, durationMs)) return false;
    final bool sound = await _stretchHasSound(identity, c);
    diag('audio.recovery.silence_verdict', <String, Object?>{
      'recording_id': identity.recordingId,
      'attempt_id': identity.attemptId,
      'empty_reason': emptyReason,
      'duration_ms': durationMs,
      'sound_above_floor': sound,
    });
    return !sound;
  }

  /// KL-2 / KL-2b / REC — bounded 64 s block read + frame-level speech check.
  /// Fail closed (`true`) on any read error so corrupted audio is never deleted.
  Future<bool> _stretchHasSound(RecoveryIdentity identity, _Candidate c) =>
      pcmRangeHasSpeechLikeAudio(
        _fs,
        _pcmPathOf(identity.recordingId),
        start: c.range.start,
        end: c.range.end,
      );
}
