// NR-292 (doc 15 §2.6-a 「仍开着」, the 2026-12-16 corrections) — the queue's
// record of first frames sent BESIDE it. A `part` for the 800-line cap of
// delivery_outbox.dart.
//
// Three stations put an item's first frame on the wire themselves: the spoken
// sentence and the resend hand the emit to `_admit` (`sendFirstFrame`), the
// picture sends it after its own link probe or HTTP upload and reports back
// ([DeliveryOutbox.firstFrameOutcome]). Until the frame is answered a
// whole-queue drain must not send a second copy.
//
// Two stages: CLAIMED (the caller will send, has not yet) and OUT (sent, no
// answer). A rejoin forgets only OUT: an unsent frame did not ride the old
// connection, and its caller sends it on the new one.

part of 'delivery_outbox.dart';

/// PH-5 — the longest a caller may hold a claim without reporting. A caller
/// reports in a `finally` (`_admit` for the spoken and resend frames,
/// `ImageSendController._send` for the picture), so this only ends a claim
/// whose caller is gone or hangs. The slowest honest caller is the picture's
/// HTTP leg: two attempts of `kImageUploadDeadline` (image_upload.dart), 80 s;
/// the socket leg's `ManualDelivery.ensureLink` is about 20 s. Pinned:
/// outbox_first_attempt_guard_test.dart.
const Duration kFirstFrameClaimLimit = Duration(minutes: 3);

/// Marked before the persist, so no drain pass loads the item unmarked. The
/// 45 s first-attempt guard is NOT armed here: it starts when the caller
/// reports ([outboxFirstFrameOutcome]); until then only the claim limit runs.
void outboxClaimFirstFrame(DeliveryOutbox box, String requestId) {
  box._retryTimers.remove(requestId)?.cancel();
  if (box._disposed) return;
  box._firstFrames[requestId] = true;
  late final Timer timer;
  timer = Timer(kFirstFrameClaimLimit, () {
    unawaited(outboxClaimExpired(box, requestId, timer));
  });
  box._retryTimers[requestId] = timer;
}

/// Public entry point for reporting first-frame outcome outside `_admit`.
/// Enters the item's serialized section so it cannot overwrite or arm a timer
/// for an already-settled item.
Future<void> outboxFirstFrameOutcome(
  DeliveryOutbox box,
  String requestId, {
  required bool out,
}) =>
    box._withItemSection(requestId, () async {
      outboxFirstFrameOutcomeInSection(box, requestId, out: out);
    });

/// Synchronous inner half for callers already inside [box._withItemSection].
void outboxFirstFrameOutcomeInSection(
  DeliveryOutbox box,
  String requestId, {
  required bool out,
}) {
  if (box._firstFrames[requestId] != true) return;
  if (out) {
    box._firstFrames[requestId] = false;
  } else {
    box._firstFrames.remove(requestId);
  }
  final OutboxItem? item = box._memory[requestId];
  if (item == null || item.isTerminal) return;
  outboxArmFirstAttemptGuard(box, requestId);
}

void outboxDropFirstFrame(DeliveryOutbox box, String requestId) {
  box._firstFrames.remove(requestId);
}

/// Whether [requestId] currently has an active first frame claimed or in flight.
bool outboxHasFirstFrameOut(DeliveryOutbox box, String requestId) =>
    box._firstFrames.containsKey(requestId);

/// This phone joined its room again (`DeliveryLinkEdge.phoneJoinedRoom`): the
/// connection that carried the OUT frames is gone, so the edge's drain sends
/// them again. CLAIMED ones stay marked.
void outboxForgetFramesOut(DeliveryOutbox box) {
  final int before = box._firstFrames.length;
  box._firstFrames.removeWhere((_, bool unsent) => !unsent);
  final int forgotten = before - box._firstFrames.length;
  if (forgotten == 0) return;
  diag('outbox.frames_out_forgotten', <String, Object?>{
    'count': forgotten,
    'kept_unsent': box._firstFrames.length,
  });
}

/// Drop from [queued] every item whose first frame is claimed or out: a
/// claimed-but-unsent frame (`true`) is never bypassed even by user action (the
/// caller under way owns it), while an already-out frame (`false`) yields to
/// [userRequestedEntryIds] per L8.
void outboxSkipFramesOut(
  DeliveryOutbox box,
  List<OutboxItem> queued,
  Set<String> userRequestedEntryIds,
) {
  final int before = queued.length;
  queued.removeWhere((OutboxItem i) {
    final bool? unsentClaim = box._firstFrames[i.requestId];
    if (unsentClaim == null) return false;
    if (unsentClaim) return true;
    return !i.coveredEntryIds.any(userRequestedEntryIds.contains);
  });
  if (queued.length != before) {
    diag('outbox.drain_skipped_frame_out', <String, Object?>{
      'count': before - queued.length,
    });
  }
}

bool isRedeemableOutboxDestination(OutboxDestination destination) =>
    (destination.machineUid != null && destination.machineUid!.isNotEmpty) ||
    (destination.pairingIdentity != null &&
        destination.pairingIdentity!.isNotEmpty);

typedef FirstFrameTarget = ({
  bool send,
  String? targetPcId,
  OutboxAddressRefusal? holdReason,
});

extension DeliveryOutboxFirstFrameTarget on DeliveryOutbox {
  /// Freeze the live connection if redeemable, or null when unpaired.
  OutboxDestination? captureRedeemableDestination() {
    final LiveConnection live = _host.liveConnection;
    final OutboxDestination dest = OutboxDestination(
      machineUid: live.machineUid,
      pairingIdentity: live.pairingIdentity,
      enqueuedPcId: live.pcId,
    );
    return isRedeemableOutboxDestination(dest) ? dest : null;
  }

  /// One shared rule for all four first-frame paths (spoken text, re-inject,
  /// picture over relay, picture over LAN HTTP):
  /// - Same computer proven and `pc_id` known -> send with that `targetPcId`.
  /// - Same computer proven and `pc_id` unknown (`addressUnknown`) -> send now
  ///   without inventing `target_pc_id` (`targetPcId: null`).
  /// - Different computer or unprovable -> hold (`send: false`).
  FirstFrameTarget resolveFirstFrameTarget(OutboxDestination destination) {
    final OutboxAddress addr = resolveOutboxTarget(
      destination: destination,
      connection: _host.liveConnection,
    );
    if (resolvedIsSendable(addr)) {
      return (
        send: true,
        targetPcId: addr is OutboxAddressResolved ? addr.targetPcId : null,
        holdReason: null,
      );
    }
    return (
      send: false,
      targetPcId: null,
      holdReason: (addr as OutboxAddressRefused).reason,
    );
  }
}

bool resolvedIsSendable(OutboxAddress addr) =>
    addr is OutboxAddressResolved ||
    (addr is OutboxAddressRefused &&
        addr.reason == OutboxAddressRefusal.addressUnknown);
