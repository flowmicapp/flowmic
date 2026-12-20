use std::sync::{Mutex, OnceLock};

use crate::socket::ChannelFacts;
use crate::ui_i18n::{text, Msg, UiLocale};

use super::*;

// Lock ordering (strictly acyclic):
//   `UI_PUBLISHER` -> {`OfflineState`, `ui_i18n::CURRENT` (atomics)} -> `SocketState` -> `Reconciler` -> `Admission` -> {`Credentials`, `SessionBridge`, `CloudState::cfg`, `SidecarState::phase`, `Pairing`}
//   `UI_PUBLISHER` -> `ui_emit_tx().send(...)` / `FallbackQueue` (mutex released before `app.emit`)
//   `CloudState::cfg` -> `LINGERING_CLOUD`
// Every input to `publish_ui` (`OfflineState`, `ui_i18n::current()`, `SocketState`, `Admission`)
// is sampled INSIDE `UI_PUBLISHER`, and nobody holding `SocketState`, `Reconciler`,
// `Admission`, `SessionBridge`, `CloudState::cfg`, `SidecarState::phase`, `Pairing`, or
// `Credentials` ever locks `UI_PUBLISHER`. Nobody waits on the main thread while holding any
// of these locks. When the `"flowmic-ui-emit"` thread failed to spawn, events are pushed to
// FIFO `FallbackQueue` and drained on the main thread via `AppHandle::run_on_main_thread`
// without holding the queue lock.

static UI_PUBLISHER: OnceLock<Mutex<UiPublisher>> = OnceLock::new();

fn ui_publisher() -> &'static Mutex<UiPublisher> {
    UI_PUBLISHER.get_or_init(|| Mutex::new(UiPublisher::new(crate::ui_i18n::current())))
}

/// Seed `UI_PUBLISHER` with the initial boot locale before `set_current` or tray updates.
pub(in crate::shell) fn init_ui_publisher() {
    let _ = ui_publisher();
}

/// Single-consumer FIFO lane for window/tray events so background emits never
/// wait on the main thread (TRAY_STATE calls `run_item_main_thread!`), while
/// remaining globally ordered with `publish_ui`.
fn ui_emit_tx() -> &'static std::sync::mpsc::Sender<(AppHandle, String, Value)> {
    static TX: OnceLock<std::sync::mpsc::Sender<(AppHandle, String, Value)>> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<(AppHandle, String, Value)>();
        if let Err(e) = std::thread::Builder::new()
            .name("flowmic-ui-emit".into())
            .spawn(move || {
                while let Ok((app, ch, payload)) = rx.recv() {
                    let _ = app.emit(&ch, payload);
                }
            })
        {
            forensic::record("sidecar", &format!("ui-emit thread NOT started: {e}"));
        }
        tx
    })
}

pub(super) struct FallbackQueue<T>(Mutex<std::collections::VecDeque<T>>);

impl<T> FallbackQueue<T> {
    pub(super) fn new() -> Self {
        Self(Mutex::new(std::collections::VecDeque::new()))
    }

    pub(super) fn push(&self, item: T) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).push_back(item);
    }

    pub(super) fn drain(&self, deliver: &impl Fn(T)) {
        let batch: Vec<T> = {
            let mut q = self.0.lock().unwrap_or_else(|p| p.into_inner());
            q.drain(..).collect()
        };
        for item in batch {
            deliver(item);
        }
    }
}

pub(super) fn emit_fallback_with<T>(
    q: &'static FallbackQueue<T>,
    item: T,
    post_main: impl FnOnce(Box<dyn FnOnce() + Send>),
    deliver: impl Fn(T) + Send + Sync + 'static,
) where
    T: Send + 'static,
{
    q.push(item);
    post_main(Box::new(move || q.drain(&deliver)));
}

pub(in crate::shell) fn emit_ui(app: &AppHandle, channel: &str, payload: Value) {
    static FALLBACK: OnceLock<FallbackQueue<(AppHandle, String, Value)>> = OnceLock::new();
    if let Err(std::sync::mpsc::SendError((app, ch, payload))) =
        ui_emit_tx().send((app.clone(), channel.to_string(), payload))
    {
        let q = FALLBACK.get_or_init(FallbackQueue::new);
        let app_c = app.clone();
        emit_fallback_with(
            q,
            (app_c, ch, payload),
            |job| {
                let _ = app.run_on_main_thread(job);
            },
            |(app_c, ch, payload)| {
                let _ = app_c.emit(&ch, payload);
            },
        );
    }
}

/// Non-CONNECTION/TRAY_STATE bridge sink (focus, audio, stt, history, settings).
pub(super) fn build_sink(app: &AppHandle) -> socket::BridgeSink {
    let handle = app.clone();
    Arc::new(move |channel: &str, payload: Value| {
        emit_ui(&handle, channel, payload);
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ConnEntry {
    channel: Channel,
    primary: bool,
    facts: ChannelFacts,
}

impl ConnEntry {
    fn to_payload(&self) -> Value {
        serde_json::json!({
            "connected": self.facts.connected, "registered": self.facts.registered,
            "has_token": self.facts.has_token, "room_uuid": self.facts.room_uuid,
            "mobiles": self.facts.mobiles, "reason": "ui", "channel": self.channel.tag(),
            "primary": self.primary, "presence_epoch": self.facts.presence_epoch,
            "join_epoch": self.facts.join_epoch,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TrayEntry {
    state: &'static str,
    tooltip: String,
    status: String,
}

impl TrayEntry {
    fn to_payload(&self) -> Value {
        serde_json::json!({ "state": self.state, "tooltip": self.tooltip, "status": self.status })
    }
}

#[cfg(test)]
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct PublishPlan {
    pub(super) connections: Vec<(Channel, bool, bool)>,
    pub(super) tray_state: Option<&'static str>,
    pub(super) tray_tooltip: Option<String>,
    pub(super) cloud_registered_changed: bool,
}

fn build_tray(facts: &[ChannelFacts; 2], primary: Channel, offline: bool, locale: UiLocale) -> TrayEntry {
    if !facts[0].usable && !facts[1].usable && offline {
        return TrayEntry {
            state: "disconnected",
            tooltip: text(locale, Msg::TrayTooltipOffline).to_string(),
            status: text(locale, Msg::TrayStatusOffline).to_string(),
        };
    }
    let p = if primary == Channel::Lan { &facts[0] } else { &facts[1] };
    let (state, tooltip, status) =
        socket::tray_state(locale, p.connected, p.registered, p.mobiles, p.recording);
    TrayEntry { state, tooltip, status }
}

/// The single UI + tray state publisher. Compares live facts against the last
/// queued state under one mutex and emits only what changed, in fact order.
pub(super) struct UiPublisher {
    last_conn: [ConnEntry; 2],
    last_tray: TrayEntry,
    last_cloud_registered: bool,
}

impl UiPublisher {
    pub(super) fn new(locale: UiLocale) -> Self {
        let off = ChannelFacts::disconnected();
        let empty = [off.clone(), off.clone()];
        Self {
            last_conn: [
                ConnEntry { channel: Channel::Lan, primary: true, facts: off.clone() },
                ConnEntry { channel: Channel::Cloud, primary: false, facts: off },
            ],
            last_tray: build_tray(&empty, Channel::Lan, false, locale),
            last_cloud_registered: false,
        }
    }

    fn plan_frames(
        &mut self,
        facts: &[ChannelFacts; 2],
        primary: Channel,
        offline: bool,
        locale: UiLocale,
    ) -> (Vec<ConnEntry>, Option<TrayEntry>, bool) {
        let next = [
            ConnEntry { channel: Channel::Lan, primary: primary == Channel::Lan, facts: facts[0].clone() },
            ConnEntry { channel: Channel::Cloud, primary: primary == Channel::Cloud, facts: facts[1].clone() },
        ];
        // Emit primary channel before non-primary peer so global consumers converge first.
        let order = if primary == Channel::Lan { [0usize, 1] } else { [1usize, 0] };
        let mut connections = Vec::new();
        for idx in order {
            if next[idx] != self.last_conn[idx] {
                self.last_conn[idx] = next[idx].clone();
                connections.push(next[idx].clone());
            }
        }
        let next_tray = build_tray(facts, primary, offline, locale);
        let tray = if next_tray != self.last_tray {
            self.last_tray = next_tray.clone();
            Some(next_tray)
        } else {
            None
        };
        let cloud_reg_changed = self.last_cloud_registered != facts[1].registered;
        self.last_cloud_registered = facts[1].registered;
        (connections, tray, cloud_reg_changed)
    }

    #[cfg(test)]
    pub(super) fn plan(
        &mut self,
        facts: &[ChannelFacts; 2],
        primary: Channel,
        offline: bool,
        locale: UiLocale,
    ) -> PublishPlan {
        let (conns, tray, cloud_registered_changed) = self.plan_frames(facts, primary, offline, locale);
        PublishPlan {
            connections: conns.into_iter().map(|c| (c.channel, c.primary, c.facts.connected)).collect(),
            tray_state: tray.as_ref().map(|t| t.state),
            tray_tooltip: tray.map(|t| t.tooltip),
            cloud_registered_changed,
        }
    }
}

/// Read present slot/session/admission facts under `UI_PUBLISHER` and queue any
/// changed `CONNECTION` and `TRAY_STATE` frames while still holding `UI_PUBLISHER`.
pub(super) fn publish_ui_with(
    publisher: &Mutex<UiPublisher>,
    sessions: &std::sync::Mutex<super::super::Sessions>,
    read_offline: impl Fn() -> bool,
    read_locale: impl Fn() -> UiLocale,
    mut emit: impl FnMut(&str, Value),
    before_lock: impl Fn(),
) -> bool {
    before_lock();
    let mut pub_guard = publisher.lock().unwrap_or_else(|p| p.into_inner());
    let offline = read_offline();
    let locale = read_locale();
    let (facts, primary) = {
        let g = sessions.lock().unwrap_or_else(|p| p.into_inner());
        let lan = g.lan.as_ref().map_or_else(ChannelFacts::disconnected, socket::DesktopSocket::link_facts);
        let cloud = g.cloud.as_ref().map_or_else(ChannelFacts::disconnected, socket::DesktopSocket::link_facts);
        let slots = [
            (g.lan.as_ref().map(socket::DesktopSocket::session_id), lan.usable),
            (g.cloud.as_ref().map(socket::DesktopSocket::session_id), cloud.usable),
        ];
        let primary = g.admission.sync_slots_and_primary(slots);
        ([lan, cloud], primary)
    };
    let (conns, tray, cloud_reg_changed) = pub_guard.plan_frames(&facts, primary, offline, locale);
    for c in &conns {
        emit(socket::bridge::channel::CONNECTION, c.to_payload());
    }
    if let Some(t) = &tray {
        emit(socket::bridge::channel::TRAY_STATE, t.to_payload());
    }
    cloud_reg_changed
}

pub(in crate::shell) fn publish_ui(app: &AppHandle) {
    let sessions: State<SocketState> = app.state();
    let offline_state: State<super::super::offline::OfflineState> = app.state();
    let cloud_reg_changed = publish_ui_with(
        ui_publisher(),
        sessions.inner(),
        || offline_state.is_offline(),
        crate::ui_i18n::current,
        |ch, payload| emit_ui(app, ch, payload),
        || {},
    );
    if cloud_reg_changed {
        let app_c = app.clone();
        std::thread::spawn(move || cloud::emit_state(&app_c));
    }
}
