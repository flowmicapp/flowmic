import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException;
import 'dart:typed_data';

import 'package:flowmic/generated/flowmic_events.g.dart';
import 'package:flowmic/src/audio/audio_capture.dart';
import 'package:flowmic/src/auth/token_storage.dart' show MobileSession;
import 'package:flowmic/src/destination/destination_controller.dart';
import 'package:flowmic/src/ptt/ptt_session.dart';
import 'package:flowmic/src/session/chat_controller.dart';
import 'package:flowmic/src/session/compose_gate.dart' show ComposeSendFailure;
import 'package:flowmic/src/session/image_downscale.dart';
import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_controller.dart';
import 'package:flowmic/src/session/image_thumbnail.dart';
import 'package:flowmic/src/session/image_upload.dart';
import 'package:flowmic/src/session/instance_probe.dart' show ServerChannel;
import 'package:flowmic/src/session/outbox_blob_store.dart';
import 'package:flowmic/src/settings/app_settings.dart';
import 'package:flowmic/src/settings/app_strings.dart';
import 'package:flowmic/src/settings/local_prefs.dart';
import 'package:flowmic/src/signaling/inbound_payloads.dart' show InjectResult;
import 'package:flowmic/src/signaling/socket_core.dart';
import 'package:flowmic/src/signaling/state_machine.dart';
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

Uint8List _sizedPng(int extraBytes) => Uint8List.fromList(<int>[
  ..._kPng,
  ...List<int>.filled(extraBytes, 0),
]);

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
  _Ref(this.id, this._bytes);

  final String id;
  final Uint8List _bytes;
  int reads = 0;

  @override
  Future<Uint8List> readBytes() async {
    reads++;
    return _bytes;
  }
}

class _Picker implements ImagePickerPort, ImageMultiPickerPort {
  List<PickedImageRef> nextRefs = const <PickedImageRef>[];
  Future<List<PickedImageRef>> Function()? asyncPick;

  @override
  Future<Uint8List?> pickImage(ImagePickSpec spec) async =>
      nextRefs.isEmpty ? null : nextRefs.first.readBytes();

  @override
  Future<List<PickedImageRef>> pickImages(
    ImagePickSpec spec, {
    int limit = kImageMultiPickMax,
  }) async {
    if (asyncPick != null) return asyncPick!();
    return nextRefs;
  }
}

class _DelayedBlobStore extends InMemoryOutboxBlobStore {
  Completer<void>? entered;
  Completer<void>? gate;

  @override
  Future<String?> put({
    required String requestId,
    required Uint8List bytes,
    required String extension,
  }) async {
    if (entered != null && !entered!.isCompleted) {
      entered!.complete();
    }
    if (gate != null && !gate!.isCompleted) {
      await gate!.future;
    }
    return super.put(requestId: requestId, bytes: bytes, extension: extension);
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

class _SyncInjectTransport extends FakeSocketTransport {
  void Function(_SyncInjectTransport, EventEnvelope)? onInjectEmit;

  @override
  void emit(String event, Object? payload) {
    super.emit(event, payload);
    if (event == FlowMicEvents.injectRequest && onInjectEmit != null) {
      onInjectEmit!(this, emitted.last);
    }
  }
}

class _PolishHarness {
  _PolishHarness({
    bool fixedRecordOnly = false,
    ServerChannel channel = ServerChannel.cloudRelay,
    ImageUploadPoster? httpPoster,
    ThumbnailEncoder? thumbnailEncoder,
    ImageDownscaler? downscaler,
    OutboxBlobStore? blobStore,
    _SyncInjectTransport? transportOverride,
    Duration resultTimeout = const Duration(milliseconds: 200),
  }) {
    transport = transportOverride ?? _SyncInjectTransport();
    session = newTestSession(
      transport: transport,
      audio: AudioCapture(recorder: FakeAudioRecorder()),
      stateMachine: FlowmicStateMachine(justDoneDuration: Duration.zero),
    );
    store = newTestStore();
    destination = DestinationController(fixedRecordOnly: fixedRecordOnly);
    controller = ChatController(
      outboxStore: newTestOutboxStore(),
      outboxBlobs: blobStore ?? InMemoryOutboxBlobStore(),
      session: session,
      store: store,
      destination: destination,
      syncGate: TimelineSyncGate(transport: transport),
      localPrefs: InMemoryLocalPrefs(),
      imagePicker: picker,
      accountIdentity: () => currentAccount,
      deliveryResultTimeout: resultTimeout,
      imageUploadPoster: httpPoster,
      imageThumbnailEncoder: thumbnailEncoder ?? (Uint8List _) async => 'dGh1bWI=',
      imageDownscaler: downscaler ?? (Uint8List _, int _) async => null,
    );
    session.serverChannel.value = channel;
    if (!fixedRecordOnly) {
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

  late final _SyncInjectTransport transport;
  late final PttSession session;
  late final TimelineStore store;
  late final DestinationController destination;
  final _Picker picker = _Picker();
  late final ChatController controller;
  String? currentAccount = 'user-a@example.com';

  List<EventEnvelope> get injects =>
      transport.emittedWhere(FlowMicEvents.injectRequest);

  void pushVerdict(
    int index, {
    required bool ok,
    String mode = 'clipboard',
    String? error,
  }) {
    final Map<String, Object?> payload =
        Map<String, Object?>.from(injects[index].data! as Map);
    transport.pushIncoming(FlowMicEvents.injectResult, <String, Object?>{
      'ok': ok,
      'mode': mode,
      'request_id': payload['request_id'],
      'entry_id': payload['entry_id'],
      'error': ?error,
    });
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
    'Orch #3 / Neon #4: final in-flight photo ok:true after screenClosed clears summary instead of red "Sent 2 of 2"',
    () async {
      final _PolishHarness h = _PolishHarness();
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(1));

      h.pushVerdict(0, ok: true);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      expect(h.injects, hasLength(2));

      // Screen closes while #2 (the final photo, unstarted == 0) is in flight.
      h.controller.imageSend.abortForScreenClose();
      await sendFut;

      expect(h.controller.imageSend.batchSummaryForConnections, isNotNull);
      expect(h.controller.imageSend.batchSummaryForConnections!.inFlight, 1);
      expect(h.controller.imageSend.batchSummaryForConnections!.unstarted, 0);

      // Final in-flight photo settles ok:true -> all 2 of 2 succeeded, summary clears!
      h.pushVerdict(1, ok: true);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(h.controller.imageSend.batchSummaryForConnections, isNull);
      expect(h.controller.imageBatchSummary, isNull);
    },
  );

  test(
    'Orch #3 / Neon #4: _reconcileRetryableOk clearing last failed photo clears aborted summary when unstarted == 0',
    () async {
      final _PolishHarness h = _PolishHarness(
        resultTimeout: const Duration(milliseconds: 30),
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(const Duration(milliseconds: 60));
      // #1 timed out -> failed: 1, batch moves to #2.
      expect(h.injects, hasLength(2));

      h.controller.imageSend.abortForAccountChange();
      await sendFut;

      // Waiter is inFlight: 1; #1 reconciles ok:true, then #2 settles ok:true.
      h.pushVerdict(0, ok: true);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      h.pushVerdict(1, ok: true);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);

      expect(h.controller.imageBatchSummary, isNull);
      expect(h.controller.imageSend.batchSummaryForConnections, isNull);
    },
  );

  test(
    'Orch #4a / Neon #5a: aborted slow LAN HTTP attempt 1 unreachable fallback never triggers outbox.drain() on Account B',
    () async {
      int httpAttempt = 0;
      final Completer<void> secondAttemptEntered = Completer<void>();
      final Completer<({int status, String body})> secondAttemptGate =
          Completer<({int status, String body})>();
      late final _PolishHarness h;
      h = _PolishHarness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) async {
          httpAttempt++;
          if (httpAttempt == 1) {
            throw const SocketException('attempt 0 wake-up failure');
          }
          if (!secondAttemptEntered.isCompleted) {
            secondAttemptEntered.complete();
          }
          return secondAttemptGate.future;
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await secondAttemptEntered.future;

      // Account changes AND channel flips LAN -> Cloud before attempt 1 finishes.
      h.currentAccount = 'user-b@example.com';
      h.controller.imageSend.abortForAccountChange();
      h.session.serverChannel.value = ServerChannel.cloudRelay;
      h.session.reconnect.forgetCredentials();
      await Future<void>.delayed(Duration.zero);

      secondAttemptGate.completeError(const SocketException('attempt 1 failed'));
      await sendFut;
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(h.injects, isEmpty);
      expect(h.controller.imageFailure, isNull);
    },
  );

  test(
    'Orch #4a / Neon #5b: slow LAN HTTP finishing after 20s timer or banner dismiss never raises single-image c.imageFailure',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      late final _PolishHarness h;
      h = _PolishHarness(
        channel: ServerChannel.lan,
        resultTimeout: const Duration(milliseconds: 30),
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await httpEntered.future;

      h.controller.imageSend.abortForScreenClose();
      await Future<void>.delayed(Duration.zero);

      // Wait longer than resultTimeout so _batchSummaryInFlightTimer fires.
      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(h.controller.imageSend.batchSummaryForConnections?.failed, 1);

      // Slow HTTP now finishes with INJECT_PC_OFFLINE.
      httpGate.complete((
        status: 200,
        body: '{"ok":false,"retryable":true,"error":"INJECT_PC_OFFLINE"}',
      ));
      await sendFut;
      await Future<void>.delayed(const Duration(milliseconds: 20));

      expect(h.controller.imageFailure, isNull);
    },
  );

  test(
    'Orch #4b / Neon #5c (durable + non-durable): attempt 0 unreachable + target/channel switch preserves retryable tracking and settles non-durable row failed',
    () async {
      // Subtest 1: durable true + LAN -> Cloud switch on attempt 0 unreachable.
      final _Ref dRef2 = _Ref('2', _kPng);
      // Use a gated HTTP call on attempt 0 so we switch channel cleanly before attempt 1.
      final Completer<void> dEntered = Completer<void>();
      final Completer<({int status, String body})> dGate =
          Completer<({int status, String body})>();
      final _PolishHarness h1 = _PolishHarness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!dEntered.isCompleted) dEntered.complete();
          return dGate.future;
        },
      );
      addTearDown(h1.dispose);
      h1.picker.nextRefs = <_Ref>[_Ref('1', _kPng), dRef2];
      final Future<ImageSendFailure?> f1 = h1.controller.imageSend.pickAndSend();
      await dEntered.future;
      h1.session.serverChannel.value = ServerChannel.cloudRelay;
      dGate.completeError(const SocketException('lan dropped'));
      await f1;

      expect(dRef2.reads, 0);
      expect(h1.controller.imageBatchSummary?.failed, 1);
      expect(h1.controller.imageBatchSummary?.unstarted, 1);
      await h1.controller.outbox.drain();
      expect(h1.injects, hasLength(1));
      h1.pushVerdict(0, ok: true);
      await Future<void>.delayed(Duration.zero);
      await Future<void>.delayed(Duration.zero);
      // #1 reconciled from failed -> succeeded; summary now only reports unstarted: 1.
      expect(h1.controller.imageBatchSummary?.failed, 0);
      expect(h1.controller.imageBatchSummary?.succeeded, 1);

      // Subtest 2: non-durable (_FailingBlobStore) + abort during attempt 0 unreachable.
      final Completer<void> ndEntered = Completer<void>();
      final Completer<({int status, String body})> ndGate =
          Completer<({int status, String body})>();
      final _PolishHarness h2 = _PolishHarness(
        channel: ServerChannel.lan,
        blobStore: _FailingBlobStore(),
        httpPoster: (Uri _, String _, Uint8List _, void Function(int, int)? _) {
          if (!ndEntered.isCompleted) ndEntered.complete();
          return ndGate.future;
        },
      );
      addTearDown(h2.dispose);
      h2.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];
      final Future<ImageSendFailure?> f2 = h2.controller.imageSend.pickAndSend();
      await ndEntered.future;
      h2.controller.imageSend.abortForScreenClose();
      ndGate.completeError(const SocketException('offline'));
      await f2;

      expect(h2.store.entries, hasLength(1));
      expect(h2.store.entries.single.status, EntryStatus.failed);
      expect(h2.store.entries.single.failureReason, 'PC_UNREACHABLE');
    },
  );

  test(
    'Orch #5b: Notes-mode batch abort during rowImages.put writes 0 rows to TimelineStore',
    () async {
      final _DelayedBlobStore blobs = _DelayedBlobStore()
        ..entered = Completer<void>()
        ..gate = Completer<void>();
      final _PolishHarness h = _PolishHarness(
        fixedRecordOnly: true,
        blobStore: blobs,
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), _Ref('2', _kPng)];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await blobs.entered!.future;

      h.controller.imageSend.abortForScreenClose();
      blobs.gate!.complete();
      await sendFut;

      expect(h.store.entries, isEmpty);
      final ImageBatchSummary? s = h.controller.imageSend.batchSummaryForConnections;
      expect(s, isNotNull);
      expect(s!.localOnly, isTrue);
      expect(s.succeeded, 0);
      expect(s.unstarted, 2);
    },
  );

  test(
    'Orch #5a / Neon #7: single-picture pick aborted by accountChanged or screenClosed records single-photo summary instead of silent drop',
    () async {
      final _PolishHarness hAcc = _PolishHarness();
      addTearDown(hAcc.dispose);
      final Completer<void> accPickEntered = Completer<void>();
      final Completer<List<PickedImageRef>> accPickGate =
          Completer<List<PickedImageRef>>();
      final _Ref accRef = _Ref('1', _kPng);
      hAcc.picker.asyncPick = () {
        if (!accPickEntered.isCompleted) accPickEntered.complete();
        return accPickGate.future;
      };
      final Future<ImageSendFailure?> fAcc = hAcc.controller.imageSend.pickAndSend();
      await accPickEntered.future;
      hAcc.currentAccount = 'user-b@example.com';
      hAcc.controller.imageSend.abortForAccountChange();
      accPickGate.complete(<_Ref>[accRef]);
      await fAcc;

      expect(accRef.reads, 0);
      expect(hAcc.controller.imageBatchSummary, isNotNull);
      expect(hAcc.controller.imageBatchSummary!.total, 1);
      expect(hAcc.controller.imageBatchSummary!.unstarted, 1);
      expect(
        hAcc.controller.imageBatchSummary!.abortReason,
        ImageBatchAbortReason.accountChanged,
      );
      final AppStrings en = AppStrings(AppLocale.en);
      expect(
        en.imageBatchSummaryMessage(hAcc.controller.imageBatchSummary!),
        'Photo stopped before starting because the account changed.',
      );

      late final _PolishHarness hClose;
      hClose = _PolishHarness(
        thumbnailEncoder: (Uint8List _) async {
          hClose.controller.imageSend.abortForScreenClose();
          return 'dGh1bWI=';
        },
      );
      addTearDown(hClose.dispose);
      hClose.picker.nextRefs = <_Ref>[_Ref('1', _kPng)];
      await hClose.controller.imageSend.pickAndSend();

      final ImageBatchSummary? closeSum =
          hClose.controller.imageSend.batchSummaryForConnections;
      expect(closeSum, isNotNull);
      expect(closeSum!.total, 1);
      expect(closeSum.unstarted, 1);
      expect(closeSum.abortReason, ImageBatchAbortReason.screenClosed);
      expect(
        en.imageBatchSummaryMessage(closeSum),
        'Photo stopped before starting.',
      );
    },
  );

  test(
    'Orch #6b / Neon #6: single pick original:true LAN -> Cloud switch during _thumbnail refuses >1 MiB locally',
    () async {
      final Completer<void> thumbEntered = Completer<void>();
      final Completer<String?> thumbGate = Completer<String?>();
      late final _PolishHarness h;
      h = _PolishHarness(
        channel: ServerChannel.lan,
        thumbnailEncoder: (Uint8List _) {
          if (!thumbEntered.isCompleted) thumbEntered.complete();
          return thumbGate.future;
        },
      );
      addTearDown(h.dispose);
      h.picker.nextRefs = <_Ref>[_Ref('1', _sizedPng(kCloudImageBytesMax + 1024))];

      final Future<ImageSendFailure?> sendFut =
          h.controller.imageSend.pickAndSend(original: true);
      await thumbEntered.future;

      // Same PC, channel switches LAN -> Cloud while thumbnail is encoding.
      h.session.serverChannel.value = ServerChannel.cloudRelay;
      h.session.reconnect.forgetCredentials();
      thumbGate.complete('dGh1bWI=');

      final ImageSendFailure? failure = await sendFut;
      expect(failure, ImageSendFailure.cloudImageTooLarge);
      expect(h.injects, isEmpty);
    },
  );

  test(
    'Orch #6a: synchronous inject:result inside emitInject arms no orphan 20s ManualDelivery watchdog',
    () async {
      final _SyncInjectTransport syncTransport = _SyncInjectTransport();
      final _PolishHarness h = _PolishHarness(
        transportOverride: syncTransport,
        resultTimeout: const Duration(milliseconds: 50),
      );
      addTearDown(h.dispose);
      syncTransport.onInjectEmit = (_SyncInjectTransport self, EventEnvelope env) {
        self.onInjectEmit = null;
        final Map<String, Object?> req =
            Map<String, Object?>.from(env.data! as Map);
        final InjectResult res = InjectResult.tryFromJson(<String, Object?>{
          'ok': false,
          'mode': 'clipboard',
          'request_id': req['request_id'],
          'entry_id': req['entry_id'],
          'error': 'INJECT_FOCUS_LOST',
        })!;
        h.controller.delivery.applyInjectResult(res, h.store);
        h.controller.imageSend.onInjectSettled(res, h.controller.delivery, 0);
      };
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng)];

      await h.controller.imageSend.pickAndSend();
      await Future<void>.delayed(const Duration(milliseconds: 90));

      expect(h.store.entries, hasLength(1));
      expect(h.store.entries.single.failureReason, 'INJECT_FOCUS_LOST');
      expect(h.controller.delivery.failure, isNot(ComposeSendFailure.noResult));
    },
  );

  test(
    'Neon #8: mismatched non-empty request_id carrying active LAN HTTP batch entryId does not clobber cached verdict',
    () async {
      final Completer<void> httpEntered = Completer<void>();
      final Completer<({int status, String body})> httpGate =
          Completer<({int status, String body})>();
      bool firstCall = true;
      late final _PolishHarness h;
      h = _PolishHarness(
        channel: ServerChannel.lan,
        httpPoster: (Uri _, String _, Uint8List body, void Function(int, int)? _) async {
          if (!firstCall) {
            return (status: 200, body: '{"ok":true,"mode":"clipboard"}');
          }
          firstCall = false;
          final Map<String, Object?> decoded =
              jsonDecode(utf8.decode(body)) as Map<String, Object?>;
          final Map<String, Object?> req =
              decoded['request']! as Map<String, Object?>;
          final String entryId = req['entry_id']! as String;
          // Entry is legitimately marked injected in TimelineStore, while an
          // unrelated stale request_id carrying the same entry_id arrives false.
          h.store.applyInjectResult(correlationId: entryId, ok: true);
          h.controller.imageSend.onInjectSettled(
            InjectResult.tryFromJson(<String, Object?>{
              'ok': false,
              'mode': 'clipboard',
              'request_id': 'stale-other-req',
              'entry_id': entryId,
              'error': 'INJECT_NO_TEXT_TARGET',
            })!,
            h.controller.delivery,
            0,
          );
          if (!httpEntered.isCompleted) httpEntered.complete();
          return httpGate.future;
        },
      );
      addTearDown(h.dispose);
      final _Ref ref2 = _Ref('2', _kPng);
      h.picker.nextRefs = <_Ref>[_Ref('1', _kPng), ref2];

      final Future<ImageSendFailure?> sendFut = h.controller.imageSend.pickAndSend();
      await httpEntered.future;
      await Future<void>.delayed(const Duration(milliseconds: 20));

      httpGate.complete((
        status: 200,
        body: '{"error":"INJECT_RESULT_TIMEOUT"}',
      ));
      await sendFut;

      expect(h.controller.imageBatchFocusLostPrompt, isNull);
      expect(h.controller.imageBatchSummary, isNull);
      expect(h.injects, isEmpty);
    },
  );
}
