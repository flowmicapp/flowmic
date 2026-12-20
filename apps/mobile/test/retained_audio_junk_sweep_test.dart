// Card RECL item 4 core — crash-safe scanner, junk sweep rules, and controls.

import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flowmic/src/audio/retained_audio_deleted.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/session/recording_words.dart';
import 'package:flowmic/src/session/recovery_backoff.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_persistence.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/temp_teardown.dart';

const int _bytesPerSec = 32000;

Uint8List _tonePcm(int ms, double? dbfs) {
  final int n = (ms * 16000) ~/ 1000;
  final Int16List s = Int16List(n);
  if (dbfs != null) {
    final double amp = math.min(32767.0, 32767.0 * math.pow(10, dbfs / 20));
    for (int i = 0; i < n; i++) {
      s[i] = (amp * math.sin(2 * math.pi * 440 * i / 16000)).round();
    }
  }
  return Uint8List.view(s.buffer);
}

Uint8List _speechModulatedPcm(int cycles) {
  final BytesBuilder out = BytesBuilder(copy: false);
  for (int i = 0; i < cycles; i++) {
    out.add(_tonePcm(200, -48));
    out.add(_tonePcm(100, -68));
  }
  return out.takeBytes();
}

class _TrackingFs implements JournalFileSystem {
  _TrackingFs(this._inner);

  final JournalFileSystem _inner;
  final List<String> deletedPaths = <String>[];
  bool failPcmDelete = false;
  bool failManifestDelete = false;

  @override
  Future<void> ensureDirectory(String p) => _inner.ensureDirectory(p);
  @override
  Future<bool> exists(String p) => _inner.exists(p);
  @override
  Future<int> lengthOf(String p) => _inner.lengthOf(p);
  @override
  Future<Uint8List> readBytes(String p) => _inner.readBytes(p);
  @override
  Future<Uint8List> readRange(String p, int s, int e) => _inner.readRange(p, s, e);
  @override
  Future<void> writeBytes(String p, Uint8List b, {bool flush = true}) =>
      _inner.writeBytes(p, b, flush: flush);
  @override
  Future<JournalFileHandle> openAppend(String p) => _inner.openAppend(p);
  @override
  Future<void> rename(String f, String t) => _inner.rename(f, t);
  @override
  Future<List<String>> listNames(String d) => _inner.listNames(d);

  @override
  Future<void> deleteFile(String path) async {
    if (failPcmDelete && path.endsWith(RetainedAudioJournal.pcmSuffix)) {
      throw const FileSystemException('pcm delete refused');
    }
    if (failManifestDelete &&
        path.endsWith(RetainedAudioJournal.manifestSuffix)) {
      throw const FileSystemException('manifest delete refused');
    }
    deletedPaths.add(path);
    await _inner.deleteFile(path);
  }
}

class _FailingReadPersistence extends InMemoryTimelinePersistence {
  @override
  Future<List<TimelineEntry>> loadAll() =>
      throw StateError('storage unreadable');
}

Future<void> _writeManifest(
  Directory dir,
  RecordingManifest manifest, {
  Uint8List? pcm,
  int? modifiedAtMs,
}) async {
  final String sep = Platform.pathSeparator;
  if (pcm != null) {
    final File pcmFile = File(
        '${dir.path}$sep${manifest.recordingId}${RetainedAudioJournal.pcmSuffix}');
    await pcmFile.writeAsBytes(pcm, flush: true);
    if (modifiedAtMs != null) {
      await pcmFile.setLastModified(
          DateTime.fromMillisecondsSinceEpoch(modifiedAtMs));
    }
  }
  final File mfFile = File(
      '${dir.path}$sep${manifest.recordingId}${RetainedAudioJournal.manifestSuffix}');
  await mfFile.writeAsString(jsonEncode(manifest.toJson()), flush: true);
  if (modifiedAtMs != null) {
    await mfFile.setLastModified(
        DateTime.fromMillisecondsSinceEpoch(modifiedAtMs));
  }
}

RecordingManifest _emptyResultManifest(
  String id, {
  required int claimBytes,
  String? emptyReason = RecordingManifest.emptyReasonNoVoice,
  bool sawError = false,
  String kind = 'auto_retry',
  int startedAtMs = 1000,
  String? resultRef,
  int? liveCoveredBytes,
  List<OwedRange> owedRanges = const <OwedRange>[],
  AudioJournalFormat format = AudioJournalFormat.current,
  int formatVersion = RecordingManifest.currentFormatVersion,
}) =>
    RecordingManifest(
      recordingId: id,
      format: format,
      formatVersion: formatVersion,
      committedClaimBytes: claimBytes,
      recoveryState: RecordingManifest.recoveryStateSettledUnverified,
      resultRef: resultRef,
      liveCoveredBytes: liveCoveredBytes,
      owedRanges: owedRanges,
      attempts: <JournalAttempt>[
        JournalAttempt(
          attemptId: 'a0',
          startedAtMs: startedAtMs,
          outcome: JournalAttempt.outcomeSettledUnverified,
          kind: kind,
          failureCode: JournalAttempt.failureCodeEmptyResult,
          emptyReason: emptyReason,
          sawError: sawError,
        ),
      ],
    );

void main() {
  test(
      'sweepJunk deletes cancelled and < 2 s silent emptyResult / emptyConfirmed with diag lines and PCM-first order',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-core-');
    addTearDown(() => removeTempDir(tmp));
    const int clockMs = 30 * 3600 * 1000;
    final int agedMs = clockMs - const Duration(minutes: 5).inMilliseconds;
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => clockMs);
    await store.open();
    addTearDown(store.dispose);
    final _TrackingFs fs = _TrackingFs(const IoJournalFileSystem());
    final DeletedRecordings deleted = DeletedRecordings();

    // (a) Cancelled
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );

    // (b) < 2000 ms clean silent emptyConfirmed (no 24h wait; same silence rule)
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-ec-short',
        claimBytes: _bytesPerSec,
        kind: JournalAttempt.kindUserRetranscribe,
        startedAtMs: clockMs - 60 * 1000,
        emptyReason: RecordingManifest.emptyReasonNoVoice,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );

    // (c) < 2000 ms explicit empty_reason no-words silent emptyResult
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-er-short-nv',
          claimBytes: _bytesPerSec, emptyReason: RecordingManifest.emptyReasonNoVoice),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-er-short-hnw',
          claimBytes: _bytesPerSec ~/ 2,
          emptyReason: RecordingManifest.emptyReasonHeardNoWords),
      pcm: _tonePcm(500, null),
      modifiedAtMs: agedMs,
    );

    DiagLog.instance.clear();
    final int count = await store.sweepJunk(
      deleted: deleted,
      hasWords: (RecordingManifest _) async => false,
      journalFs: fs,
    );

    expect(count, 4);
    for (final String id in <String>[
      'rec-cancel',
      'rec-ec-short',
      'rec-er-short-nv',
      'rec-er-short-hnw',
    ]) {
      expect(deleted.contains(id), isTrue);
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.pcmSuffix}')
              .existsSync(),
          isFalse);
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.manifestSuffix}')
              .existsSync(),
          isFalse);
      final int pcmIdx = fs.deletedPaths
          .indexWhere((String p) => p.endsWith('$id.pcm'));
      final int mfIdx = fs.deletedPaths
          .indexWhere((String p) => p.endsWith('$id.manifest.json'));
      expect(pcmIdx, greaterThanOrEqualTo(0));
      expect(pcmIdx, lessThan(mfIdx), reason: 'PCM must delete before manifest');
    }

    final List<String> lines = DiagLog.instance
        .snapshot()
        .where((String l) => l.contains('audio.sweep.deleted'))
        .toList();
    expect(lines, hasLength(4));
    expect(
        lines.any((String l) =>
            l.contains('recording_id=rec-cancel') &&
            l.contains('state=cancelled') &&
            l.contains('duration_ms=1000') &&
            l.contains('reason=cancelled')),
        isTrue);
    expect(
        lines.any((String l) =>
            l.contains('recording_id=rec-ec-short') &&
            l.contains('state=emptyConfirmed') &&
            l.contains('duration_ms=1000') &&
            l.contains('reason=short_silence_empty_result')),
        isTrue);
    expect(
        lines.any((String l) =>
            l.contains('recording_id=rec-er-short-nv') &&
            l.contains('state=emptyResult') &&
            l.contains('duration_ms=1000') &&
            l.contains('reason=short_silence_empty_result')),
        isTrue);
  });

  test('sweepJunk skips protected states, words, errors, mismatches, republish, current, deleted, and unknown formats',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-skip-');
    addTearDown(() => removeTempDir(tmp));
    const int clockMs = 30 * 3600 * 1000;
    final int agedMs = clockMs - const Duration(minutes: 5).inMilliseconds;
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => clockMs);
    await store.open();
    addTearDown(store.dispose);
    final DeletedRecordings deleted = DeletedRecordings()..mark('rec-in-deleted');

    // Protected / real-loss & non-junk candidates (all aged > 60 s so protection
    // is tested directly rather than skipped by recent-modify guard).
    await _writeManifest(tmp, _emptyResultManifest('rec-no-reason', claimBytes: _bytesPerSec, emptyReason: null), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-saw-err', claimBytes: _bytesPerSec, sawError: true), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-ec-saw-err-no-reason', claimBytes: _bytesPerSec, kind: JournalAttempt.kindUserRetranscribe, sawError: true, emptyReason: null), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-ec-prev-clean-then-err',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecordingManifest.recoveryStateSettledUnverified,
        attempts: <JournalAttempt>[
          JournalAttempt(
            attemptId: 'a0',
            startedAtMs: 1000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            kind: 'auto_retry',
            failureCode: JournalAttempt.failureCodeEmptyResult,
            emptyReason: RecordingManifest.emptyReasonNoVoice,
          ),
          JournalAttempt(
            attemptId: 'u1',
            startedAtMs: 2000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            kind: JournalAttempt.kindUserRetranscribe,
            failureCode: JournalAttempt.failureCodeEmptyResult,
            emptyReason: null,
            sawError: true,
          ),
        ],
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-unverified-stretch',
        claimBytes: _bytesPerSec,
        kind: JournalAttempt.kindUserRetranscribe,
        owedRanges: const <OwedRange>[
          OwedRange(start: 0, end: 16000, done: OwedRange.doneUnverified),
        ],
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-transcribed-prefix',
        claimBytes: _bytesPerSec,
        owedRanges: const <OwedRange>[
          OwedRange(start: 16000, end: 32000, done: OwedRange.doneEmpty),
        ],
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-ec-5s',
        claimBytes: _bytesPerSec * 5,
        kind: JournalAttempt.kindUserRetranscribe,
      ),
      pcm: _tonePcm(5000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-trunc-5s', claimBytes: _bytesPerSec * 5),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-short-mismatch', claimBytes: _bytesPerSec),
      pcm: _tonePcm(500, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-zero-pcm', claimBytes: _bytesPerSec),
      pcm: Uint8List(0),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(tmp, _emptyResultManifest('rec-long', claimBytes: _bytesPerSec * 2), pcm: _tonePcm(2000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-speech', claimBytes: 1500 * 32), pcm: _speechModulatedPcm(5), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-syllable', claimBytes: 400 * 32), pcm: _tonePcm(400, -40), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-has-ref', claimBytes: _bytesPerSec, resultRef: 'row-1'), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-has-live', claimBytes: _bytesPerSec, liveCoveredBytes: 100), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-has-owed', claimBytes: _bytesPerSec, owedRanges: const <OwedRange>[OwedRange(start: 0, end: 100)]), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, _emptyResultManifest('rec-has-timeline', claimBytes: _bytesPerSec), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, const RecordingManifest(recordingId: 'rec-republish', committedClaimBytes: _bytesPerSec, cancelled: true), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(tmp, const RecordingManifest(recordingId: 'rec-in-deleted', committedClaimBytes: _bytesPerSec, cancelled: true), pcm: _tonePcm(1000, null), modifiedAtMs: agedMs);
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-bad-fmt',
        format: AudioJournalFormat(sampleRate: 48000),
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-bad-ver',
        formatVersion: 99,
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-link-loss',
        committedClaimBytes: _bytesPerSec,
        interruptReason: JournalInterrupt.linkLoss,
        recoveryState: RecoveryQueueState.pending,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );

    final int deletedCount = await store.sweepJunk(
      deleted: deleted,
      shouldSkip: (String id) => id == 'rec-republish',
      hasWords: (RecordingManifest m) async => m.recordingId == 'rec-has-timeline',
    );

    expect(deletedCount, 0);
    for (final String id in <String>[
      'rec-no-reason',
      'rec-saw-err',
      'rec-ec-saw-err-no-reason',
      'rec-ec-prev-clean-then-err',
      'rec-unverified-stretch',
      'rec-transcribed-prefix',
      'rec-ec-5s',
      'rec-trunc-5s',
      'rec-short-mismatch',
      'rec-zero-pcm',
      'rec-long',
      'rec-speech',
      'rec-syllable',
      'rec-has-ref',
      'rec-has-live',
      'rec-has-owed',
      'rec-has-timeline',
      'rec-republish',
      'rec-in-deleted',
      'rec-bad-fmt',
      'rec-bad-ver',
      'rec-link-loss',
    ]) {
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.manifestSuffix}')
              .existsSync(),
          isTrue,
          reason: '$id must be kept');
    }
  });

  test(
      'crash between .pcm and manifest delete keeps deletedRecordings mark, leaves scanner clean (bytesReleased, not unreadable), and finishes on next sweep; .pcm failure preserves both',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-crash-');
    addTearDown(() => removeTempDir(tmp));
    const int hours30 = 30 * 3600 * 1000;
    final int agedMs = hours30 - const Duration(minutes: 5).inMilliseconds;
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => hours30);
    await store.open();
    addTearDown(store.dispose);
    final _TrackingFs fs = _TrackingFs(const IoJournalFileSystem());
    final DeletedRecordings deleted = DeletedRecordings();

    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-crash-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-crash-er', claimBytes: _bytesPerSec),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-fail-pcm',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );

    // 1. Refuse .pcm delete on rec-fail-pcm -> both files stay, claim released.
    fs.failPcmDelete = true;
    await store.sweepJunk(
      deleted: deleted,
      shouldSkip: (String id) => id != 'rec-fail-pcm',
      hasWords: (_) async => false,
      journalFs: fs,
    );
    expect(deleted.contains('rec-fail-pcm'), isFalse);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-fail-pcm${RetainedAudioJournal.pcmSuffix}')
            .existsSync(),
        isTrue);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-fail-pcm${RetainedAudioJournal.manifestSuffix}')
            .existsSync(),
        isTrue);

    // 2. Crash after .pcm delete before manifest delete on cancel + short emptyResult:
    //    deletedRecordings mark MUST remain held in-process after .pcm is gone.
    fs.failPcmDelete = false;
    fs.failManifestDelete = true;
    await store.sweepJunk(
      deleted: deleted,
      hasWords: (_) async => false,
      journalFs: fs,
    );
    for (final String id in <String>['rec-crash-cancel', 'rec-crash-er']) {
      expect(deleted.contains(id), isTrue,
          reason: '.pcm was unlinked; keep deletedRecordings mark until next start');
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.pcmSuffix}')
              .existsSync(),
          isFalse);
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.manifestSuffix}')
              .existsSync(),
          isTrue);
    }

    // Fresh process scanner: with hasWords provided, treats both as bytesReleased,
    // never setting claimAheadOfObserved or stamping claimAheadOfObservedAt.
    final List<RecordingScan> scans = await RetainedAudioJournalScan.scan(
      dirPath: tmp.path,
      hasWords: (_) async => false,
    );
    for (final String id in <String>['rec-crash-cancel', 'rec-crash-er']) {
      final RecordingScan scan =
          scans.singleWhere((RecordingScan s) => s.recordingId == id);
      expect(scan.bytesReleased, isTrue);
      expect(scan.claimAheadOfObserved, isFalse);
      expect(scan.manifest!.claimAheadOfObservedAt, isNull);
    }

    // 3. Next start sweep (fresh DeletedRecordings) finishes deleting leftover manifests + rec-fail-pcm.
    fs.failManifestDelete = false;
    final int nextCount = await store.sweepJunk(
      deleted: DeletedRecordings(),
      hasWords: (_) async => false,
      journalFs: fs,
    );
    expect(nextCount, 3);
    for (final String id in <String>[
      'rec-crash-cancel',
      'rec-crash-er',
      'rec-fail-pcm',
    ]) {
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.manifestSuffix}')
              .existsSync(),
          isFalse);
    }
  });

  test(
      'scanner absent-.pcm release uses shared predicate (never hides 5 s claim-ahead, 0-byte .pcm, sawError, or timeline words)',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-scan-');
    addTearDown(() => removeTempDir(tmp));
    final TimelineStore timeline = newTestStore();
    addTearDown(timeline.dispose);
    final TimelineEntry entry = timeline.buildFromUtterance(
      clientId: 'u-words',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'kept words',
      articleId: RetainedAudioSpill.sessionKeyOf('rec-scan-words-nopcm'),
      articleOffsetMs: 0,
    );
    await timeline.awaitPersisted(entry.id);

    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-scan-cancel-nopcm',
        committedClaimBytes: _bytesPerSec * 5,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-scan-er-nopcm', claimBytes: _bytesPerSec),
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-scan-5s-nopcm', claimBytes: _bytesPerSec * 5),
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-scan-zero-pcm', claimBytes: _bytesPerSec),
      pcm: Uint8List(0),
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-scan-err-nopcm',
        claimBytes: _bytesPerSec,
        kind: JournalAttempt.kindUserRetranscribe,
        sawError: true,
        emptyReason: null,
      ),
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-scan-words-nopcm', claimBytes: _bytesPerSec),
    );

    final List<RecordingScan> scans = await RetainedAudioJournalScan.scan(
      dirPath: tmp.path,
      hasWords: (RecordingManifest m) => recordingMayHaveWords(timeline, m),
    );

    for (final String releasedId in <String>[
      'rec-scan-cancel-nopcm',
      'rec-scan-er-nopcm',
    ]) {
      final RecordingScan s =
          scans.singleWhere((RecordingScan r) => r.recordingId == releasedId);
      expect(s.bytesReleased, isTrue, reason: '$releasedId should release');
      expect(s.claimAheadOfObserved, isFalse);
    }

    for (final String keptId in <String>[
      'rec-scan-5s-nopcm',
      'rec-scan-zero-pcm',
      'rec-scan-err-nopcm',
      'rec-scan-words-nopcm',
    ]) {
      final RecordingScan s =
          scans.singleWhere((RecordingScan r) => r.recordingId == keptId);
      expect(s.bytesReleased, isFalse, reason: '$keptId must never hide');
      expect(s.claimAheadOfObserved, isTrue);
    }
  });

  test('recordingMayHaveWords fails closed when timeline read fails', () async {
    final TimelineStore ok = newTestStore();
    addTearDown(ok.dispose);
    final TimelineStore broken =
        newTestStore(persistence: _FailingReadPersistence());
    addTearDown(broken.dispose);

    final RecordingManifest plain = _emptyResultManifest('rec-w', claimBytes: _bytesPerSec);
    expect(await recordingMayHaveWords(ok, plain), isFalse);

    final TimelineEntry entry = ok.buildFromUtterance(
      clientId: 'u1',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'hello',
      articleId: RetainedAudioSpill.sessionKeyOf('rec-w'),
      articleOffsetMs: 0,
    );
    await ok.awaitPersisted(entry.id);
    expect(await recordingMayHaveWords(ok, plain), isTrue);
    expect(await recordingMayHaveWords(broken, plain), isTrue);
  });

  test(
      'omitting hasWords fails closed (keeps emptyResult / emptyConfirmed in scanner and sweepJunk)',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-omit-hw-');
    addTearDown(() => removeTempDir(tmp));
    const int clockMs = 30 * 3600 * 1000;
    final int agedMs = clockMs - const Duration(minutes: 5).inMilliseconds;
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => clockMs);
    await store.open();
    addTearDown(store.dispose);

    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-omit-er', claimBytes: _bytesPerSec),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest(
        'rec-omit-ec',
        claimBytes: _bytesPerSec,
        kind: JournalAttempt.kindUserRetranscribe,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: agedMs,
    );
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-omit-nopcm', claimBytes: _bytesPerSec),
      modifiedAtMs: agedMs,
    );

    // Omitting hasWords must fail closed: sweepJunk keeps all, scanner does not release.
    expect(await store.sweepJunk(), 0);
    for (final String id in <String>['rec-omit-er', 'rec-omit-ec']) {
      expect(
        File('${tmp.path}${Platform.pathSeparator}$id${RetainedAudioJournal.pcmSuffix}')
            .existsSync(),
        isTrue,
      );
    }

    // Separate scan directory without hasWords avoids claimAheadOfObservedAt write
    // bumping manifest mtime before sweepJunk runs.
    final Directory scanDir =
        await Directory.systemTemp.createTemp('flowmic-recl-omit-scan-');
    addTearDown(() => removeTempDir(scanDir));
    await _writeManifest(
      scanDir,
      _emptyResultManifest('rec-omit-scan-only', claimBytes: _bytesPerSec),
      modifiedAtMs: agedMs,
    );
    final List<RecordingScan> scansNoHw = await RetainedAudioJournalScan.scan(
      dirPath: scanDir.path,
    );
    final RecordingScan scanNoHw = scansNoHw
        .singleWhere((RecordingScan s) => s.recordingId == 'rec-omit-scan-only');
    expect(scanNoHw.bytesReleased, isFalse,
        reason: 'omitted hasWords fails closed and must not release');
    expect(scanNoHw.claimAheadOfObserved, isTrue);

    // Providing hasWords = false releases and sweeps normally.
    final List<RecordingScan> scansWithHw = await RetainedAudioJournalScan.scan(
      dirPath: tmp.path,
      hasWords: (_) async => false,
    );
    expect(
      scansWithHw
          .singleWhere((RecordingScan s) => s.recordingId == 'rec-omit-nopcm')
          .bytesReleased,
      isTrue,
    );
    expect(await store.sweepJunk(hasWords: (_) async => false), 3);
  });

  test(
      'sweepJunk skips recordings whose manifest or .pcm was modified within 60 s and sweeps once aged',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-recent-');
    addTearDown(() => removeTempDir(tmp));
    int nowMs = 1_800_000_000_000;
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => nowMs);
    await store.open();
    addTearDown(store.dispose);

    // 1. Fresh manifest (10 s ago), old .pcm (5 min ago) -> skipped
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-fresh-mf',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: nowMs - const Duration(minutes: 5).inMilliseconds,
    );
    await File('${tmp.path}${Platform.pathSeparator}rec-fresh-mf${RetainedAudioJournal.manifestSuffix}')
        .setLastModified(DateTime.fromMillisecondsSinceEpoch(
            nowMs - const Duration(seconds: 10).inMilliseconds));

    // 2. Old manifest (5 min ago), fresh .pcm (10 s ago) -> skipped
    await _writeManifest(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-fresh-pcm',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: nowMs - const Duration(minutes: 5).inMilliseconds,
    );
    await File('${tmp.path}${Platform.pathSeparator}rec-fresh-pcm${RetainedAudioJournal.pcmSuffix}')
        .setLastModified(DateTime.fromMillisecondsSinceEpoch(
            nowMs - const Duration(seconds: 10).inMilliseconds));

    // 3. Aged > 60 s -> deleted on this sweep
    await _writeManifest(
      tmp,
      _emptyResultManifest('rec-aged-ok', claimBytes: _bytesPerSec),
      pcm: _tonePcm(1000, null),
      modifiedAtMs: nowMs - const Duration(seconds: 61).inMilliseconds,
    );

    expect(await store.sweepJunk(hasWords: (_) async => false), 1);
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-aged-ok.pcm').existsSync(),
      isFalse,
    );
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-fresh-mf.pcm').existsSync(),
      isTrue,
    );
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-fresh-pcm.pcm').existsSync(),
      isTrue,
    );

    // Advance clock past 60 s: previously skipped recordings are now swept.
    nowMs += const Duration(seconds: 60).inMilliseconds;
    expect(await store.sweepJunk(hasWords: (_) async => false), 2);
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-fresh-mf.pcm').existsSync(),
      isFalse,
    );
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-fresh-pcm.pcm').existsSync(),
      isFalse,
    );
  });
}
