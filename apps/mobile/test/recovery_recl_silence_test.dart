// Card RECL item 2 — auto recovery leg silent empty-final release and real-loss controls.

import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/session/pending_recovery_store.dart';
import 'package:flowmic/src/session/recovery_gate.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/session/recovery_leg_policy.dart';
import 'package:flowmic/src/session/recovery_settle.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

const int _bytesPerSec = 32000;
const List<String> _tierACaps = <String>[
  kCapabilityCoverageReceipt,
  kCapabilityDeliveryNoneSafe,
  kCapabilityIdempotentOperation,
];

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

class _AlwaysSafeLegacyVerifier extends LegacyServerVerifier {
  const _AlwaysSafeLegacyVerifier();

  @override
  bool isVerifiedSafeLegacy(ServerCapabilities caps) => true;
}

class _ReclFs implements JournalFileSystem {
  _ReclFs(this._inner);

  final JournalFileSystem _inner;
  bool throwOnReadRange = false;
  bool shortReadRange = false;

  @override
  Future<void> ensureDirectory(String p) => _inner.ensureDirectory(p);
  @override
  Future<bool> exists(String p) => _inner.exists(p);
  @override
  Future<int> lengthOf(String p) => _inner.lengthOf(p);
  @override
  Future<Uint8List> readBytes(String p) => _inner.readBytes(p);

  @override
  Future<Uint8List> readRange(String p, int s, int e) async {
    if (throwOnReadRange) {
      throw const FileSystemException('simulated read failure');
    }
    final Uint8List full = await _inner.readRange(p, s, e);
    if (shortReadRange && full.length > 1) {
      return Uint8List.sublistView(full, 0, full.length ~/ 2);
    }
    return full;
  }

  @override
  Future<void> writeBytes(String p, Uint8List b, {bool flush = true}) =>
      _inner.writeBytes(p, b, flush: flush);
  @override
  Future<JournalFileHandle> openAppend(String p) => _inner.openAppend(p);
  @override
  Future<void> rename(String f, String t) => _inner.rename(f, t);
  @override
  Future<void> deleteFile(String p) => _inner.deleteFile(p);
  @override
  Future<List<String>> listNames(String d) => _inner.listNames(d);
}

class _ReclTransport extends FakeSocketTransport {
  final List<Map<String, Object?>> starts = <Map<String, Object?>>[];
  int chunkFrames = 0;
  String? emptyReason = kEmptyReasonNoVoice;
  bool endedNormally = true;
  int seqGaps = 0;
  bool emitRetryableErrorOnStop = false;
  bool autoReplyOnStop = true;
  void Function()? onBeforeFinal;

  Map<String, Object?> buildEmptyFinal(Map<String, Object?> s) =>
      <String, Object?>{
        'text': '',
        if (emptyReason != null) 'empty_reason': emptyReason,
        'confidence': 0.9,
        'language': 'zh',
        'segment_idx': 0,
        'is_segment': false,
        'duration_ms': 1000,
        'coverage_receipt_version': 1,
        'fed_frames': chunkFrames,
        'seq_gaps': seqGaps,
        'drops': 0,
        'engine_leg_rollovers': 0,
        'ended_normally': endedNormally,
        'recording_id': s['recording_id'],
        'attempt_id': s['attempt_id'],
        'range_start_sample': s['range_start_sample'],
        'range_end_sample': s['range_end_sample'],
      };

  @override
  void emit(String event, Object? payload) {
    super.emit(event, payload);
    if (event == FlowMicEvents.audioStart && payload is Map<String, Object?>) {
      starts.add(payload);
      chunkFrames = 0;
    }
    if (event == FlowMicEvents.audioChunk) chunkFrames += 1;
    if (event == FlowMicEvents.audioStop && starts.isNotEmpty) {
      final Map<String, Object?> s = starts.last;
      onBeforeFinal?.call();
      if (!autoReplyOnStop) return;
      Future<void>.microtask(() {
        if (emitRetryableErrorOnStop) {
          pushIncoming(FlowMicEvents.sttError, <String, Object?>{
            'code': 'STT_TRANSIENT',
            'message': 'transient engine bounce',
            'retryable': true,
          });
        }
        pushIncoming(FlowMicEvents.sttFinal, buildEmptyFinal(s));
      });
    }
  }
}

class _ReclRig {
  _ReclRig._(this.tmp, this.store, this.spill, this.fs);

  static Future<_ReclRig> open({
    List<String> capabilities = _tierACaps,
    LegacyServerVerifier legacyVerifier = const DenyAllLegacyServerVerifier(),
    RecoveryTimeouts recoveryTimeouts = const RecoveryTimeouts(),
    bool withController = false,
  }) async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-s-');
    final RetainedAudioStore store = RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final _ReclFs fs = _ReclFs(const IoJournalFileSystem());
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
      journalFs: fs,
    );
    final _ReclRig rig = _ReclRig._(tmp, store, spill, fs);
    rig._build(capabilities, legacyVerifier, recoveryTimeouts, withController);
    while (rig.runner.isBusy) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    return rig;
  }

  final Directory tmp;
  final RetainedAudioStore store;
  final RetainedAudioSpill spill;
  final _ReclFs fs;
  late final _ReclTransport transport;
  late final PttSession session;
  late final TimelineStore timeline;
  ChatController? controller;
  late final BackfillRunner runner;
  late final PendingRecoveryStore pending;

  void _build(
    List<String> capabilities,
    LegacyServerVerifier legacyVerifier,
    RecoveryTimeouts timeouts,
    bool withController,
  ) {
    transport = _ReclTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.reconnect.noteServerCapabilities(<String, Object?>{
      'capabilities': capabilities,
    });
    timeline = newTestStore();
    int skewMs = 0;
    if (withController) {
      controller = ChatController(
        outboxStore: newTestOutboxStore(),
        outboxBlobs: newTestOutboxBlobs(),
        session: session,
        store: timeline,
        destination: DestinationController(fixedRecordOnly: true),
        syncGate: TimelineSyncGate(transport: transport),
        localPrefs: InMemoryLocalPrefs(),
        recoveryTimeouts: timeouts,
        recoveryClock: () => DateTime.now().millisecondsSinceEpoch + skewMs,
        recoverySleep: (Duration d) async {
          skewMs += d.inMilliseconds;
        },
      );
      runner = controller!.backfill;
    } else {
      runner = BackfillRunner(
        session: session,
        store: timeline,
        legacyVerifier: legacyVerifier,
        recoveryTimeouts: timeouts,
        clock: () => DateTime.now().millisecondsSinceEpoch + skewMs,
        sleep: (Duration d) async {
          skewMs += d.inMilliseconds;
        },
      );
    }
    pending = PendingRecoveryStore(
      runner: runner,
      sourceLang: () => 'zh',
    );
    transport.pushStatus(SocketStatus.connected);
  }

  Future<void> writeJournal({
    required String id,
    required Uint8List pcm,
    AudioJournalFormat format = AudioJournalFormat.current,
    int formatVersion = RecordingManifest.currentFormatVersion,
  }) async {
    final RetainedAudioJournal j = await RetainedAudioJournal.open(
      dirPath: tmp.path,
      recordingId: id,
      fs: fs,
      format: format,
      configSnapshot: const <String, Object?>{
        kConfigSnapshotMode: 'realtime',
        kConfigSnapshotSourceLang: 'zh',
        kConfigSnapshotPrefsDigest: '',
      },
      commitInterval: const Duration(days: 1),
    );
    await j.appendPcm(pcm);
    await j.close();
    if (formatVersion != RecordingManifest.currentFormatVersion) {
      final String manifestPath =
          '$pathSep$id${RetainedAudioJournal.manifestSuffix}';
      final String raw = String.fromCharCodes(await fs.readBytes(manifestPath));
      final String rewritten = raw.replaceFirst(
        '"formatVersion":${RecordingManifest.currentFormatVersion}',
        '"formatVersion":$formatVersion',
      );
      await fs.writeBytes(
        manifestPath,
        Uint8List.fromList(rewritten.codeUnits),
      );
    }
  }

  String get pathSep => '${tmp.path}${Platform.pathSeparator}';
  File pcmFile(String id) =>
      File('$pathSep$id${RetainedAudioJournal.pcmSuffix}');

  Future<RecordingManifest?> manifestOf(String id) async {
    final String path = '$pathSep$id${RetainedAudioJournal.manifestSuffix}';
    if (!await fs.exists(path)) return null;
    return RecordingManifest.decode(
        String.fromCharCodes(await fs.readBytes(path)));
  }

  Future<void> dispose() async {
    final DateTime deadline = DateTime.now().add(const Duration(seconds: 10));
    while (runner.isBusy && DateTime.now().isBefore(deadline)) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    if (controller != null) {
      debugCancelAsrHealthTicker(controller!);
      await controller!.dispose();
    } else {
      runner.dispose();
    }
    timeline.dispose();
    await session.dispose();
    await spill.dispose();
    await store.dispose();
    await removeTempDir(tmp);
  }
}

void main() {
  group('RECL item 2: auto leg silent empty final release & controls', () {
    test('releases long silent no_voice without prior words on the page',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      await rig.writeJournal(id: 'rec-novoice', pcm: _tonePcm(2500, null));

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-novoice').existsSync(), isFalse);
      final RecordingManifest m = (await rig.manifestOf('rec-novoice'))!;
      expect(m.settled, isTrue);
      expect(await rig.pending.list(), isEmpty);
    });

    test('releases < 2000 ms silent heard_no_words without prior words',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonHeardNoWords;
      await rig.writeJournal(id: 'rec-short-hnw', pcm: _tonePcm(1200, null));

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-short-hnw').existsSync(), isFalse);
      expect((await rig.manifestOf('rec-short-hnw'))!.settled, isTrue);
    });

    test('negative control: >= 2000 ms heard_no_words keeps audio', () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonHeardNoWords;
      final Uint8List pcm = _tonePcm(2000, null);
      await rig.writeJournal(id: 'rec-long-hnw', pcm: pcm);

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-long-hnw').lengthSync(), pcm.length);
      final RecordingManifest m = (await rig.manifestOf('rec-long-hnw'))!;
      expect(m.settled, isFalse);
      expect(m.attempts.last.emptyReason, kEmptyReasonHeardNoWords);
      expect(
          (await rig.pending.list()).single.state, PendingRecoveryState.emptyResult);
    });

    test('negative control: speech-like PCM keeps audio even on no_voice',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      final Uint8List speech = _speechModulatedPcm(4);
      await rig.writeJournal(id: 'rec-speech', pcm: speech);

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-speech').lengthSync(), speech.length);
      expect((await rig.manifestOf('rec-speech'))!.settled, isFalse);
    });

    test('negative control: < 500 ms clear syllable (400 ms and 485 ms partial frame) keeps audio on no_voice & heard_no_words',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      final Uint8List syllable = _tonePcm(400, -40);
      final Uint8List syllable485 = _tonePcm(485, -40);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      await rig.writeJournal(id: 'rec-syllable-nv', pcm: syllable);
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-syllable-nv').lengthSync(), syllable.length);
      expect((await rig.manifestOf('rec-syllable-nv'))!.settled, isFalse);

      await rig.writeJournal(id: 'rec-syllable-485-nv', pcm: syllable485);
      await rig.runner.sweep(sourceLang: 'zh');
      expect(
          rig.pcmFile('rec-syllable-485-nv').lengthSync(), syllable485.length);
      expect((await rig.manifestOf('rec-syllable-485-nv'))!.settled, isFalse);

      rig.transport.emptyReason = kEmptyReasonHeardNoWords;
      await rig.writeJournal(id: 'rec-syllable-hnw', pcm: syllable);
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-syllable-hnw').lengthSync(), syllable.length);
      expect((await rig.manifestOf('rec-syllable-hnw'))!.settled, isFalse);

      await rig.writeJournal(id: 'rec-syllable-485-hnw', pcm: syllable485);
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-syllable-485-hnw').lengthSync(),
          syllable485.length);
      expect((await rig.manifestOf('rec-syllable-485-hnw'))!.settled, isFalse);
    });

    test('negative control: empty final without empty_reason keeps audio',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = null;
      await rig.writeJournal(id: 'rec-no-reason', pcm: _tonePcm(1000, null));

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-no-reason').lengthSync(), _bytesPerSec);
      final RecordingManifest m = (await rig.manifestOf('rec-no-reason'))!;
      expect(m.settled, isFalse);
      expect(m.attempts.last.emptyReason, isNull);
    });

    test(
        'negative control: retryable stt:error then empty final keeps audio and marks sawError',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      rig.transport.emitRetryableErrorOnStop = true;
      await rig.writeJournal(id: 'rec-err-empty', pcm: _tonePcm(1000, null));

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-err-empty').lengthSync(), _bytesPerSec);
      final RecordingManifest m = (await rig.manifestOf('rec-err-empty'))!;
      expect(m.settled, isFalse);
      expect(m.attempts.last.sawError, isTrue);
    });

    test(
        'negative control: fail closed when PCM probe throws or returns short slice',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      rig.transport.onBeforeFinal = () {
        rig.fs.throwOnReadRange = true;
      };
      await rig.writeJournal(id: 'rec-read-err', pcm: _tonePcm(1000, null));
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-read-err').lengthSync(), _bytesPerSec);
      expect((await rig.manifestOf('rec-read-err'))!.settled, isFalse);

      rig.fs.throwOnReadRange = false;
      rig.transport.onBeforeFinal = () {
        rig.fs.shortReadRange = true;
      };
      await rig.writeJournal(id: 'rec-short-read', pcm: _tonePcm(1000, null));
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-short-read').lengthSync(), _bytesPerSec);
      expect((await rig.manifestOf('rec-short-read'))!.settled, isFalse);
    });

    test('negative control: incomplete receipt or abnormal end keeps audio',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      rig.transport.seqGaps = 1;
      await rig.writeJournal(id: 'rec-gap', pcm: _tonePcm(1000, null));
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-gap').lengthSync(), _bytesPerSec);
      expect((await rig.manifestOf('rec-gap'))!.settled, isFalse);

      rig.transport.seqGaps = 0;
      rig.transport.endedNormally = false;
      await rig.writeJournal(id: 'rec-abnormal', pcm: _tonePcm(1000, null));
      await rig.runner.sweep(sourceLang: 'zh');
      expect(rig.pcmFile('rec-abnormal').lengthSync(), _bytesPerSec);
      expect((await rig.manifestOf('rec-abnormal'))!.settled, isFalse);
    });

    test('negative control: Tier B (server keeps bytes) keeps silent empty audio',
        () async {
      final _ReclRig rig = await _ReclRig.open(
        capabilities: const <String>[],
        legacyVerifier: const _AlwaysSafeLegacyVerifier(),
      );
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      await rig.writeJournal(id: 'rec-tier-b', pcm: _tonePcm(1000, null));

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-tier-b').lengthSync(), _bytesPerSec);
      final RecordingManifest m = (await rig.manifestOf('rec-tier-b'))!;
      expect(m.settled, isFalse);
      expect(rig.transport.starts, hasLength(1));
      expect(m.attempts.single.failureCode,
          contains(RecoverySettleRefusal.serverTierKeepsBytes.name));
    });

    test(
        'negative control: user retry (Try again now) over silent no_voice still keeps audio as emptyConfirmed',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = null;
      await rig.writeJournal(id: 'rec-user-retry', pcm: _tonePcm(1000, null));
      await rig.runner.sweep(sourceLang: 'zh');
      final PendingRecoveryItem item = (await rig.pending.list()).single;
      expect(item.state, PendingRecoveryState.emptyResult);

      rig.transport.emptyReason = kEmptyReasonNoVoice;
      final PendingRetryOutcome out = await rig.pending.retryNow(item);
      expect(out, PendingRetryOutcome.done);
      expect(rig.pcmFile('rec-user-retry').lengthSync(), _bytesPerSec);
      expect((await rig.pending.list()).single.state,
          PendingRecoveryState.emptyConfirmed);
    });

    test(
        'negative control: unknown format / version is quarantined rather than released',
        () async {
      final _ReclRig rig = await _ReclRig.open();
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      await rig.writeJournal(
        id: 'rec-bad-fmt',
        pcm: _tonePcm(1000, null),
        format: const AudioJournalFormat(
          codec: 'pcm_s16le',
          sampleRate: 48000,
          channels: 1,
          bytesPerFrame: 2,
        ),
      );
      await rig.writeJournal(
        id: 'rec-bad-ver',
        pcm: _tonePcm(1000, null),
        formatVersion: 99,
      );

      await rig.runner.sweep(sourceLang: 'zh');

      expect(rig.pcmFile('rec-bad-fmt').lengthSync(), _bytesPerSec);
      expect(rig.pcmFile('rec-bad-ver').lengthSync(), _bytesPerSec);
      expect(rig.transport.starts, isEmpty);
    });

    test(
        'negative control: late empty no_voice final after attempt timeout keeps silent audio and stamps sawError',
        () async {
      final _ReclRig rig = await _ReclRig.open(
        withController: true,
        recoveryTimeouts: const RecoveryTimeouts(
          uploadProgress: Duration(milliseconds: 200),
          engineProgress: Duration(milliseconds: 80),
          noProgress: Duration(milliseconds: 80),
          totalBudgetBase: Duration(milliseconds: 120),
          totalBudgetPerAudioMinute: Duration.zero,
        ),
      );
      addTearDown(rig.dispose);
      rig.transport.emptyReason = kEmptyReasonNoVoice;
      rig.transport.autoReplyOnStop = false;
      await rig.writeJournal(id: 'rec-late-empty', pcm: _tonePcm(1000, null));

      await rig.runner.sweep(sourceLang: 'zh');
      expect((await rig.manifestOf('rec-late-empty'))!.attempts.single.outcome,
          JournalAttempt.outcomeFailed);

      // Push late empty terminal final with valid receipt after timeout
      rig.transport.pushIncoming(
        FlowMicEvents.sttFinal,
        rig.transport.buildEmptyFinal(rig.transport.starts.single),
      );
      final DateTime deadline = DateTime.now().add(const Duration(seconds: 5));
      while (DateTime.now().isBefore(deadline)) {
        final RecordingManifest? m = await rig.manifestOf('rec-late-empty');
        if (m != null &&
            m.attempts.single.outcome == JournalAttempt.outcomeSettledUnverified) {
          break;
        }
        await Future<void>.delayed(const Duration(milliseconds: 15));
      }
      final RecordingManifest m = (await rig.manifestOf('rec-late-empty'))!;
      expect(m.attempts.single.outcome, JournalAttempt.outcomeSettledUnverified);
      expect(m.attempts.single.sawError, isTrue);
      expect(m.settled, isFalse);
      expect(rig.pcmFile('rec-late-empty').lengthSync(), _bytesPerSec);
    });
  });
}
