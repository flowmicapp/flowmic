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
import 'package:flowmic/src/session/image_upload.dart' show ImageUploadPoster;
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

const MobileSession _kLanPc = MobileSession(
  token: 'tok-lan',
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
  OutboxDeliveryState? pauseState;
  Completer<void>? stateEntered;
  Completer<void>? stateGate;

  @override
  Future<void> upsert(OutboxItem item) async {
    if (pauseState != null && item.state == pauseState) {
      if (stateEntered != null && !stateEntered!.isCompleted) {
        stateEntered!.complete();
      }
      if (stateGate != null && !stateGate!.isCompleted) {
        await stateGate!.future;
      }
    }
    return super.upsert(item);
  }
}

Future<({
  FakeSocketTransport transport,
  PttSession session,
  InMemoryTimelinePersistence persistence,
  InMemoryOutboxBlobStore blobs,
  TimelineStore store,
  DestinationController destination,
  _GatedOutboxStore outboxStore,
  _Picker picker,
  ChatController controller,
})> _buildLanHarness({
  required ImageUploadPoster httpPoster,
  _GatedOutboxStore? storeOverride,
}) async {
  final FakeSocketTransport transport = FakeSocketTransport()
    ..defaultAck = <String, Object?>{'ok': true};
  final PttSession session = newTestSession(
    transport: transport,
    audio: AudioCapture(recorder: FakeAudioRecorder()),
    stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
  );
  final InMemoryTimelinePersistence persistence = InMemoryTimelinePersistence();
  final InMemoryOutboxBlobStore blobs = InMemoryOutboxBlobStore();
  final TimelineStore store = newTestStore(
    persistence: persistence,
    reaper: newTestReaper(persistence: persistence, images: blobs),
  );
  final DestinationController destination = DestinationController();
  final _GatedOutboxStore outboxStore = storeOverride ?? _GatedOutboxStore();
  final _Picker picker = _Picker();
  final ChatController controller = ChatController(
    outboxStore: outboxStore,
    outboxBlobs: blobs,
    session: session,
    store: store,
    destination: destination,
    syncGate: TimelineSyncGate(transport: transport),
    localPrefs: InMemoryLocalPrefs(),
    imagePicker: picker,
    imageUploadPoster: httpPoster,
    imageThumbnailEncoder: (Uint8List _) async => 'dGh1bWI=',
    imageDownscaler: (Uint8List _, int _) async => null,
  );
  session.serverChannel.value = ServerChannel.lan;
  session.applyPairedIdentity(_kLanPc);
  session.reconnect.configure(
    url: _kLanPc.endpoint,
    token: _kLanPc.token,
    replaceToken: true,
  );
  transport.pushStatus(SocketStatus.connected);
  await Future<void>.delayed(Duration.zero);
  return (
    transport: transport,
    session: session,
    persistence: persistence,
    blobs: blobs,
    store: store,
    destination: destination,
    outboxStore: outboxStore,
    picker: picker,
    controller: controller,
  );
}

Future<TimelineEntry> _seedNote(
  TimelineStore store,
  InMemoryOutboxBlobStore blobs, {
  String clientId = 'i-note-r5',
}) async {
  await blobs.put(requestId: clientId, bytes: _kPng, extension: 'png');
  return store.buildFromUtterance(
    clientId: clientId,
    mode: FlowMode.realtime,
    delivery: Delivery.none,
    text: 'PNG · 77 B',
    origin: 'cloud',
    entryType: TimelineEntry.kImage,
    thumbB64: 'dGh1bWI=',
  );
}

Future<void> _capturingErrors(
  List<Object> errors,
  Future<void> Function() body,
) async {
  final void Function(FlutterErrorDetails)? prev = FlutterError.onError;
  FlutterError.onError = (FlutterErrorDetails d) => errors.add(d.exception);
  try {
    final Completer<void> done = Completer<void>();
    runZonedGuarded<void>(
      () {
        body().then(
          (_) {
            if (!done.isCompleted) done.complete();
          },
          onError: (Object e, StackTrace _) {
            errors.add(e);
            if (!done.isCompleted) done.complete();
          },
        );
      },
      (Object e, StackTrace _) {
        errors.add(e);
        if (!done.isCompleted) done.complete();
      },
    );
    await done.future;
  } finally {
    FlutterError.onError = prev;
  }
}

void main() {
  test(
    'Item 2a: controller.dispose() during in-flight LAN HTTP upload on sendStoredImage does not throw via outboxSettle',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      final h = await _buildLanHarness(
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      bool disposedCtrl = false;
      addTearDown(() async {
        if (!disposedCtrl) await h.controller.dispose();
        await h.session.dispose();
        h.destination.dispose();
        h.store.dispose();
      });

      final TimelineEntry note = await _seedNote(h.store, h.blobs);
      final List<Object> errors = <Object>[];

      ImageSendFailure? res;
      await _capturingErrors(errors, () async {
        final Future<ImageSendFailure?> run =
            h.controller.imageSend.sendStoredImage(note);
        await httpEntered.future;

        disposedCtrl = true;
        await h.controller.dispose();

        httpGate.complete((status: 200, body: '{"ok":true,"mode":"clipboard"}'));
        res = await run;
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
      });

      expect(res, isNull);
      expect(errors, isEmpty);
      expect(await h.outboxStore.loadPending(), isEmpty);
    },
  );

  test(
    'Item 2b: controller.dispose() during OutboxStore.upsert(delivered) inside settleQueued does not throw or return pickerFailed',
    () async {
      final _GatedOutboxStore gatedStore = _GatedOutboxStore()
        ..pauseState = OutboxDeliveryState.delivered
        ..stateEntered = Completer<void>()
        ..stateGate = Completer<void>();
      final h = await _buildLanHarness(
        storeOverride: gatedStore,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) async =>
            (status: 200, body: '{"ok":true,"mode":"clipboard"}'),
      );
      bool disposedCtrl = false;
      addTearDown(() async {
        if (!disposedCtrl) await h.controller.dispose();
        await h.session.dispose();
        h.destination.dispose();
        h.store.dispose();
      });

      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];
      final List<Object> errors = <Object>[];

      ImageSendFailure? res;
      await _capturingErrors(errors, () async {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await gatedStore.stateEntered!.future;

        disposedCtrl = true;
        await h.controller.dispose();

        gatedStore.stateGate!.complete();
        res = await run;
        await Future<void>.delayed(Duration.zero);
      });

      expect(res, isNull);
      expect(errors, isEmpty);
      expect(await h.outboxStore.loadPending(), isEmpty);
    },
  );

  test(
    'Item 2c: full controller.dispose() + store.dispose() during LAN HTTP upload never throws in TimelineStore._replace or replaces rows',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      final h = await _buildLanHarness(
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      bool disposedAll = false;
      addTearDown(() async {
        if (!disposedAll) {
          await h.controller.dispose();
          h.store.dispose();
        }
        await h.session.dispose();
        h.destination.dispose();
      });

      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];
      final List<Object> errors = <Object>[];

      ImageSendFailure? res;
      await _capturingErrors(errors, () async {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await httpEntered.future;

        disposedAll = true;
        await h.controller.dispose();
        h.store.dispose();

        httpGate.complete((status: 200, body: '{"ok":true,"mode":"clipboard"}'));
        res = await run;
        await Future<void>.delayed(Duration.zero);
        await Future<void>.delayed(Duration.zero);
      });

      expect(res, isNull);
      expect(errors, isEmpty);
      expect(h.store.entries.single.status, isNot(EntryStatus.injected));
    },
  );

  test(
    'Item 2d: full dispose during LAN HTTP noAnswer timeout also guards store.applyInjectResult',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      final h = await _buildLanHarness(
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      bool disposedAll = false;
      addTearDown(() async {
        if (!disposedAll) {
          await h.controller.dispose();
          h.store.dispose();
        }
        await h.session.dispose();
        h.destination.dispose();
      });

      h.picker.nextRefs = <_Ref>[_Ref(_kPng)];
      final List<Object> errors = <Object>[];

      ImageSendFailure? res;
      await _capturingErrors(errors, () async {
        final Future<ImageSendFailure?> run = h.controller.imageSend.pickAndSend();
        await httpEntered.future;

        disposedAll = true;
        await h.controller.dispose();
        h.store.dispose();

        httpGate.complete(
          (status: 200, body: '{"ok":false,"error":"INJECT_RESULT_TIMEOUT"}'),
        );
        res = await run;
        await Future<void>.delayed(Duration.zero);
      });

      expect(res, ImageSendFailure.noAnswer);
      expect(h.controller.imageFailure, isNull);
      expect(errors, isEmpty);
      expect(h.store.entries.single.status, isNot(EntryStatus.failed));
    },
  );

  test(
    'Item 2e: controller.dispose() while outbox.drain() is awaiting item attempt never calls onOutboxChanged',
    () async {
      final _GatedOutboxStore gatedStore = _GatedOutboxStore()
        ..pauseState = OutboxDeliveryState.inflight
        ..stateEntered = Completer<void>()
        ..stateGate = Completer<void>();
      final h = await _buildLanHarness(
        storeOverride: gatedStore,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) async =>
            (status: 200, body: '{"ok":true,"mode":"clipboard"}'),
      );
      bool disposedCtrl = false;
      addTearDown(() async {
        if (!disposedCtrl) await h.controller.dispose();
        await h.session.dispose();
        h.destination.dispose();
        h.store.dispose();
      });

      await h.controller.outbox.enqueueText(
        requestId: 'req-drain-dispose',
        entryId: 'e-drain-dispose',
        wireEntryId: null,
        source: 'live',
        text: 'hello',
        mode: 'realtime',
        createdAt: DateTime.now(),
      );

      final List<Object> errors = <Object>[];
      await _capturingErrors(errors, () async {
        final Future<Object?> drainFut = h.controller.outbox.drain();
        await gatedStore.stateEntered!.future;

        disposedCtrl = true;
        await h.controller.dispose();

        gatedStore.stateGate!.complete();
        try {
          await drainFut;
        } catch (e) {
          errors.add(e);
        }
        await Future<void>.delayed(Duration.zero);
      });

      expect(errors, isEmpty);
    },
  );
}
