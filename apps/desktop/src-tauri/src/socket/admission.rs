// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (connection layer — dual channels always
//     resident: primary + presence background socket, a phone join on either
//     channel promotes it to primary)
//   docs/rebuild/02-FEATURE-INVENTORY.md L75 (PC dual-socket resident presence ✅)
//   docs/archive/strategy/2026-07-25-full-gap-audit/05-WAVE-F-OWNER-ROUND.md GA-28/GA-29
//   docs/decisions/2026-07-26-dual-channel-spec-misref.md
//   CLAUDE.md red line: no silent failure · a latch closed by a remote event must have a local watchdog
//
// WHO OWNS THE CAPSULE — the one place that can answer it.
//
// The desktop keeps BOTH channels resident (07 §6). Each channel talks to a
// DIFFERENT server (the LAN sidecar / the cloud relay) and those two servers
// cannot see each other: the relay has no idea whether a phone is in the room on
// someone's local sidecar, and vice versa. So the rule owner stated —
// 「胶囊窗口只允许有且只有一台手机连接」("the capsule window may only ever have
// exactly one phone connected") — is NOT enforceable server-side. This
// process is the only vantage point that sees both channels at once, which is
// why the latch lives here.
//
// Three properties this type exists to guarantee:
//
//   · ONE OWNER. The first phone to join takes the capsule; a second phone (on
//     EITHER channel) is REFUSED, and the refusal is returned to the caller so it
//     can be said out loud on the wire. Silently dropping the second phone's
//     frames would show it a session that is recording into nothing — the exact
//     silent failure the red line forbids.
//   · PRIMARY FOLLOWS THE OWNER. The owner's channel is primary (it carries the
//     runtime: stt fan-out, inject, the control keys). With no owner there is
//     nothing to derive it FROM, so it falls back to the handshake-ROSTER evidence
//     ([`Admission::observe_roster`]) and only then to the process's construction
//     default (LAN — see lib.rs). owner 2026-07-30 ② deleted the user-settable
//     「主通道」("primary channel") that used to sit there: primary was never a
//     preference, it is a
//     CONSEQUENCE of「哪台手机被准入」("which phone was admitted"), and the timeline (the one surface a user
//     could tell the difference on) no longer asks this question at all.
//   · A LOCAL WATCHDOG THAT IS THE LATCH'S OWN. Ownership is released by a REMOTE
//     event (pc:mobile-left). A dead relay never sends one, so [`Admission::tick`]
//     releases an owner whose own channel has not been heard from for
//     [`OWNER_GRACE`] — the latch can never be held open by a peer that stopped
//     talking.
//
//     🔴 F8① — WHERE THAT WATCHDOG MAY NOT LIVE, and it cost a whole-app restart to
//     learn. The eviction used to be a line INSIDE the pump loop
//     (`pump.rs`, `admission.tick(channel, connected, now)`), i.e. the clock that
//     expires the latch ran on the thread owned by the very socket the latch was
//     waiting for. A cloud auth failure tears that socket down
//     (`shell/cloud.rs` → `sidecar_ctl::drop_socket` → `set_socket(.., None)` →
//     `DesktopSocket::drop` → `disconnect()` joins the pump thread), so the last
//     thing the teardown did was DELETE THE ONLY CALLER THAT COULD EVER FREE THE
//     CAPSULE. The 30 s grace never elapsed, the phone that owned the machine could
//     not be evicted, and the same phone arriving over LAN was met with
//     `Verdict::Refused` forever. Only restarting the app cleared it.
//
//     ⇒ THE RULE, which is the repo's own catalogue entry (「远端事件闭合的 latch
//     必须有本地看门狗」, "a latch closed by a remote event must have a local
//     watchdog") read one level stricter: **a watchdog that only ticks while
//     the thing it guards is alive is not a watchdog.** So the two halves are split
//     and they are split by OWNERSHIP, not by politeness:
//       · a channel's pump REPORTS its own socket health ([`Admission::observe_link`])
//         — it decides nothing, and it is allowed to disappear;
//       · the latch DECIDES ([`Admission::tick`]), driven by its own thread
//         ([`Admission::ensure_watchdog`]) which outlives every session.
//     And the decision reads the reports as PERISHABLE ([`LINK_REPORT_TTL`]):
//     silence is not「一切正常」("everything is fine"), it is evidence that the reporter is gone. That is
//     what makes this shape unable to repeat the defect — a future teardown path
//     that forgets to say anything is exactly the case the latch already handles.
//
// Tauri-free, and the decision is a pure function of (state, now): every rule above
// is unit-testable without a socket, a window, or a server. The one thread this
// module spawns is a 15-line wrapper that does nothing but call `tick` on a timer.

use std::sync::atomic::AtomicBool;
#[cfg(test)]
std::thread_local! {
    static THREAD_LOCK_OPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::socket::reconcile::RoomSnapshot;
use crate::socket::Channel;

/// How long the owning channel may be disconnected before the capsule is freed.
/// Deliberately longer than the socket ladder's first retries (1s→30s backoff, so
/// a healthy blip returns well inside this) and shorter than a user's patience:
/// the point is that a phone whose PC-side channel died cannot keep the capsule
/// reserved forever.
pub const OWNER_GRACE: Duration = Duration::from_secs(30);

/// F8① — how long ONE liveness report from a channel's pump stays meaningful.
///
/// The pump reports every tick (500 ms) for as long as it exists, so 2 s is four
/// missed reports: comfortably past an ordinarily busy tick, and far short of
/// [`OWNER_GRACE`]. Past this window the latch stops believing the last thing it
/// was told and reads the channel as DOWN.
///
/// 🔴 This constant is the entire reason the fix cannot rot. Without it the latch
/// would be trusting a value whose freshness depends on a reporter it does not own,
/// so 「泵没了」("the pump is gone") and 「泵刚说一切正常」("the pump just said
/// everything is fine") would be the same state — which is precisely
/// how the capsule stayed reserved for a phone nobody could reach.
pub const LINK_REPORT_TTL: Duration = Duration::from_secs(2);

/// How often the latch's own watchdog thread re-evaluates. RESOLUTION ONLY: the
/// deadline is [`OWNER_GRACE`] and it is measured from the reports themselves, so
/// this number can change without moving a single user-visible behaviour.
const WATCHDOG_INTERVAL: Duration = Duration::from_secs(1);

/// Who holds the capsule right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Owner {
    pub channel: Channel,
    pub mobile_id: String,
}

/// The answer to「这台手机能不能用胶囊」("can this phone use the capsule").
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// This mobile owns the capsule (it just took it, or already held it).
    Granted,
    /// Someone else holds it. The caller MUST tell the refused phone — see the
    /// module header on why a silent drop is not an option.
    Refused { holder: Owner },
}

struct Inner {
    owner: Option<Owner>,
    /// Monotonic session id of the session that originally created `owner` (`None`
    /// if granted without a session, e.g. unit helpers). Used to distinguish an owner
    /// created by a rejected install from a pre-existing owner keeping grace.
    owner_session: Option<u64>,
    /// Which channel carries the runtime while NO phone owns the capsule.
    ///
    /// IMMUTABLE after construction, and deliberately so (owner 2026-07-30 ②): it
    /// used to be a user setting (`set_preferred`, the device page's channel
    /// select), i.e. a value the user was asked to choose that answered a question
    /// only the phones can answer. There is no phone to derive it from in this
    /// state, so it stays the process default and no UI pretends otherwise.
    no_owner_fallback: Channel,
    /// When this latch came into existence. Its ONLY use is the unreachable arm of
    /// [`Inner::quiet_since`] — see there for why the fallback leans toward freeing
    /// the capsule rather than holding it.
    born: Instant,
    /// F8① — the last thing each channel's pump said about its OWN socket, and WHEN
    /// it said it. `None` = that channel has never reported.
    ///
    /// The INSTANT is the load-bearing half. A bare bool would answer 「上次报告说什
    /// 么」("what did the last report say") and be silently reused as 「现在怎么样」
    /// ("how is it right now") — one value answering two
    /// questions, the repo's headline bug shape — and it is exactly that reuse that
    /// let a channel whose pump had been joined read as healthy forever.
    link_lan: Option<(bool, Instant)>,
    link_cloud: Option<(bool, Instant)>,
    /// Whether the resident usable session on `[Lan, Cloud]` last confirmed a non-empty room.
    roster_has_phones: [bool; 2],
    /// Live usability per channel ([Lan, Cloud]), synced from `Sessions` when active.
    /// Defaults to `[true, true]` for headless/unit callers that construct `Admission` alone.
    usable: [bool; 2],
    /// Currently resident session id per channel ([Lan, Cloud]).
    slot_sessions: [Option<u64>; 2],
}

/// What event is driving [`Admission::apply_room`].
#[derive(Debug, Clone, Copy)]
pub enum RoomTrigger<'a> {
    AckRoster,
    Joined(&'a str),
    Left(&'a str),
    Install,
}

/// Outcome returned by [`Admission::apply_room`] so callers can log and emit
/// `pc:release-mobile` outside the `Admission` lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomApplyOutcome {
    pub join_verdict: Option<Verdict>,
    pub busy_mobiles: Vec<String>,
    pub evicted: Option<Owner>,
    pub inferred: Option<Channel>,
}

impl Inner {
    fn link_of(&self, channel: Channel) -> Option<(bool, Instant)> {
        match channel {
            Channel::Lan => self.link_lan,
            Channel::Cloud => self.link_cloud,
        }
    }

    fn set_link(&mut self, channel: Channel, connected: bool, at: Instant) {
        match channel {
            Channel::Lan => self.link_lan = Some((connected, at)),
            Channel::Cloud => self.link_cloud = Some((connected, at)),
        }
    }

    /// 「这条通道从什么时候起就没动静了」("since when has this channel been quiet") — the ONE place that interprets a report, so
    /// no two readers can disagree about the same one.
    ///
    /// 🔴 F8① — this is derived ENTIRELY from the reports, never from the watchdog's
    /// own tick history. That is deliberate: an expiry that accumulated across ticks
    /// would answer differently depending on WHEN the watchdog started and HOW OFTEN
    /// it runs — i.e. the verdict would once again depend on somebody else's
    /// liveness, one level up from the defect this card closes.
    fn quiet_since(&self, channel: Channel, now: Instant) -> Instant {
        match self.link_of(channel) {
            // 「我连着」("I'm connected"), and then silence: it stopped counting when the report went
            // stale, not when we got round to looking.
            Some((true, at)) => at + LINK_REPORT_TTL,
            // It told us it was down. That is the ordinary reconnect blip, and the
            // grace runs from the moment it said so.
            Some((false, at)) => at,
            // Unreachable for an OWNER: `join` seeds a report from the join itself.
            // If that ever stops being true this leans toward FREEING the capsule
            // (a phone can always re-join) rather than holding a machine hostage on
            // the strength of never having heard anything — which is the exact
            // mistake F8① was.
            None => self.born.min(now),
        }
    }
}

fn slot_has_mobiles(g: &Inner, channel: Channel) -> bool {
    let i = channel_idx(channel);
    g.usable[i] && g.roster_has_phones[i]
}

fn inferred_from(g: &Inner) -> Option<Channel> {
    match (slot_has_mobiles(g, Channel::Lan), slot_has_mobiles(g, Channel::Cloud)) {
        (true, false) => Some(Channel::Lan),
        (false, true) => Some(Channel::Cloud),
        _ => None,
    }
}

fn clear_owner(g: &mut Inner) -> Option<Owner> {
    g.owner_session = None;
    g.owner.take()
}

fn join_locked(
    g: &mut Inner,
    channel: Channel,
    mobile_id: &str,
    session_id: Option<u64>,
) -> Verdict {
    match &g.owner {
        Some(o) if o.channel == channel && o.mobile_id == mobile_id => Verdict::Granted,
        Some(o) => Verdict::Refused { holder: o.clone() },
        None => {
            g.owner = Some(Owner { channel, mobile_id: mobile_id.to_string() });
            g.owner_session = session_id;
            // F8① — a phone arriving over this channel is first-hand evidence
            // that the channel is up RIGHT NOW, so seed the report with it.
            g.set_link(channel, true, Instant::now());
            Verdict::Granted
        }
    }
}

fn left_locked(g: &mut Inner, channel: Channel, mobile_id: &str) {
    let is_holder = matches!(&g.owner, Some(o) if o.channel == channel && o.mobile_id == mobile_id);
    if is_holder {
        clear_owner(g);
    }
}

fn reconcile_holder_locked(
    g: &mut Inner,
    channel: Channel,
    mut contains: impl FnMut(&str) -> bool,
) -> Option<Owner> {
    match &g.owner {
        Some(o) if o.channel == channel && !contains(&o.mobile_id) => clear_owner(g),
        _ => None,
    }
}

fn channel_idx(channel: Channel) -> usize {
    match channel {
        Channel::Lan => 0,
        Channel::Cloud => 1,
    }
}

fn other_channel(channel: Channel) -> Channel {
    match channel {
        Channel::Lan => Channel::Cloud,
        Channel::Cloud => Channel::Lan,
    }
}

/// The process-wide capsule-ownership latch. One instance is shared (Arc) by both
/// channel sessions; `None` in headless builds means「无闸门」("no gate"), which is exactly the
/// single-socket behaviour every existing test and the golden example already have.
pub struct Admission {
    inner: Mutex<Inner>,
    /// F8① — whether [`Admission::ensure_watchdog`] has already started this latch's
    /// thread. Outside the mutex because it is not part of the ownership decision.
    watchdog_started: AtomicBool,
}

impl Admission {
    /// `no_owner_fallback` is the channel [`Admission::primary`] answers with while
    /// there is neither an owner NOR roster evidence (lib.rs passes the LAN default).
    /// There is no setter — see [`Inner::no_owner_fallback`].
    pub fn new(no_owner_fallback: Channel) -> Self {
        Self {
            inner: Mutex::new(Inner {
                owner: None,
                owner_session: None,
                no_owner_fallback,
                born: Instant::now(),
                link_lan: None,
                link_cloud: None,
                roster_has_phones: [false, false],
                usable: [true, true],
                slot_sessions: [None, None],
            }),
            watchdog_started: AtomicBool::new(false),
        }
    }

    #[cfg(test)]
    pub fn lock_ops(&self) -> usize {
        THREAD_LOCK_OPS.with(std::cell::Cell::get)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        #[cfg(test)]
        THREAD_LOCK_OPS.with(|n| n.set(n.get().wrapping_add(1)));
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn apply_room_locked(
        g: &mut Inner,
        channel: Channel,
        session_id: Option<u64>,
        snap: &RoomSnapshot,
        trigger: RoomTrigger<'_>,
    ) -> RoomApplyOutcome {
        let i = channel_idx(channel);
        let mut evicted = None;
        if matches!(trigger, RoomTrigger::AckRoster)
            || (matches!(trigger, RoomTrigger::Install) && snap.roster_confirmed)
        {
            g.roster_has_phones[i] = !snap.ids.is_empty();
            evicted = reconcile_holder_locked(g, channel, |id| snap.ids.contains(id));
        } else if matches!(trigger, RoomTrigger::Left(_)) && snap.roster_confirmed && snap.ids.is_empty() {
            g.roster_has_phones[i] = false;
        }
        if matches!(trigger, RoomTrigger::Install)
            && matches!(&g.owner, Some(o) if o.channel == channel && snap.departed.contains(&o.mobile_id))
        {
            evicted = clear_owner(g).or(evicted);
        }
        let (join_verdict, busy_mobiles) = match trigger {
            RoomTrigger::Joined(id) => {
                let v = join_locked(g, channel, id, session_id);
                let busy = if matches!(v, Verdict::Refused { .. }) { vec![id.to_string()] } else { Vec::new() };
                (Some(v), busy)
            }
            RoomTrigger::Left(id) => {
                left_locked(g, channel, id);
                (None, Vec::new())
            }
            RoomTrigger::Install => {
                let mut last = None;
                let mut busy = Vec::new();
                for id in &snap.joined {
                    let v = join_locked(g, channel, id, session_id);
                    if matches!(v, Verdict::Refused { .. }) {
                        busy.push(id.clone());
                    }
                    last = Some(v);
                }
                (last, busy)
            }
            RoomTrigger::AckRoster => (None, Vec::new()),
        };
        let inferred = inferred_from(g);
        RoomApplyOutcome {
            join_verdict,
            busy_mobiles,
            evicted,
            inferred,
        }
    }

    /// Single evaluator for live presence/roster events AND `install` replay of a
    /// session's recorded room snapshot. When `session_id` is `Some(sid)`, only
    /// sessions currently occupying `channel`'s slot AND usable are evaluated.
    pub fn apply_room(
        &self,
        channel: Channel,
        session_id: Option<u64>,
        snap: &RoomSnapshot,
        trigger: RoomTrigger<'_>,
    ) -> Option<RoomApplyOutcome> {
        let mut g = self.lock();
        let i = channel_idx(channel);
        if let Some(sid) = session_id {
            if !g.usable[i] || g.slot_sessions[i] != Some(sid) {
                return None;
            }
        }
        Some(Self::apply_room_locked(&mut g, channel, session_id, snap, trigger))
    }

    /// Atomically install `channel`'s slot and evaluate its recorded `RoomSnapshot`
    /// under ONE `Admission` lock so no event from that session can interleave.
    pub fn install_slot(
        &self,
        channel: Channel,
        slots: [(Option<u64>, bool); 2],
        drop_prior_owner: bool,
        snap: &RoomSnapshot,
    ) -> Option<RoomApplyOutcome> {
        let mut g = self.lock();
        if drop_prior_owner {
            Self::apply_clear_channel(&mut g, channel, true, None);
        }
        Self::apply_sync_slots(&mut g, slots);
        let i = channel_idx(channel);
        if !g.usable[i] {
            return None;
        }
        let session_id = g.slot_sessions[i];
        Some(Self::apply_room_locked(
            &mut g,
            channel,
            session_id,
            snap,
            RoomTrigger::Install,
        ))
    }

    /// A phone joined `channel`'s room. Grants the capsule when it is free (or
    /// already this phone's), refuses otherwise.
    pub fn join(&self, channel: Channel, mobile_id: &str) -> Verdict {
        join_locked(&mut self.lock(), channel, mobile_id, None)
    }

    /// A phone left. Releases the capsule ONLY when the departing phone is the holder.
    pub fn left(&self, channel: Channel, mobile_id: &str) {
        left_locked(&mut self.lock(), channel, mobile_id);
    }

    /// RV-新C — a handshake ack's `connectedMobiles` roster, from the session on
    /// `channel` (pairing.rs `apply_connected_mobiles`, the single entry point).
    /// Returns the roster-derived channel afterwards, for the caller's forensic line.
    ///
    /// TWO QUESTIONS, AND WHY THE ROSTER MAY ANSWER ONLY ONE OF THEM.
    ///
    /// The roster answers 「这条通道的房间里现在有哪些手机」("which phones are
    /// currently in this channel's room"). [`Owner`] answers 「哪一台
    /// 手机在用这台电脑」("which phone is using this PC"). Those are different questions, and this method deliberately
    /// answers NEITHER with the other: it never writes `owner`. What it feeds is a
    /// THIRD question — 「哪条通道在带运行时」("which channel is carrying the
    /// runtime") ([`Admission::primary`]) — for which a
    /// roster is real evidence, because a phone can only be in a room it paired into
    /// on THIS machine, so a non-empty room on a channel means that channel has a
    /// phone talking to this PC.
    ///
    /// The defect this closes (RV-新C, a user-visible regression): `owner` can only
    /// be moved by `pc:mobile-joined` / `pc:mobile-left`, and a phone that is ALREADY
    /// in the room when the desktop restarts never sends a fresh join. So a pure-cloud
    /// user's whole session ran with no owner ⇒ `primary()` answered the construction
    /// default (LAN) ⇒ every inject came back `INJECT_NOT_PRIMARY` and the capsule
    /// never floated. It used to be masked by the stored「主通道」("primary channel") setting; deleting
    /// that setting (owner 2026-07-30 ②) uncovered it.
    ///
    /// THE DECIDING RULE, written down because a tie must not be resolved by
    /// whichever ack happened to land first:
    ///   · exactly ONE channel's last ack reported a non-empty room ⇒ that channel;
    ///   · BOTH did ⇒ `None`. Two rooms with phones in them do not distinguish which
    ///     one is driving this PC, and the honest answer to a question the evidence
    ///     cannot settle is the process default — i.e. exactly the pre-fix behaviour,
    ///     not a coin toss whose outcome the user would see in the HUD;
    ///   · NEITHER did ⇒ `None`, same fallback.
    /// The rule is a pure function of the two stored bits, so it is IDEMPOTENT and
    /// ORDER-INDEPENDENT: re-observing in the other sequence lands on the same answer.
    ///
    /// ABSENT ≠ EMPTY is upheld by NOT CALLING here at all: `apply_connected_mobiles`
    /// already returns before this when the server sent no roster field (RV-08), so a
    /// server too old to speak of rosters leaves both bits untouched. One semantic,
    /// one place — no second copy of that rule.
    ///
    /// STALENESS is bounded by construction rather than by bookkeeping: the evidence
    /// is only ever consulted while NO phone owns the capsule, and any phone that
    /// actually does something produces an owner (`join`), which outranks it. So the
    /// worst a stale bit can do is point `primary()` at the channel where a phone was
    /// most recently seen instead of at the construction default — with nothing
    /// injecting either way.
    pub fn observe_roster(&self, channel: Channel, ids: &[String]) -> Option<Channel> {
        let mut g = self.lock();
        g.roster_has_phones[channel_idx(channel)] = !ids.is_empty();
        inferred_from(&g)
    }

    pub fn inferred_channel(&self) -> Option<Channel> {
        inferred_from(&self.lock())
    }

    fn apply_clear_channel(
        g: &mut Inner,
        channel: Channel,
        drop_owner: bool,
        rejected_session: Option<u64>,
    ) {
        let i = channel_idx(channel);
        let made_by_rejected = rejected_session.is_some() && g.owner_session == rejected_session;
        let clear_link_and_owner = drop_owner || made_by_rejected;
        if clear_link_and_owner {
            match channel {
                Channel::Lan => g.link_lan = None,
                Channel::Cloud => g.link_cloud = None,
            }
        }
        g.roster_has_phones[i] = false;
        if clear_link_and_owner && matches!(&g.owner, Some(o) if o.channel == channel) {
            clear_owner(g);
        }
    }

    fn apply_sync_slots(g: &mut Inner, slots: [(Option<u64>, bool); 2]) {
        for (i, (sid, usable)) in slots.into_iter().enumerate() {
            if g.slot_sessions[i] != sid {
                g.roster_has_phones[i] = false;
            }
            g.slot_sessions[i] = sid;
            g.usable[i] = usable;
        }
    }

    /// Called when `channel` stops holding a usable session.
    pub fn clear_channel(&self, channel: Channel, drop_owner: bool) {
        let mut g = self.lock();
        Self::apply_clear_channel(&mut g, channel, drop_owner, None);
    }

    /// Sync live slot session ids and usability (`[Lan, Cloud]`).
    pub fn sync_slots(&self, slots: [(Option<u64>, bool); 2]) {
        let mut g = self.lock();
        Self::apply_sync_slots(&mut g, slots);
    }

    /// Sync slot usability and return the matching primary channel under one lock.
    pub fn sync_slots_and_primary(&self, slots: [(Option<u64>, bool); 2]) -> Channel {
        let mut g = self.lock();
        Self::apply_sync_slots(&mut g, slots);
        Self::primary_from(&g, [slots[0].1, slots[1].1])
    }

    /// Atomically sync emptied `[Lan, Cloud]` slots and clear `channel`'s roster/owner
    /// under a single `Admission` lock so no in-flight join can land between.
    pub fn leave_slot(
        &self,
        channel: Channel,
        slots: [(Option<u64>, bool); 2],
        drop_owner: bool,
    ) {
        let mut g = self.lock();
        Self::apply_sync_slots(&mut g, slots);
        Self::apply_clear_channel(&mut g, channel, drop_owner, None);
    }

    /// Atomically roll back a rejected install: keep any pre-existing owner's grace
    /// (`!drop_owner`), while removing an owner created by `rejected_session`.
    pub fn leave_slot_rejecting_install(
        &self,
        channel: Channel,
        slots: [(Option<u64>, bool); 2],
        drop_owner: bool,
        rejected_session: u64,
    ) {
        let mut g = self.lock();
        Self::apply_sync_slots(&mut g, slots);
        Self::apply_clear_channel(&mut g, channel, drop_owner, Some(rejected_session));
    }

    /// Mark `channel` unusable immediately if `session_id` is the session currently recorded there.
    pub fn mark_session_ended(&self, channel: Channel, session_id: u64) {
        let mut g = self.lock();
        let i = channel_idx(channel);
        if g.slot_sessions[i] == Some(session_id) {
            g.usable[i] = false;
        }
    }

    fn primary_from(g: &Inner, usable: [bool; 2]) -> Channel {
        let raw = g
            .owner
            .as_ref()
            .map(|o| o.channel)
            .or_else(|| inferred_from(g))
            .unwrap_or(g.no_owner_fallback);
        let idx = channel_idx(raw);
        if !usable[idx] && usable[1 - idx] {
            other_channel(raw)
        } else {
            raw
        }
    }

    /// The channel currently carrying the runtime, constrained to channels that
    /// currently hold a usable session when at least one does:
    ///   1. owner's channel (or peer if owner's channel is unusable while peer is usable);
    ///   2. roster-inferred channel;
    ///   3. construction fallback (`no_owner_fallback`).
    pub fn primary_for(&self, usable: [bool; 2]) -> Channel {
        let g = self.lock();
        Self::primary_from(&g, usable)
    }

    /// Same rule using the live slot usability synced into [`Admission`].
    pub fn primary(&self) -> Channel {
        let g = self.lock();
        Self::primary_from(&g, g.usable)
    }

    pub fn is_primary(&self, channel: Channel) -> bool {
        self.primary() == channel
    }

    /// Whether `channel` (and optionally `session_id`) holds an active usable
    /// primary session right now. Unlike [`Self::is_primary`], returns `false`
    /// when `channel`'s slot is empty, closing, or unusable (e.g. offline teardown).
    pub fn session_is_primary(&self, channel: Channel, session_id: Option<u64>) -> bool {
        let g = self.lock();
        let i = channel_idx(channel);
        if !g.usable[i] {
            return false;
        }
        if let Some(sid) = session_id {
            if g.slot_sessions[i] != Some(sid) {
                return false;
            }
        }
        Self::primary_from(&g, g.usable) == channel
    }

    pub fn owner(&self) -> Option<Owner> {
        self.lock().owner.clone()
    }
}

/// The order the two slots are consulted for an OUTBOUND verb: primary first,
/// then the other channel.
///
/// The fallback is deliberate. Primary is where the timeline and settings the user
/// is looking at live, so it goes first. But if that channel has no live socket
/// while the other one does, reporting failure would be false — there IS a working
/// connection. Only when BOTH are empty does the caller get the honest 「未连接」("not connected").
pub fn fallback_order(primary: Channel) -> [Channel; 2] {
    match primary {
        Channel::Lan => [Channel::Lan, Channel::Cloud],
        Channel::Cloud => [Channel::Cloud, Channel::Lan],
    }
}

// `row_op_channel` was DELETED in 0.2.27, and the finding it enforced is recorded
// here rather than in a function with no caller.
//
// RV-01: a verb that names a ROW must travel that row's OWN channel, never `primary`
// and never a fallback — `history:update` / `:delete` / `:inject` addressed a
// `transcript_history` row and the two channels are two servers with two of those
// tables, so borrowing the other socket asked a server to edit a row it had never
// heard of (`SETTINGS_SYNC_FAIL: no such entry`) while the desktop showed the row as
// edited (owner 2026-07-29:「提示成功，但仍然还在」("it showed success, but it's
// still there"), the same defect v0.2.7 fixed on
// `pc:release-mobile`). Those three verbs were its ONLY callers and they are retired
// with the server's transcript store (owner architecture ruling) — no id-addressed WIRE verb is
// left, so keeping the router would be a rule guarding nothing, which is exactly the
// façade shape this repo keeps paying for. `(channel, id)` remains a row's only
// ADDRESS in the frontend (`bridge::tag_channel`); what is gone is the routing.

#[path = "admission_watchdog.rs"]
mod watchdog;

// Tests split out at the 800-line file-size cap (B4 pushed this file over) —
// the `dedup_tests.rs`/`pairing_tests.rs` move. `super::*` there IS this module.
#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
