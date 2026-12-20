import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flowmic/src/audio/retained_audio_spill.dart';
import 'package:flowmic/src/audio/retained_audio_store.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/recording_route.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';
import 'support/temp_teardown.dart';

class _GatedStartRecorder implements AudioRecorder {
  Completer<void>? nextStartGate;
  StreamController<Uint8List>? _ctl;

  @override
  Future<bool> hasPermission() async => true;

  @override
  Future<void> start({required int sampleRate, required int numChannels}) async {
    final Completer<void>? g = nextStartGate;
    if (g != null) {
      nextStartGate = null;
      await g.future;
    }
    _ctl = StreamController<Uint8List>.broadcast();
  }

  @override
  Stream<Uint8List> get pcmStream =>
      (_ctl ??= StreamController<Uint8List>.broadcast()).stream;

  void feed(Uint8List bytes) => _ctl?.add(bytes);

  @override
  Future<void> stop() async {
    await _ctl?.close();
    _ctl = null;
  }
}

Future<RecordingManifest> _readManifest(Directory dir, String id) async {
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
    dirPath: dir.path,
    recordingId: id,
    commitInterval: const Duration(days: 1),
  );
  final RecordingManifest m = j.manifest;
  await j.close();
  return m;
}

void main() {
  test(
      'late engine-status from cancelled press 1 arriving while press 2 awaits '
      'audio.start does not stamp press 2 or block press 2\'s own engine',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-item9-a-');
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
    );
    final _GatedStartRecorder recorder = _GatedStartRecorder();
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder, spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    addTearDown(() async {
      await session.dispose();
      await spill.dispose();
      await store.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });

    giveSessionAPairedIdentity(session);
    transport.pushStatus(SocketStatus.connected);

    // Press 1 starts and is cancelled before its engine-status arrives.
    expect(await session.pttDown(), isTrue);
    await session.pttCancel();

    // Press 2 begins and awaits platform recorder attach (manifest id2 created).
    final Completer<void> startGate = Completer<void>();
    recorder.nextStartGate = startGate;
    final Future<bool> press2Future = session.pttDown();
    await pumpEventQueue();
    final String? press2Id = spill.liveAttempt?.recordingId;
    expect(press2Id, isNotNull);

    // Late engine-status from Press 1 arrives before Press 2 sends audio:start.
    transport.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
      'provider': 'sherpa-local',
      'status': 'ready',
    });
    await pumpEventQueue();

    startGate.complete();
    expect(await press2Future, isTrue);

    // Press 2's own engine-status arrives after audio:start.
    transport.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
      'provider': 'soniox',
      'status': 'ready',
    });
    await spill.journalFlush();

    final RecordingManifest m = await _readManifest(tmp, press2Id!);
    expect(
      m.configSnapshot[kConfigSnapshotRouteEngine],
      'soniox',
      reason: 'Press 2 must record its own engine, not Press 1\'s late frame',
    );
    await session.pttCancel();
    await spill.journalFlush();
  });

  test(
      'late engine-status from finished press 1 arriving while press 2 awaits '
      'audio.start does not stamp press 2 if link drops before press 2 answers',
      () async {
    final Directory tmp =
        await Directory.systemTemp.createTemp('flowmic-item9-b-');
    final RetainedAudioStore store =
        RetainedAudioStore(dir: tmp, clock: () => 0);
    await store.open();
    final RetainedAudioSpill spill = RetainedAudioSpill(
      store: store,
      retainFromFirstFrame: true,
    );
    final _GatedStartRecorder recorder = _GatedStartRecorder();
    final FakeSocketTransport transport = FakeSocketTransport();
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: recorder, spill: spill),
      stateMachine: FlowmicStateMachine(justDoneDuration: const Duration(seconds: 2)),
    );
    addTearDown(() async {
      await session.dispose();
      await spill.dispose();
      await store.dispose();
      await transport.close();
      await removeTempDir(tmp);
    });

    giveSessionAPairedIdentity(session);
    transport.pushStatus(SocketStatus.connected);

    // Press 1 completes normally into JUST_DONE.
    expect(await session.pttDown(), isTrue);
    recorder.feed(makePcm(3200));
    await session.pttUp();
    transport.pushIncoming(FlowMicEvents.sttFinal, const <String, Object?>{
      'text': 'one',
      'confidence': 0.9,
      'language': 'zh',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 100,
    });
    await pumpEventQueue();
    expect(session.fsm.session, SessionState.justDone);

    // Press 2 begins during JUST_DONE and awaits recorder; Press 1's late
    // engine-status arrives before audio:start is sent. Then Press 2 records
    // audio and the link drops before Press 2 receives its own engine-status.
    final Completer<void> startGate = Completer<void>();
    recorder.nextStartGate = startGate;
    final Future<bool> press2Future = session.pttDown();
    await pumpEventQueue();
    final String? press2Id = spill.liveAttempt?.recordingId;
    expect(press2Id, isNotNull);

    transport.pushIncoming(FlowMicEvents.sttEngineStatus, const <String, Object?>{
      'provider': 'sherpa-local',
      'status': 'ready',
    });
    await pumpEventQueue();

    startGate.complete();
    expect(await press2Future, isTrue);
    recorder.feed(makePcm(3200));
    await pumpEventQueue();
    transport.pushStatus(SocketStatus.disconnected);
    await pumpEventQueue();
    await spill.journalFlush();

    final RecordingManifest m = await _readManifest(tmp, press2Id!);
    expect(
      m.configSnapshot.containsKey(kConfigSnapshotRouteEngine),
      isFalse,
      reason: 'Press 2 received no engine-status of its own and must not inherit Press 1\'s engine',
    );
  });
}
