import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/backfill_runner.dart';
import 'package:flowmic/src/signaling/server_capabilities.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

class _ThrowOnIdlePublishStore extends RetainedAudioStore {
  _ThrowOnIdlePublishStore({required super.dir, required super.clock});

  bool throwPendingSessions = false;

  @override
  Future<List<String>> pendingSessions({bool includeUnverified = false}) async {
    if (throwPendingSessions) {
      throw StateError('pendingSessions failed during publish');
    }
    return const <String>[];
  }
}

class _ThrowingListFs implements JournalFileSystem {
  final JournalFileSystem _inner = const IoJournalFileSystem();
  bool failNextList = false;
  void Function()? onFailList;

  @override
  Future<List<String>> listNames(String path) async {
    if (failNextList) {
      failNextList = false;
      onFailList?.call();
      throw const FileSystemException('list failed');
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

void main() {
  test(
      'BackfillRunner._run: when _publish(running: false) in finally throws, '
      'progress.value.running still resets to false', () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-item8-');
    final _ThrowOnIdlePublishStore store =
        _ThrowOnIdlePublishStore(dir: tmp, clock: () => 0);
    await store.open();
    final _ThrowingListFs fs = _ThrowingListFs();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
      journalFs: fs,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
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
    final TimelineStore timeline = newTestStore();
    final BackfillRunner runner = BackfillRunner(
      session: session,
      store: timeline,
      settleTimeout: const Duration(milliseconds: 100),
      sleep: (Duration _) async {},
    );
    transport.pushStatus(SocketStatus.connected);
    addTearDown(() async {
      runner.dispose();
      timeline.dispose();
      await spill.dispose();
      await session.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });

    final List<bool> runningHistory = <bool>[];
    runner.progress.addListener(() {
      runningHistory.add(runner.progress.value.running);
    });

    // _publish(running: true) succeeds first, then leg.run() throws into
    // finally, and _publish(running: false) inside finally throws too.
    fs.failNextList = true;
    fs.onFailList = () => store.throwPendingSessions = true;

    await runner.sweep(sourceLang: 'zh');

    expect(runningHistory, contains(true),
        reason: 'premise: _run published running: true before failing');
    expect(runner.progress.value.running, isFalse,
        reason: 'throwing in finally must never leave progress.running stuck true');
  });

  test(
      'BackfillRunner._retranscribe: when _publish(running: false) in finally '
      'throws, progress.value.running still resets to false', () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-item8-retranscribe-');
    final _ThrowOnIdlePublishStore store =
        _ThrowOnIdlePublishStore(dir: tmp, clock: () => 0);
    await store.open();
    final _ThrowingListFs fs = _ThrowingListFs();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
      journalFs: fs,
    );
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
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
    final TimelineStore timeline = newTestStore();
    final BackfillRunner runner = BackfillRunner(
      session: session,
      store: timeline,
      settleTimeout: const Duration(milliseconds: 100),
      sleep: (Duration _) async {},
    );
    transport.pushStatus(SocketStatus.connected);
    addTearDown(() async {
      runner.dispose();
      timeline.dispose();
      await spill.dispose();
      await session.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });

    fs.failNextList = true;
    fs.onFailList = () => store.throwPendingSessions = true;

    await runner.retranscribe(recordingId: 'rec-missing', sourceLang: 'zh');

    expect(runner.progress.value.running, isFalse);
  });
}
