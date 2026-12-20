// KL-2 — THE PHONE'S OWN LOOK AT A STRETCH THE RELAY CALLED SILENCE.
//
// The relay's gate (server-core `stt/vad-gate.ts`) measures the RMS level of
// each 20 ms frame and admits a frame above an adaptive threshold that moves
// between its absolute floor (`absoluteFloorDb: -62`) and its fixed threshold
// (`fixedThresholdDb: -45`) with the room's noise. Soft or distant speech in a
// steady noise floor can sit under that threshold for a whole stretch, and the
// relay then stamps `no_voice`.
//
// KL-2b — being above -62 dBFS is not enough: an ordinary room sits around
// -50. The stretch must also MOVE like speech: somewhere in it a 500 ms window
// holds at least 300 ms of frames 3 dB or more above the stretch's own
// reference level and above -62. The reference is the 10th percentile of the
// stretch's frame levels, not the median: in a stretch that is quiet speech
// from end to end the median is the speech itself, while the 10th percentile
// lands on the dips between syllables. Contract:
// docs/rebuild/15-TRANSCRIPTION-FINALS.md, the KL-2 and KL-2b corrections.

import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';

/// The relay gate's absolute floor, in dBFS. Mirrors server-core
/// `stt/vad-gate.ts` `absoluteFloorDb: -62`; `test/pcm_frame_level_test.dart`
/// reads that file and fails when the two differ.
const double kRelayGateFloorDbfs = -62;

/// One analysis frame of 16 kHz mono s16le: 20 ms, the gate's `frameMs: 20`.
const int kGateFrameBytes = 640;

/// KL-2b — how far above the reference a frame must sit to count.
const double kSpeechRiseDb = 3;

/// KL-2b — 500 ms of frames, of which [kSpeechMinFrames] (300 ms) must count.
const int kSpeechWindowFrames = 25;
const int kSpeechMinFrames = 15;

/// KL-2b — the stretch's reference level is this percentile of its frames.
const double kLevelReferencePercentile = 0.10;

/// The level given to a frame of digital zero (log of zero is undefined).
const double kSilentFrameDbfs = -150;

/// The RMS level in dBFS of each frame of [pcm] (16 kHz mono s16le, framed
/// from byte 0 in [kGateFrameBytes] steps). A shorter last frame is a frame,
/// as the gate's `finish()` counts it.
Float32List frameLevelsDbfs(Uint8List pcm) {
  final ByteData d = ByteData.sublistView(pcm);
  final int usable = pcm.length & ~1;
  final Float32List out =
      Float32List((usable + kGateFrameBytes - 1) ~/ kGateFrameBytes);
  for (int k = 0, f = 0; f < usable; k++, f += kGateFrameBytes) {
    final int end = math.min(f + kGateFrameBytes, usable);
    double sumSq = 0;
    for (int i = f; i < end; i += 2) {
      final int s = d.getInt16(i, Endian.little);
      sumSq += s * s;
    }
    final double meanSq = sumSq / ((end - f) >> 1) / (32768.0 * 32768.0);
    out[k] = meanSq <= 0
        ? kSilentFrameDbfs
        : math.max(kSilentFrameDbfs, 10 * math.log(meanSq) / math.ln10);
  }
  return out;
}

/// KL-2b — whether [levels] (one stretch, in order) hold a window of
/// [kSpeechWindowFrames] frames with at least [kSpeechMinFrames] frames that
/// are both [kSpeechRiseDb] above the stretch's reference level and above
/// [kRelayGateFloorDbfs]. A stretch shorter than the window never does.
bool levelsMoveLikeSpeech(Float32List levels) {
  final int n = levels.length;
  if (n < kSpeechWindowFrames) return false;
  final Float32List sorted = Float32List.fromList(levels)..sort();
  final double ref = sorted[((n - 1) * kLevelReferencePercentile).floor()];
  bool counts(double l) => l >= ref + kSpeechRiseDb && l > kRelayGateFloorDbfs;
  int inWindow = 0;
  for (int i = 0; i < n; i++) {
    if (counts(levels[i])) inWindow++;
    if (i >= kSpeechWindowFrames && counts(levels[i - kSpeechWindowFrames])) {
      inWindow--;
    }
    if (inWindow >= kSpeechMinFrames) return true;
  }
  return false;
}

/// Fixed speech ceiling in `apps/server-core/src/stt/vad-gate.ts`
/// (`fixedThresholdDb`). A `< 500 ms` hold above this level for
/// [kShortSyllableMinFrames] contiguous frames counts as a syllable.
const double kShortSyllableFloorDbfs = -45;

/// Minimum contiguous 20 ms frames (100 ms) required to classify a stretch
/// shorter than [kSpeechWindowFrames] as a clear short syllable.
const int kShortSyllableMinFrames = 5;

/// Upper bound (ms) under which an empty `heard_no_words` or standalone
/// `emptyResult` recording without speech-like PCM may be released/swept.
const int kShortEmptySilenceMaxDurationMs = 2000;

/// Duration of [byteCount] PCM bytes in whole milliseconds.
int pcmBytesDurationMs(
  int byteCount, {
  int sampleRate = 16000,
  int bytesPerFrame = 2,
}) {
  if (byteCount <= 0 || sampleRate <= 0 || bytesPerFrame <= 0) return 0;
  return ((byteCount ~/ bytesPerFrame) * 1000) ~/ sampleRate;
}

/// True when 20 ms frame [levels] move like speech (`>= 500 ms` reuses
/// [levelsMoveLikeSpeech]; `< 500 ms` applies a short-syllable guard of
/// [kShortSyllableMinFrames] contiguous frames).
bool hasSpeechLikeAudio(Float32List levels, {int? durationMs}) {
  final int n = levels.length;
  final bool underWindow =
      durationMs != null ? durationMs < 500 : n < kSpeechWindowFrames;
  if (!underWindow && n >= kSpeechWindowFrames) {
    return levelsMoveLikeSpeech(levels);
  }
  if (n < kShortSyllableMinFrames) return false;
  final Float32List sorted = Float32List.fromList(levels)..sort();
  final double ref = sorted[((n - 1) * kLevelReferencePercentile).floor()];
  bool syllabic(double l) =>
      l > kShortSyllableFloorDbfs ||
      (l >= ref + kSpeechRiseDb && l > kRelayGateFloorDbfs);
  int run = 0;
  for (int i = 0; i < n; i++) {
    if (syllabic(levels[i])) {
      run++;
      if (run >= kShortSyllableMinFrames) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

/// [frameLevelsDbfs] on another isolate. Top-level so the closure carries
/// [pcm] and nothing else.
Future<Float32List> frameLevelsOffThread(Uint8List pcm) =>
    Isolate.run(() => frameLevelsDbfs(pcm));

/// [levelsMoveLikeSpeech] on another isolate (a 30-minute stretch is 90,000
/// levels to sort).
Future<bool> levelsMoveLikeSpeechOffThread(Float32List levels) =>
    Isolate.run(() => levelsMoveLikeSpeech(levels));

/// [hasSpeechLikeAudio] on another isolate.
Future<bool> hasSpeechLikeAudioOffThread(
  Float32List levels, {
  int? durationMs,
}) =>
    Isolate.run(() => hasSpeechLikeAudio(levels, durationMs: durationMs));
