// Part of ptt_session.dart — THE THREE PTT EDGES.
//
// 800-line cap, the tenth split on this file, and the same discipline as the
// nine before it: what moved is a self-contained SECTION, and NOT ONE
// CHARACTER of it changed in the move. This is a `part` file in the same
// library, so every private member (`fsm` / `segments` / `audio` /
// `_safeEmit` / `_startHeartbeat` …) resolves exactly as it did before, and
// any diff here beyond the extraction itself is a bug.
//
// WHY THESE THREE. They are one story: down opens the server-side utterance,
// up closes it, cancel abandons it. Reading any one of them means asking what
// the other two do with the same session.
//
// AND WHY NOW. `pttCancel` is what pushed the file over, on owner report
// 2026-08-28 (swipe up to cancel, and the words still reached the PC). The fix
// turns on an ORDER — latch before the emit — and an order that is not written
// down is an order the next reader tidies away. There was no room left in
// ptt_session.dart to write it; there is room here.

part of 'ptt_session.dart';

/// Returns [kAudioStartPolishWhenNeeded] (`'needed'`) for `audio:start.polish_when`
/// when ALL hold, else `null` (so the key is omitted from the wire frame):
/// - [mode] is [FlowMode.realtime] (translate and organize never send it);
/// - [isLivePress] is true (live button press, never a backfill/recovery leg);
/// - [isContinuous] is false (not a long recording where `continuous.isActive` is true).
///
/// Applies uniformly across both send policies (direct and manual), both
/// buttons (in-app and floating), and both channels (LAN and cloud).
///
/// Why: speed — the server skips the language-model wait (median 0.7-0.9 s in
/// production) for clean lines and returns `polish: 'skipped'`,
/// `polish_reason: 'not_needed'`. Old servers strip the unknown field at
/// `AudioStartSchema` and behave as today.
String? polishWhenForAudioStart({
  required FlowMode mode,
  required bool isLivePress,
  required bool isContinuous,
}) {
  if (mode != FlowMode.realtime || !isLivePress || isContinuous) {
    return null;
  }
  return kAudioStartPolishWhenNeeded;
}

extension PttSessionEdges on PttSession {
  /// The two callbacks the wire side needs from this session, bound once at the
  /// end of the constructor.
  void _bindWireHooks() {
    _bindDiscardFence();
    reconnect.onReplayed = _onRingReplayed;
  }

  bool _emitReleaseStop() {
    if (!_safeEmit(FlowMicEvents.audioStop, const <String, Object?>{})) {
      return false;
    }
    articles.attempts.noteLiveAudioSent();
    timings.active?.mark(UtteranceMark.stopEmit);
    return true;
  }

  /// NR-479 / NR-480 — the link is back, the relay has let us in and the sound it
  /// missed has been re-sent: NOW the utterance may be closed.
  ///
  /// 🔴 THERE IS NO 「A STOP IS OWED」 FLAG, AND THERE MUST NOT BE ONE. PROCESSING of
  /// a live press IS that fact: it begins at the release and ends with the final, a
  /// cancel, the 15 s net or the 3 s drop grace — each of which also ends the need
  /// for a stop. A flag would need its own clearing on all of those paths, and its
  /// own clock.
  ///
  /// It therefore also repeats a stop that did leave before the drop was noticed.
  /// That one may have died with the socket, and for a session that is already
  /// closing a second `audio:stop` finds nothing (server-core
  /// `engine/audio-registry.ts` `detach` answers null).
  void _onRingReplayed() {
    if (transport.currentStatus != SocketStatus.connected) return;
    if (openSessionIsRecovery || fsm.session != SessionState.processing) return;
    // No answer in 5 s is not a no: the relay may have let us in all the same, and
    // a stop would close the recording without the sound the replay gate has just
    // refused to send. The next ask (`HoldOutRetry`) brings both. (A press still
    // held when the 5 s are over is re-sent from the ring even so, so a release
    // after that needs no waiting.)
    if (!_rejoinAccepted) return;
    if (_emitReleaseStop()) {
      diag('reconnect.closing_stop', const <String, Object?>{'discard': false});
    }
  }

  /// NR-480 — the ack has just said that the relay still holds a recording of this
  /// phone's, and this phone has none: a swipe-up whose `discard` went into a dead
  /// socket, a release whose 3 s were over before the line was back, an app closed
  /// in mid-press and opened again. Nothing else will ever end it, and the computer
  /// goes on showing it. Said before anything is re-sent, and the watermark goes
  /// with it, so that the replay gate sees no session.
  ///
  /// 🔴 NEVER A RECORDING THAT IS SOMEBODY'S. A press is on the wire only after
  /// `fsm.onPttDown`, in the same turn ([pttDown]), so an idle session here means
  /// that a next press has not been sent yet and will come BEHIND this frame. A
  /// recovery pass ends its own. A long recording outlives the 3 s, but the accept
  /// path has already made it `recording` again ([_onContinuousLinkBack]); asking
  /// the microphone as well is a second lock, and no path is known that needs it.
  void _closeForgottenAfterDrop() {
    if (openSessionIsRecovery || fsm.session != SessionState.idle) return;
    final RecorderState mic = audio.currentState;
    if (mic == RecorderState.recording || mic == RecorderState.paused) return;
    if (_reconnectAckAudioSeq == null) return;
    _reconnectAckAudioSeq = null;
    if (_safeEmit(FlowMicEvents.audioStop, const <String, Object?>{'discard': true})) {
      diag('reconnect.closing_stop', const <String, Object?>{'discard': true});
    }
  }

  Future<bool> pttDown({
    FlowMode mode = FlowMode.realtime,
    String sourceLang = 'zh',
    String? targetLang,
    Delivery delivery = Delivery.inject,
    SendPolicy sendPolicy = SendPolicy.direct,
    // The phone-owned preference bundle for THIS cycle
    // (settings/phone_prefs_payload.dart). Read at the caller's emit moment —
    // chat_ptt_lifecycle.dart, the same line that snapshots `source_lang` — so
    // a switch flipped between two utterances is already true for the second
    // one with no reconnect. Null ⇒ the frame omits `prefs`, which is what a
    // caller with nothing to say sends.
    Map<String, Object?>? prefs,
  }) async {
    if (fsm.connection != ConnectionState.connected) return false;
    // Follow-up (MAIN 2026-09-24): a recovery attempt on the wire is not a
    // reason to refuse live speech — it yields below (ptt_backfill.dart).
    if (!sessionAcceptsPttDown(fsm.session) && !recoveryHoldsWire) return false;
    _askedMidPress = false;
    // card U2 ① — the permission gate runs BEFORE capture, so the FIRST OS dialog
    // is never cold-fired in mid-gesture (the audit's finding): the request is
    // born on the rendered rationale surface, not under the user's thumb. A
    // false return has already written the face the banner renders, so the
    // refusal is on screen — the FSM never left its resting state, so the next hold
    // starts clean (no stuck RECORDING, nothing to unwind).
    if (!await micPermission.gateForPtt()) return false;
    // Follow-up — from here the wire is this press's until its terminal final
    // lands: no recovery attempt may open (recovery_leg_wire.dart `_runOnWire`),
    // and one that holds the wire now yields.
    articles.attempts.liveStarted();
    if (recoveryHoldsWire) yieldRecoveryForLive();
    if (!sessionAcceptsPttDown(fsm.session)) {
      articles.attempts.liveSettled();
      return false;
    }
    // 🔴 CR-7 — THE PREVIOUS RECORDING'S SCRIBE CLOSES HERE.
    //
    // Not in `endContinuous`: that runs on release, and a recording's last
    // segment settles after release (see that method for the measurement). So
    // it closes at the one edge where leaving it open would actually cost
    // something — a NEW utterance that is not part of any recording is about
    // to mint rows, and a stale scribe would file them inside somebody's
    // finished meeting at an offset from a clock that stopped hours ago.
    // That is the ID-cross-wiring red line in the audio-ownership direction.
    //
    // ⚠️ `continuous.isActive` is already true for a continuous press, because
    // `beginContinuous` runs BEFORE this — so this closes an OLD recording and
    // never the one that is starting.
    //
    // 🔴 THE RETAINED AUDIO ROLLS WITH IT, and for the same reason one level
    // down: two ordinary presses in ONE run shared a session key, so their
    // offline tails appended into one file — measured, 300 + 120 = 420 bytes
    // that nothing downstream could tell apart. A continuous press does NOT
    // roll here, because `beginContinuous` has already filed it under the
    // article id and rolling would throw that away.
    if (!continuous.isActive) {
      articles.end();
      audio.retainedAudio?.endSession();
    }
    segments.clear();
    // Card RC-1a (audit A6 R-5) - RECORD WHAT THIS RECORDING IS, HERE, WHERE
    // THE ANSWER IS TRUE. Recovery used to read the CURRENT spoken language at
    // replay time (`chat_inbound_routes.dart:43` says so about itself), so a
    // user who changed language between an outage and its recovery got the new
    // one. It is written before `audio.start()` because that call is what opens
    // the journal, and a snapshot that arrives after the manifest is published
    // is a snapshot of the wrong moment.
    //
    // Inert while the journal face is off (the spill just holds the map).
    //
    // D-MKT-22 — and WHERE this recording is being sent, for the same reason:
    // the recovery queue used to feed it through whatever route was up later
    // (session/recording_route.dart).
    audio.retainedAudio?.noteConfigSnapshot(stampRecordingRoute(
      recordingConfigSnapshot(
        mode: mode.name,
        sourceLang: sourceLang,
        prefs: prefs,
        delivery: delivery.name,
      ),
      channel: serverChannel.value,
      pcMachineUid: pcMachineUid,
      // KL-3 — the engine is NOT stamped here. PH-5: the engine this route
      // answered with last time is a guess about this press; only this
      // press's own engine-status writes it (ptt_inbound.dart), and a
      // recording without one replays as before KL-3 (no engine wait).
    ));
    try {
      await audio.start(permissionPreflighted: micPermission.lastGateSawGranted);
    } on Object {
      // U2 ④ — this branch used to `return false` behind a comment claiming
      // 「fail-loud」 while surfacing nothing (anti-façade ④: the comment was an
      // expired truth). Now it IS loud: the flow re-probes the OS and renders
      // the honest face — denied / permanently-denied / 「recording could not
      // start」 when the permission is actually green. PTT still never entered
      // RECORDING.
      await micPermission.noteCaptureStartRefused();
      articles.attempts.liveSettled(); // no press, nothing to wait for
      return false;
    }
    // 🔴 F1 (2026-09-02 audit) — RE-CHECK THE GATE THIS FUNCTION OPENED WITH.
    // Two `await`s sit between that check and here (the permission dialog,
    // and opening the platform recorder above) — either can outlast the
    // link. Without this, a connection that died mid-gesture still reached
    // `fsm.onPttDown()`, which the FSM correctly REFUSES
    // (`fsm.connection != connected`) — but that refusal only reaches
    // `illegalTransitions`, which has ZERO consumers in production, and this
    // function never read it either: it kept going, emitted `audio:start` on
    // a dead link, started the heartbeat, and returned `true` — claiming a
    // press that the FSM never actually entered.
    //
    // ⚠️ WORSE THAN A WRONG RETURN VALUE: `audio.start()` just above has
    // ALREADY opened the microphone. `pttUp()` refuses to close it
    // (`if (fsm.session != SessionState.recording) return;`) because the FSM
    // never left IDLE — so without stopping it here, the microphone stays
    // open with no user-reachable way to close it short of restarting the
    // app. Stopping it is therefore not optional cleanup, it is the whole
    // point of this check.
    if (fsm.connection != ConnectionState.connected) {
      await audio.stop();
      articles.attempts.liveSettled();
      return false;
    }
    // Card RC4 — before the FSM edge: its listeners run synchronously
    // (ptt_backfill.dart `openSessionIsRecovery`).
    _openSessionIsRecovery = false;
    fsm.onPttDown();
    // Card RC-N — and the frames that follow are this press's, not a recovery
    // attempt's (audio/recovery_attempt_ledger.dart).
    articles.attempts.openedLive();
    // Card FX-2 — this press owns the wire now, and this is its delivery.
    _openSessionDelivery = delivery;
    // Card FX-3 — a live press has no fed range: its length is the engine's to
    // report, span by span, because the microphone is still open.
    _openSessionRange = null;
    // Card LS-1b — NAME THE RECORDING ON THE WIRE, so the coverage receipt that
    // comes back on the terminal final can be pinned to it. Null whenever the
    // journal face is off, which is every build shipped today: the frame then
    // goes out byte for byte as it always has.
    //
    // 🔴 SPREAD FIRST, exactly as `beginBackfill` does, so nothing in the
    // identity can move a key `AudioStartPayload` owns — `delivery` above all,
    // which is the field the whole delivery red line hangs on. `liveStartFields`
    // does not emit one either: two locks, same as the recovery leg.
    final LiveAudioAttempt? live = audio.retainedAudio?.liveAttempt;
    // Codex rc3 ④ — remembered with its recording, so its late final can find
    // it after the next press has begun.
    if (live != null) {
      articles.attempts.noteLiveAttempt(live.attemptId, articles.liveArticleId,
          forComputer: delivery != Delivery.none);
    }
    articles.attempts.noteLiveStartSent();
    transport.emit(
      FlowMicEvents.audioStart,
      <String, Object?>{
        if (live != null)
          ...liveStartFields(
            recordingId: live.recordingId,
            attemptId: live.attemptId,
            audioFormatVersion: RecordingManifest.currentFormatVersion,
          ),
        ...AudioStartPayload(
          mode: mode,
          sourceLang: sourceLang,
          targetLang: targetLang,
          sendPolicy: sendPolicy,
          delivery: delivery,
          prefs: prefs,
          // Card RC-1 — a long recording says so; see the field's doc.
          continuous: continuous.isActive,
          polishWhen: polishWhenForAudioStart(
            mode: mode,
            isLivePress: true,
            isContinuous: continuous.isActive,
          ),
        ).toJson(),
      },
    );
    _startHeartbeat();
    return true;
  }

  /// PTT up: flush the < 200 ms residual tail AHEAD of audio:stop (F-2223), then
  /// PROCESSING **before** `audio.stop()` — 0.3.43 Q5-②: that await is where a
  /// fast terminal stt:final lands, and `onSttFinal` refuses anything that is
  /// not PROCESSING. Whole argument: test/ptt_up_final_race_test.dart.
  Future<void> pttUp() async {
    // 🔴 CR-9 — ORDER, AND IT IS NOT A STYLE CHOICE. The offline branch below
    // reads `continuous.isActive` to decide whether this is a continuous
    // recording at all, and `endContinuous()` clears exactly that flag. The
    // first cut put the teardown here, ABOVE this line: `stopContinuousOffline`
    // then answered false, the guard on the next line returned on a
    // `disconnected` session, and the recorder was never stopped — the ZOMBIE
    // MICROPHONE §11-c already paid for once, rebuilt in the act of tidying the
    // teardown into one place.
    //
    // ⚠️ Caught by `ptt_continuous_link_loss_test.dart` ②b, the same assertion
    // that found the original. ⇒ A TEARDOWN MUST NEVER RUN BEFORE A PREDICATE
    // THAT READS WHAT IT TEARS DOWN.
    //
    // `stopContinuousOffline()` runs `endContinuous()` on its own way out, so
    // every path still lets go exactly once (C8).
    if (stopContinuousOffline()) return;
    final Duration? net = _longStopNet(); // RC4-S5 follow-up — reads `continuous.isActive`, so BEFORE the teardown
    // Every ordinary release, and every continuous one that still had a link.
    // All three verbs are no-ops on a plain push-to-talk press, so this needs no
    // 「was it continuous」 test — one would be a second author for a fact the
    // session already holds.
    endContinuous();
    if (fsm.session != SessionState.recording) return;
    final CapturedChunk? residual = audio.takeResidualChunk();
    if (residual != null) _emitChunk(residual); // braces collapsed: line budget
    _stopHeartbeat();
    // NR-479 — sound is still missing at the relay: the stop waits for it
    // ([_onRingReplayed]). Its own wait is the PROCESSING entered just below.
    if (reconnect.rejoinPending || !_emitReleaseStop()) {
      articles.attempts.releaseDiscardFence();
    }
    fsm.onPttUp(netAtLeast: net);
    await audio.stop();
  }

  /// PTT swipe-up cancel: abort mid-utterance. The utterance never completed, so
  /// NO timeline entry is built (§4.0 A). Fences audio immediately, tells the
  /// server to discard (audio:stop), and returns the FSM to IDLE.
  Future<void> pttCancel() async {
    if (fsm.session != SessionState.recording) return;
    // CR-9 (C8, exit 4 of 5). Continuous recording ships WITHOUT a cancel
    // gesture (CR-D ③), so this should be unreachable for one — belt and
    // braces, because 「unreachable」 is a claim about call sites and those move.
    endContinuous();
    // Follow-up — a discarded press owes no final; the wire is free again. Before
    // the FSM edge, which is what the recovery sweep's resume listens to.
    articles.attempts.releaseDiscardFence();
    articles.attempts.liveSettled();
    // FIRST, before anything can come back: this latches
    // `fsm.utteranceCancelled`, and ptt_inbound.dart drops every transcript
    // frame this utterance still owes (whole argument there).
    fsm.onPttCancel();
    // 🔴 CARD LS-4 / OWNER RULING O-5 — THE ONE CALL SITE THAT TOMBSTONES.
    // Naming the reason is what writes it (see `fenceAndStop`'s doc): audio
    // that already reached the disk during an outage is KEPT and is never fed
    // back on its own. Before this argument existed, `BackfillRunner` picked
    // those bytes up on the next recovery edge and minted a row from a sentence
    // the user had swiped away (§A12 P1-5, the live defect this closes).
    audio.fenceAndStop(reason: JournalInterrupt.cancelled);
    _stopHeartbeat();
    segments.clear();
    // `discard` tells the server to bin these seconds instead of finalising and
    // billing them. NOT relied on — an older relay strips it, see the guard.
    _safeEmit(FlowMicEvents.audioStop, const <String, Object?>{'discard': true});
  }
}
