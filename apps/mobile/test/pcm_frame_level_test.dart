// KL-2 / KL-2b — the phone's frame levels against the relay gate's floor,
// and whether they move like speech.
//
// SPEC-REF:
//   lib/src/audio/pcm_frame_level.dart
//   apps/server-core/src/stt/vad-gate.ts (`absoluteFloorDb`, `frameDb`)
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md, the KL-2 and KL-2b corrections
//
// Fixtures are sine tones and seeded white noise at a stated RMS level in
// dBFS, the gate's own unit.

import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flowmic/src/audio/pcm_frame_level.dart';
import 'package:flutter_test/flutter_test.dart';

/// [ms] of a 200 Hz sine whose RMS is [dbfs] (null ⇒ digital zero).
Uint8List _tone(int ms, double? dbfs) {
  final int n = ms * 16;
  final ByteData d = ByteData(n * 2);
  if (dbfs != null) {
    final double peak = math.pow(10, dbfs / 20) * math.sqrt2 * 32768;
    for (int i = 0; i < n; i++) {
      d.setInt16(i * 2, (peak * math.sin(2 * math.pi * 200 * i / 16000)).round(),
          Endian.little);
    }
  }
  return d.buffer.asUint8List();
}

/// [ms] of seeded uniform white noise whose RMS is [dbfs].
Uint8List _noise(int ms, double dbfs, math.Random rnd) {
  final int n = ms * 16;
  final ByteData d = ByteData(n * 2);
  // Uniform on [-a, a] has RMS a / sqrt(3).
  final double a = math.pow(10, dbfs / 20) * math.sqrt(3) * 32768;
  for (int i = 0; i < n; i++) {
    d.setInt16(i * 2, ((rnd.nextDouble() * 2 - 1) * a).round(), Endian.little);
  }
  return d.buffer.asUint8List();
}

Uint8List _cat(List<Uint8List> parts) =>
    Uint8List.fromList(<int>[for (final Uint8List p in parts) ...p]);

bool _moves(Uint8List pcm) => levelsMoveLikeSpeech(frameLevelsDbfs(pcm));

void main() {
  test('frame levels: a -50 dBFS tone reads -50, digital zero reads the '
      'silent level, a partial last frame is a frame', () {
    final Float32List l = frameLevelsDbfs(_cat(<Uint8List>[
      _tone(100, -50),
      _tone(100, null),
      Uint8List.sublistView(_tone(20, -40), 0, 200),
    ]));
    expect(l, hasLength(11));
    expect(l.first, closeTo(-50, 0.2));
    expect(l[6], kSilentFrameDbfs);
    expect(l.last, closeTo(-40, 0.5));
  });

  test('digital silence is released', () {
    expect(_moves(_tone(10000, null)), isFalse);
  });

  test('steady -50 dBFS room noise is released: above the floor, but it '
      'does not move', () {
    expect(_moves(_noise(10000, -50, math.Random(1))), isFalse);
  });

  test('-50 dBFS noise with a faint syllable pattern 4 dB above it is kept', () {
    final math.Random rnd = math.Random(2);
    final Uint8List pcm = _cat(<Uint8List>[
      _noise(4000, -50, rnd),
      for (int i = 0; i < 6; i++) ...<Uint8List>[
        _noise(250, -46, rnd),
        _noise(150, -50, rnd),
      ],
      _noise(4000, -50, rnd),
    ]);
    expect(_moves(pcm), isTrue);
  });

  test('quiet speech from end to end is kept: the reference is the low '
      'percentile (the dips between syllables), not the median', () {
    final math.Random rnd = math.Random(3);
    final Uint8List pcm = _cat(<Uint8List>[
      for (int i = 0; i < 40; i++) ...<Uint8List>[
        _tone(200, -54),
        _noise(60, -66, rnd),
      ],
    ]);
    expect(_moves(pcm), isTrue);
  });

  test('a pattern that moves entirely under -62 dBFS is released', () {
    final math.Random rnd = math.Random(4);
    final Uint8List pcm = _cat(<Uint8List>[
      for (int i = 0; i < 20; i++) ...<Uint8List>[
        _tone(250, -66),
        _noise(150, -75, rnd),
      ],
    ]);
    expect(_moves(pcm), isFalse);
  });

  test('a stretch shorter than the 500 ms window is released by levelsMoveLikeSpeech', () {
    expect(_moves(_tone(400, -40)), isFalse);
  });

  test('the floor mirrors the relay gate\'s absoluteFloorDb', () {
    final String src = File('../server-core/src/stt/vad-gate.ts').readAsStringSync();
    final RegExpMatch? m = RegExp(r'absoluteFloorDb:\s*(-?\d+)').firstMatch(src);
    expect(m, isNotNull, reason: 'vad-gate.ts no longer names absoluteFloorDb');
    expect(double.parse(m!.group(1)!), kRelayGateFloorDbfs);
    expect(RegExp(r'frameMs:\s*20\b').hasMatch(src), isTrue,
        reason: 'kGateFrameBytes is 20 ms of 16 kHz s16le');
  });

  test('off the UI isolate: the same answers', () async {
    final Float32List speech = await frameLevelsOffThread(_cat(<Uint8List>[
      for (int i = 0; i < 10; i++) ...<Uint8List>[_tone(200, -54), _tone(60, null)],
    ]));
    expect(await levelsMoveLikeSpeechOffThread(speech), isTrue);
    expect(await levelsMoveLikeSpeechOffThread(await frameLevelsOffThread(_tone(3000, -50))),
        isFalse);
  });

  group('hasSpeechLikeAudio (< 500 ms short-syllable guard)', () {
    test('mirrors the relay gate fixedThresholdDb for short clear syllables', () {
      final String src =
          File('../server-core/src/stt/vad-gate.ts').readAsStringSync();
      final RegExpMatch? m =
          RegExp(r'fixedThresholdDb:\s*(-?\d+)').firstMatch(src);
      expect(m, isNotNull, reason: 'vad-gate.ts no longer names fixedThresholdDb');
      expect(double.parse(m!.group(1)!), kShortSyllableFloorDbfs);
    });

    test('negative control: 400 ms and 485 ms partial-frame clear syllables are kept', () async {
      final Uint8List solid = _tone(400, -40);
      final Uint8List partial485 = _tone(485, -40);
      final Uint8List modulated = _cat(<Uint8List>[
        _tone(100, -56),
        _tone(200, -46),
        _tone(100, -56),
      ]);
      expect(frameLevelsDbfs(partial485).length, kSpeechWindowFrames);
      expect(
          hasSpeechLikeAudio(frameLevelsDbfs(partial485),
              durationMs: pcmBytesDurationMs(partial485.length)),
          isTrue);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(_tone(500, -50)), durationMs: 500),
          isFalse);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(solid)), isTrue);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(modulated)), isTrue);
      expect(
          await hasSpeechLikeAudioOffThread(await frameLevelsOffThread(solid)),
          isTrue);
    });

    test('short silence, steady -50 noise, and 40 ms click are released', () {
      expect(hasSpeechLikeAudio(frameLevelsDbfs(_tone(400, null))), isFalse);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(_tone(400, -50))), isFalse);
      final Uint8List subFloor = _cat(<Uint8List>[
        _tone(100, -69),
        _tone(200, -64),
        _tone(100, -69),
      ]);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(subFloor)), isFalse);
      final Uint8List clickOnly = _cat(<Uint8List>[
        _tone(160, -55),
        _tone(40, -25),
        _tone(200, -55),
      ]);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(clickOnly)), isFalse);
      expect(hasSpeechLikeAudio(frameLevelsDbfs(_tone(60, -35))), isFalse);
    });
  });
}
