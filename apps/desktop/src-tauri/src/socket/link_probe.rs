// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (heartbeat; network change → rejoin)
//   socket/hb_death.rs (the verdict this module also reaches, and its rebuild hook)
//
// DN-1 — "alive" means the relay ANSWERED, not that a send was accepted. After a
// network change the old TCP connection is half open: the OS buffers every send,
// `emit` stays `Ok`, and hb_death's emit-failure detector never fires. The
// library's own Engine.IO ping timeout does notice, but only after pingInterval
// + pingTimeout (30 s from the last server ping). DN-2: the library no longer
// redials at all (`client.rs` builder); a closed transport is a verdict here and
// `socket::redial` dials the next session.
//
// The probe is the heartbeat the pump already sends every 5 s, sent with an ack
// (server-core heartbeat.handler.ts answers `{ ok, last_seen_at }`) once per
// PROBE_EVERY, or at once when net_watch reports a change. No answer within
// ANSWER_WITHIN: asked once more; still none: a verdict, which takes hb_death's
// path (same writes as `close`, then the rebuild hook). Any frame from the relay
// in the meantime counts as the answer. A probe is a heartbeat that would have
// gone out anyway, so the calm cadence adds no frame to the wire beyond the ack.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rust_socketio::client::Client;

use crate::events;
use crate::forensic;
use crate::socket::channel::Channel;
use crate::socket::client::now_millis;
use crate::socket::hb_death::{self, HbDeathAction, HeartbeatDeath};
use crate::socket::net_watch::{self, NetChange, NetWatch};
use crate::socket::pairing::{AckEmitter, Pairing};
use crate::socket::redial;
use crate::socket::wire;

pub const PROBE_EVERY: Duration = Duration::from_secs(25);
pub const ANSWER_WITHIN: Duration = Duration::from_secs(5);
const HEARTBEAT_EVERY: Duration = Duration::from_secs(5);
/// If a newly installed session was never accepted (`handshake_acked`) within
/// this window, `LinkLife` judges it dead like a lost link so no zombie can linger.
pub const REGISTER_ACCEPT_LIMIT: Duration = Duration::from_secs(20);

pub(super) trait ProbeClient {
    fn emit_probe(&self, answer: RelayAnswer) -> bool;
    fn emit_heartbeat(&self) -> bool;
}

impl ProbeClient for Client {
    fn emit_probe(&self, answer: RelayAnswer) -> bool {
        self.emit_ack(
            events::HEARTBEAT,
            wire::build_heartbeat(now_millis()),
            ANSWER_WITHIN,
            Box::new(move |_payload, _socket| answer.note()),
        )
    }

    fn emit_heartbeat(&self) -> bool {
        self.emit(events::HEARTBEAT, wire::build_heartbeat(now_millis())).is_ok()
    }
}

/// When the relay last sent this session anything: a probe's ack, or any event.
#[derive(Clone, Default)]
pub struct RelayAnswer(Arc<Mutex<Option<Instant>>>);

impl RelayAnswer {
    pub fn note(&self) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
    }
    pub fn last(&self) -> Option<Instant> {
        *self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// DN-2: this session's transport closed under it, not by our teardown. Set on the
/// polling thread (`lifecycle::wire_error` / `wire_close`) and latched, so a pump tick
/// cannot miss a connection that opened and closed between two ticks.
#[derive(Clone, Default)]
pub struct TransportLost(Arc<AtomicBool>);

impl TransportLost {
    pub fn note(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    pub fn get(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// One step of the probe.
#[derive(Debug, PartialEq, Eq)]
pub enum ProbeStep {
    Idle,
    /// Send probe `attempt` (1 or 2) now.
    Send { attempt: u8 },
    /// The relay answered `after` the probe went out.
    Answered { after: Duration },
    /// Two probes, no answer: the link is dead.
    Verdict { waited: Duration },
}

/// The probe's state. Pure: time and the last answer are passed in.
#[derive(Debug, Default)]
pub struct LinkProbe {
    /// Last probe sent, or last answer, whichever is later: the calm clock.
    calm_from: Option<Instant>,
    /// (first sent, latest sent, attempt) of the probe waiting for an answer.
    outstanding: Option<(Instant, Instant, u8)>,
    urgent: bool,
}

impl LinkProbe {
    /// Probe at the next tick instead of waiting out the calm cadence.
    pub fn request_now(&mut self) {
        self.urgent = true;
    }

    /// Forget any probe in flight (the session is not registered: there is
    /// nothing to probe, and a verdict would race the register watchdog).
    pub fn reset(&mut self) {
        self.outstanding = None;
        self.urgent = false;
    }

    pub fn tick(&mut self, now: Instant, last_answer: Option<Instant>) -> ProbeStep {
        if let Some((first, sent, attempt)) = self.outstanding {
            if let Some(a) = last_answer.filter(|a| *a >= sent) {
                self.outstanding = None;
                self.calm_from = Some(a);
                return ProbeStep::Answered { after: a.saturating_duration_since(sent) };
            }
            if now.saturating_duration_since(sent) < ANSWER_WITHIN {
                return ProbeStep::Idle;
            }
            if attempt == 1 {
                self.outstanding = Some((first, now, 2));
                return ProbeStep::Send { attempt: 2 };
            }
            self.outstanding = None;
            return ProbeStep::Verdict { waited: now.saturating_duration_since(first) };
        }
        let calm_from = match (self.calm_from, last_answer) {
            (Some(a), Some(b)) => Some(a.max(b)),
            (a, b) => a.or(b),
        };
        let due = self.urgent || calm_from.is_none_or(|t| now.saturating_duration_since(t) >= PROBE_EVERY);
        if !due {
            return ProbeStep::Idle;
        }
        self.urgent = false;
        self.calm_from = Some(now);
        self.outstanding = Some((now, now, 1));
        ProbeStep::Send { attempt: 1 }
    }
}

/// What a network change means for a session in a given state.
#[derive(Debug, PartialEq, Eq)]
pub enum Reaction {
    Nothing,
    /// Ask the relay now.
    Probe,
    /// Do not ask: rebuild (`why`).
    Rebuild(&'static str),
}

/// `ever_acked`: this session was registered at some point, so `!connected` now
/// means its transport is gone (normally already a verdict, see [`transport_dropped`]).
pub fn react(change: &NetChange, connected: bool, acked: bool, ever_acked: bool) -> Reaction {
    match change {
        NetChange::Unchanged => Reaction::Nothing,
        // Nothing to dial; asking settles the UI within 10 s instead of the
        // library's 30 s, and the redial loop then waits for a route.
        NetChange::RouteLost if acked => Reaction::Probe,
        NetChange::RouteLost => Reaction::Nothing,
        NetChange::SourceGone { .. } if connected || ever_acked => {
            Reaction::Rebuild("the address this session was dialed from is gone")
        }
        _ if acked => Reaction::Probe,
        _ if !connected && ever_acked => Reaction::Rebuild("network changed while the session was disconnected"),
        _ => Reaction::Nothing,
    }
}

/// DN-2: the library never redials (`client.rs` builder), so a session whose
/// transport closed, other than by our own teardown, is over: rebuild it.
pub fn transport_dropped(lost: bool, closing: bool) -> bool {
    lost && !closing
}

/// The pump's liveness half: heartbeat, emit-failure detector (hb_death), the
/// answered-probe detector and the network watch, with ONE verdict per session.
pub(super) struct LinkLife {
    channel: Channel,
    hb_death: HeartbeatDeath,
    installed_at: Instant,
    last_hb: Instant,
    probe: LinkProbe,
    net: NetWatch,
    answer: RelayAnswer,
    fired: bool,
    rebuild_due: bool,
    was_acked: bool,
    ever_acked: bool,
    lost: TransportLost,
}

impl LinkLife {
    /// Samples the network once (resolves the relay's name, enumerates interfaces):
    /// call on the pump thread, not on the dialing one.
    pub(super) fn new(channel: Channel, relay_url: &str, answer: RelayAnswer, lost: TransportLost) -> Self {
        Self::with_installed_at(channel, relay_url, answer, lost, Instant::now())
    }

    pub(super) fn with_installed_at(
        channel: Channel,
        relay_url: &str,
        answer: RelayAnswer,
        lost: TransportLost,
        installed_at: Instant,
    ) -> Self {
        let target = net_watch::resolve_target(relay_url);
        let net = NetWatch::new(target);
        forensic::record(
            "link",
            &format!("watching (channel={}): relay {target:?}, dialed from {:?}", channel.tag(), net.dialed_from()),
        );
        Self {
            channel,
            hb_death: HeartbeatDeath::default(),
            installed_at,
            last_hb: installed_at - Duration::from_secs(60),
            probe: LinkProbe::default(),
            net,
            answer,
            fired: false,
            rebuild_due: false,
            was_acked: false,
            ever_acked: false,
            lost,
        }
    }

    /// One pump tick. `acked` is the tick's single sample of the handshake.
    pub(super) fn tick(
        &mut self,
        client: &Client,
        pairing: &Pairing,
        connected: &AtomicBool,
        acked: bool,
    ) {
        self.tick_at(Instant::now(), client, pairing, connected, acked);
    }

    pub(super) fn tick_at(
        &mut self,
        now: Instant,
        client: &dyn ProbeClient,
        pairing: &Pairing,
        connected: &AtomicBool,
        acked: bool,
    ) {
        let tag = self.channel.tag();
        if acked && !self.was_acked {
            // DN-3 ⑤: the clock a session has to survive before it counts as a success.
            redial::note_registered(self.channel);
            if let Some((took, why)) = redial::take_lost(self.channel) {
                forensic::record(
                    "link",
                    &format!("re-joined (channel={tag}) {} ms after the link was judged lost ({why})", took.as_millis()),
                );
            }
        }
        self.was_acked = acked;
        self.ever_acked |= acked;
        if self.fired {
            return;
        }
        let conn = connected.load(Ordering::SeqCst);
        if transport_dropped(self.lost.get(), pairing.is_closing()) {
            forensic::record("link", &format!("transport closed (channel={tag}) — rebuilding"));
            return self.verdict("the transport closed", connected, pairing, false);
        }

        let change = self.net.poll(now);
        if change != NetChange::Unchanged {
            let reaction = react(&change, conn, acked, self.ever_acked);
            forensic::record(
                "link",
                &format!(
                    "network change (channel={tag}): {} — connected={conn} registered={acked} → {reaction:?}",
                    change.describe()
                ),
            );
            match reaction {
                Reaction::Nothing => {}
                Reaction::Probe => self.probe.request_now(),
                Reaction::Rebuild(why) => return self.verdict(why, connected, pairing, false),
            }
        }

        if !self.ever_acked && now.saturating_duration_since(self.installed_at) >= REGISTER_ACCEPT_LIMIT {
            forensic::record(
                "link",
                &format!(
                    "session not accepted within {} s (channel={tag}) — judging dead, rebuilding",
                    REGISTER_ACCEPT_LIMIT.as_secs()
                ),
            );
            return self.verdict("not accepted within 20 s", connected, pairing, true);
        }

        if !acked {
            self.probe.reset();
            return;
        }
        match self.probe.tick(now, self.answer.last()) {
            ProbeStep::Idle => {}
            ProbeStep::Answered { after } => {
                forensic::record("link", &format!("probe answered (channel={tag}) in {} ms", after.as_millis()));
            }
            ProbeStep::Send { attempt } => {
                let ok = client.emit_probe(self.answer.clone());
                self.last_hb = now;
                if attempt == 2 || !ok {
                    forensic::record(
                        "link",
                        &format!("probe {attempt} sent (channel={tag}, emit_ok={ok}) — no answer yet"),
                    );
                }
                if self.on_emit(ok, pairing, connected) {
                    return;
                }
            }
            ProbeStep::Verdict { waited } => {
                forensic::record(
                    "link",
                    &format!(
                        "relay did not answer two probes over {} ms (channel={tag}) — link dead, rebuilding",
                        waited.as_millis()
                    ),
                );
                return self.verdict("relay did not answer two probes", connected, pairing, false);
            }
        }

        // RV-34 / WP2 Card 7 — the plain heartbeat, gated on the handshake (the
        // server refuses one from a socket it has no auth for). Its emit Result
        // is the emit-failure detector (hb_death).
        if now.saturating_duration_since(self.last_hb) >= HEARTBEAT_EVERY {
            let ok = client.emit_heartbeat();
            self.last_hb = now;
            self.on_emit(ok, pairing, connected);
        }
    }

    /// Feed hb_death one emit result; `true` when it reached a verdict.
    fn on_emit(
        &mut self,
        emit_ok: bool,
        pairing: &Pairing,
        connected: &AtomicBool,
    ) -> bool {
        let tag = self.channel.tag();
        match self.hb_death.on_emit(emit_ok, pairing.is_closing()) {
            HbDeathAction::Idle => false,
            HbDeathAction::Candidate => {
                forensic::record(
                    "pump",
                    &format!(
                        "heartbeat emit FAILED (channel={tag}) — candidate, not a verdict; \
                         a second consecutive failure will treat the transport as dead"
                    ),
                );
                false
            }
            HbDeathAction::Verdict => {
                forensic::record(
                    "pump",
                    &format!(
                        "heartbeat emit FAILED twice consecutively (channel={tag}) — \
                         transport dead; clearing handshake the same way `close` does, \
                         then rebuilding so `open` re-enters the room"
                    ),
                );
                self.verdict("heartbeat emit failed twice", connected, pairing, false);
                true
            }
        }
    }

    /// The verdict's two writes now; the rebuild is handed to the pump
    /// ([`take_rebuild`](Self::take_rebuild)) so the UI hears "not connected"
    /// before the teardown joins this pump. When `force_rebuild` is true
    /// (unaccepted install watchdog), rebuilds even if `pairing.is_closing()` was set.
    fn verdict(
        &mut self,
        why: &str,
        connected: &AtomicBool,
        pairing: &Pairing,
        force_rebuild: bool,
    ) {
        self.fired = true;
        hb_death::apply_verdict(connected, pairing, None);
        if force_rebuild || !pairing.is_closing() {
            redial::note_lost(self.channel, why);
            self.rebuild_due = true;
        }
    }

    /// Whether a verdict asked for a rebuild that has not been started yet.
    pub(super) fn take_rebuild(&mut self) -> bool {
        std::mem::take(&mut self.rebuild_due)
    }
}

#[cfg(test)]
#[path = "link_probe_tests.rs"]
mod tests;
