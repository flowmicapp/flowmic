// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (heartbeat; network change → rejoin)
//
// DN-1 — the redial loop behind a rebuild. Before it, a rebuild dialed ONCE: the
// shell emptied the slot, `ensure_dialed` tried, and a dial that failed because
// the new network was not up yet (`channel_session::connect_socket`'s `Err` arm)
// left the slot empty with nothing left to try again. That is "offline for good".
//
// The loop: dial at once; on failure wait 1 s, doubling to 30 s; a network
// change (or a route coming back) resets the wait to the start; with no route at
// all it does not dial and dials as soon as there is one; two dials are at least
// 3 s apart unless the first failed at once. It ends when the slot is filled or
// the channel is no longer wanted (offline switch, no usable Cloud Key).
//
// It is per channel and process-wide, because the slot it fills is: a rebuild
// asked for while one is already running joins it instead of starting a second.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::forensic;
use crate::socket::channel::Channel;
use crate::socket::net_watch::{self, NetChange, NetSample};

pub const DELAY_MIN: Duration = Duration::from_secs(1);
pub const DELAY_MAX: Duration = Duration::from_secs(30);
/// Two dials are at least this far apart…
pub const MIN_GAP: Duration = Duration::from_secs(3);
/// …unless the first one failed within this long (no route, refused).
pub const FAILED_AT_ONCE: Duration = Duration::from_secs(1);
/// Network changes this close together count as one.
pub const COALESCE: Duration = Duration::from_secs(2);
/// DN-3 ⑤ — a session counts as a success, and resets the wait, only after it was
/// acked by the relay (registered) and then stayed up this long. Longer than the
/// slowest way a dead session is found (`link_probe`: a probe every 25 s, then two
/// 5 s answer windows, about 35 s), so a relay that accepts and then drops, or goes
/// silent after the handshake, never counts. The price: a real outage within the
/// first minute of a good session waits on the back-off (at most 30 s) instead of
/// dialing at once.
pub const STABLE_FOR: Duration = Duration::from_secs(60);
/// How long one dial may take before the loop stops waiting for its outcome.
const DIAL_OUTCOME_WAIT: Duration = Duration::from_secs(60);
/// How often the loop looks at the network while it waits.
const LOOK_EVERY: Duration = Duration::from_secs(1);
/// Spread waits by +/-20% so clients recovering from a relay restart do not redial together.
pub const JITTER_FRACTION: f64 = 0.20;

pub(super) fn apply_jitter(base: Duration, unit: f64) -> Duration {
    let clamped = unit.clamp(0.0, 1.0);
    let factor = 1.0 + (clamped * 2.0 - 1.0) * JITTER_FRACTION;
    Duration::from_secs_f64((base.as_secs_f64() * factor).max(0.0))
}

/// The wait between dials. Pure: every input is passed in.
#[derive(Debug, Clone)]
pub struct RedialPolicy {
    delay: Duration,
    next_at: Option<Instant>,
    last_dial: Option<Instant>,
    last_failed_at_once: bool,
    last_change: Option<Instant>,
}

impl Default for RedialPolicy {
    fn default() -> Self {
        Self { delay: DELAY_MIN, next_at: None, last_dial: None, last_failed_at_once: false, last_change: None }
    }
}

impl RedialPolicy {
    /// May a dial start now?
    pub fn due(&self, now: Instant) -> bool {
        let waited = self.next_at.is_none_or(|t| now >= t);
        let spaced = self.last_dial.is_none_or(|t| self.last_failed_at_once || now.saturating_duration_since(t) >= MIN_GAP);
        waited && spaced
    }

    /// The earliest instant [`due`](Self::due) can turn true.
    pub fn due_at(&self, now: Instant) -> Instant {
        let mut at = self.next_at.unwrap_or(now).max(now);
        if let (Some(t), false) = (self.last_dial, self.last_failed_at_once) {
            at = at.max(t + MIN_GAP);
        }
        at
    }

    pub fn on_dial(&mut self, now: Instant) {
        self.last_dial = Some(now);
        self.last_failed_at_once = false;
    }

    fn schedule_wait(&mut self, now: Instant, jitter_unit: f64) -> Duration {
        let wait = apply_jitter(self.delay, jitter_unit);
        self.next_at = Some(now + wait);
        self.delay = (self.delay * 2).min(DELAY_MAX);
        wait
    }

    /// A dial failed after `took`. Returns the jittered wait before the next one.
    pub fn on_failure(&mut self, now: Instant, took: Duration) -> Duration {
        self.on_failure_with_jitter(now, took, 0.5)
    }

    pub fn on_failure_with_jitter(&mut self, now: Instant, took: Duration, jitter_unit: f64) -> Duration {
        self.last_failed_at_once = took < FAILED_AT_ONCE;
        self.schedule_wait(now, jitter_unit)
    }

    /// DN-3 — a session lived at least [`STABLE_FOR`] before dropping: reset the
    /// ladder to rung 1 and schedule its first redial ~1 s + jitter so a relay restart
    /// does not trigger a herd at 0 ms.
    pub fn on_stable_loss(&mut self, now: Instant, jitter_unit: f64) -> Duration {
        self.delay = DELAY_MIN;
        self.schedule_wait(now, jitter_unit)
    }

    /// DN-3 ⑤ — a dial filled the slot. Not a success yet ([`STABLE_FOR`]): if that
    /// session is lost soon, the next dial waits like after a failure. Returns that
    /// jittered wait.
    pub fn on_filled(&mut self, now: Instant) -> Duration {
        self.on_filled_with_jitter(now, 0.5)
    }

    pub fn on_filled_with_jitter(&mut self, now: Instant, jitter_unit: f64) -> Duration {
        self.last_failed_at_once = false;
        self.schedule_wait(now, jitter_unit)
    }

    /// Reset delay to [`DELAY_MIN`] immediately when a fresh credential is stored.
    pub fn reset_due_now(&mut self) {
        self.delay = DELAY_MIN;
        self.next_at = None;
        self.last_dial = None;
        self.last_failed_at_once = false;
    }

    /// A network change. Returns false when it falls within [`COALESCE`] of the
    /// previous one (same change, already counted).
    pub fn on_change(&mut self, now: Instant) -> bool {
        if self.last_change.is_some_and(|t| now.saturating_duration_since(t) < COALESCE) {
            return false;
        }
        self.last_change = Some(now);
        self.delay = DELAY_MIN;
        self.next_at = None;
        true
    }
}

/// What a running loop needs from its owner. Blocking calls are fine: the loop
/// has its own thread.
pub struct RedialOps {
    /// Still worth dialing (not offline, a usable key for the cloud).
    pub wanted: Box<dyn Fn() -> bool + Send>,
    /// The slot already holds a session.
    pub filled: Box<dyn Fn() -> bool + Send>,
    /// The URL whose host decides "is there a route".
    pub url: Box<dyn Fn() -> Option<String> + Send>,
    /// One dial; `true` when it put a session in the slot.
    pub dial: Box<dyn Fn() -> bool + Send>,
}

#[derive(Default)]
struct ChannelState {
    running: bool,
    /// DN-3 ③: every `request`, joined or not. A loop ends only if none arrived
    /// since it last looked at its exit conditions (`finish`).
    asks: u64,
    policy: RedialPolicy,
    /// Set when a session was judged lost; read when the next one is acked.
    lost: Option<(Instant, String)>,
    /// DN-3 ⑤: when the current session was acked (`note_registered`).
    registered_at: Option<Instant>,
    outcome_gen: u64,
    /// Set by `reset_for_new_key` so aborting an old key's dial never charges the new key back-off.
    key_reset: bool,
}

struct Registry {
    /// Indexed by [`slot_of`]: one per channel.
    state: Mutex<[ChannelState; 2]>,
    outcome: Condvar,
}

fn registry() -> &'static Registry {
    static R: OnceLock<Registry> = OnceLock::new();
    R.get_or_init(|| Registry { state: Mutex::new(Default::default()), outcome: Condvar::new() })
}

fn slot_of(channel: Channel) -> usize {
    match channel {
        Channel::Lan => 0,
        Channel::Cloud => 1,
    }
}

fn with<T>(channel: Channel, f: impl FnOnce(&mut ChannelState) -> T) -> T {
    let mut g = registry().state.lock().unwrap_or_else(|p| p.into_inner());
    f(&mut g[slot_of(channel)])
}

/// The pump judged this channel's session lost. The first loss is kept until the
/// next session is acked, so "how long did the rejoin take" spans every rebuild.
pub fn note_lost(channel: Channel, why: &str) {
    with(channel, |s| {
        if s.lost.is_none() {
            s.lost = Some((Instant::now(), why.to_string()));
        }
    });
}

/// DN-3 ⑤ — a session on this channel was acked by the relay (the pump's ack edge).
pub fn note_registered(channel: Channel) {
    note_registered_at(channel, Instant::now());
}

pub(super) fn note_registered_at(channel: Channel, now: Instant) {
    with(channel, |s| s.registered_at = Some(now));
}

/// A session on this channel was acked: the time since the loss, and its cause.
pub fn take_lost(channel: Channel) -> Option<(Duration, String)> {
    with(channel, |s| s.lost.take()).map(|(t, why)| (t.elapsed(), why))
}

/// How often `wait_outcome` wakes on its own to re-check real channel state.
pub const OUTCOME_POLL_EVERY: Duration = Duration::from_secs(1);

/// Real-state judgement sampled by [`wait_outcome`] on notifications and periodic wakes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitVerdict {
    /// A usable session sits in the slot (success).
    Ready,
    /// Channel no longer wanted or key changed (stop this attempt at once).
    Stop,
    /// Nothing in flight and nothing pending (failed; move on with back-off).
    Failed,
    /// Dial or connect preparation still running; keep waiting.
    Pending,
}

/// Wake any [`wait_outcome`] waiter for `channel` so it re-inspects real state immediately.
pub fn note_outcome(channel: Channel) {
    with(channel, |s| {
        s.outcome_gen += 1;
    });
    registry().outcome.notify_all();
}

fn reset_channel_backoff(channel: Channel) {
    with(channel, |s| {
        s.policy.reset_due_now();
        s.registered_at = None;
        s.key_reset = true;
        s.outcome_gen += 1;
    });
    registry().outcome.notify_all();
}

/// Clear accumulated back-off on manual return online and wake any running loop.
pub fn reset_on_online(channel: Channel) {
    reset_channel_backoff(channel);
}

/// Clear accumulated back-off when a fresh cloud key is stored and wake any
/// waiting `wait_outcome` so the superseded key does not keep sleeping.
pub fn reset_for_new_key(channel: Channel) {
    reset_channel_backoff(channel);
}

/// The outcome counter before a dial, for [`wait_outcome`].
pub fn outcome_gen(channel: Channel) -> u64 {
    with(channel, |s| s.outcome_gen)
}

/// Block until `inspect()` resolves, woken immediately on [`note_outcome`] or at
/// least once every `poll_every`, bounded overall by `timeout`.
pub fn wait_outcome(
    channel: Channel,
    gen: u64,
    timeout: Duration,
    poll_every: Duration,
    mut inspect: impl FnMut() -> WaitVerdict,
) -> bool {
    let r = registry();
    let deadline = Instant::now() + timeout;
    let mut seen = gen;
    loop {
        match inspect() {
            WaitVerdict::Ready => return true,
            WaitVerdict::Stop | WaitVerdict::Failed => return false,
            WaitVerdict::Pending => {}
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return false;
        }
        let mut g = r.state.lock().unwrap_or_else(|p| p.into_inner());
        if g[slot_of(channel)].outcome_gen != seen {
            seen = g[slot_of(channel)].outcome_gen;
            continue;
        }
        let wait_for = left.min(poll_every);
        g = r.outcome.wait_timeout(g, wait_for).unwrap_or_else(|p| p.into_inner()).0;
        if g[slot_of(channel)].outcome_gen != seen {
            seen = g[slot_of(channel)].outcome_gen;
        }
    }
}

/// How long a loop's `dial` waits for [`note_outcome`].
pub fn dial_outcome_wait() -> Duration {
    DIAL_OUTCOME_WAIT
}

/// Start the loop for `channel`, or join the one already running. `kick` makes
/// a running loop dial again at once (counted as a network change); without it
/// joining changes nothing, which is what a failure of the loop's own dial needs.
pub fn request(channel: Channel, why: &str, kick: bool, ops: impl FnOnce() -> RedialOps) {
    request_with(channel, why, kick, ops, move |entry| {
        std::thread::Builder::new()
            .name(format!("flowmic-redial-{}", channel.tag()))
            .spawn(entry)
            .map(|_| ())
    });
}

pub(super) fn request_with<S>(
    channel: Channel,
    why: &str,
    kick: bool,
    ops: impl FnOnce() -> RedialOps,
    spawn: S,
) where
    S: FnOnce(Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
{
    let tag = channel.tag();
    if !begin(channel, kick, Instant::now()) {
        forensic::record("redial", &format!("{tag}: rebuild asked ({why}) — joins the loop already running"));
        return;
    }
    let claim = ClaimGuard(channel, true);
    forensic::record("redial", &format!("{tag}: rebuild loop started ({why})"));
    let ops = ops();
    match spawn(Box::new(move || supervise(channel, &ops, &RealEnv))) {
        Ok(()) => claim.disarm(),
        Err(e) => forensic::record(
            "redial",
            &format!("{tag}: rebuild loop thread NOT started ({e}) — channel unclaimed"),
        ),
    }
}

/// Clears `running` if `ops()` panics or spawning the loop thread fails before it starts.
struct ClaimGuard(Channel, bool);

impl ClaimGuard {
    fn disarm(mut self) {
        self.1 = false;
    }
}

impl Drop for ClaimGuard {
    fn drop(&mut self) {
        if self.1 {
            with(self.0, |s| s.running = false);
        }
    }
}

/// DN-3 ④ — the loop thread's body. A panic inside the loop (in practice: in one
/// of the owner's ops) used to end the thread with `running` still true, so every
/// later `request` joined a loop that did not exist and the channel was never
/// dialed again until a restart. Now the panic is caught, counted as a failed dial
/// (the back-off lives in the registry, so it is kept and grows), and the loop
/// starts over; `running` stays true because the loop is still there.
pub(super) fn supervise(channel: Channel, ops: &RedialOps, env: &dyn LoopEnv) {
    // If anything below unwinds anyway, the channel is not left claimed.
    let _unclaim = Unclaim(channel);
    loop {
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run_in(channel, ops, env))) {
            Ok(()) => return,
            Err(_) => {
                let now = env.now();
                let wait = with(channel, |s| {
                    s.policy.on_dial(now);
                    s.policy.on_failure_with_jitter(now, FAILED_AT_ONCE, env.jitter())
                });
                forensic::record(
                    "redial",
                    &format!("{}: loop panicked — started again, next dial in {} ms", channel.tag(), wait.as_millis()),
                );
                // Sleep here rather than relying on `run_in`'s due-time sleep: a panic
                // before `due_in` (in `wanted`/`filled`/`url`/`look`) would otherwise
                // immediately panic again without ever sleeping.
                env.sleep(wait);
            }
        }
    }
}

/// Clears `running` when the loop thread unwinds past `supervise`.
struct Unclaim(Channel);

impl Drop for Unclaim {
    fn drop(&mut self) {
        if std::thread::panicking() {
            with(self.0, |s| s.running = false);
        }
    }
}

/// Join the running loop or claim the right to start one, in one decision under
/// the registry lock; `true` = the caller starts it. Pairs with [`finish`].
pub(super) fn begin(channel: Channel, kick: bool, now: Instant) -> bool {
    begin_with(channel, kick, now, RealEnv.jitter())
}

pub(super) fn begin_with(channel: Channel, kick: bool, now: Instant, jitter_unit: f64) -> bool {
    with(channel, |s| {
        s.asks += 1;
        // DN-3 ⑤: the session before this rebuild proved itself (`>= STABLE_FOR`), so
        // reset to rung 1 (~1 s + jitter) even if the previous loop is still winding down.
        if s.registered_at.take().is_some_and(|t| now.saturating_duration_since(t) >= STABLE_FOR) {
            s.policy.on_stable_loss(now, jitter_unit);
        }
        if s.running {
            if kick {
                s.policy.on_change(now);
            }
            false
        } else {
            s.running = true;
            true
        }
    })
}

/// The requests counted so far, read before a loop looks at its exit conditions.
fn asks(channel: Channel) -> u64 {
    with(channel, |s| s.asks)
}

/// DN-3 ③ — a loop that found nothing left to do ends here, under the same lock
/// `begin` decides under. Before, `running` turned false only after `run`
/// returned, so a loss reported in between joined a loop that was already
/// ending, and nothing dialed for it. Now a `request` that arrived since `seen`
/// keeps the loop going for one more look (`false`); otherwise `running` is
/// cleared and the next `request` starts a new loop.
fn finish(channel: Channel, seen: u64) -> bool {
    with(channel, |s| {
        if s.asks != seen {
            return false;
        }
        s.running = false;
        true
    })
}

/// A stand-in target for "is there any route at all" when the relay's name does
/// not resolve: these addresses are never contacted, `connect` on UDP only asks
/// the routing table.
const ANY_ROUTE: [SocketAddr; 2] = [
    SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 1)), 9),
    SocketAddr::new(IpAddr::V6(Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)), 9),
];

/// Time, sleep and the network reading the loop uses: real in the app, virtual in
/// the drills (a 14 s dial must not take 14 s of test time).
pub(super) trait LoopEnv {
    fn now(&self) -> Instant;
    fn sleep(&self, d: Duration);
    fn look(&self, url: Option<String>, cached: &mut Option<SocketAddr>) -> NetSample;
    /// Uniform value in `[0.0, 1.0]` used for wait jitter; injectable for tests.
    fn jitter(&self) -> f64;
}

struct RealEnv;

impl LoopEnv for RealEnv {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, d: Duration) {
        std::thread::sleep(d);
    }
    fn look(&self, url: Option<String>, cached: &mut Option<SocketAddr>) -> NetSample {
        look(url, cached)
    }
    fn jitter(&self) -> f64 {
        let bits = (uuid::Uuid::new_v4().as_u128() & 0xFFFF_FFFF) as u32;
        (bits as f64) / (u32::MAX as f64 + 1.0)
    }
}

/// DN-3: a baseline sample moved forward by the time spent inside our own dial
/// or `look`. The next comparison then covers only time spent outside our own
/// work, so a slow dial or slow DNS lookup is not a stall (`net_watch::judge`'s
/// 13 s), while an address change or sleep (wall clock ahead of monotonic) is still seen.
pub(super) fn past_the_dial(before: &NetSample, took: Duration) -> NetSample {
    NetSample { mono: before.mono + took, wall: before.wall + took, ..before.clone() }
}

fn look(url: Option<String>, cached: &mut Option<SocketAddr>) -> NetSample {
    if cached.is_none() {
        *cached = url.as_deref().and_then(net_watch::resolve_target);
    }
    let target = cached.or_else(|| ANY_ROUTE.into_iter().find(|t| net_watch::route_source(*t).is_some()));
    net_watch::sample(target)
}

fn sample_look(
    ops: &RedialOps,
    env: &dyn LoopEnv,
    cached_url: &mut Option<String>,
    target: &mut Option<SocketAddr>,
) -> NetSample {
    let url = (ops.url)();
    if url != *cached_url {
        *target = None;
        *cached_url = url.clone();
    }
    env.look(url, target)
}

#[cfg(test)]
fn run(channel: Channel, ops: &RedialOps) {
    run_in(channel, ops, &RealEnv);
}

pub(super) fn run_in(channel: Channel, ops: &RedialOps, env: &dyn LoopEnv) {
    let tag = channel.tag();
    let mut target = None;
    let mut cached_url = None;
    let mut last = sample_look(ops, env, &mut cached_url, &mut target);
    let mut said_no_route = false;
    let mut attempt = 0u32;
    // Look again right after a dial: a change during it should not wait a second.
    let mut just_dialed = false;
    loop {
        let seen = asks(channel);
        if !(ops.wanted)() {
            if finish(channel, seen) {
                forensic::record("redial", &format!("{tag}: loop ends — channel no longer wanted"));
                return;
            }
            continue;
        }
        if (ops.filled)() {
            if finish(channel, seen) {
                forensic::record("redial", &format!("{tag}: loop ends — the slot holds a session"));
                return;
            }
            continue;
        }
        let mut now = env.now();
        if std::mem::take(&mut just_dialed) || now.saturating_duration_since(last.mono) >= LOOK_EVERY {
            let cur = sample_look(ops, env, &mut cached_url, &mut target);
            let look_took = env.now().saturating_duration_since(now);
            let baseline = past_the_dial(&last, look_took);
            now = env.now();
            let change = net_watch::judge(&baseline, &cur, None);
            if !matches!(change, NetChange::Unchanged | NetChange::RouteLost) && with(channel, |s| s.policy.on_change(now)) {
                crate::socket::dial_slot::DialSlots::global().on_network_change(channel);
                forensic::record("redial", &format!("{tag}: network change while redialing — {} — wait reset", change.describe()));
                target = None;
            }
            last = cur;
        }
        if last.route_src.is_none() {
            if !said_no_route {
                forensic::record("redial", &format!("{tag}: no route to the relay — not dialing until there is one"));
                said_no_route = true;
            }
            env.sleep(LOOK_EVERY);
            continue;
        }
        said_no_route = false;
        let due_in = with(channel, |s| s.policy.due_at(now)).saturating_duration_since(now);
        if !due_in.is_zero() {
            env.sleep(due_in.min(LOOK_EVERY));
            continue;
        }
        attempt += 1;
        with(channel, |s| {
            s.policy.on_dial(now);
            s.registered_at = None;
            s.key_reset = false;
        });
        forensic::record("redial", &format!("{tag}: dialing (attempt {attempt}, route via {:?})", last.route_src));
        let ok = (ops.dial)();
        let took = env.now().saturating_duration_since(now);
        last = past_the_dial(&last, took);
        just_dialed = true;
        if ok {
            let wait = with(channel, |s| s.policy.on_filled_with_jitter(env.now(), env.jitter()));
            forensic::record(
                "redial",
                &format!(
                    "{tag}: dial {attempt} put a session in the slot after {} ms — if it is lost within {} s of its ack, the next dial waits {} ms",
                    took.as_millis(),
                    STABLE_FOR.as_secs(),
                    wait.as_millis()
                ),
            );
            // The loop ends at the top, through `finish`.
            continue;
        }
        let reset_by_new_key = with(channel, |s| {
            if std::mem::take(&mut s.key_reset) {
                s.policy.reset_due_now();
                true
            } else {
                false
            }
        });
        if reset_by_new_key {
            target = None;
            cached_url = None;
            forensic::record("redial", &format!("{tag}: dial {attempt} superseded by new key — retrying immediately"));
            continue;
        }
        let wait = with(channel, |s| s.policy.on_failure_with_jitter(env.now(), took, env.jitter()));
        forensic::record(
            "redial",
            &format!("{tag}: dial {attempt} failed after {} ms — next in {} ms unless the network changes", took.as_millis(), wait.as_millis()),
        );
    }
}

/// Drills only: forget a channel's loop state.
#[cfg(test)]
pub(super) fn reset_for_test(channel: Channel) {
    with(channel, |s| *s = ChannelState::default());
}

/// Drills only: serialize unit tests that mutate the global redial registry.
#[cfg(test)]
pub(crate) fn registry_test_guard() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    let g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
    reset_for_test(Channel::Lan);
    reset_for_test(Channel::Cloud);
    g
}

#[cfg(test)]
#[path = "redial_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "redial_loop_tests.rs"]
mod loop_tests;
