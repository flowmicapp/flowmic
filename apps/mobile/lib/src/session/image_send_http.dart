// Part of image_send_controller.dart — the LAN http delivery leg (RCA-v3).
//
// ── WHY THIS FILE EXISTS: THE 800-LINE CAP, AND NOTHING ELSE ─────────────────
//
// `verify:lint` 8/10 (`file-size.mjs`, SRC_MAX = 800) went red when RV-97 rewrote
// the unreachable arm (887 > 800). This is the split the repo already does for
// exactly this reason (chat_outbox_host.dart is `part of chat_controller.dart`),
// and it is a MOVE: every line below is byte-for-byte what it was inside
// [ImageSendController], with two mechanical changes and no third —
//
//   · `_sendViaHttp(...)` → `imageSendViaHttp(c, ...)`, the controller passed
//     explicitly, the convention chat_outbox_host.dart set (a reader sees at
//     each line that this is the controller's own state, not a copy);
//   · the private members it uses are reached through `c.`, which a `part` file
//     may do because it shares the library's privacy scope — no member had to be
//     widened to make this compile, and none may be.
//
// Stated explicitly because a split is the easiest place to smuggle a change
// into: a reader diffing this against git history should find only a move.

part of 'image_send_controller.dart';

const Object _unsetFailureInstance = Object();

Map<String, Object?> _requestJsonWithTarget(
  Map<String, Object?> base,
  String? targetPcId,
) {
  final Map<String, Object?> copy = Map<String, Object?>.of(base);
  if (targetPcId != null && targetPcId.isNotEmpty) {
    copy['target_pc_id'] = targetPcId;
  } else {
    copy.remove('target_pc_id');
  }
  return copy;
}

bool _imageAlreadySentOrSettled(
  ImageSendController c,
  String entryId,
  String? requestId, {
  required bool durable,
}) =>
    (c._host.store.findById(entryId)?.status == EntryStatus.injected) ||
    (durable &&
        requestId != null &&
        requestId.isNotEmpty &&
        c._host.outbox.isInflightOrTerminal(requestId));

bool _releaseIfAlreadySettled(
  ImageSendController c,
  String entryId,
  String requestId, {
  required bool durable,
}) {
  if (!_imageAlreadySentOrSettled(c, entryId, requestId, durable: durable)) {
    return false;
  }
  unawaited(c._firstFrame(requestId, out: false));
  _setBatchOutcome(
    c,
    _batchOutcomeFromSettledStoreOrCache(
      c,
      entryId: entryId,
      requestId: requestId,
    ),
  );
  c._failure = null;
  return true;
}

ImageSendFailure? _finishHttpFailureOutcome(
  ImageSendController c, {
  required TimelineEntry entry,
  required String? reqId,
  required bool retryable,
  required bool fromBatch,
  required ImageSendFailure failure,
  String? detail,
  int? retryAfterMs,
  required Set<String> covers,
  required Object? instanceId,
}) {
  if (_reconcileAbortedInFlightHttpOutcome(
    c,
    entryId: entry.id,
    reqId: reqId,
    ok: false,
    retryable: retryable,
  )) {
    return null;
  }
  if (fromBatch && !c._inBatchMode) {
    final ImageBatchSummary? s = c._batchSummary;
    if (s != null && entry.id.isNotEmpty) {
      if (retryable && reqId != null) {
        c._batchSummaryPendingEntryToReq[entry.id] = reqId;
      } else {
        c._batchSummaryPendingEntryToReq.remove(entry.id);
      }
    }
    if (!c._disposed) c._host.deliveryNotify();
    return null;
  }
  _setBatchOutcome(
    c,
    _BatchEmitResult.failed(
      retryableEntryId: retryable ? entry.id : null,
      retryableRequestId: reqId,
    ),
  );
  return c._raise(
    failure,
    detail: detail,
    retryAfterMs: retryAfterMs,
    covers: covers,
    instanceId: instanceId,
  );
}

void _applyHttpStoreResult(
  ImageSendController c, {
  InjectResult? verdict,
  String? entryId,
  String? failureReason,
}) {
  if (c._host.store.isDisposed) return;
  if (verdict != null) {
    c._delivery.applyInjectResult(verdict, c._host.store);
    return;
  }
  c._host.store.applyInjectResult(
    correlationId: entryId!,
    ok: false,
    failureReason: failureReason,
  );
}

ImageSendFailure? _failNonDurableHold(
  ImageSendController c,
  TimelineEntry entry,
  Set<String> covers, {
  String? detail,
  Object? instanceId = _unsetFailureInstance,
}) {
  _applyHttpStoreResult(
    c,
    entryId: entry.id,
    failureReason: 'PC_UNREACHABLE',
  );
  return c._raise(
    ImageSendFailure.pcUnreachable,
    detail: detail,
    covers: covers,
    instanceId: instanceId,
  );
}

/// Verify [frozenDest] against the live connection via
/// [DeliveryOutboxFirstFrameTarget.resolveFirstFrameTarget] right before an
/// image first frame leaves. When held with a durable item, releases the claim
/// and leaves the item queued for its frozen destination; without a durable
/// item, settles the row failed and raises the non-durable unreachable failure.
({bool send, String? pcId, ImageSendFailure? failure})
    _imageResolveFirstFrameTarget(
  ImageSendController c,
  OutboxDestination? frozenDest,
  String requestId, {
  required TimelineEntry entry,
  required bool durable,
  Object? instanceId = _unsetFailureInstance,
}) {
  if (frozenDest == null) {
    return (send: true, pcId: c._host.targetPcId, failure: null);
  }
  final FirstFrameTarget target =
      c._host.outbox.resolveFirstFrameTarget(frozenDest);
  if (target.send) {
    return (send: true, pcId: target.targetPcId, failure: null);
  }
  c._firstFrame(requestId, out: false);
  diag('image.first_frame_held', <String, Object?>{
    'request_id': requestId,
    'reason': target.holdReason!.name,
    'durable': durable,
  });
  if (!durable) {
    return (
      send: false,
      pcId: null,
      failure: _failNonDurableHold(
        c,
        entry,
        <String>{requestId, entry.id},
        instanceId: instanceId,
      ),
    );
  }
  final bool retryableHold =
      target.holdReason != OutboxAddressRefusal.differentMachine &&
      target.holdReason != OutboxAddressRefusal.legacyPairingMismatch &&
      c._host.outbox.isEntryOwed(entry.id);
  _setBatchOutcome(
    c,
    _BatchEmitResult.failed(
      retryableEntryId: retryableHold ? entry.id : null,
      retryableRequestId: requestId,
    ),
  );
  if (!c._disposed) c._host.deliveryNotify();
  return (send: false, pcId: null, failure: null);
}

/// The LAN http delivery (RCA-v3). The response body IS the verdict; the row
/// settles through the SAME InjectResult path the socket mirror uses (its
/// field names match inject:result deliberately), so a mirror frame arriving
/// later re-applies the same truth instead of fighting a second mechanism.
Future<ImageSendFailure?> imageSendViaHttp(
  ImageSendController c,
  LanImageIngress ingress,
  TimelineEntry entry,
  InjectRequestPayload request, {
  /// Whether this delivery has a durable queue item behind it (`enqueueImage`
  /// returned one). False means the bytes exist only in this call frame: no
  /// drain will ever carry them, so a transport failure really is "the
  /// picture was never sent" (「图片没有发出」). See the unreachable arm.
  required bool durable,
  OutboxDestination? destination,
  Object? instanceId = _unsetFailureInstance,
  bool Function()? isAborted,
}) async {
  final bool fromBatch = c._inBatchMode;
  final Map<String, Object?> item = c._host.syncGate.wireItem(entry);
  final Map<String, Object?> requestJson = request.toJson();
  // 🔴 THE QUEUE ITEM MUST BE SETTLED BY THIS PATH TOO.
  //
  // On the socket leg the PC's `inject:result` reaches the queue through
  // `onInjectResultRouted`. This leg has no such frame — the HTTP response
  // body IS the verdict — so without the calls below the item would sit at
  // `queued` after a perfectly successful delivery and the next reconnect
  // would paste the picture a second time. `settle` is used rather than a
  // direct state write so the SAME rule decides: a terminal code stops, a
  // "not right now" (「现在不行」) code goes back to `queued` (owner: "no
  // matter how long it takes, everything must be delivered" 「不管时间多久，
  // 全部都要投递」). `request.requestId` is the item's own key, never re-minted.
  final String? correlation = request.requestId;
  final bool lateOkTrackable = correlation != null && correlation.isNotEmpty;
  // 🔴 RV-97 ② — the two ids a later `inject:result` can echo for THIS
  // delivery (A-58: `request_id` primary, `entry_id` fallback). Every banner
  // raised below carries them, so the one thing that can prove the banner
  // wrong — the PC saying it pasted the picture — retires it.
  final Set<String> covers = <String>{?correlation, entry.id};
  Future<void> settleQueued({
    required bool ok,
    String? code,
    // Card F12/F1-d — see DeliveryOutbox.settle's own doc.
    int? retryAfterMs,
  }) async {
    if (correlation == null || correlation.isEmpty) return;
    await c._host.outbox.settle(
      correlationId: correlation,
      ok: ok,
      code: code,
      retryAfterMs: retryAfterMs,
    );
  }
  LanImageIngress activeIngress = ingress;
  Map<String, Object?> activeRequestJson = requestJson;
  ImageUploadResult result = const ImageUploadResult(ImageUploadStatus.unreachable);
  bool routeLeftLan = false;
  // One immediate retry on a fresh connection: the first attempt after the
  // photo picker may race OS network wake-up; a second connection is cheap
  // and deterministic. Further retries are the user's call — the banner says
  // exactly what happened.
  for (int attempt = 0; attempt < 2; attempt++) {
    if (isAborted?.call() == true) {
      if (attempt > 0) {
        if (correlation != null && correlation.isNotEmpty) {
          unawaited(c._firstFrame(correlation, out: false));
        }
        final bool retryable = lateOkTrackable;
        final bool handled = _reconcileAbortedInFlightHttpOutcome(
          c,
          entryId: entry.id,
          reqId: correlation,
          ok: false,
          retryable: retryable,
        );
        if (!durable && !c._host.store.isDisposed) {
          if (!handled && !fromBatch) {
            return _failNonDurableHold(
              c,
              entry,
              covers,
              instanceId: instanceId,
            );
          }
          _applyHttpStoreResult(
            c,
            entryId: entry.id,
            failureReason: 'PC_UNREACHABLE',
          );
        }
        if (!handled) {
          _setBatchOutcome(
            c,
            _BatchEmitResult.failed(
              retryableEntryId: retryable ? entry.id : null,
              retryableRequestId: correlation,
            ),
          );
        }
        if (!c._disposed) c._host.deliveryNotify();
      } else {
        await _retireAbortedBeforeSend(
          c,
          requestId: correlation,
          entryId: entry.id,
        );
      }
      return null;
    }
    if (attempt > 0) {
      if (_imageAlreadySentOrSettled(
        c,
        entry.id,
        correlation,
        durable: durable,
      )) {
        break;
      }
      final FirstFrameTarget? recheck = destination == null
          ? null
          : c._host.outbox.resolveFirstFrameTarget(destination);
      if (recheck != null && !recheck.send) {
        break;
      }
      final LanImageIngress? nextIngress = c._host.lanImageIngress;
      final ServerChannel? liveChan = c._liveChannel();
      if (nextIngress == null ||
          (liveChan != null && liveChan != ServerChannel.lan)) {
        routeLeftLan = true;
        diag('image.http_retry_left_lan', <String, Object?>{
          'request_id': request.requestId,
          'entry_id': entry.id,
        });
        break;
      }
      activeIngress = nextIngress;
      activeRequestJson = _requestJsonWithTarget(
        requestJson,
        recheck != null ? recheck.targetPcId : c._host.targetPcId,
      );
    }
    if (c._inBatchMode && c._activeBatch != null && attempt == 0) {
      c._activeBatch!
        ..inFlightRequestId = request.requestId
        ..inFlightEntryId = entry.id
        ..activeItemWireSent = true;
    }
    c._setProgress(const ImageSendProgress(ImageSendStage.uploading, fraction: 0));
    result = await uploadImageInject(
      endpoint: activeIngress.endpoint,
      token: activeIngress.token,
      item: item,
      request: activeRequestJson,
      onProgress: (int sent, int total) {
        if (c._disposed || (isAborted?.call() == true)) return;
        final double f = total <= 0 ? 0 : sent / total;
        c._setProgress(ImageSendProgress(
          ImageSendStage.uploading,
          fraction: f >= 1 ? 1 : f,
        ));
        if (sent >= total) {
          // Bytes are on the server; the response body is still the PC's
          // verdict — not the same fact as a socket-path "emitted, unacked".
          c._setProgress(
            const ImageSendProgress(ImageSendStage.waitingHttpVerdict),
          );
        }
      },
      // D2LAN-B3 — null in production so `uploadImageInject` builds a poster
      // bound to this pairing's pin; tests still inject their own.
      poster: c._uploadPoster,
      pin: activeIngress.pin,
    );
    diag('image.http_upload', <String, Object?>{
      'request_id': request.requestId,
      'attempt': attempt,
      'status': result.status.name,
      'ok': result.ok,
      'error': result.error,
      'saved_to_pc': result.savedToPc,
      // RV-04: `replayed` says the server recognised this request_id and did
      // NOT inject a second time — the one line that makes "did the retry
      // paste it again" (「retry 有没有再粘一次」) answerable from a log instead
      // of from the owner's screen.
      'replayed': result.replayed,
      'retry_after_ms': result.retryAfterMs,
      // RV-97: the raw platform/transport message. It belongs in the LOG, and
      // the banner gets a sentence a human can act on instead.
      'detail': result.detail,
    });
    if (result.status != ImageUploadStatus.unreachable) break;
  }
  // NR-292 (doc 15 §2.6-a, PH-4) — no answer ⇒ the picture may still land, so
  // it stays 「out」 for its 45 s budget; unreachable and a retryable refusal
  // leave it to the next drain as before. The other outcomes settle the item.
  final bool settledAlready = _imageAlreadySentOrSettled(
    c,
    entry.id,
    correlation,
    durable: durable,
  );
  Future<void>? releaseClaimFuture;
  if (correlation != null && correlation.isNotEmpty) {
    releaseClaimFuture = c._firstFrame(
      correlation,
      out: !settledAlready &&
          (result.status == ImageUploadStatus.noAnswer ||
              result.status == ImageUploadStatus.verdict),
    );
  }
  if (result.status != ImageUploadStatus.verdict && settledAlready) {
    final _BatchEmitResult settledOutcome =
        _batchOutcomeFromSettledStoreOrCache(
          c,
          entryId: entry.id,
          requestId: correlation ?? entry.id,
        );
    _setBatchOutcome(c, settledOutcome);
    _reconcileAbortedInFlightHttpOutcome(
      c,
      entryId: entry.id,
      reqId: correlation,
      ok: settledOutcome.succeeded,
      retryable: settledOutcome.retryableEntryId != null,
    );
    c._failure = null;
    if (!c._disposed) c._host.deliveryNotify();
    return null;
  }
  switch (result.status) {
    case ImageUploadStatus.verdict:
      // The PC's real verdict — settle through the shared write-back. A
      // failed paste is the row's ✗ with the PC's own error code, not a
      // banner: same shape as the socket path.
      final InjectResult? verdict = result.verdictJson == null
          ? null
          : InjectResult.tryFromJson(result.verdictJson!);
      if (verdict != null) {
        final int t0 = DateTime.now().millisecondsSinceEpoch;
        if (c._inBatchMode && correlation != null && correlation.isNotEmpty) {
          c._batchSettledVerdicts[correlation] = verdict;
        }
        _applyHttpStoreResult(c, verdict: verdict);
        _setBatchOutcome(
          c,
          _batchOutcomeFromVerdict(
            c,
            verdict,
            entryId: entry.id,
            reqId: correlation,
          ),
        );
        _reconcileAbortedInFlightVerdict(c, verdict);
        if (verdict.ok) {
          _reconcileRetryableOk(c, reqId: correlation, corrId: entry.id);
        }
        await settleQueued(
          ok: verdict.ok,
          code: verdict.error,
          retryAfterMs: verdict.retryAfterMs,
        );
        // If an abort landed while settleQueued() awaited disk I/O, fold
        // post-settle state too so retryable/pending tracking stays exact.
        _reconcileAbortedInFlightVerdict(c, verdict);
        if (verdict.ok) {
          _reconcileRetryableOk(c, reqId: correlation, corrId: entry.id);
        }
        // F3: same counter-name as the socket path — HTTP's response body IS
        // the inject:result equivalent on this ingress.
        diag('latency.ack_to_visible_ms', <String, Object?>{
          'ms': DateTime.now().millisecondsSinceEpoch - t0,
          'path': 'http',
        });
      } else {
        // Malformed or unparseable HTTP response body is never a verified
        // delivery: settle the row failed rather than leaving ⏳ / assuming ✓.
        _applyHttpStoreResult(
          c,
          entryId: entry.id,
          failureReason: result.error,
        );
        await settleQueued(ok: false, code: result.error);
        final bool retryable = lateOkTrackable;
        _setBatchOutcome(
          c,
          _BatchEmitResult.failed(
            retryableEntryId: retryable ? entry.id : null,
            retryableRequestId: correlation,
          ),
        );
        _reconcileAbortedInFlightHttpOutcome(
          c,
          entryId: entry.id,
          reqId: correlation,
          ok: false,
          retryable: retryable,
        );
      }
      c._failure = null;
      if (!c._disposed) c._host.deliveryNotify();
      return null;
    case ImageUploadStatus.pcOffline:
      // "Not right now" (「现在不行」) ⇒ back to `queued`, not refused. It
      // waits for the PC.
      //
      // 🔴 NR-279 S4a — THE QUEUE ITEM FIRST, THE ROW SECOND. This code is in
      // `kDeferPromiseCodes`: the row note it selects promises the computer
      // will not type the picture in on its own, and `settle` records that
      // promise on the item (`deferPromisedAt`). Written the other way round, a
      // kill between the two left a row making the promise over an item that
      // did not know it (`verdictRecordsDeferPromise`'s doc,
      // outbox_inject_origin.dart). Pinned by
      // test/outbox_defer_promise_order_test.dart.
      await settleQueued(ok: false, code: 'INJECT_PC_OFFLINE');
      if (_imageAlreadySentOrSettled(c, entry.id, correlation, durable: durable)) {
        final _BatchEmitResult settledOutcome =
            _batchOutcomeFromSettledStoreOrCache(
              c,
              entryId: entry.id,
              requestId: correlation ?? entry.id,
            );
        _setBatchOutcome(c, settledOutcome);
        _reconcileAbortedInFlightHttpOutcome(
          c,
          entryId: entry.id,
          reqId: correlation,
          ok: settledOutcome.succeeded,
          retryable: settledOutcome.retryableEntryId != null,
        );
        c._failure = null;
        if (!c._disposed) c._host.deliveryNotify();
        return null;
      }
      _applyHttpStoreResult(
        c,
        entryId: entry.id,
        failureReason: 'INJECT_PC_OFFLINE',
      );
      return _finishHttpFailureOutcome(
        c,
        entry: entry,
        reqId: correlation,
        retryable: lateOkTrackable,
        fromBatch: fromBatch,
        failure: ImageSendFailure.pcOffline,
        covers: covers,
        instanceId: instanceId,
      );
    case ImageUploadStatus.noAnswer:
      _applyHttpStoreResult(
        c,
        entryId: entry.id,
        failureReason: 'INJECT_NO_RESULT',
      );
      return _finishHttpFailureOutcome(
        c,
        entry: entry,
        reqId: correlation,
        retryable: lateOkTrackable,
        fromBatch: fromBatch,
        failure: ImageSendFailure.noAnswer,
        covers: covers,
        instanceId: instanceId,
      );
    case ImageUploadStatus.serverRefused:
      // RV-05 — the row's status says ✗ with the SERVER's own code.
      //
      // 0.2.27: the three `markSynced` calls that used to sit in this switch
      // (verdict / pcOffline / noAnswer) are gone with the flag itself. RV-05's
      // asymmetry — "a refused picture must stay in pendingSync" — described a
      // server row that does not exist any more, so there is nothing to be in or
      // out of. The user-visible half is untouched and is the half that
      // mattered: the row still says ✗ with the server's own code, and the
      // resend (重发) button is still there.
      //
      // 🔴 Card F7 (2026-09-02) — `result.error` used to fall back to a
      // HARD-CODED `'PC_BUSY'` when the server sent `retryable:true` with no
      // `error` string. That invented a specific claim ("another phone is
      // occupying this PC") the server never made — this route classifies by
      // the `retryable` flag precisely so an unrecognised code is still
      // handled correctly (see the comment on that flag above), and a MISSING
      // code deserves the same honesty, not a guessed one. `null` degrades to
      // the same honest-if-vague rendering every other unrecognised code
      // already gets (pc_presence.dart's `PcAbsentReason.parse` documents the
      // same rule for the same reason).
      _applyHttpStoreResult(
        c,
        entryId: entry.id,
        failureReason: result.error,
      );
      return _finishHttpFailureOutcome(
        c,
        entry: entry,
        reqId: correlation,
        retryable: lateOkTrackable,
        fromBatch: fromBatch,
        failure: ImageSendFailure.serverRefused,
        detail: result.error,
        retryAfterMs: result.retryAfterMs,
        covers: covers,
        instanceId: instanceId,
      );
    case ImageUploadStatus.refused:
      final String refusedCode = result.error ?? 'INJECT_FRAME_INVALID';
      // The server rejected the FRAME. `INJECT_FRAME_INVALID` /
      // `INJECT_FRAME_TOO_LARGE` are terminal by isTerminalRefusalCode — the
      // same bytes cannot become valid by waiting — so this stops the item
      // rather than retrying it on every reconnect for the life of the install.
      await settleQueued(ok: false, code: refusedCode);
      if (c._host.store.findById(entry.id)?.status == EntryStatus.injected) {
        _setBatchOutcome(c, _BatchEmitResult.succeeded());
        _reconcileAbortedInFlightHttpOutcome(
          c,
          entryId: entry.id,
          reqId: correlation,
          ok: true,
          retryable: false,
        );
        c._failure = null;
        if (!c._disposed) c._host.deliveryNotify();
        return null;
      }
      _applyHttpStoreResult(
        c,
        entryId: entry.id,
        failureReason: refusedCode,
      );
      return _finishHttpFailureOutcome(
        c,
        entry: entry,
        reqId: correlation,
        retryable: false,
        fromBatch: fromBatch,
        failure: ImageSendFailure.rejected,
        detail: result.detail ?? result.error,
        covers: covers,
        instanceId: instanceId,
      );
    case ImageUploadStatus.unreachable:
      // ── 🔴 RV-97 ② — "this attempt didn't connect" IS NOT "the picture was
      // never sent" (「这一次没连上」 IS NOT 「图片没有发出」) ─────────────
      //
      // owner 2026-08-01, real device: "...there's always this red-background
      // notice in the picture, **but the picture DOES make it to the PC and
      // DOES get injected into the input box**" (「…都会有图中的这个红底的提示，
      // **但图是能传到 PC 端且注入到输入框中去的**」). Both halves were true,
      // and the second one is what makes the first a LIE: the queue item is
      // still `queued` (it was never marked inflight on this leg), so the very
      // next drain — the reconnected edge, the next spoken sentence, the
      // resend (重发) button — puts this exact picture on the socket under the
      // SAME `request_id`, the PC pastes it, and the row goes ✓ under a banner
      // still saying it never left.
      //
      // The comment that used to end this arm already KNEW this — "the next
      // drain carries it" — and the code three lines above it settled the row
      // ✗ and raised a terminal-sounding banner anyway. That is red line F2 in
      // its second direction (the mirror of "reporting something unfinished
      // as finished": reporting something finished as unfinished), and it is
      // the same root as RV-90.
      //
      // ⚠️ THE BANNER IS NOT DELETED — IT IS CONDITIONED. When [durable] is
      // false the enqueue itself was refused (blob write failed, or the
      // session has no redeemable destination after `leaveRoom`): nothing will
      // ever retry, the picture really is gone, and the fail-loud banner is
      // the only thing standing between that and a silent failure. That is the
      // positive control, and it must stay red.
      if (!durable) {
        _applyHttpStoreResult(
          c,
          entryId: entry.id,
          failureReason: 'PC_UNREACHABLE',
        );
        if (_reconcileAbortedInFlightHttpOutcome(
          c,
          entryId: entry.id,
          reqId: correlation,
          ok: false,
          retryable: false,
        )) {
          return null;
        }
        if (fromBatch && !c._inBatchMode) {
          if (!c._disposed) c._host.deliveryNotify();
          return null;
        }
        return c._raise(
          ImageSendFailure.pcUnreachable,
          detail: result.detail,
          covers: covers,
          instanceId: instanceId,
        );
      }
      // Durable ⇒ the delivery is OWED, not lost. Nothing is settled (the item
      // is already `queued`; rewriting it would only blank a more informative
      // `lastRefusalNote`) and the row is deliberately left un-settled too, so
      // it renders 📤 "queued" (排队中) off `DeliveryOutbox.queuedEntryIds`
      // instead of ✗. What the user is told is the standing, already-existing
      // sentence "N items still undelivered, delivery resumes automatically
      // once the connection recovers" (「还有 N 条未投递，连接恢复后会自动投递」)
      // (BannerIds.outboxPending) — which is the promise this app can
      // actually keep.
      //
      // ⚠️ SELF-EXPOSING LINE. If the picture is NOT delivered shortly after
      // this fires, the defect is in the drain, not here — and this line plus
      // `outbox.drain_begin` / `outbox.item_sent` are what separate the two.
      diag('image.http_unreachable_queued', <String, Object?>{
        'request_id': request.requestId,
        'entry_id': entry.id,
        // The raw platform message lives HERE and only here: it is diagnostic
        // detail, and 「Invalid argument(s): Unsupported scheme 'ws'…」 is not a
        // sentence any user can act on (RV-97, banner copy).
        'detail': result.detail,
      });
      _setBatchOutcome(
        c,
        _BatchEmitResult.failed(
          retryableEntryId: lateOkTrackable ? entry.id : null,
          retryableRequestId: correlation,
        ),
      );
      _reconcileAbortedInFlightHttpOutcome(
        c,
        entryId: entry.id,
        reqId: correlation,
        ok: false,
        retryable: lateOkTrackable,
      );
      if (!c._disposed) c._host.deliveryNotify();
      final ServerChannel? liveChan = c._liveChannel();
      final bool leftLan = routeLeftLan ||
          c._host.lanImageIngress == null ||
          (liveChan != null && liveChan != ServerChannel.lan);
      if (!fromBatch &&
          !(isAborted?.call() ?? false) &&
          leftLan &&
          destination != null) {
        if (releaseClaimFuture != null) {
          await releaseClaimFuture;
        }
        if (!(isAborted?.call() ?? false) &&
            c._host.outbox.resolveFirstFrameTarget(destination).send) {
          unawaited(c._host.outbox.drain());
        }
      }
      return null;
  }
}
