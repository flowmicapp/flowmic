import 'dart:async';

import 'package:fake_async/fake_async.dart';
import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/audio/discard_fence.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart' show ComposeSendFailure;
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/recovery_identity.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show FlowMode, SendPolicy;
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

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

void main() {
  test(
      'R8 #2-unit: DiscardFence.dispose drops held frames silently without '
      'calling onReplay or onDropHeld', () {
    fakeAsync((FakeAsync async) {
      final DiscardFence fence = DiscardFence();
      final List<Object> replayed = <Object>[];
      final List<List<Object>> dropped = <List<Object>>[];
      fence.onReplay = replayed.add;
      fence.onDropHeld = dropped.add;

      fence.arm(forLive: true, timeout: const Duration(seconds: 10));
      fence.onLiveStartSent();
      fence.holdControlFrame('stt:error');
      fence.holdControlFrame('stt:engine-status');

      fence.dispose();

      expect(replayed, isEmpty);
      expect(dropped, isEmpty);
    });
  });

  test(
      'R8 #2-e2e: tearing down ChatController before PttSession while '
      'DiscardFence holds stt:error does not replay into half-disposed ChatController',
      () async {
    final _NeverAckDiscardTransport transport = _NeverAckDiscardTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final DestinationController destination = DestinationController();
    final TimelineStore store = newTestStore();
    final InMemoryOutboxStore outboxStore = InMemoryOutboxStore();
    final ChatController controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.manual),
    );
    addTearDown(() async {
      await transport.close();
    });

    giveSessionAPairedIdentity(session);
    transport.pushStatus(SocketStatus.connected);
    await Future<void>.delayed(Duration.zero);

    // Open yieldable recovery and interrupt with live PTT on unacking relay.
    const RecoveryIdentity recovery = RecoveryIdentity(
      recordingId: 'rec-dispose',
      jobId: 'job-dispose',
      attemptId: 'att-dispose',
      operationId: 'op-dispose',
      attemptKind: RecoveryAttemptKind.autoRetry,
      range: RecoverySampleRange(0, 16000),
      audioFormatVersion: 1,
    );
    expect(
      session.beginBackfill(
        mode: FlowMode.realtime,
        sourceLang: 'zh',
        identity: recovery,
      ),
      BackfillStart.started,
    );
    session.articles.attempts.openedRecovery(
      attemptId: recovery.attemptId,
      recordingId: recovery.recordingId,
      rangeStartSample: 0,
      rangeEndSample: 16000,
      rangeMs: 1000,
    );

    expect(await session.pttDown(), isTrue);
    expect(session.articles.attempts.discardingYieldedFrames, isTrue);

    // Hold a terminal stt:error behind DiscardFence while fence is holdingLive.
    transport.pushIncoming(FlowMicEvents.sttError, <String, Object?>{
      'code': 'STT_CONFIG_MISSING',
      'message': 'config missing',
      'retryable': false,
    });
    await Future<void>.delayed(Duration.zero);

    // Standing composeSend failure banner on ChatController.
    controller.delivery.raise(ComposeSendFailure.notConnected);
    expect(controller.sendFailure, isNotNull);

    // Mirror main.dart:592-602 teardown order verbatim inside an error-capturing zone.
    final List<Object> zoneErrors = <Object>[];
    await runZonedGuarded(() async {
      final Future<void> ctrlDispose = controller.dispose();
      destination.dispose();
      store.dispose();
      final Future<void> sessDispose = session.dispose();
      await Future.wait(<Future<void>>[ctrlDispose, sessDispose]);
      await Future<void>.delayed(const Duration(milliseconds: 4200));
    }, (Object e, StackTrace st) {
      zoneErrors.add(e);
    });

    expect(zoneErrors, isEmpty);
  });
}
