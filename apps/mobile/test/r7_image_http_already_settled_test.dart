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
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart' show SocketStatus;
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

Future<void> _runHttpAlreadySettledCase({
  required String label,
  required ({int status, String body})? response,
  bool destroySocket = false,
}) async {
  await _withRealHttp(() async {
    final HttpServer server =
        await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));

    int uploadCalls = 0;
    final Completer<HttpRequest> firstReq = Completer<HttpRequest>();
    unawaited(server.forEach((HttpRequest req) async {
      await req.drain<void>();
      uploadCalls++;
      if (!firstReq.isCompleted) {
        firstReq.complete(req);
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

    await controller.outbox.load();
    await pumpEventQueue();

    final Future<ImageSendFailure?> sending = controller.sendImage();
    final HttpRequest req = await firstReq.future.timeout(
      const Duration(seconds: 5),
      onTimeout: () => fail('[$label] timed out waiting for HTTP upload'),
    );

    final TimelineEntry row = timeline.entries.single;
    final String rid = row.clientId;

    // PC already pasted the picture and mirrored ok:true over the socket while
    // the LAN HTTP response is still pending.
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': true,
      'mode': 'clipboard',
      'entry_id': row.id,
      'request_id': rid,
    });
    await pumpEventQueue();

    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    expect(
      (await store.findByRequestId(rid))!.state,
      OutboxDeliveryState.delivered,
    );

    if (destroySocket) {
      final Socket sock = await req.response.detachSocket();
      sock.destroy();
    } else {
      req.response
        ..statusCode = response!.status
        ..headers.contentType = ContentType.json
        ..write(response.body);
      await req.response.close();
    }

    final ImageSendFailure? outcome = await sending.timeout(
      const Duration(seconds: 5),
      onTimeout: () => fail('[$label] timed out waiting for sendImage completion'),
    );
    await pumpEventQueue();

    expect(
      outcome,
      isNull,
      reason: '[$label] already-injected picture must return null, not failure banner',
    );
    expect(
      controller.imageFailure,
      isNull,
      reason: '[$label] must not park a red failure banner on an injected picture',
    );
    expect(timeline.findById(row.id)!.status, EntryStatus.injected);
    expect(
      (await store.findByRequestId(rid))!.state,
      OutboxDeliveryState.delivered,
    );
    expect(controller.imageSend.progress.value, isNull);
    expect(uploadCalls, 1, reason: '[$label] must not re-upload after ok:true');
  });
}

void main() {
  test(
      'R7 #3b-noAnswer: socket mirror ok:true before HTTP INJECT_RESULT_TIMEOUT '
      'never parks failure banner', () async {
    await _runHttpAlreadySettledCase(
      label: 'noAnswer',
      response: (status: 200, body: '{"error":"INJECT_RESULT_TIMEOUT"}'),
    );
  });

  test(
      'R7 #3b-serverRefused: socket mirror ok:true before HTTP retryable refusal '
      'never parks failure banner', () async {
    await _runHttpAlreadySettledCase(
      label: 'serverRefused',
      response: (status: 200, body: '{"retryable":true,"error":"PC_BUSY"}'),
    );
  });

  test(
      'R7 #3b-pcOffline: socket mirror ok:true before HTTP INJECT_PC_OFFLINE '
      'never parks failure banner', () async {
    await _runHttpAlreadySettledCase(
      label: 'pcOffline',
      response: (status: 200, body: '{"error":"INJECT_PC_OFFLINE"}'),
    );
  });

  test(
      'R7 #3b-refused: socket mirror ok:true before HTTP terminal refusal '
      'never parks failure banner', () async {
    await _runHttpAlreadySettledCase(
      label: 'refused',
      response: (status: 400, body: '{"error":"INJECT_FRAME_INVALID"}'),
    );
  });

  test(
      'R7 #3b-unreachable-retry: socket mirror ok:true before attempt 0 unreachable '
      'stops retry loop without second upload', () async {
    await _runHttpAlreadySettledCase(
      label: 'unreachable-retry',
      response: null,
      destroySocket: true,
    );
  });
}
