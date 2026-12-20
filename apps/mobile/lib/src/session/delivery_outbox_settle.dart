// 卡 B4-17 / L8 800-line cap — the SETTLE half of delivery_outbox.dart, moved
// VERBATIM into a `part` of the same library.
//
// 🔴 NOTHING WAS CHANGED IN THE MOVE except the receiver: every member below was
// an instance method of [DeliveryOutbox] and is now a library-private top-level
// function taking it explicitly ([box]) — the SAME shape chat_outbox_host.dart
// established for chat_controller.dart, and the reason it works is that a `part`
// shares the library, so `box._store` / `box._watchdogs` are still in scope.
// `DeliveryOutbox.settle` itself stays on the class as a one-line delegate, so no
// caller and no test double had to be edited. **Any diff here beyond 「moved」 is a
// bug.**
//
// ⚠️ Correction (D9, 0.3.0): the sentence above described the L8 move and is kept as
// history, not as a ban. D9 rerouted every `_store.upsert` /
// `_store.findByRequestId` in this file through `DeliveryOutbox._persistItem` /
// `_findItemByRequestId` — the disk-degradation seam — so a settle on a broken
// disk updates the in-memory shadow instead of throwing the verdict away. The
// settle RULES below are unchanged.
//
// WHY THIS IS THE RIGHT CUT and not just the biggest one. delivery_outbox.dart
// answers 「when, which item, and where it goes」; this file answers 「after the
// other side replies, is this item finished or not」. They are read at different
// times by different people, and they have different red lines — the drain's is
// cross-wiring IDs is absolutely forbidden, this one's is 「`inflight →
// delivered` can only be flipped by the PC's own inject:result」.

part of 'delivery_outbox.dart';

// ── settle ─────────────────────────────────────────────────────────────────

/// The PC answered. [correlationId] is the A-58 echo (`request_id` or
/// `entry_id`); [ok] is its verdict; [code] its error code when it failed.
///
/// 🔴 `inflight → delivered` happens HERE AND ONLY HERE — the PC's own
/// `inject:result` is the only thing allowed to flip that latch. Nothing local
/// (not a timer, not an emit returning true) may claim a delivery.
///
/// 🔴 卡 F2 — **`ok` is not the only form of success**. The question at this
/// layer is 「is this item still owed **delivery**」, while `ok` answers
/// whether the **injection** succeeded or not. An `ok:false` — as long as it
/// is a verdict the PC itself made on the injection segment — already means
/// the delivery segment is finished (doc 15 §2.0.1). The criterion is
/// [isPcInjectionVerdictCode], whose single source of truth is
/// `packages/protocol/src/inject-verdict-authorship.ts`.
/// ⚠️ **`mode` is deliberately NOT threaded through**: it cannot determine
/// authorship in either direction (the server's stand-in reply also stamps
/// `mode:'cached'`, and the PC's admission-layer refusal stamps
/// `mode:'sendinput'`); the reasoning and grep coordinates are written in the
/// file header of `outbox_inject_authorship.dart`.
Future<void> outboxSettle(
  DeliveryOutbox box, {
  required String correlationId,
  String? requestId,
  required bool ok,
  String? code,
  // Card F12/F1-d — see [DeliveryOutbox._holdOutUntil]. Only consulted on the
  // retryable branch below; a terminal or successful verdict has no next
  // attempt to hold out.
  int? retryAfterMs,
}) async {
  final String? resolvedRequestId = await _resolveSettleRequestId(
    box,
    correlationId,
    requestId: requestId,
  );
  if (resolvedRequestId == null) return;
  final bool changed = await box._withItemSection(resolvedRequestId, () async {
    final OutboxItem? item = await box._findItemByRequestId(resolvedRequestId);
    if (item == null) return false;
    return _outboxSettleInSection(
      box,
      item: item,
      ok: ok,
      code: code,
      retryAfterMs: retryAfterMs,
    );
  });
  if (!changed || box._disposed) return;
  await box.refreshDerivedForSettle();
  if (box._disposed) return;
  box._host.onOutboxChanged();
}

Future<bool> _outboxSettleInSection(
  DeliveryOutbox box, {
  required OutboxItem item,
  required bool ok,
  required String? code,
  required int? retryAfterMs,
}) async {
  // ── 🔴 卡 F11 ① — AN ANSWERED ITEM IS ANSWERED ──────────────────────────────
  //
  // Every branch below writes a state unconditionally, so a SECOND verdict for
  // the same delivery rewrites the first one. That is not hypothetical: the PC
  // replays a cached verdict for a repeated `request_id` (dedup.rs `record()`
  // caches per id and `classify()` looks it up for every source), the queue's
  // own retry re-sends under that same id by design, and the relay can answer a
  // frame the PC also answers. A late or duplicate arrival therefore drags a
  // settled item BACKWARDS — `delivered` → `queued` on any retryable code (the
  // queue then re-delivers a sentence that already landed, and the row's
  // 「delivered」 goes back to 「pending delivery」), or a named terminal →
  // `queued`, undoing the 「no unlimited retries」 stop.
  //
  // 🔴 THE SHAPE, NAMED: this is the RV-90 hazard this file's own footer warns
  // about (a second write of the same primary key rolls the state back). The
  // invariant claimed there — each path writes its settled item exactly once —
  // is only true PER CALL. Nothing was stopping a second CALL.
  //
  // ⚠️ NO PATH IS ADDED FOR `refused → delivered`. A genuine `ok:true` after a
  // terminal refusal has no producer today (one frame earns one verdict, and
  // every terminal code here is a refusal that precedes any injection), and
  // 0.2.52 §4 ruled that inventing a recovery path for a state nobody has
  // observed is how façades get built. The diag below is the honest version of
  // that worry: if it ever happens, it is readable.
  if (item.isTerminal) {
    outboxCancelWatchdog(box, item.requestId);
    outboxClearNoAnswerRetry(box, item.requestId);
    // ⚠️ SELF-EXPOSING: 「why didn't this item move along with the final
    // receipt」 must be answerable,
    // and a duplicate verdict is also the first symptom of a dedup/replay bug on
    // the other end.
    diag('outbox.settle_ignored_terminal', <String, Object?>{
      'request_id': item.requestId,
      'state': item.state.name,
      'refused_code': item.refusedCode,
      'late_ok': ok,
      'late_code': code,
    });
    return false;
  }
  if (ok) {
    final OutboxItem delivered =
        item.copyWith(state: OutboxDeliveryState.delivered);
    await box._persistItem(delivered, op: 'settle_delivered');
    diag('outbox.settled', <String, Object?>{
      'request_id': item.requestId,
      'state': 'delivered',
      'attempts': item.attempts,
    });
  } else if (isPcInjectionVerdictCode(code)) {
    final DateTime settleAt = DateTime.now().toUtc();
    final InjectOrigin nextOrigin = outboxInjectOrigin((
      createdAt: item.createdAt,
      attemptAt: settleAt,
      userRequested: false,
      deferPromised: item.deferPromisedAt != null,
    ));
    if (transientVerdictEarnsAnotherAttempt(
      code: code,
      nextOrigin: nextOrigin,
      attempts: item.attempts,
    )) {
      outboxCancelWatchdog(box, item.requestId);
      outboxClearNoAnswerRetry(box, item.requestId);
      await box._persistItem(
        item.copyWith(
          state: OutboxDeliveryState.queued,
          lastRefusalNote: code,
        ),
        op: 'settle_transient_verdict_requeued',
      );
      diag('outbox.settled', <String, Object?>{
        'request_id': item.requestId,
        'state': 'requeued',
        'code': code,
        'attempts': item.attempts,
        'requeue_reason': 'transient_injection_verdict',
        'next_origin': nextOrigin.name,
        'utterance_age_ms':
            settleAt.difference(item.createdAt).inMilliseconds,
        'attempt_cap': kTransientVerdictAttemptCap,
      });
    } else {
      final OutboxItem landed =
          item.copyWith(state: OutboxDeliveryState.delivered);
      await box._persistItem(landed, op: 'settle_pc_verdict');
      diag('outbox.settled', <String, Object?>{
        'request_id': item.requestId,
        'state': 'delivered',
        'code': code,
        'attempts': item.attempts,
        'transient_retry': isTransientInjectionVerdictCode(code),
        'next_origin': nextOrigin.name,
      });
    }
  } else if (code != null && isTerminalRefusalCode(code)) {
    final OutboxItem stopped = item.copyWith(
      state: OutboxDeliveryState.refused,
      refusedCode: code,
    );
    await box._persistItem(stopped, op: 'settle_refused');
    diag('outbox.settled', <String, Object?>{
      'request_id': item.requestId,
      'state': 'refused',
      'code': code,
      'attempts': item.attempts,
    });
  } else {
    final DateTime? holdDeadline = (retryAfterMs != null && retryAfterMs > 0)
        ? DateTime.now().toUtc().add(Duration(milliseconds: retryAfterMs))
        : null;
    if (holdDeadline != null) {
      box._holdOutUntil[item.requestId] = holdDeadline;
    }
    outboxCancelWatchdog(box, item.requestId);
    outboxClearNoAnswerRetry(box, item.requestId);
    final bool promises = verdictRecordsDeferPromise(ok: ok, code: code);
    await box._persistItem(
      item.copyWith(
        state: OutboxDeliveryState.queued,
        lastRefusalNote: code ?? 'INJECT_FAILED',
        deferPromisedAt: promises ? DateTime.now().toUtc() : null,
      ),
      op: 'settle_requeued',
    );
    diag('outbox.settled', <String, Object?>{
      'request_id': item.requestId,
      'state': 'requeued',
      'code': code,
      'attempts': item.attempts,
      'hold_out_ms': retryAfterMs,
      'defer_promised': promises || item.deferPromisedAt != null,
    });
  }
  return true;
}

Future<String?> _resolveSettleRequestId(
  DeliveryOutbox box,
  String correlationId, {
  String? requestId,
}) async {
  if (requestId != null && requestId.isNotEmpty) {
    final OutboxItem? exact =
        await box._findItemByRequestId(requestId, cache: false);
    return exact?.requestId;
  }
  final OutboxItem? byRequest =
      await box._findItemByRequestId(correlationId, cache: false);
  if (byRequest != null) return byRequest.requestId;
  for (final OutboxItem i in await box._loadPendingMerged()) {
    if (i.entryId == correlationId) return i.requestId;
  }
  return null;
}

/// 🔴 Red line 「a latch closed by a remote event must have a local
/// watchdog」, applied to the ITEM.
///
/// If no verdict arrives, the item returns to `queued` — NOT to `refused`.
/// Silence does not prove the delivery is impossible, only that this attempt
/// went unanswered, and owner ruled that those keep trying.
void outboxArmItemWatchdog(DeliveryOutbox box, OutboxItem item) {
  outboxCancelWatchdog(box, item.requestId);
  if (box._disposed) return;
  late final Timer timer;
  timer = Timer(
    box._inflightTimeout,
    () => unawaited(_onWatchdogFired(box, item.requestId, timer)),
  );
  box._watchdogs[item.requestId] = timer;
}

Future<void> _onWatchdogFired(
  DeliveryOutbox box,
  String requestId,
  Timer timer,
) async {
  final bool requeued = await box._withItemSection(requestId, () async {
    if (box._disposed || !identical(box._watchdogs[requestId], timer)) {
      return false;
    }
    box._watchdogs.remove(requestId);
    final OutboxItem? current = await box._findItemByRequestId(requestId);
    if (current == null || current.state != OutboxDeliveryState.inflight) {
      return false;
    }
    await box._persistItem(
      current.copyWith(
        state: OutboxDeliveryState.queued,
        lastRefusalNote: 'INJECT_NO_RESULT',
      ),
      op: 'watchdog_requeue',
    );
    diag('outbox.inflight_timeout', <String, Object?>{
      'request_id': requestId,
      'attempts': current.attempts,
      'budget_ms': box._inflightTimeout.inMilliseconds,
    });
    outboxArmNoAnswerRetry(box, requestId);
    return true;
  });
  if (!requeued || box._disposed) return;
  await box.refreshDerivedForSettle();
  if (box._disposed) return;
  box._host.onOutboxChanged();
}

void outboxCancelWatchdog(DeliveryOutbox box, String requestId) {
  box._watchdogs.remove(requestId)?.cancel();
}

// ⚠️⚠️ `_releaseBytes(OutboxItem settled)` LIVED HERE AND IS DELETED (RV-93).
// It was the app's ONE deletion point for a picture, called from the three
// settle paths above (delivered / terminal refusal / overflow). owner
// 2026-08-01 revoked the ruling it implemented (「delete on successful
// delivery, changed to: keep it」), so
// the queue now deletes nothing at all and `OutboxBlobStore.discard` has zero
// production callers until RV-96.
//
// 🔴 WHAT IS LOST WITH IT, AND WHY THAT IS SAFE — the RV-90 bug it had just
// been fixed for. It took an owner-visible defect to find (2026-08-01 real
// device: 「every cloud-relay image transfer shows as not delivered, yet the
// image has actually already reached the PC and been injected」): it did a
// SECOND upsert of the same primary key with the copy it was handed, so being
// passed the PRE-settle item silently rolled the state back — `delivered` →
// `queued`, a named terminal → `inflight` with its code dropped. The fix was to
// make it take the already-settled copy.
//
// ⚠️ THE FIX IS NOT BEING DISCARDED — THE HAZARD IS. There is no longer any
// second upsert anywhere in `settle` / `_enforceCapacity`: each path writes its
// settled item exactly once, so the state cannot be written twice and cannot be
// rolled back by a stale copy. **A future re-introduction of any post-settle
// write must take the settled copy, for the reasons above.** The regression
// tests kept that name in outbox_test.dart and now assert the stronger fact
// (state sticks AND the picture survives), so a re-introduction that rolls the
// state back still goes red.

// ⚠️ `canResendImage(String requestId)` LIVED HERE AND WAS RETIRED IN 窗口B3-2b.
// Its doc said 「The UI's resend button must be offered IFF this is true」, and
// when the UI came to offer that button it could not use this: it holds ROWS
// (entry ids), not request ids, and a widget cannot await. The answer moved to
// [resendableImageEntryIds] ⇒ this had zero production callers and three test
// assertions, i.e. the exact façade this card exists to remove. Deleted, and
// those tests now assert the set production actually reads.
// WHAT IS LOST, said out loud: it also did a `_blobs.exists` touch, so it
// could catch a file that vanished behind the record's back. Not swallowed —
// the drain reads the bytes for real and settles `OUTBOX_IMAGE_BYTES_GONE`,
// which as of this card has a sentence and a banner that shows it.

