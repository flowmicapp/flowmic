import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/session/pending_recovery.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

class _ControlledListFs implements JournalFileSystem {
  final JournalFileSystem _inner = const IoJournalFileSystem();
  Completer<void>? armGate;
  bool failNextList = false;
  int listCalls = 0;

  @override
  Future<List<String>> listNames(String path) async {
    listCalls++;
    final Completer<void>? g = armGate;
    if (g != null) {
      armGate = null;
      await g.future;
    }
    if (failNextList) {
      failNextList = false;
      throw const FileSystemException('injected list failure');
    }
    return _inner.listNames(path);
  }

  @override
  Future<void> deleteFile(String path) => _inner.deleteFile(path);
  @override
  Future<void> ensureDirectory(String path) => _inner.ensureDirectory(path);
  @override
  Future<bool> exists(String path) => _inner.exists(path);
  @override
  Future<int> lengthOf(String path) => _inner.lengthOf(path);
  @override
  Future<JournalFileHandle> openAppend(String path) => _inner.openAppend(path);
  @override
  Future<Uint8List> readBytes(String path) => _inner.readBytes(path);
  @override
  Future<Uint8List> readRange(String path, int start, int end) =>
      _inner.readRange(path, start, end);
  @override
  Future<void> rename(String from, String to) => _inner.rename(from, to);
  @override
  Future<void> writeBytes(String path, Uint8List bytes, {bool flush = true}) =>
      _inner.writeBytes(path, bytes, flush: flush);
}

class _Rig {
  _Rig._(this.tmp, this.store, this.spill, this.fs);

  static Future<_Rig> open() async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-item5-');
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final _ControlledListFs fs = _ControlledListFs();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
      journalFs: fs,
    );
    final _Rig r = _Rig._(tmp, store, spill, fs);
    r._build();
    return r;
  }

  final Directory tmp;
  final RetainedAudioStore store;
  final RetainedAudioSpill spill;
  final _ControlledListFs fs;
  late final FakeSocketTransport transport;
  late final PttSession session;
  late final TimelineStore timeline;
  late final BackfillRunner runner;

  void _build() {
    transport = FakeSocketTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder(), spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.reconnect.noteServerCapabilities(const <String, Object?>{
      'capabilities': <String>[
        kCapabilityCoverageReceipt,
        kCapabilityDeliveryNoneSafe,
        kCapabilityIdempotentOperation,
      ],
    });
    timeline = newTestStore();
    runner = BackfillRunner(
      session: session,
      store: timeline,
      settleTimeout: const Duration(milliseconds: 100),
      sleep: (Duration _) async {},
    );
    transport.pushStatus(SocketStatus.connected);
  }

  Future<void> dispose() async {
    runner.dispose();
    timeline.dispose();
    await spill.dispose();
    await session.dispose();
    await transport.close();
    await removeTempDir(tmp);
  }
}

void main() {
  test(
      'work queued behind a throwing sweep still starts, completes its future, '
      'and logs the error', () async {
    DiagLog.instance.clear();
    final _Rig rig = await _Rig.open();
    addTearDown(rig.dispose);

    final Completer<void> gate = Completer<void>();
    rig.fs.armGate = gate;
    rig.fs.failNextList = true;

    final Future<void> firstSweep =
        rig.runner.sweep(sourceLang: 'zh').catchError((Object _) {});
    final Future<PendingRetryOutcome> retry =
        rig.runner.retranscribe(recordingId: 'rec-missing', sourceLang: 'zh');
    final Future<void> secondSweep = rig.runner.sweep(sourceLang: 'zh');

    // Let sweep #1 reach fs.listNames and park on gate.
    await pumpEventQueue();
    final int callsBeforeRelease = rig.fs.listCalls;
    gate.complete();

    await firstSweep;
    final PendingRetryOutcome retryOutcome =
        await retry.timeout(const Duration(seconds: 2));
    await secondSweep.timeout(const Duration(seconds: 2));

    expect(retryOutcome, PendingRetryOutcome.unavailable);
    expect(
      rig.fs.listCalls,
      greaterThan(callsBeforeRelease),
      reason: 'second sweep behind a throwing sweep must still execute',
    );
    expect(rig.runner.isBusy, isFalse);
    expect(
      DiagLog.instance.snapshot().any(
            (String l) =>
                l.contains('audio.recovery.chain_error') &&
                // The kind and never the words (NR-378).
                l.contains('error=FileSystemException'),
          ),
      isTrue,
    );
  });

  test(
      'work queued behind a throwing exclusive run still starts, completes its '
      'future, and logs the error', () async {
    DiagLog.instance.clear();
    final _Rig rig = await _Rig.open();
    addTearDown(rig.dispose);

    // Ensure serialize is wired by accessing journalLeg.
    expect(rig.runner.journalLeg, isNotNull);

    final Completer<void> gate = Completer<void>();
    final Future<void> exclusive = rig.session.articles.attempts
        .serialize(() async {
          await gate.future;
          throw StateError('exclusive work failed');
        })
        .catchError((Object _) {});
    final Future<PendingRetryOutcome> retry =
        rig.runner.retranscribe(recordingId: 'rec-missing', sourceLang: 'zh');
    final Future<void> afterSweep = rig.runner.sweep(sourceLang: 'zh');

    await pumpEventQueue();
    final int callsBeforeRelease = rig.fs.listCalls;
    gate.complete();

    await exclusive;
    final PendingRetryOutcome retryOutcome =
        await retry.timeout(const Duration(seconds: 2));
    await afterSweep.timeout(const Duration(seconds: 2));

    expect(retryOutcome, PendingRetryOutcome.unavailable);
    expect(rig.fs.listCalls, greaterThan(callsBeforeRelease));
    expect(rig.runner.isBusy, isFalse);
    expect(
      DiagLog.instance.snapshot().any(
            (String l) =>
                l.contains('audio.recovery.chain_error') &&
                l.contains('error=StateError'),
          ),
      isTrue,
    );
  });

  test('unawaited sweep that throws logs error without unhandled zone exception',
      () async {
    DiagLog.instance.clear();
    final _Rig rig = await _Rig.open();
    addTearDown(rig.dispose);

    rig.fs.failNextList = true;
    unawaited(rig.runner.sweep(sourceLang: 'zh'));
    final Stopwatch sw = Stopwatch()..start();
    while (rig.runner.isBusy && sw.elapsed < const Duration(seconds: 2)) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    expect(rig.runner.isBusy, isFalse);
    expect(
      DiagLog.instance
          .snapshot()
          .any((String l) => l.contains('audio.recovery.chain_error')),
      isTrue,
    );
  });
}
