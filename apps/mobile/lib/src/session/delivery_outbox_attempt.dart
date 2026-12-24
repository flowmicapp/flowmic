// 800-line cap — the ATTEMPT half of delivery_outbox.dart, moved VERBATIM into a
// `part` of the same library.
//
// 🔴 NOTHING WAS CHANGED IN THE MOVE — not one comment reflowed, not one
// identifier renamed, and unlike delivery_outbox_settle.dart / _degraded.dart
// not even the receiver: `_attempt` is still an INSTANCE member, reached through
// an extension on [DeliveryOutbox] (the shape ptt_wire_keepalive.dart /
// ptt_inbound.dart established for exactly this situation). A `part` shares the
// library, so `_persistItem` / `_host` / `_Attempt` are all still in scope, and
// [DeliveryOutbox.drain]'s `await _attempt(item, userRequested: …)` call site was
// not touched. **Any difference in the diff beyond 「moved」 is a bug.**
//
// WHY THIS IS THE RIGHT CUT and not just the biggest one. delivery_outbox.dart
// keeps 「什么时候排空、这一轮要动哪些」("when to drain, which items this round
// should touch") (drain) and 「这一条算完了没有」("is this one done or not")
// (settle, itself a part); this file answers the one question between them —
// 「这一条，这一次，能不能出去，出不去是因为什么」("this item, this attempt, can
// it go out, and if not why"). Its red line is the one drain states at the
// top of its own doc: never allow crosstalk (绝不许串号) — the address is
// VERIFIED against the item's own frozen machine, never chosen — and the
// payload check that precedes it.

part of 'delivery_outbox.dart';

extension _DeliveryOutboxAttempt on DeliveryOutbox {
  void _recordPendingUserRequested(
    Set<String> ids, {
    required bool userResend,
  }) {
    for (final String id in ids) {
      final ({int seq, bool userResend})? existing =
          _pendingUserRequestedIds[id];
      _pendingUserRequestedIds[id] = (
        seq: ++_userRequestSeq,
        userResend: (existing?.userResend ?? false) || userResend,
      );
    }
  }

  Map<String, int> _snapshotUserRequestSeqs([Iterable<String>? keys]) {
    final Iterable<String> target = keys ?? _pendingUserRequestedIds.keys;
    return <String, int>{
      for (final String id in target)
        if (_pendingUserRequestedIds[id] case final entry?) id: entry.seq,
    };
  }

  ({LiveConnection live, OutboxAddress address}) _resolveAttemptAddress(
    OutboxItem item,
    Uint8List? bytes,
  ) {
    final LiveConnection live = _host.liveConnection;
    // 🔴 Gate 2 — the destination is the item's own frozen MACHINE. This call can
    // only ever agree or refuse; it cannot choose a destination. See
    // outbox_destination.dart for why that is a verification, not a lookup.
    final OutboxAddress resolved = resolveOutboxTarget(
      destination: item.destination,
      connection: live,
    );
    // 🔴 Card B4-17 / 15 册 G-14 — owner's cloud image policy also governs the
    // DRAIN: a picture ticked "original" (原图) on the LAN must not go out over the relay
    // merely because that is the link that came back. The judgement, why the
    // bytes are not silently shrunk, and why an unknown channel counts as cloud
    // are all in outbox_cloud_image_policy.dart.
    //
    // Applied AFTER addressing, and that order is load-bearing: an item that
    // cannot reach its own machine must keep saying exactly that
    // (`differentMachine`, the red line's own signal) rather than be re-labelled
    // a policy hold. Both are 「还在队列里」("still in the queue"); only one is what a crosstalk
    // investigation would need to read.
    final OutboxAddress address = resolved is OutboxAddressRefused
        ? resolved
        : (cloudImagePolicyHold(
                byteLength: bytes?.length,
                channel: live.channel,
              ) ??
              resolved);
    return (live: live, address: address);
  }

  void _logAttemptHeld(
    OutboxItem item,
    OutboxAddressRefusal reason,
    LiveConnection live,
    Uint8List? bytes,
  ) {
    // ⚠️ SELF-EXPOSING LINE — the direct answer to 「这一条为什么还在队列里」
    // ("why is this one still in the queue").
    diag('outbox.item_held', <String, Object?>{
      'request_id': item.requestId,
      'reason': reason.name,
      'attempts': item.attempts,
      'queued_age_ms':
          DateTime.now().toUtc().difference(item.enqueuedAt).inMilliseconds,
      // Card B4-17 — `reason` says what was DECIDED, these two say what it was
      // decided FROM. Load-bearing for `cloudImageOverCap`: 「这条腿是云端」
      // ("this leg is cloud") and 「探针答不上来所以按云端处理」("the probe
      // could not answer so it is treated as cloud") are ONE disposition and
      // TWO facts, and
      // without `channel` they read identically in the log.
      'channel': live.channel?.name,
      'image_bytes': bytes?.length,
    });
  }

  ({bool userRequested, bool userResend, Map<String, int> seqs}) _peekUserRequest(
    OutboxItem item,
  ) {
    final Map<String, int> seqs = <String, int>{};
    bool resend = false;
    for (final String id in item.coveredEntryIds) {
      final ({int seq, bool userResend})? entry = _pendingUserRequestedIds[id];
      if (entry != null) {
        seqs[id] = entry.seq;
        if (entry.userResend) resend = true;
      }
    }
    return (
      userRequested: seqs.isNotEmpty,
      userResend: resend,
      seqs: seqs,
    );
  }

  void _consumeUserRequestSeqs(Map<String, int> seqs) {
    seqs.forEach((String id, int seq) {
      if (_pendingUserRequestedIds[id]?.seq == seq) {
        _pendingUserRequestedIds.remove(id);
      }
    });
  }

  /// Address ONE item and send it, hold it with a reason, or settle it
  /// terminally. See [_Attempt] for why those are three answers and not two.
  Future<_Attempt> _attempt(OutboxItem loaded) async {
    // Payload check runs outside the per-item section so disk image I/O does
    // not block concurrent settle answers; every decision/write/timer step then
    // enters `_withItemSection`.
    Uint8List? bytes;
    if (loaded.kind == OutboxPayloadKind.image) {
      bytes = await imageBytes(loaded);
      if (bytes == null || bytes.isEmpty) {
        final _Attempt bytesOutcome =
            await _withItemSection(loaded.requestId, () async {
          final OutboxItem? current =
              await _findItemByRequestId(loaded.requestId);
          if (current == null || current.state != OutboxDeliveryState.queued) {
            _consumeUserRequestSeqs(
              _snapshotUserRequestSeqs((current ?? loaded).coveredEntryIds),
            );
            return const _Attempt.skipped();
          }
          _consumeUserRequestSeqs(
            _snapshotUserRequestSeqs(current.coveredEntryIds),
          );
          await _persistItem(
            current.copyWith(
              state: OutboxDeliveryState.refused,
              refusedCode: kOutboxImageBytesGone,
            ),
            op: 'settle_bytes_gone',
          );
          diag('outbox.image_bytes_gone', <String, Object?>{
            'request_id': current.requestId,
            'had_path': current.imagePath != null,
            'attempts': current.attempts,
          });
          return const _Attempt.refused(kOutboxImageBytesGone);
        });
        if (!bytesOutcome.skipped && !_disposed) {
          _noteTerminal(kOutboxImageBytesGone);
          await _refreshDerived();
          if (!_disposed) _host.onOutboxChanged();
        }
        return bytesOutcome;
      }
    }

    void logWireThrow(OutboxItem item, Object error) {
      diag('outbox.item_wire_threw', <String, Object?>{
        'request_id': item.requestId,
        'attempts': item.attempts,
        'error': diagFault(error),
      });
    }

    late Future<bool> sendFuture;
    late OutboxItem beforeAttempt;
    late OutboxItem attempting;
    late String targetPcId;
    late InjectOrigin origin;
    late DateTime attemptAt;
    late bool usedUserRequested;

    final _Attempt? preSend =
        await _withItemSection(loaded.requestId, () async {
      final OutboxItem? current = await _findItemByRequestId(loaded.requestId);
      if (current == null || current.state != OutboxDeliveryState.queued) {
        _consumeUserRequestSeqs(
          _snapshotUserRequestSeqs((current ?? loaded).coveredEntryIds),
        );
        diag('outbox.attempt_skipped_stale', <String, Object?>{
          'request_id': loaded.requestId,
          'state': current?.state.name,
        });
        return const _Attempt.skipped();
      }
      final ({bool userRequested, bool userResend, Map<String, int> seqs}) req =
          _peekUserRequest(current);
      final DateTime? holdUntil = _holdOutUntil[current.requestId];
      if (!req.userRequested &&
          holdUntil != null &&
          holdUntil.isAfter(DateTime.now().toUtc())) {
        diag('outbox.attempt_skipped_holdout', <String, Object?>{
          'request_id': current.requestId,
          'hold_until': holdUntil.toIso8601String(),
        });
        return const _Attempt.skipped();
      }

      final ({LiveConnection live, OutboxAddress address}) resolvedCheck =
          _resolveAttemptAddress(current, bytes);
      final LiveConnection live = resolvedCheck.live;
      final OutboxAddress address = resolvedCheck.address;
      if (address is OutboxAddressRefused) {
        _consumeUserRequestSeqs(req.seqs);
        final OutboxItem heldItem = current.copyWith(
          lastRefusalNote: address.reason.name,
        );
        await _persistItem(heldItem, op: 'hold_note');
        if (address.reason == OutboxAddressRefusal.noConnection) {
          outboxArmLiveRetryIfEligible(this, heldItem);
        }
        _logAttemptHeld(current, address.reason, live, bytes);
        return _Attempt.held(address.reason);
      }
      targetPcId = (address as OutboxAddressResolved).targetPcId;
      diag('outbox.address_resolved', <String, Object?>{
        'request_id': current.requestId,
        'frozen_machine_uid': current.destinationMachineUid,
        'live_machine_uid': live.machineUid,
        'stamped_target_pc_id': targetPcId,
        'enqueued_pc_id': current.enqueuedPcId,
        'cross_channel': current.enqueuedPcId != null &&
            current.enqueuedPcId != targetPcId,
      });
      attemptAt = DateTime.now().toUtc();
      origin = outboxInjectOrigin((
        createdAt: current.createdAt,
        attemptAt: attemptAt,
        userRequested: req.userRequested,
        deferPromised: current.deferPromisedAt != null,
      ));
      beforeAttempt = current;
      attempting = current.copyWith(
        state: OutboxDeliveryState.inflight,
        attempts: current.attempts + 1,
        lastAttemptAt: attemptAt,
        clearRefusalNote: true,
        clearDeferPromise: req.userRequested,
      );
      await _persistItem(attempting, op: 'attempt');

      // Re-read pending user request after the disk await in case Resend was
      // tapped concurrently, and re-resolve in the same synchronous step as send.
      final ({bool userRequested, bool userResend, Map<String, int> seqs})
          postReq = _peekUserRequest(current);
      usedUserRequested = req.userRequested || postReq.userRequested;
      final bool sendUserResend = req.userResend || postReq.userResend;
      final Map<String, int> sendSeqs = <String, int>{
        ...req.seqs,
        ...postReq.seqs,
      };
      if (usedUserRequested) {
        origin = InjectOrigin.live;
        if (attempting.deferPromisedAt != null) {
          attempting = attempting.copyWith(clearDeferPromise: true);
        }
      }

      final ({LiveConnection live, OutboxAddress address}) postWrite =
          _resolveAttemptAddress(current, bytes);
      final OutboxAddress postAddress = postWrite.address;
      if (postAddress is OutboxAddressRefused) {
        _consumeUserRequestSeqs(sendSeqs);
        final OutboxItem heldItem = current.copyWith(
          state: OutboxDeliveryState.queued,
          lastRefusalNote: postAddress.reason.name,
        );
        await _persistItem(heldItem, op: 'requeue_target_changed');
        if (postAddress.reason == OutboxAddressRefusal.noConnection) {
          outboxArmLiveRetryIfEligible(this, heldItem);
        }
        _logAttemptHeld(current, postAddress.reason, postWrite.live, bytes);
        return _Attempt.held(postAddress.reason);
      }
      if ((postAddress as OutboxAddressResolved).targetPcId != targetPcId) {
        await _persistItem(
          current.copyWith(
            state: OutboxDeliveryState.queued,
            clearRefusalNote: true,
          ),
          op: 'requeue_target_changed',
        );
        if (usedUserRequested) {
          _recordPendingUserRequested(
            current.coveredEntryIds.toSet(),
            userResend: sendUserResend,
          );
        }
        if (_activeDrainOnlyRequestId != null) {
          _pendingFollowupRequestIds.add(current.requestId);
        } else {
          _pendingFollowupDrain = true;
        }
        return const _Attempt.skipped();
      }
      outboxCancelNoAnswerRetryTimer(this, current.requestId);
      _consumeUserRequestSeqs(sendSeqs);
      _sendingUserResendRequestId = sendUserResend ? current.requestId : null;
      try {
        sendFuture = _host.send(
          attempting,
          targetPcId,
          origin: origin,
          imageBytes: bytes,
        ).then<bool>(
          (bool ok) => ok,
          onError: (Object e) {
            logWireThrow(attempting, e);
            return false;
          },
        );
      } on Object catch (e) {
        logWireThrow(attempting, e);
        sendFuture = Future<bool>.value(false);
      } finally {
        _sendingUserResendRequestId = null;
      }
      return null;
    });
    if (preSend != null) return preSend;

    // Await network/host send OUTSIDE the item section so settle cannot deadlock
    // if send awaits or answers concurrently, then finish timer/requeue inside.
    final bool ok = await sendFuture;
    return _withItemSection(attempting.requestId, () async {
      final OutboxItem? now = await _findItemByRequestId(attempting.requestId);
      if (now == null ||
          now.state != OutboxDeliveryState.inflight ||
          now.attempts != attempting.attempts) {
        return ok ? const _Attempt.sent() : const _Attempt.skipped();
      }
      if (!ok) {
        final OutboxItem requeuedItem = now.copyWith(
          state: OutboxDeliveryState.queued,
          lastRefusalNote: 'WIRE_EMIT_FAILED',
          deferPromisedAt: beforeAttempt.deferPromisedAt,
        );
        await _persistItem(requeuedItem, op: 'requeue_wire_failed');
        outboxArmLiveRetryIfEligible(this, requeuedItem);
        diag('outbox.item_wire_failed', <String, Object?>{
          'request_id': now.requestId,
          'attempts': now.attempts,
        });
        return const _Attempt.held(OutboxAddressRefusal.noConnection);
      }
      outboxArmItemWatchdog(this, now);
      diag('outbox.item_sent', <String, Object?>{
        'request_id': now.requestId,
        'attempts': now.attempts,
        'target_pc_id': targetPcId,
        'kind': now.kind.name,
        'carried_image_bytes': bytes != null,
        'inject_origin': origin.name,
        'origin_user_requested': usedUserRequested,
        'origin_defer_promised': beforeAttempt.deferPromisedAt != null,
        'origin_age_ms': attemptAt.difference(beforeAttempt.createdAt).inMilliseconds,
      });
      return const _Attempt.sent();
    });
  }
}
