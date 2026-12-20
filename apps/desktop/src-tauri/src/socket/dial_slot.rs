// DN-3 ② — how one channel's connect runs: off the caller's thread, one at a time,
// with our own time limit, and never installed once it is no longer wanted.
//
// Before this, `shell::channel_session::connect_on_main` ran the whole connect on
// the main thread (`run_on_main_thread(connect_socket)`), and the connect waits for
// the transport with no limit of ours: `rust_engineio`'s websocket transport calls
// `tokio_tungstenite::connect_async` and blocks on it (registry copy,
// `rust_engineio-0.6.0/src/transports/websocket.rs`). Against a relay address that
// drops every packet that is the operating system's own SYN give-up, which a review
// measured at 135.9 s on Linux, and for all that time the window did not answer.
//
// What this file guarantees, per channel:
//   · the connect runs on a worker thread; the caller returns at once;
//   · the caller learns the outcome within `limit` (`Fail::TimedOut` after it);
//   · at most one attempt is in flight. A request that arrives meanwhile waits
//     (`Launch::Queued`) and is handed back when the attempt settles, newest wins;
//   · an attempt that timed out stops being current at once (`Attempt::is_current`),
//     so the `open` handler of a transport that still comes back late does not
//     register (`client::dial`'s `admit`), and the value it returns is dropped,
//     which closes it (`Dialed`'s `Drop`).
//
// What it cannot do: stop a thread that is blocked inside the library. That is why
// `reachable` exists: a TCP connect with our own timeout, run first, so an address
// that drops every packet fails inside the limit and leaves no thread behind. A
// relay that accepts the connection and then never answers still holds its worker
// until the operating system gives up on the read; `running` counts those.

use std::net::TcpStream;
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::forensic;
use crate::socket::channel::Channel;
use crate::socket::net_watch;

/// Our own upper limit for one connect, the same on every system (the systems' own
/// SYN give-up differs: about 21 s on Windows, 75 s on macOS, 127 s on Linux). A
/// healthy relay or sidecar connects in well under a second; 20 s leaves a slow
/// mobile link plenty and stays inside the redial loop's 60 s outcome wait
/// (`redial::RedialPolicy::DIAL_OUTCOME_WAIT`).
pub const CONNECT_LIMIT: Duration = Duration::from_secs(20);

/// The share of `CONNECT_LIMIT` the TCP pre-check may use, leaving the rest for the
/// websocket and socket.io handshakes.
pub const REACH_LIMIT: Duration = Duration::from_secs(10);

/// Maximum active connect worker threads per channel in normal operation.
pub const MAX_RUNNING: usize = 4;

/// Hard upper limit on total blocked/active connect worker threads per channel.
pub const MAX_TOTAL_WORKERS: usize = 12;

/// Cooldown distances past [`MAX_RUNNING`] before the next probe worker may start.
pub const COOLDOWN_STEPS: [Duration; 5] = [
    Duration::from_secs(3 * 60),
    Duration::from_secs(6 * 60),
    Duration::from_secs(12 * 60),
    Duration::from_secs(24 * 60),
    Duration::from_secs(30 * 60),
];

/// Asked by the `open` handler before it registers: is this dial still wanted?
pub use crate::socket::session_stop::Admit;

/// Whether a dial may overwrite a resident session on install.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum SlotMode {
    #[default]
    OnlyIfEmpty,
    Replace(u64),
}

/// Whether `mode` lets a new dial replace the current resident slot.
pub fn should_install_in_slot(mode: SlotMode, current_tag: u64, current_usable: bool) -> bool {
    !current_usable
        || match mode {
            SlotMode::OnlyIfEmpty => false,
            SlotMode::Replace(expected) => expected != 0 && current_tag == expected,
        }
}

/// Whether the `open` handler of `attempt_id` is still admitted into the slot:
/// already-resident own attempt (`install` ran before `open`) stays admitted; otherwise
/// `mode` must still accept installing (`open` ran before `install`).
pub fn slot_accepts_attempt(
    mode: SlotMode,
    attempt_id: u64,
    current_tag: u64,
    current_usable: bool,
) -> bool {
    (current_usable && attempt_id != 0 && current_tag == attempt_id)
        || should_install_in_slot(mode, current_tag, current_usable)
}

/// Unified `open` admission predicate for production (`channel_session::dial_off_main`)
/// and tests: once `attempt_id` is already resident in the slot (`tag == attempt_id`),
/// only slot usability and reconciler-wantedness (`installed_wanted`, i.e. online plus
/// wanted endpoint/account, never `latest` or exact token string) decide whether it
/// lives; otherwise slot mode and `not_yet_installed_ok` (`unwanted`) both apply.
pub fn attempt_admitted(
    read_slot: impl Fn() -> (u64, bool),
    mode: SlotMode,
    attempt_id: u64,
    installed_wanted: impl Fn() -> bool,
    not_yet_installed_ok: impl Fn() -> bool,
) -> bool {
    let (current_tag, current_usable) = read_slot();
    if attempt_id != 0 && current_tag == attempt_id {
        return current_usable && installed_wanted();
    }
    if !slot_accepts_attempt(mode, attempt_id, current_tag, current_usable) {
        return false;
    }
    if not_yet_installed_ok() {
        let (tag2, usable2) = read_slot();
        return slot_accepts_attempt(mode, attempt_id, tag2, usable2);
    }
    // If `install` placed THIS attempt in the slot while `not_yet_installed_ok` ran,
    // apply the already-installed rule so a concurrent `latest` bump or renewal keeps it.
    let (tag2, usable2) = read_slot();
    attempt_id != 0 && tag2 == attempt_id && usable2 && installed_wanted()
}

/// What to dial.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DialRequest {
    pub url: String,
    pub jwt: Option<String>,
    /// Stored endpoint (`CloudConfig.endpoint`) this dial targets (`None` for LAN).
    pub endpoint: Option<String>,
    pub mode: SlotMode,
}

#[derive(Default)]
struct Slot {
    /// The newest attempt id handed out (or retired by a time-out).
    latest: u64,
    /// The attempt that has not settled yet.
    in_flight: Option<u64>,
    /// The newest request that arrived while one was in flight.
    pending: Option<DialRequest>,
    /// Total active/blocked worker threads currently alive on this channel (`<= MAX_TOTAL_WORKERS`).
    workers: usize,
    /// Single cooldown step index once `workers >= MAX_RUNNING`; cleared when `workers < MAX_RUNNING`.
    cooldown_step: Option<usize>,
    /// Earliest instant the next periodic probe may start when `workers >= MAX_RUNNING`.
    next_probe_at: Option<Instant>,
    /// One immediate probe allowed by network change or new endpoint/key (never postpones `next_probe_at`).
    probe_now: bool,
    /// Prevents repeating identical throttle/cap log lines until state changes.
    limit_logged: bool,
}

impl Slot {
    fn clear_cooldown(&mut self) -> bool {
        let was_throttled = self.cooldown_step.is_some();
        self.cooldown_step = None;
        self.next_probe_at = None;
        self.probe_now = false;
        self.limit_logged = false;
        was_throttled
    }

    fn log_once(&mut self, msg: String) -> Option<String> {
        (!self.limit_logged).then(|| {
            self.limit_logged = true;
            msg
        })
    }

    fn advance_cooldown(&mut self, now: Instant, intervals: &[Duration; 5]) -> Duration {
        let max_step = intervals.len() - 1;
        let next_step = self.cooldown_step.map_or(0, |st| (st + 1).min(max_step));
        let wait = intervals[next_step];
        self.cooldown_step = Some(next_step);
        self.next_probe_at = Some(now + wait);
        self.limit_logged = false;
        wait
    }

    fn try_reserve_probe(
        &mut self,
        channel: Channel,
        now: Instant,
        intervals: &[Duration; 5],
    ) -> Result<Option<String>, Option<String>> {
        let max_step = intervals.len() - 1;
        let tag = channel.tag();
        if self.workers >= MAX_TOTAL_WORKERS {
            self.cooldown_step = Some(self.cooldown_step.unwrap_or(max_step).max(max_step));
            self.next_probe_at.get_or_insert(now + intervals[max_step]);
            let mins = intervals[max_step].as_secs() / 60;
            return Err(self.log_once(format!(
                "dial worker hard cap reached ({}/{MAX_TOTAL_WORKERS}, channel={tag}): wait old worker exit ({mins} min probes)",
                self.workers,
            )));
        }
        if self.workers < MAX_RUNNING {
            self.clear_cooldown();
            return Ok(None);
        }
        let due_now = self.next_probe_at.is_some_and(|due| now >= due);
        if std::mem::take(&mut self.probe_now) {
            if self.next_probe_at.is_none() || due_now {
                self.advance_cooldown(now, intervals);
            }
            self.limit_logged = false;
            return Ok(None);
        }
        if self.cooldown_step.is_some() {
            if !due_now {
                let wait_s = self.next_probe_at.map_or(0, |d| d.saturating_duration_since(now).as_secs());
                return Err(self.log_once(format!(
                    "dial worker cooldown active (live={}/{MAX_TOTAL_WORKERS}, channel={tag}): next probe in {wait_s} s",
                    self.workers,
                )));
            }
            let next_wait = self.advance_cooldown(now, intervals);
            return Ok(Some(format!(
                "launching dial cooldown probe (live={}/{MAX_TOTAL_WORKERS}, channel={tag}, next={} s)",
                self.workers + 1,
                next_wait.as_secs(),
            )));
        }
        let wait = intervals[0];
        self.cooldown_step = Some(0);
        self.next_probe_at = Some(now + wait);
        Err(self.log_once(format!(
            "dial worker limit reached ({}/{MAX_TOTAL_WORKERS}, channel={tag}): throttling past {MAX_RUNNING} (next in {} s)",
            self.workers,
            wait.as_secs(),
        )))
    }
}

/// The per-channel attempt registry. The app uses [`DialSlots::global`]; tests make
/// their own.
pub struct DialSlots {
    slots: Mutex<[Slot; 2]>,
    slow_intervals: [Duration; 5],
    clock: Arc<dyn Fn() -> Instant + Send + Sync>,
}

impl Default for DialSlots {
    fn default() -> Self {
        Self::build(COOLDOWN_STEPS, Arc::new(Instant::now))
    }
}

fn idx(channel: Channel) -> usize {
    if channel == Channel::Lan { 0 } else { 1 }
}

/// One connect attempt.
#[derive(Clone)]
pub struct Attempt {
    owner: Arc<DialSlots>,
    channel: Channel,
    id: u64,
    request: DialRequest,
}

impl Attempt {
    pub fn id(&self) -> u64 { self.id }
    pub fn channel(&self) -> Channel { self.channel }
    pub fn request(&self) -> &DialRequest { &self.request }

    /// No newer attempt started on this channel and this one did not time out.
    pub fn is_current(&self) -> bool {
        self.owner.lock()[idx(self.channel)].latest == self.id
    }
}

/// Why an attempt has no session.
#[derive(Debug)]
pub enum Fail {
    /// The connect returned an error.
    Refused(String),
    /// No answer within the limit.
    TimedOut,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Launch {
    Started,
    /// Another attempt is in flight; this request runs when it settles.
    Queued,
    /// No thread could be started; nothing is in flight.
    NotStarted,
    /// Per-channel worker limit ([`MAX_RUNNING`]) reached; counts as failed.
    WorkerLimit,
}

/// Handed to `land` with the outcome. Settling it frees the channel; dropping it
/// unsettled frees both `in_flight` and any orphaned `pending` request so `is_busy`
/// cannot remain wedged forever after a spawn/marshal failure or panic.
pub struct Landing {
    attempt: Attempt,
    settled: bool,
}

impl Landing {
    pub fn attempt(&self) -> &Attempt {
        &self.attempt
    }

    /// Free the channel and take the request that waited, if it still needs to run:
    /// one equal to what was just installed does not.
    pub fn settle(mut self, installed: bool) -> Option<DialRequest> {
        self.settled = true;
        let mut g = self.attempt.owner.lock();
        let s = &mut g[idx(self.attempt.channel)];
        if s.in_flight == Some(self.attempt.id) {
            s.in_flight = None;
        }
        let next = s.pending.take();
        if installed && next.as_ref() == Some(&self.attempt.request) {
            return None;
        }
        next
    }
}

impl Drop for Landing {
    fn drop(&mut self) {
        if !self.settled {
            let mut g = self.attempt.owner.lock();
            let s = &mut g[idx(self.attempt.channel)];
            if s.in_flight == Some(self.attempt.id) {
                s.in_flight = None;
                s.pending = None;
            }
        }
    }
}

/// Counts a worker thread while it lives (until `connect` returns).
struct Running {
    owner: Arc<DialSlots>,
    channel: Channel,
}

impl Drop for Running {
    fn drop(&mut self) {
        let i = idx(self.channel);
        let tag = self.channel.tag();
        let (cleared_cooldown, ended_at_cap) = {
            let mut g = self.owner.lock();
            let s = &mut g[i];
            let prev = s.workers;
            s.workers = s.workers.saturating_sub(1);
            let cleared = (s.workers < MAX_RUNNING && s.clear_cooldown()).then_some(s.workers);
            let cap_opened = (prev >= MAX_TOTAL_WORKERS && s.workers < MAX_TOTAL_WORKERS).then(|| {
                s.limit_logged = false;
                s.workers
            });
            (cleared, cap_opened)
        };
        if let Some(n) = cleared_cooldown {
            forensic::record("sidecar", &format!("dial worker cooldown cleared ({n}/{MAX_RUNNING}, channel={tag})"));
        } else if let Some(n) = ended_at_cap {
            forensic::record("sidecar", &format!("blocked dial worker ended below cap ({n}/{MAX_TOTAL_WORKERS}, channel={tag})"));
        }
    }
}

impl DialSlots {
    fn build(slow_intervals: [Duration; 5], clock: Arc<dyn Fn() -> Instant + Send + Sync>) -> Self {
        Self {
            slots: Mutex::new(Default::default()),
            slow_intervals,
            clock,
        }
    }

    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    #[cfg(test)]
    pub(super) fn with_slow_clock(
        slow_intervals: [Duration; 5],
        clock: Arc<dyn Fn() -> Instant + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self::build(slow_intervals, clock))
    }

    /// For integration drills that simulate hung workers with compressed cooldown intervals.
    pub fn with_slow_intervals(slow_intervals: [Duration; 5]) -> Arc<Self> {
        Arc::new(Self::build(slow_intervals, Arc::new(Instant::now)))
    }

    pub fn allow_probe_now(&self, channel: Channel, reason: &str) {
        let (was_throttled, total) = {
            let mut g = self.lock();
            let s = &mut g[idx(channel)];
            let was_throttled = s.cooldown_step.is_some() || s.workers >= MAX_RUNNING;
            if s.workers >= MAX_RUNNING {
                s.probe_now = true;
            }
            s.limit_logged = false;
            (was_throttled, s.workers)
        };
        if was_throttled {
            let tag = channel.tag();
            forensic::record("sidecar", &format!("allowing dial probe on {reason} (channel={tag}, live={total}/{MAX_TOTAL_WORKERS})"));
        }
    }

    /// Network changes allow one immediate probe on `channel` without postponing
    /// scheduled probes or lifting the 12-worker hard cap.
    pub fn on_network_change(&self, channel: Channel) {
        self.allow_probe_now(channel, "network change");
    }

    pub fn global() -> Arc<Self> {
        static GLOBAL: OnceLock<Arc<DialSlots>> = OnceLock::new();
        GLOBAL.get_or_init(DialSlots::new).clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, [Slot; 2]> {
        self.slots.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Whether an attempt on `channel` has not settled yet.
    pub fn in_flight(&self, channel: Channel) -> bool {
        self.lock()[idx(channel)].in_flight.is_some()
    }

    /// Whether a dial is currently in flight or queued on `channel`.
    pub fn is_busy(&self, channel: Channel) -> bool {
        let g = self.lock();
        let s = &g[idx(channel)];
        s.in_flight.is_some() || s.pending.is_some()
    }

    /// Active/blocked worker threads currently alive on `channel`.
    pub fn running(&self, channel: Channel) -> usize {
        self.lock()[idx(channel)].workers
    }

    /// Start `connect` on a worker unless an attempt is in flight or blocked-worker
    /// throttling refuses. `land` gets the outcome on a waiter thread (never the
    /// caller's) within `limit`. A value `connect` returns after the limit is
    /// dropped on the worker.
    pub fn launch<S, C, L>(
        self: &Arc<Self>,
        channel: Channel,
        request: DialRequest,
        limit: Duration,
        connect: C,
        land: L,
    ) -> Launch
    where
        S: Send + 'static,
        C: FnOnce(&Attempt) -> Result<S, String> + Send + 'static,
        L: FnOnce(Landing, Result<S, Fail>) + Send + 'static,
    {
        let i = idx(channel);
        let now = (self.clock)();
        let (attempt, running, log) = {
            let mut g = self.lock();
            let s = &mut g[i];
            if s.in_flight.is_some() {
                s.pending = Some(request);
                return Launch::Queued;
            }
            let log = match s.try_reserve_probe(channel, now, &self.slow_intervals) {
                Ok(msg) => msg,
                Err(msg) => {
                    drop(g);
                    if let Some(line) = msg {
                        forensic::record("sidecar", &line);
                    }
                    return Launch::WorkerLimit;
                }
            };
            s.latest += 1;
            s.in_flight = Some(s.latest);
            s.workers += 1;
            (
                Attempt { owner: self.clone(), channel, id: s.latest, request },
                Running { owner: self.clone(), channel },
                log,
            )
        };
        if let Some(line) = log {
            forensic::record("sidecar", &line);
        }
        let landing = Landing { attempt: attempt.clone(), settled: false };
        let waiter = std::thread::Builder::new()
            .name(format!("flowmic-dial-wait-{}", channel.tag()))
            .spawn(move || {
                let (tx, rx) = mpsc::channel();
                let for_worker = attempt.clone();
                let worker = std::thread::Builder::new()
                    .name(format!("flowmic-dial-{}", channel.tag()))
                    .spawn(move || {
                        let _running = running;
                        let res = connect(&for_worker);
                        // A receiver that gave up is gone: the value comes back here
                        // and is dropped, which closes a late transport.
                        let _ = tx.send(res);
                    });
                let outcome = match worker {
                    Err(e) => Err(Fail::Refused(format!("could not start the connect thread: {e}"))),
                    Ok(_) => match rx.recv_timeout(limit) {
                        Ok(r) => r.map_err(Fail::Refused),
                        Err(RecvTimeoutError::Timeout) => {
                            attempt.retire();
                            Err(Fail::TimedOut)
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            Err(Fail::Refused("the connect thread ended without an answer".to_string()))
                        }
                    },
                };
                // Dropped here, before `land`: a value sent after the time-out is in
                // this channel's buffer and must be closed, not kept.
                drop(rx);
                land(landing, outcome);
            });
        match waiter {
            Ok(_) => Launch::Started,
            // The closure, and the Landing in it, were dropped: the channel is free.
            Err(_) => Launch::NotStarted,
        }
    }
}

impl Attempt {
    /// Timed out: no longer current, so a late `open` does not register.
    fn retire(&self) {
        let mut g = self.owner.lock();
        let s = &mut g[idx(self.channel)];
        if s.latest == self.id {
            s.latest += 1;
        }
    }
}

/// A TCP connect to the URL's host and port with our own timeout, run before the
/// library's connect (see the file header). Resolving the name has no timeout of
/// ours; the caller's limit still bounds how long anyone waits for it.
pub fn reachable(url: &str, limit: Duration) -> Result<(), String> {
    let target = net_watch::resolve_target(url).ok_or_else(|| format!("no address for {url}"))?;
    TcpStream::connect_timeout(&target, limit)
        .map(drop)
        .map_err(|e| format!("{target} could not be reached (limit {} s): {e}", limit.as_secs()))
}

#[cfg(test)]
#[path = "dial_slot_tests.rs"]
mod tests;
