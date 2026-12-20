import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_upload.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter/foundation.dart' show VoidCallback;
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

const MobileSession _kPcB = MobileSession(
  token: 'tok-b',
  endpoint: 'http://127.0.0.1:41880',
  channel: 'standalone',
  pcName: 'PC-B',
  pcId: 'pc-b',
  pcMachineUid: 'uid-b',
  pcInstanceId: 'standalone|uid-b',
);

class _Ref implements PickedImageRef {
  _Ref(this.id, this._bytes);

  final String id;
  final Uint8List _bytes;

  @override
  Future<Uint8List> readBytes() async => _bytes;
}

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async {
    if (nextRefs.isEmpty) return null;
    return nextRefs.first.readBytes();
  }

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async => nextRefs;
}

class _GatedOutboxStore extends InMemoryOutboxStore {
  Completer<void>? upsertEntered;
  Completer<void>? upsertGate;
  Completer<void>? loadPendingEntered;
  Completer<void>? loadPendingGate;
  bool pauseNextLoadPending = false;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (item.state == OutboxDeliveryState.queued) {
      final Completer<void>? entered = upsertEntered;
      if (entered != null && !entered.isCompleted) {
        entered.complete();
      }
      final Completer<void>? gate = upsertGate;
      if (gate != null && !gate.isCompleted) {
        await gate.future;
      }
    }
    return super.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() async {
    if (pauseNextLoadPending) {
      pauseNextLoadPending = false;
      final Completer<void>? entered = loadPendingEntered;
      if (entered != null && !entered.isCompleted) {
        entered.complete();
      }
      final Completer<void>? gate = loadPendingGate;
      if (gate != null && !gate.isCompleted) {
        await gate.future;
      }
    }
    return super.loadPending();
  }
}

class _ProbeGatedTransport extends FakeSocketTransport {
  Completer<void>? probeEntered;
  Completer<Object?>? probeGate;

  @override
  Future<R> emitWithAck<R>(
    String event,
    Object? payload, {
    Duration timeout = const Duration(seconds: 3),
  }) async {
    if (probeEntered != null && !probeEntered!.isCompleted) {
      probeEntered!.complete();
    }
    final Completer<Object?>? gate = probeGate;
    if (gate != null && !gate.isCompleted) {
      return (await gate.future) as R;
    }
    return super.emitWithAck<R>(event, payload, timeout: timeout);
  }
}

class _R3Harness {
  _R3Harness({
    ServerChannel channel = ServerChannel.cloudRelay,
    _GatedOutboxStore? storeOverride,
    _ProbeGatedTransport? transportOverride,
    ImageUploadPoster? httpPoster,
  }) {
    transport = transportOverride ?? _ProbeGatedTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController();
    prefs = InMemoryLocalPrefs();
    gate = TimelineSyncGate(transport: transport);
    picker = _Picker();
    outboxStore = storeOverride ?? _GatedOutboxStore();
    outboxBlobs = InMemoryOutboxBlobStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: outboxBlobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: gate,
      localPrefs: prefs,
      imagePicker: picker,
      accountIdentity: () => currentAccount,
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    session.applyPairedIdentity(_kPcA);
    if (channel == ServerChannel.lan) {
      session.reconnect.configure(
        url: _kPcA.endpoint,
        token: _kPcA.token,
        replaceToken: true,
      );
    }
    transport.pushStatus(SocketStatus.connected);
  }

  late final _ProbeGatedTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  late final InMemoryLocalPrefs prefs;
  late final TimelineSyncGate gate;
  late final _Picker picker;
  late final _GatedOutboxStore outboxStore;
  late final InMemoryOutboxBlobStore outboxBlobs;
  late final ChatController controller;
  String? currentAccount = 'user-a@example.com';

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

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
    'batch account change during OutboxStore.upsert leaves zero pending items and Account B drain sends nothing',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertEntered = Completer<void>()
        ..upsertGate = Completer<void>();
      final _R3Harness h = _R3Harness(storeOverride: boxStore);
      addTearDown(h.dispose);

      h.picker.nextRefs = <_Ref>[
        _Ref('1', _kPng),
        _Ref('2', _kPng),
      ];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await boxStore.upsertEntered!.future;

      // Account changes while OutboxStore.upsert is awaiting disk I/O.
      h.currentAccount = 'user-b@example.com';
      h.controller.imageSend.abortForAccountChange();
      boxStore.upsertGate!.complete();
      await sendFut;

      expect(h.injects, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      expect(h.controller.outbox.pendingCountTotal, 0);
      expect(h.store.entries, isEmpty);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.accountChanged);
      expect(summary.unstarted, 2);

      // Draining later under Account B must not leak the aborted item.
      h.transport.emitted.clear();
      await h.controller.outbox.drain();
      expect(h.injects, isEmpty);
    },
  );

  test(
    'batch target switch during _enforceCapacity/loadPending retires item and drain sends nothing',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..loadPendingEntered = Completer<void>()
        ..loadPendingGate = Completer<void>()
        ..pauseNextLoadPending = true;
      final _R3Harness h = _R3Harness(storeOverride: boxStore);
      addTearDown(h.dispose);

      h.picker.nextRefs = <_Ref>[
        _Ref('1', _kPng),
        _Ref('2', _kPng),
      ];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await boxStore.loadPendingEntered!.future;

      // Target computer switches while _enforceCapacity is scanning pending items.
      h.session.applyPairedIdentity(_kPcB);
      boxStore.loadPendingGate!.complete();
      await sendFut;

      expect(h.injects, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      expect(h.controller.outbox.pendingCountTotal, 0);
      expect(h.store.entries, isEmpty);

      final ImageBatchSummary? summary = h.controller.imageBatchSummary;
      expect(summary, isNotNull);
      expect(summary!.abortReason, ImageBatchAbortReason.targetChanged);
      expect(summary.unstarted, 2);

      // Switching back to PC-A and draining must send 0 frames.
      h.session.applyPairedIdentity(_kPcA);
      h.transport.emitted.clear();
      await h.controller.outbox.drain();
      expect(h.injects, isEmpty);
    },
  );

  test(
    'single pick account change during OutboxStore.upsert retires item and Account B drain sends nothing',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertEntered = Completer<void>()
        ..upsertGate = Completer<void>();
      final _R3Harness h = _R3Harness(storeOverride: boxStore);
      addTearDown(h.dispose);

      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await boxStore.upsertEntered!.future;

      h.currentAccount = 'user-b@example.com';
      h.controller.imageSend.abortForAccountChange();
      boxStore.upsertGate!.complete();
      await sendFut;

      expect(h.injects, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      expect(h.controller.outbox.pendingCountTotal, 0);
      expect(h.store.entries, isEmpty);

      h.transport.emitted.clear();
      await h.controller.outbox.drain();
      expect(h.injects, isEmpty);
    },
  );

  test(
    'single pick screen close during ensureLink retires queued item and drain sends nothing',
    () async {
      final _ProbeGatedTransport gatedTransport = _ProbeGatedTransport()
        ..probeEntered = Completer<void>()
        ..probeGate = Completer<Object?>();
      final _R3Harness h = _R3Harness(transportOverride: gatedTransport);
      addTearDown(h.dispose);

      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await gatedTransport.probeEntered!.future;

      // Item was already persisted to OutboxStore before ensureLink(); abort now.
      h.controller.imageSend.abortForScreenClose();
      gatedTransport.probeGate!.complete(<String, Object?>{'ok': true});
      await sendFut;

      expect(h.injects, isEmpty);
      expect(await h.outboxStore.loadPending(), isEmpty);
      expect(h.controller.outbox.pendingCountTotal, 0);
      expect(h.store.entries, isEmpty);

      h.transport.emitted.clear();
      await h.controller.outbox.drain();
      expect(h.injects, isEmpty);
    },
  );

  test(
    'batch screen close triggered right after outbox persist/notify retires item and drain sends nothing',
    () async {
      int httpCalls = 0;
      final _R3Harness h = _R3Harness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) async {
          httpCalls++;
          return (status: 200, body: '{"ok":true}');
        },
      );
      addTearDown(h.dispose);

      h.picker.nextRefs = <_Ref>[
        _Ref('1', _kPng),
        _Ref('2', _kPng),
      ];

      late final VoidCallback listener;
      listener = () {
        if (h.controller.outbox.pendingCountTotal > 0 &&
            h.controller.imageBatchSummary == null) {
          h.controller.removeListener(listener);
          h.controller.imageSend.abortForScreenClose();
        }
      };
      h.controller.addListener(listener);

      await h.controller.imageSend.pickAndSend();

      expect(httpCalls, 0);
      expect(await h.outboxStore.loadPending(), isEmpty);
      expect(h.controller.outbox.pendingCountTotal, 0);
      expect(h.store.entries, isEmpty);
      expect(h.controller.imageBatchSummary?.unstarted, 2);

      await h.controller.outbox.drain();
      expect(h.injects, isEmpty);
    },
  );
}
