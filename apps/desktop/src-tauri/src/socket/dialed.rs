// DN-3 ② — the two halves of a connect, split out of client.rs (`connect` = `dial`
// then `Dialed::finish`).
//
// `dial` waits for the transport and may take as long as the network makes it, so
// the app runs it on a worker thread (shell::channel_session). What has to happen on
// the main thread is only this file's `finish`: the focus hook is installed on the
// thread that calls it (`FocusTracker::start`, see `focus::tracker`), and Tauri's
// event loop is the message pump that hook needs. Everything in `finish` is short:
// one foreground read, the hook, one counter, one thread spawn.
//
// A `Dialed` that is never finished (the dial came back after the user signed out,
// went offline, or a newer dial replaced it) closes its transport when dropped, so
// a late dial can never be installed by accident.

use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::Arc;

use rust_socketio::client::Client;

use crate::events;
use crate::focus::{FocusTracker, WinEventSource, WindowsWinEventSource};
use crate::forensic;
use crate::socket::admission::Admission;
use crate::socket::wire;
use crate::socket::bridge::SessionBridge;
use crate::socket::channel::Channel;
use crate::socket::client::{now_millis, DesktopSocket, SharedDeadline, SharedFsm};
use crate::socket::empty_final::EmptyFinalLatch;
use crate::socket::hb_death::DeadTransportHook;
use crate::socket::link_probe::{RelayAnswer, TransportLost};
use crate::socket::local_inject::InjectHandles;
use crate::socket::pairing::{Pairing, SharedCode, SharedCreds};
use crate::socket::pump;
use crate::socket::reconcile::Reconciler;
use crate::socket::speak_liveness::SpeakLiveness;

/// Everything `client::dial` built, handed to `finish` unchanged.
pub(in crate::socket) struct DialedParts {
    pub(in crate::socket) client: Client,
    pub(in crate::socket) creds: SharedCreds,
    pub(in crate::socket) short_code: SharedCode,
    pub(in crate::socket) mobile_count: Arc<AtomicUsize>,
    pub(in crate::socket) connected: Arc<AtomicBool>,
    pub(in crate::socket) pairing: Arc<Pairing>,
    pub(in crate::socket) inject: InjectHandles,
    pub(in crate::socket) fsm: SharedFsm,
    pub(in crate::socket) lock_deadline: SharedDeadline,
    pub(in crate::socket) session_bridge: Arc<SessionBridge>,
    pub(in crate::socket) channel: Channel,
    pub(in crate::socket) admission: Option<Arc<Admission>>,
    pub(in crate::socket) reconciler: Arc<Reconciler>,
    pub(in crate::socket) liveness: SpeakLiveness,
    pub(in crate::socket) empty_final: EmptyFinalLatch,
    pub(in crate::socket) on_dead_transport: Option<DeadTransportHook>,
    pub(in crate::socket) on_ui_dirty: Option<Arc<dyn Fn() + Send + Sync>>,
    pub(in crate::socket) relay_url: String,
    pub(in crate::socket) relay_answer: RelayAnswer,
    pub(in crate::socket) transport_lost: TransportLost,
}

/// A connected transport that is not a session yet. See the file header.
pub struct Dialed {
    parts: Option<DialedParts>,
}

impl Dialed {
    pub(in crate::socket) fn new(parts: DialedParts) -> Self {
        Self { parts: Some(parts) }
    }

    /// Mark an unfinished dial closing before dropping it off the main thread.
    pub fn begin_closing(&self) {
        if let Some(p) = &self.parts {
            p.pairing.begin_closing();
            p.session_bridge.close();
        }
    }

    /// Whether this dial's session was already ended before install (closing,
    /// polling thread stopped in `open`/`error`, auth refused, withdrawn, or transport lost).
    pub fn is_ended(&self) -> bool {
        self.parts.as_ref().is_some_and(|p| {
            p.pairing.is_closing()
                || p.pairing.is_polling_ended()
                || p.pairing.is_auth_refused()
                || p.pairing.is_withdrawn()
                || p.transport_lost.get()
        })
    }

    /// True once `apply_connected_mobiles` confirmed a handshake roster snapshot.
    #[cfg(test)]
    pub fn has_roster_fact(&self) -> bool {
        self.parts
            .as_ref()
            .is_some_and(|p| p.reconciler.snapshot().roster_confirmed)
    }

    /// True once `on_register_ack` / `on_reconnect_ack` finished saving and marked the connection acked.
    #[cfg(test)]
    pub fn is_registered(&self) -> bool {
        self.parts
            .as_ref()
            .is_some_and(|p| p.pairing.handshake_acked())
    }

    /// Turn the transport into a live session. MUST run on the thread the focus hook
    /// may live on: in the app, the main thread.
    pub fn finish(mut self) -> DesktopSocket {
        let p = self.parts.take().expect("a Dialed is finished at most once");
        // ── focus layer: the FSM is the single source of truth for the inject
        //    target (deliverable A). Seed it with the CURRENT foreground, then
        //    install the SetWinEventHook tracker; the pump thread drains its events
        //    into the FSM (SpeakingLocked drops them — the lock invariant). ──────
        if let Some(seed) = WindowsWinEventSource.seed_current() {
            let n = now_millis().max(0) as u64;
            let _ = p.fsm.lock().unwrap().handle(seed, n);
        }
        // Installs the OS hook on THIS thread (in the app: the Tauri main thread,
        // whose event loop dispatches the OUTOFCONTEXT callback that fills the
        // channel). The tracker is moved into the pump, which drains + unhooks it.
        let tracker = FocusTracker::start(WindowsWinEventSource);

        // W8-2: only NOW does this session count as a successor — after the dial
        // succeeded. Marking at `Pairing::new` would let a FAILED dial silence every
        // earlier closing session forever on the strength of a session that was never
        // born (the exact state the counter exists to end). DN-3: and a dial that came
        // back too late is dropped unfinished, so it never counts either.
        p.pairing.mark_constructed();

        // ── pump (socket::pump): drain focus events → FSM, 32s SPEAKING-lock watchdog,
        //    heartbeat, change-only mobile-gated focus:state mirror, CONNECTION forward.
        //    The tracker is moved into the pump (dropping it unhooks the WinEvent). ──
        let stop = Arc::new(AtomicBool::new(false));
        let recording = Arc::new(AtomicBool::new(false));
        let transport_lost = p.transport_lost.clone();
        let reconciler = p.reconciler.clone();
        let pump = pump::spawn(
            p.client.clone(),
            p.creds.clone(),
            p.mobile_count.clone(),
            stop.clone(),
            p.fsm.clone(),
            p.lock_deadline.clone(),
            p.session_bridge.clone(),
            p.connected.clone(),
            recording.clone(),
            p.channel,
            p.admission.clone(),
            p.pairing.clone(),
            reconciler.clone(),
            p.liveness,
            p.empty_final,
            p.on_dead_transport,
            p.on_ui_dirty,
            tracker,
            p.relay_url,
            p.relay_answer,
            p.transport_lost,
        );

        DesktopSocket {
            client: p.client,
            creds: p.creds,
            short_code: p.short_code,
            mobile_count: p.mobile_count,
            connected: p.connected,
            pairing: p.pairing,
            inject: p.inject,
            stop,
            recording,
            reconciler,
            session_bridge: p.session_bridge,
            transport_lost,
            pump: Some(pump),
            #[cfg(test)]
            on_disconnect: None,
        }
    }
}

impl Drop for Dialed {
    /// Never finished: close the transport. `begin_closing` first, for the same
    /// reason `DesktopSocket::disconnect` sets it first: from here on this session
    /// may not hand the server a handshake.
    fn drop(&mut self) {
        if let Some(p) = self.parts.take() {
            p.pairing.begin_closing();
            p.session_bridge.close();
            let _ = p.client.disconnect();
            forensic::record(
                "socket",
                &format!("dialed session closed without being installed (channel={})", p.channel.tag()),
            );
        }
    }
}

/// Delayed busy release produced while holding `SocketState`/`Reconciler`/`Admission`
/// locks during `install`, sent immediately after unlocking.
pub struct BusyRelease {
    client: Client,
    mobile_id: String,
}

#[cfg(test)]
std::thread_local! {
    static DENY_BUSY_ON_CALLER_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub(crate) fn set_deny_busy_on_caller_thread(deny: bool) {
    DENY_BUSY_ON_CALLER_THREAD.with(|c| c.set(deny));
}

impl BusyRelease {
    pub fn send(self) {
        #[cfg(test)]
        assert!(
            !DENY_BUSY_ON_CALLER_THREAD.with(|c| c.get()),
            "BusyRelease::send ran synchronously on caller/main thread"
        );
        let _ = self.client.emit(
            events::PC_RELEASE_MOBILE,
            wire::build_pc_release_busy(&self.mobile_id),
        );
    }

    /// Emit pre-install busy refusals off the caller/main thread so a stalled
    /// relay transport cannot block the UI thread.
    pub fn send_all(releases: Vec<Self>) {
        if releases.is_empty() {
            return;
        }
        Self::send_all_with(
            releases,
            |name, job| std::thread::Builder::new().name(name).spawn(job).map(|_| ()),
            Self::send,
        );
    }

    pub(crate) fn send_all_with<T: Send + 'static>(
        releases: Vec<T>,
        spawn: impl FnOnce(String, Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
        emit_one: impl Fn(T) + Send + 'static,
    ) {
        if releases.is_empty() {
            return;
        }
        if let Err(e) = spawn(
            "flowmic-busy-release".to_string(),
            Box::new(move || {
                for item in releases {
                    emit_one(item);
                }
            }),
        ) {
            forensic::record(
                "socket",
                &format!("busy-release thread not started ({e}) — dropped"),
            );
        }
    }
}

impl DesktopSocket {
    /// Monotonic identifier unique to this session instance within this process.
    pub fn session_id(&self) -> u64 {
        self.pairing.session_id()
    }

    /// Install this session's `[Lan, Cloud]` slots into `admission` and evaluate
    /// its recorded room state atomically under `Reconciler -> Admission`.
    pub fn install_in_admission(
        &self,
        channel: Channel,
        admission: &Admission,
        mut slots: [(Option<u64>, bool); 2],
        drop_prior_owner: bool,
    ) -> Vec<BusyRelease> {
        let (outcome, first_joined) = self.reconciler.with_snapshot(|snap| {
            let i = match channel {
                Channel::Lan => 0,
                Channel::Cloud => 1,
            };
            let usable = self.is_usable();
            slots[i] = (Some(self.session_id()), usable);
            let out = admission.install_slot(channel, slots, drop_prior_owner, snap);
            (out, snap.joined.first().cloned())
        });
        let Some(outcome) = outcome else {
            return Vec::new();
        };
        crate::socket::presence::log_room_outcome(channel, first_joined.as_deref(), &outcome);
        outcome
            .busy_mobiles
            .into_iter()
            .map(|mobile_id| BusyRelease {
                client: self.client.clone(),
                mobile_id,
            })
            .collect()
    }

    /// Whether this slot session is currently usable (not closing, polling thread alive,
    /// identity not refused or withdrawn, and transport not lost).
    pub fn is_usable(&self) -> bool {
        !self.pairing.is_closing()
            && !self.pairing.is_polling_ended()
            && !self.pairing.is_auth_refused()
            && !self.pairing.is_withdrawn()
            && !self.transport_lost.get()
    }

    pub fn is_withdrawn(&self) -> bool {
        self.pairing.is_withdrawn()
    }

    #[cfg(test)]
    pub fn has_roster_fact(&self) -> bool {
        self.reconciler.snapshot().roster_confirmed
    }

    #[cfg(test)]
    pub fn force_transport_lost(&self) {
        self.transport_lost.note();
    }

    #[cfg(test)]
    pub fn is_polling_ended(&self) -> bool {
        self.pairing.is_polling_ended()
    }

    #[cfg(test)]
    pub fn set_on_disconnect(&mut self, hook: Arc<dyn Fn() + Send + Sync>) {
        self.on_disconnect = Some(hook);
    }

    /// Sample all facts the UI/tray publisher needs, or disconnected facts when closing/dead.
    pub fn link_facts(&self) -> crate::socket::ChannelFacts {
        use std::sync::atomic::Ordering;
        if !self.is_usable() {
            return crate::socket::ChannelFacts::disconnected();
        }
        let (has_token, room_uuid) = self
            .creds
            .lock()
            .map(|c| (c.is_registered(), c.room_uuid.clone()))
            .unwrap_or((false, None));
        crate::socket::ChannelFacts {
            usable: true,
            connected: self.connected.load(Ordering::SeqCst),
            registered: self.pairing.handshake_acked(),
            has_token,
            room_uuid,
            mobiles: self.mobile_count.load(Ordering::SeqCst),
            presence_epoch: self.reconciler.presence_epoch(),
            join_epoch: self.reconciler.join_epoch(),
            recording: self.recording.load(Ordering::SeqCst),
        }
    }
}
