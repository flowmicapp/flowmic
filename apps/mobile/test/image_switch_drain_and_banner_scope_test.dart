import 'dart:async';
import 'dart:convert';
import 'dart:io';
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
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show SendPolicy;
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

MobileSession _pcA({
  String channel = 'saas',
  String endpoint = 'wss://relay.example.com',
  String token = 'tok-A-abcdefghijklmnopqrstuvwxyz',
  String? pcId = 'pc-A-relay',
  String instanceId = 'inst-A',
}) =>
    MobileSession(
      token: token,
      endpoint: endpoint,
      channel: channel,
      pcInstanceId: instanceId,
      pairingId: 'pair-A',
      pcId: pcId,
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

void main() {
  test(
      'A12: durable picture put back when attempt 0 switches from LAN to Cloud Relay '
      'drains immediately onto the new live link without waiting 50 s', () async {
    final HttpServer server1 =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server1.close(force: true));

    await _withRealHttp(() async {
      final FakeSocketTransport transport = FakeSocketTransport()
        ..connectSucceeds = true;
      final PttSession session = newTestSession(
        transport: transport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      );
      final InMemoryOutboxStore store = InMemoryOutboxStore();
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

      unawaited(server1.forEach((HttpRequest req) async {
        await req.drain<void>();
        // Cloud Relay for the SAME computer joins while attempt 0 is active
        // and the first-frame claim is still held.
        final MobileSession cloudA = _pcA(
          channel: 'saas',
          endpoint: 'wss://relay.example.com',
          token: 'tok-A-cloud-abcdefghijklmnopqrstuvwxyz',
          pcId: 'pc-A-relay',
          instanceId: 'inst-A-relay',
        );
        session.applyPairedIdentity(cloudA);
        session.reconnect.configure(
          url: cloudA.endpoint,
          token: cloudA.token,
          replaceToken: true,
        );
        session.serverChannel.value = ServerChannel.cloudRelay;
        session.noteRoomJoined(atHomeNode: true);
        final Socket sock = await req.response.detachSocket();
        sock.destroy();
      }));

      await controller.outbox.load();
      final MobileSession initialA = _pcA(
        channel: 'standalone',
        endpoint: 'http://127.0.0.1:${server1.port}',
        token: 'tok-A-lan-abcdefghijklmnopqrstuvwxyz',
        pcId: 'pc-A-lan-1',
        instanceId: 'inst-A-lan-1',
      );
      session.applyPairedIdentity(initialA);
      session.reconnect.configure(
        url: initialA.endpoint,
        token: initialA.token,
        replaceToken: true,
      );
      session.serverChannel.value = ServerChannel.lan;
      session.noteRoomJoined(atHomeNode: true);
      transport.pushStatus(SocketStatus.connected);
      await pumpEventQueue();

      expect(await controller.sendImage(), isNull);

      final DateTime deadline =
          DateTime.now().add(const Duration(milliseconds: 500));
      while (transport.emittedWhere(FlowMicEvents.injectRequest).isEmpty &&
          DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }

      final List<EventEnvelope> injects =
          transport.emittedWhere(FlowMicEvents.injectRequest);
      expect(injects, hasLength(1),
          reason: 'must drain onto Cloud Relay immediately after left-LAN abort');
      final Map<String, Object?> payload =
          (injects.single.data! as Map<Object?, Object?>).cast<String, Object?>();
      expect(payload['target_pc_id'], 'pc-A-relay');

      transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': true,
        'request_id': payload['request_id'],
        'entry_id': payload['entry_id'],
        'mode': 'clipboard',
      });
      await pumpEventQueue();
      expect((await store.loadAll()).single.state, OutboxDeliveryState.delivered);
    });
  });

  test(
      'B7 (persist switch): non-durable picture held after switching A -> B '
      'pins failure banner to computer A (hidden on B, visible on A)', () async {
    final _KickAwareTransport transport = _KickAwareTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final InMemoryOutboxStore outboxStore = InMemoryOutboxStore();
    final _FailPutBlobStore blobs = _FailPutBlobStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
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

    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    switchTo(_pcA());

    final Completer<void> entered = Completer<void>();
    final Completer<void> gate = Completer<void>();
    blobs.putEntered = entered;
    blobs.putGate = gate;

    final Future<ImageSendFailure?> sending = controller.sendImage();
    await entered.future;

    switchTo(_pcB());
    gate.complete();

    expect(await sending, ImageSendFailure.pcUnreachable);
    expect(controller.imageFailure, isNull,
        reason: 'computer A banner must not appear on computer B screen');

    switchTo(_pcA());
    expect(controller.imageFailure?.reason, ImageSendFailure.pcUnreachable,
        reason: 'computer A banner must appear when viewing computer A');
  });

  test(
      'B7 (ensureLink switch): non-durable picture held after switching A -> B '
      'during ensureLink pins failure banner to A', () async {
    final _KickAwareTransport transport = _KickAwareTransport()
      ..connectSucceeds = true;
    final PttSession session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    final _FailPutBlobStore blobs = _FailPutBlobStore();
    final TimelineStore timeline = newTestStore();
    final DestinationController dest = DestinationController();
    final ChatController controller = ChatController(
      outboxStore: InMemoryOutboxStore(),
      outboxBlobs: blobs,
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

    await controller.outbox.load();
    transport.pushStatus(SocketStatus.connected);
    await pumpEventQueue();
    switchTo(_pcA());

    transport.ackQueue.add(<String, Object?>{});
    final Completer<void> kicked = Completer<void>();
    final Completer<void> hold = Completer<void>();
    transport.disconnectEntered = kicked;
    transport.holdReconnect = hold;

    final Future<ImageSendFailure?> sending = controller.sendImage();
    await kicked.future;

    switchTo(_pcB());
    hold.complete();
    transport.pushStatus(SocketStatus.connected);

    expect(await sending, ImageSendFailure.pcUnreachable);
    expect(controller.imageFailure, isNull,
        reason: 'computer A banner must not appear on computer B screen');

    switchTo(_pcA());
    expect(controller.imageFailure?.reason, ImageSendFailure.pcUnreachable,
        reason: 'computer A banner must appear when viewing computer A');
  });
}
