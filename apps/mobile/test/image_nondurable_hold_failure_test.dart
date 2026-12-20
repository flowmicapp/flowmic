import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart';
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart' show ImagePickSpec;
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/instance_probe.dart';
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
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

class _FailPutBlobStore implements OutboxBlobStore {
  final InMemoryOutboxBlobStore inner = InMemoryOutboxBlobStore();
  Completer<void>? putEntered;
  Completer<void>? putGate;

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    putEntered?.complete();
    putEntered = null;
    final Completer<void>? g = putGate;
    if (g != null) await g.future;
    return null;
  }

  @override
  Future<Uint8List?> read(String path) => inner.read(path);

  @override
  Future<void> discard(String path) => inner.discard(path);

  @override
  Future<String?> pathFor(String requestId) => inner.pathFor(requestId);

  @override
  Future<bool> exists(String path) => inner.exists(path);

  @override
  Future<int?> sizeOf(String path) => inner.sizeOf(path);
}

class _KickAwareTransport extends FakeSocketTransport {
  Completer<void>? disconnectEntered;
  Completer<void>? holdReconnect;

  @override
  Future<void> disconnect() async {
    pushStatus(SocketStatus.disconnected);
    disconnectEntered?.complete();
    disconnectEntered = null;
    final Completer<void>? g = holdReconnect;
    if (g != null) await g.future;
  }
}

MobileSession _pcA() => const MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'wss://relay.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-A',
      pairingId: 'pair-A',
      pcId: 'pc-A-relay',
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );

MobileSession _pcB() => const MobileSession(
      token: 'tok-B-abcdefghijklmnopqrstuvwxyz',
      endpoint: 'wss://relay-b.example.com',
      channel: 'saas',
      pcInstanceId: 'inst-B',
      pairingId: 'pair-B',
      pcId: 'pc-B-relay',
      pcMachineUid: 'machine-uid-BBBB',
      pcName: 'Computer B',
    );

class _Rig {
  _Rig() {
    transport = _KickAwareTransport()..connectSucceeds = true;
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    outboxStore = InMemoryOutboxStore();
    blobs = _FailPutBlobStore();
    timeline = newTestStore();
    destination = DestinationController();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
      session: session,
      store: timeline,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      imagePicker: _FixedPicker(),
    );
  }

  late final _KickAwareTransport transport;
  late final PttSession session;
  late final InMemoryOutboxStore outboxStore;
  late final _FailPutBlobStore blobs;
  late final TimelineStore timeline;
  late final DestinationController destination;
  late final ChatController controller;

  Future<void> init() async {
    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
  }

  void switchTo(MobileSession target) {
    session.applyPairedIdentity(target);
    session.reconnect.configure(
      url: target.endpoint,
      token: target.token,
      replaceToken: true,
    );
    session.serverChannel.value = ServerChannel.cloudRelay;
    session.noteRoomJoined(atHomeNode: true);
  }

  Future<void> dispose() async {
    await controller.dispose();
    destination.dispose();
    timeline.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  test(
      'non-durable picture held before send (switch during failed enqueueImage): '
      'settles row failed PC_UNREACHABLE and raises pcUnreachable banner',
      () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA());

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    r.blobs.putEntered = entered;
    r.blobs.putGate = gate;

    final Future<ImageSendFailure?> sending = r.controller.sendImage();
    await entered.future;

    r.switchTo(_pcB());
    gate.complete();

    final ImageSendFailure? result = await sending;
    expect(result, ImageSendFailure.pcUnreachable);
    // Doc 15 §2.5.1 (line 708): failure banner is scoped to the screen it was
    // born on (A), hidden while viewing B, and visible on returning to A.
    expect(r.controller.imageFailure, isNull);
    r.switchTo(_pcA());
    expect(r.controller.imageFailure?.reason, ImageSendFailure.pcUnreachable);
    expect(r.transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    final TimelineEntry row = r.timeline.entries.single;
    expect(row.status, EntryStatus.failed);
    expect(row.failureReason, 'PC_UNREACHABLE');
  });

  test(
      'non-durable picture held after ensureLink (switch during link check): '
      'settles row failed PC_UNREACHABLE and raises pcUnreachable banner',
      () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init();
    r.switchTo(_pcA());

    r.transport.ackQueue.add(<String, Object?>{});
    final Completer<void> kicked = Completer<void>();
    final Completer<void> hold = Completer<void>();
    r.transport.disconnectEntered = kicked;
    r.transport.holdReconnect = hold;

    final Future<ImageSendFailure?> sending = r.controller.sendImage();
    await kicked.future;

    r.switchTo(_pcB());
    hold.complete();
    r.transport.pushStatus(SocketStatus.connected);

    final ImageSendFailure? result = await sending;
    expect(result, ImageSendFailure.pcUnreachable);
    // Doc 15 §2.5.1 (line 708): failure banner is scoped to the screen it was
    // born on (A), hidden while viewing B, and visible on returning to A.
    expect(r.controller.imageFailure, isNull);
    r.switchTo(_pcA());
    expect(r.controller.imageFailure?.reason, ImageSendFailure.pcUnreachable);
    expect(r.transport.emittedWhere(FlowMicEvents.injectRequest), isEmpty);

    final TimelineEntry row = r.timeline.entries.single;
    expect(row.status, EntryStatus.failed);
    expect(row.failureReason, 'PC_UNREACHABLE');
  });
}
