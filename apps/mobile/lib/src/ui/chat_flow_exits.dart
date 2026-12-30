// The two ways this screen LEAVES ITSELF, and the sentence each one owes the
// user on the way out.
//
// ── WHY THIS SPLIT ───────────────────────────────────────────────────────
// Same reason as chat_flow_composer.dart / chat_flow_entry_actions.dart /
// chat_flow_selection.dart: `chat_flow_page.dart` hit the 800-line cap
// (`verify/lint/file-size.mjs` SRC_MAX) when fix-001 added the second exit, and
// the repo's standing move at that cap is a STRUCTURAL SPLIT, never deleting
// the evidence in the comments (CLAUDE.md, 0.2.52: "structural splitting per
// this repo's established practice, not deleting evidence" — 按仓里成例做结构
// 拆分而不是删证据). Behaviour moves character-for-character; the latch
// FIELDS stay on the state (a `part` cannot add fields), and the page keeps a
// one-line delegator for each so every call site is where it was.
//
// 🔴 DIFF DISCIPLINE: both bodies below are the previous methods moved verbatim.
// **Any other difference in the diff is a bug.**
//
// ── WHY TWO OF THEM, AND WHY THEY MAY NEVER BE MERGED ────────────────────
// They answer different questions and produce different sentences:
//   · 「与电脑的连接断了」("the connection to the computer dropped") — the
//     link died under us (owner 2026-07-26 ②);
//   · 「这台电脑被别人用着」("this computer is being used by someone else") —
//     the link is FINE and we are simply not welcome (owner 2026-08-11 iron
//     rule: 「有且只能有一个手机连上来」 — "exactly one phone may be
//     connected, no more").
// Two facts, two latches, two sentences. Folding them into one flag would let
// whichever fired first silence the other — a user bounced for occupancy and
// then genuinely disconnected would be told nothing the second time. That is
// this repo's headline bug shape (one value answering two questions) applied
// to an exit.
//
// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.5d
//     (【retired 2026-08-11】— the banner this file's second exit replaced)
//   session/pc_busy.dart ([PcBusyTracker] — the bucketing rule, unchanged)

part of 'chat_flow_page.dart';

/// owner 2026-07-26 ②: the controller gave up on the link. Leave the
/// transcription page for the connections list and SAY WHY — an unexplained
/// navigation reads as the app losing its place.
///
/// 🔴 WHAT `sessionLost` MEANS CHANGED ON 2026-08-19 (owner ruling 4), and this
/// function did not. It used to mean 「10 秒断开」 ("ten seconds disconnected");
/// it now means 「重试预算花光了」 ("the retry budget is spent") — the page stays
/// through the ten seconds AND through `kLinkRetryBudget` dial
/// attempts, and only the last of those failing raises the flag. The exit is
/// unchanged because the exit was never the disputed part: what the owner
/// reported (0.3.9 handoff §7-6) was leaving too EARLY, with no machine still
/// trying, not leaving at all. The sentence it shows moved with the meaning —
/// see [AppStrings.sessionLostToast].
void _maybeLeaveOnSessionLostRouted(_ChatFlowPageState s) {
  if (!s.controller.sessionLost || s._sessionLostHandled) return;
  if (_exitMustDeferForWatchedLinkRouted(s)) return;
  // 🔴 D-1b — WHEN A PC-INITIATED RELEASE IS ALREADY LATCHED, IT OWNS THE
  // SENTENCE. Both exits are deferred while a microphone is open, so for the
  // first time they can come due on the SAME edge, and this one runs first.
  // Letting it win would say 「多次重连未成功」 about something a person did on
  // purpose — the precise confusion `_maybeLeaveOnPcReleasedRouted` was added
  // to remove, arriving through the deferral instead of through the clock.
  // Yielding cannot strand the user: the release exit is re-pulled by the same
  // capture-ended edge (`PcReleaseCooldown.repoll`), and once it has run its
  // latch is set so this one is free to proceed.
  // (2026-12-19: `ChatController.setFloatBubbleActive` can end deferral and
  // call `notifyUi` before the queued post-frame pop runs, so yielding after
  // either `_capsuleTakenHandled` or `_pcReleasedHandled` suppresses a spurious
  // `sessionLostToast`; neither strands anyone because both exits always
  // schedule `popUntil` when latching — lines 139–145 and 187–212 below.)
  if (s._capsuleTakenHandled ||
      s._pcReleasedHandled ||
      s.controller.session.releaseCooldown
          .isOnScreen(s.controller.session.scope.key)) {
    return;
  }
  s._sessionLostHandled = true;
  // owner 2026-09-17 — an ephemeral (site-demo) session never attempted a
  // reconnect, so 「repeated reconnect attempts failed」 would be a sentence
  // about something that did not happen (R11). It reaches this exit through
  // the same give-up (socket gone, or the demo page gone — chat_notices.dart
  // `onPcPresenceChangedRouted`), and leaves with its own sentence.
  final String sentence = s.controller.session.ephemeralSession.value
      ? s._strings.ephemeralSessionEnded
      : _computerRemovedPairingRouted(s)
      ? s._strings.pcReleasedRevokedNotice
      : s._strings.sessionLostToast;
  WidgetsBinding.instance.addPostFrameCallback((_) {
    if (!s.mounted) return;
    ScaffoldMessenger.of(s.context).showSnackBar(
      SnackBar(content: Text(sentence)),
    );
    Navigator.of(s.context).popUntil((Route<dynamic> r) => r.isFirst);
  });
}

/// NR-354 — the link is down for good because the server said, by name, that this
/// pairing is gone. 「Repeated reconnect attempts failed」 would then be about a
/// network that is fine. Same sentence as the live release with `revoked`, because
/// it is the same event heard late.
///
/// Not for the light-record row (`isCloudChannel`): no computer is involved there,
/// and its next tap signs it in again by itself (session/cloud_readmit.dart). Not
/// for an expired account login either, which also drops `authValid`.
bool _computerRemovedPairingRouted(_ChatFlowPageState s) {
  final PttSession session = s.controller.session;
  return !session.authValid.value &&
      !session.authWasExpired &&
      !session.isCloudChannel &&
      session.lastReconnectRefusal?.code == 'AUTH_TOKEN_INVALID';
}

/// 🔴 fix-001 / owner's 2026-08-11 iron rule — 「出现胶囊窗口的时候，**有且只能
/// 有一个手机连上来**」("when the capsule window appears, **exactly one phone,
/// no more, may be connected**"). The capsule is held by ANOTHER phone, so
/// this one may not sit on the transcription screen at all: leave for the
/// connections list and SAY WHY.
///
/// The FACT is read through [PttSession.pcBusyOnScreen], never the raw flag —
/// the same bucketing rule the retired banner used (G-20/RV-91: `ChatController`
/// is a singleton that outlives any one instance's screen), so a phone bounced
/// off machine A cannot yank the user out of machine B's screen.
///
/// The judgement itself is NOT made here and must not be: 「这台电脑被别人用着」
/// ("this computer is being used by someone else") has exactly one source of
/// truth, the server's named `PC_BUSY` on the `mobile:reconnect` ack
/// (`ptt_reconnect_ack.dart` `onRejected`). Inferring it from a delivery
/// failure instead — `INJECT_NOT_IN_ROOM` and friends have half a dozen other
/// causes — would eject the user on a plain outage.
///
/// ⚠️ This REPLACES `BannerIds.pcBusy` (15 册 §2.5d, retired 2026-08-11). The
/// banner said 「先记录，等对方退出再投」("record for now, deliver once the
/// other one leaves") and kept the user here; that is the behaviour owner
/// overruled. There is deliberately no banner left to fall back on — a screen
/// you are being removed from cannot also carry a persistent notice explaining
/// why you are staying.
///
/// ── HOW IT IS DRIVEN (both halves matter, and the page keeps only pointers) ──
/// · ON THE EDGE — `chat_flow_page.initState` registers this on the CONTROLLER,
///   which already forwards `session.pcBusyListenable` into its own notify
///   (`chat_transient_banner_timers.dart` wires `pcBusyListenable → notifyUi`).
///   So it rides the exact edge the retired banner rode; nothing new is polled.
/// · ON ENTRY — and it is ALSO called once directly from `initState`. The
///   refusal can already be true when this page is pushed (the phone was bounced
///   while the instance list was open), and a latch that only ever fires on a
///   CHANGE would miss precisely that case. That is the "pushed state with no
///   pull" (推送状态没有拉取) structural defect this repo has paid for
///   repeatedly (0.2.x wrap-up §4-A): a fact that can only be PUSHED is
///   invisible to anyone who arrives late.
void _maybeLeaveOnCapsuleTakenRouted(_ChatFlowPageState s) {
  if (s._capsuleTakenHandled) return;
  if (_exitWouldOrphanARecordingRouted(s)) return;
  if (!s.controller.session.pcBusyOnScreen(
    s.controller.session.connectedInstanceId,
  )) {
    return;
  }
  s._capsuleTakenHandled = true;
  WidgetsBinding.instance.addPostFrameCallback((_) {
    if (!s.mounted) return;
    ScaffoldMessenger.of(s.context).showSnackBar(
      SnackBar(content: Text(s._strings.capsuleTakenNotice)),
    );
    Navigator.of(s.context).popUntil((Route<dynamic> r) => r.isFirst);
  });
}

/// owner 2026-08-20 — the PC pressed 断开 (or 取消配对) on THIS phone. The third
/// exit, and the only one whose fact arrives as a NAMED EVENT rather than an
/// inference: the server says `mobile:released` immediately before it closes
/// the socket (`docs/decisions/2026-08-20-owner-pc-initiated-disconnect-is-terminal.md`).
///
/// 🔴 WHY NOT LET THE SESSION-LOST PATH HANDLE IT. Without this, the closed
/// socket walks into `_watchSessionLoss`: a 10-second window, then a retry
/// budget the ladder will never spend (the released handler stopped it), then
/// [AppStrings.sessionLostToast] —「多次重连未成功」. Ten seconds late, and a
/// SENTENCE ABOUT A NETWORK FAILURE for something a person did on purpose. The
/// whole point of the event is that the phone finally knows the difference; an
/// exit that then says the generic sentence would throw that knowledge away.
///
/// Rides [PcReleaseCooldown.tick] directly (registered in `initState`, plus the
/// one on-entry call — same pushed-state-needs-a-pull rule as the capsule-taken
/// exit above). Bucketed through [SessionScope.key], so a singleton controller
/// serving another machine's screen ignores it (RV-91).
///
/// The sentence splits on [PcReleaseCooldown.latchedRevoked] because the next
/// action splits: a disconnect is waited out ([ChatStrings.pcReleasedNotice],
/// with the server's own seconds), a revoke can only be re-paired
/// ([ChatStrings.pcReleasedRevokedNotice] — no countdown, nothing to count to).
void _maybeLeaveOnPcReleasedRouted(_ChatFlowPageState s) {
  if (s._pcReleasedHandled) return;
  final cooldown = s.controller.session.releaseCooldown;
  if (!cooldown.isOnScreen(s.controller.session.scope.key)) return;
  // Defect D-1b — deferred, not cancelled, and the latch is deliberately NOT
  // set. The re-pull is `PcReleaseCooldown.repoll()`, poked by the session when
  // the recorder closes; the latched scope key and the revoked bit are held by
  // the cooldown, so the sentence below is still the right one whenever it
  // finally runs. `latchedRemaining()` is re-read then too, so the 「N 秒」 is
  // the wait that is actually left rather than the one there was at the drop.
  if (_exitWouldOrphanARecordingRouted(s)) return;
  s._pcReleasedHandled = true;
  final bool revoked = cooldown.latchedRevoked;
  // ceil, floor 1: a wait of 900 ms must not render as 「0 秒后」 — a zero-second
  // wait the button then refuses would make the sentence a liar for one second.
  final int rawSecs = ((cooldown.latchedRemaining()?.inMilliseconds ?? 0) / 1000).ceil();
  final int secs = rawSecs < 1 ? 1 : rawSecs;
  WidgetsBinding.instance.addPostFrameCallback((_) {
    if (!s.mounted) return;
    ScaffoldMessenger.of(s.context).showSnackBar(
      SnackBar(
        content: Text(
          revoked
              ? s._strings.pcReleasedRevokedNotice
              : s._strings.pcReleasedNotice(secs),
        ),
      ),
    );
    Navigator.of(s.context).popUntil((Route<dynamic> r) => r.isFirst);
  });
  // 🔴 NOT redundant, and the line the first version shipped without.
  // `addPostFrameCallback` WAITS for a frame and schedules none itself — and
  // this exit's edge is the only one of the three that arrives from the SOCKET
  // (a ValueNotifier tick) rather than from a controller notify that rebuilds
  // widgets. Nothing here marks anything dirty, so on an idle page there is no
  // frame coming: the callback above would sit queued until something ELSE
  // animates — measured in the widget rig as an eject that only ran at
  // teardown, `mounted == false`, page still standing after three pumps. The
  // other two exits do not need this line because their edges inherently
  // schedule a build; this one must bring its own frame.
  WidgetsBinding.instance.scheduleFrame();
}

/// 🔴 DEFECT D-1 (round-four device drill, 2026-09-06) — AN EXIT MAY NOT LEAVE
/// A MICROPHONE BEHIND.
///
/// MEASURED: a 30-minute continuous recording, the network cut, and about 40
/// seconds later the page left by itself with 「多次重连未成功」. What the user
/// then had was the connections list, a Notes screen saying 「暂无记录」, an IDLE
/// 「长时间录音」 row — and a microphone that was still capturing to
/// `files/retained_audio/<article>.pcm` at 32,320 B/s. It ran 36 minutes and
/// only stopped because the drill stopped it. Nothing on any screen said it
/// existed, and nothing offered a stop.
/// (`.local/session-2026-09-06-durability-drill-r4/06-DEFECTS.md` D-1.)
///
/// ── WHY DEFERRED RATHER THAN CANCELLED ──────────────────────────────────────
///
/// Both sentences these exits carry are TRUE and the user should still get
/// them; what is wrong is the moment. So the latch is deliberately NOT set —
/// both callers are `ChatController` listeners and run again on every notify,
/// so the exit happens on the first notify after the recording ends, with its
/// snackbar intact. Latching here would turn "not yet" into "never".
///
/// ── ✅ THE THIRD EXIT IS COVERED TOO NOW (defect D-1b, 2026-09-06) ──────────
///
/// What stood here read: 「`_maybeLeaveOnPcReleasedRouted` below is NOT
/// guarded … a deferral there would have nothing to re-pull it … registered as
/// an open item rather than fixed with a latch nobody clears」. The diagnosis
/// was right and the conclusion was the missing half: the answer was to GIVE it
/// the second driver, not to leave a microphone reachable only through the
/// other two exits. `PttSession` now watches the recorder's own state stream
/// and pokes `PcReleaseCooldown.repoll()` when it closes, so that listener
/// re-runs exactly once per capture ending — one producer, both consumers
/// (the other is the reconnect ladder's deferred give-up,
/// `chat_link_watch.dart`).
///
/// 🔴 KEPT RATHER THAN DELETED because of what the paragraph got right: a
/// deferral is only as good as its re-pull, and 「defer it」 with no second edge
/// is a worse defect than the one being fixed. That test — 「what will run this
/// again?」 — is the one to apply to the next deferral, not this outcome.
///
/// ── HOW THE PC-RELEASE EXIT IS WIRED ────────────────────────────────────────
///
/// [_wirePcReleasedExitRouted] / [_unwirePcReleasedExitRouted] register the
/// callback on the cooldown's `tick` — still the single driver, now poked from
/// two places (the release event, and the session on a capture ending). They
/// are functions rather than two lines in `initState`/`dispose` because
/// `chat_flow_page.dart` sits one line under the 800-line cap, and a wiring
/// pair belongs next to the thing it wires.
///
/// The predicate itself is `PttSession.continuousStillCapturing` — the flag AND
/// the recorder, never the session state, because since CR-3 the session state
/// is precisely the thing that stops answering this question.
bool _exitWouldOrphanARecordingRouted(_ChatFlowPageState s) =>
    s.controller.session.continuousStillCapturing;

bool _exitMustDeferForWatchedLinkRouted(_ChatFlowPageState s) =>
    s.controller.isLinkWatched;

/// Registered from `chat_flow_page.initState`; see the paragraph above.
void _wirePcReleasedExitRouted(_ChatFlowPageState s) {
  s.controller.session.releaseCooldown.tick
      .addListener(s._maybeLeaveOnPcReleased);
}

/// Released from `chat_flow_page.dispose`, symmetric with the above.
void _unwirePcReleasedExitRouted(_ChatFlowPageState s) {
  s.controller.session.releaseCooldown.tick
      .removeListener(s._maybeLeaveOnPcReleased);
}
