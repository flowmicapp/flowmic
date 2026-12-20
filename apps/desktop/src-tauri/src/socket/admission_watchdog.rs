use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::Instant;

use super::{clear_owner, reconcile_holder_locked, Admission, Channel, Owner, OWNER_GRACE, WATCHDOG_INTERVAL};

impl Admission {
    /// B5 (owner report, 2026-08-20) — the OPERATOR said this phone is out
    /// (device page 断开 / 取消配对). Frees the capsule at that instant when the
    /// named phone is the holder, and returns it so the caller can put the WHY on
    /// the record. Not the holder ⇒ `None`, and nothing moves.
    ///
    /// THE DEFECT THIS CLOSES, measured on the owner's own machine (forensic +
    /// `server.log`, times UTC):
    ///
    /// ```text
    /// 21:58:41.796  pc:release-mobile revoke:false released:1   ← the user pressed 断开
    /// 21:58:48.830  REFUSING 51023543… — capsule held by e4c383cf…
    /// 21:59:05.975  REFUSING 51023543… — capsule held by e4c383cf…
    /// 21:59:11.812  pc:mobile-left e4c383cf…                    ← 30.0 s after the press
    /// ```
    ///
    /// For thirty seconds the PC **refused other phones on behalf of a phone it
    /// had already evicted**. `shell::release_mobile` told the SERVER and returned;
    /// the latch that actually decides admission was told nothing, and only learned
    /// through the round trip in `presence.rs` (`pc:mobile-left` → [`Self::left`]).
    ///
    /// 🔴 The module header above says ownership 「is released by a REMOTE event」
    /// and builds a watchdog for the case where that event never comes. This is the
    /// case it did NOT cover: a **local, authoritative, user-initiated** eviction
    /// that still waited for the network to agree. A watchdog shortens the worst
    /// case; it cannot make a decision arrive earlier than the decision itself.
    /// ⇒ The rule read one level stricter again: **when this process is the one
    /// deciding, it must not learn its own decision from a peer.**
    ///
    /// ⚠️ NO `channel` PARAMETER, and that is deliberate rather than sloppy.
    /// The two channels are two servers with two `mobile_pairings` tables and two
    /// id spaces (`lib/paired-mobiles.test.ts` pins exactly this: 「two tables, two
    /// ids — 断开/撤销 on one does nothing to the other」), so a `mobile_id`
    /// already names one row on one server. The caller cannot always supply the
    /// channel either: `shell::release_mobile`'s legacy branch (an untagged row)
    /// goes through `with_socket`, which is free to fall back to the OTHER slot, so
    /// the channel there would be a guess — and a wrong guess makes this a silent
    /// no-op that restores the thirty-second window this exists to close.
    pub fn released_by_operator(&self, mobile_id: &str) -> Option<Owner> {
        let mut g = self.lock();
        let is_holder = matches!(&g.owner, Some(o) if o.mobile_id == mobile_id);
        if is_holder {
            clear_owner(&mut g)
        } else {
            None
        }
    }

    /// B4 (iOS-2 §2-1, 2026-08-11) — release a holder that its OWN channel's
    /// APPLIED handshake roster disproves. Returns the evicted owner so the
    /// caller can put the WHY on the record (an ownership change with no trace
    /// is unexplainable in support).
    ///
    /// THE DEFECT THIS CLOSES (real iPad + Mac mini forensic): the cloud pump
    /// printed `mobiles=0` while the latch still answered `capsule held by
    /// 698f5fe3… on cloud`, so the iPad's LAN join was refused and every inject
    /// came back 「channel not primary」 — with NO second live phone anywhere.
    /// One process held two answers to 「云端房里有没有手机」("is there a phone in the cloud room"):
    ///   · the per-channel `Reconciler` set (reconcile.rs — the pump's
    ///     `mobiles=` count is its mirror), which an ack roster replaces
    ///     wholesale;
    ///   · this latch's `owner`, which until this method could ONLY be released
    ///     by the exact `pc:mobile-left` frame ([`Admission::left`]) or by the
    ///     link watchdog ([`Admission::tick`]).
    /// A left frame that fires while this side's socket is mid-reconnect is
    /// simply gone (socket.io replays nothing), and the link watchdog guards
    /// 「通道死了」("the channel is dead"), not 「房间空了」("the room is empty") — a healthy cloud socket over an empty room
    /// keeps reporting `connected=true` forever, so the latch stayed pinned to a
    /// phone that had already gone home. This method is the missing edge: the
    /// roster fact the desktop ALREADY holds, applied to the holder it already
    /// disproves.
    ///
    /// WHY EVENT-DRIVEN AND NOT A TIMER: the roster fact only ever changes on
    /// edges that all have call sites —
    ///   (a) a matching `pc:mobile-left` → [`Admission::left`] (pre-existing);
    ///   (b) an APPLIED ack roster → HERE, from the single roster funnel
    ///       (pairing.rs `apply_connected_mobiles`);
    ///   (c) `Reconciler::reset` on dead-token / auth:expired — deliberately NOT
    ///       wired here: losing our token says nothing about who is in the room.
    ///       On LAN the very next register ack's roster flows through (b); on
    ///       cloud the auth-failure hook drops the socket, whose ensuing silence
    ///       the link watchdog already converts into a release within
    ///       [`OWNER_GRACE`] (F8①).
    /// A timer would be a second clock guessing at a fact these edges carry.
    ///
    /// THE SERVER'S ~30 s MOBILE-DROP GRACE IS MIRRORED, NOT UNDERCUT. An
    /// APPLIED empty roster is not 「我们没听见那台手机」("we didn't hear from that phone") — it is the server's own
    /// `confirmedMobiles` answer (pc.handler.ts), which sys:pings every candidate
    /// and EVICTS the non-ponging ones from ITS store before answering. So this
    /// release can never run EARLIER than the server's own store eviction: a
    /// phone merely mid-flap produces NO roster event at all (the server defers
    /// `pc:mobile-left` through the grace and no ack leg runs), and a stale-empty
    /// snapshot racing a fresh join is stopped one layer up (the Suppressed arm
    /// of `apply_connected_mobiles` never calls here — JOINED_SUPPRESS). When the
    /// probe DOES evict a flapping phone, its comeback is a fresh presence to the
    /// server ⇒ a fresh `pc:mobile-joined` ⇒ [`Admission::join`] re-grants
    /// (fix-001 re-announces on every slot-take, so that edge is guaranteed).
    ///
    /// THE SINGLE-HOLDER RULE (owner 2026-08-11:「胶囊只许一台手机」, "the capsule
    /// only allows one phone") IS NOT
    /// WEAKENED: this only RELEASES on the server's confirmed evidence about the
    /// holder's OWN channel. It never grants, never writes an owner, and a holder
    /// on the OTHER channel is untouched — that channel's roster says nothing
    /// about it.
    ///
    /// The test is 「holder absent from the roster」, not 「roster empty」: the ack
    /// roster is a WHOLE-SET replace of confirmed-live phones on this channel
    /// (GA-26), so a roster naming only OTHER phones disproves the holder exactly
    /// as hard as an empty one does.
    pub fn reconcile_holder(&self, channel: Channel, ids: &[String]) -> Option<Owner> {
        let mut g = self.lock();
        reconcile_holder_locked(&mut g, channel, |holder| ids.iter().any(|id| id == holder))
    }

    /// F8① — a channel's pump REPORTING its own socket health. Pure bookkeeping: it
    /// decides nothing, returns nothing, and the caller is allowed to stop calling
    /// it at any moment (that is the whole point — see the module header). The
    /// decision it feeds is [`Admission::tick`].
    ///
    /// `now` is a parameter rather than a second `Instant::now()` inside so the
    /// tests can drive a whole session's timeline without sleeping through it.
    pub fn observe_link(&self, channel: Channel, connected: bool, now: Instant) {
        self.lock().set_link(channel, connected, now);
    }

    /// The LOCAL watchdog's ENTIRE decision, and it takes NO channel argument on
    /// purpose: 「是谁的通道」("whose channel is it") is the latch's own business, and asking the caller to
    /// name it is what let the answer disappear along with a socket. Frees the
    /// capsule once the OWNING channel has failed to show itself alive for
    /// [`OWNER_GRACE`], and returns the owner it evicted so the caller can record it
    /// (an ownership change that leaves no trace is unexplainable in support).
    ///
    /// Called by [`Admission::ensure_watchdog`]'s thread in production. Pure in
    /// `now`, so the tests below drive it at synthetic instants.
    pub fn tick(&self, now: Instant) -> Option<Owner> {
        let mut g = self.lock();
        let channel = g.owner.as_ref()?.channel;
        if now.saturating_duration_since(g.quiet_since(channel, now)) < OWNER_GRACE {
            return None;
        }
        clear_owner(&mut g)
    }

    /// F8① — start the latch's OWN watchdog thread. Idempotent, and deliberately so:
    /// the one production caller is `shell::sidecar_ctl::admission_of`, which runs
    /// every time a session is dialled, so 「表在跑吗」("is the watchdog running") stops depending on any single
    /// one of those sessions still existing.
    ///
    /// The thread holds a [`Weak`], so it belongs to the LATCH's lifetime and to
    /// nothing else: it cannot be joined by a socket teardown (that was the defect),
    /// and it cannot keep a dead latch alive either — it returns the first time the
    /// upgrade fails.
    ///
    /// ⚠️ Not called by headless callers, and they need nothing: they pass
    /// `admission: None`, so there is no latch and no capsule to arbitrate.
    pub fn ensure_watchdog(latch: &Arc<Admission>) {
        if latch.watchdog_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let weak: Weak<Admission> = Arc::downgrade(latch);
        let spawned = std::thread::Builder::new()
            .name("flowmic-admission-watchdog".to_string())
            .spawn(move || loop {
                std::thread::sleep(WATCHDOG_INTERVAL);
                let Some(latch) = weak.upgrade() else { return };
                if let Some(evicted) = latch.tick(Instant::now()) {
                    crate::forensic::record(
                        "admission",
                        &format!(
                            "capsule freed by watchdog — {} on {} unreachable for {}s",
                            evicted.mobile_id,
                            evicted.channel.tag(),
                            OWNER_GRACE.as_secs()
                        ),
                    );
                }
            });
        if let Err(e) = spawned {
            // Fail loud, and leave the door open for the next session to retry —
            // a latch with no watchdog is the exact state F8① describes.
            latch.watchdog_started.store(false, Ordering::SeqCst);
            crate::forensic::record(
                "admission",
                &format!("FAILED to start the capsule watchdog thread ({e}) — the capsule can be held open by a dead channel until one starts"),
            );
        }
    }
}
