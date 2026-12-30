// Part of ptt_session.dart — the `mobile:reconnect` round-trip's two callbacks.
//
// SPEC-REF:
//   docs/rebuild/08-MOBILE-SPEC.md §4 (mobile:reconnect on the connected rising
//     edge; AUTH_TOKEN_INVALID → stop + delete the local session)
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.5d
//     (the PC is occupied by another phone — a state-type banner;
//     `PC_BUSY` is its ONLY criterion)
//   session/pc_busy.dart ([PcBusyTracker], the sole writer and its bucketing rules)
//
// ── WHY THIS SPLIT ───────────────────────────────────────────────────────
// Same reason as ptt_inbound.dart / ptt_presence_poll.dart: ptt_session.dart sat
// at **exactly 800/800** lines (`verify/lint/file-size.mjs` SRC_MAX=800) before
// card L7, so one more field was a red lint. Doc 15 G-20 records the identical
// situation for `chat_controller.dart` and the identical remedy.
//
// 🔴 DIFF DISCIPLINE: [emitMobileReconnectRouted] is `PttSession
// ._emitMobileReconnect`'s body moved **character-for-character**, with exactly
// two card-L7 edits, both marked "card L7" inline below:
//   ① `onAccepted` clears the PC-busy latch (we are back in the room);
//   ② `onRejected` takes the ack's `error` and is the ONE production writer of
//      that latch.
// **Any other difference in the diff is a bug.**
//
// ⚠️ fix-013 (2026-08-10) added the third and (so far) last such edit, marked
// the same way: `onRejected` hands `_noteHoldOut` the ack's CODE as well as its
// budget, so "answered, no budget" and "never answered at all" stop being the same null. Stated
// here because the sentence above is an absolute one — an edit that leaves it
// unamended turns a true rule into a false one, which is worse than no rule.
//
// ⚠️ Card SEG-2 (2026-08-11) added the fourth, marked the same way: `onAccepted`
// parses the ack's `audio_last_contiguous_seq` into the session's replay
// watermark (`_reconnectAckAudioSeq`). The clause above 「(so far) last」 is
// hereby amended for the same reason fix-013 amended its predecessor.
//
// It is a `part`, not a helper class, so every private member it touches
// (`_pcPresence` / `_pcId` / `_pcMachineUid` / `authValid` / `_notePcBusy` /
// `_startPresencePoll`) is still this class's own state — not a second,
// disconnected copy of it.

part of 'ptt_session.dart';

/// The two codes for "shut out at the door" (49-2 and 49-3, owner + machine,
/// real device, 2026-08-03) — after the occupying phone exits / after the
/// window from pressing "disconnect" on the PC has passed, **this phone does
/// not recover on its own**.
///
/// This is the action [HoldOutRetry]'s timer calls when it fires: **ask once
/// more whether it can get into the room**. It has to live here rather than in
/// the timer class, because the timer's job is "when to ask again", and "how
/// to ask" is the session's business — the timer should not need to know what
/// transport, token and `mobile:reconnect` look like.
extension PttSessionHoldOutRecheck on PttSession {
  /// The banner: the only criterion is the `PC_BUSY` code. **Do not stuff a
  /// budget in here**, see [_noteHoldOut].
  ///
  /// Card F2 (2026-08-05): the bucket is [SessionScope.key], i.e. the machine when
  /// there is one — the SAME key `pcBusyOnScreen` reads back and the SAME key
  /// `OutboxPendingView.countFor` buckets by. Occupancy was always a property of
  /// the computer (pc_busy.dart's header: desktop `Admission` is process-wide
  /// across both channels), so this is the key finally matching the fact.
  void _notePcBusy(bool busy) =>
      _pcBusy.note(busy: busy, instanceId: scope.key);

  /// The timer: its criterion is "did the server give a budget", unrelated to
  /// whether the banner is drawn.
  ///
  /// 🔴 The split was forced by a real device. The two used to be crammed into
  /// `PcBusyTracker.note`, sharing `busy` as the criterion, so
  /// `PAIR_RELEASED` (which has a 60-second budget but should **NOT** draw the
  /// occupied banner) went down the clear-banner branch and took the timer
  /// down with it ⇒ the phone's socket stays connected but never re-enters the
  /// room, and six minutes later a sent frame still bounces back with
  /// `INJECT_NOT_IN_ROOM`. **One value answering two questions.**
  ///
  /// 🔴 fix-013 (2026-08-10) — and the FIRST thing it has to decide is which
  /// question was asked, because one null used to mean two opposite things.
  /// [code] is the ack's OWN `error`, and null there means 「there was no ack」
  /// — timeout, throw, or a non-Map reply (`mobile_reconnect_flow.dart`, which
  /// states the same rule on [ReconnectRefusal.code] and produces exactly this
  /// shape at its empty-token early return: `onRejected(surfaceTransientFailure,
  /// false, null, null)`).
  ///
  ///   · "the server answered, but gave no budget" ⇒ not one dial. Nothing we
  ///     do gets us in, and `AUTH_TOKEN_INVALID` wants a human, not a timer.
  ///     Unchanged.
  ///   · "we never got an answer at all" ⇒ a bounded re-ask ([HoldOutRetry.noteLostAck]),
  ///     because on this path the socket is still up ⇒ nothing dropped ⇒ the
  ///     reconnect ladder never fires ⇒ without this, NOTHING asks a second
  ///     time and the hold-out loop ends on the first lost ack.
  ///
  /// ⚠️ This decides WHICH QUESTION was asked, not whether it is worth asking
  /// now: [_recheckHoldOut] below still owns "can we ask right now" (link down ⇒ the
  /// ladder's job; no token ⇒ nothing to ask with), and it re-checks both at
  /// fire time, which is the only moment those answers are current.
  ///
  /// 🔴 P0 (2026-09-01) — a THIRD question arrived on this seam, and it had to
  /// be a third entry point for the same reason the second one did.
  /// [suppressedTokenRefusal] is true only for the pair 「the server said
  /// `AUTH_TOKEN_INVALID`, and `invalid` came back false」, which
  /// `mobile_reconnect_flow.dart` can produce in exactly one situation: it kept
  /// the token because this credential is newer than the refusing node may know.
  ///
  /// Without this branch that refusal falls into the arm directly below it —
  /// 「the server answered and named no budget ⇒ not one dial」 — which is the
  /// right answer for a REAL dead token and the wrong one here, where the socket
  /// is up, nothing will drop, and therefore nothing else in the app will ever
  /// ask a second time.
  void _noteHoldOut(
    String? code,
    int? retryAfterMs, {
    bool suppressedTokenRefusal = false,
  }) {
    if (suppressedTokenRefusal) {
      _holdOut.noteReplicaLag(retry: _recheckHoldOut);
      return;
    }
    if (code == null) {
      // NR-96-E1 — the bound is spent: say so instead of stopping in silence.
      if (!_holdOut.noteLostAck(retry: _recheckHoldOut)) {
        diag('holdout.lost_ack.exhausted', <String, Object?>{
          'asks': HoldOutRetry.lostAckWaits.length + 1,
        });
        reconnectAckLost.value += 1;
      }
      return;
    }
    _holdOut.note(retryAfterMs: retryAfterMs, retry: _recheckHoldOut);
  }

  /// NR-96-E1 — the notice's ✕, and its auto-hide (the same callback).
  void dismissReconnectAckLost() => reconnectAckLost.value = 0;

  /// NR-96-E1 — the notice's 「reconnect」 button. A NEW episode: the streak is
  /// forgotten (so the bounded re-asks are available again) and one ask goes
  /// out now. A dead link is the ladder's (see [_recheckHoldOut]), so there the
  /// button kicks the ladder instead of asking on a socket that is not up.
  Future<void> retryUnansweredReconnect() async {
    reconnectAckLost.value = 0;
    _holdOut.cancel();
    if (transport.currentStatus != SocketStatus.connected) {
      reconnect.kickNow(reason: 'user-ack-lost');
      return;
    }
    await _recheckHoldOut();
  }

  Future<void> _recheckHoldOut() async {
    // If the socket is down it is not our job: the reconnect ladder owns that
    // path and will re-enter the room itself once it connects (`_fireRejoin`).
    // Dialling again here too would be two things fighting over the same task.
    if (transport.currentStatus != SocketStatus.connected) return;
    final String? token = reconnect.token;
    if (token == null || token.isEmpty) return;
    diag('holdout.recheck', const <String, Object?>{});
    // The result will flow through onAccepted / onRejected again: getting in
    // cancels the timer, still being blocked re-arms it with the server's new
    // budget. **The loop is driven by facts, not by a counter.**
    //
    // NR-479 — with an utterance open, getting in is not enough: the sound the
    // relay missed and, after a release, the stop have to follow, exactly as on
    // the reconnect edge. The ask whose answer was lost sent both into a socket
    // that was in no room.
    if (!openSessionIsRecovery &&
        (fsm.session == SessionState.recording ||
            fsm.session == SessionState.processing)) {
      return reconnect.rejoinNow();
    }
    // Nothing is open here, so whatever the relay still holds for us is over.
    if (await _emitMobileReconnect(token)) _closeForgottenAfterDrop();
  }
}

/// The `mobile:reconnect` emit + its two verdict callbacks. Called only from
/// `PttSession._emitMobileReconnect`, which keeps the name (and therefore every
/// call site) exactly where it was.
Future<bool> emitMobileReconnectRouted(PttSession s, String token) =>
    runMobileReconnect(
      transport: s.transport,
      tokenStorage: s.tokenStorage,
      token: token,
      timeout: const Duration(seconds: 5),
      surfaceTransientFailure: false,
      // 🔴 P0 — asked at the moment of refusal, never before it. See
      // session/replica_lag_window.dart for why a fresh or just-moved credential
      // may be legitimately unknown to the node that refused it.
      suspectedReplicaLag: () => s.reconnect.lagWindow.open,
      onAccepted: (ack) {
        // 🔴 Card L7 ① — we are back in the room, so whatever was holding it has
        // let go. This is the PRIMARY release path (doc 15 §2.5d, release
        // detection ③) and it
        // costs nothing: the reconnect ladder is already running, so no new
        // poll, no new event and **no protocol change** is needed to notice.
        s._notePcBusy(false);
        s._holdOut.cancel();
        s.reconnectAckLost.value = 0; // NR-96-E1: we are in; the notice is stale.
        // owner 2026-08-20 — same fact, third holder: being back in the room
        // means the release MOMENT has passed (the deadline half is untouched;
        // getting in early — PC restarted, capsule freed — must not leave a
        // stale eject latched for the page we are about to open).
        s.releaseCooldown.clearLatch();
        // 🔴 F-1 (2026-08-03, real device) — one of [PttSession.roomJoins]'s
        // **two** production writers.
        //
        // ⚠️ fix-013 (2026-08-10) — this line used to say "the ONE writer" and
        // that is measurably false: `grep -n 'noteRoomJoined()' apps/mobile/lib`
        // returns this call site AND `ptt_pair.dart`'s, plus the one-line
        // definition in ptt_session.dart. Two writers is the DESIGN, not a leak
        // — F-1 defines the edge as "entered the room", and a freshly validated
        // `mobile:pair` ack enters the room exactly as a reconnect does; both
        // are already named together in `inject_note_strings.dart`
        // ("`roomJoins`'s two writers (`pair()` success / `onAccepted`)").
        // The cost of the wrong word is specific: someone chasing a
        // double-drain would read "the ONE", stop looking, and never open
        // ptt_pair.dart. (The twin claim in ptt_session.dart is another card's
        // file and is deliberately untouched here.)
        //
        // THIS moment is "can send something now", not the moment the socket
        // connects. The send queue used to drain off the
        // `ConnectionState.connected` rising edge (chat_outbox_host.dart's
        // `onFsmChangeRouted`), an edge about 170ms EARLIER than this one:
        //
        //   04:57:23.187 socket connected
        //   04:57:23.190 emit.inject        handed_to_socket=true   ← that edge drained
        //   04:57:23.352 recv.inject_result ok=false INJECT_NOT_IN_ROOM
        //   04:57:23.356 outbox.settled     state=requeued          ← nobody ever drains it again
        //
        // The server's refusal is **legitimate** (at that instant we truly
        // were not in any room), and after `requeued` nothing ever drains
        // again ⇒ the phone's banner keeps saying "N items still undelivered"
        // forever, and it never fulfils itself. A literal violation of the red
        // line "'undelivered' may only be used when a durable queue actually
        // makes good on it".
        //
        // ⚠️ The exact same defect was already fixed on the audio path
        // (GA-04M: wait for `mobile:reconnect`'s ack before sending chunks).
        // **The lesson from that fix never propagated to the second path** —
        // that fix was made locally at its call site, and never turned
        // "entered the room" into a fact anything could subscribe to.
        // ⇒ Rule: **when fixing a defect that fired "one beat too early", ask
        // "who else needs that same 'slightly later' fact".**
        //
        // A counter, not a bool: subscribers want the **edge** ("entered the
        // room again"), and a bool that stays true forever notifies nobody on
        // the second room entry.
        //
        // 🔴 P0 (2026-09-01) — `atHomeNode` is THIS ack's own verdict
        // (`settledAtHomeNode`, node_follow.dart), recorded here because the
        // subscriber on the other side of the `roomJoins` edge — the pairing
        // confirmation — must be answering about the join it is being told
        // about. `PttSession.noteRoomJoined` writes it before it bumps the
        // counter, and `ValueNotifier` notifies synchronously, so there is no
        // window in which the two disagree.
        // 🔴 CAPABILITIES BEFORE THE EDGE, AND THE ORDER IS THE FIX.
        // `roomJoins` feeds `DeliveryLinkUp`, which the recovery sweep now
        // subscribes to (chat_outbox_host.dart). This parse used to sit ~40
        // lines below, inside the `if (ack is Map)` block, so every subscriber
        // of the edge ran against the PREVIOUS ack's capabilities - which on
        // the first join is "none read yet". The pair leg (ptt_pair.dart) has
        // always had them in this order; this leg was the asymmetric one.
        s.reconnect.noteServerCapabilities(ack);
        // card S2-01 — re-read at THIS instant rather than carried over from the
        // pair ack: the target may have been replaced in between (see
        // target_caps.dart). NO CONSUMER YET — card S3-02.
        s.reconnect.noteTargetCaps(ack);
        // Refresh session identity before firing noteRoomJoined so subscribers
        // woken by roomJoins/DeliveryLinkUp (outbox drain, backfill sweep)
        // observe the newly learned pc_id / pc_machine_uid immediately.
        if (ack is Map) {
          final Object? name = ack['pc_name'];
          if (name is String && name.isNotEmpty) {
            s.connectedDeviceName.value = name;
          }
          // Card M: refresh [_pcId] to the ack's OWN value on every reconnect (not
          // just the first), the same freshness [enrichByToken] already gives the
          // persisted copy — a stale in-memory id would silently outlive a pairing
          // that server-side got re-keyed.
          final Object? pcId = ack['pc_id'];
          if (pcId is String && pcId.isNotEmpty) s._pcId = pcId;
          final Object? machineUid = ack['pc_machine_uid']; // gate 2, cf. `_pcId`.
          if (machineUid is String && machineUid.isNotEmpty) {
            s._pcMachineUid = machineUid;
          }
        }
        s.noteRoomJoined(atHomeNode: settledAtHomeNode(ack));
        // 🔴 P0 — being IN a room is proof that the node we are talking to knows
        // this token, so there is nothing left to blame on replication lag. Left
        // open, the window would keep suppressing a genuine revocation for up to
        // 75 s after we were demonstrably admitted.
        s.reconnect.lagWindow.close();
        s.paired.value = true;
        s._startPresencePoll(); // G-15①: resumePairing()+ladder
        if (ack is Map) {
          // RV-92: the reconnect ack answers "is there a PC in the room right now" too — the ladder
          // re-asks it on every rung, so this is the one moment presence RECOVERS
          // without the user having to speak first.
          s._pcPresence.noteAck(ack);
          // 🔴 Card SEG-2 (edit ④) — the ring-replay watermark, parsed with the
          // schema's own bounds (int ≥ -1, protocol-schemas-auth.ts
          // MobileReconnectAckAudioFieldsSchema). Anything else — absent,
          // non-int, out of range — is null = FULL replay: the trim may only
          // remove chunks the server has STATED it observed (design §2-R5,
          // fail toward duplication, never loss). `_onReconnected` already
          // reset the field for this span, so a rejected or timed-out attempt
          // never inherits a previous span's watermark.
          final Object? audioSeq = ack['audio_last_contiguous_seq'];
          s._reconnectAckAudioSeq =
              (audioSeq is int && audioSeq >= -1) ? audioSeq : null;
        }
        // NR-174-D6 — a long recording that outlived the link is either put
        // back on the wire (the relay still holds it) or ended honestly (it
        // does not). Before the ring replay, which runs after this ack.
        s._onContinuousLinkBack(serverSessionAlive: s._reconnectAckAudioSeq != null);
        // 🔴 Phone-follows-PC — THE PRODUCTION CALLER of [planNodeHop].
        // Deliberately last, and deliberately not awaited: everything above is
        // this ack's own business and must not wait on a network question.
        unawaited(_followNodeIfMisplaced(s, token, ack));
      },
      onRejected: (surface, invalid, error, retryAfterMs) {
        if (invalid) {
          s.authValid.value = false;
          s.paired.value = false;
        }
        // 🔴 L-② (2026-08-02) — keep the server's ANSWER, verbatim, budget and
        // all. `resumePairing` returns a bare `bool`, so without this the code
        // the server took the trouble to name dies right here — and the caller
        // used to invent 'AUTH_TOKEN_INVALID' in its place, telling the user to
        // re-pair a pairing that `mobile_reconnect_flow.dart:75` had just proven
        // valid and deliberately kept. The server's own comment
        // (`mobile.handler.ts:214-215`) predicted that exact consequence by name.
        s.lastReconnectRefusal =
            ReconnectRefusal(code: error, retryAfterMs: retryAfterMs);
        // 🔴 Card L7 ② — THE ONE PRODUCTION WRITER of the PC-busy latch.
        //
        // Keyed on the server's OWN named code (`PC_BUSY`, mobile.handler.ts),
        // never inferred from a delivery failure: `INJECT_NOT_IN_ROOM` and
        // friends have half a dozen other causes, and inferring from them would
        // pop "another phone is occupying it" on a plain outage — one value
        // answering two questions.
        //
        // ⚠️ ANYTHING ELSE CLEARS IT, a null `error` (timeout / no ack) included.
        // The banner claims "another phone IS CURRENTLY connected to this
        // computer", a statement about NOW; once we can no longer see that,
        // keeping it up is exactly the "carry over the previous answer when
        // unable to ask" mistake doc 15 §1.4.1 bans for `PcPresence`. The
        // queue's own "N items still undelivered" still covers the honest half.
        //
        s._notePcBusy(error == 'PC_BUSY');
        // 🔴 49-2 / 49-3 — the budget is handed over too, **unrelated to
        // whether the banner is drawn**. Previously it was only stored into
        // `lastReconnectRefusal` for the UI to look at, and **nothing
        // consumed it**: the server said "retryable, come back in 8 (or 60)
        // seconds", and the phone read that sentence and then dropped it.
        // While shut out at the door the socket is usually still connected ⇒
        // the reconnect ladder (pure connection layer) will never ask again
        // for us, and the other side leaving produces no TCP event either ⇒
        // the user's only recourse is to back out to the instance list and
        // tap back in. A fact was passed down, then dropped — the third
        // instance of that L-② shape.
        //
        // 🔴 fix-013 — the CODE goes with it now. Passing the budget alone left
        // one null standing for both "answered, no budget" and "never answered at all", and the
        // second of those is the case in which nobody else will ever ask again.
        // See [PttSessionHoldOutRecheck._noteHoldOut] for the split.
        //
        // 🔴 P0 — `AUTH_TOKEN_INVALID` WITHOUT `invalid` is the suppressed
        // shape, and it is unreachable any other way: `invalid` is true for
        // every other route by which that code can arrive
        // (mobile_reconnect_flow.dart computes them together). It means the
        // token was KEPT because the node that refused it may simply not have
        // pulled our row yet, so the one thing this layer owes it is a second
        // ask — the socket is still up, so the reconnect ladder never will.
        //
        // 🔴 A11/F2-a (WP-8, 2026-09-02) — `AUTH_TOKEN_UNVERIFIABLE` is added
        // here as its OWN honest source of the same shape, not folded into the
        // guard above via `mobile_reconnect_flow.dart`. It ALWAYS arrives with
        // `invalid == false` (that file's `tokenUnverifiable` branch never
        // sets `refusedToken`), so `!invalid` is redundant for it but kept for
        // symmetry with the line above — a future edit that ever set `invalid`
        // for this code would be a bug this line's shape would not hide.
        s._noteHoldOut(
          error,
          retryAfterMs,
          suppressedTokenRefusal:
              (error == 'AUTH_TOKEN_INVALID' || error == 'AUTH_TOKEN_UNVERIFIABLE') && !invalid,
        );
        diag('reconnect.refused', <String, Object?>{
          'code': error, 'retry_after_ms': retryAfterMs, 'invalid': invalid,
        });
      },
    );

/// NR-354 — the reconnect ladder's own dial was refused at the HANDSHAKE with
/// `AUTH_TOKEN_INVALID`: the pairing was removed while this phone was away. No
/// `mobile:reconnect` can go out on a refused handshake, so [emitMobileReconnectRouted]
/// never hears of it; before this the ladder dialled that token every 30 s for as
/// long as the floating button was on or a long recording ran.
///
/// Returns whether the pairing is over, with the rule `runMobileReconnect` keeps
/// for the ack-level answer: inside the replica-lag window nothing is deleted and
/// the ladder goes on asking.
///
/// The refusal is stored BEFORE the two flags fall: their listeners run inside the
/// assignment and pick the sentence for the user from it (`ui/chat_flow_exits.dart`).
/// The token is removed without being waited for, so that the ladder cannot dial
/// it once more in between; the removal names that one token and nothing else.
bool noteLadderTokenRefused(PttSession s, String token) {
  if (s.reconnect.lagWindow.open) {
    diag('reconnect.token_refused_within_lag_window', const <String, Object?>{});
    return false;
  }
  unawaited(s.tokenStorage.removeByToken(token).catchError((Object e) {
    diag('reconnect.token_remove_failed', <String, Object?>{'type': '${e.runtimeType}'});
  }));
  s.lastReconnectRefusal = const ReconnectRefusal(code: 'AUTH_TOKEN_INVALID');
  s._notePcBusy(false);
  s._holdOut.cancel();
  s.authValid.value = false;
  s.paired.value = false;
  diag('reconnect.refused', const <String, Object?>{
    'code': 'AUTH_TOKEN_INVALID', 'invalid': true, 'at': 'handshake',
  });
  return true;
}

/// 🔴 PHONE-FOLLOWS-PC — move to the node the paired PC is actually on.
///
/// Rooms are per-process, so being on the wrong node is not a slow room, it is
/// a different one. [planNodeHop] answers from the ack alone on every
/// single-node deployment — which is every installation today — so this costs
/// one null check and no request in the overwhelmingly common case.
///
/// ── 🔴 WHY IMMEDIATELY, RATHER THAN WAITING FOR AN IDLE MOMENT ──────────────
///
/// The tempting alternative is 「do not interrupt a session」. It does not
/// preserve a working session, and the measurement that decides it is in
/// `audio.handler.ts`: `mirrorToPc` is `const pc = store.getPc(roomUuid); if
/// (pc) send(pc);` — **no PC in this node's room means the frame is dropped
/// with no error, no refusal and no log.** The inject leg is loud
/// (INJECT_NOT_IN_ROOM); the audio leg is silent. That file's own comment
/// describes the shape from the last time it bit us: 「the frame died here: the
/// phone emitted it and the PC had nowhere to receive it, so both halves could
/// look correct forever」.
///
/// ⇒ staying put does not trade 「one lost utterance」 against 「a delay」. It
/// trades 「the user watches their words appear on the phone while the PC
/// receives nothing and reports itself perfectly connected」 against one
/// reconnect. That is the red line, not a cost.
///
/// ── AND THE ORDER IS ALREADY IN OUR FAVOUR, BY SOMEBODY ELSE'S FIX ──────────
///
/// The only way to be mid-utterance at this instant is card CR-3 (mic kept
/// through a link death, socket returns, ack says wrong node) — and there the
/// socket was already down, so a hop costs nothing extra. Better: GA-04M
/// ordered the ring replay to run AFTER the rejoin ack
/// (`ReconnectCoordinator._fireRejoin`: `rejoin().then((_) => _replayBuffered())`)
/// because replaying into a room-less socket dropped every frame. So the hop
/// decision is made before the replay, for a reason that had nothing to do
/// with nodes.
///
/// ⚠️ The replay may still go out on the OLD socket first, since this awaits a
/// fetch. That is not a loss: `_replayBuffered` does not drain the ring, so the
/// next reconnect replays the same chunks to the right node and the server
/// dedupes by seq. It is wasted bytes, not lost speech.
///
/// ⚠️ 🔴 AND IT DOES NOT RESCUE THE RETAINED AUDIO. A long outage under CR-3
/// spills to `RetainedAudioStore`, and those bytes have no path back at all
/// until the re-transcription channel exists (card CR-5). Hopping helps the
/// 30 s ring; nobody should read it as saving the outage.
///
/// ── NO USER-FACING SURFACE, DELIBERATELY ────────────────────────────────────
///
/// The window is one reconnect, the existing link banner is true for exactly
/// that moment, and it clears itself. A 「switching servers」 notice would be a
/// second thing saying the link is not ready — the same reason the offline
/// banner reuses the link slot rather than stacking beside it.
Future<void> _followNodeIfMisplaced(
  PttSession s,
  String token,
  Object? ack,
) async {
  // The address actually dialled, which `_resolveThenDial` keeps current — not
  // the stored one, which may be a candidate we are not on.
  final String? here = s.reconnect.url;
  if (here == null || here.isEmpty) return;
  // The badge's fact, recorded BEFORE the hop is even considered: it is true
  // whether or not we move, and a hop that fails must not leave the screen
  // unable to say where this phone is.
  s.reconnect.noteAnsweringNode(
    answeringNode(ack),
    endpoint: here,
    homeNode: pcHomeNodeOf(ack),
  );
  String? move = await planNodeHop(
    ack: ack,
    currentEndpoint: here,
    fetch: httpNodeListFetch,
    // 🔴 P0 — the directory the node badge already read, reused rather than
    // asked for a second time. It is consulted only when it RESOLVES the wanted
    // id, so a stale or not-yet-loaded copy costs exactly the fetch below and
    // nothing else (planNodeHop's own doc states the property and its limits).
    cached: s.reconnect.nodeLabels.nodes,
  );
  // 🔴 NO PC TO FOLLOW ⇒ CHOOSE. A light-record ("FlowMic Cloud") session has a
  // virtual `pc_devices` row that nothing ever connects to as a PC, so its
  // `home_node` is NULL forever — measured on the writer 2026-08-31, every such
  // row. `planNodeHop` therefore answered 「stay」 for the life of the install and
  // the phone sat on the address it was first handed (the writer) wherever in
  // the world it was: 1026 ms from a mainland tablet against 215 ms to the
  // nearest node. Following a PC and having no PC are two different situations;
  // only the first has a reason to refuse to choose. See node_self_select.dart
  // for why choosing is safe here and would not be for a paired session.
  //
  // ⚠️ ONCE PER APP RUN, like the desktop's 「startup, and a reconnect after a
  // network change」. This costs three sequential requests per node on a radio;
  // doing it on every reconnect would turn a routing decision into a battery
  // report, and re-deciding mid-session is how a selector becomes a flapper.
  if (move == null && !s.reconnect.selfNodeChoiceMade) {
    s.reconnect.selfNodeChoiceMade = true;
    move = await planSelfNodeHop(ack: ack, currentEndpoint: here, fetch: httpNodeListFetch);
  }
  if (move == null) return;
  await _applyNodeMove(s, token, move, reason: 'node-hop');
}

/// NR-61 — 「the PC moved and my socket never dropped」.
///
/// 🔴 A SECOND WAY TO LEARN THE FACT, NOT A SECOND WAY TO ACT ON IT. The decision
/// is [nodeToFollowBetween] (the same sentence the ack leg reads) and the move is
/// [_applyNodeMove] (the same five steps the ack leg takes). What is new here is
/// only WHERE the two ids come from: the idle presence poll, which already asks
/// about this PC every 10 s and now gets `home_node` back with the answer
/// (`session/pc_presence_probe.dart`, `http/presence-routes.ts`).
///
/// ⚠️ WHY THE ACK LEG CANNOT COVER THIS. A PC re-picks its node on every start,
/// on the offline switch returning, and on a heartbeat-death rebuild
/// (desktop `socket/node_select.rs`). None of those makes THIS phone's socket
/// drop, so no ack follows — the phone's room stays in the old process, the
/// idle poll goes on being answered 「online」 by the old node off a forwarded
/// heartbeat (which is true), and `mirrorToPc` drops every audio frame for a
/// room with no PC in it (which is silent). Measured shape:
/// docs/strategy/2026-09-16-node-selection-audit.md §5-C.
///
/// ⚠️ [here] IS `reconnect.node`, THE ANSWERING NODE OF THE LAST ACK — never the
/// `node` on the presence response. The poll routes itself to the PC's node, so
/// the door that answers it is very often not the one holding this socket;
/// reading 「where am I」 off the response would be right only when the routing
/// did nothing.
///
/// ⚠️ NO FETCH, unlike the ack leg. This runs every 10 s, so an unresolvable id
/// must cost nothing at all — the directory is loaded once per endpoint on every
/// ack (`noteAnsweringNode` → `NodeLabels.ensureLoaded`), and if that read failed
/// it will not be retried, so a fetch here would be a network request every tick
/// for as long as the app runs. Unresolvable ⇒ stay, which is today's behaviour.
///
/// ⚠️ IT IS IDEMPOTENT BY CONSTRUCTION, and that is load-bearing: after a move,
/// `reconnect.node` still names the OLD node until the new ack lands, so the next
/// tick asks the same question again — and [sameRelayHost] answers 「you are
/// already there」 because `reconnect.url` has been rewritten. No latch, no
/// 「already hopping」 flag to get stale.
Future<void> _followMovedPcNode(
  PttSession s, {
  required String? home,
  required String? here,
}) async {
  final String? want = nodeToFollowBetween(home, here);
  if (want == null) return;
  final String? at = s.reconnect.url;
  final String? token = s.reconnect.token;
  if (at == null || at.isEmpty) return;
  if (token == null || token.isEmpty) return;
  final String? url = resolveNodeUrl(s.reconnect.nodeLabels.nodes, want);
  if (url == null) {
    diag('node.follow.unresolved', <String, Object?>{'want': want, 'via': 'presence'});
    return;
  }
  if (sameRelayHost(url, at)) return;
  diag('node.follow.moving', <String, Object?>{'want': want, 'via': 'presence'});
  await _applyNodeMove(s, token, url, reason: 'node-moved');
}

/// The five steps that MOVE this phone to [move], and the only ones.
///
/// Extracted from [_followNodeIfMisplaced] for NR-61 so that the second way of
/// discovering 「I am in the wrong place」 cannot become a second way of acting
/// on it. Every comment below travelled unchanged; [reason] is the one addition,
/// and it reaches the forensic line only — never a criterion — so the trail can
/// say WHICH leg moved us (`node-hop` = an ack said so, `node-moved` = the idle
/// poll noticed the PC left).
Future<void> _applyNodeMove(
  PttSession s,
  String token,
  String move, {
  required String reason,
}) async {
  // Persist BEFORE dialling: a cold start must go straight to the right node,
  // and the persisted endpoint is the whole of 「remember the last known node」.
  await persistDialedEndpoint(
    storage: s.tokenStorage,
    token: token,
    url: move,
  );
  // 🔴 P0 — we are about to present this token to a node that may never have
  // heard of it. Opened BEFORE the dial, because the refusal it protects against
  // arrives on the very next admission (session/replica_lag_window.dart).
  s.reconnect.lagWindow.noteNodeHop();
  // `_scheduleReconnect` re-reads `_url` rather than closing over it (B4-15),
  // so reconfiguring mid-flight is supported by design.
  s.reconnect.configure(url: move);
  // A real drop, NOT `superseded` — the ladder must treat this as a
  // disconnection and dial the new address. `superseded` publishes
  // `connecting`, on which the ladder deliberately schedules nothing (F-5).
  await s.transport.disconnect();
  // 🔴 P0 — A DELIBERATE MOVE IS NOT A FAILURE, SO IT MUST NOT PAY A FAILURE'S
  // PENALTY. `disconnect()` publishes `disconnected`, the ladder reads that as a
  // drop and arms its FIRST RUNG — 1 s (`initialBackoff`) — before dialling the
  // address we just chose. That second is spent by a phone whose user has just
  // scanned a QR code and is watching for the confirmation, and it buys nothing:
  // backoff exists to stop a client hammering a link that is failing, and this
  // link did not fail, we moved it.
  //
  // Same distinction 0.2.51's F-5 fix drew between 「replacing a live
  // connection」 and 「a real drop」, one layer up: there the ladder had to be
  // told NOT to treat a replacement as a drop; here it must be told not to make
  // an intentional move WAIT like one.
  //
  // [kickNow] rather than a second dialling path, deliberately: it routes
  // through `_scheduleReconnect` → `_resolveThenDial`, so B4-15's per-rung
  // address question is still asked and 「which address to dial」 keeps one
  // author (a machine identity — never cross-wire ids). Its own guards refuse if
  // the ladder is stopped or a dial is already in flight, so the worst case is
  // that nothing happens and the 1 s rung serves, i.e. exactly today.
  s.reconnect.kickNow(reason: reason);
}
