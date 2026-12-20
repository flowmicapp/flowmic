// Part of image_send_controller.dart — the cloud light-note save: pick →
// validate → a local noted image row. No wire, no queue, no inject state.
//
// Moved VERBATIM out of the controller for the 800-line cap (PH-5), on the
// convention image_send_http.dart and image_send_stored.dart already use: the
// controller keeps a one-line delegate under the original name (`_saveLocal`),
// the body is a top-level function taking the receiver explicitly, and the
// private members it uses are reached through `c.`. Nothing else changed.

part of 'image_send_controller.dart';

/// Cloud light note: pick → validate → local noted image row. Reuses sniff / label /
/// thumbnail; does NOT reuse the inject state machine (no cached/injected/
/// failed faces, no progress beyond preparing, no wire).
Future<ImageSendFailure?> imageSendSaveLocalNote(
  ImageSendController c,
  Uint8List bytes,
  String? thumbB64, {
  bool Function()? stillValid,
  void Function()? onAborted,
}) async {
  if (bytes.isEmpty) return c._raise(ImageSendFailure.emptyFile);
  final ImageMime? mime = sniffImageMime(bytes);
  if (mime == null) return c._raise(ImageSendFailure.unsupportedFormat);
  // Wire-budget / downscale do not apply: this row never goes on a wire.
  //
  // ── ⚠️ THE GAP BELOW IS CLOSED (REQ-12-09 09-I). Original text kept verbatim
  //    — it is what named the fix, and it names it correctly. ────────────────
  //
  //   「🔴 KNOWN GAP, NAMED RATHER THAN IMPLIED (RV-93). This path keeps ONLY
  //    the bounded thumb + label, so a light-note picture has ONE size and
  //    opening the full image
  //    shows the same 256 px preview the row does. The justification that used
  //    to sit here — 「original bytes are never kept on the phone (same rule as
  //    the PC path)」 — died with owner's 2026-08-01 amendment: the PC path now
  //    keeps its bytes, so this is no longer 「the same rule」, it is the one leg
  //    that did not get the second size. Deliberately out of scope for RV-93
  //    (owner's model is about the picture that reaches a PC) and logged for the
  //    card that closes it: the fix is one `rowImages.put(requestId, bytes,
  //    ext)` beside the row build below — the reader would find it via
  //    `pathFor(entry.clientId)` unchanged.」
  //
  // 🔴 WHAT CHANGED, AND WHAT DID NOT. owner 2026-08-12 ruled light-note
  // pictures must be SENDABLE, so the bytes have to exist — the `put` below is
  // literally the line the block above described. What it does NOT do is reach
  // backwards: **rows written before this line existed have no bytes and never
  // will.** They were not deleted, they were never written, so there is nothing
  // to recover and nothing to migrate. The panel states that on those rows
  // rather than offering a tick that could only fail
  // ([AppStrings.lightRecordImageNoOriginal]).
  final String requestId = c._delivery.mintRequestId('i');
  // 🔴 BEFORE the row is built, on purpose. `pathFor(entry.clientId)` is how
  // every reader finds a row's picture, so a row that exists while its bytes do
  // not is a row that momentarily answers 「我没有原图」("I have no original
  // image") — and 09-G's tick box
  // reads exactly that answer. Writing first makes the two consistent at every
  // instant a reader could look.
  //
  // ⚠️ A FAILED WRITE IS NOT FATAL AND MUST NOT ABORT THE SAVE — the same rule
  // `enqueueImage` states on the delivery path. The user asked to keep a note;
  // losing the note because we could not ALSO keep the full-size copy would
  // turn a degraded feature into a lost one. It degrades to exactly the
  // pre-09-I behaviour (thumb + label), which the panel can already describe.
  final String? blobPath = await c._rowImages.put(
    requestId: requestId,
    bytes: bytes,
    extension: imageBlobExtension(mime),
  );
  if (c._disposed || (stillValid != null && !stillValid())) {
    if (blobPath != null) {
      await c._rowImages.discard(blobPath);
    }
    onAborted?.call();
    return null;
  }
  diag('image.note_bytes_kept', <String, Object?>{
    'request_id': requestId,
    'durable': blobPath != null,
    'bytes': bytes.length,
  });
  // The store write IS the whole save (it persists + notifies). No handle is
  // kept: nothing follows it any more — see the retired gate call below.
  c._host.store.buildFromUtterance(
    clientId: requestId,
    mode: c._host.mode,
    delivery: Delivery.none,
    text: imageEntryLabel(mime, bytes.length),
    origin: 'cloud',
    entryType: TimelineEntry.kImage,
    thumbB64: thumbB64,
  );
  // 0.2.27: `await _host.syncGate.onEntryBuilt(entry)` ran here. It was always
  // a no-op for this path (origin:'cloud' ⇒ `shouldSync` false unconditionally)
  // and was kept so the withhold went through the SAME gate as text. The gate is
  // retired with the uplink (owner's architecture ruling); a light-note image now
  // stays on the
  // phone structurally, which is what the call was there to guarantee.
  c._failure = null;
  return null;
}
