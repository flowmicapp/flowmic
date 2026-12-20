// Part of image_send_controller.dart — batch environment snapshot/guarding,
// socket verdict settlement, in-flight/retryable summary reconciliation, and
// batch abort/pause resolution.
//
// Split from `image_send_batch.dart` to keep every library part well below the
// 800-line source cap (`verify/lint/file-size.mjs`).

part of 'image_send_controller.dart';

class _BatchEnvSnapshot {
  const _BatchEnvSnapshot({
    required this.machineUid,
    required this.pairingIdentity,
    required this.channel,
    required this.noPcTarget,
    required this.accountId,
  });

  final String? machineUid;
  final String? pairingIdentity;
  final ServerChannel? channel;
  final bool noPcTarget;
  final String? accountId;
}

class _BatchRun {
  _BatchRun({
    required this.total,
    required this.epoch,
    required this.instanceId,
    required this.accountId,
    required this.localOnly,
    required this.startEnv,
    this.startDest,
  });

  final int total;
  final int epoch;
  final String? instanceId;
  final String? accountId;
  final bool localOnly;
  final _BatchEnvSnapshot startEnv;
  final OutboxDestination? startDest;
  int processed = 0;
  int succeeded = 0;
  int failed = 0;
  final Map<String, String> retryableFailedEntryToReq = <String, String>{};
  String? inFlightRequestId;
  String? inFlightEntryId;
  bool activeItemWireSent = false;
  Completer<bool>? pausedFocusLost;
  Timer? activeWaiterTimer;
  ImageBatchAbortReason? abortedReason;
}

void _clearBatchSummaryState(ImageSendController c, {bool notify = false}) {
  c._batchSummary = null;
  c._batchSummaryAccountId = null;
  c._batchSummaryPendingEntryToReq.clear();
  c._batchSummaryInFlightEntryId = null;
  c._batchSummaryInFlightReqId = null;
  c._batchSummaryInFlightTimer?.cancel();
  c._batchSummaryInFlightTimer = null;
  if (notify && !c._disposed) c._host.deliveryNotify();
}

void _setBatchOutcome(ImageSendController c, _BatchEmitResult outcome) {
  if (c._inBatchMode) c._lastBatchItemOutcome = outcome;
}

bool _isRetryableErrorCode(String? code) =>
    code == null || !isTerminalRefusalCode(code);

_BatchEmitResult _batchOutcomeFromVerdict(
  ImageSendController c,
  InjectResult verdict, {
  required String entryId,
  String? reqId,
}) {
  if (verdict.ok) return _BatchEmitResult.succeeded();
  final String? code = verdict.error;
  if (kImageNoPasteTargetCodes.contains(code)) {
    return _BatchEmitResult.focusLost(code!);
  }
  final String? effectiveReq = reqId ?? c._lastItemRequestId;
  final bool retryable =
      effectiveReq != null && _isRetryableErrorCode(code);
  return _BatchEmitResult.failed(
    retryableEntryId: retryable ? entryId : null,
    retryableRequestId: effectiveReq,
  );
}

_BatchEmitResult _batchOutcomeFromSettledStoreOrCache(
  ImageSendController c, {
  required String entryId,
  required String requestId,
}) {
  final InjectResult? cached =
      c._batchSettledVerdicts[requestId] ?? c._batchSettledVerdicts[entryId];
  if (cached != null) {
    return _batchOutcomeFromVerdict(
      c,
      cached,
      entryId: entryId,
      reqId: requestId,
    );
  }
  final TimelineEntry? row = c._host.store.findById(entryId);
  if (row?.status == EntryStatus.injected) {
    return _BatchEmitResult.succeeded();
  }
  final String? reason = row?.failureReason;
  if (row != null &&
      kImageNoPasteTargetCodes.contains(reason) &&
      (row.status == EntryStatus.failed ||
          (row.status == EntryStatus.cached && row.cachedByVerdict))) {
    return _BatchEmitResult.focusLost(reason!);
  }
  final bool retryable = _isRetryableErrorCode(reason);
  return _BatchEmitResult.failed(
    retryableEntryId: retryable ? entryId : null,
    retryableRequestId: requestId,
  );
}

_BatchEnvSnapshot _captureBatchEnv(ImageSendController c) {
  final LiveConnection? live = c._liveConnection?.call();
  return _BatchEnvSnapshot(
    machineUid: live?.machineUid,
    pairingIdentity: live?.pairingIdentity ?? c._host.deliveryInstanceId,
    channel: c._liveChannel(),
    noPcTarget: c._host.noPcTarget,
    accountId: c._accountIdentity?.call(),
  );
}

ImageBatchAbortReason? _detectBatchEnvChange(
  _BatchEnvSnapshot start,
  ImageSendController c, {
  OutboxDestination? startDest,
}) {
  final String? nowAccount = c._accountIdentity?.call();
  if (nowAccount != start.accountId) {
    return ImageBatchAbortReason.accountChanged;
  }
  final LiveConnection? live = c._liveConnection?.call();
  final String? nowPairing = live?.pairingIdentity ?? c._host.deliveryInstanceId;
  final ServerChannel? nowChannel = c._liveChannel();
  final bool nowLocalOnly = c._host.noPcTarget;
  if (nowLocalOnly != start.noPcTarget) {
    return ImageBatchAbortReason.targetChanged;
  }
  if (!start.noPcTarget) {
    if (nowChannel != start.channel ||
        live?.machineUid != start.machineUid ||
        nowPairing != start.pairingIdentity) {
      return ImageBatchAbortReason.targetChanged;
    }
    if (startDest != null && _destinationSwitchedForSend(c, startDest)) {
      return ImageBatchAbortReason.targetChanged;
    }
  }
  return null;
}

bool _destinationSwitchedForSend(
  ImageSendController c,
  OutboxDestination? dest,
) {
  if (dest == null) return false;
  final FirstFrameTarget check = c._host.outbox.resolveFirstFrameTarget(dest);
  return !check.send &&
      (check.holdReason == OutboxAddressRefusal.differentMachine ||
          check.holdReason == OutboxAddressRefusal.legacyPairingMismatch);
}

bool _singlePickTargetChanged(
  _BatchEnvSnapshot start,
  OutboxDestination? startDest,
  ImageSendController c,
) {
  if (c._host.noPcTarget != start.noPcTarget) return true;
  if (start.noPcTarget) return false;
  if (_destinationSwitchedForSend(c, startDest)) return true;
  final LiveConnection? live = c._liveConnection?.call();
  final String? nowPairing = live?.pairingIdentity ?? c._host.deliveryInstanceId;
  if (start.machineUid != null && live?.machineUid != start.machineUid) {
    return true;
  }
  final ServerChannel? nowChannel = c._liveChannel();
  if (start.machineUid == null &&
      start.pairingIdentity != null &&
      nowChannel == start.channel &&
      nowPairing != start.pairingIdentity) {
    return true;
  }
  return false;
}

void _recordSinglePickAbort(
  ImageSendController c, {
  required ImageBatchAbortReason reason,
  String? instanceId,
  String? accountId,
  bool localOnly = false,
}) {
  if (c._disposed || c._inBatchMode) return;
  _clearBatchSummaryState(c);
  c._batchSummaryAccountId = accountId ?? c._accountIdentity?.call();
  c._batchSummary = ImageBatchSummary(
    total: 1,
    succeeded: 0,
    failed: 0,
    unstarted: 1,
    abortReason: reason,
    instanceId: instanceId ?? c._host.deliveryInstanceId,
    localOnly: localOnly,
  );
  c._host.deliveryNotify();
}

void _recordSingleTargetChangedAbort(
  ImageSendController c,
  String? intendedInstanceId, {
  String? accountId,
  bool localOnly = false,
}) =>
    _recordSinglePickAbort(
      c,
      reason: ImageBatchAbortReason.targetChanged,
      instanceId: intendedInstanceId,
      accountId: accountId,
      localOnly: localOnly,
    );

ImageBatchSummary? _batchSummaryOnScreenRouted(ImageSendController c) {
  final ImageBatchSummary? s = c._batchSummary;
  if (s == null) return null;
  final bool sameAccount = c._batchSummaryAccountId == c._accountIdentity?.call();
  return switch (s.abortReason) {
    ImageBatchAbortReason.accountChanged => s,
    ImageBatchAbortReason.targetChanged => sameAccount ? s : null,
    ImageBatchAbortReason.screenClosed ||
    ImageBatchAbortReason.focusLostLeft ||
    ImageBatchAbortReason.none =>
      (sameAccount && s.instanceId == c._host.deliveryInstanceId) ? s : null,
  };
}

ImageBatchSummary? _batchSummaryForConnectionsRouted(ImageSendController c) {
  final ImageBatchSummary? s = c._batchSummary;
  if (s == null) return null;
  if (s.abortReason == ImageBatchAbortReason.accountChanged) return s;
  if (c._batchSummaryAccountId != c._accountIdentity?.call()) return null;
  if (s.abortReason == ImageBatchAbortReason.screenClosed ||
      (s.abortReason == ImageBatchAbortReason.targetChanged &&
          c._host.deliveryInstanceId == null)) {
    return s;
  }
  return null;
}

ImageBatchFocusLostPrompt? _focusLostPromptOnScreenRouted(
  ImageSendController c,
) {
  final ImageBatchFocusLostPrompt? p = c._focusLostPrompt;
  if (p == null) return null;
  return p.instanceId == c._host.deliveryInstanceId ? p : null;
}

void _checkActiveBatchEnvironmentRouted(ImageSendController c) {
  final _BatchRun? run = c._activeBatch;
  if (run == null || run.abortedReason != null || c._disposed) return;
  final ImageBatchAbortReason? change = _detectBatchEnvChange(
    run.startEnv,
    c,
    startDest: run.startDest,
  );
  if (change == null) return;
  // Let an already-emitted item settle its verdict when paused or pre-wire,
  // or immediately abort on account change / focus-lost pause / pre-emit.
  if (change == ImageBatchAbortReason.accountChanged ||
      run.pausedFocusLost != null ||
      !run.activeItemWireSent) {
    _abortActiveBatch(c, change);
  }
}

void _reconcileAbortedInFlightVerdict(
  ImageSendController c,
  InjectResult result,
) {
  final ImageBatchSummary? s = c._batchSummary;
  if (s == null ||
      (c._batchSummaryInFlightEntryId == null &&
          c._batchSummaryInFlightReqId == null)) {
    return;
  }
  final String? settledReqId =
      (result.requestId != null && result.requestId!.isNotEmpty)
          ? result.requestId
          : null;
  final String? settledCorrId = result.correlationId;
  final bool matched;
  if (settledReqId != null && c._batchSummaryInFlightReqId != null) {
    matched = settledReqId == c._batchSummaryInFlightReqId;
  } else if (settledCorrId != null && c._batchSummaryInFlightEntryId != null) {
    matched = settledCorrId == c._batchSummaryInFlightEntryId;
  } else {
    matched = false;
  }
  if (!matched) return;
  final String? entryId = c._batchSummaryInFlightEntryId;
  final String? reqId = c._batchSummaryInFlightReqId;
  final bool retryable =
      !result.ok &&
      entryId != null &&
      reqId != null &&
      _isRetryableErrorCode(result.error);
  _applyAbortedInFlightSettlement(
    c,
    ok: result.ok,
    entryId: entryId,
    reqId: reqId,
    retryable: retryable,
  );
}

bool _reconcileAbortedInFlightHttpOutcome(
  ImageSendController c, {
  required String entryId,
  required String? reqId,
  required bool ok,
  required bool retryable,
}) {
  final ImageBatchSummary? s = c._batchSummary;
  if (s == null || c._batchSummaryInFlightEntryId != entryId) return false;
  if (reqId != null &&
      c._batchSummaryInFlightReqId != null &&
      reqId != c._batchSummaryInFlightReqId) {
    return false;
  }
  _applyAbortedInFlightSettlement(
    c,
    ok: ok,
    entryId: entryId,
    reqId: reqId ?? c._batchSummaryInFlightReqId,
    retryable: retryable,
  );
  return true;
}

void _reconcileAbortedInFlightTimeout(
  ImageSendController c,
  String? expectedReqId,
  String? expectedEntryId,
) {
  if (c._disposed || c._batchSummary == null) return;
  if (c._batchSummaryInFlightEntryId != expectedEntryId ||
      c._batchSummaryInFlightReqId != expectedReqId) {
    return;
  }
  final TimelineEntry? row =
      expectedEntryId == null ? null : c._host.store.findById(expectedEntryId);
  if (row != null && row.status == EntryStatus.injected) {
    _applyAbortedInFlightSettlement(
      c,
      ok: true,
      entryId: expectedEntryId,
      reqId: expectedReqId,
      retryable: false,
    );
    return;
  }
  final bool retryable = expectedEntryId != null;
  _applyAbortedInFlightSettlement(
    c,
    ok: false,
    entryId: expectedEntryId,
    reqId: expectedReqId,
    retryable: retryable,
  );
}

void _applyAbortedInFlightSettlement(
  ImageSendController c, {
  required bool ok,
  required String? entryId,
  required String? reqId,
  required bool retryable,
}) {
  final ImageBatchSummary? s = c._batchSummary;
  c._batchSummaryInFlightTimer?.cancel();
  c._batchSummaryInFlightTimer = null;
  c._batchSummaryInFlightEntryId = null;
  c._batchSummaryInFlightReqId = null;
  if (s == null) return;
  if (!ok && retryable && entryId != null && reqId != null) {
    c._batchSummaryPendingEntryToReq[entryId] = reqId;
  }
  final int nextInFlight = s.inFlight > 0 ? s.inFlight - 1 : 0;
  final ImageBatchSummary updated = ImageBatchSummary(
    total: s.total,
    succeeded: ok ? s.succeeded + 1 : s.succeeded,
    failed: ok ? s.failed : s.failed + 1,
    inFlight: nextInFlight,
    unstarted: s.unstarted,
    abortReason: s.abortReason,
    instanceId: s.instanceId,
    localOnly: s.localOnly,
  );
  c._batchSummary = updated.hasIssue ? updated : null;
  if (c._batchSummary == null) c._batchSummaryPendingEntryToReq.clear();
  if (!c._disposed) c._host.deliveryNotify();
}

String? _matchTrackedRetryableEntry(
  Map<String, String> tracked, {
  required String? reqId,
  required String? corrId,
}) {
  if (corrId != null && tracked.containsKey(corrId)) {
    if (reqId == null || tracked[corrId] == reqId) return corrId;
  }
  if (reqId != null) {
    for (final MapEntry<String, String> e in tracked.entries) {
      if (e.value == reqId) return e.key;
    }
  }
  return null;
}

void _reconcileRetryableOk(
  ImageSendController c, {
  required String? reqId,
  required String? corrId,
}) {
  final _BatchRun? run = c._activeBatch;
  if (run != null && run.retryableFailedEntryToReq.isNotEmpty) {
    final String? matched = _matchTrackedRetryableEntry(
      run.retryableFailedEntryToReq,
      reqId: reqId,
      corrId: corrId,
    );
    if (matched != null) {
      run.retryableFailedEntryToReq.remove(matched);
      if (run.failed > 0) {
        run.failed--;
        run.succeeded++;
      }
    }
  }
  final ImageBatchSummary? s = c._batchSummary;
  if (s != null && c._batchSummaryPendingEntryToReq.isNotEmpty) {
    final String? matched = _matchTrackedRetryableEntry(
      c._batchSummaryPendingEntryToReq,
      reqId: reqId,
      corrId: corrId,
    );
    if (matched != null) {
      c._batchSummaryPendingEntryToReq.remove(matched);
      final int nextFailed = s.failed > 0 ? s.failed - 1 : 0;
      final ImageBatchSummary updated = ImageBatchSummary(
        total: s.total,
        succeeded: s.failed > 0 ? s.succeeded + 1 : s.succeeded,
        failed: nextFailed,
        inFlight: s.inFlight,
        unstarted: s.unstarted,
        abortReason: s.abortReason,
        instanceId: s.instanceId,
        localOnly: s.localOnly,
      );
      c._batchSummary = updated.hasIssue ? updated : null;
      if (c._batchSummary == null) c._batchSummaryPendingEntryToReq.clear();
      if (!c._disposed) c._host.deliveryNotify();
    }
  }
}

/// Extracted from [ImageSendController.onInjectSettled] to keep the main
/// controller file well within the 800-line source limit.
void _onInjectSettledRouted(
  ImageSendController c,
  InjectResult result,
  ManualDelivery delivery,
  int ackToVisibleMs,
) {
  final String? settledReqId =
      (result.requestId != null && result.requestId!.isNotEmpty)
          ? result.requestId
          : null;
  final String? settledCorrId = result.correlationId;
  final bool matchesActiveProgress = c._progressRequestId == null ||
      (settledReqId != null
          ? settledReqId == c._progressRequestId
          : (settledCorrId == c._progressRequestId ||
              (settledCorrId != null && settledCorrId == c._progressEntryId)));
  if (imageSendStageIsWaiting(c.progress.value?.stage) &&
      matchesActiveProgress) {
    c._setProgress(null);
  }
  final String? waiterKey = settledReqId != null
      ? (c._socketVerdictWaiters.containsKey(settledReqId)
          ? settledReqId
          : null)
      : (settledCorrId != null &&
              c._socketVerdictWaiters.containsKey(settledCorrId))
          ? settledCorrId
          : (settledCorrId != null
              ? c._entryToRequestId[settledCorrId]
              : null);
  if (c._inBatchMode) {
    if (settledReqId != null) {
      c._batchSettledVerdicts[settledReqId] = result;
    }
    if (settledCorrId != null &&
        (settledReqId == null ||
            c._entryToRequestId[settledCorrId] == settledReqId ||
            (c._activeBatch?.inFlightEntryId == settledCorrId &&
                c._activeBatch?.inFlightRequestId == settledReqId))) {
      c._batchSettledVerdicts[settledCorrId] = result;
    }
  }
  if (waiterKey != null) {
    final Completer<InjectResult?>? waiter =
        c._socketVerdictWaiters.remove(waiterKey);
    c._entryToRequestId.removeWhere((_, String req) => req == waiterKey);
    if (waiter != null && !waiter.isCompleted) {
      waiter.complete(result);
    }
  }
  // F3: inject:result arrived → row status is on the store (UI rebuilds on
  // the host notify that follows). Scalars only; no payload interpolation.
  diag('latency.ack_to_visible_ms', <String, Object?>{'ms': ackToVisibleMs});
  final String? settledId = result.correlationId;
  _reconcileAbortedInFlightVerdict(c, result);
  if (result.ok) {
    _reconcileRetryableOk(c, reqId: settledReqId, corrId: settledCorrId);
  }
  if (result.ok &&
      settledId != null &&
      c._failureCoveredIds.contains(settledId)) {
    diag('image.banner_retired_by_delivery', <String, Object?>{
      'correlation': settledId,
      'reason': c._failure?.reason.name,
    });
    c.dismissFailure();
  }
  // RV-30: watchdog raised noResult + settled ✗; a late PC ✓ must not leave
  // that banner standing next to a green row.
  if (result.ok && delivery.failure == ComposeSendFailure.noResult) {
    final String? id = result.correlationId;
    if (id != null && delivery.lastFailedCoveredIds.contains(id)) {
      diag('recv.inject_result.late_ok_retires_watchdog', <String, Object?>{
        'correlation': id,
      });
      delivery.dismissFailure();
    }
  }
}

void _resolveBatchFocusLost(
  ImageSendController c, {
  required bool continueBatch,
}) {
  final _BatchRun? run = c._activeBatch;
  final Completer<bool>? completer = run?.pausedFocusLost;
  c._focusLostPrompt = null;
  if (run != null) run.pausedFocusLost = null;
  if (completer != null && !completer.isCompleted) {
    completer.complete(continueBatch);
  }
  if (!c._disposed) c._host.deliveryNotify();
}

void _abortActiveBatch(
  ImageSendController c,
  ImageBatchAbortReason reason, {
  bool deferNotify = false,
}) {
  if (reason == ImageBatchAbortReason.screenClosed) {
    c._screenClosedSerial++;
  } else if (reason == ImageBatchAbortReason.accountChanged) {
    c._accountChangeSerial++;
  }
  final _BatchRun? run = c._activeBatch;
  if (run == null || run.abortedReason != null) return;
  run.abortedReason = reason;
  c._focusLostPrompt = null;
  final Completer<bool>? resume = run.pausedFocusLost;
  run.pausedFocusLost = null;
  if (resume != null && !resume.isCompleted) resume.complete(false);
  run.activeWaiterTimer?.cancel();
  run.activeWaiterTimer = null;
  final String? inFlightReq = run.inFlightRequestId;
  final String? inFlightEntry = run.inFlightEntryId;
  bool activeAlreadyResolved = false;
  if (run.activeItemWireSent && inFlightEntry != null && inFlightReq != null) {
    final TimelineEntry? row = c._host.store.findById(inFlightEntry);
    final bool hasVerdict =
        c._batchSettledVerdicts.containsKey(inFlightReq) ||
        c._batchSettledVerdicts.containsKey(inFlightEntry) ||
        (row != null &&
            (row.status == EntryStatus.injected ||
                row.status == EntryStatus.failed ||
                row.cachedByVerdict));
    if (hasVerdict) {
      final _BatchEmitResult settled = _batchOutcomeFromSettledStoreOrCache(
        c,
        entryId: inFlightEntry,
        requestId: inFlightReq,
      );
      run.processed++;
      if (settled.succeeded) {
        run.succeeded++;
      } else {
        run.failed++;
        if (settled.retryableEntryId != null &&
            settled.retryableRequestId != null) {
          run.retryableFailedEntryToReq[settled.retryableEntryId!] =
              settled.retryableRequestId!;
        }
      }
      activeAlreadyResolved = true;
    }
  }
  if (inFlightReq != null) {
    final Completer<InjectResult?>? waiter =
        c._socketVerdictWaiters.remove(inFlightReq);
    c._entryToRequestId.removeWhere((_, String req) => req == inFlightReq);
    if (waiter != null && !waiter.isCompleted) waiter.complete(null);
  }
  run.inFlightRequestId = null;
  run.inFlightEntryId = null;
  run.activeItemWireSent = activeAlreadyResolved ? false : run.activeItemWireSent;
  final int inFlightCount =
      (run.activeItemWireSent && !activeAlreadyResolved) ? 1 : 0;
  final int unstarted = run.total - run.processed - inFlightCount;
  c._batchSummaryPendingEntryToReq
    ..clear()
    ..addAll(run.retryableFailedEntryToReq);
  c._batchSummaryInFlightTimer?.cancel();
  c._batchSummaryInFlightTimer = null;
  c._batchSummaryInFlightEntryId = inFlightCount > 0 ? inFlightEntry : null;
  c._batchSummaryInFlightReqId = inFlightCount > 0 ? inFlightReq : null;
  if (inFlightCount > 0) {
    final String? trackedReq = c._batchSummaryInFlightReqId;
    final String? trackedEntry = c._batchSummaryInFlightEntryId;
    c._batchSummaryInFlightTimer = Timer(
      c._delivery.resultTimeout,
      () => _reconcileAbortedInFlightTimeout(c, trackedReq, trackedEntry),
    );
  }
  if (!c._disposed &&
      (run.failed > 0 || unstarted > 0 || inFlightCount > 0)) {
    c._batchSummaryAccountId = run.accountId;
    c._batchSummary = ImageBatchSummary(
      total: run.total,
      succeeded: run.succeeded,
      failed: run.failed,
      unstarted: unstarted < 0 ? 0 : unstarted,
      inFlight: inFlightCount,
      abortReason: reason,
      instanceId: run.instanceId,
      localOnly: run.localOnly,
    );
  } else {
    c._batchSummaryPendingEntryToReq.clear();
  }
  c._activeBatch = null;
  c._inBatchMode = false;
  c._progressBatchIndex = null;
  c._progressBatchTotal = null;
  // Intentionally keep `c._sending == true` until `_pickAndSendBatch`'s
  // `finally` unwinds any still-running `c._send` coroutine.
  c._setProgress(null);
  if (!c._disposed) {
    if (deferNotify) {
      scheduleMicrotask(() {
        if (!c._disposed) c._host.deliveryNotify();
      });
    } else {
      c._host.deliveryNotify();
    }
  }
}
