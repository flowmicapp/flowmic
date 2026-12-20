// P7 (0.3.1) — the manual 「下线」 (go-offline) switch.
//
// owner 2026-08-15: 「为PC端增加1个下线的手动激活的功能，这是为了主动断开与所有
// 手机端的连接，减少干扰，托盘菜单和设备主页面顶部右上角增加开关」("give the PC a
// manually-activated offline function — actively disconnect from every phone to
// cut interference; a switch in the tray menu and at the top right of the
// devices page").
//
// Design (docs/archive/strategy/2026-08-15-031-fix-batch-design.md §9):
//   · Going offline = drop BOTH channel sessions and refuse every redial while
//     the flag is up. Phones keep their own sockets to the relay/sidecar and
//     see this PC exactly as they see a powered-off one (existing presence
//     semantics) — zero protocol change, zero server change, zero new error
//     code. Their outboxes hold messages as 待投递 and drain on the next room
//     join, which is the F-1 machinery working as designed.
//   · Going online = clear the flag, redial both channels; phones reconnect by
//     themselves.
//   · NOT persisted on purpose: a PC that stays silently offline across a
//     restart is a support black hole (the switch is visible in two places,
//     but nobody re-reads a switch to explain a phone that 「just won't
//     connect」). A restart is online, like power cycling any appliance.
//
// ⚠️ A CLOSING PUMP MAY STILL BE FINISHING ITS CURRENT TURN. `set_socket(None)`
// marks each outgoing session closing (`begin_closing`, sealing its
// SessionBridge emit gate) and drops/joins the pump asynchronously off the main
// thread — so compensation frames pushed to the shared `emit_ui` FIFO after
// `begin_closing()` returns are strictly ordered after anything the closing
// session could send. The offline path therefore speaks for itself: it emits its
// own TRAY_STATE and OFFLINE_STATE (the store marks both channel rows disconnected
// off it), and clears the pump's change-only tray memo so the first tick after
// coming back online repaints even if the new tooltip equals the pre-offline one.

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Manager, State};

use crate::forensic;
use crate::socket::channel::Channel;

/// The one writer-guarded fact: 「is this PC manually offline right now」.
/// Session-scoped (never persisted — see the module header).
pub struct OfflineState(AtomicBool);

impl OfflineState {
    pub fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    pub fn is_offline(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    fn set(&self, v: bool) {
        self.0.store(v, Ordering::SeqCst);
    }
}

impl Default for OfflineState {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize, Clone, Copy)]
pub struct OfflineDto {
    pub offline: bool,
}

/// Read the current state — the devices-page switch seeds itself from this
/// (register-then-pull, the RV-24 rule the store already follows).
#[tauri::command]
pub fn offline_state(state: State<OfflineState>) -> OfflineDto {
    OfflineDto { offline: state.is_offline() }
}

/// Flip the switch. The single write path, used by BOTH entrances (this
/// command from the devices page, and the tray menu item via [apply]).
#[tauri::command]
pub fn offline_set(app: AppHandle, enable: bool) -> OfflineDto {
    apply(&app, enable)
}

fn on_back_online_with(
    slots: &crate::socket::dial_slot::DialSlots,
    reset_redial: impl Fn(Channel),
    dial_lan: impl FnOnce(),
    dial_cloud: impl FnOnce(),
) {
    for ch in [Channel::Lan, Channel::Cloud] {
        reset_redial(ch);
        slots.allow_probe_now(ch, "manual online");
    }
    dial_lan();
    dial_cloud();
}

/// The shared toggle body. Idempotent: re-applying the current state only
/// re-emits it (harmless), it never re-tears or re-dials.
pub fn apply(app: &AppHandle, enable: bool) -> OfflineDto {
    let state: State<OfflineState> = app.state();
    let was = state.is_offline();
    // Flag FIRST on the way down: `connect_on_main` reads it, so any dial
    // racing in from a supervisor/worker thread between here and the teardown
    // below is already refused.
    state.set(enable);
    forensic::record(
        "offline",
        &format!("manual offline switch: {was} -> {enable}"),
    );
    if enable && !was {
        // Drop both sessions in one lock + publish once (no transient Cloud promotion).
        // The single UI publisher (`publish_ui`) emits the offline `channel::TRAY_STATE`
        // (and any disconnected CONNECTION rows) under one lock when sockets are gone.
        super::channel_session::clear_slots(app, &[Channel::Lan, Channel::Cloud], true);
        crate::socket::pump::tray_showing_reset();
    } else if !enable && was {
        crate::socket::pump::tray_showing_reset();
        super::channel_session::publish_ui(app);
        // Redial both channels; their pumps take tray + connection state back
        // over from their first tick.
        on_back_online_with(
            &crate::socket::dial_slot::DialSlots::global(),
            crate::socket::redial::reset_on_online,
            || super::sidecar_ctl::ensure_dialed(app, Channel::Lan),
            || super::sidecar_ctl::reconcile_cloud(app),
        );
    }
    let dto = OfflineDto { offline: state.is_offline() };
    super::channel_session::emit_ui(
        app,
        crate::socket::bridge::channel::OFFLINE_STATE,
        json!({ "offline": dto.offline }),
    );
    dto
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::socket::dial_slot::{DialRequest, DialSlots, Fail, Launch, SlotMode};
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn a5_b5_manual_online_resets_backoff_and_allows_worker_probe_immediately() {
        let slots = DialSlots::new();
        let req = DialRequest {
            url: "http://127.0.0.1:9".into(),
            jwt: None,
            endpoint: None,
            mode: SlotMode::OnlyIfEmpty,
        };
        let mut releases = Vec::new();
        for _ in 0..crate::socket::dial_slot::MAX_RUNNING {
            let (rel_tx, rel_rx) = mpsc::channel::<()>();
            let (tx, rx) = mpsc::channel();
            assert_eq!(
                slots.launch(
                    Channel::Cloud,
                    req.clone(),
                    Duration::from_millis(10),
                    move |_| {
                        let _ = rel_rx.recv();
                        Err::<(), String>("hung".into())
                    },
                    move |l, out| {
                        let _ = l.settle(false);
                        let _ = tx.send(out);
                    },
                ),
                Launch::Started
            );
            assert!(matches!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), Err(Fail::TimedOut)));
            releases.push(rel_tx);
        }
        // Trigger WorkerLimit cooldown while online -> then toggle offline/network-change/online.
        assert_eq!(
            slots.launch(
                Channel::Cloud,
                req.clone(),
                Duration::from_millis(10),
                |_| Ok(()),
                |l, _| {
                    let _ = l.settle(false);
                },
            ),
            Launch::WorkerLimit
        );

        let reset_calls = std::sync::Mutex::new(Vec::<Channel>::new());
        on_back_online_with(
            &slots,
            |ch| reset_calls.lock().unwrap().push(ch),
            || {},
            || {},
        );
        assert_eq!(
            *reset_calls.lock().unwrap(),
            vec![Channel::Lan, Channel::Cloud],
            "A5 Part A: coming back online must reset stale redial backoff on both channels"
        );

        let (ok_tx, ok_rx) = mpsc::channel();
        let launched = slots.launch(
            Channel::Cloud,
            req,
            Duration::from_secs(5),
            |_| Ok(()),
            move |l, out| {
                let _ = l.settle(out.is_ok());
                let _ = ok_tx.send(out.is_ok());
            },
        );
        assert_eq!(
            launched,
            Launch::Started,
            "B5 / A5 Part B: coming back online must allow an immediate probe past worker cooldown"
        );
        assert!(ok_rx.recv_timeout(Duration::from_secs(5)).unwrap());
        for rel in releases {
            let _ = rel.send(());
        }
    }
}
