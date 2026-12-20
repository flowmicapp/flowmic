import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException;
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/account_store.dart';
import 'package:flowmic/src/auth/login_controller.dart';
import 'package:flowmic/src/auth/token_storage.dart'
    show InMemoryTokenStorage, MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/connections_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_upload.dart' show ImageUploadPoster;
import 'package:flowmic/src/session/instance_probe.dart'
    show HealthReading, ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/session/pc_presence_probe.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart'
    show Delivery, FlowMode;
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

const MobileSession _kPcA = MobileSession(
  token: 'tok-a',
  endpoint: 'http://127.0.0.1:41879',
  channel: 'standalone',
  pcName: 'PC-A',
  pcId: 'pc-a',
  pcMachineUid: 'uid-a',
  pcInstanceId: 'standalone|uid-a',
);

class _Ref implements PickedImageRef {
  _Ref(this._bytes);

  final Uint8List _bytes;

  @override
  Future<Uint8List> readBytes() async => _bytes;
}

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async =>
      nextRefs.isEmpty ? null : nextRefs.first.readBytes();

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async => nextRefs;
}

class _GatedBlobStore extends InMemoryOutboxBlobStore {
  Completer<void>? readEntered;
  Completer<void>? readGate;
  Completer<void>? putEntered;
  Completer<void>? putGate;
  final Set<String> storedPaths = <String>{};

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    if (putEntered != null && !putEntered!.isCompleted) {
      putEntered!.complete();
    }
    if (putGate != null && !putGate!.isCompleted) {
      await putGate!.future;
    }
    final String? p = await super.put(
      requestId: requestId,
      bytes: bytes,
      extension: extension,
    );
    if (p != null) storedPaths.add(p);
    return p;
  }

  @override
  Future<Uint8List?> read(String path) async {
    if (readEntered != null && !readEntered!.isCompleted) {
      readEntered!.complete();
    }
    if (readGate != null && !readGate!.isCompleted) {
      await readGate!.future;
    }
    return super.read(path);
  }

  @override
  Future<void> discard(String path) async {
    storedPaths.remove(path);
    return super.discard(path);
  }
}

class _FailingBlobStore extends InMemoryOutboxBlobStore {
  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async => null;
}

class _GatedOutboxStore extends InMemoryOutboxStore {
  Completer<void>? upsertQueuedEntered;
  Completer<void>? upsertQueuedGate;
  Completer<void>? settleUpsertEntered;
  Completer<void>? settleUpsertGate;
  bool pauseNextSettleUpsert = false;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (item.state == OutboxDeliveryState.queued && pauseNextSettleUpsert) {
      pauseNextSettleUpsert = false;
      if (settleUpsertEntered != null && !settleUpsertEntered!.isCompleted) {
        settleUpsertEntered!.complete();
      }
      if (settleUpsertGate != null && !settleUpsertGate!.isCompleted) {
        await settleUpsertGate!.future;
      }
    } else if (item.state == OutboxDeliveryState.queued) {
      if (upsertQueuedEntered != null && !upsertQueuedEntered!.isCompleted) {
        upsertQueuedEntered!.complete();
      }
      if (upsertQueuedGate != null && !upsertQueuedGate!.isCompleted) {
        await upsertQueuedGate!.future;
      }
    }
    return super.upsert(item);
  }
}

class _ProbeGatedTransport extends FakeSocketTransport {
  Completer<void>? pingEntered;
  Completer<Object?>? pingGate;

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    if (event == FlowMicEvents.heartbeat) {
      if (pingEntered != null && !pingEntered!.isCompleted) {
        pingEntered!.complete();
      }
      if (pingGate != null && !pingGate!.isCompleted) {
        return (await pingGate!.future) as R;
      }
    }
    return super.emitWithAck<R>(event, payload, timeout: timeout);
  }
}

class _Harness {
  _Harness({
    bool fixedRecordOnly = false,
    ServerChannel channel = ServerChannel.cloudRelay,
    bool pairPc = true,
    OutboxBlobStore? blobStore,
    _GatedOutboxStore? outboxStoreOverride,
    _ProbeGatedTransport? transportOverride,
    ImageUploadPoster? httpPoster,
  }) {
    transport = transportOverride ?? _ProbeGatedTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
      tokenStorage: InMemoryTokenStorage(),
    );
    store = newTestStore();
    destination = DestinationController(fixedRecordOnly: fixedRecordOnly);
    blobs = blobStore ?? _GatedBlobStore();
    outboxStore = outboxStoreOverride ?? _GatedOutboxStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => currentAccount,
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    if (!fixedRecordOnly && pairPc) {
      session.applyPairedIdentity(_kPcA);
      if (channel == ServerChannel.lan) {
        session.reconnect.configure(
          url: _kPcA.endpoint,
          token: _kPcA.token,
          replaceToken: true,
        );
      }
    }
    transport.pushStatus(SocketStatus.connected);
  }

  late final _ProbeGatedTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  late final OutboxBlobStore blobs;
  late final _GatedOutboxStore outboxStore;
  final _Picker picker = _Picker();
  late final ChatController controller;
  String? currentAccount = 'user-a@example.com';

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  Future<TimelineEntry> seedNote() async {
    const String reqId = 'i-seed-note';
    await blobs.put(requestId: reqId, bytes: _kPng, extension: 'png');
    return store.buildFromUtterance(
      clientId: reqId,
      mode: FlowMode.realtime,
      delivery: Delivery.none,
      text: 'PNG · 77 B',
      origin: 'cloud',
      entryType: TimelineEntry.kImage,
      thumbB64: 'dGh1bWI=',
    );
  }

  Future<void> dispose() async {
    await controller.dispose();
    destination.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  test(
    'Orch #2 / Neon #3 Path A: sendStoredImage aborted during OutboxStore.upsert records screenClosed summary instead of silent drop',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertQueuedEntered = Completer<void>()
        ..upsertQueuedGate = Completer<void>();
      final _Harness h = _Harness(outboxStoreOverride: boxStore);
      addTearDown(h.dispose);
      final TimelineEntry note = await h.seedNote();

      final Future<ImageSendFailure?> sendFut =
          h.controller.imageSend.sendStoredImage(note);
      await boxStore.upsertQueuedEntered!.future;

      h.controller.imageSend.abortForScreenClose();
      boxStore.upsertQueuedGate!.complete();
      expect(await sendFut, isNull);

      expect(await boxStore.loadPending(), isEmpty);
      expect(h.store.entries.map((TimelineEntry e) => e.id), <String>[note.id]);
      final ImageBatchSummary? summary =
          h.controller.imageSend.batchSummaryForConnections;
      expect(summary, isNotNull);
      expect(summary!.total, 1);
      expect(summary.unstarted, 1);
      expect(summary.abortReason, ImageBatchAbortReason.screenClosed);
    },
  );

  test(
    'Orch #2 / Neon #3 Path B: sendStoredImage noPcTarget flip during rowImageBytes records targetChanged summary',
    () async {
      final _GatedBlobStore blobStore = _GatedBlobStore()
        ..readEntered = Completer<void>()
        ..readGate = Completer<void>();
      final _Harness h = _Harness(blobStore: blobStore);
      addTearDown(h.dispose);
      final TimelineEntry note = await h.seedNote();

      final Future<ImageSendFailure?> sendFut =
          h.controller.imageSend.sendStoredImage(note);
      await blobStore.readEntered!.future;

      h.destination.configureFixed(fixedRecordOnly: true);
      blobStore.readGate!.complete();
      expect(await sendFut, isNull);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.total, 1);
      expect(summary.unstarted, 1);
      expect(summary.abortReason, ImageBatchAbortReason.targetChanged);
    },
  );

  test(
    'Orch #3 Path A: signOutCloud on pre-wire SaaS batch preserves abort summary on ConnectionsPage even after logout clears account',
    () async {
      final _ProbeGatedTransport gatedTransport = _ProbeGatedTransport()
        ..pingEntered = Completer<void>()
        ..pingGate = Completer<Object?>()
        ..connectSucceeds = true;
      final PttSession session = newTestSession(
        transport: gatedTransport,
        audio: AudioCapture(recorder: FakeAudioRecorder()),
        stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
        tokenStorage: InMemoryTokenStorage(),
      );
      final TimelineStore store = newTestStore();
      final DestinationController destination = DestinationController();
      late final LoginController login;
      late final ChatController controller;
      login = LoginController(
        transport: gatedTransport,
        accountStore: InMemoryAccountStore(),
        saasEndpoint: 'https://saas.test:443',
        onBeforeAccountChange: () => controller.stopRecordingForAccountChange(),
      );
      final ConnectionsController connections = ConnectionsController(
        session: session,
        login: login,
        saasEndpoint: 'https://saas.test:443',
        healthReader: (Uri _, Duration _) async =>
            const HealthReading(ok: false, channel: null),
        presenceReader: (Uri _, String _, Duration _) async =>
            PcPresenceReading.unknown,
      );
      final _Picker picker = _Picker()
        ..nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];
      controller = ChatController(
        outboxStore: newTestOutboxStore(),
        outboxBlobs: InMemoryOutboxBlobStore(),
        session: session,
        store: store,
        destination: destination,
        syncGate: TimelineSyncGate(transport: gatedTransport),
        localPrefs: InMemoryLocalPrefs(),
        imagePicker: picker,
        accountIdentity: () => login.email,
        deliveryResultTimeout: const Duration(milliseconds: 200),
        imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
        imageDownscaler: (Uint8List _, int _) async => null,
      );
      addTearDown(() async {
        await controller.dispose();
        connections.dispose();
        login.dispose();
        destination.dispose();
        store.dispose();
        await session.dispose();
        await gatedTransport.close();
      });

      gatedTransport.ackQueue.add(<String, Object?>{
        'ok': true,
        'token': 'jwt-a',
        'user': <String, Object?>{
          'id': 'u1',
          'email': 'a@b.co',
          'plan': 'free',
        },
        'mode': 'saas',
      });
      await login.login(email: 'a@b.co', password: 'secret12');
      gatedTransport.ackQueue.add(<String, Object?>{
        'pairing_id': 'p-cloud',
        'mobile_token': 'fm_${'0' * 64}',
        'pc_id': 'pc-cloud',
        'pc_instance_id': 'flowmic-cloud-instance',
        'pc_name': 'FlowMic Cloud',
        'room_uuid': 'room-1',
        'pc_online': true,
        'role': 'active',
      });
      await connections.enterCloud();
      session.serverChannel.value = ServerChannel.cloudRelay;
      gatedTransport.pushStatus(SocketStatus.connected);

      final Future<ImageSendFailure?> sendFut = controller.imageSend.pickAndSend();
      await gatedTransport.pingEntered!.future;

      await connections.signOutCloud();
      gatedTransport.pingGate!.complete(<String, Object?>{'ok': true});
      await sendFut;

      expect(login.isLoggedIn, isFalse);
      final ImageBatchSummary? sum =
          controller.imageSend.batchSummaryForConnections;
      expect(sum, isNotNull);
      expect(sum!.unstarted, 2);
      expect(sum.abortReason, ImageBatchAbortReason.accountChanged);
    },
  );

  test(
    'Orch #3 Path B: returning to ConnectionsPage after clearConnectedInstance keeps targetChanged summary for same account',
    () async {
      final _Harness h = _Harness(channel: ServerChannel.cloudRelay);
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(1));

      final Map<String, Object?> p0 =
          Map<String, Object?>.from(h.injects[0].data! as Map);
      h.transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
        'ok': false,
        'mode': 'clipboard',
        'request_id': p0['request_id'],
        'entry_id': p0['entry_id'],
        'error': 'INJECT_FOCUS_LOST',
      });
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.controller.imageBatchFocusLostPrompt, isNotNull);

      h.session.clearConnectedInstance();
      await sendFut;

      final ImageBatchSummary? sum =
          h.controller.imageSend.batchSummaryForConnections;
      expect(sum, isNotNull);
      expect(sum!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(sum.unstarted, 1);

      // Account switch still hides Account A's targetChanged banner on ConnectionsPage.
      h.currentAccount = 'user-b@example.com';
      expect(h.controller.imageSend.batchSummaryForConnections, isNull);
    },
  );

  test(
    'Neon #4: single non-durable LAN HTTP abort during attempt 0 unreachable still raises ImageSendFailure.pcUnreachable',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      final _Harness h = _Harness(
        channel: ServerChannel.lan,
        blobStore: _FailingBlobStore(),
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await httpEntered.future;

      h.controller.imageSend.abortForScreenClose();
      httpGate.completeError(const SocketException('offline'));

      expect(await sendFut, ImageSendFailure.pcUnreachable);
      expect(h.controller.imageFailure?.reason, ImageSendFailure.pcUnreachable);
      expect(h.store.entries.single.status, EntryStatus.failed);
      expect(h.store.entries.single.failureReason, 'PC_UNREACHABLE');
    },
  );

  test(
    'Neon #5: Notes-mode abort during rowImages.put discards the orphaned blob file',
    () async {
      final _GatedBlobStore blobs = _GatedBlobStore()
        ..putEntered = Completer<void>()
        ..putGate = Completer<void>();
      final _Harness h = _Harness(fixedRecordOnly: true, blobStore: blobs);
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await blobs.putEntered!.future;

      h.controller.imageSend.abortForScreenClose();
      blobs.putGate!.complete();
      await sendFut;

      expect(h.store.entries, isEmpty);
      expect(blobs.storedPaths, isEmpty);
    },
  );

  test(
    'Neon #6: single LAN HTTP attempt 1 unreachable re-checks isAborted after releaseClaimFuture before outbox.drain()',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..settleUpsertEntered = Completer<void>()
        ..settleUpsertGate = Completer<void>();
      late final _Harness h;
      int calls = 0;
      h = _Harness(
        channel: ServerChannel.lan,
        outboxStoreOverride: boxStore,
        httpPoster: (Uri _, String _, Uint8List body, void Function(int, int)? _) async {
          calls++;
          if (calls == 1) {
            final Map<String, Object?> decoded =
                jsonDecode(utf8.decode(body)) as Map<String, Object?>;
            final Map<String, Object?> req =
                decoded['request']! as Map<String, Object?>;
            // Start an overlapping outbox settle on the same request_id that pauses
            // inside upsert so releaseClaimFuture = _firstFrame(...) has to await it.
            boxStore.pauseNextSettleUpsert = true;
            unawaited(
              h.controller.outbox.settle(
                correlationId: req['request_id']! as String,
                ok: false,
                code: 'PC_BUSY',
              ),
            );
            await boxStore.settleUpsertEntered!.future;
          }
          // Make leftLan == true when attempt 1 also fails unreachable.
          h.session.serverChannel.value = ServerChannel.cloudRelay;
          throw const SocketException('unreachable');
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      // Wait for imageSendViaHttp to finish both HTTP attempts and pause at `await releaseClaimFuture`.
      await Future<void>.delayed(const Duration(milliseconds: 25));

      h.currentAccount = 'user-b@example.com';
      h.controller.imageSend.abortForAccountChange();
      boxStore.settleUpsertGate!.complete();
      await sendFut;
      await pumpEventQueue();

      expect(h.injects, isEmpty);
    },
  );
}
