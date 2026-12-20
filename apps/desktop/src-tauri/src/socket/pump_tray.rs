// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §7 (tray surface)
//
// The pump's tray half, moved VERBATIM out of pump.rs at its 800-line cap (DN-1
// needed room in the pump loop). Only visibility changed (`pub(super)` so the
// pump and its tests reach the same items); the pump re-exports the two public
// functions so `socket::pump::tray_showing_reset` / `tray_showing_snapshot` keep
// their paths.

use std::sync::Mutex;

/// What the ONE tray icon is currently displaying, process-wide.
///
/// 🔴 F3 — THIS MEMO'S SCOPE IS LOAD-BEARING, and 0.2.48 had it wrong. The forward
/// below is throttled "only on change", and until now the memo was a LOCAL of the
/// pump thread, i.e. it answered "what did my channel last send". But there is exactly
/// ONE tray: `shell/tray.rs` builds a single `TrayIconBuilder` (tray.rs:141) and
/// `TRAY_STATE` has exactly one listener (tray.rs:171), fed by BOTH channels' pumps
/// under a `primary` gate — and `primary` FLIPS at runtime
/// (`Admission::primary`/`is_primary`, admission.rs, driven by join/left/roster).
///
/// So: cloud is primary and its phone speaks → the cloud pump forwards "recording now"
/// and the icon goes red. The phone leaves, primary falls back to LAN, and the LAN
/// pump compares its current tooltip against ITS OWN last send — which, on a
/// channel where nothing changed the whole time, is equal — so it forwards
/// NOTHING. The icon stays red with nobody speaking, forever, and no FSM is stuck.
///
/// The question the throttle has to ask is "what is the tray currently showing", and that
/// question is process-wide because the tray is. This is deliberately NOT the
/// "a process-level singleton colliding with dual channels" anti-pattern CLAUDE.md warns about: that one is a
/// singleton answering a PER-CHANNEL question. This is a single value answering a
/// question about a single OS object.
pub(super) static TRAY_SHOWING: Mutex<Option<String>> = Mutex::new(None);

/// Whether a tray forward has to go out this tick. Pure so the flip scenario above
/// is testable without two live sockets (`pump_tests.rs`).
pub(super) fn tray_forward_needed(primary: bool, showing: Option<&str>, tooltip: &str) -> bool {
    primary && showing != Some(tooltip)
}

/// Ask-and-claim against the process-wide memo: `true` ⇒ this pump must forward
/// `tooltip` now, and the memo has been advanced to it.
///
/// It exists so the SHARED-ness above is a testable property rather than a comment.
/// A pure predicate alone cannot catch the regression that matters — putting the
/// memo back into a pump-thread local would leave `tray_forward_needed` passing and
/// the icon stale again — but two calls through THIS seam can (see
/// `the_tray_change_memo_is_shared_by_both_pumps_because_there_is_one_icon`).
pub(super) fn tray_take_forward(primary: bool, tooltip: &str) -> bool {
    let mut showing = TRAY_SHOWING.lock().unwrap_or_else(|p| p.into_inner());
    if !tray_forward_needed(primary, showing.as_deref(), tooltip) {
        return false;
    }
    *showing = Some(tooltip.to_string());
    true
}

/// U6 — forget what the tray is showing so the NEXT pump tick (≤500 ms) re-forwards
/// the tooltip/status even though the underlying state did not change. The one
/// production caller is `shell::locale_sync::ui_locale_set`: after a locale switch
/// the same state renders as different text, and the change-only memo would
/// otherwise keep the old language on the tray until a real state transition.
pub fn tray_showing_reset() {
    *TRAY_SHOWING.lock().unwrap_or_else(|p| p.into_inner()) = None;
}

/// U6 — whether ANY pump has ever forwarded a tray payload. `None` means the tray
/// still shows its boot-time (disconnected) strings and no pump session exists to
/// repaint them, so the locale-change listener in shell/tray.rs repaints the
/// disconnected strings itself instead of waiting for a tick that may never come.
pub fn tray_showing_snapshot() -> Option<String> {
    TRAY_SHOWING.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// Dynamic tray surface (07 §7 / redesign §5.4). The contract is THREE states:
/// `disconnected|connected-idle|recording` — 07 §7 was narrowed to them on
/// 2026-08-19. It used to specify seven; the other four (`active-owner|
/// observer-waiting|owner-grace|vacant`) needed owner/observer role + grace
/// events the server never emits to the PC, so for the contract's whole life
/// this function was their only implementation and produced exactly three.
/// The correction record lives in 07 §7; reviving the four starts with the
/// server-side events (a protocol change, owner's gate), not here.
///
/// Returns `(state_id, tooltip, status_line)` — tooltip for the OS hover,
/// status_line for the disabled tray-menu row. Both share this one truth.
///
/// RV-34: `registered` is "the server recognized me" (`Pairing::handshake_acked`), never
/// "this machine has a token" — the tray used to say "connected" on the strength of a credential
/// file while the server had no idea who this socket was.
///
/// U6: strings come from the ui_i18n table in `locale` — the caller samples
/// `ui_i18n::current()` at tick time, so a locale switch reaches the tray on the
/// next tick (the switch also clears TRAY_SHOWING via `tray_showing_reset`, which
/// is what defeats the change-only throttle). `locale` is a parameter rather than
/// a second read of the global inside, so the tests can pin a language without
/// racing other tests through process state.
pub fn tray_state(
    locale: crate::ui_i18n::UiLocale,
    connected: bool,
    registered: bool,
    mobiles: usize,
    recording: bool,
) -> (&'static str, String, String) {
    use crate::ui_i18n::{fill, text, Msg};
    if !connected || !registered {
        return (
            "disconnected",
            text(locale, Msg::TrayTooltipDisconnected).to_string(),
            text(locale, Msg::TrayStatusDisconnected).to_string(),
        );
    }
    if recording {
        return (
            "recording",
            text(locale, Msg::TrayTooltipRecording).to_string(),
            text(locale, Msg::TrayStatusRecording).to_string(),
        );
    }
    let n = mobiles.to_string();
    (
        "connected-idle",
        fill(text(locale, Msg::TrayTooltipConnected), &[("n", &n)]),
        fill(text(locale, Msg::TrayStatusConnected), &[("n", &n)]),
    )
}

/// Link/presence facts sampled directly from a usable [`crate::socket::DesktopSocket`]
/// by the UI/tray publisher.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelFacts {
    pub usable: bool,
    pub connected: bool,
    pub registered: bool,
    pub has_token: bool,
    pub room_uuid: Option<String>,
    pub mobiles: usize,
    pub presence_epoch: u64,
    pub join_epoch: u64,
    pub recording: bool,
}

impl ChannelFacts {
    pub fn disconnected() -> Self {
        Self {
            usable: false,
            connected: false,
            registered: false,
            has_token: false,
            room_uuid: None,
            mobiles: 0,
            presence_epoch: 0,
            join_epoch: 0,
            recording: false,
        }
    }
}
