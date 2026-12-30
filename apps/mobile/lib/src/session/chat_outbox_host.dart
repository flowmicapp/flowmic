// Part of chat_controller.dart — the OutboxDrainHost bodies (window-B3-2a).
//
// A `part` file for the same reason chat_utterance.dart is one: chat_controller
// is at the 800-line cap, and these need the controller's own collaborators
// (composeGate / delivery / session). Every function takes the controller
// explicitly ([c]) so a reader sees at each line that this is the controller's
// own state being used, not a copy — the convention chat_utterance.dart set.
//
// 🔴 NOTHING HERE CHOOSES A DESTINATION. The address is handed in by the queue
// (outbox_destination.dart resolved it); every other identity comes off the
// ITEM, never from 「现在是什么」("what it is right now").

part of 'chat_controller.dart';

/// The body of `ChatController._onRoomJoined` — the `PttSession.roomJoins`
/// edge, which is 「the server has actually put this connection into a room」.
///
/// 🔴 **THE QUEUE DRAIN IS NO LONGER HERE** (2026-09-04). It did not move back
/// to a socket edge — it moved OUT to [onDeliveryLinkUpRouted], which subscribes
/// to `DeliveryLinkUp`, the fact this edge is only HALF of. This edge answers
/// 「THIS PHONE got in」; the queue needs 「the link to that computer is up」, and
/// on the cloud leg those two came apart for minutes at a time (the measurement
/// is in delivery_link_up.dart). What is left here is the pairing confirmation,
/// which really is about this phone and nothing else.
///
/// 🔴 THE ORDER OF THE READS IS LOAD-BEARING. `lastJoinAtHomeNode` is written by
/// `PttSession.noteRoomJoined` IMMEDIATELY BEFORE it bumps `roomJoins`, and a
/// `ValueNotifier` notifies synchronously — so what is read here is this join's
/// own verdict. Written the other way round it would be the previous join's,
/// and on the very hop this exists to cover that is the answer that is wrong.
void onRoomJoinedRouted(ChatController c) {
  c.pairingSuccess.noteJoinAtHomeNode(c.session.reconnect.lastJoinAtHomeNode);
}

/// The body of `ChatController._onDeliveryLinkUp` — 「the delivery link to the
/// target PC is up」, from either of its two edges (delivery_link_up.dart).
///
/// 🔴 ONE DRAIN PER EDGE, AND NONE ON AN EMPTY QUEUE. The edge itself is already
/// a rising edge on both halves, so this cannot storm; the count check is what
/// keeps an ordinary reconnect on a phone that owes nothing from touching the
/// store at all.
///
/// ⚠️ `pendingCountIsKnown` is checked FIRST and the answer on `false` is 「drain
/// anyway」. `pendingCountTotal` is a derived view, and at boot `outbox.load()`
/// is fired unawaited (main.dart) — so a pairing that completes before that load
/// returns would read `0` for a queue that is not empty, and skipping there
/// would strand exactly the items the boot revive just rescued. An unnecessary
/// drain costs one store read; a skipped one costs a promise.
///
/// The diag line is written on BOTH branches on purpose: 「the edge fired and we
/// chose not to drain」 and 「the edge never fired」 are different faults with
/// different fixes, and only a line that is present in the first case can tell
/// them apart afterwards.
void onDeliveryLinkUpRouted(ChatController c) {
  final bool known = c.outbox.pendingCountIsKnown;
  final int pending = c.outbox.pendingCountTotal;
  final bool willDrain = !known || pending > 0 || c.outbox.hasMemoryPending;
  diag('outbox.link_up', <String, Object?>{
    'edge': c.deliveryLink.lastEdge.name,
    'pending': known ? pending : null,
    'drain': willDrain,
  });
  // NR-292 — a new room join means the connection that carried any first
  // frame still marked 「out」 is gone; this drain must be free to resend it.
  // The computer coming back (`pcBackInRoom`) leaves this phone's link as it was.
  if (c.deliveryLink.lastEdge == DeliveryLinkEdge.phoneJoinedRoom) {
    c.outbox.forgetFramesOut();
  }
  if (willDrain) unawaited(c.outbox.drain());
  // 🔴 CR-5 EDGE 1 - THE RECOVERY SWEEP, MOVED HERE FROM THE
  // `ConnectionState.connected` RISING EDGE (2026-09-06).
  //
  // The F-1 lesson twice over. `connected` proves the socket is up; it does not
  // prove the server has answered, and the recovery queue's FIRST question is
  // "what does this server say it can do" - which rides the `mobile:pair` /
  // `mobile:reconnect` ACK, one round trip later. MEASURED on device (drill
  // D-2, the phone's own diag):
  //
  //   05:01:45.078  audio.recovery.awaiting_capability caps_known=false
  //   05:01:46.394  outbox.link_up edge=phoneJoinedRoom     <- the ack, 1.3 s later
  //   (nothing further for the next 2.5 minutes)
  //
  // so the one moment the queue ever asked was the one moment nobody had
  // answered, and every killed recording was stamped
  // `awaiting_server_capability` and shown a sentence about the server that was
  // about to say it could. The outbox had already been moved off that edge for
  // the same reason; the sweep had not.
  //
  // ⚠️ NOT A SECOND EDGE - the `connected` sweep is GONE (see
  // `onFsmChangeRouted`, where the removal is recorded). One fact, one
  // subscriber, which is the property the F-1 note protects.
  //
  // ⚠️ Independent of `willDrain`: the queue and the recovery leg owe
  // different things, and an empty outbox says nothing about audio on disk.
  unawaited(c.backfill.sweep(sourceLang: c._recoverySourceLang));
}

/// P0 — the connections page's deliberate-entry funnel, wired in `main.dart`
/// (`onDeliberateEntry`). It ARMS; it does not decide when to show anything.
///
/// It lives here rather than as a closure in main.dart because the read it
/// performs — 「was the ack behind our last room join already at the PC's
/// node」 — is the same read [onRoomJoinedRouted] does, and the two belong
/// beside each other; main.dart is also at the 800-line cap.
void armPairingSuccessRouted(ChatController c) => c.pairingSuccess
    .armDeliberateEntry(atHomeNodeNow: c.session.reconnect.lastJoinAtHomeNode);

// ── window-B3-2a: OutboxDrainHost ──────────────────────────────────────────
// The queue decides WHAT goes out and WHEN; these four give it the means.

/// 🔴 Gate 2 — the connection's identity, read FRESH on every attempt.
///
/// Never cached across a drain: the whole point of the address check is that
/// this can change under us. `machineUid` is the destination's identity;
/// `pcId` is only what that machine is called on this channel.
///
/// Card B4-17 — `channel` is the SAME seam `imageSend` is constructed with
/// (`chat_controller.dart`: `liveChannel: () => session.serverChannel.value`),
/// read the same way: freshly, per attempt. One value, one producer, so the
/// queue cannot decide 「这是云端」("this is the cloud") differently from the
/// panel the user saw.
LiveConnection outboxLiveConnection(ChatController c) => LiveConnection(
machineUid: c.session.pcMachineUid,
pairingIdentity: c.session.connectedInstanceId,
pcId: c.targetPcId,
channel: c.session.serverChannel.value,
);

/// Design doc §3.3 — the SAME acked round-trip gate the four send paths use.
/// Reused rather than re-implemented so 「链路活着」("the link is alive") has
/// one answer.

/// Design doc §3.5 / A-1 — re-seed the destination BEFORE draining.
///
/// Today the focus seed is re-established by the reconnect/rejoin round-trip
/// itself, which [ensureLink] already forces (its recovery ladder kicks the
/// link and waits for the rejoin). So this is a genuine no-op ON THIS
/// TRANSPORT rather than a placeholder — stated here because an empty method
/// body with no explanation is indistinguishable from a forgotten one, and
/// this project's headline bug class is exactly that.
Future<void> outboxReseedDestination(ChatController c) async {}

/// Put ONE queued item on the wire under the address the queue resolved.
///
/// 🔴 Every identity comes from the ITEM, never from 「现在是什么」("what it is
/// right now"): `request_id` (minted at enqueue), `created_at` (the speaking
/// instant) and `mode` (the row's own). The only value from the live world is
/// [targetPcId], which the queue resolved and handed in.
///
/// 🔴 G-6 — AN IMAGE ITEM CARRIES ITS BYTES, OR NO FRAME IS BUILT AT ALL.
///
/// This function used to build `source:'image'` frames WITHOUT `image_b64` /
/// `image_mime`. That is not a missing-field bug, it is a LOST PICTURE:
/// [InjectRequestPayload]'s constructor asserts the pairing (debug — the app
/// dies on the assert) and `InjectRequestSchema`'s superRefine rejects it
/// (release — `INJECT_FRAME_INVALID`), and that code is TERMINAL by
/// [isTerminalRefusalCode]. One drain and the item is settled `refused`,
/// never retried, picture gone. The bytes arrive as [imageBytes], PUSHED by
/// the queue (see [OutboxDrainHost.send] for why they are pushed rather than
/// fetched here): non-null for every image item, null for every text one.
/// Synchronous through `emitInject`: must perform no `await` between the
/// queue's post-write target check and the socket emit.
Future<bool> outboxSend(
  ChatController c,
  OutboxItem item,
  String targetPcId, {
  required InjectOrigin origin,
  Uint8List? imageBytes,
}) {
  // The frame is built by the SHARED builder (outbox_frame.dart), not here, so
  // that what this adapter puts on the wire is the same thing the queue's own
  // suite can assert on without standing up a whole ChatController.
  final InjectRequestPayload? frame = buildOutboxInjectFrame(
    item: item,
    targetPcId: targetPcId,
    // 🔴 L8 — handed in by the queue, passed through untouched. Nothing in this
    // adapter may re-decide 「现场还是补投」("live delivery or deferred
    // re-delivery"); see OutboxDrainHost.send.
    origin: origin,
    userResend: c.outbox.consumeUserResend(item.requestId),
    imageBytes: imageBytes,
    // RV-68 — the words this picture's row shows, READ BACK FROM THE ROW that
    // produced them, never recomputed. `image_send_controller` builds the local
    // row with `text: payload.label`, and that row is the SINGLE producer of the
    // string (a second producer is exactly what B1 rejected). Reading it here
    // keeps it single across a restart, when the draining code has no `payload`
    // left to ask.
    entryCaption: _outboxEntryCaption(c, item),
    onRefused: (OutboxFrameRefusal reason) => diag(
      'outbox.send_refused',
      <String, Object?>{
        'request_id': item.requestId,
        'reason': reason.name,
      },
    ),
  );
  // Unbuildable ⇒ nothing goes out and the item stays `queued`. See
  // buildOutboxInjectFrame for why refusing beats emitting a frame we know the
  // server will answer with a TERMINAL code.
  if (frame == null) return Future<bool>.value(false);
  // 🔴 POL-M1 / R12 — a drained TEXT item's rows are frozen before its frame
  // leaves. Already true for every item enqueued since POL-M1 (each enqueue
  // site freezes first, write-once ⇒ no-op here); this line covers an item
  // queued by an older build. Pictures carry no words to rewrite (R12 is about
  // a row's text; every machine rewrite selects transcript rows only).
  if (item.kind == OutboxPayloadKind.text) {
    c.store.markHandedOff(item.coveredEntryIds);
  }
  final bool ok = c.composeGate.emitInject(frame);
  // The row-level claim + 20 s watchdog stay exactly as they were; the queue
  // drives them rather than replacing them (two watchdogs, two questions).
  // Every row this ONE delivery settles (RV-15), not just the representative.
  // NR-286 (doc 15 §2.6-a rule 8) — `armOutboxSend`, not `armInFlight`: an
  // automatic re-send of rows that already show no-answer must not flash the
  // 「No answer from the computer」 banner again on every backoff step.
  if (ok) c.delivery.armOutboxSend(item.requestId, item.coveredEntryIds);
  return Future<bool>.value(ok);
}

/// The caption an image item's own timeline row carries, or null.
///
/// Empty is normalised to null on purpose: `entry_caption` is `NonEmpty` in the
/// schema, so an empty string is not 「没有说明」("no caption") but a frame the
/// server rejects.
String? _outboxEntryCaption(ChatController c, OutboxItem item) {
  final String caption = c.store.findById(item.entryId)?.displayText ?? '';
  return caption.isEmpty ? null : caption;
}


// ── window-B3-2b: inline row resend (owner's two-stage picture model) ──────

/// The row's inline resend (重发), dispatched on the row's KIND.
///
/// 🔴 TWO ACTIONS, NOT ONE, AND THEY MUST NOT BE MERGED. A text resend is a NEW
/// delivery (`reInject`: fresh `request_id`, `created_at: now`, and — RV-72 — a
/// new row on the PC). A picture resend is the SAME delivery tried again: its
/// bytes, its `request_id` (gate 1) and its original `created_at` (gate 3) are
/// already on disk. Minting a second delivery for those would paste the picture
/// twice the moment the first one landed late, and sending the row's TEXT would
/// type 「🖼 PNG · 214 KB」 into the user's document and call it a delivery.
///
/// ⚠️ Correction (card F7, 2026-08-04) — **THE FIRST SENTENCE OF THAT PAIR IS TOO
/// WIDE, AND IT IS KEPT VERBATIM** (anti-façade ④: a comment arguing for a
/// design is itself a greppable claim). "A text resend is a NEW delivery" is
/// true only when the previous one is OVER. While the queue still owes this
/// row, minting a second one duplicates the sentence for precisely the reason
/// the picture half of the same paragraph gives. ⇒ the text branch now
/// dispatches on that fact ([outboxResendText]); the KIND distinction above is
/// untouched and still real (a picture never re-sends its row's text).
///
/// One button, one honest meaning per kind — that is what this dispatch buys.
void outboxResendEntry(ChatController c, TimelineEntry entry) =>
    entry.isImage ? outboxResendImage(c, entry) : outboxResendText(c, entry);

/// 🔴 Card F7 (residual) — 「现在就再试一次这句话」("try this sentence again right
/// now"), WITHOUT minting a second delivery for one the queue still owes.
///
/// THE DEFECT THIS CLOSES, in the words the two blocks around it already used.
/// [outboxResendEntry]'s own doc says a text resend is "a NEW delivery" and that
/// is TRUE for the case it was written about — a row whose delivery is over
/// (settled ✗, nothing owed). It was applied to every text row, and for a row
/// whose item is still `queued`/`inflight` the same sentence then exists as TWO
/// deliveries with two `request_id`s: the queue drains the old one, the PC types
/// it, `runReInject`'s frame types it again, and the desktop's INJ-3 dedup
/// cannot collapse them because two ids ARE two sends (that is the property
/// RV-72 deliberately bought). The picture path already refuses to do this and
/// says why in [outboxResendImage]: "the SAME delivery tried again … Minting a
/// second delivery for those would paste the picture twice the moment the first
/// one landed late." Nothing in that sentence is about pictures.
///
/// ⇒ SAME DISPATCH AS THE PICTURE: if the queue still owes this row, ask the
/// QUEUE (the item already holds its `request_id` — gate 1, minted at enqueue
/// and never re-minted, which is what makes a retry idempotent rather than
/// duplicative — and its `created_at`, gate 3) and stamp `user_resend: true`
/// on the first frame after the press only so the receiver can clear a
/// cached refusal (never an already-typed id). Only when nothing is owed does
/// this mint a new delivery through `reInject`, which is the case that path's
/// guards, its RV-72 new-PC-row semantics and its 「重发的要按重发的时间来记录」
/// ("a resend must be recorded under the time it was resent") stamp were all
/// written for.
///
/// ⚠️ THE GATE IS [DeliveryOutbox.owedEntryIds], NOT `queuedEntryIds`, and the
/// difference is the dangerous half: an `inflight` item has a frame out with its
/// answer outstanding, which is exactly when a user presses resend. `queuedEntryIds`
/// answers a different question (「该不该说排队中」 — "should this say queued")
/// and would leave that window open.
///
/// ⚠️ WHY IT STAMPS `markReinjecting` HERE TOO: identical to the picture path —
/// the row goes back to 「waiting」 and gains its 「上次重发」("last resent")
/// instant because the user's re-request is a real event and the stamp records
/// the ACT. It claims no flight: an item that is `queued` renders 📤排队中
/// ("queued") until a drain moves it.
///
/// ⚠️ HONEST RESIDUAL: when the item is `inflight` the drain below skips it (a
/// drain only picks `queued`), so the visible effect of the press is the row
/// returning to 「投递中」("delivering") — which is TRUE, a frame really is out.
/// The picture path has had exactly this property since window-B3-2b. It is not
/// silent: the press is in the diag either way.
///
/// ⚠️ SECOND RESIDUAL, NAMED BECAUSE IT IS A REAL NARROWING: if the user EDITED
/// this row while its delivery was still owed, this press now re-delivers the
/// queued item's ORIGINAL words rather than minting a delivery of the edited
/// ones. That is not a regression in truth — the queue was going to deliver
/// those words anyway, and the pre-card behaviour delivered BOTH (the stale one
/// from the drain and the edited one from `reInject`), which is the duplicate
/// this card exists to stop. Delivering the edited text is the job of
/// resend-after-edit, a DIFFERENT entry point that still goes straight to
/// `reInject` and must: its words genuinely are a new delivery. Replacing a
/// queued item's payload in place is neither, and nobody has ruled on it.
void outboxResendText(ChatController c, TimelineEntry entry) {
  if (entry.isImage) return;
  final TimelineEntry current = c.store.findById(entry.id) ?? entry;
  // Already typed rows are never downgraded or re-sent by failure Resend.
  if (current.status == EntryStatus.injected) return;
  // L7: the PC has already answered this delivery, but the row write-back is
  // synchronous while outbox settlement is intentionally unawaited. During
  // that narrow interval `owedEntryIds` can still contain the old item even
  // though the user is looking at the terminal uncertain face. Reusing its id
  // can only replay the uncertainty tombstone; an explicit press asks for a
  // genuinely new act and therefore must take `reInject`'s fresh-id path.
  //
  // This branch is deliberately status-narrow. An ordinary cached/pending row
  // still reuses the owed item below, preserving F7's one-delivery rule.
  if ((current.status == EntryStatus.cached && current.cachedByVerdict &&
          (current.failureReason == 'INJECT_SUBMISSION_UNCERTAIN' ||
           current.failureReason == 'submission_uncertain'))) {
    diag('text.resend_uncertain_new_delivery', <String, Object?>{
      'entry_id': current.id,
      'old_item_still_owed': c.outbox.isEntryOwed(current.id),
    });
    c.reInject(current);
    return;
  }
  if (!c.outbox.isEntryOwed(current.id)) {
    c.reInject(current);
    return;
  }
  c.store.markReinjecting(current.id);
  diag('text.resend_reused_queue_item', <String, Object?>{
    'entry_id': current.id,
    // 「为什么这一次没有铸出新的 request_id」("why no new request_id was minted
    // this time") must be answerable from the log, and this is the fact it
    // turns on.
    'still_owed': true,
  });
  // 🔴 L8 (owner 2026-08-02): a user's manual action unconditionally counts as
  // expected (用户手动操作无条件算预期). Same naming rule as the picture path —
  // only THIS row is named `live`; everything else the drain carries out is
  // still an automatic deferred re-delivery (补投).
  unawaited(
    c.outbox.drain(
      userRequestedEntryIds: <String>{current.id},
      userResend: true,
    ),
  );
}

/// 🔴 「现在就再试一次这张图」("try this picture again right now") — the SAME
/// delivery, not a new one.
///
/// WHY THIS IS NOT `reInject`. `runReInject` enqueues the row's TEXT, and an
/// image row's text is its descriptor (`🖼 PNG · 214 KB`); sending that would
/// type those characters into the user's document and report a delivery of the
/// picture — the second direction of red line F2, and precisely why that path's
/// `isImage` guard stays. It also mints a fresh `request_id` and a fresh
/// `created_at`, which for a picture that is STILL QUEUED would create a second
/// delivery of the same bytes: when the first one lands late, the PC pastes the
/// picture twice.
///
/// So this asks the QUEUE instead. The item already holds everything — its
/// bytes (outbox_blob_store), its `request_id` (gate 1, minted at enqueue and
/// never re-minted, which is what makes a retry idempotent rather than
/// duplicative) and its `created_at` (gate 3, the instant the user picked it: a
/// drain is a FIRST delivery however long it waited). Nothing here re-derives
/// any of them.
///
/// THREE GUARDS, all structural rather than cosmetic — they hold even if the UI
/// forgets, the same shape `runReInject`'s guards take:
///   · not an image ⇒ this is the wrong action entirely;
///   · a cloud row ⇒ there is no PC focus target (red line, §4.0 E);
///   · 🔴 no bytes ⇒ NOTHING TO SEND. owner ①: the copy is deleted the moment
///     the delivery succeeds, so 「字节还在」("the bytes are still here") and
///     「这条还能重发」("this one can still be resent") are the same fact (R8).
///     The UI already hides the affordance on this condition
///     (`ChatMessageTile.canResendImage`); this is the guard that keeps the two
///     halves from drifting into 「按钮在，但按下去什么都不会发生」("the button is
///     there, but pressing it does nothing").
///
/// WHY IT STAMPS `markReinjecting`, INCLUDING WHEN THE LINK IS DOWN. The row
/// goes back to 「waiting」 and gains its 「上次重发」("last resent") instant,
/// because the user's re-request is a real event and that stamp records the
/// ACT, not the outcome (see the method's own doc). This does NOT claim flight:
/// if the link is down the item stays `queued` and the row renders 📤排队中
/// ("queued") — the face that exists precisely so 「还没上路」("has not left
/// yet") cannot be told as 「投递中」("delivering"). That is also why this
/// path, unlike `runReInject`, has no known-down-link early return: nothing is
/// settled ✗ here, the delivery is durable and still owed.
///
/// The drain is the whole queue, oldest first — a SUPERSET of this row, never a
/// subset. Asking for one picture and also delivering everything else that was
/// owed is more than the button promised and never less.
void outboxResendImage(ChatController c, TimelineEntry entry) {
  if (!entry.isImage) return;
  if (entry.origin == 'cloud') return;
  final TimelineEntry current = c.store.findById(entry.id) ?? entry;
  if (current.status == EntryStatus.injected) return;
  if (!c.outbox.isImageResendable(current.id)) {
    diag('image.resend_refused', <String, Object?>{
      'entry_id': current.id,
      'reason': 'NO_BYTES',
    });
    return;
  }
  if (c.outbox.hasUnsentImageClaim(current.id)) {
    diag('image.resend_joined_inflight', <String, Object?>{'entry_id': current.id});
    return;
  }
  // Repaints on its own: `TimelineStore` is a ChangeNotifier the chat page
  // listens to, and the queue's own `onOutboxChanged` fires when the drain
  // settles. No third notify here — one press must not be three rebuilds.
  c.store.markReinjecting(current.id);
  diag('image.resend_requested', <String, Object?>{'entry_id': current.id});
  // 🔴 L8 (owner 2026-08-02): a user's manual action unconditionally counts as
  // expected, regardless of timing (用户手动操作无条件算预期，不看时间). The user
  // is standing here having just pressed resend on THIS row, so this picture is
  // a `live` delivery however old its `created_at` is — a picture picked last
  // week and re-sent by hand is exactly the case the clock would get wrong.
  // Only THIS row is named: the drain is the whole queue (a superset, see the
  // note above), and everything else it carries is still an automatic deferred
  // re-delivery (补投).
  unawaited(
    c.outbox.drain(
      userRequestedEntryIds: <String>{current.id},
      userResend: true,
    ),
  );
}

/// inject:result routing — MOVED VERBATIM from chat_controller.dart (800-line
/// cap), with one addition: the verdict now also settles the QUEUE item.
///
/// 🔴 This is the only thing allowed to flip `inflight → delivered`: the PC's
/// own answer. Nothing local may claim a delivery (red line F2). A `false` with a
/// named code either stops the item (a terminal refusal) or returns it to
/// `queued` — see isTerminalRefusalCode.
void onInjectResultRouted(ChatController c, InjectResult r) {
  final String? correlation = r.correlationId;
  final bool hasItem = correlation != null && correlation.isNotEmpty;
  if (hasItem && verdictRecordsDeferPromise(ok: r.ok, code: r.error)) {
    unawaited(_settleThenApplyRow(c, r, correlation));
    return;
  }
  _applyInjectResultToRow(c, r);
  if (!hasItem) return;
  // Fire-and-forget: the queue write must not block the UI's settle path, and
  // an item that fails to persist here is picked up by the boot revive.
  unawaited(_settleQueueItem(c, r, correlation));
}

void _applyInjectResultToRow(ChatController c, InjectResult r) {
  final int t0 = DateTime.now().millisecondsSinceEpoch;
  c.delivery.applyInjectResult(r, c.store);
  c.imageSend.onInjectSettled(
    r,
    c.delivery,
    DateTime.now().millisecondsSinceEpoch - t0,
  );
}

Future<void> _settleQueueItem(
  ChatController c,
  InjectResult r,
  String correlation,
) {
  final String? reqId =
      (r.requestId != null && r.requestId!.isNotEmpty) ? r.requestId : null;
  return c.outbox.settle(
    correlationId: correlation,
    requestId: reqId,
    ok: r.ok,
    code: r.error,
    retryAfterMs: r.retryAfterMs,
  );
}

/// NR-279 S4a — see the block in [onInjectResultRouted].
///
/// ⚠️ IF THE SETTLE THROWS, THE ROW IS NOT WRITTEN. The item's own persist
/// already degrades to the in-memory shadow instead of throwing (D9,
/// `DeliveryOutbox._persistItem`), so this is the residue of a residue — and
/// in it, the row is left to its own 20 s watchdog (✗, no answer) rather than
/// shown a promise nothing recorded. The diag line keeps that from being
/// silent.
Future<void> _settleThenApplyRow(
  ChatController c,
  InjectResult r,
  String correlation,
) async {
  try {
    await _settleQueueItem(c, r, correlation);
  } on Object catch (e) {
    diag('outbox.settle_failed_row_withheld', <String, Object?>{
      'correlation': correlation,
      'code': r.error,
      'error': diagFault(e),
    });
    return;
  }
  _applyInjectResultToRow(c, r);
}

/// Connection/session edges — MOVED VERBATIM from chat_controller.dart (800-line
/// cap), with one addition marked below.
///
/// 🔴 F-1 (2026-08-03, real device) — **the drain is no longer here.**
///
/// window-B3-2a hung 「断网后重连要补上」("a reconnect after a drop must catch
/// up") on this `connected` rising edge, but that edge only proves the
/// **socket connected** — it does not prove the server has already put this
/// connection into the room. Measured on device, the two are roughly 170ms
/// apart:
///
///   04:57:23.187 socket connected
///   04:57:23.190 emit.inject     handed_to_socket=true      ← the drain this edge triggered
///   04:57:23.352 recv.inject_result ok=false INJECT_NOT_IN_ROOM
///   04:57:23.356 outbox.settled  state=requeued             ← and nobody ever drains it a second time
///
/// The server's refusal is **legitimate** (at that instant we genuinely were
/// not in any room yet), so this is not a server-side defect; nor is it "not
/// enough retries" — after `requeued` nothing will ever drain it again until
/// the user manually sends another message. So the banner's promise
/// 「连接恢复后会自动投递」("it will auto-deliver once the connection is
/// restored") became a promise nobody honours.
///
/// ⇒ The trigger edge is changed to [PttSession.roomJoins] (the ack of
/// `mobile:reconnect`), subscribed in `chat_controller.dart`'s constructor.
/// **A "double insurance" drain is deliberately NOT kept here**: two trigger
/// edges would give 「为什么这条投出去了」("why did this one go out") two
/// answers, and one of them would be wrong.
///
/// ⚠️ **Correction in place, 2026-09-04**: the drain now hangs off
/// `DeliveryLinkUp`, which `roomJoins` feeds — so the sentence above is still
/// true about THIS edge (nothing drains on `connected`, and nothing may be added
/// here), and the destination-side edge it did not know about is described in
/// delivery_link_up.dart. That is still ONE subscriber of ONE fact, which is
/// what the last paragraph was protecting; it is not a second trigger edge.
// 🔴 THERE IS NO EDGE 3, AND THE ONE THERE USED TO BE IS WHY THIS NOTE EXISTS.
// `onAppStartRecoveryRouted` swept at app start (audit A6 R-1: a process that
// was KILLED comes back to a phone where neither edge below need fire for
// hours). It ran from `main.dart`'s boot block, BEFORE the socket dials, and
// its own doc argued that calling it there 「costs one directory listing」,
// because the runner refuses on its own with no link.
//
// Both halves of that were wrong. It never re-fired, so the sweep it promised
// happened exactly once and at the one moment nothing could be done — while
// EDGE 1 below already covers the same case: a process that was killed comes
// back and connects, and that first `connected` is the earliest instant
// anything is possible at all. And it did not cost a listing: with no
// capabilities yet `evaluateRecoveryGate` reads tier C, and the leg PERSISTS
// `awaiting_server_capability` onto every recording — a sentence the pending
// list renders, derived from 「we have not asked any server yet」, which is not
// something this phone can back (R11).
//
// ⇒ REMOVED RATHER THAN MOVED. Re-firing it after the first `connected` would
// be edge 1 under a second name, and the F-1 lesson below is precisely about
// one thing having two triggers.

void onFsmChangeRouted(ChatController c, FlowmicStateSnapshot s) {
  final ConnectionState prev = c._conn;
  final SessionState prevSess = c._sess;
  c._conn = s.connection;
  c._sess = s.session;
  // 🔴 DEFECT D-1 (round-four device drill, 2026-09-06) — 「the FSM left
  // RECORDING」 IS NOT 「the recording ended」, AND SINCE CR-3 THE TWO DISAGREE.
  // Freezing the readout is right for every other way out of RECORDING; for a
  // continuous recording that outlived its link it stops the one clock its own
  // face counts down from, so the countdown stands still while the ceiling that
  // will end the sitting keeps running. Two answers to 「how long is left」, and
  // the visible one is the wrong one.
  if (c._sess != SessionState.recording && !c.session.continuousStillCapturing) {
    c.recording.stop();
  }
  if (s.connection == ConnectionState.connected &&
      prev != ConnectionState.connected) {
    c.destination.reset();
    // 🔴 CR-5 EDGE 1 IS NO LONGER HERE (2026-09-06), AND MUST NOT COME BACK.
    // It swept on this edge — which is one round trip EARLIER than the ack
    // carrying `capabilities`, so the gate read 「nobody has answered」 as
    // 「this server cannot」 and wrote that onto every recording. It moved to
    // [onDeliveryLinkUpRouted], where the measurement is written down. Adding a
    // 「double insurance」 sweep here would give 「why did this one recover」 two
    // answers, and one of them would be the wrong one again.
  }
  // 🔴 CR-5 EDGE 2 — a recording just ENDED. Its own outage audio sat on
  // disk the whole time and could not be fed back while the microphone held
  // the session; now it can.
  //
  // ⚠️ Judged on `prevSess`, captured at the top — NOT on `c._sess`, which
  // was overwritten three lines in. Testing the overwritten copy would make
  // this fire on every snapshot instead of on the edge, i.e. a sweep per
  // frame rather than a sweep per recording.
  //
  // 🔴 NR-138 ② — AND ONLY FOR A RECORDING A PERSON MADE. A recovery drives
  // the same FSM (`beginBackfill` → `onPttDown`, `endBackfill` → `onPttUp`),
  // so every recovery attempt used to cross this edge and queue the NEXT
  // sweep itself: a stalled legacy replay re-queued its own successor with no
  // link edge and no user action (root cause 2026-10-01 §1). The session's
  // opener is the discriminator (`PttSession.openSessionIsRecovery`, written
  // before the FSM edge by both openers). Due retries come from the RC-O
  // timer; a pass held for live speech resumes through `_resumeHeldRecovery`.
  if (prevSess == SessionState.recording &&
      s.session != SessionState.recording &&
      !c.session.openSessionIsRecovery) {
    unawaited(c.backfill.sweep(sourceLang: c._recoverySourceLang));
  }
  // Card RC-3 — the session came to rest: an owed tail whose journal already
  // closed can be fed now (the other half is `_onOwedTailReady`).
  // NR-480 — or it came back from `disconnected`: a long recording stopped with
  // the line away closes its journal while the session is not at rest, so
  // `_onOwedTailReady` turns away, and no other edge asked again. The tail then
  // waited for a final nobody owed until the app was restarted.
  if (prevSess == SessionState.processing &&
          s.session != SessionState.processing ||
      prevSess == SessionState.disconnected &&
          sessionAcceptsPttDown(s.session)) {
    maybeSweepOwedTailRouted(c);
  }
  // Follow-up (MAIN 2026-09-24) — a LIVE session came to rest. Its final may
  // still be on the way (a stall does not mean no final, and the relay sends
  // STT_SEGMENT_NOT_TRANSCRIBED ahead of it): the wire stays the press's for
  // the grace, then a held recovery runs. A press that let go of the wire
  // itself (a cancel, a dead capture) resumes it at once.
  final bool wasBusy = prevSess == SessionState.processing ||
      prevSess == SessionState.recording;
  if (wasBusy && sessionAcceptsPttDown(s.session) ||
      wasBusy && s.session == SessionState.disconnected) {
    final attempts = c.session.articles.attempts;
    if (attempts.liveHold && attempts.wireIsLive == true) {
      // Only when something is waiting for the wire: a press that owes nothing
      // leaves no timer (a held pass arms it later, `_onSweepHeldForLive`).
      if (attempts.hasHeldSweep) _armLiveGrace(c);
    } else {
      _resumeHeldRecovery(c);
    }
  }
  _watchSessionLoss(c, s.connection);
  if (s.connection != ConnectionState.connected) {
    c.destination.clearFocus();
    c.aiCompose.abort(AiComposeFailure.notConnected);
    // 🔴 Card F3 defect ② — THE UTTERANCE RUN HAS TO GO TOO, and it was the only
    // one of the two that was missing.
    //
    // WHY IT IS NOT "the same thing twice": these are two different runs with
    // opposite terminals (utterance_compose.dart's own header says so). The
    // buffer run above restores the user's text; THIS one owns a timeline row
    // that is showing 「翻译中…」("translating…") and a microphone that
    // `ChatController.canPtt` holds shut for exactly as long as `isRunning` is
    // true.
    //
    // WHAT THE ABSENCE COST, in facts rather than adjectives: the reply to a
    // compose:start can only come back over the socket that carried it (that is
    // this class's own premise for aborting the other one), so once the link is
    // gone the run is already over — but nothing said so. The row sat at
    // 「加工中」("processing") and the PTT button stayed disabled for the FULL
    // 45 s watchdog window
    // (`UtteranceComposeController.kWatchdog`), i.e. the user could not speak on
    // a link that had already come back. Then the watchdog reported `timeout`,
    // which names the wrong wall: the run did not time out, the link dropped.
    c.utteranceCompose.abort(AiComposeFailure.notConnected);
  }
  c.notifyUi();
}

/// Card RC-3 — ONE sweep for a long recording that ended owing its tail.
///
/// 🔴 WHY THIS EXISTS: THE EDGE-2 SWEEP ABOVE CANNOT SERVE IT. That sweep fires
/// on RECORDING → PROCESSING, i.e. before the terminal final: the recovery's
/// `beginBackfill` is refused while a press holds the session, and the journal
/// may not be closed yet (retained_audio_live_settle.dart LK-4: the terminal
/// final regularly lands INSIDE `AudioCapture.stop()`). A recording stopped
/// while the engine was down then waited for the next link-up edge — which,
/// with the phone's own link healthy all along, may never come (root-cause
/// §7-1: the words must come back within five minutes).
///
/// ⇒ two conditions, two edges, one consumer: the journal closed
/// (`RetainedAudioSpill.owedTailReady`) AND the session at rest (FSM left
/// PROCESSING). Whichever edge comes second finds both true and takes the
/// ticket; the ticket makes it once per recording.
///
/// Card RC-P — a THIRD condition: the tail's placement is not waiting for the
/// live terminal final (`ArticleScribe.holdOwedTail`). A recovery that ran first
/// would place the tail before the dead leg's draft row that belongs ahead of
/// it. `_afterLiveTerminal` (chat_utterance_owner.dart) calls back here when
/// the final lands; if it never does, [kOwedTailFinalGrace] after the session
/// came to rest the tail is placed without it.
void maybeSweepOwedTailRouted(ChatController c) {
  final RetainedAudioSpill? spill = c.session.audio.retainedAudio;
  if (spill == null || spill.owedTailReady.value == null) return;
  if (!sessionAcceptsPttDown(c.session.fsm.session)) return;
  if (c.session.articles.hasPendingOwedTail) {
    _armLiveGrace(c);
    return;
  }
  if (!c.session.articles.attempts.liveHold) {
    c._owedTailGrace?.cancel();
    c._owedTailGrace = null;
  }
  if (!spill.takeOwedTailSweep()) return;
  diag('audio.recovery.owed_tail_sweep', const <String, Object?>{});
  unawaited(c.backfill.sweep(sourceLang: c._recoverySourceLang));
}
