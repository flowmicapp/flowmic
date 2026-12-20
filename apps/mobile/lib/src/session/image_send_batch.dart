// Part of image_send_controller.dart — sequential multi-image batch delivery.
//
// Delivers up to [kImageMultiPickMax] (5) pictures one at a time over the
// existing [DeliveryOutbox] + [ImageSendController] pipeline (no second queue,
// no persisted batch state, no protocol or PC changes):
//   - Only 1 picked image's bytes live in memory at once:
//       read -> validate/downscale -> send/save -> release -> await verdict -> next.
//   - Next image starts only after the previous image receives its verdict
//     (HTTP response or matching Cloud socket `inject:result`) or times out.
//   - Single failure (size cap, refused verdict, timeout, etc.) does not stop
//     subsequent pictures; "no place to paste" ([kImageNoPasteTargetCodes])
//     pauses and asks Continue vs. Leave it with unstarted items never queued.
//   - Any computer, channel, or account change aborts remaining unstarted items.
//   - Closing the screen / controller or killing the process never leaves
//     unstarted items queued or queued for background auto-delivery.

part of 'image_send_controller.dart';

class _BatchEmitResult {
  const _BatchEmitResult._({
    this.succeeded = false,
    this.focusLostCode,
    this.socketReqId,
    this.socketWaiter,
    this.abortedReason,
    this.retryableEntryId,
    this.retryableRequestId,
  });

  factory _BatchEmitResult.succeeded() =>
      const _BatchEmitResult._(succeeded: true);

  factory _BatchEmitResult.failed({
    String? retryableEntryId,
    String? retryableRequestId,
  }) => _BatchEmitResult._(
    retryableEntryId: retryableEntryId,
    retryableRequestId: retryableRequestId,
  );

  factory _BatchEmitResult.focusLost(String code) =>
      _BatchEmitResult._(focusLostCode: code);

  factory _BatchEmitResult.awaitingSocket({
    required String reqId,
    required Completer<InjectResult?> waiter,
  }) => _BatchEmitResult._(socketReqId: reqId, socketWaiter: waiter);

  factory _BatchEmitResult.aborted(ImageBatchAbortReason reason) =>
      _BatchEmitResult._(abortedReason: reason);

  final bool succeeded;
  final String? focusLostCode;
  final String? socketReqId;
  final Completer<InjectResult?>? socketWaiter;
  final ImageBatchAbortReason? abortedReason;
  final String? retryableEntryId;
  final String? retryableRequestId;
}

Future<List<PickedImageRef>> _pickBatchRefs(
  ImageSendController c,
  ImagePickSpec spec,
) async {
  AlbumAway.instance.open();
  try {
    final ImagePickerPort port = c._picker;
    if (port is ImageMultiPickerPort) {
      return await (port as ImageMultiPickerPort).pickImages(
        spec,
        limit: kImageMultiPickMax,
      );
    }
    final Uint8List? single = await port.pickImage(spec);
    if (single == null) return const <PickedImageRef>[];
    return <PickedImageRef>[MemoryPickedImageRef(() async => single)];
  } finally {
    AlbumAway.instance.close(reason: 'picker_returned');
  }
}

Future<ImageSendFailure?> _pickAndSendBatch(
  ImageSendController c, {
  required bool original,
}) async {
  if (c._sending) return null;
  final bool localOnly = c._host.noPcTarget;
  final bool cloud = !imageOriginalAllowed(c._liveChannel());
  // PC path still needs the link. Local light-note does not — the row never
  // leaves the phone (and must not pretend an inject is in flight).
  if (!localOnly && !c._host.canCompose) {
    return c._raise(ImageSendFailure.notConnected);
  }

  final int myEpoch = ++c._sendEpoch;
  c._sending = true;
  // 🔴 RV-97 ③ — ONE CONCLUSION ON SCREEN AT A TIME.
  c._failure = null;
  c._failureCoveredIds = const <String>{};
  c._failureInstanceId = null;
  _clearBatchSummaryState(c);
  c._batchSettledVerdicts.clear();
  c._focusLostPrompt = null;
  final _BatchEnvSnapshot startEnv = _captureBatchEnv(c);
  final OutboxDestination? startDest =
      localOnly ? null : c._host.outbox.captureRedeemableDestination();
  final int startScreenSerial = c._screenClosedSerial;
  final int startAccountSerial = c._accountChangeSerial;
  c._host.deliveryNotify();
  try {
    final ImagePickSpec spec = imagePickSpecFor(
      cloud: cloud,
      original: original,
    );
    final List<PickedImageRef> refs = await _pickBatchRefs(c, spec);
    if (refs.isEmpty) return null;

    if (c._disposed || c._screenClosedSerial != startScreenSerial) {
      if (!c._disposed) {
        if (refs.length == 1) {
          _recordSinglePickAbort(
            c,
            reason: ImageBatchAbortReason.screenClosed,
            instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
            accountId: startEnv.accountId,
            localOnly: localOnly,
          );
        } else {
          c._batchSummaryAccountId = startEnv.accountId;
          c._batchSummary = ImageBatchSummary(
            total: refs.length,
            succeeded: 0,
            failed: 0,
            unstarted: refs.length,
            abortReason: ImageBatchAbortReason.screenClosed,
            instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
            localOnly: localOnly,
          );
        }
      }
      return null;
    }

    if (c._accountChangeSerial != startAccountSerial ||
        c._accountIdentity?.call() != startEnv.accountId) {
      if (refs.length == 1) {
        _recordSinglePickAbort(
          c,
          reason: ImageBatchAbortReason.accountChanged,
          instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
          accountId: startEnv.accountId,
          localOnly: localOnly,
        );
      } else {
        c._batchSummaryAccountId = startEnv.accountId;
        c._batchSummary = ImageBatchSummary(
          total: refs.length,
          succeeded: 0,
          failed: 0,
          unstarted: refs.length,
          abortReason: ImageBatchAbortReason.accountChanged,
          instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
          localOnly: localOnly,
        );
      }
      return null;
    }

    // Single image chosen -> identical pipeline & UX to single-picture mode,
    // while still refusing target switch across the open picker.
    if (refs.length == 1) {
      if (_singlePickTargetChanged(startEnv, startDest, c)) {
        _recordSingleTargetChangedAbort(
          c,
          startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
          accountId: startEnv.accountId,
          localOnly: localOnly,
        );
        return null;
      }
      return await _runSinglePickedImage(
        c,
        refs.single,
        localOnly: localOnly,
        spec: spec,
        startEnv: startEnv,
        startDest: startDest,
        startInstanceId:
            startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
        startAccount: startEnv.accountId,
        startEpoch: myEpoch,
        startScreenSerial: startScreenSerial,
        startAccountSerial: startAccountSerial,
      );
    }

    // Batch of 2..5 pictures: verify target/channel/account did not switch
    // while the picker UI was open.
    final ImageBatchAbortReason? preLoopChange = _detectBatchEnvChange(
      startEnv,
      c,
      startDest: startDest,
    );
    if (preLoopChange != null) {
      c._batchSummaryAccountId = startEnv.accountId;
      c._batchSummary = ImageBatchSummary(
        total: refs.length,
        succeeded: 0,
        failed: 0,
        unstarted: refs.length,
        abortReason: preLoopChange,
        instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
        localOnly: localOnly,
      );
      return null;
    }

    return await _executeBatchLoop(
      c,
      refs,
      epoch: myEpoch,
      startEnv: startEnv,
      startDest: startDest,
      localOnly: localOnly,
      spec: spec,
    );
  } on ImagePickDenied {
    return c._raise(ImageSendFailure.permissionDenied);
  } on ImagePickTooMany catch (e) {
    return c._raise(
      ImageSendFailure.tooManyPicked,
      detail: '${e.pickedCount}',
    );
  } on Object catch (e) {
    diag('image.picker_failed', <String, Object?>{'detail': e.toString()});
    return c._raise(ImageSendFailure.pickerFailed, detail: e.toString());
  } finally {
    if (c._sendEpoch == myEpoch) {
      c._inBatchMode = false;
      c._progressBatchIndex = null;
      c._progressBatchTotal = null;
      c._activeBatch = null;
      c._focusLostPrompt = null;
      c._batchSettledVerdicts.clear();
      c._lastBatchItemOutcome = null;
      c._lastItemSocketWaiter = null;
      c._sending = false;
      if (!c._disposed) {
        if (c._failure != null ||
            c.progress.value?.stage != ImageSendStage.waitingSocketAck) {
          c._setProgress(null);
        }
        c._host.deliveryNotify();
      }
    }
  }
}

Future<ImageSendFailure?> _runSinglePickedImage(
  ImageSendController c,
  PickedImageRef ref, {
  required bool localOnly,
  required ImagePickSpec spec,
  required _BatchEnvSnapshot startEnv,
  required OutboxDestination? startDest,
  required String? startInstanceId,
  required String? startAccount,
  required int startEpoch,
  required int startScreenSerial,
  required int startAccountSerial,
}) async {
  ImageBatchAbortReason? singleAbortReason() {
    if (c._screenClosedSerial != startScreenSerial) {
      return ImageBatchAbortReason.screenClosed;
    }
    if (c._accountChangeSerial != startAccountSerial ||
        c._accountIdentity?.call() != startAccount) {
      return ImageBatchAbortReason.accountChanged;
    }
    if (_singlePickTargetChanged(startEnv, startDest, c)) {
      return ImageBatchAbortReason.targetChanged;
    }
    return null;
  }

  bool checkAndRecordSingleAbort() {
    if (c._disposed || c._sendEpoch != startEpoch) return true;
    final ImageBatchAbortReason? reason = singleAbortReason();
    if (reason == null) return false;
    _recordSinglePickAbort(
      c,
      reason: reason,
      instanceId: startInstanceId,
      accountId: startAccount,
      localOnly: localOnly,
    );
    return true;
  }

  bool keepValid() =>
      !c._disposed &&
      c._sendEpoch == startEpoch &&
      c._screenClosedSerial == startScreenSerial &&
      c._accountChangeSerial == startAccountSerial;

  final Uint8List bytes = await ref.readBytes();
  if (checkAndRecordSingleAbort()) return null;
  final bool cloudNow = !imageOriginalAllowed(c._liveChannel());
  if (!localOnly && cloudNow && bytes.length > kCloudImageBytesMax) {
    return c._raise(
      ImageSendFailure.cloudImageTooLarge,
      detail: formatBytes(bytes.length),
    );
  }
  c._setProgress(const ImageSendProgress(ImageSendStage.preparing));
  final String? thumb = await c._thumbnail(bytes);
  if (checkAndRecordSingleAbort()) return null;
  if (localOnly) {
    bool noteAborted = false;
    final ImageSendFailure? noteFail = await c._saveLocal(
      bytes,
      thumb,
      stillValid: () =>
          keepValid() &&
          c._accountIdentity?.call() == startAccount &&
          !_singlePickTargetChanged(startEnv, startDest, c),
      onAborted: () => noteAborted = true,
    );
    if (noteAborted) checkAndRecordSingleAbort();
    return noteFail;
  }
  c._lastItemEntryId = null;
  final ImageSendFailure? sendFail = await c._send(
    bytes,
    thumb,
    original: spec.isOriginal,
    expectedDest: startDest,
    expectedInstanceId: startInstanceId,
    expectedAccount: startAccount,
    stillValid: keepValid,
  );
  if (sendFail == null &&
      c._batchSummary == null &&
      (c._lastItemEntryId == null ||
          c._host.store.findById(c._lastItemEntryId!) == null)) {
    checkAndRecordSingleAbort();
  }
  return sendFail;
}

Future<ImageSendFailure?> _executeBatchLoop(
  ImageSendController c,
  List<PickedImageRef> refs, {
  required int epoch,
  required _BatchEnvSnapshot startEnv,
  required OutboxDestination? startDest,
  required bool localOnly,
  required ImagePickSpec spec,
}) async {
  final _BatchRun run = _BatchRun(
    total: refs.length,
    epoch: epoch,
    instanceId: startEnv.pairingIdentity ?? c._host.deliveryInstanceId,
    accountId: startEnv.accountId,
    localOnly: localOnly,
    startEnv: startEnv,
    startDest: startDest,
  );
  c._activeBatch = run;
  c._inBatchMode = true;

  for (int i = 0; i < refs.length; i++) {
    if (c._disposed || run.abortedReason != null || c._activeBatch != run) {
      return null;
    }
    final ImageBatchAbortReason? envBeforeRead = _detectBatchEnvChange(
      startEnv,
      c,
      startDest: startDest,
    );
    if (envBeforeRead != null) {
      run.abortedReason = envBeforeRead;
      break;
    }

    final _BatchEmitResult emit = await _emitOneBatchPicture(
      c,
      run,
      refs[i],
      index: i + 1,
      total: refs.length,
      startEnv: startEnv,
      startDest: startDest,
      localOnly: localOnly,
      spec: spec,
    );

    if (run.abortedReason != null || c._disposed || c._activeBatch != run) {
      return null;
    }
    if (emit.abortedReason != null) {
      run.abortedReason = emit.abortedReason;
      break;
    }

    String? focusLostCode = emit.focusLostCode;
    if (emit.socketWaiter != null) {
      final String? waitedEntryId = c._lastItemEntryId;
      final InjectResult? verdict = await _awaitSocketVerdict(
        c,
        run,
        reqId: emit.socketReqId!,
        waiter: emit.socketWaiter!,
      );
      run.inFlightRequestId = null;
      run.inFlightEntryId = null;
      run.activeItemWireSent = false;
      if (run.abortedReason != null || c._disposed || c._activeBatch != run) {
        return null;
      }
      run.processed++;
      if (verdict == null) {
        run.failed++;
        if (waitedEntryId != null) {
          run.retryableFailedEntryToReq[waitedEntryId] = emit.socketReqId!;
        }
      } else if (verdict.ok) {
        run.succeeded++;
      } else {
        run.failed++;
        if (kImageNoPasteTargetCodes.contains(verdict.error)) {
          focusLostCode = verdict.error;
        } else if (waitedEntryId != null &&
            _isRetryableErrorCode(verdict.error)) {
          run.retryableFailedEntryToReq[waitedEntryId] = emit.socketReqId!;
        }
      }
    } else {
      run.inFlightRequestId = null;
      run.inFlightEntryId = null;
      run.activeItemWireSent = false;
      run.processed++;
      if (emit.succeeded) {
        run.succeeded++;
      } else {
        run.failed++;
        if (emit.retryableEntryId != null && emit.retryableRequestId != null) {
          run.retryableFailedEntryToReq[emit.retryableEntryId!] =
              emit.retryableRequestId!;
        }
      }
    }

    if (focusLostCode != null) {
      final int remaining = refs.length - run.processed;
      if (remaining > 0) {
        final ImageBatchAbortReason? envNow =
            run.abortedReason ??
            _detectBatchEnvChange(startEnv, c, startDest: startDest);
        if (envNow != null) {
          run.abortedReason = envNow;
          break;
        }
        c._setProgress(null);
        final Completer<bool> pauseCompleter = Completer<bool>();
        run.pausedFocusLost = pauseCompleter;
        c._focusLostPrompt = ImageBatchFocusLostPrompt(
          remainingCount: remaining,
          total: refs.length,
          errorCode: focusLostCode,
          instanceId: run.instanceId,
        );
        c._host.deliveryNotify();
        final bool shouldContinue = await pauseCompleter.future;
        c._focusLostPrompt = null;
        run.pausedFocusLost = null;
        if (run.abortedReason != null || c._disposed || c._activeBatch != run) {
          return null;
        }
        if (!shouldContinue) {
          run.abortedReason = ImageBatchAbortReason.focusLostLeft;
          break;
        }
      }
    }
  }

  if (c._disposed || c._activeBatch != run || run.abortedReason != null && c._batchSummary != null) {
    return null;
  }
  final int unstarted = run.total - run.processed;
  final ImageBatchAbortReason reason =
      run.abortedReason ?? ImageBatchAbortReason.none;
  if (run.failed > 0 || unstarted > 0) {
    c._batchSummaryPendingEntryToReq
      ..clear()
      ..addAll(run.retryableFailedEntryToReq);
    c._batchSummaryAccountId = run.accountId;
    c._batchSummary = ImageBatchSummary(
      total: run.total,
      succeeded: run.succeeded,
      failed: run.failed,
      unstarted: unstarted < 0 ? 0 : unstarted,
      abortReason: reason,
      instanceId: run.instanceId,
      localOnly: run.localOnly,
    );
  } else {
    _clearBatchSummaryState(c);
  }
  return null;
}

/// Reads and dispatches a single picked image inside its own async scope so
/// `bytes`, encoded copies, and thumbnails drop out of memory before waiting
/// for any remote verdict or reading the next image.
Future<_BatchEmitResult> _emitOneBatchPicture(
  ImageSendController c,
  _BatchRun run,
  PickedImageRef ref, {
  required int index,
  required int total,
  required _BatchEnvSnapshot startEnv,
  required OutboxDestination? startDest,
  required bool localOnly,
  required ImagePickSpec spec,
}) async {
  c._progressBatchIndex = index;
  c._progressBatchTotal = total;
  c._setProgress(
    ImageSendProgress(ImageSendStage.preparing, index: index, total: total),
  );

  Uint8List? bytes;
  try {
    bytes = await ref.readBytes();
  } on Object catch (e) {
    diag('image.batch_read_failed', <String, Object?>{
      'index': index,
      'detail': e.toString(),
    });
    return _BatchEmitResult.failed();
  }

  bool itemValid() =>
      !c._disposed &&
      run.abortedReason == null &&
      c._activeBatch == run &&
      _detectBatchEnvChange(startEnv, c, startDest: startDest) == null;

  if (!itemValid()) {
    bytes = null;
    return _BatchEmitResult.aborted(
      run.abortedReason ??
          _detectBatchEnvChange(startEnv, c, startDest: startDest) ??
          ImageBatchAbortReason.screenClosed,
    );
  }

  final bool cloudNow = !imageOriginalAllowed(c._liveChannel());
  if (!localOnly && cloudNow && bytes.length > kCloudImageBytesMax) {
    diag('image.batch_cloud_size_refused', <String, Object?>{
      'index': index,
      'bytes': bytes.length,
    });
    bytes = null;
    return _BatchEmitResult.failed();
  }

  final String? thumb = await c._thumbnail(bytes);
  if (!itemValid()) {
    bytes = null;
    return _BatchEmitResult.aborted(
      run.abortedReason ??
          _detectBatchEnvChange(startEnv, c, startDest: startDest) ??
          ImageBatchAbortReason.screenClosed,
    );
  }

  if (localOnly) {
    final ImageSendFailure? saveFail = await c._saveLocal(
      bytes,
      thumb,
      stillValid: itemValid,
    );
    bytes = null;
    if (!itemValid()) {
      return _BatchEmitResult.aborted(
        run.abortedReason ??
            _detectBatchEnvChange(startEnv, c, startDest: startDest) ??
            ImageBatchAbortReason.screenClosed,
      );
    }
    return saveFail == null
        ? _BatchEmitResult.succeeded()
        : _BatchEmitResult.failed();
  }

  c._lastItemRequestId = null;
  c._lastItemEntryId = null;
  c._lastBatchItemOutcome = null;
  c._lastItemSocketWaiter = null;
  final ImageSendFailure? sendFail = await c._send(
    bytes,
    thumb,
    original: spec.isOriginal,
    expectedDest: startDest,
    expectedInstanceId: run.instanceId,
    expectedAccount: run.accountId,
    stillValid: itemValid,
  );
  bytes = null;

  if (run.abortedReason != null || c._disposed || c._activeBatch != run) {
    return _BatchEmitResult.aborted(
      run.abortedReason ?? ImageBatchAbortReason.screenClosed,
    );
  }
  final ImageBatchAbortReason? envAfterSend = _detectBatchEnvChange(
    startEnv,
    c,
    startDest: startDest,
  );
  if (envAfterSend != null && !run.activeItemWireSent) {
    return _BatchEmitResult.aborted(envAfterSend);
  }

  final String? reqId = c._lastItemRequestId;
  final String? entryId = c._lastItemEntryId;
  if (sendFail != null) {
    if (reqId != null) {
      c._socketVerdictWaiters.remove(reqId);
      c._entryToRequestId.removeWhere((_, String id) => id == reqId);
    }
    if (c._lastBatchItemOutcome != null) {
      return c._lastBatchItemOutcome!;
    }
    final bool retryable =
        entryId != null && c._host.outbox.isEntryOwed(entryId);
    return _BatchEmitResult.failed(
      retryableEntryId: retryable ? entryId : null,
      retryableRequestId: reqId,
    );
  }

  final Completer<InjectResult?>? socketWaiter =
      c._lastItemSocketWaiter ??
      (reqId == null ? null : c._socketVerdictWaiters[reqId]);
  if (reqId != null && socketWaiter != null) {
    run.inFlightRequestId = reqId;
    run.activeItemWireSent = true;
    return _BatchEmitResult.awaitingSocket(
      reqId: reqId,
      waiter: socketWaiter,
    );
  }

  // Fail closed: only explicit success outcomes may advance `succeeded`.
  return c._lastBatchItemOutcome ?? _BatchEmitResult.failed();
}

Future<InjectResult?> _awaitSocketVerdict(
  ImageSendController c,
  _BatchRun run, {
  required String reqId,
  required Completer<InjectResult?> waiter,
}) async {
  if (!waiter.isCompleted) {
    run.activeWaiterTimer?.cancel();
    run.activeWaiterTimer = Timer(c._delivery.resultTimeout, () {
      c._socketVerdictWaiters.remove(reqId);
      c._entryToRequestId.removeWhere((_, String id) => id == reqId);
      if (!waiter.isCompleted) waiter.complete(null);
    });
  }
  try {
    return await waiter.future;
  } finally {
    run.activeWaiterTimer?.cancel();
    run.activeWaiterTimer = null;
  }
}
