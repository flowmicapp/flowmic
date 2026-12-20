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
import 'package:flowmic/src/session/outbox_item.dart';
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

class _CapturedHttpHit {
  _CapturedHttpHit(this.authHeader, this.requestJson);
  final String? authHeader;
  final Map<String, Object?> requestJson;
}

Future<_CapturedHttpHit> _readHit(HttpRequest req) async {
  final BytesBuilder bb = BytesBuilder();
  await for (final List<int> chunk in req) {
    bb.add(chunk);
  }
  final Map<String, Object?> payload =
      (jsonDecode(utf8.decode(bb.toBytes())) as Map<String, dynamic>)
          .cast<String, Object?>();
  final Map<String, Object?> reqJson =
      (payload['request'] as Map<String, dynamic>).cast<String, Object?>();
  return _CapturedHttpHit(
      req.headers.value(HttpHeaders.authorizationHeader), reqJson);
}

MobileSession _pcA({
  required String channel,
  required String endpoint,
  required String token,
  required String? pcId,
  required String instanceId,
}) =>
    MobileSession(
      token: token,
      endpoint: endpoint,
      channel: channel,
      pcInstanceId: instanceId,
      pairingId: 'pair-$instanceId',
      pcId: pcId,
      pcMachineUid: 'machine-uid-AAAA',
      pcName: 'Computer A',
    );

void main() {
  test(
      'second LAN attempt re-resolves endpoint, token and target_pc_id when '
      'same computer returns on new LAN address and pc_id', () async {
    final List<_CapturedHttpHit> hits1 = <_CapturedHttpHit>[];
    final List<_CapturedHttpHit> hits2 = <_CapturedHttpHit>[];

    final HttpServer server1 =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final HttpServer server2 =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() async {
      await server1.close(force: true);
      await server2.close(force: true);
    });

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
        hits1.add(await _readHit(req));
        // Switch A to new LAN address, new token, and new pc_id before returning unreachable.
        final MobileSession nextA = _pcA(
          channel: 'standalone',
          endpoint: 'http://127.0.0.1:${server2.port}',
          token: 'tok-A-new-abcdefghijklmnopqrstuvwxyz',
          pcId: 'pc-A-lan-2',
          instanceId: 'inst-A-lan-2',
        );
        session.applyPairedIdentity(nextA);
        session.reconnect.configure(
          url: nextA.endpoint,
          token: nextA.token,
          replaceToken: true,
        );
        session.serverChannel.value = ServerChannel.lan;
        final Socket sock = await req.response.detachSocket();
        sock.destroy();
      }));

      unawaited(server2.forEach((HttpRequest req) async {
        hits2.add(await _readHit(req));
        req.response.statusCode = 200;
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode(<String, Object?>{
          'ok': true,
          'mode': 'clipboard',
          'entry_id': timeline.entries.single.id,
        }));
        await req.response.close();
      }));

      await controller.outbox.load();
      final MobileSession initialA = _pcA(
        channel: 'standalone',
        endpoint: 'http://127.0.0.1:${server1.port}',
        token: 'tok-A-old-abcdefghijklmnopqrstuvwxyz',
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

      expect(hits1, hasLength(1),
          reason: 'attempt 1 must not reuse old server1 endpoint');
      expect(hits2, hasLength(1),
          reason: 'attempt 1 must resolve new server2 endpoint');
      expect(hits1.single.authHeader,
          'Bearer tok-A-old-abcdefghijklmnopqrstuvwxyz');
      expect(hits1.single.requestJson['target_pc_id'], 'pc-A-lan-1');

      expect(hits2.single.authHeader,
          'Bearer tok-A-new-abcdefghijklmnopqrstuvwxyz');
      expect(hits2.single.requestJson['target_pc_id'], 'pc-A-lan-2');

      expect(timeline.entries.single.status, EntryStatus.injected);
      expect((await store.loadAll()).single.state, OutboxDeliveryState.delivered);
    });
  });

  test(
      'second LAN attempt omits target_pc_id when same computer returns with '
      'addressUnknown (pc_id == null)', () async {
    final List<_CapturedHttpHit> hits1 = <_CapturedHttpHit>[];
    final List<_CapturedHttpHit> hits2 = <_CapturedHttpHit>[];

    final HttpServer server1 =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final HttpServer server2 =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() async {
      await server1.close(force: true);
      await server2.close(force: true);
    });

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
        hits1.add(await _readHit(req));
        final MobileSession unknownPcA = _pcA(
          channel: 'standalone',
          endpoint: 'http://127.0.0.1:${server2.port}',
          token: 'tok-A-unk-abcdefghijklmnopqrstuvwxyz',
          pcId: null,
          instanceId: 'inst-A-lan-1',
        );
        session.applyPairedIdentity(unknownPcA);
        session.reconnect.configure(
          url: unknownPcA.endpoint,
          token: unknownPcA.token,
          replaceToken: true,
        );
        final Socket sock = await req.response.detachSocket();
        sock.destroy();
      }));

      unawaited(server2.forEach((HttpRequest req) async {
        hits2.add(await _readHit(req));
        req.response.statusCode = 200;
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode(<String, Object?>{
          'ok': true,
          'mode': 'clipboard',
          'entry_id': timeline.entries.single.id,
        }));
        await req.response.close();
      }));

      await controller.outbox.load();
      final MobileSession initialA = _pcA(
        channel: 'standalone',
        endpoint: 'http://127.0.0.1:${server1.port}',
        token: 'tok-A-old-abcdefghijklmnopqrstuvwxyz',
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
      expect(hits1, hasLength(1));
      expect(hits2, hasLength(1));
      expect(hits2.single.requestJson['request_id'], isA<String>());
      expect(hits2.single.requestJson.containsKey('target_pc_id'), isFalse,
          reason: 'must not reuse stale pc_id when current pc_id is unknown');
    });
  });

  test(
      'when same computer switches from LAN to cloud relay during attempt 0, '
      'stops LAN retry without a second HTTP attempt and lets queue carry it',
      () async {
    final List<_CapturedHttpHit> hits1 = <_CapturedHttpHit>[];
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
        hits1.add(await _readHit(req));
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
        final Socket sock = await req.response.detachSocket();
        sock.destroy();
      }));

      await controller.outbox.load();
      final MobileSession initialA = _pcA(
        channel: 'standalone',
        endpoint: 'http://127.0.0.1:${server1.port}',
        token: 'tok-A-old-abcdefghijklmnopqrstuvwxyz',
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
      expect(hits1, hasLength(1),
          reason:
              'no longer a LAN address: must stop after attempt 0 and let queue carry it');
      expect(controller.imageFailure, isNull);

      // R4 #5: leaving LAN for Cloud Relay immediately starts outbox.drain()
      // rather than leaving the picture waiting 50 s in queued.
      await pumpEventQueue();
      expect((await store.loadAll()).single.state, OutboxDeliveryState.inflight);
      final List<EventEnvelope> injects =
          transport.emittedWhere(FlowMicEvents.injectRequest);
      expect(injects, hasLength(1));
      expect((injects.single.data! as Map<Object?, Object?>)['target_pc_id'],
          'pc-A-relay');
    });
  });
}
