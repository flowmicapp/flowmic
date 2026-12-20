import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart'
    show EventEnvelope, SocketStatus;
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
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

class _HoldLoadStore extends InMemoryOutboxStore {
  Completer<void>? entered;
  Completer<void>? release;
  bool holdNextLoad = false;

  @override
  Future<List<OutboxItem>> loadPending() async {
    if (holdNextLoad) {
      holdNextLoad = false;
      entered?.complete();
      entered = null;
      await release?.future;
      release = null;
    }
    return super.loadPending();
  }
}

class _GatedSyncGate extends TimelineSyncGate {
  _GatedSyncGate({required super.transport});

  Completer<void>? probeEntered;
  Completer<bool>? probeGate;

  @override
  Future<bool> probeLink({Duration timeout = const Duration(seconds: 3)}) async {
    final Completer<bool>? g = probeGate;
    if (g != null) {
      probeGate = null;
      probeEntered?.complete();
      probeEntered = null;
      return g.future;
    }
    return super.probeLink(timeout: timeout);
  }
}

void main() {
  test(
      'R6 #3a: Resend while sendImage holds unsent claim during enqueueImage joins '
      'ongoing send (1 frame, no banner, no stuck waiting progress after ok)',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.cloudRelay;
    final _HoldLoadStore store = _HoldLoadStore();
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
    store.holdNextLoad = true;
    store.entered = entered;
    store.release = release;

    final Future<ImageSendFailure?> sending = controller.sendImage();
    await entered.future;

    // Resend pressed while claim is held (unsent) in enqueueImage await.
    final TimelineEntry row = timeline.entries.single;
    controller.resendEntry(row);
    await pumpEventQueue();

    // Ongoing send resumes and emits once; PC answers ok:true.
    release.complete();
    await sending;
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(
      injects,
      hasLength(1),
      reason: 'joining an unsent claimed image send must emit only 1 frame',
    );
    final Map<String, Object?> req =
        Map<String, Object?>.from(injects.single.data! as Map);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'entry_id': row.id,
      'request_id': req['request_id'],
    });
    await pumpEventQueue();

    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    expect(controller.imageFailure, isNull);
    expect(controller.imageSend.progress.value, isNull);
    expect(controller.imageSend.progressOnScreen, isNull);
  });

  test(
      'R6 #3b: Resend while sendImage awaits ensureLink joins ongoing send '
      '(no second frame, no banner, no waiting progress after ok)', () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.cloudRelay;
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final _GatedSyncGate syncGate = _GatedSyncGate(transport: transport);
    final ChatController controller = ChatController(
      outboxStore: InMemoryOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: syncGate,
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

    final Completer<void> probeEntered = Completer<void>();
    final Completer<bool> probeGate = Completer<bool>();
    syncGate.probeEntered = probeEntered;
    syncGate.probeGate = probeGate;

    final Future<ImageSendFailure?> sending = controller.sendImage();
    await probeEntered.future;

    // Resend pressed while sendImage awaits ensureLink() with unsent claim.
    final TimelineEntry row = timeline.entries.single;
    controller.resendEntry(row);
    await pumpEventQueue();

    expect(
      transport.emittedWhere(FlowMicEvents.injectRequest),
      isEmpty,
      reason: 'drain must not bypass claimed-but-unsent first frame',
    );

    // Ping succeeds -> sendImage emits ONCE -> PC answers ok:true.
    probeGate.complete(true);
    await sending;
    await pumpEventQueue();

    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    final Map<String, Object?> req =
        Map<String, Object?>.from(injects.single.data! as Map);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'entry_id': row.id,
      'request_id': req['request_id'],
    });
    await pumpEventQueue();

    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    expect(controller.imageFailure, isNull);
    expect(controller.imageSend.progress.value, isNull);
    expect(controller.imageSend.progressOnScreen, isNull);
  });

  test(
      'R6 #3c: if item already left or settled while sendImage awaited ensureLink '
      'that returns false, no failure banner and no waiting progress appear',
      () async {
    final FakeSocketTransport transport = FakeSocketTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    giveSessionAPairedIdentity(session);
    session.serverChannel.value = ServerChannel.cloudRelay;
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final _GatedSyncGate syncGate = _GatedSyncGate(transport: transport);
    final ChatController controller = ChatController(
      outboxStore: InMemoryOutboxStore(),
      outboxBlobs: newTestOutboxBlobs(),
      session: session,
      store: timeline,
      destination: dest,
      syncGate: syncGate,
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

    final Completer<void> probeEntered = Completer<void>();
    final Completer<bool> probeGate = Completer<bool>();
    syncGate.probeEntered = probeEntered;
    syncGate.probeGate = probeGate;

    final Future<ImageSendFailure?> sending = controller.sendImage();
    await probeEntered.future;

    // Simulate claim expiring / another path delivering & settling ok:true.
    final TimelineEntry row = timeline.entries.single;
    final String rid = row.clientId;
    await controller.outbox.firstFrameOutcome(rid, out: false);
    await pumpEventQueue();
    await controller.outbox.drain();
    final List<EventEnvelope> injects =
        transport.emittedWhere(FlowMicEvents.injectRequest);
    expect(injects, hasLength(1));
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'entry_id': row.id,
      'request_id': rid,
    });
    await pumpEventQueue();
    expect(timeline.findById(row.id)!.status, EntryStatus.injected);

    // sendImage's stale ensureLink() now returns false: must not raise linkDown
    // banner or touch progress/row status.
    probeGate.complete(false);
    await sending;
    await pumpEventQueue();

    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    expect(controller.imageFailure, isNull);
    expect(controller.imageSend.progress.value, isNull);
    expect(controller.imageSend.progressOnScreen, isNull);
  });
}
