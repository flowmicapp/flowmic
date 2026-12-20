// Card RECL end-to-end integration tests: startup junk sweep wiring,
// concurrency serialization, crash recovery between .pcm and manifest delete,
// queued republish / current recording / words / no-empty_reason skips, and
// real-loss + 24 h settled TTL preservation.

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/session/pending_recovery_store.dart';
import 'package:flowmic/src/session/recovery_backoff.dart';
import 'package:flowmic/src/settings/app_settings.dart' show AppLocale;
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_persistence.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flowmic/src/ui/pending_recovery_entry.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart' show FakeAudioRecorder, FakeSocketTransport;
import 'support/temp_teardown.dart';

const int _bytesPerSec = 32000;

class _RestartableFs implements JournalFileSystem {
  _RestartableFs(this._inner);

  final JournalFileSystem _inner;
  bool failManifestDelete = false;
  int failManifestWritesRemaining = 0;
  Completer<void>? holdNextPcmDelete;
  Completer<void>? pcmDeleteStarted;
  Completer<void>? holdNextReadRange;
  Completer<void>? readRangeStarted;
  int _activeReadRanges = 0;
  bool deletedWhileReading = false;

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
    _activeReadRanges += 1;
    try {
      if (holdNextReadRange != null) {
        final Completer<void> hold = holdNextReadRange!;
        holdNextReadRange = null;
        readRangeStarted?.complete();
        await hold.future;
      }
      return await _inner.readRange(p, s, e);
    } finally {
      _activeReadRanges -= 1;
    }
  }
  @override
  Future<JournalFileHandle> openAppend(String p) => _inner.openAppend(p);
  @override
  Future<void> rename(String f, String t) => _inner.rename(f, t);
  @override
  Future<List<String>> listNames(String d) => _inner.listNames(d);

  @override
  Future<void> writeBytes(String p, Uint8List b, {bool flush = true}) async {
    if (failManifestWritesRemaining > 0 &&
        (p.endsWith(RetainedAudioJournal.manifestTempSuffix) ||
            p.endsWith(RetainedAudioJournal.manifestSuffix))) {
      failManifestWritesRemaining -= 1;
      throw const FileSystemException('ENOSPC: no space left on device');
    }
    await _inner.writeBytes(p, b, flush: flush);
  }

  @override
  Future<void> deleteFile(String path) async {
    if (_activeReadRanges > 0 &&
        path.endsWith(RetainedAudioJournal.pcmSuffix)) {
      deletedWhileReading = true;
    }
    if (failManifestDelete &&
        path.endsWith(RetainedAudioJournal.manifestSuffix)) {
      throw const FileSystemException('simulated crash before manifest delete');
    }
    if (holdNextPcmDelete != null &&
        path.endsWith(RetainedAudioJournal.pcmSuffix)) {
      final Completer<void> hold = holdNextPcmDelete!;
      holdNextPcmDelete = null;
      pcmDeleteStarted?.complete();
      await hold.future;
    }
    await _inner.deleteFile(path);
  }
}

class _PausingTimelinePersistence extends InMemoryTimelinePersistence {
  Completer<void>? holdNextLoad;
  Completer<void>? loadStarted;

  @override
  Future<List<TimelineEntry>> loadAll() async {
    if (holdNextLoad != null) {
      final Completer<void> hold = holdNextLoad!;
      holdNextLoad = null;
      loadStarted?.complete();
      await hold.future;
    }
    return super.loadAll();
  }
}

class _DelayedRelayTransport extends FakeSocketTransport {
  final List<Map<String, Object?>> starts = <Map<String, Object?>>[];
  Completer<void>? holdStop;
  Completer<void>? stopSeen;
  int chunkFrames = 0;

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
      final Completer<void>? hold = holdStop;
      stopSeen?.complete();
      Future<void> answer() async {
        if (hold != null) await hold.future;
        pushIncoming(FlowMicEvents.sttFinal, <String, Object?>{
          'text': 'restored words',
          'confidence': 0.9,
          'language': 'zh',
          'segment_idx': 0,
          'is_segment': false,
          'duration_ms': 1000,
          'coverage_receipt_version': 1,
          'fed_frames': chunkFrames,
          'seq_gaps': 0,
          'drops': 0,
          'engine_leg_rollovers': 0,
          'ended_normally': true,
          'recording_id': s['recording_id'],
          'attempt_id': s['attempt_id'],
          'range_start_sample': s['range_start_sample'],
          'range_end_sample': s['range_end_sample'],
        });
      }

      unawaited(answer());
    }
  }
}

class _BootSession {
  _BootSession._({
    required this.store,
    required this.fs,
    required this.spill,
    required this.transport,
    required this.session,
    required this.timeline,
    required this.controller,
    required this.pending,
  });

  final RetainedAudioStore store;
  final _RestartableFs fs;
  final RetainedAudioSpill spill;
  final _DelayedRelayTransport transport;
  final PttSession session;
  final TimelineStore timeline;
  final ChatController controller;
  final PendingRecoveryStore pending;

  static Future<_BootSession> open({
    required Directory dir,
    required int Function() clock,
    _RestartableFs? fs,
    InMemoryTimelinePersistence? persistence,
  }) async {
    final RetainedAudioStore store =
        RetainedAudioStore(dir: dir, clock: clock);
    await store.open();
    final _RestartableFs journalFs = fs ?? _RestartableFs(const IoJournalFileSystem());
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
      journalFs: journalFs,
    );
    final _DelayedRelayTransport transport = _DelayedRelayTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.reconnect.noteServerCapabilities(<String, Object?>{
      'capabilities': <String>[
        kCapabilityCoverageReceipt,
        kCapabilityDeliveryNoneSafe,
        kCapabilityIdempotentOperation,
      ],
    });
    final TimelineStore timeline = newTestStore(persistence: persistence);
    final ChatController controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: DestinationController(fixedRecordOnly: true),
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      recoveryClock: clock,
    );
    final PendingRecoveryStore pending = PendingRecoveryStore(
      runner: controller.backfill,
      sourceLang: () => 'zh',
    );
    return _BootSession._(
      store: store,
      fs: journalFs,
      spill: spill,
      transport: transport,
      session: session,
      timeline: timeline,
      controller: controller,
      pending: pending,
    );
  }

  Future<void> drainBackfill() async {
    await pumpEventQueue();
    final DateTime deadline = DateTime.now().add(const Duration(seconds: 10));
    while (controller.backfill.isBusy && DateTime.now().isBefore(deadline)) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    await pumpEventQueue();
  }

  Future<void> dispose() async {
    await drainBackfill();
    debugCancelAsrHealthTicker(controller);
    await controller.dispose();
    timeline.dispose();
    await session.dispose();
    await spill.dispose();
    await store.dispose();
  }
}

Future<void> _seedRawJournal(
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

RecordingManifest _shortEmptyResult(
  String id, {
  String? emptyReason = RecordingManifest.emptyReasonNoVoice,
}) =>
    RecordingManifest(
      recordingId: id,
      committedClaimBytes: _bytesPerSec,
      recoveryState: RecordingManifest.recoveryStateSettledUnverified,
      attempts: <JournalAttempt>[
        JournalAttempt(
          attemptId: 'a0',
          startedAtMs: 1000,
          outcome: JournalAttempt.outcomeSettledUnverified,
          kind: 'auto_retry',
          failureCode: JournalAttempt.failureCodeEmptyResult,
          emptyReason: emptyReason,
        ),
      ],
    );

void main() {
  test(
      'startup sweep runs once at app start, deletes cancelled/short-emptyResult/emptyConfirmed, and keeps words/errors/5s/republish/real-loss/TTL untouched',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-e2e-');
    addTearDown(() => removeTempDir(tmp));
    final int nowMs = const Duration(hours: 30).inMilliseconds;
    final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
    final InMemoryTimelinePersistence persistence =
        InMemoryTimelinePersistence();
    final TimelineStore preTimeline = newTestStore(persistence: persistence);
    final TimelineEntry existingWordRow = preTimeline.buildFromUtterance(
      clientId: 'word-row',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'kept transcription',
      articleId: RetainedAudioSpill.sessionKeyOf('rec-words'),
      articleOffsetMs: 0,
    );
    await preTimeline.awaitPersisted(existingWordRow.id);
    preTimeline.dispose();

    // Seed junk to be cleaned by startup sweep
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      RecordingManifest(
        recordingId: 'rec-ec-short',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecordingManifest.recoveryStateSettledUnverified,
        attempts: <JournalAttempt>[
          JournalAttempt(
            attemptId: 'u1',
            startedAtMs: nowMs - 60 * 1000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            kind: JournalAttempt.kindUserRetranscribe,
            failureCode: JournalAttempt.failureCodeEmptyResult,
            emptyReason: RecordingManifest.emptyReasonNoVoice,
          ),
        ],
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-er-short'),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );

    // Seed recordings that MUST be kept
    await _seedRawJournal(tmp, _shortEmptyResult('rec-words'),
        pcm: Uint8List(_bytesPerSec), modifiedAtMs: agedMs);
    await _seedRawJournal(
        tmp, _shortEmptyResult('rec-no-reason', emptyReason: null),
        pcm: Uint8List(_bytesPerSec), modifiedAtMs: agedMs);
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-ec-err',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecordingManifest.recoveryStateSettledUnverified,
        attempts: <JournalAttempt>[
          JournalAttempt(
            attemptId: 'u-err',
            startedAtMs: 1000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            kind: JournalAttempt.kindUserRetranscribe,
            failureCode: JournalAttempt.failureCodeEmptyResult,
            sawError: true,
          ),
        ],
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-ec-5s',
        committedClaimBytes: _bytesPerSec * 5,
        recoveryState: RecordingManifest.recoveryStateSettledUnverified,
        attempts: <JournalAttempt>[
          JournalAttempt(
            attemptId: 'u-5s',
            startedAtMs: 1000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            kind: JournalAttempt.kindUserRetranscribe,
            failureCode: JournalAttempt.failureCodeEmptyResult,
            emptyReason: RecordingManifest.emptyReasonNoVoice,
          ),
        ],
      ),
      pcm: Uint8List(_bytesPerSec * 5),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-link-loss',
        committedClaimBytes: _bytesPerSec,
        interruptReason: JournalInterrupt.linkLoss,
        recoveryState: RecoveryQueueState.pending,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-shortfall',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecoveryQueueState.shortfall,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-settled-unverified',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecoveryQueueState.settledUnverified,
        resultRef: 'row-verified',
        attempts: <JournalAttempt>[
          JournalAttempt(
            attemptId: 'a0',
            startedAtMs: 1000,
            outcome: JournalAttempt.outcomeSettledUnverified,
            failureCode: 'noReceipt',
          ),
        ],
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-ttl-recent',
        settled: true,
        recoveryState: RecoveryQueueState.settled,
        committedClaimBytes: _bytesPerSec,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );

    final _BootSession boot = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      persistence: persistence,
    );
    addTearDown(boot.dispose);
    await boot.drainBackfill();

    for (final String deletedId in <String>[
      'rec-cancel',
      'rec-ec-short',
      'rec-er-short',
    ]) {
      expect(
          File('${tmp.path}${Platform.pathSeparator}$deletedId.pcm')
              .existsSync(),
          isFalse,
          reason: '$deletedId deleted at app start');
      expect(
          File('${tmp.path}${Platform.pathSeparator}$deletedId.manifest.json')
              .existsSync(),
          isFalse);
    }
    for (final String keptId in <String>[
      'rec-words',
      'rec-no-reason',
      'rec-ec-err',
      'rec-ec-5s',
      'rec-link-loss',
      'rec-shortfall',
      'rec-settled-unverified',
      'rec-ttl-recent',
    ]) {
      expect(
          File('${tmp.path}${Platform.pathSeparator}$keptId.pcm').existsSync(),
          isTrue,
          reason: '$keptId must be preserved');
    }

    // Calling scheduleStartupJunkSweep() again in the same app start is a no-op
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-later-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
    );
    boot.controller.backfill.scheduleStartupJunkSweep();
    await pumpEventQueue();
    await boot.drainBackfill();
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-later-cancel.pcm')
            .existsSync(),
        isTrue,
        reason: 'scheduleStartupJunkSweep runs at most once per start');

    // Existing 24 h TTL sweep still removes aged settled recordings cleanly
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-ttl-expired',
        settled: true,
        recoveryState: RecoveryQueueState.settled,
        committedClaimBytes: _bytesPerSec,
      ),
      pcm: Uint8List(_bytesPerSec),
    );
    await File('${tmp.path}${Platform.pathSeparator}rec-ttl-expired.manifest.json')
        .setLastModified(DateTime.fromMillisecondsSinceEpoch(
            nowMs - const Duration(hours: 25).inMilliseconds));
    await boot.store.sweep();
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-ttl-expired.pcm')
            .existsSync(),
        isFalse);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-ttl-recent.pcm')
            .existsSync(),
        isTrue);
  });

  test(
      'crash between .pcm and manifest delete hides junk only, keeps 5s claim-ahead, 0-byte .pcm, and missing-.pcm with words visible, and finishes junk on restart',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-restart-');
    addTearDown(() => removeTempDir(tmp));
    const int nowMs = 30 * 3600 * 1000;
    final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
    final InMemoryTimelinePersistence persistence =
        InMemoryTimelinePersistence();
    final TimelineStore preTimeline = newTestStore(persistence: persistence);
    final TimelineEntry existingWords = preTimeline.buildFromUtterance(
      clientId: 'words-nopcm-row',
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'spoken words preserved',
      articleId: RetainedAudioSpill.sessionKeyOf('rec-words-nopcm'),
      articleOffsetMs: 0,
    );
    await preTimeline.awaitPersisted(existingWords.id);
    preTimeline.dispose();

    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-crash-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-crash-er'),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-5s-nopcm',
        committedClaimBytes: _bytesPerSec * 5,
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
        ],
      ),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-zero-pcm'),
      pcm: Uint8List(0),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-words-nopcm'),
      modifiedAtMs: agedMs,
    );

    final _RestartableFs firstFs =
        _RestartableFs(const IoJournalFileSystem())..failManifestDelete = true;
    final _BootSession boot1 = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      fs: firstFs,
      persistence: persistence,
    );
    await boot1.drainBackfill();

    // .pcm gone, manifest still present for crash junk -> hidden from pending.list()
    for (final String id in <String>['rec-crash-cancel', 'rec-crash-er']) {
      expect(File('${tmp.path}${Platform.pathSeparator}$id.pcm').existsSync(),
          isFalse);
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id.manifest.json')
              .existsSync(),
          isTrue);
    }
    final List<PendingRecoveryItem> listed1 = await boot1.pending.list();
    expect(
      listed1.map((PendingRecoveryItem e) => e.id).toSet(),
      equals(<String>{'rec-5s-nopcm', 'rec-zero-pcm', 'rec-words-nopcm'}),
      reason:
          '5 s claim-ahead, 0-byte .pcm, and missing-.pcm with timeline words must never be hidden',
    );
    for (final PendingRecoveryItem item in listed1) {
      expect(item.state, PendingRecoveryState.unreadable);
    }
    await boot1.dispose();

    // Simulated restart: fresh BootSession over same directory finishes deleting junk manifests only
    final _BootSession boot2 = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      persistence: persistence,
    );
    addTearDown(boot2.dispose);
    await boot2.drainBackfill();
    for (final String id in <String>['rec-crash-cancel', 'rec-crash-er']) {
      expect(
          File('${tmp.path}${Platform.pathSeparator}$id.manifest.json')
              .existsSync(),
          isFalse);
    }
    final List<PendingRecoveryItem> listed2 = await boot2.pending.list();
    expect(
      listed2.map((PendingRecoveryItem e) => e.id).toSet(),
      equals(<String>{'rec-5s-nopcm', 'rec-zero-pcm', 'rec-words-nopcm'}),
    );
  });

  test(
      'sweep skips queued manifest republish, current recording, recent close (< 60 s), and live-settle grace window',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-queues-');
    addTearDown(() => removeTempDir(tmp));
    int nowMs = DateTime.now().millisecondsSinceEpoch;
    final _RestartableFs fs = _RestartableFs(const IoJournalFileSystem());
    final _BootSession boot = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      fs: fs,
    );
    addTearDown(boot.dispose);
    await boot.drainBackfill();

    // 1. Live current recording skipped while open
    boot.store.beginSession('s-live-cur');
    await boot.spill.beginRecording();
    final String liveId = boot.spill.currentRecordingId!;
    boot.spill.appendCaptured(Uint8List(_bytesPerSec));
    await boot.spill.tombstoneCurrentRecording();

    // While open as current recording, sweep skips it:
    final int duringLive = await boot.controller.backfill.sweepStartupJunk();
    expect(duringLive, 0);
    expect(boot.spill.currentRecordingId, liveId);
    expect(File('${tmp.path}${Platform.pathSeparator}$liveId.pcm').existsSync(),
        isTrue);

    await boot.spill.endRecording();

    // While modified < 60 s ago (protecting a recording still closing after cancel), sweep skips it:
    expect(await boot.controller.backfill.sweepStartupJunk(), 0);
    expect(File('${tmp.path}${Platform.pathSeparator}$liveId.pcm').existsSync(),
        isTrue);

    // Advance past 60 s grace window; next sweep deletes liveId once past recent-modify guard:
    nowMs += const Duration(minutes: 2).inMilliseconds;

    // 2. Queued manifest republish skipped while in unpublishedManifestIds:
    boot.store.beginSession('s-repub');
    await boot.spill.beginRecording();
    final String repubId = boot.spill.currentRecordingId!;
    boot.spill.appendCaptured(Uint8List(_bytesPerSec));
    await boot.spill.tombstoneCurrentRecording();
    // Stale manifest on disk now says cancelled:true; fail subsequent close +
    // republish writes so repubId stays in unpublishedManifestIds.
    fs.failManifestWritesRemaining = 99;
    await boot.spill.endRecording(interruptReason: JournalInterrupt.ioError);
    await pumpEventQueue();
    expect(boot.spill.unpublishedManifestIds, contains(repubId));

    // 3. Live-settle 30s grace window protected from startup sweep:
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-live-settle',
        committedClaimBytes: _bytesPerSec,
        liveSettlePendingAtMs: 1,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: nowMs - const Duration(minutes: 5).inMilliseconds,
    );

    final int skippedCount = await boot.controller.backfill.sweepStartupJunk();
    // Only liveId (no longer current, cancelled, > 60 s old, no republish queued) is deleted:
    expect(skippedCount, 1);
    expect(File('${tmp.path}${Platform.pathSeparator}$liveId.pcm').existsSync(),
        isFalse);
    expect(boot.spill.unpublishedManifestIds, contains(repubId));
    expect(File('${tmp.path}${Platform.pathSeparator}$repubId.pcm').existsSync(),
        isTrue);
    fs.failManifestWritesRemaining = 0;
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-live-settle.pcm')
            .existsSync(),
        isTrue);
  });

  test(
      'sweep serializes behind BackfillRunner recovery attempt and user Delete without racing',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-serial-');
    addTearDown(() => removeTempDir(tmp));
    const int nowMs = 30 * 3600 * 1000;
    final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
    final _RestartableFs fs = _RestartableFs(const IoJournalFileSystem());
    final _BootSession boot = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      fs: fs,
    );
    addTearDown(boot.dispose);
    await boot.drainBackfill();

    boot.transport.pushStatus(SocketStatus.connected);
    await boot.drainBackfill();
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-active-2',
        committedClaimBytes: _bytesPerSec,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-cancel-2',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    boot.transport.holdStop = Completer<void>();
    boot.transport.stopSeen = Completer<void>();
    final Future<void> recoveryFuture =
        boot.controller.backfill.sweep(sourceLang: 'zh');
    await boot.transport.stopSeen!.future;

    // While recovery attempt is waiting on audio:stop, start junk sweep.
    // Because it chains behind BackfillRunner, rec-cancel-2 must wait until recovery ends!
    final Future<int> junkFuture = boot.controller.backfill.sweepStartupJunk();
    await pumpEventQueue();
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-cancel-2.pcm')
            .existsSync(),
        isTrue,
        reason: 'junk sweep must not run concurrently with in-flight recovery');

    boot.transport.holdStop!.complete();
    await recoveryFuture;
    expect(await junkFuture, 1);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-cancel-2.pcm')
            .existsSync(),
        isFalse);

    // Also serialized behind an in-flight user retry (PendingRecoveryStore.retryNow):
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-manual-1',
        committedClaimBytes: _bytesPerSec,
        recoveryState: RecoveryQueueState.needsManual,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-cancel-retry',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    final PendingRecoveryItem manualItem = (await boot.pending.list())
        .singleWhere((PendingRecoveryItem e) => e.id == 'rec-manual-1');
    boot.transport.holdStop = Completer<void>();
    boot.transport.stopSeen = Completer<void>();
    final Future<PendingRetryOutcome> retryFuture =
        boot.pending.retryNow(manualItem);
    await boot.transport.stopSeen!.future;

    final Future<int> retryWaitSweep =
        boot.controller.backfill.sweepStartupJunk();
    await pumpEventQueue();
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-cancel-retry.pcm')
            .existsSync(),
        isTrue,
        reason: 'junk sweep must not run concurrently with in-flight user retry');
    boot.transport.holdStop!.complete();
    expect(await retryFuture, PendingRetryOutcome.done);
    expect(await retryWaitSweep, 1);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-cancel-retry.pcm')
            .existsSync(),
        isFalse);

    // Concurrent user Delete during sweepJunk on same recording serializes cleanly
    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-race-del',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    final Completer<void> holdPcm = Completer<void>();
    fs.holdNextPcmDelete = holdPcm;
    fs.pcmDeleteStarted = Completer<void>();
    final Future<int> heldSweep = boot.controller.backfill.sweepStartupJunk();
    await fs.pcmDeleteStarted!.future;

    final Future<PendingDeleteOutcome> userDel = boot.pending.delete(
      const PendingRecoveryItem(
        id: 'rec-race-del',
        legacy: false,
        state: PendingRecoveryState.emptyResult,
        durationMs: 1000,
      ),
    );
    holdPcm.complete();
    expect(await heldSweep, 0,
        reason: 'yields manifest ownership to concurrent user Delete claim');
    expect(await userDel, PendingDeleteOutcome.done);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-race-del.pcm')
            .existsSync(),
        isFalse);
    expect(
        File('${tmp.path}${Platform.pathSeparator}rec-race-del.manifest.json')
            .existsSync(),
        isFalse);
  });

  test(
      'pausing inside classification (readRange and hasWords) serializes with user Delete without concurrent file access or duplicate diag',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-cls-race-');
    addTearDown(() => removeTempDir(tmp));
    const int nowMs = 30 * 3600 * 1000;
    final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
    final _RestartableFs fs = _RestartableFs(const IoJournalFileSystem());
    final _PausingTimelinePersistence persistence =
        _PausingTimelinePersistence();
    final _BootSession boot = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
      fs: fs,
      persistence: persistence,
    );
    addTearDown(boot.dispose);
    await boot.drainBackfill();

    // 1. Pause inside PCM readRange during classification and fire user Delete.
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-pause-pcm'),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    DiagLog.instance.clear();
    final Completer<void> holdRead = Completer<void>();
    fs.holdNextReadRange = holdRead;
    fs.readRangeStarted = Completer<void>();
    final Future<int> sweepPcmFut = boot.controller.backfill.sweepStartupJunk();
    await fs.readRangeStarted!.future;

    final Future<PendingDeleteOutcome> userDelPcm = boot.pending.delete(
      const PendingRecoveryItem(
        id: 'rec-pause-pcm',
        legacy: false,
        state: PendingRecoveryState.emptyResult,
        durationMs: 1000,
      ),
    );
    await pumpEventQueue();
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-pause-pcm.pcm')
          .existsSync(),
      isTrue,
      reason: 'user Delete must wait while sweep holds classification lock',
    );
    expect(fs.deletedWhileReading, isFalse);

    holdRead.complete();
    expect(await sweepPcmFut, 0,
        reason: 'sweep stops quietly once user Delete marked deletedRecordings');
    expect(await userDelPcm, PendingDeleteOutcome.done);
    expect(fs.deletedWhileReading, isFalse);
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-pause-pcm.pcm')
          .existsSync(),
      isFalse,
    );
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-pause-pcm.manifest.json')
          .existsSync(),
      isFalse,
    );
    expect(
      DiagLog.instance
          .snapshot()
          .where((String l) =>
              l.contains('rec-pause-pcm') && l.contains('audio.sweep.deleted')),
      isEmpty,
    );

    // 2. Pause inside hasWords (timeline persistence read) and fire user Delete.
    await _seedRawJournal(
      tmp,
      _shortEmptyResult('rec-pause-words'),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );
    DiagLog.instance.clear();
    final Completer<void> holdLoad = Completer<void>();
    persistence.holdNextLoad = holdLoad;
    persistence.loadStarted = Completer<void>();
    final Future<int> sweepWordsFut =
        boot.controller.backfill.sweepStartupJunk();
    await persistence.loadStarted!.future;

    final Future<PendingDeleteOutcome> userDelWords = boot.pending.delete(
      const PendingRecoveryItem(
        id: 'rec-pause-words',
        legacy: false,
        state: PendingRecoveryState.emptyResult,
        durationMs: 1000,
      ),
    );
    await pumpEventQueue();
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-pause-words.pcm')
          .existsSync(),
      isTrue,
      reason: 'user Delete waits behind per-recording lock during hasWords',
    );

    holdLoad.complete();
    expect(await sweepWordsFut, 0);
    expect(await userDelWords, PendingDeleteOutcome.done);
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-pause-words.pcm')
          .existsSync(),
      isFalse,
    );
    expect(
      DiagLog.instance
          .snapshot()
          .where((String l) =>
              l.contains('rec-pause-words') &&
              l.contains('audio.sweep.deleted')),
      isEmpty,
    );
  });

  test('sweepStartupJunk never publishes a transient running: true progress pulse',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-recl-pulse-');
    addTearDown(() => removeTempDir(tmp));
    const int nowMs = 30 * 3600 * 1000;
    final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
    final _BootSession boot = await _BootSession.open(
      dir: tmp,
      clock: () => nowMs,
    );
    addTearDown(boot.dispose);
    await boot.drainBackfill();

    await _seedRawJournal(
      tmp,
      const RecordingManifest(
        recordingId: 'rec-pulse-cancel',
        committedClaimBytes: _bytesPerSec,
        cancelled: true,
        interruptReason: JournalInterrupt.cancelled,
      ),
      pcm: Uint8List(_bytesPerSec),
      modifiedAtMs: agedMs,
    );

    final List<bool> runningPulses = <bool>[];
    void record() =>
        runningPulses.add(boot.controller.backfill.progress.value.running);
    boot.controller.backfill.progress.addListener(record);
    addTearDown(() => boot.controller.backfill.progress.removeListener(record));

    expect(await boot.controller.backfill.sweepStartupJunk(), 1);
    expect(runningPulses, isNotEmpty);
    expect(runningPulses.any((bool r) => r), isFalse,
        reason: 'startup junk sweep must only publish idle (never running: true)');
  });

  testWidgets(
      'partial delete (.pcm unlinked, manifest failed leaving deletedRecordings mark) publishes progress so PendingRecoveryEntry updates',
      (WidgetTester tester) async {
    late Directory tmp;
    late _BootSession boot;
    await tester.runAsync(() async {
      tmp = await Directory.systemTemp.createTemp('flowmic-recl-partial-ui-');
      const int nowMs = 30 * 3600 * 1000;
      final int agedMs = nowMs - const Duration(minutes: 5).inMilliseconds;
      final _RestartableFs fs = _RestartableFs(const IoJournalFileSystem())
        ..failManifestDelete = true;
      boot = await _BootSession.open(
        dir: tmp,
        clock: () => nowMs,
        fs: fs,
      );
      await boot.drainBackfill();
      await _seedRawJournal(
        tmp,
        _shortEmptyResult('rec-partial-entry'),
        pcm: Uint8List(_bytesPerSec),
        modifiedAtMs: agedMs,
      );
    });
    addTearDown(() async {
      await tester.runAsync(() async {
        await boot.dispose();
        await removeTempDir(tmp);
      });
    });

    final AppStrings en = AppStrings(AppLocale.en);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: PendingRecoveryEntry(
          source: boot.pending,
          backfill: boot.controller.backfill.progress,
          strings: en,
        ),
      ),
    ));
    for (int i = 0; i < 40; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.pump(const Duration(milliseconds: 10));
      if (find.text(en.pendingRecoveryEntryKept(1)).evaluate().isNotEmpty) {
        break;
      }
    }
    expect(find.text(en.pendingRecoveryEntryKept(1)), findsOneWidget);

    int notifications = 0;
    final List<bool> runningPulses = <bool>[];
    void listen() {
      notifications += 1;
      runningPulses.add(boot.controller.backfill.progress.value.running);
    }

    boot.controller.backfill.progress.addListener(listen);
    addTearDown(() => boot.controller.backfill.progress.removeListener(listen));

    late int deletedCount;
    await tester.runAsync(() async {
      deletedCount = await boot.controller.backfill.sweepStartupJunk();
    });
    expect(deletedCount, 0,
        reason: 'manifest unlink threw, so deletedCount stays 0');
    expect(
      File('${tmp.path}${Platform.pathSeparator}rec-partial-entry.pcm')
          .existsSync(),
      isFalse,
    );
    expect(boot.spill.deletedRecordings.contains('rec-partial-entry'), isTrue);
    expect(notifications, greaterThan(0),
        reason: 'partial delete must still publish progress notification');
    expect(runningPulses.any((bool r) => r), isFalse);

    for (int i = 0; i < 40; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.pump(const Duration(milliseconds: 10));
      if (find.text(en.pendingRecoveryEntryKept(1)).evaluate().isEmpty) {
        break;
      }
    }
    expect(find.text(en.pendingRecoveryEntryKept(1)), findsNothing,
        reason: 'chat-screen entry must re-read and clear stale kept(1) row');
  });
}
