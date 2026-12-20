// Part of image_send_controller.dart — payload encoding/downscale prep and
// wire frame DTO building for image deliveries (`_sendClaiming` itself stays
// in `image_send_controller.dart` so POL-M1 handoff census keeps its 2 sites).

part of 'image_send_controller.dart';

Future<({
  Uint8List sendBytes,
  ImagePayload? payload,
  ImageSendFailure? earlyFailure,
  bool aborted,
})> _prepareImagePayloadForSend(
  ImageSendController c,
  Uint8List bytes, {
  required bool original,
  required OutboxDestination? capturedDest,
  required String? intendedInstanceId,
  String? accountId,
  required bool Function() isAborted,
}) async {
  // The bytes that actually become the payload — `bytes` unless the rescue
  // ladder below shrinks them. Tracked because the QUEUE must persist exactly
  // what the wire carries: enqueueing the pre-shrink original would put a
  // different picture on disk from the one this send delivers, and a later
  // drain would then send something the user never saw go out.
  Uint8List sendBytes = bytes;
  ImageEncodeResult encoded = encodeImagePayload(bytes);
  // 🔴 `!original` — the ladder is a RESCUE, and there is nothing to rescue
  // when the user asked for the untouched file. Shrinking it here would hand
  // back a smaller re-encode under the name 「原图」("original image"); the
  // refusal below says so instead, and names the one-tap fix.
  if (!original &&
      encoded.payload == null &&
      encoded.rejection == ImageRejection.tooLarge) {
    // 2026-07-29: the picker's native resize cannot be TRUSTED, only
    // measured — the owner's real phone shipped un-shrunk originals and every
    // camera photo died on the wire (zod reject at 5.5M, engine kill past
    // 8M). Over-budget bytes get one in-app rescue pass — the owner's 1080p
    // compression ruling applied unconditionally — before the loud refusal.
    final Uint8List? shrunk = await downscaleToBudget(
      bytes,
      budget: kInjectImageB64Budget,
      downscaler: c._downscaler,
    );
    if (shrunk != null) {
      encoded = encodeImagePayload(shrunk);
      sendBytes = shrunk;
    }
  }
  if (isAborted()) {
    return (
      sendBytes: sendBytes,
      payload: null,
      earlyFailure: null,
      aborted: true,
    );
  }
  if (_destinationSwitchedForSend(c, capturedDest)) {
    _recordSingleTargetChangedAbort(
      c,
      intendedInstanceId,
      accountId: accountId,
    );
    return (
      sendBytes: sendBytes,
      payload: null,
      earlyFailure: null,
      aborted: true,
    );
  }
  if (!imageOriginalAllowed(c._liveChannel()) &&
      sendBytes.length > kCloudImageBytesMax) {
    return (
      sendBytes: sendBytes,
      payload: null,
      earlyFailure: c._raise(
        ImageSendFailure.cloudImageTooLarge,
        detail: formatBytes(sendBytes.length),
      ),
      aborted: false,
    );
  }
  final ImagePayload? payload = encoded.payload;
  if (payload == null) {
    final ImageSendFailure? failure = switch (encoded.rejection!) {
      ImageRejection.empty => c._raise(ImageSendFailure.emptyFile),
      ImageRejection.unsupportedFormat => c._raise(
        ImageSendFailure.unsupportedFormat,
      ),
      // The user is told the actual size AND the actual ceiling — an
      // unexplained refusal is indistinguishable from a bug. On the
      // original-image path the reason is the tick box, not the picture, so it
      // gets its own code and its own sentence
      // (see [ImageSendFailure.originalTooLarge]).
      ImageRejection.tooLarge => c._raise(
        original ? ImageSendFailure.originalTooLarge : ImageSendFailure.tooLarge,
        detail: formatBytes(encoded.byteLength),
      ),
    };
    return (
      sendBytes: sendBytes,
      payload: null,
      earlyFailure: failure,
      aborted: false,
    );
  }
  return (
    sendBytes: sendBytes,
    payload: payload,
    earlyFailure: null,
    aborted: false,
  );
}

InjectRequestPayload _buildImageInjectRequest({
  required String requestId,
  required TimelineEntry entry,
  required ImagePayload payload,
  required String? targetPcId,
}) => InjectRequestPayload(
  // The protocol requires `text`; an image carries none. Sending the
  // descriptor here would make an older PC TYPE 「🖼 PNG · 214 KB」 into the
  // user's document and call it a delivery, so it stays empty.
  text: '',
  source: InjectSource.image,
  // 🔴 L8 (owner 2026-08-02) — a manual user action. The user just picked this
  // picture out of the album and pressed send; they are watching for it to
  // land. First send only: if it does not get through, the queued retry is
  // judged by the rule in `DeliveryOutbox._attempt`, and an OLD picture pasted
  // into whatever window happens to be focused is exactly the accident the
  // ruling names.
  injectOrigin: InjectOrigin.live,
  requestId: requestId,
  entryId: entry.id,
  imageB64: payload.b64,
  imageMime: payload.mime.wire,
  // RV-74. A picture row carries a mode like any other row — the phone's own
  // row above was built with one (`buildDeliveryRow` → `_host.mode`), and
  // `HistoryItemSchema.mode` is required even for entry_type:'image'. Omit it
  // and the PC's row builder guesses 'realtime', so a screenshot sent while
  // the user is in organize files under realtime on the PC and under organize
  // on the phone: the same picture in two different drawers. `entry.mode`, not
  // `_host.mode`, so the frame and the local row can never answer differently.
  // Legal on this source: the F-2361 「mode is manual-only」 superRefine is gone
  // (protocol-schemas-inject.ts spells out that source:'image' + mode is fine),
  // verified against the LIVE relay, not only against the local schema.
  mode: entry.mode,
  // Card M row-transit fields: the picture bytes never round-trip (they are
  // pasted on the PC and dropped), so `entry_type` + `thumb_b64` are the ONLY
  // things that make this row recognisable as a picture afterwards.
  createdAt: entry.createdAt,
  // No distinguishable original for a picture — always the explicit null.
  sourceText: null,
  entryType: entry.entryType,
  thumbB64: entry.thumbB64,
  deviceLabel: cachedDeviceLabel(),
  targetPcId: targetPcId,
  // RV-68 (0.2.33): the words this picture's row shows. THE SAME STRING the
  // local row above was built with (`text: payload.label`, a few lines up) —
  // passed through, never recomputed, so the phone and the PC cannot end up
  // describing one picture two ways. A PC-side reconstruction was deliberately
  // rejected in B1 for exactly that reason.
  //
  // Legal here and only here: the schema's superRefine binds `entry_caption`
  // to `entry_type:'image'`, and this frame already carries `entryType`
  // (`entry.entryType`, set below/above from the image row). The three other
  // ComposeGate call sites are transcripts and must keep omitting it.
  entryCaption: payload.label,
);

/// Retires an aborted pre-wire image delivery cleanly: clears any unsent
/// first-frame claim and retires the still-queued outbox row without firing a
/// terminal banner, then removes the placeholder timeline row.
Future<void> _retireAbortedBeforeSend(
  ImageSendController c, {
  required String? requestId,
  required String entryId,
  List<String>? claimed,
}) async {
  if (requestId != null && requestId.isNotEmpty) {
    claimed?.remove(requestId);
    await c._host.outbox.cancelBeforeSend(requestId);
  }
  final TimelineEntry? row = c._host.store.findById(entryId);
  if (row != null) {
    try {
      await c._host.store.deleteMany(<TimelineEntry>[row]);
    } on Object catch (e) {
      if (!c._host.store.isDisposed) {
        c._host.store.deleteFailures.record(entryId);
      }
      diag('timeline.reap_failed', <String, Object?>{
        'entry_id': entryId,
        'error': e.runtimeType,
      });
    }
  }
}

bool _imageEmitAlreadySettled(
  ImageSendController c, {
  required String entryId,
  required String requestId,
  required bool durable,
  required Completer<InjectResult?>? waiter,
}) {
  final TimelineEntry? row = c._host.store.findById(entryId);
  if (row != null &&
      (row.status == EntryStatus.injected ||
          row.status == EntryStatus.failed ||
          row.cachedByVerdict)) {
    return true;
  }
  return (waiter != null && waiter.isCompleted) ||
      c._progressRequestId != requestId ||
      _imageAlreadySentOrSettled(c, entryId, requestId, durable: durable);
}
