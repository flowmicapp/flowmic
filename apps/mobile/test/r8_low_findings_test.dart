import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show FlowMode, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

class _RealHttpOverrides extends HttpOverrides {}

Future<T> _withRealHttp<T>(Future<T> Function() body) =>
    HttpOverrides.runWithHttpOverrides<Future<T>>(body, _RealHttpOverrides());

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => _kPng;
}

class _GatedAudioRecorder extends FakeAudioRecorder {
  Completer<void>? startEntered;
  Completer<void>? startRelease;

  @override
  Future<void> start({required int sampleRate, required int numChannels}) async {
    final Completer<void>? gate = startRelease;
    if (gate != null) {
      startRelease = null;
      startEntered?.complete();
      startEntered = null;
      await gate.future;
    }
    await super.start(sampleRate: sampleRate, numChannels: numChannels);
  }
}

class _NeverAckDiscardTransport extends FakeSocketTransport {
  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) {
    if (event == FlowMicEvents.audioStop &&
        payload is Map &&
        payload['discard'] == true) {
      return Completer<R>().future;
    }
    return super.emitWithAck<R>(event, payload, timeout: timeout);
  }
}

class _GatedLookupStore extends InMemoryOutboxStore {
  Completer<void>? pauseLoadPendingEntered;
  Completer<void>? pauseLoadPendingRelease;
  bool armNextLoadPendingPause = false;
  bool Function(OutboxItem)? pauseLoadPendingAfterUpsert;

  @override
  Future<void> upsert(OutboxItem item) async {
    await super.upsert(item);
    if (pauseLoadPendingAfterUpsert?.call(item) ?? false) {
      pauseLoadPendingAfterUpsert = null;
      armNextLoadPendingPause = true;
    }
  }

  @override
  Future<List<OutboxItem>> loadPending() async {
    if (armNextLoadPendingPause) {
      armNextLoadPendingPause = false;
      final Completer<void>? gate = pauseLoadPendingRelease;
      if (gate != null) {
        pauseLoadPendingRelease = null;
        pauseLoadPendingEntered?.complete();
        pauseLoadPendingEntered = null;
        await gate.future;
      }
    }
    return super.loadPending();
  }
}

void _openYieldableRecovery(PttSession s, String id) {
  final RecoveryIdentity recovery = RecoveryIdentity(
    recordingId: 'rec-$id',
    jobId: 'job-$id',
    attemptId: 'att-$id',
    operationId: 'op-$id',
    attemptKind: RecoveryAttemptKind.autoRetry,
    range: const RecoverySampleRange(0, 16000),
    audioFormatVersion: 1,
  );
  expect(
    s.beginBackfill(
      mode: FlowMode.realtime,
      sourceLang: 'zh',
      identity: recovery,
    ),
    BackfillStart.started,
  );
  s.articles.attempts.openedRecovery(
    attemptId: recovery.attemptId,
    recordingId: recovery.recordingId,
    rangeStartSample: 0,
    rangeEndSample: 16000,
    rangeMs: 1000,
  );
}

Future<void> _runHttpSettleRace({
  required String label,
  required int status,
  required Map<String, Object?> body,
}) async {
  await _withRealHttp(() async {
    final HttpServer server =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));

    final Completer<HttpRequest> reqGate = Completer<HttpRequest>();
    unawaited(server.forEach((HttpRequest req) async {
      await req.drain<void>();
      if (!reqGate.isCompleted) {
        reqGate.complete(req);
      } else {
        req.response.statusCode = 500;
        await req.response.close();
      }
    }));

    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final MobileSession lanA = MobileSession(
      token: 'tok-A-lan-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'http://127.0.0.1:${server.port}',
      channel: 'standalone',
      pcInstanceId: 'inst-A-lan',
      pairingId: 'pair-A-lan',
      pcId: 'pc-A-lan',
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );
    session.applyPairedIdentity(lanA);
    session.reconnect.configure(
      url: lanA.endpoint,
      token: lanA.token,
      replaceToken: true,
    );
    session.serverChannel.value = ServerChannel.lan;
    session.noteRoomJoined(atHomeNode: true);
    transport.pushStatus(SocketStatus.connected);

    final _GatedLookupStore store = _GatedLookupStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: store,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      imagePicker: _FixedPicker(),
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    await pumpEventQueue();

    final Future<ImageSendFailure?> sending = controller.sendImage();
    final HttpRequest req = await reqGate.future.timeout(
      const Duration(seconds: 5),
      onTimeout: () => fail('[$label] timed out waiting for HTTP upload'),
    );

    final TimelineEntry row = timeline.entries.single;
    final String rid = row.clientId;

    // Pause settleQueued during its trailing refreshDerivedForSettle() read.
    final Completer<void> settleEntered = Completer<void>();
    final Completer<void> settleRelease = Completer<void>();
    store.pauseLoadPendingEntered = settleEntered;
    store.pauseLoadPendingRelease = settleRelease;
    store.pauseLoadPendingAfterUpsert = (OutboxItem item) =>
        item.lastRefusalNote == 'INJECT_PC_OFFLINE' ||
        item.refusedCode == 'INJECT_FRAME_INVALID';

    req.response
      ..statusCode = status
      ..headers.contentType = ContentType.json
      ..write(jsonEncode(body));
    await req.response.close();

    await settleEntered.future.timeout(
      const Duration(seconds: 5),
      onTimeout: () => fail('[$label] timed out waiting for settleQueued'),
    );

    // Concurrent ok:true lands via socket while settleQueued awaits refreshDerived.
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'entry_id': row.id,
      'request_id': rid,
    });
    await pumpEventQueue();

    settleRelease.complete();
    final ImageSendFailure? outcome = await sending.timeout(
      const Duration(seconds: 5),
      onTimeout: () => fail('[$label] timed out waiting for sendImage'),
    );
    await pumpEventQueue();

    expect(
      outcome,
      isNull,
      reason: '[$label] already-injected picture must not raise failure banner',
    );
    expect(controller.imageFailure, isNull);
    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    if (status == 200) {
      expect(
        (await store.findByRequestId(rid))!.state,
        OutboxDeliveryState.delivered,
      );
    }
  });
}

void main() {
  test(
      'R8-A #1a: late audio:auto-stopped from yielded recovery during '
      'yieldingToLive (before live audio:start) must not drop the fence or stop live',
      () {
    fakeAsync((FakeAsync async) {
      final _NeverAckDiscardTransport transport = _NeverAckDiscardTransport()
        ..connectSucceeds = true;
      final _GatedAudioRecorder recorder = _GatedAudioRecorder();
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: recorder),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      addTearDown(() {
        unawaited(s.dispose());
        unawaited(transport.close());
      });
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);
      async.flushMicrotasks();

      _openYieldableRecovery(s, 'a1-yielding');

      final Completer<void> startEntered = Completer<void>();
      final Completer<void> startRelease = Completer<void>();
      recorder.startEntered = startEntered;
      recorder.startRelease = startRelease;

      bool pttDownResult = false;
      unawaited(s.pttDown().then((bool ok) => pttDownResult = ok));
      async.flushMicrotasks();
      expect(startEntered.isCompleted, isTrue);
      // Fence is armed in yieldingToLive before live audio:start has left.
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      // Late audio:auto-stopped from the yielded recovery arrives before startRelease.
      transport.pushIncoming(FlowMicEvents.audioAutoStopped, <String, Object?>{
        'reason': 'silence',
      });
      async.flushMicrotasks();

      expect(
        s.articles.attempts.discardingYieldedFrames,
        isTrue,
        reason: 'audio:auto-stopped in yieldingToLive belongs to yielded leg '
            'and must not clear the fence before live audio:start',
      );

      // Complete recorder.start -> live audio:start leaves -> transition to holdingLive.
      startRelease.complete();
      async.flushMicrotasks();
      expect(pttDownResult, isTrue);
      expect(s.fsm.session, SessionState.recording);

      // Stray yielded stt:interim arriving before ack is still fenced.
      transport.pushIncoming(FlowMicEvents.sttInterim, <String, Object?>{
        'segment_idx': 0,
        'text': 'yielded stray interim',
        'acked_audio_ms': 200,
      });
      async.flushMicrotasks();
      expect(s.segments.unsettledJoined, isEmpty);
    });
  });

  test(
      'R8-A #1b: audio:auto-stopped in preLiveAbort stays fenced, whereas in '
      'holdingLive it releases held frames and ends recording', () {
    fakeAsync((FakeAsync async) {
      final _NeverAckDiscardTransport transport = _NeverAckDiscardTransport()
        ..connectSucceeds = true;
      final PttSession s = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      addTearDown(() {
        unawaited(s.dispose());
        unawaited(transport.close());
      });
      giveSessionAPairedIdentity(s);
      transport.pushStatus(SocketStatus.connected);
      async.flushMicrotasks();

      // Part 1: preLiveAbort drops audio:auto-stopped.
      _openYieldableRecovery(s, 'a1-prelive');
      s.abortBackfill(sendDiscardStop: true);
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);

      final List<String> autoStops = <String>[];
      final StreamSubscription<String> autoSub =
          s.autoStopped.listen(autoStops.add);
      addTearDown(autoSub.cancel);

      transport.pushIncoming(FlowMicEvents.audioAutoStopped, <String, Object?>{
        'reason': 'silence',
      });
      async.flushMicrotasks();
      expect(s.articles.attempts.discardingYieldedFrames, isTrue);
      expect(autoStops, isEmpty);

      // Part 2: once holdingLive (after live audio:start), audio:auto-stopped
      // releases the fence, replays held stt:error, and leaves recording.
      final List<SttStall> stalls = <SttStall>[];
      final StreamSubscription<SttStall> stallSub =
          s.sttStalled.listen(stalls.add);
      addTearDown(stallSub.cancel);

      _openYieldableRecovery(s, 'a1-holding');
      unawaited(s.pttDown());
      async.flushMicrotasks();
      expect(s.fsm.session, SessionState.recording);

      transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
        'code': 'STT_CONFIG_MISSING',
        'message': 'config missing',
        'retryable': false,
      });
      async.flushMicrotasks();

      transport.pushIncoming(FlowMicEvents.audioAutoStopped, <String, Object?>{
        'reason': 'hard_limit',
      });
      async.flushMicrotasks();

      expect(s.fsm.session, isNot(SessionState.recording));
      expect(stalls.map((SttStall e) => e.code), <String?>['STT_CONFIG_MISSING']);
    });
  });

  test(
      'R8-A #2-pcOffline: imageSendViaHttp re-checks alreadySettled after '
      'await settleQueued(pcOffline) before raising banner', () async {
    await _runHttpSettleRace(
      label: 'pcOffline',
      status: 200,
      body: const <String, Object?>{'error': 'INJECT_PC_OFFLINE'},
    );
  });

  test(
      'R8-A #2-refused: imageSendViaHttp re-checks EntryStatus.injected after '
      'await settleQueued(refused) before applying refusal or raising banner',
      () async {
    await _runHttpSettleRace(
      label: 'refused',
      status: 400,
      body: const <String, Object?>{'error': 'INJECT_FRAME_INVALID'},
    );
  });
}
