// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §6 (connect layer; both channels resident —
//     the two resident sessions, and the F-2363 「switching channel tears down
//     the endpoint it already occupies」 hazard that
//     is the reason a dial never tears the other slot down)
//
// The per-channel socket SESSION layer, split out of `sidecar_ctl.rs`.
//
// WHAT IT OWNS: the two `SocketState` slots — building a session for one
// channel, marshalling that build onto the main thread, reading whether a slot
// is filled, writing one, and emptying one loudly.
//
// 🔴 WHY THIS FILE EXISTS — LINE COUNT, NOT ARCHITECTURE. `sidecar_ctl.rs` stood
// at 799 lines against the 800-line cap in `verify/lint/file-size.mjs`, so the
// next person who needed a line there would have had to do this refactor first,
// under time pressure, inside an unrelated change. It was done on its own
// instead, so that the eventual functional change is a clean diff. The move is
// VERBATIM: every comment travelled with the code it explains, unedited — this
// repo splits files to stay under the cap RATHER THAN deleting evidence, and
// several comments below record measured behaviour and past incidents that are
// worth more than the code around them (precedent: `tray.rs` next door, and
// `ptt_wire_keepalive.dart` on the mobile side). Nothing was renamed, no
// signature changed, nothing was reordered, and no behaviour moved with the
// code. ⚠️ Do NOT read this file's existence as a claim that a new layer was
// introduced. There is no new layer.
//
// WHY THIS CUT AND NOT SOME OTHER ONE: the seam is which managed state a
// function touches, which is checkable rather than a matter of taste. No
// function here touches `SidecarState`, and no function left in `sidecar_ctl.rs`
// touches `SocketState` — neither was true of the single file before the split.
//   `grep -c SocketState apps/.../shell/sidecar_ctl.rs` → 0. A clean check.
//   ⚠️ The mirror check is NOT clean, and saying so is the point: this header
//   names `SidecarState` twice while explaining the seam, so grepping THIS FILE
//   for it returns those two comment lines and can never return 0. The first
//   draft of this header asserted「→ 0」 anyway; the assertion matched itself,
//   so the check it invited would have disproved it. Verify against the code
//   (`grep -n SidecarState` here — both hits are in this header), not the file.
// `sidecar_ctl.rs` keeps the sidecar LIFECYCLE (the phase FSM, bring-up, the
// F-2343 LAN poll, the health supervisor, the device-page commands) and its own
// managed `SidecarState`; this file keeps the per-channel SESSIONS it dials.
// `build_sink`, `admission_of` and `reconcile_stored_pc_name` are here because
// they are private helpers of `connect_socket`, not because they touch a slot.
//
// `drop_socket` is re-exported by `sidecar_ctl`, so `shell::cloud`'s two call
// sites (`sidecar_ctl::drop_socket`) needed no edit — the same technique the
// `tray` split used for `shell::setup_tray`.

use std::sync::Arc;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::forensic;
use crate::socket;
use crate::socket::channel::{self as chan, Channel};
use crate::socket::dial_slot::{
    self, Attempt, DialRequest, DialSlots, Fail, Landing, Launch, SlotMode,
};
#[cfg(test)]
use crate::socket::dial_slot::{should_install_in_slot, slot_accepts_attempt as slot_mode_accepts_attempt};

use super::{cloud, SocketState};

#[path = "channel_session_ui.rs"]
mod ui;
pub(in crate::shell) use ui::{emit_ui, init_ui_publisher, publish_ui};
use ui::build_sink;
#[cfg(test)]
use ui::{emit_fallback_with, publish_ui_with, FallbackQueue, PublishPlan, UiPublisher};

#[path = "channel_session_slots.rs"]
mod slots;
pub(in crate::shell) use slots::{
    clear_cloud_if_tag, clear_slot_locked, clear_slots, cloud_slot_in_sessions,
    has_usable_socket, is_registered_on, lan_slot_in_sessions, take_socket_for_rebuild,
    InstallOutcome,
};
#[cfg(test)]
pub(in crate::shell) use slots::{
    clear_slots_in_sessions, install_in_sessions, install_in_slot_state,
    install_in_slot_state_checked, install_in_slot_state_checked_with_hook,
    install_in_slot_state_with_hook, install_in_slot_state_with_slot_hook,
    should_drop_owner_on_take,
};
use slots::{
    current_socket_tag, prepare_slot_before_dial, slot_accepts_install, slot_tag_and_usable,
    take_socket_if_tag, try_install_socket,
};

fn fail_clear_tag(mode: SlotMode) -> u64 {
    match mode {
        SlotMode::OnlyIfEmpty => 0,
        SlotMode::Replace(tag) => tag,
    }
}

/// Drop a socket or unfinished dial off the caller's (especially the main) thread
/// so `client.disconnect()` and `pump.join()` cannot deadlock against `SocketState`
/// or stall the UI. Callers release `SocketState` before calling here; if thread
/// startup fails, `spawn` drops the boxed closure inline after lock release.
pub(in crate::shell) fn drop_off_main<T: Send + 'static>(label: &'static str, value: T) {
    drop_off_main_with(label, value, |name, f| {
        std::thread::Builder::new().name(name).spawn(f).map(|_| ())
    });
}

fn drop_off_main_with<T: Send + 'static>(
    label: &'static str,
    value: T,
    spawn: impl FnOnce(String, Box<dyn FnOnce() + Send>) -> std::io::Result<()>,
) {
    if let Err(e) = spawn(format!("flowmic-{label}"), Box::new(move || drop(value))) {
        forensic::record(
            "socket",
            &format!("drop thread ({label}) not started: {e} — dropped inline after lock release"),
        );
    }
}

fn installed_attempt_wanted(app: &AppHandle, attempt: &Attempt) -> bool {
    if is_offline(app) {
        return false;
    }
    match attempt.channel() {
        Channel::Lan => {
            let state: State<super::sidecar_ctl::SidecarState> = app.state();
            !matches!(state.phase_snapshot(), crate::sidecar::Phase::Failed { .. })
        }
        Channel::Cloud => {
            let snap = cloud::snapshot(app);
            cloud::cloud_slot_matches(
                attempt.request().jwt.as_deref(),
                attempt.request().endpoint.as_deref(),
                snap.jwt.as_deref(),
                &snap.endpoint,
            )
        }
    }
}

/// The shared capsule latch, cloned out for a fresh session — and the one place
/// that guarantees the latch's OWN watchdog is running.
///
/// 🔴 F8① — starting it HERE rather than inside a session is the whole fix. The
/// eviction clock used to tick inside `socket::pump`'s loop, i.e. on a thread that
/// `drop_socket` (cloud auth failure) joins; the teardown therefore removed the only
/// thing that could ever free the capsule, and a phone that owned this machine could
/// not be evicted without restarting the app. `ensure_watchdog` is idempotent and
/// the thread it starts belongs to the LATCH (a Weak upgrade, never a session), so
/// every dial re-asserts 「the watchdog is running」 and no teardown can take it away.
fn admission_of(app: &AppHandle) -> std::sync::Arc<socket::Admission> {
    let latch = {
        let s: State<SocketState> = app.state();
        let g = s.lock().unwrap_or_else(|p| p.into_inner());
        g.admission.clone()
    };
    socket::Admission::ensure_watchdog(&latch);
    latch
}


/// The one funnel every dial goes through (first dial, sign-in, the offline switch,
/// the LAN sidecar, the redial loop: the four `connect_on_main` call sites in
/// `sidecar_ctl`).
///
/// 🔴 DN-3 ② — the doc comment here used to say 「`connect` itself is non-blocking
/// (the socket.io client + pump run on their own threads), so this does not stall
/// the event loop」. That was false: `connect` waits for the transport, with no
/// limit of ours, and it ran here on the main thread. A review measured the window
/// not answering for 135.9 s against a relay address that drops every packet.
///
/// Now the connect runs on a worker (`socket::dial_slot`): one per channel, given up
/// after `CONNECT_LIMIT`, and a result that is no longer wanted when it lands is
/// closed instead of installed. Only `Dialed::finish` and the slot write are posted
/// to the MAIN thread: `finish` installs the focus tracker via
/// `SetWinEventHook(..., WINEVENT_OUTOFCONTEXT)`, whose callbacks are delivered to
/// the INSTALLING thread's message queue — that MUST be the main thread, since
/// Tauri's event loop is the only message pump (a std::thread worker has none, so
/// the hook would go deaf; 07 §3, F-2344). The name is kept because comments across
/// the shell refer to this funnel by it.
pub(super) fn connect_on_main(app: &AppHandle, url: &str, channel: Channel, jwt: Option<String>) {
    connect_on_main_inner(app, url, channel, jwt, None, SlotMode::OnlyIfEmpty);
}

pub(super) fn connect_cloud_on_main(app: &AppHandle, url: &str, jwt: Option<String>, endpoint: String) {
    connect_on_main_inner(app, url, Channel::Cloud, jwt, Some(endpoint), SlotMode::OnlyIfEmpty);
}

/// Variant for callers (e.g., sidecar bring-up / restart) that intend to replace the
/// session sitting in `channel`'s slot when this call started.
pub(super) fn connect_replacing_on_main(
    app: &AppHandle,
    url: &str,
    channel: Channel,
    jwt: Option<String>,
) {
    let mode = SlotMode::Replace(current_socket_tag(app, channel));
    connect_on_main_inner(app, url, channel, jwt, None, mode);
}

fn connect_on_main_inner(
    app: &AppHandle,
    url: &str,
    channel: Channel,
    jwt: Option<String>,
    endpoint: Option<String>,
    mode: SlotMode,
) {
    if is_offline(app) {
        forensic::record(
            "offline",
            &format!("dial refused while manually offline (channel={})", channel.tag()),
        );
        socket::redial::note_outcome(channel);
        return;
    }
    if withdrawn(app, channel, jwt.as_deref(), endpoint.as_deref()) {
        forensic::record(
            "sidecar",
            &format!("stale dial request dropped before queueing (channel={})", channel.tag()),
        );
        socket::redial::note_outcome(channel);
        super::sidecar_ctl::reconcile_channel(app, channel);
        return;
    }
    let request = DialRequest { url: url.to_string(), jwt, endpoint, mode };
    let (app_c, app_l) = (app.clone(), app.clone());
    let launched = DialSlots::global().launch(
        channel,
        request,
        dial_slot::CONNECT_LIMIT,
        move |attempt| dial_off_main(&app_c, attempt),
        move |landing, outcome| land(&app_l, landing, outcome, mode),
    );
    match launched {
        Launch::Started => {}
        Launch::Queued => forensic::record(
            "sidecar",
            &format!("dial queued: one is already in flight (channel={})", channel.tag()),
        ),
        Launch::NotStarted => {
            forensic::record("sidecar", &format!("dial NOT started: no thread (channel={})", channel.tag()));
            socket::redial::note_outcome(channel);
            super::sidecar_ctl::reconcile_channel(app, channel);
        }
        Launch::WorkerLimit => {
            socket::redial::note_outcome(channel);
            super::sidecar_ctl::reconcile_channel(app, channel);
        }
    }
}

fn is_offline(app: &AppHandle) -> bool {
    let offline: State<super::offline::OfflineState> = app.state();
    offline.is_offline()
}

/// D-MKT-21 — reject an UNINSTALLED / PRE-INSTALL dial whose Cloud Key or endpoint
/// was cleared, renewed, or switched (`connect_on_main`, `dial_off_main`, non-resident
/// `admit`, `land`, and pre-admission `install`). Once installed, `installed_attempt_wanted`
/// compares account identities via `cloud::cloud_slot_matches`.
fn withdrawn_in(
    snap: &chan::CloudConfig,
    channel: Channel,
    jwt: Option<&str>,
    endpoint: Option<&str>,
) -> bool {
    if channel != Channel::Cloud {
        return false;
    }
    if !snap.holds_key(jwt) {
        return true;
    }
    endpoint.is_some_and(|ep| {
        cloud::normalise_stored_endpoint(ep) != cloud::normalise_stored_endpoint(&snap.endpoint)
    })
}

fn withdrawn(app: &AppHandle, channel: Channel, jwt: Option<&str>, endpoint: Option<&str>) -> bool {
    channel == Channel::Cloud && withdrawn_in(&cloud::snapshot(app), channel, jwt, endpoint)
}

pub(in crate::shell) fn unwanted_reason_with(
    offline: bool,
    cloud_cfg: impl FnOnce() -> chan::CloudConfig,
    channel: Channel,
    jwt: Option<&str>,
    endpoint: Option<&str>,
) -> Option<&'static str> {
    if offline {
        Some("the PC was switched offline")
    } else if channel == Channel::Cloud && withdrawn_in(&cloud_cfg(), channel, jwt, endpoint) {
        Some("the key or endpoint it started with is no longer held")
    } else {
        None
    }
}

/// Why a dial that is about to register or be installed is no longer wanted.
fn unwanted(app: &AppHandle, attempt: &Attempt) -> Option<&'static str> {
    if !attempt.is_current() {
        Some("it timed out or a newer dial replaced it")
    } else {
        unwanted_by_the_user(app, attempt)
    }
}

/// The offline switch, a sign-out or another account: no failure, nothing to retry.
fn unwanted_by_the_user(app: &AppHandle, attempt: &Attempt) -> Option<&'static str> {
    unwanted_reason_with(
        is_offline(app),
        || cloud::snapshot(app),
        attempt.channel(),
        attempt.request().jwt.as_deref(),
        attempt.request().endpoint.as_deref(),
    )
}

fn settle_and_notify(
    landing: Landing,
    installed: bool,
    channel: Channel,
    relaunch_fn: impl FnOnce(Option<DialRequest>),
) {
    let next = landing.settle(installed);
    relaunch_fn(next);
    socket::redial::note_outcome(channel);
}

/// The outcome of one attempt, on the dial's waiter thread. The install goes to the
/// main thread; everything else stays here.
fn land(app: &AppHandle, landing: Landing, outcome: Result<Option<socket::Dialed>, Fail>, mode: SlotMode) {
    let attempt = landing.attempt().clone();
    let (channel, url, tag) = (attempt.channel(), attempt.request().url.clone(), attempt.channel().tag());
    match outcome {
        Ok(Some(dialed)) => {
            let app_m = app.clone();
            let posted = app.run_on_main_thread(move || install(&app_m, landing, dialed, mode));
            if posted.is_err() {
                let action = super::marshal_fallback::marshal_fail_action(channel);
                debug_assert!(!action.install_tracker);
                forensic::record("sidecar", &action.forensic_detail);
                socket::redial::note_outcome(channel);
                super::sidecar_ctl::reconcile_channel(app, channel);
            }
        }
        Ok(None) => {
            settle_and_notify(landing, true, channel, |next| relaunch(app, channel, next));
            super::sidecar_ctl::reconcile_channel(app, channel);
        }
        Err(fail) => {
            let why = match fail {
                Fail::TimedOut => unwanted_by_the_user(app, &attempt),
                Fail::Refused(_) => unwanted(app, &attempt),
            };
            if let Some(why) = why {
                forensic::record("sidecar", &format!("dial dropped (channel={tag}): {why}"));
            } else {
                let e = match fail {
                    Fail::Refused(e) => e,
                    Fail::TimedOut => format!("no answer within {} s", dial_slot::CONNECT_LIMIT.as_secs()),
                };
                eprintln!("[flowmic] socket connect failed: {e}");
                let _ = take_socket_if_tag(app, channel, fail_clear_tag(mode), "dial-failed");
                forensic::record("sidecar", &format!("socket connect FAILED → {url} (channel={tag}): {e}"));
            }
            settle_and_notify(landing, false, channel, |next| relaunch(app, channel, next));
            super::sidecar_ctl::reconcile_channel(app, channel);
        }
    }
}

/// On the main thread: the short part of a dial (07 §3).
fn install(app: &AppHandle, landing: Landing, dialed: socket::Dialed, mode: SlotMode) {
    let attempt = landing.attempt().clone();
    let (channel, tag) = (attempt.channel(), attempt.channel().tag());
    let ended = dialed.is_ended();
    let installed = if let Some(why) = unwanted(app, &attempt) {
        dialed.begin_closing();
        drop_off_main("dialed-drop", dialed);
        forensic::record("sidecar", &format!("dial dropped after connecting (channel={tag}): {why}"));
        false
    } else if ended {
        dialed.begin_closing();
        drop_off_main("dialed-drop", dialed);
        forensic::record(
            "sidecar",
            &format!("dial dropped before install (channel={tag}): session already ended"),
        );
        false
    } else if !slot_accepts_install(app, channel, mode) {
        dialed.begin_closing();
        drop_off_main("dialed-drop", dialed);
        forensic::record(
            "sidecar",
            &format!("dial skipped before install (channel={tag}): slot already holds usable session"),
        );
        true
    } else {
        match try_install_socket(
            app,
            channel,
            dialed.finish(),
            attempt.id(),
            (
                attempt.request().jwt.clone(),
                attempt.request().endpoint.clone(),
            ),
            mode,
            || unwanted_by_the_user(app, &attempt),
        ) {
            InstallOutcome::Installed => {
                forensic::record("sidecar", &format!("socket connected → {} (channel={tag})", attempt.request().url));
                publish_ui(app);
                true
            }
            InstallOutcome::SkippedSlotOccupied => {
                forensic::record(
                    "sidecar",
                    &format!("dial skipped at install (channel={tag}): slot already holds usable session"),
                );
                true
            }
            InstallOutcome::Rejected(why) => {
                forensic::record("sidecar", &format!("dial evicted at install (channel={tag}): {why}"));
                false
            }
        }
    };
    settle_and_notify(landing, installed, channel, |next| relaunch(app, channel, next));
    super::sidecar_ctl::reconcile_channel(app, channel);
}

/// A request that waited while this channel's attempt was in flight.
fn relaunch(app: &AppHandle, channel: Channel, next: Option<DialRequest>) {
    if let Some(r) = next {
        connect_on_main_inner(app, &r.url, channel, r.jwt, r.endpoint, r.mode);
    }
}

#[path = "channel_session_name.rs"]
mod pc_name_sync;
use pc_name_sync::reconcile_stored_pc_name;

/// Build a fresh socket session for `attempt` and wait for its transport. Runs on the
/// dial worker (`socket::dial_slot`), never the main thread; `install` swaps the
/// result into the managed SocketState (dropping any prior session disconnects it).
/// Fail-loud: a connect error leaves a None session so commands resolve to false,
/// never a silent dead socket (`land`).
///
/// R6 T-2 — this is the ONE place the channel's three connection facts are bound:
/// the credential SLOT (a LAN device_token is never presented to the relay, nor
/// the reverse), the Cloud Key on the handshake, and the auth-failure hook that
/// makes a refused key loud. LAN passes `None` for both, so its handshake and its
/// credential file are exactly what every shipped build already uses.
fn dial_off_main(app: &AppHandle, attempt: &Attempt) -> Result<Option<socket::Dialed>, String> {
    let channel = attempt.channel();
    let url = attempt.request().url.as_str();
    let jwt = attempt.request().jwt.clone();
    if let Some(why) = unwanted(app, attempt) {
        return Err(format!("not dialed: {why}"));
    }
    // DN-3 ②: our own limit on the TCP connect first; the library has none.
    dial_slot::reachable(url, dial_slot::REACH_LIMIT)?;
    // v0.2.1 — converge the machine name BEFORE this channel registers.
    // See pc_name::reconcile_machine_name for the smoke-run evidence: the two
    // credential files had drifted to two different names, and each channel was
    // re-asserting its own. This heals the existing split; `pc_rename` writing
    // both channel slots (resident wire + dormant disk) is what stops it recurring.
    //
    // C-1: the reconciled name MUST also land in cfg.device_name. Without that,
    // a missing credentials file on this channel falls through to
    // `Credentials::fresh(&config.device_name)` with the factory default from
    // `socket_config_from_env`, undoing a rename that only the peer slot held.
    let reconciled_name = reconcile_stored_pc_name();
    let mut cfg = crate::socket_config_from_env();
    cfg.device_name = reconciled_name;
    cfg.url = url.to_string();
    cfg.credentials_path = chan::credentials_path(channel);
    // G-13: NO per-channel line here, and that absence is the fix. This used to
    // read `cfg.ledger_path = chan::typed_ledger_path(channel)`, mirroring the
    // credentials line above — but a `request_id` names one delivery to this
    // MACHINE (the phone's outbox retries it over whichever link is up), so the
    // per-channel table let the cloud leg re-type what the LAN leg had already
    // typed. Both channels now take `SocketConfig::deduper`'s default, which is
    // `dedup::machine_deduper()` — one table, not two that agree.
    cfg.jwt = jwt.clone();
    let session_tag = attempt.id();
    cfg.auth_failure = match channel {
        Channel::Cloud => Some(cloud::auth_failure_hook(app, jwt, session_tag)),
        Channel::Lan => None,
    };
    cfg.bridge = Some(build_sink(app));
    cfg.on_ui_dirty = Some(Arc::new({
        let app = app.clone();
        move || publish_ui(&app)
    }));
    // GA-28: the session's own identity + the SHARED latch. Both sessions get the
    // same Arc, which is what lets one of them see that the other already holds
    // the capsule — the whole point of the two-channel arbitration.
    cfg.channel = channel;
    cfg.admission = Some(admission_of(app));
    // WP2 Card 7: heartbeat-death rebuild. MUST leave the pump thread —
    // `take_socket_for_rebuild` Drops this session and `disconnect` joins the pump.
    cfg.on_dead_transport = Some(Arc::new({
        let app = app.clone();
        move || {
            super::sidecar_ctl::rebuild_after_heartbeat_death(&app, channel, session_tag);
        }
    }));
    // The `open` handler asks this before it registers (socket::session_stop).
    let admit: dial_slot::Admit = Arc::new({
        let (app, attempt) = (app.clone(), attempt.clone());
        move || {
            dial_slot::attempt_admitted(
                || {
                    let s: State<SocketState> = app.state();
                    let g = s.lock().unwrap_or_else(|p| p.into_inner());
                    slot_tag_and_usable(&g, attempt.channel())
                },
                attempt.request().mode,
                attempt.id(),
                || installed_attempt_wanted(&app, &attempt),
                || unwanted(&app, &attempt).is_none(),
            )
        }
    });
    // `reachable` above can take up to 10 s; re-check right before calling the
    // library connect so a withdrawn key, offline switch, or newer dial is not
    // even handed to the wire handshake, and any replaced session is marked closing first.
    if let Some(why) = unwanted(app, attempt) {
        return Err(format!("not dialed: {why}"));
    }
    if !prepare_slot_before_dial(app, channel, attempt.request().mode) {
        forensic::record(
            "sidecar",
            &format!("dial skipped before connect (channel={}): slot already holds usable session", channel.tag()),
        );
        return Ok(None);
    }
    socket::dial(cfg, Some(admit)).map(Some).map_err(|e| e.to_string())
}

#[cfg(test)]
#[path = "channel_session_tests.rs"]
pub(in crate::shell) mod drop_off_main_tests;

#[cfg(test)]
#[path = "channel_session_ui_tests.rs"]
mod ui_tests;
