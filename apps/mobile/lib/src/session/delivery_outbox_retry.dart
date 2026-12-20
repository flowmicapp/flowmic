// NR-286 — the RETRY-WHILE-CONNECTED half of delivery_outbox.dart, a `part` of
// the same library for the same reason as the four parts beside it (the class
// file is near its 800-line cap) and in the same shape as
// delivery_outbox_settle.dart: top-level functions taking the receiver
// explicitly ([box]), so `box._retryTimers` / `box._draining` stay in scope.
//
// Contract: doc 15 `15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md` §2.6-a. Every
// rule number below refers to that list.
//
// THE DEFECT (device, 0.3.116, 2026-10-20 — report.md A1). The drain hung only
// off `DeliveryLinkUp`, a RISING edge. When the computer stays connected but
// does not answer, nothing rises: the 45 s watchdog puts the item back to
// `queued` and it then waits for an edge that never comes. On the device the
// row said 「Pending · no answer yet」 for 6.5 minutes after the computer had
// recovered, with zero copies on it, until the user left the chat and came
// back (leaving = disconnect, coming back = a fresh room join = the edge).
//
// WHAT THIS IS NOT. It is not a second drain trigger for the link coming back
// — that stays ONE subscriber of ONE fact (chat_outbox_host.dart
// `onDeliveryLinkUpRouted`, the F-1 note). It answers a different question,
// 「the link never went anywhere, the answer did」, and it refuses to act when
// the link is not up (rule 3), so the two can never both claim the same moment.

part of 'delivery_outbox.dart';

/// NR-298 — what the queue asks its owner when a retry comes due while the
/// link is not up. Production: chat_controller_wiring.dart `pcAway:`.
typedef OutboxPcAway = ({
  /// `PcPresence.offline` right now: measured away, not merely 「not known to
  /// be online」.
  bool Function() known,

  /// Write the 「computer is away, will not type it in」 sentence on
  /// [OutboxItem.coveredEntryIds]. Called only after the item's
  /// `deferPromisedAt` is persisted (NR-279 S4a: fact first, row second).
  void Function(OutboxItem item) writeRows,
});

/// Rule 1 + 2 — the 45 s watchdog just put [requestId] back to `queued` with no
/// answer. Count it and schedule ONE re-drain after the backoff step for that
/// count. Re-arming replaces a pending timer (rule 6: at most one per item).
void outboxArmNoAnswerRetry(DeliveryOutbox box, String requestId) {
  if (box._disposed) return;
  final int streak = (box._noAnswerStreak[requestId] ?? 0) + 1;
  box._noAnswerStreak[requestId] = streak;
  final List<Duration> steps = box._noAnswerBackoff;
  final Duration wait = steps[(streak - 1).clamp(0, steps.length - 1)];
  _scheduleNoAnswerRetry(box, requestId, wait);
  diag('outbox.no_answer_retry_armed', <String, Object?>{
    'request_id': requestId,
    'streak': streak,
    'wait_ms': wait.inMilliseconds,
  });
}

void outboxArmLiveRetryIfEligible(DeliveryOutbox box, OutboxItem item) {
  if (box._disposed ||
      !box._retryLinkUp() ||
      item.state != OutboxDeliveryState.queued ||
      !_itemTargetsLiveComputer(box, item)) {
    return;
  }
  final DateTime? hold = box._holdOutUntil[item.requestId];
  if (hold != null && hold.isAfter(DateTime.now().toUtc())) return;
  outboxArmNoAnswerRetry(box, item.requestId);
}

Future<void> outboxArmLiveRetryIfStillQueued(
  DeliveryOutbox box,
  List<OutboxItem> candidates,
) async {
  if (box._disposed || !box._retryLinkUp()) return;
  for (final OutboxItem c in candidates) {
    await box._withItemSection(c.requestId, () async {
      if (box._disposed || !box._retryLinkUp()) return;
      final OutboxItem? fresh = await box._findItemByRequestId(c.requestId);
      if (fresh != null) outboxArmLiveRetryIfEligible(box, fresh);
    });
  }
}

/// Rule 1, second half — 45 s + first backoff step budget for beside-queue
/// items or unclaimed frames. Armed and dispatched inside `_withItemSection`.
void outboxArmFirstAttemptGuard(DeliveryOutbox box, String requestId) {
  if (box._disposed) return;
  final Duration wait = box._inflightTimeout + box._noAnswerBackoff.first;
  box._retryTimers.remove(requestId)?.cancel();
  late final Timer timer;
  timer = Timer(
    wait,
    () => unawaited(_onFirstAttemptGuardFired(box, requestId, timer)),
  );
  box._retryTimers[requestId] = timer;
}

Future<void> outboxClaimExpired(
  DeliveryOutbox box,
  String requestId,
  Timer timer,
) =>
    _runRetryTrigger(box, requestId, timer, requireUnsentClaim: true);

Future<void> _onFirstAttemptGuardFired(
  DeliveryOutbox box,
  String requestId,
  Timer timer,
) =>
    _runRetryTrigger(box, requestId, timer, spendFirstBudget: true);

Future<void> _onScheduledRetryFired(
  DeliveryOutbox box,
  String requestId,
  Timer timer,
) =>
    _runRetryTrigger(box, requestId, timer);

Future<void> _runRetryTrigger(
  DeliveryOutbox box,
  String requestId,
  Timer timer, {
  bool requireUnsentClaim = false,
  bool spendFirstBudget = false,
}) async {
  bool shouldDrain = false;
  bool notifyChanged = false;
  await box._withItemSection(requestId, () async {
    if (box._disposed || !identical(box._retryTimers[requestId], timer)) {
      return;
    }
    if (requireUnsentClaim && box._firstFrames[requestId] != true) {
      return;
    }
    box._retryTimers.remove(requestId);
    if (requireUnsentClaim) {
      diag('outbox.first_frame_claim_expired', <String, Object?>{
        'request_id': requestId,
        'limit_ms': kFirstFrameClaimLimit.inMilliseconds,
      });
    }
    if (requireUnsentClaim || spendFirstBudget) {
      box._noAnswerStreak[requestId] =
          (box._noAnswerStreak[requestId] ?? 0) + 1;
      outboxDropFirstFrame(box, requestId);
    }
    final ({bool drain, bool changed}) res =
        await _onNoAnswerRetryDueInSection(box, requestId);
    shouldDrain = res.drain;
    notifyChanged = res.changed;
  });
  if (notifyChanged && !box._disposed) {
    await box._refreshDerived();
    if (!box._disposed) box._host.onOutboxChanged();
  }
  if (shouldDrain && !box._disposed) {
    unawaited(box._drainGuarded(const <String>{}, onlyRequestId: requestId));
  }
}

void _scheduleNoAnswerRetry(
  DeliveryOutbox box,
  String requestId,
  Duration wait,
) {
  box._retryTimers.remove(requestId)?.cancel();
  if (box._disposed) return;
  late final Timer timer;
  timer = Timer(
    wait,
    () => unawaited(_onScheduledRetryFired(box, requestId, timer)),
  );
  box._retryTimers[requestId] = timer;
}

bool _itemTargetsLiveComputer(DeliveryOutbox box, OutboxItem item) {
  final OutboxAddress addr = resolveOutboxTarget(
    destination: item.destination,
    connection: box._host.liveConnection,
  );
  // [addressUnknown] only means `pc_id` is temporarily absent; the live
  // connection still proves it reaches this item's computer.
  return addr is OutboxAddressResolved ||
      (addr is OutboxAddressRefused &&
          addr.reason == OutboxAddressRefusal.addressUnknown);
}

void _deferBusyRetry(DeliveryOutbox box, String requestId) {
  // A pass already holding the queue loaded its list BEFORE this item went
  // back to `queued` (or it is busy with other items); `drain()` would answer
  // `busy` and do nothing for it. Ask again shortly, without counting it as
  // another unanswered attempt.
  _scheduleNoAnswerRetry(box, requestId, kOutboxNoAnswerRetryBusyRecheck);
  // N4 — one line per drain pass (reset when the pass ends, delivery_outbox
  // .dart `_drainGuarded`), not one per due item every 2 s.
  if (!box._retryBusyLogged) {
    box._retryBusyLogged = true;
    diag('outbox.no_answer_retry_skipped', <String, Object?>{
      'request_id': requestId,
      'reason': 'drain_busy',
      'streak': box._noAnswerStreak[requestId],
    });
  }
}

Future<({bool drain, bool changed})> _onNoAnswerRetryDueInSection(
  DeliveryOutbox box,
  String requestId,
) async {
  final OutboxItem? item = await box._findItemByRequestId(requestId);
  if (box._disposed || item == null) return (drain: false, changed: false);
  if (item.state != OutboxDeliveryState.queued) {
    return (drain: false, changed: false);
  }
  // Never judge A's item from B's link or B's pc-away status (PH-5 card #2).
  if (!_itemTargetsLiveComputer(box, item)) {
    diag('outbox.no_answer_retry_skipped', <String, Object?>{
      'request_id': requestId,
      'reason': 'other_computer',
      'streak': box._noAnswerStreak[requestId],
    });
    return (drain: false, changed: false);
  }
  if (!box._retryLinkUp()) {
    final bool pcAway = box._pcAway.known();
    diag('outbox.no_answer_retry_skipped', <String, Object?>{
      'request_id': requestId,
      'reason': 'link_not_up',
      'pc_away': pcAway,
      'streak': box._noAnswerStreak[requestId],
    });
    if (pcAway) {
      final bool promised = await _promiseIfPcAwayInSection(box, item);
      return (drain: false, changed: promised);
    }
    return (drain: false, changed: false);
  }
  if (box._draining) {
    _deferBusyRetry(box, requestId);
    return (drain: false, changed: false);
  }
  diag('outbox.no_answer_retry', <String, Object?>{
    'request_id': requestId,
    'streak': box._noAnswerStreak[requestId],
  });
  return (drain: true, changed: false);
}

/// Rule 6 — the item just went `inflight` through SOME drain (this retry, a
/// link-up edge, the user's press). Its pending retry has nothing left to do;
/// the streak stays, because the answer to this attempt is not in yet.
void outboxCancelNoAnswerRetryTimer(DeliveryOutbox box, String requestId) {
  box._retryTimers.remove(requestId)?.cancel();
  outboxDropFirstFrame(box, requestId);
}

/// Rule 7 — the item got an answer (any verdict). Back to a clean slate.
void outboxClearNoAnswerRetry(DeliveryOutbox box, String requestId) {
  box._retryTimers.remove(requestId)?.cancel();
  box._noAnswerStreak.remove(requestId);
  outboxDropFirstFrame(box, requestId);
}

/// NR-298 (doc 15 §2.6-a rule 3, 2026-12-16 addition). Runs inside the item's
/// serialized section so a concurrent settle cannot land between the read,
/// persist, and `pcAway.writeRows`.
Future<bool> _promiseIfPcAwayInSection(
  DeliveryOutbox box,
  OutboxItem item,
) async {
  if (box._disposed) return false;
  if (!_itemTargetsLiveComputer(box, item)) return false;
  if (item.state != OutboxDeliveryState.queued || item.deferPromisedAt != null) {
    return false;
  }
  final DateTime now = clock.now().toUtc();
  final InjectOrigin wouldGo = outboxInjectOrigin((
    createdAt: item.createdAt,
    attemptAt: now,
    userRequested: false,
    deferPromised: false,
  ));
  if (wouldGo == InjectOrigin.live) {
    final Duration wait = item.createdAt
            .add(kLiveDeliveryWindow)
            .difference(now) +
        const Duration(milliseconds: 1);
    _scheduleNoAnswerRetry(box, item.requestId, wait);
    diag('outbox.pc_away_promise_waits', <String, Object?>{
      'request_id': item.requestId,
      'wait_ms': wait.inMilliseconds,
    });
    return false;
  }
  final OutboxItem promised = item.copyWith(deferPromisedAt: now);
  await box._persistItem(promised, op: 'pc_away_promise');
  if (box._disposed) return false;
  diag('outbox.pc_away_promise', <String, Object?>{
    'request_id': item.requestId,
    'rows': item.coveredEntryIds.length,
    'age_ms': now.difference(item.createdAt).inMilliseconds,
  });
  box._pcAway.writeRows(promised);
  return true;
}
