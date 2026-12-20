import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/diag/diag_log.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode, SendPolicy;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/di.dart';
import 'support/fakes.dart';

final Uint8List _kPng = base64Decode(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwwZGP6DQAMA'
  'SUkJeJw9PL4AAAAASUVORK5CYII=',
);

class _FixedPicker implements ImagePickerPort {
  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async => _kPng;
}

class _HoldLoadPendingStore extends InMemoryOutboxStore {
  Completer<void>? holdNextLoadPendingEntered;
  Completer<void>? holdNextLoadPendingRelease;

  @override
  Future<List<OutboxItem>> loadPending() async {
    final Completer<void>? entered = holdNextLoadPendingEntered;
    if (entered != null) {
      holdNextLoadPendingEntered = null;
      entered.complete();
      await holdNextLoadPendingRelease?.future;
      holdNextLoadPendingRelease = null;
    }
    return super.loadPending();
  }
}

void main() {
  test(
      'R5 Item 4 audit (text): outboxResendText during _enforceCapacity/'
      '_refreshDerived await sees live _memory and does not mint a second request_id',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    final _HoldLoadPendingStore store = _HoldLoadPendingStore();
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
    );
    addTearDown(() async {
      await controller.dispose();
      dest.dispose();
      timeline.dispose();
      await session.dispose();
      await transport.close();
    });

    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await pumpEventQueue();

    final TimelineEntry row = timeline.buildFromUtterance(
      clientId: 'u-live-mem',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: 'queued before refresh',
    );
    final Completer<void> entered = Completer<void>();
    final Completer<void> release = Completer<void>();
    store.holdNextLoadPendingEntered = entered;
    store.holdNextLoadPendingRelease = release;

    // Admits into _memory + disk, then pauses inside _enforceCapacity await
    // before _refreshDerived has updated _derived.owedEntryIds.
    final Future<OutboxItem?> enq = controller.outbox.enqueueText(
      requestId: 'u-live-mem',
      entryId: row.id,
      wireEntryId: row.id,
      source: 'stt',
      text: 'queued before refresh',
      mode: 'realtime',
      createdAt: DateTime.now().toUtc(),
      sendFirstFrame: () => false,
    );
    await entered.future;

    // User presses Resend while _derived is still stale: must reuse u-live-mem,
    // NOT mint a second request_id via reInject.
    controller.resendEntry(timeline.findById(row.id)!);
    release.complete();
    await enq;
    await controller.outbox.drain();
    await pumpEventQueue();

    final Set<String> rids = transport
        .emittedWhere(FlowMicEvents.injectRequest)
        .map((EventEnvelope e) => (e.data! as Map)['request_id']! as String)
        .toSet();
    expect(
      rids,
      <String>{'u-live-mem'},
      reason: 'must never mint a second request_id when item is already in _memory',
    );
  });

  test(
      'R5 Item 4 audit (image): outboxResendImage during _enforceCapacity/'
      '_refreshDerived await sees live _memory instead of refusing NO_BYTES',
      () async {
    DiagLog.instance.clear();
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.cloudRelay;
    final _HoldLoadPendingStore store = _HoldLoadPendingStore();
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
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await pumpEventQueue();

    final Completer<void> entered = Completer<void>();
    final Completer<void> release = Completer<void>();
    store.holdNextLoadPendingEntered = entered;
    store.holdNextLoadPendingRelease = release;

    // Socket offline during enqueueImage's _enforceCapacity await; claim released.
    transport.connectSucceeds = false;
    final Future<ImageSendFailure?> sending = controller.sendImage();
    await entered.future;

    // Now transport reconnects and user presses Resend on the row while _derived
    // has not refreshed yet.
    transport.connectSucceeds = true;
    final TimelineEntry imgRow = timeline.entries.single;
    controller.resendEntry(imgRow);
    release.complete();
    await sending;
    await pumpEventQueue();

    expect(
      DiagLog.instance.snapshot().any(
            (String l) => l.contains('image.resend_refused') &&
                l.contains('reason=NO_BYTES'),
          ),
      isFalse,
      reason: 'must not refuse resend with NO_BYTES when image item is already in _memory',
    );
    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(greaterThanOrEqualTo(1)));
  });
}
