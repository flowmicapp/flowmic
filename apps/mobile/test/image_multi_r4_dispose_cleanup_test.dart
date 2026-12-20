import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/session/outbox_item.dart';
import 'package:flowmic/src/session/outbox_store.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
import 'package:flowmic/src/signaling/wire_payloads.dart' show Delivery, FlowMode;
import 'package:flowmic/src/timeline/timeline_entry.dart';
import 'package:flowmic/src/timeline/timeline_persistence.dart';
import 'package:flowmic/src/timeline/timeline_store.dart';
import 'package:flowmic/src/timeline/timeline_sync.dart';
import 'package:flutter/foundation.dart' show FlutterError, FlutterErrorDetails;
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

class _GatedOutboxStore extends InMemoryOutboxStore {
  Completer<void>? upsertEntered;
  Completer<void>? upsertGate;
  Completer<void>? loadPendingEntered;
  Completer<void>? loadPendingGate;
  bool pauseNextLoadPending = false;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (item.state == OutboxDeliveryState.queued) {
      if (upsertEntered != null && !upsertEntered!.isCompleted) {
        upsertEntered!.complete();
      }
      if (upsertGate != null && !upsertGate!.isCompleted) {
        await upsertGate!.future;
      }
    }
    return super.upsert(item);
  }

  @override
  Future<List<OutboxItem>> loadPending() async {
    if (pauseNextLoadPending) {
      pauseNextLoadPending = false;
      if (loadPendingEntered != null && !loadPendingEntered!.isCompleted) {
        loadPendingEntered!.complete();
      }
      if (loadPendingGate != null && !loadPendingGate!.isCompleted) {
        await loadPendingGate!.future;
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
    if (probeGate != null && !probeGate!.isCompleted) {
      return (await probeGate!.future) as R;
    }
    return super.emitWithAck<R>(event, payload, timeout: timeout);
  }
}

class _DisposeHarness {
  _DisposeHarness({
    _GatedOutboxStore? storeOverride,
    _ProbeGatedTransport? transportOverride,
  }) {
    transport = transportOverride ?? _ProbeGatedTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    persistence = InMemoryTimelinePersistence();
    blobs = InMemoryOutboxBlobStore();
    store = newTestStore(
      persistence: persistence,
      reaper: newTestReaper(persistence: persistence, images: blobs),
    );
    destination = DestinationController();
    outboxStore = storeOverride ?? _GatedOutboxStore();
    controller = ChatController(
      outboxStore: outboxStore,
      outboxBlobs: blobs,
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => 'user-a@example.com',
      deliveryResultTimeout: const Duration(milliseconds: 200),
      imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = ServerChannel.cloudRelay;
    session.applyPairedIdentity(_kPcA);
    transport.pushStatus(SocketStatus.connected);
  }

  late final _ProbeGatedTransport transport;
  late final PttSession session;
  late final InMemoryTimelinePersistence persistence;
  late final InMemoryOutboxBlobStore blobs;
  late final TimelineStore store;
  late final DestinationController destination;
  late final _GatedOutboxStore outboxStore;
  final _Picker picker = _Picker();
  late final ChatController controller;
  bool _disposed = false;

  Future<void> disposeControllerOnly() async {
    if (!_disposed) {
      _disposed = true;
      await controller.dispose();
    }
  }

  Future<void> disposeAll() async {
    await disposeControllerOnly();
    destination.dispose();
    store.dispose();
    await session.dispose();
    await transport.close();
  }
}

void main() {
  test(
    'Neon #2 / Orch #1: ChatController.dispose() during sendStoredImage OutboxStore.upsert never throws and cleans placeholder row',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertEntered = Completer<void>()
        ..upsertGate = Completer<void>();
      final _DisposeHarness h = _DisposeHarness(storeOverride: boxStore);
      addTearDown(h.disposeAll);

      // Seed a stored light-note picture to re-send.
      const String noteReqId = 'i-note-1';
      await h.blobs.put(requestId: noteReqId, bytes: _kPng, extension: 'png');
      final TimelineEntry note = h.store.buildFromUtterance(
        clientId: noteReqId,
        mode: FlowMode.realtime,
        delivery: Delivery.none,
        text: 'PNG · 77 B',
        origin: 'cloud',
        entryType: TimelineEntry.kImage,
        thumbB64: 'dGh1bWI=',
      );

      final List<Object> errors = <Object>[];
      final void Function(FlutterErrorDetails)? prevOnError = FlutterError.onError;
      FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
      try {
        final Future<ImageSendFailure?> run =
            h.controller.imageSend.sendStoredImage(note);
        await boxStore.upsertEntered!.future;

        await h.disposeControllerOnly();
        boxStore.upsertGate!.complete();
        try {
          expect(await run, isNull);
        } catch (e) {
          errors.add(e);
        }
        await pumpEventQueue();
      } finally {
        FlutterError.onError = prevOnError;
      }

      expect(errors, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      // Only the original stored note row remains; placeholder send row was reaped.
      expect(h.store.entries.map((TimelineEntry e) => e.id), <String>[note.id]);
      expect(
        (await h.persistence.loadAll()).map((TimelineEntry e) => e.id),
        <String>[note.id],
      );
    },
  );

  test(
    'Neon #2 / Orch #1: ChatController.dispose() during pickAndSend OutboxStore.upsert returns null (not pickerFailed) and reaps placeholder row',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertEntered = Completer<void>()
        ..upsertGate = Completer<void>();
      final _DisposeHarness h = _DisposeHarness(storeOverride: boxStore);
      addTearDown(h.disposeAll);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng), _Ref(_kPng)];

      final List<Object> errors = <Object>[];
      final void Function(FlutterErrorDetails)? prevOnError = FlutterError.onError;
      FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
      try {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await boxStore.upsertEntered!.future;

        await h.disposeControllerOnly();
        boxStore.upsertGate!.complete();
        expect(await run, isNull);
        await pumpEventQueue();
      } finally {
        FlutterError.onError = prevOnError;
      }

      expect(errors, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      expect(h.store.entries, isEmpty);
      expect(await h.persistence.loadAll(), isEmpty);
    },
  );

  test(
    'Neon #2 / Orch #1: ChatController.dispose() during single-pick ensureLink() returns null, never notifies, and reaps placeholder row',
    () async {
      final _ProbeGatedTransport gatedTransport = _ProbeGatedTransport()
        ..probeEntered = Completer<void>()
        ..probeGate = Completer<Object?>();
      final _DisposeHarness h = _DisposeHarness(transportOverride: gatedTransport);
      addTearDown(h.disposeAll);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];

      final List<Object> errors = <Object>[];
      final void Function(FlutterErrorDetails)? prevOnError = FlutterError.onError;
      FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
      try {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await gatedTransport.probeEntered!.future;

        await h.disposeControllerOnly();
        gatedTransport.probeGate!.complete(<String, Object?>{'ok': true});
        expect(await run, isNull);
        await pumpEventQueue();
      } finally {
        FlutterError.onError = prevOnError;
      }

      expect(errors, isEmpty);
      expect(await h.outboxStore.loadPending(), isEmpty);
      expect(h.store.entries, isEmpty);
      expect(await h.persistence.loadAll(), isEmpty);
    },
  );

  test(
    'Neon #2 / Orch #1: full ChatController + TimelineStore dispose during OutboxStore.upsert still reaps persisted placeholder row without notify throw',
    () async {
      final _GatedOutboxStore boxStore = _GatedOutboxStore()
        ..upsertEntered = Completer<void>()
        ..upsertGate = Completer<void>();
      final _DisposeHarness h = _DisposeHarness(storeOverride: boxStore);
      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];

      final List<Object> errors = <Object>[];
      final void Function(FlutterErrorDetails)? prevOnError = FlutterError.onError;
      FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
      try {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await boxStore.upsertEntered!.future;

        await h.disposeAll();
        boxStore.upsertGate!.complete();
        try {
          expect(await run, isNull);
        } catch (e) {
          errors.add(e);
        }
        await pumpEventQueue();
      } finally {
        FlutterError.onError = prevOnError;
      }

      expect(errors, isEmpty);
      expect(await boxStore.loadPending(), isEmpty);
      expect(h.store.entries, isEmpty);
      expect(await h.persistence.loadAll(), isEmpty);
    },
  );
}
