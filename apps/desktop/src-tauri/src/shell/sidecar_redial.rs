// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (heartbeat; network change → rejoin)
//   socket/redial.rs (the loop; this file only says how to dial and when to stop)
//
// DN-1 — the shell's side of the redial loop. A child module of sidecar_ctl
// (same technique as sidecar_lan_poll.rs) so it reaches `connect_on_main`,
// `start_cloud`, and the slot accessors that module already imports.

use tauri::{AppHandle, Manager, State};

use crate::socket::channel::{self as chan, Channel};
use crate::socket::redial::{self, RedialOps, WaitVerdict};

use super::super::channel_session::{
    clear_slot_locked, cloud_slot_in_sessions, drop_off_main, lan_slot_in_sessions, publish_ui,
};
use super::{cloud, connect_on_main, has_usable_socket, is_dial_in_progress, start_cloud};

/// The LAN session dials the local server on this machine: a route always exists.
const LAN_ROUTE_URL: &str = "http://127.0.0.1:9";

/// Start this channel's redial loop, or (when `kick`) make the running one dial
/// again at once. A dial failure reported by the loop's own dial passes
/// `kick = false`, so it cannot reset the loop's back-off.
pub(in crate::shell) fn redial(app: &AppHandle, channel: Channel, why: &str, kick: bool) {
    let app = app.clone();
    redial::request(channel, why, kick, move || ops(app, channel));
}

pub(super) fn lan_redial_wanted(phase: &crate::sidecar::Phase) -> bool {
    !matches!(phase, crate::sidecar::Phase::Failed { .. })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum LanDialStep {
    Dial(String),
    WaitBringUp,
    Stop,
}

pub(super) fn lan_dial_step(phase: &crate::sidecar::Phase) -> LanDialStep {
    match phase {
        crate::sidecar::Phase::Healthy { endpoint }
        | crate::sidecar::Phase::AdoptedExternal { endpoint } => {
            LanDialStep::Dial(endpoint.clone())
        }
        crate::sidecar::Phase::Failed { .. } => LanDialStep::Stop,
        _ => LanDialStep::WaitBringUp,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(in crate::shell) struct CloudSlotSnapshot {
    pub(in crate::shell) present: bool,
    pub(in crate::shell) usable: bool,
    pub(in crate::shell) jwt: Option<String>,
    pub(in crate::shell) endpoint: Option<String>,
    pub(in crate::shell) owns_capsule: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::shell) enum ReconcileStep {
    Keep,
    DropSlot { drop_owner: bool },
    EnsureRedial,
}

pub(in crate::shell) fn plan_cloud_reconcile(
    cfg: &chan::CloudConfig,
    now_secs: i64,
    offline: bool,
    dial_in_progress: bool,
    slot: &CloudSlotSnapshot,
) -> ReconcileStep {
    let has_key = cfg.jwt.is_some() && !cloud::normalise_stored_endpoint(&cfg.endpoint).is_empty();
    let dialable = cfg.readiness(now_secs).is_dialable();
    if offline || !has_key {
        return if slot.present || slot.owns_capsule {
            ReconcileStep::DropSlot { drop_owner: true }
        } else {
            ReconcileStep::Keep
        };
    }
    let matches_cfg = cloud::cloud_slot_matches(
        slot.jwt.as_deref(),
        slot.endpoint.as_deref(),
        cfg.jwt.as_deref(),
        &cfg.endpoint,
    );
    if !dialable {
        // Preserve a matching usable session when `auth_error` came from a `DevicePageVerb`;
        // handshake refusals already cleared the refused session via `clear_cloud_if_tag`.
        if (slot.present && (!slot.usable || !matches_cfg)) || (!slot.present && slot.owns_capsule) {
            return ReconcileStep::DropSlot { drop_owner: true };
        }
        return ReconcileStep::Keep;
    }
    if slot.present {
        if slot.usable && matches_cfg {
            ReconcileStep::Keep
        } else {
            // Transient dead-link rebuild on SAME account/endpoint retains OWNER_GRACE;
            // account or endpoint switch clears the old account's capsule owner at once.
            ReconcileStep::DropSlot { drop_owner: !matches_cfg }
        }
    } else if dial_in_progress {
        ReconcileStep::Keep
    } else {
        ReconcileStep::EnsureRedial
    }
}

pub(in crate::shell) fn plan_lan_reconcile(
    phase: &crate::sidecar::Phase,
    offline: bool,
    dial_in_progress: bool,
    slot_present: bool,
    slot_usable: bool,
    owns_capsule: bool,
) -> ReconcileStep {
    if offline || matches!(phase, crate::sidecar::Phase::Failed { .. }) {
        return if slot_present || owns_capsule {
            ReconcileStep::DropSlot { drop_owner: true }
        } else {
            ReconcileStep::Keep
        };
    }
    if matches!(
        phase,
        crate::sidecar::Phase::Healthy { .. } | crate::sidecar::Phase::AdoptedExternal { .. }
    ) {
        if slot_present && slot_usable {
            ReconcileStep::Keep
        } else if slot_present {
            ReconcileStep::DropSlot { drop_owner: false }
        } else if dial_in_progress {
            ReconcileStep::Keep
        } else {
            ReconcileStep::EnsureRedial
        }
    } else if slot_present && !slot_usable {
        ReconcileStep::DropSlot { drop_owner: false }
    } else {
        ReconcileStep::Keep
    }
}

#[allow(clippy::too_many_arguments)]
fn reconcile_channel_core<W: PartialEq + Clone, S, K: PartialEq>(
    channel: Channel,
    sessions: &std::sync::Mutex<super::super::Sessions>,
    read_wanted: impl Fn() -> (W, bool),
    is_dial_busy: impl Fn() -> bool,
    read_slot: impl Fn(&super::super::Sessions) -> (K, S),
    plan: impl Fn(&W, bool, bool, &S) -> ReconcileStep,
    drop_socket: impl Fn(crate::socket::DesktopSocket),
    on_ui: impl Fn(),
    start_redial: impl Fn(),
    before_clear: impl Fn(),
) {
    loop {
        let (wanted, offline) = read_wanted();
        let busy = is_dial_busy();
        let (decided_key, slot_snap) = {
            let g = sessions.lock().unwrap_or_else(|p| p.into_inner());
            read_slot(&g)
        };
        match plan(&wanted, offline, busy, &slot_snap) {
            ReconcileStep::Keep => return,
            ReconcileStep::EnsureRedial => {
                start_redial();
                return;
            }
            ReconcileStep::DropSlot { drop_owner } => {
                before_clear();
                let dropped = {
                    let mut g = sessions.lock().unwrap_or_else(|p| p.into_inner());
                    let (live_key, _) = read_slot(&g);
                    let (live_wanted, live_offline) = read_wanted();
                    if live_key != decided_key || live_wanted != wanted || live_offline != offline {
                        // Slot identity or wanted state changed since decision: restart cleanly.
                        continue;
                    }
                    clear_slot_locked(&mut g, channel, drop_owner, false)
                };
                if let Some(prev) = dropped {
                    drop_socket(prev);
                }
                on_ui();
                // Loop back to re-read fresh facts after the clear to decide Keep vs EnsureRedial.
            }
        }
    }
}

pub(in crate::shell) fn clear_cloud_on_identity_change_in(
    sessions: &std::sync::Mutex<super::super::Sessions>,
    read_cfg: impl Fn() -> chan::CloudConfig,
) -> Option<crate::socket::DesktopSocket> {
    let mut g = sessions.lock().unwrap_or_else(|p| p.into_inner());
    let cfg = read_cfg();
    let matches_live = g.cloud.is_some()
        && cloud::cloud_slot_matches(
            g.cloud_jwt.as_deref(),
            g.cloud_endpoint.as_deref(),
            cfg.jwt.as_deref(),
            &cfg.endpoint,
        );
    if matches_live {
        None
    } else {
        clear_slot_locked(&mut g, Channel::Cloud, true, false)
    }
}

pub(in crate::shell) fn clear_cloud_for_identity_change(app: &AppHandle) {
    let sessions = app.state::<super::super::SocketState>();
    if let Some(prev) = clear_cloud_on_identity_change_in(sessions.inner(), || cloud::snapshot(app)) {
        drop_off_main("socket-drop", prev);
    }
    publish_ui(app);
}

pub(in crate::shell) fn reconcile_cloud(app: &AppHandle) {
    let sessions = app.state::<super::super::SocketState>();
    let offline_state = app.state::<super::super::offline::OfflineState>();
    reconcile_channel_core(
        Channel::Cloud,
        sessions.inner(),
        || (cloud::snapshot(app), offline_state.is_offline()),
        || is_dial_in_progress(app, Channel::Cloud),
        cloud_slot_in_sessions,
        |cfg, offline, busy, slot| plan_cloud_reconcile(cfg, chan::now_secs(), offline, busy, slot),
        |prev| drop_off_main("socket-drop", prev),
        || publish_ui(app),
        || redial(app, Channel::Cloud, "cloud reconcile", false),
        || {},
    );
}

pub(in crate::shell) fn reconcile_lan(app: &AppHandle) {
    let sessions = app.state::<super::super::SocketState>();
    let phase_state = app.state::<super::SidecarState>();
    let offline_state = app.state::<super::super::offline::OfflineState>();
    reconcile_channel_core(
        Channel::Lan,
        sessions.inner(),
        || (phase_state.phase_snapshot(), offline_state.is_offline()),
        || is_dial_in_progress(app, Channel::Lan),
        lan_slot_in_sessions,
        |phase, offline, busy, (present, usable, owns_capsule)| {
            plan_lan_reconcile(phase, offline, busy, *present, *usable, *owns_capsule)
        },
        |prev| drop_off_main("socket-drop", prev),
        || publish_ui(app),
        || redial(app, Channel::Lan, "lan reconcile", false),
        || {},
    );
}

pub(in crate::shell) fn reconcile_channel(app: &AppHandle, channel: Channel) {
    match channel {
        Channel::Lan => reconcile_lan(app),
        Channel::Cloud => reconcile_cloud(app),
    }
}

fn channel_wanted(app: &AppHandle, channel: Channel) -> bool {
    let offline: State<super::super::offline::OfflineState> = app.state();
    !offline.is_offline()
        && match channel {
            Channel::Lan => {
                let state: State<super::SidecarState> = app.state();
                lan_redial_wanted(&state.phase_snapshot())
            }
            Channel::Cloud => cloud::snapshot(app).readiness(chan::now_secs()).is_dialable(),
        }
}

fn ops(app: AppHandle, channel: Channel) -> RedialOps {
    RedialOps {
        wanted: Box::new({
            let app = app.clone();
            move || channel_wanted(&app, channel)
        }),
        filled: Box::new({
            let app = app.clone();
            move || has_usable_socket(&app, channel)
        }),
        url: Box::new({
            let app = app.clone();
            move || match channel {
                Channel::Lan => Some(LAN_ROUTE_URL.to_string()),
                Channel::Cloud => Some(cloud::snapshot(&app).endpoint),
            }
        }),
        dial: Box::new(move || {
            let (expected_key, expected_ep) = match channel {
                Channel::Lan => (None, String::new()),
                Channel::Cloud => {
                    let cfg = cloud::snapshot(&app);
                    let ep = cloud::normalise_stored_endpoint(&cfg.endpoint);
                    (cfg.jwt, ep)
                }
            };
            let gen = redial::outcome_gen(channel);
            let proceed = match channel {
                Channel::Cloud => {
                    start_cloud(&app);
                    true
                }
                Channel::Lan => {
                    let state: State<super::SidecarState> = app.state();
                    match lan_dial_step(&state.phase_snapshot()) {
                        LanDialStep::Dial(endpoint) => {
                            connect_on_main(&app, &endpoint, Channel::Lan, None);
                            true
                        }
                        LanDialStep::WaitBringUp => true,
                        LanDialStep::Stop => false,
                    }
                }
            };
            if !proceed {
                return false;
            }
            redial::wait_outcome(
                channel,
                gen,
                redial::dial_outcome_wait(),
                redial::OUTCOME_POLL_EVERY,
                || {
                    if has_usable_socket(&app, channel) {
                        return WaitVerdict::Ready;
                    }
                    let key_changed = if channel == Channel::Cloud {
                        let cfg = cloud::snapshot(&app);
                        cfg.jwt != expected_key
                            || cloud::normalise_stored_endpoint(&cfg.endpoint) != expected_ep
                    } else {
                        false
                    };
                    if !channel_wanted(&app, channel) || key_changed {
                        return WaitVerdict::Stop;
                    }
                    if !is_dial_in_progress(&app, channel) {
                        return WaitVerdict::Failed;
                    }
                    WaitVerdict::Pending
                },
            ) && has_usable_socket(&app, channel)
        }),
    }
}

#[cfg(test)]
#[path = "sidecar_redial_tests.rs"]
mod tests;
