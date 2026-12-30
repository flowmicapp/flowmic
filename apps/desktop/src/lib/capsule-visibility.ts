// WP-R2-2 capsule VISIBILITY FSM (07 §4 — the second orthogonal capsule state
// space; F-2374/2375/2359). Pure + time-injected. Cross-utterance persistent
// intent, distinct from the per-utterance FORM state (capsule-morph.ts).
//
//  persistent    — a paired phone is present in the room: the capsule stays
//                  surfaced (REDESIGN §5.2 L237 trigger moment for appearing (出现时机) = the phone is online and in a session (手机在线且处于会话中)).
//                  A phone joining surfaces it; ALL phones leaving retreats it.
//  talk_triggered — after a manual × (Dismiss) it hides to the tray and only
//                  surfaces for the moment of an utterance (audio:start = surfacing immediately (audio:start即浮现),
//                  not waiting for the first interim — F-2375); once the utterance
//                  settles (injected|cached|inject_failed; manual_pending doesn't count (manual_pending 不算) —
//                  INV-4) it retreats to the tray. Tray double-click → persistent.
//
// R6-C1 fix: the surface signal is PHONE PRESENCE (mobiles>0), NOT the desktop's
// own socket-to-sidecar `connected` (which is true from boot, before any phone is
// paired — the owner-screenshot (截图) bug where the capsule floated with no phone in the room).
//
// Session key (roomUuid) change → reset to persistent; same-session reconnect
// keeps the current mode; a Dismiss suppresses auto-surface for 3 s (F-2359).

//
// TWO RULE SETS SINCE 2026-12-30 (owner), chosen by a setting that is on by default.
// Everything above describes the setting switched OFF. Switched ON, the capsule is up
// exactly while [[CapsuleVisibility.up]] holds: somebody is speaking or waited for, a
// confirmation is still standing, or something was left to look at. The facts behind it
// are kept in both cases, so the setting can change at any moment.

import { SentencesInTheAir } from './sentences-in-the-air';

export type VisMode = 'persistent' | 'talk_triggered';

export const DISMISS_SUPPRESS_MS = 3000;

export class CapsuleVisibility {
  mode: VisMode = 'persistent';
  visible = false;
  private suppressUntil = 0;
  private room: string | null = null;
  private phonePresent = false;
  /** Between audio:start and the utterance settling. owner 2026-07-27: the
   *  capsule is not dismissible while it is transcribing — it is the ONLY place
   *  the words being typed into another app are visible, so letting a stray ×
   *  take it away mid-utterance loses the one view of what is happening. */
  private speaking = false;
  /** 卡 F1 — the phone is BACKGROUNDED (audio:pause) but still paired and still
   *  in the room. owner ruling ①: "the computer should consider the phone
   *  'paused' (still paired, just with the capsule collapsed)".
   *
   *  🔴 Why this is its OWN flag and not `phonePresent = false`: the phone-left
   *  path is the one that makes the device page say "no phone currently connected" and arms the
   *  reconnect logic. A user who switched windows has not left, so nothing
   *  presence-shaped may move. This flag ONLY suppresses auto-surfacing — the same
   *  shape as `suppressUntil`, and like it, an explicit user gesture (tray summon)
   *  still wins.
   *
   *  Every write is self-healing: a phone that really leaves, a phone that
   *  (re)joins, and an utterance starting all clear it, so a resume that never
   *  arrives can never strand the capsule off-screen. */
  private paused = false;

  // ── the capsule goes away once the text has landed (the setting) ──
  private autoHide = false;
  private readonly air = new SentencesInTheAir();
  /** Something to look at: a text that did not land, words that never got a result, or
   *  a capsule asked for in the tray. Until the ×, the next landing, or the phone leaving. */
  private kept = false;
  /** The confirmation on screen stands until then. */
  private confirmUntil = 0;
  /** A phone is in the room, or one just began to speak (that can overtake its own
   *  presence frame). Without one, nothing brings the capsule up. */
  private attended = false;

  private up(now: number): boolean {
    return this.air.busy() || this.kept || now < this.confirmUntil;
  }

  /** The one line that decides `visible` while the setting is on. */
  private decide(now: number): void {
    if (this.autoHide) this.visible = this.attended && !this.paused && this.up(now);
  }

  /** The setting was read or changed; it takes effect at once. */
  setAutoHide(on: boolean, now: number): void {
    if (on === this.autoHide) return;
    this.autoHide = on;
    this.mode = 'persistent'; // an earlier × belonged to the other rule set
    if (on) this.decide(now);
    else this.visible = this.attended && !this.paused;
  }

  hidesByItself(): boolean {
    return this.autoHide;
  }

  /** The wait is still open. The caller keeps the 6 s watchdog armed for as long as this
   *  holds, so it always ends. */
  awaitsMore(): boolean {
    return this.autoHide && this.air.busy();
  }

  /** From the drive loop: a confirmation ends by the clock alone. */
  onTick(now: number): void {
    this.decide(now);
  }

  onRelease(): void {
    this.air.release();
  }

  /** `stt:interim` / `stt:final`. Words of a recording already given up on bring the
   *  capsule back: something is being typed again. */
  onInterim(text: string, now: number): void {
    if (!this.attended) return;
    this.air.interim(text);
    this.decide(now);
  }

  onFinal(text: string, isSegment: boolean, now: number): void {
    if (!this.attended) return;
    this.air.final(text, isSegment);
    this.decide(now);
  }

  /** An `inject:result`. `texts` is what the delivery's own row reads; `null` for one that
   *  answers no sentence (a picture, an old text the PC holds back on purpose).
   *  `holdMs` is how long its confirmation stands. */
  onResult(r: { ok: boolean; texts: readonly string[] | null; holdMs: number }, now: number): void {
    const wasUp = this.up(now);
    const named = r.texts !== null && this.air.settle(r.texts);
    if (r.ok) this.onLanded(r.holdMs, now, wasUp);
    else if (wasUp || named) this.kept = true; // a guess may have hidden it before
    this.onSettled();
    this.decide(now);
  }

  /** A text landed: nothing is left to look at once `holdMs` is over. Also the capsule's
   *  own re-inject button, whose result never arrives as an `inject:result`. */
  onLanded(holdMs: number, now: number, wasUp = this.up(now)): void {
    this.kept = false;
    if (wasUp) this.confirmUntil = now + holdMs; // a landing never brings the capsule up
    this.decide(now);
  }

  /** The recording is void (`audio:stop {discard:true}`). */
  onDiscarded(now: number): void {
    this.air.discard();
    this.onSettled();
    this.decide(now);
  }

  /** The 6 s watchdog fired. */
  onStarved(now: number): void {
    if (this.air.giveUp()) this.kept = true;
    this.onSettled();
    this.decide(now);
  }

  /** A CONNECTION bridge event. `phonePresent` is `mobiles > 0` (R6-C1 — real
   *  phone presence, NOT the desktop's own socket state). A roomUuid change is a
   *  NEW session → reset to persistent (07 §4). A same-session reconnect keeps the
   *  current mode. In persistent mode the capsule tracks presence directly: a
   *  phone present surfaces it, an empty room retreats it back to the tray. */
  ///
  /// 🔴 `presenceEvent` (2026-08-26) — 「a join frame just arrived」, which the
  /// rising edge below CANNOT see and which nothing else can supply.
  ///
  /// The desktop's presence set is keyed by `mobile_id`, so a phone leaving the
  /// transcription page and coming back re-inserts an id that is already there:
  /// `phonePresent` was true before and is true after, so `arrived` is false and
  /// this method does nothing. Measured six times in one session on owner's
  /// machine 2026-08-26 — the capsule, retreated earlier by `audio:pause`, never
  /// came back until the socket really dropped. Trace:
  /// docs/archive/strategy/2026-08-26-0333-device-findings-three-defects.md.
  ///
  /// ⚠️ Deliberately a PARAMETER here rather than a new `onPhoneArrived()`
  /// method: 「should the capsule be on screen」 already has exactly one door,
  /// and a second entrance would be a second author of the same answer (RV-97).
  /// The caller supplies the fact; every rule below still decides.
  onConnection(phonePresent: boolean, roomUuid: string | null, presenceEvent = false, now = Date.now()): void {
    this.attended = phonePresent;
    if (roomUuid !== this.room) {
      this.kept = false; // a new session; what is being spoken has its own watchdog
      this.room = roomUuid;
      this.mode = 'persistent';
      this.suppressUntil = 0;
    }
    const arrived = phonePresent && (!this.phonePresent || presenceEvent);
    this.phonePresent = phonePresent;
    if (!phonePresent) {
      // lead review (主控人审) (R6-C1): NO phone in the room means there is nothing to show in
      // ANY mode — including a talk_triggered capsule surfaced by audio:start
      // whose utterance will never settle because the phone vanished mid-stream
      // (no inject:result ⇒ onSettled never fires ⇒ it would hang visible).
      this.visible = false;
      this.speaking = false; // nothing is transcribing; the × is live again
      this.paused = false; // 卡 F1: a phone that LEFT is no longer a paused one
      this.air.clear();
      this.kept = false;
      this.confirmUntil = 0;
      return;
    }
    if (arrived) {
      // owner 2026-07-27: "the phone side connects…the PC-side capsule window
      // must be forced to show". A phone
      // JOINING is the user picking this PC up again, so it outranks an earlier
      // Dismiss: persistent is restored and the suppression window is dropped.
      // Only the RISING edge does this — otherwise every routine presence tick
      // would resurrect a capsule the user just dismissed, and × would be dead.
      this.mode = 'persistent';
      this.suppressUntil = 0;
      this.paused = false; // 卡 F1: a fresh join is a fresh attendance
      this.visible = true;
    } else if (this.mode === 'persistent' && !this.paused) {
      // 卡 F1: `!this.paused` is load-bearing. CONNECTION frames keep arriving
      // while the phone is backgrounded (the 10s presence poll), and without this
      // gate each one would re-pop the capsule seconds after it collapsed.
      this.visible = true;
    }
    this.decide(now); // with the setting on, a phone being there is not a reason to show
  }

  /** audio:start fan-out (F-2375): surface immediately, not waiting for the first
   *  interim — UNLESS we are inside the post-Dismiss 3 s suppression (F-2359). In
   *  persistent mode we are already surfaced; this mainly re-surfaces a
   *  talk_triggered capsule for the utterance. */
  onAudioStart(now: number, mode = ''): void {
    this.attended = true;
    this.air.start(mode);
    this.confirmUntil = 0; // the morph ends the last confirmation here too
    this.speaking = true;
    // 卡 F1: an utterance is proof the phone is in the foreground, whatever we
    // last believed. Clearing here rather than suppressing means a lost
    // audio:resume degrades to「the capsule comes back on the next utterance」
    // instead of「the capsule never comes back」.
    this.paused = false;
    // owner 2026-07-27: "after pressing the speak button…must be forced to show". The 3 s post-Dismiss
    // suppression (F-2359) exists to stop a TRAILING event from re-popping a
    // capsule the user just closed; a fresh press is not a trailing event, it is
    // the user speaking — and speaking with no capsule is the one state where
    // the PC shows nothing at all about what is being typed into it.
    // `now` is kept on the signature (every caller passes it) but no longer
    // gates anything — the window it used to consult is closed outright.
    this.suppressUntil = Math.min(this.suppressUntil, now);
    this.visible = true;
  }

  /** The utterance settled (injected | cached | inject_failed — INV-4; a
   *  manual_pending is NOT settled). In talk_triggered mode the capsule retreats
   *  to the tray; in persistent mode it stays surfaced. */
  onSettled(): void {
    this.speaking = false; // idle again → the × is live
    if (this.mode === 'talk_triggered') {
      this.visible = false;
    }
  }

  /** Manual × (Dismiss): hide to the tray, switch to talk_triggered, and suppress
   *  auto-surface for 3 s so a trailing event does not immediately re-pop it.
   *
   *  owner 2026-07-27: "in the speaking/transcribing state it also cannot be
   *  closed; only in the idle state can it be manually closed" — refused
   *  mid-utterance. Returns whether it took effect so the caller
   *  can say so instead of swallowing the click (no silent failure). */
  onDismiss(now: number): boolean {
    if (this.isSpeaking()) return false;
    this.kept = false;
    this.confirmUntil = 0;
    this.mode = 'talk_triggered';
    this.visible = false;
    this.suppressUntil = now + DISMISS_SUPPRESS_MS;
    return true;
  }

  /** An utterance is in flight — the × is inert and the UI should show it as
   *  such rather than accept a click and do nothing. */
  isSpeaking(): boolean {
    return this.autoHide ? this.air.busy() : this.speaking;
  }

  /** 卡 F1 — `audio:pause` from the phone (the app went to background / the
   *  screen locked). owner ruling ①: the PC treats this as "paused", so the capsule
   *  RETREATS and nothing else moves.
   *
   *  🔴 Deliberately NOT `onConnection(false, …)`: that is "the phone left" — it clears
   *  presence, and downstream that is what makes the device page say
   *  "no phone currently connected" and arms the reconnect logic. Nothing here touches
   *  `phonePresent`, `room`, `mode` or `speaking`: a paused utterance is still an
   *  utterance (the × stays inert) and a paused phone still owns the capsule. */
  onPhonePaused(): void {
    this.paused = true;
    this.visible = false;
  }

  /** 卡 F1 — `audio:resume`: the phone is back in the foreground. Restores what
   *  the FSM's OWN rules say should be on screen rather than forcing `visible`:
   *  a capsule the user dismissed (talk_triggered, idle) must stay dismissed, and
   *  a room with no phone must stay empty. */
  onPhoneResumed(now = Date.now()): void {
    this.paused = false;
    this.visible = this.phonePresent && (this.mode === 'persistent' || this.speaking);
    this.decide(now);
  }

  /** Tray double-click / "show capsule" (显示胶囊) (summon): a user gesture to bring back a
   *  DISMISSED capsule mid-session. It restores persistent mode (so the ambient
   *  behaviour resumes) and clears the suppression, but it STILL honours the red
   *  line — the HUD only exists when a phone is on the active instance. owner
   *  2026-07-26: the tray summon must not pop a capsule for a PC with no phone
   *  (nothing to show). So it surfaces IFF a phone is present now; with none, it
   *  stays in the tray and the restored persistent mode surfaces it the moment a
   *  phone connects. */
  onTraySummon(): void {
    this.mode = 'persistent';
    this.suppressUntil = 0;
    this.visible = this.phonePresent;
    if (this.autoHide && this.phonePresent) {
      this.kept = true; // up until the next text lands
      this.paused = false; // a user's own click wins over a phone in the background
    }
  }

  isPhonePresent(): boolean {
    return this.phonePresent;
  }
}
