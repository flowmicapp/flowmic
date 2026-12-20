// Part of ptt_session.dart — session teardown.
//
// ── WHY THIS SPLIT ───────────────────────────────────────────────────────
// Same reason as ptt_wire_keepalive.dart / ptt_capture_pump.dart: ptt_session
// .dart sat at 799 of the 800-line cap (`verify/lint/file-size.mjs` SRC_MAX),
// and IT-10 must add `scope.dispose()` plus an ordering comment that cannot
// fit without deleting evidence elsewhere. Behaviour moves; fields stay.
//
// 🔴 DIFF DISCIPLINE: the body below is the previous `dispose()` moved
// character-for-character, plus the IT-10 `scope.dispose()` block (marked)
// and the SEG-2 `_linkLossSub` cancellation (marked).
// **Any other difference in the diff is a bug.**

part of 'ptt_session.dart';

extension PttSessionDispose on PttSession {
  Future<void> _disposeRouted() async {
    timings.dispose();
    _stopHeartbeat();
    // CR-9 (C8, exit 5 of 5): a live ceiling timer would outlive this object
    // and reach back into a session being torn down; a wake lock would simply
    // never come off.
    endContinuous();
    // CR-7 — the scribe is deliberately NOT part of endContinuous (see it), so
    // the LAST exit closes it by name. Nothing can mint a row after this.
    articles.attempts.disposeDiscardFence();
    articles.end();
    await _statusSub?.cancel();
    await _incomingSub?.cancel();
    await _chunkSub?.cancel();
    await _faultSub?.cancel();
    await _linkLossSub?.cancel(); // SEG-2: the dead-recording edge watcher.
    await _recorderStateSub?.cancel(); // D-1b: the capture-ended edge.
    // CR-3: before `audio.dispose()` below, because it holds a subscription to
    // the recorder's state stream.
    await continuous.dispose();
    await reconnect.stop();
    await audio.dispose();
    await fsm.dispose();
    await stt.dispose();
    await _injectResultCtl.close();
    await _controlKeyResultCtl.close();
    await _focusStateCtl.close();
    await _autoStoppedCtl.close();
    await _aiComposeCtl.close();
    await _refinedCtl.close();
    await _billingBudgetCtl.close();
    latestBudget.dispose(); // G-2c, the held half of the same frame
    paired.dispose();
    authValid.dispose();
    connectedDeviceName.dispose();
    _pcPresence.dispose();
    // 49-2/49-3: `_holdOut` holds a timer ⇒ without cancelling it, it would
    // outlive this session.
    _holdOut.cancel(); roomJoins.dispose(); ephemeralSession.dispose();
    _stopPresencePoll(); _pcBusy.dispose(); // G-15①
    micPermission.dispose(); // U2: the face notifier dies with its session.
    // P2-7 (2026-09-02 audit) — two more `ValueNotifier`s that outlived their
    // session, the same shape as `_pcBusy`/`roomJoins` above.
    // `capTimer.disarm()` and `screenWake.release()` are ALREADY covered —
    // `endContinuous()` at the top of this method calls both unconditionally,
    // and each is documented as safe to call when not armed/held — so they
    // are not repeated here; a second call would be a second author for the
    // same teardown fact. `serverChannel` and `releaseCooldown.tick` had no
    // caller anywhere in this class that disposed them.
    serverChannel.dispose();
    releaseCooldown.tick.dispose();
    captureStopped.dispose(); // D-1b, same shape as the two notifiers above.
    // NR-96-B/E1 — the engine chip's watchdog is a timer, the ticket a notifier.
    engineReconnect.dispose(); reconnectAckLost.dispose();
    // IT-10 / F2: SessionScope is a ChangeNotifier — without dispose it outlives
    // the session (third named leak of this shape; same as `_pcBusy` above).
    // Dispose LAST among the notifiers in this method: nothing below this line
    // notifies it. Order alone cannot cancel an in-flight `_widen`; that path
    // is NO-OP'd by SessionScope.dispose() so a late resume cannot
    // notifyListeners after disposed.
    scope.dispose();
  }
}
