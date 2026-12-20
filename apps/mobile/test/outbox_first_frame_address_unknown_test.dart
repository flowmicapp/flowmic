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

class _SessionOwner implements InstanceOwnerProbe {
  const _SessionOwner(this._session);
  final PttSession _session;
  @override
  String? get instanceId => _session.connectedInstanceId;
  @override
  String? get instanceName => _session.pcDisplayName;
}

class _Rig {
  _Rig({bool withPicker = false}) {
    transport = FakeSocketTransport()..connectSucceeds = true;
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    outboxStore = InMemoryOutboxStore();
    blobs = InMemoryOutboxBlobStore();
    timeline = newTestStore(owner: _SessionOwner(session));
    destination = DestinationController();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
      session: session,
      store: timeline,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(sendPolicy: SendPolicy.direct),
      imagePicker: withPicker ? _FixedPicker() : null,
    );
  }

  late final FakeSocketTransport transport;
  late final PttSession session;
  late final InMemoryOutboxStore outboxStore;
  late final InMemoryOutboxBlobStore blobs;
  late final TimelineStore timeline;
  late final DestinationController destination;
  late final ChatController controller;
  bool _disposed = false;

  Future<void> init(MobileSession target, {required ServerChannel channel}) async {
    await controller.outbox.load();
    session.applyPairedIdentity(target);
    session.reconnect.configure(
      url: target.endpoint,
      token: target.token,
      replaceToken: true,
    );
    session.serverChannel.value = channel;
    transport.pushStatus(SocketStatus.connected);
    session.noteRoomJoined(atHomeNode: true);
    await pumpEventQueue();
  }

  List<Map<String, Object?>> get injects => transport
      .emittedWhere(FlowMicEvents.injectRequest)
      .map((EventEnvelope e) =>
          (e.data! as Map<Object?, Object?>).cast<String, Object?>())
      .toList();

  Future<void> dispose() async {
    if (_disposed) return;
    _disposed = true;
    await controller.dispose();
    destination.dispose();
    timeline.dispose();
    await session.dispose();
    await transport.close();
  }
}

MobileSession _pcA({
  String? pcId,
  String? machineUid = 'machine-uid-AAAA',
  String instanceId = 'inst-A',
  String channel = 'saas',
  String endpoint = 'wss://relay.example.com',
}) =>
    MobileSession(
      token: 'tok-A-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: endpoint,
      channel: channel,
      pcInstanceId: instanceId,
      pairingId: 'pair-A',
      pcId: pcId,
      pcMachineUid: machineUid,
      pcName: 'Computer A',
    );

MobileSession _pcB() => const MobileSession(
      token: 'tok-B-abcdefghijklmnopqrstuvwxyz01234',
      endpoint: 'http://127.0.0.1:41900',
      channel: 'standalone',
      pcInstanceId: 'inst-B',
      pairingId: 'pair-B',
      pcId: 'pc-B',
      pcMachineUid: 'machine-uid-BBBB',
      pcName: 'Computer B',
    );

void main() {
  test(
      'spoken text: same computer proven with pc_id unknown (addressUnknown) '
      'sends immediately without target_pc_id', () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init(
      _pcA(pcId: null, machineUid: 'machine-uid-AAAA'),
      channel: ServerChannel.cloudRelay,
    );

    expect(await r.controller.pttDown(), isTrue);
    await r.controller.pttUp();
    r.transport.pushIncoming(FlowMicEvents.sttFinal, const <String, Object?>{
      'text': '你好电脑',
      'confidence': 0.95,
      'language': 'zh',
      'segment_idx': 0,
      'is_segment': false,
      'duration_ms': 400,
    });
    await pumpEventQueue();

    expect(r.injects, hasLength(1));
    expect(r.injects.single['text'], '你好电脑');
    expect(r.injects.single.containsKey('target_pc_id'), isFalse);

    await r.dispose();
  });

  test(
      'send again (reInject): same legacy pairing with pc_id unknown '
      '(addressUnknown) sends immediately without target_pc_id', () async {
    final _Rig r = _Rig();
    addTearDown(r.dispose);
    await r.init(
      _pcA(pcId: null, machineUid: null, channel: 'standalone'),
      channel: ServerChannel.lan,
    );

    final TimelineEntry row = r.timeline.buildFromUtterance(
      clientId: 'u-legacy-1',
      mode: FlowMode.realtime,
      delivery: Delivery.inject,
      text: '再发一次',
      origin: 'paired',
    );
    r.controller.reInject(row);
    await pumpEventQueue();

    expect(r.injects, hasLength(1));
    expect(r.injects.single['text'], '再发一次');
    expect(r.injects.single.containsKey('target_pc_id'), isFalse);

    await r.dispose();
  });

  test(
      'picture over relay: same computer proven with pc_id unknown sends '
      'immediately without target_pc_id', () async {
    final _Rig r = _Rig(withPicker: true);
    addTearDown(r.dispose);
    await r.init(
      _pcA(pcId: null, machineUid: 'machine-uid-AAAA'),
      channel: ServerChannel.cloudRelay,
    );
    r.transport.ackQueue.add(<String, Object?>{'ok': true});

    final ImageSendFailure? failure = await r.controller.sendImage();
    await pumpEventQueue();

    expect(failure, isNull);
    expect(r.injects, hasLength(1));
    expect(r.injects.single['source'], 'image');
    expect(r.injects.single.containsKey('target_pc_id'), isFalse);

    await r.dispose();
  });

  test(
      'picture over LAN HTTP: same computer proven with pc_id unknown sends '
      'and retries attempt 1 without target_pc_id, while switching to B still stops attempt 1',
      () async {
    final List<Map<String, Object?>> postedRequests = <Map<String, Object?>>[];
    int serverHits = 0;
    late _Rig r;
    bool switchOnHit = false;
    final HttpServer serverA = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => serverA.close(force: true));
    unawaited(serverA.forEach((HttpRequest req) async {
      serverHits++;
      final String body = await utf8.decoder.bind(req).join();
      final Map<String, Object?> decoded =
          (jsonDecode(body) as Map<Object?, Object?>).cast<String, Object?>();
      final Map<String, Object?> request =
          (decoded['request']! as Map<Object?, Object?>).cast<String, Object?>();
      postedRequests.add(request);
      if (switchOnHit) {
        r.session.applyPairedIdentity(_pcB());
        (await req.response.detachSocket(writeHeaders: false)).destroy();
        return;
      }
      if (serverHits == 1) {
        (await req.response.detachSocket(writeHeaders: false)).destroy();
        return;
      }
      req.response
        ..statusCode = 200
        ..headers.contentType = ContentType.json
        ..write(jsonEncode(<String, Object?>{
          'ok': true,
          'mode': 'clipboard',
          'request_id': request['request_id'],
          'entry_id': request['entry_id'],
        }));
      await req.response.close();
    }));

    await _withRealHttp(() async {
      r = _Rig(withPicker: true);
      addTearDown(r.dispose);
      await r.init(
        _pcA(
          pcId: null,
          machineUid: 'machine-uid-AAAA',
          channel: 'standalone',
          endpoint: 'http://127.0.0.1:${serverA.port}',
        ),
        channel: ServerChannel.lan,
      );

      final ImageSendFailure? failure = await r.controller.sendImage();
      await pumpEventQueue();

      expect(failure, isNull);
      expect(serverHits, 2,
          reason: 'addressUnknown must allow both attempt 0 and attempt 1');
      expect(postedRequests, hasLength(2));
      expect(postedRequests[0].containsKey('target_pc_id'), isFalse);
      expect(postedRequests[1].containsKey('target_pc_id'), isFalse);

      // Negative control: switching A -> B mid-retry stops attempt 1.
      serverHits = 0;
      postedRequests.clear();
      switchOnHit = true;
      r.session.applyPairedIdentity(_pcA(
        pcId: null,
        machineUid: 'machine-uid-AAAA',
        channel: 'standalone',
        endpoint: 'http://127.0.0.1:${serverA.port}',
      ));
      await r.controller.sendImage();
      await pumpEventQueue();
      expect(serverHits, 1,
          reason: 'differentMachine on attempt 1 must still break immediately');

      await r.dispose();
    });
  });
}
