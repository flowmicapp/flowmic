// Slot ownership and install/clear operations for `SocketState`, split out of
// `channel_session.rs` to stay comfortably under the 800-line cap.

use tauri::{AppHandle, Manager, State};

use crate::socket;
use crate::socket::channel::{self as chan, Channel, CloudConfig};
use crate::socket::dial_slot::{should_install_in_slot, SlotMode};
use crate::socket::dialed::BusyRelease;

use super::super::{cloud, SocketState};
use super::{drop_off_main, is_offline, publish_ui};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::shell) enum InstallOutcome {
    Installed,
    SkippedSlotOccupied,
    Rejected(&'static str),
}

fn slot_snapshot(g: &super::super::Sessions) -> [(Option<u64>, bool); 2] {
    let slot = |s: &Option<socket::DesktopSocket>| {
        (
            s.as_ref().map(socket::DesktopSocket::session_id),
            s.as_ref().is_some_and(socket::DesktopSocket::is_usable),
        )
    };
    [slot(&g.lan), slot(&g.cloud)]
}

fn clear_slot_inner(
    g: &mut super::super::Sessions,
    channel: Channel,
    drop_owner: bool,
    mark_transient: bool,
    rejected_session: Option<u64>,
) -> Option<socket::DesktopSocket> {
    let slot = match channel {
        Channel::Lan => {
            g.lan_tag = 0;
            &mut g.lan
        }
        Channel::Cloud => {
            g.cloud_tag = 0;
            g.cloud_jwt = None;
            g.cloud_endpoint = None;
            if drop_owner {
                g.cloud_owner_id = None;
            }
            &mut g.cloud
        }
    };
    let old = slot.take();
    if old.is_some() || drop_owner || rejected_session.is_some() {
        match rejected_session {
            Some(sid) => g.admission.leave_slot_rejecting_install(
                channel,
                slot_snapshot(g),
                drop_owner,
                sid,
            ),
            None => g.admission.leave_slot(channel, slot_snapshot(g), drop_owner),
        }
    } else {
        g.sync_admission_usable();
    }
    if let Some(ref prev) = old {
        if mark_transient {
            prev.mark_transient_close();
        }
        prev.begin_closing();
    }
    old
}

pub(in crate::shell) fn clear_slot_locked(
    g: &mut super::super::Sessions,
    channel: Channel,
    drop_owner: bool,
    mark_transient: bool,
) -> Option<socket::DesktopSocket> {
    clear_slot_inner(g, channel, drop_owner, mark_transient, None)
}

pub(in crate::shell) fn cloud_slot_in_sessions(
    g: &super::super::Sessions,
) -> ((u64, bool, bool), super::super::sidecar_ctl::CloudSlotSnapshot) {
    let snap = super::super::sidecar_ctl::CloudSlotSnapshot {
        present: g.cloud.is_some(),
        usable: g.cloud.as_ref().is_some_and(socket::DesktopSocket::is_usable),
        jwt: g.cloud_jwt.clone(),
        endpoint: g.cloud_endpoint.clone(),
        owns_capsule: g.admission.owner().is_some_and(|o| o.channel == Channel::Cloud),
    };
    ((g.cloud_tag, snap.present, snap.owns_capsule), snap)
}

pub(in crate::shell) fn lan_slot_in_sessions(
    g: &super::super::Sessions,
) -> ((u64, bool, bool), (bool, bool, bool)) {
    let flags = (
        g.lan.is_some(),
        g.lan.as_ref().is_some_and(socket::DesktopSocket::is_usable),
        g.admission.owner().is_some_and(|o| o.channel == Channel::Lan),
    );
    ((g.lan_tag, flags.0, flags.2), flags)
}

pub(in crate::shell) fn clear_cloud_if_tag(app: &AppHandle, expected_tag: u64) -> bool {
    take_socket_if_tag(app, Channel::Cloud, expected_tag, "auth-refused")
}

/// Card E-D — whether the relay has accepted this PC on `channel`'s live
/// session (`DesktopSocket::is_registered`, the handshake ack). `false` when
/// the slot is empty.
pub(in crate::shell) fn is_registered_on(app: &AppHandle, channel: Channel) -> bool {
    let s: State<SocketState> = app.state();
    let g = s.lock().unwrap_or_else(|p| p.into_inner());
    g.slot(channel)
        .is_some_and(|sock| sock.is_usable() && sock.is_registered())
}

/// Whether `channel` currently holds a usable live session (present, not closing,
/// polling thread alive, and transport not lost).
pub(in crate::shell) fn has_usable_socket(app: &AppHandle, channel: Channel) -> bool {
    let s: State<SocketState> = app.state();
    let g = s.lock().unwrap_or_else(|p| p.into_inner());
    g.slot(channel).is_some_and(socket::DesktopSocket::is_usable)
}

pub(super) fn current_socket_tag(app: &AppHandle, channel: Channel) -> u64 {
    let s: State<SocketState> = app.state();
    let g = s.lock().unwrap_or_else(|p| p.into_inner());
    match channel {
        Channel::Lan => g.lan_tag,
        Channel::Cloud => g.cloud_tag,
    }
}

/// Whether removing `channel`'s resident session should drop the capsule owner immediately.
/// Depends on whether the REMOVED session's account and endpoint still match the active
/// dialable config (not merely whether some other account can dial).
pub(in crate::shell) fn should_drop_owner_on_take(
    channel: Channel,
    reason: &'static str,
    offline: bool,
    removed_cloud: (Option<&str>, Option<&str>),
    cloud_cfg: &CloudConfig,
    now_secs: i64,
    lan_failed: bool,
) -> bool {
    if offline || reason == "auth-refused" {
        return true;
    }
    match channel {
        Channel::Lan => lan_failed,
        Channel::Cloud => {
            !cloud_cfg.readiness(now_secs).is_dialable()
                || !cloud::cloud_slot_matches(
                    removed_cloud.0,
                    removed_cloud.1,
                    cloud_cfg.jwt.as_deref(),
                    &cloud_cfg.endpoint,
                )
        }
    }
}

/// Empty `channel`'s slot ONLY when it still holds `expected_tag`. Marks the taken
/// session closing under `SocketState`, drops it off-thread, and re-publishes UI/tray.
pub(super) fn take_socket_if_tag(
    app: &AppHandle,
    channel: Channel,
    expected_tag: u64,
    reason: &'static str,
) -> bool {
    if expected_tag == 0 {
        return false;
    }
    let old = {
        let s: State<SocketState> = app.state();
        let mut guard = s.lock().unwrap_or_else(|p| p.into_inner());
        let g = &mut *guard;
        let tag = match channel {
            Channel::Lan => g.lan_tag,
            Channel::Cloud => g.cloud_tag,
        };
        if tag != expected_tag {
            return false;
        }
        let offline = is_offline(app);
        let cloud_cfg = cloud::snapshot(app);
        let sidecar: State<super::super::sidecar_ctl::SidecarState> = app.state();
        let lan_failed = matches!(sidecar.phase_snapshot(), crate::sidecar::Phase::Failed { .. });
        let drop_owner = should_drop_owner_on_take(
            channel,
            reason,
            offline,
            (g.cloud_jwt.as_deref(), g.cloud_endpoint.as_deref()),
            &cloud_cfg,
            chan::now_secs(),
            lan_failed,
        );
        clear_slot_locked(g, channel, drop_owner, false)
    };
    let taken = old.is_some();
    if let Some(prev) = old {
        drop_off_main("socket-drop", prev);
    }
    if taken {
        publish_ui(app);
    }
    taken
}

pub(super) fn slot_tag_and_usable(g: &super::super::Sessions, channel: Channel) -> (u64, bool) {
    let tag = match channel {
        Channel::Lan => g.lan_tag,
        Channel::Cloud => g.cloud_tag,
    };
    let usable = g.slot(channel).is_some_and(socket::DesktopSocket::is_usable);
    (tag, usable)
}

pub(super) fn slot_accepts_install(app: &AppHandle, channel: Channel, mode: SlotMode) -> bool {
    let s: State<SocketState> = app.state();
    let g = s.lock().unwrap_or_else(|p| p.into_inner());
    let (current_tag, current_usable) = slot_tag_and_usable(&g, channel);
    should_install_in_slot(mode, current_tag, current_usable)
}

/// Enforce `mode` strictly before `socket::dial` announces to the relay (`wire_open`):
/// decline `OnlyIfEmpty` if a usable session is already resident, or mark any session
/// being replaced (`Replace`) `closing` and take it out first.
pub(super) fn prepare_slot_before_dial(app: &AppHandle, channel: Channel, mode: SlotMode) -> bool {
    let dropped = {
        let s: State<SocketState> = app.state();
        let mut guard = s.lock().unwrap_or_else(|p| p.into_inner());
        let g = &mut *guard;
        let (current_tag, current_usable) = slot_tag_and_usable(g, channel);
        if !should_install_in_slot(mode, current_tag, current_usable) {
            return false;
        }
        if g.slot(channel).is_some() {
            clear_slot_locked(g, channel, false, false)
        } else {
            None
        }
    };
    if let Some(prev) = dropped {
        drop_off_main("socket-drop", prev);
        publish_ui(app);
    }
    true
}

/// Take `channel`'s session out for heartbeat-death rebuild ONLY if `session_tag`
/// still occupies the slot. Marks it transient & closing atomically under `SocketState`
/// before dropping off-thread so a slow death handler cannot evict a newer session.
pub(in crate::shell) fn take_socket_for_rebuild(
    app: &AppHandle,
    channel: Channel,
    session_tag: u64,
) -> bool {
    let old = {
        let s: State<SocketState> = app.state();
        let mut guard = s.lock().unwrap_or_else(|p| p.into_inner());
        let g = &mut *guard;
        let tag = match channel {
            Channel::Lan => g.lan_tag,
            Channel::Cloud => g.cloud_tag,
        };
        if tag != session_tag {
            return false;
        }
        clear_slot_locked(g, channel, false, true)
    };
    let taken = old.is_some();
    if let Some(prev) = old {
        drop_off_main("socket-drop", prev);
    }
    publish_ui(app);
    taken
}

fn install_in_sessions_with_busy_hook(
    g: &mut super::super::Sessions,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    cloud_identity: (Option<String>, Option<String>),
    mode: SlotMode,
    checks: (impl Fn() -> Option<&'static str>, impl Fn() -> bool),
    #[cfg(test)] after_slot_hook: impl FnOnce(Option<&socket::DesktopSocket>),
) -> (InstallOutcome, Vec<socket::DesktopSocket>, Vec<BusyRelease>) {
    let (still_wanted, post_offline) = checks;
    let (request_jwt, request_endpoint) = cloud_identity;
    // Check still_wanted() strictly BEFORE exposing `sock` in slot or Admission so
    // any CloudState::cfg disk/DPAPI wait completes before Admission sees `sock`.
    if let Some(why) = still_wanted() {
        sock.begin_closing();
        return (InstallOutcome::Rejected(why), vec![sock], Vec::new());
    }
    if !sock.is_usable() {
        sock.begin_closing();
        return (InstallOutcome::Rejected("session already ended"), vec![sock], Vec::new());
    }
    let (current_tag, current_usable) = slot_tag_and_usable(g, channel);
    if !should_install_in_slot(mode, current_tag, current_usable) {
        sock.begin_closing();
        (InstallOutcome::SkippedSlotOccupied, vec![sock], Vec::new())
    } else {
        let identity_switched = if channel == Channel::Cloud {
            match (&g.cloud_owner_id, &request_jwt, &request_endpoint) {
                (Some((prev_jwt, prev_ep)), Some(_), Some(ep)) => {
                    !cloud::cloud_slot_matches(
                        prev_jwt.as_deref(),
                        Some(prev_ep.as_str()),
                        request_jwt.as_deref(),
                        ep,
                    )
                }
                _ => false,
            }
        } else {
            false
        };
        let mut to_drop = Vec::new();
        if g.slot(channel).is_some() {
            if let Some(prev) = clear_slot_locked(g, channel, identity_switched, false) {
                to_drop.push(prev);
            }
        }
        if identity_switched {
            g.cloud_owner_id = None;
        }
        let installed_sid = sock.session_id();
        let pending_cloud_owner = if channel == Channel::Cloud {
            request_endpoint
                .as_ref()
                .map(|ep| (request_jwt.clone(), ep.clone()))
        } else {
            None
        };
        match channel {
            Channel::Lan => {
                g.lan_tag = new_tag;
                g.lan = Some(sock);
            }
            Channel::Cloud => {
                g.cloud_tag = new_tag;
                g.cloud_jwt = request_jwt;
                g.cloud_endpoint = request_endpoint;
                g.cloud = Some(sock);
            }
        }
        let slots_snap = slot_snapshot(g);
        let busy = g.slot(channel).map_or_else(Vec::new, |installed| {
            installed.install_in_admission(channel, &g.admission, slots_snap, identity_switched)
        });
        #[cfg(test)]
        after_slot_hook(g.slot(channel));
        let withdrawn = g
            .slot(channel)
            .is_some_and(socket::DesktopSocket::is_withdrawn);
        let offline_now = post_offline();
        let post_unwanted = withdrawn || offline_now;
        let post_dead = !g.slot(channel).is_some_and(socket::DesktopSocket::is_usable);
        if post_unwanted || post_dead {
            if let Some(dead) = clear_slot_inner(g, channel, post_unwanted, false, Some(installed_sid)) {
                to_drop.push(dead);
            }
            let why = if offline_now {
                "the PC was switched offline"
            } else if withdrawn {
                "the key or endpoint it started with is no longer held"
            } else {
                "session ended during install"
            };
            return (InstallOutcome::Rejected(why), to_drop, Vec::new());
        }
        if let Some(owner_id) = pending_cloud_owner {
            g.cloud_owner_id = Some(owner_id);
        }
        (InstallOutcome::Installed, to_drop, busy)
    }
}

#[cfg(test)]
pub(in crate::shell) fn install_in_sessions(
    g: &mut super::super::Sessions,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
) -> (bool, Vec<socket::DesktopSocket>) {
    let (outcome, to_drop, _) = install_in_sessions_with_busy_hook(
        g,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (|| None, || false),
        |_| {},
    );
    (!matches!(outcome, InstallOutcome::Rejected(_)), to_drop)
}

fn install_in_slot_state_inner(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    cloud_identity: (Option<String>, Option<String>),
    mode: SlotMode,
    checks: (impl Fn() -> Option<&'static str>, impl Fn() -> bool),
    #[cfg(test)] after_slot_hook: impl FnOnce(Option<&socket::DesktopSocket>),
) -> InstallOutcome {
    let (outcome, to_drop, busy) = {
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        install_in_sessions_with_busy_hook(
            &mut guard,
            channel,
            sock,
            new_tag,
            cloud_identity,
            mode,
            checks,
            #[cfg(test)]
            after_slot_hook,
        )
    };
    BusyRelease::send_all(busy);
    for prev in to_drop {
        drop_off_main("socket-drop", prev);
    }
    outcome
}

#[cfg(test)]
pub(in crate::shell) fn install_in_slot_state_with_hook(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
    after_slot_hook: impl FnOnce(),
) -> bool {
    let outcome = install_in_slot_state_inner(
        state,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (|| None, || false),
        |_| after_slot_hook(),
    );
    !matches!(outcome, InstallOutcome::Rejected(_))
}

#[cfg(test)]
pub(in crate::shell) fn install_in_slot_state_with_slot_hook(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
    after_slot_hook: impl FnOnce(Option<&socket::DesktopSocket>),
) -> bool {
    let outcome = install_in_slot_state_inner(
        state,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (|| None, || false),
        after_slot_hook,
    );
    !matches!(outcome, InstallOutcome::Rejected(_))
}

#[cfg(test)]
pub(in crate::shell) fn install_in_slot_state_checked(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
    still_wanted: impl Fn() -> Option<&'static str>,
) -> InstallOutcome {
    install_in_slot_state_inner(
        state,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (still_wanted, || false),
        |_| {},
    )
}

#[cfg(test)]
pub(in crate::shell) fn install_in_slot_state_checked_with_hook(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
    still_wanted: impl Fn() -> Option<&'static str>,
    after_slot_hook: impl FnOnce(Option<&socket::DesktopSocket>),
) -> InstallOutcome {
    install_in_slot_state_inner(
        state,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (still_wanted, || false),
        after_slot_hook,
    )
}

#[cfg(test)]
pub(in crate::shell) fn install_in_slot_state(
    state: &SocketState,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    request_jwt: Option<String>,
    request_endpoint: Option<String>,
    mode: SlotMode,
) -> bool {
    let outcome = install_in_slot_state_inner(
        state,
        channel,
        sock,
        new_tag,
        (request_jwt, request_endpoint),
        mode,
        (|| None, || false),
        |_| {},
    );
    !matches!(outcome, InstallOutcome::Rejected(_))
}

pub(super) fn try_install_socket(
    app: &AppHandle,
    channel: Channel,
    sock: socket::DesktopSocket,
    new_tag: u64,
    cloud_identity: (Option<String>, Option<String>),
    mode: SlotMode,
    still_wanted: impl Fn() -> Option<&'static str>,
) -> InstallOutcome {
    let s: State<SocketState> = app.state();
    install_in_slot_state_inner(
        &s,
        channel,
        sock,
        new_tag,
        cloud_identity,
        mode,
        (still_wanted, || is_offline(app)),
        #[cfg(test)]
        |_| {},
    )
}

/// Swap ONE channel's session (07 §6 both channels resident — the two slots are independent).
pub(in crate::shell) fn clear_slots_in_sessions(
    g: &mut super::super::Sessions,
    channels: &[Channel],
    drop_owner: bool,
) -> Vec<socket::DesktopSocket> {
    channels
        .iter()
        .filter_map(|&ch| clear_slot_locked(g, ch, drop_owner, false))
        .collect()
}

/// Clear all named slots under ONE `SocketState` lock before dropping off-thread
/// and publishing UI once (so clearing both channels cannot emit an intermediate flip).
pub(in crate::shell) fn clear_slots(app: &AppHandle, channels: &[Channel], drop_owner: bool) {
    let olds = {
        let s: State<SocketState> = app.state();
        let mut guard = s.lock().unwrap_or_else(|p| p.into_inner());
        clear_slots_in_sessions(&mut guard, channels, drop_owner)
    };
    for prev in olds {
        drop_off_main("socket-drop", prev);
    }
    publish_ui(app);
}
