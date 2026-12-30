// SPEC-REF:
//   CLAUDE.md red line: 「ambient 浮现永不激活抢焦点」 (ambient surfacing never steals
//     focus by activating)
//   docs/rebuild/07-DESKTOP-SPEC.md §4 (the capsule surface is NON-ACTIVATING)
//   docs/archive/strategy/2026-08-12-device-line-r8-session-close.md §2-1 (the investigation
//     this file closes; the instrument that closed it is `capsule_watch.rs`)
//
// THE CAPSULE'S NON-ACTIVATING EX-STYLE — split out of `shell/mod.rs` (which was at
// 799 of its 800-line cap) so this could grow the paragraph below.
//
// ── 🔴 ROOT CAUSE, FOUND 2026-08-24, AND IT IS NEITHER OF THE TWO WE GUESSED ──
//
// The bits went missing for months. R8 §2-1 suspected `set_size`; `capsule_watch`
// measured that away and proposed a second suspect — that WebView2/tao tears the
// native window down and rebuilds it, so the window on screen is not the window we
// configured. The instrument was built to tell those apart, and it kept a cheap
// bit-check as a secondary line 「so that the refutation has something that would go
// loud if it ever stopped being true」.
//
// It went loud. From this machine's forensic log, 8 times since 2026-08-21:
//
//   watch@resize BITS LOST — SAME hwnd=0x291E48 we configured, but now
//   exstyle=0x000C0138 NOACTIVATE=false TOOLWINDOW=false
//
// Same HWND ⇒ no recreation. So both suspects are wrong, and the third answer was
// in the dependency all along — read out of the crate this build actually links,
// tao 0.35.3, `platform_impl/windows/window_state.rs`:
//
//   · `WindowFlags::apply_diff` ends with
//       let (style, style_ex) = new.to_window_styles();
//       SetWindowLongW(window, GWL_EXSTYLE, style_ex.0 as i32);
//     — a WHOLESALE OVERWRITE computed from tao's own flags. Not an OR. Anything
//     we painted on top is gone the next time ANY window flag changes.
//   · `to_window_styles` emits `WS_EX_NOACTIVATE` only for `!FOCUSABLE`, and does
//     not model `WS_EX_TOOLWINDOW` for app windows at all.
//
// And the flag change that fires on this product's hottest path is our own:
// `capsule_click_through` → `set_ignore_cursor_events`, the 800 ms just_injected
// window. Which is why the log reads 03:13:42.855 paste DONE → 03:13:43.670 BITS
// LOST, and why 0x000C0138 has LAYERED|TRANSPARENT set (the click-through pair
// tao regenerated) with NOACTIVATE|TOOLWINDOW cleared (ours, which it does not know
// about). ⇒ EVERY UTTERANCE DISARMED THE CAPSULE'S ANTI-FOCUS-STEAL, for the rest
// of the session. owner hit the consequence on 2026-08-24: clicking a row's
// re-inject icon in the capsule strip activated the capsule, so the injection had
// no window to go to.
//
// ── THE FIX: LET tao OWN THE BIT INSTEAD OF REPAINTING IT ────────────────────
//
// `set_focusable(false)` clears `WindowFlags::FOCUSABLE`, so `to_window_styles`
// re-emits `WS_EX_NOACTIVATE` on every future `apply_diff` — for free, forever, and
// without us having to notice. It is applied FIRST because the call is itself a
// flag change and therefore rewrites the ex-style; the manual OR then runs after it
// and the read-back reports what the OS truly holds.
//
// ⚠️ NOT A FIX FOR `WS_EX_TOOLWINDOW`, and this is registered rather than papered
// over: tao has no flag for it, so it is still painted on and will still be lost at
// the next flag change. What that costs is a taskbar / alt-tab entry — cosmetic —
// not a stolen foreground, and `capsule_watch` will keep saying so out loud.
//
// ⚠️ AND STILL NOT 「re-OR the bits at every touchpoint」, which R8 §2-1 warned
// against and `capsule_watch` refused to do. That would patch the symptom at N call
// sites while the cause kept overwriting. The cause now has a name, so it gets one
// fix at one place.
//
// Since 2026-12-30 click-through on Windows no longer goes through tao at all
// (`click_through_windows` below), because the same `apply_diff` also hid the window.
// The hand-over stays: any other flag change would still rewrite the ex-style.

use tauri::AppHandle;

#[cfg(target_os = "linux")]
static LINUX_AMBIENT_POLICY: std::sync::OnceLock<Result<(), String>> = std::sync::OnceLock::new();

// 🔴 EVERY import here belongs to the Windows function below, and gating them is
// not tidiness — it is the difference between this crate building on macOS and
// not. `capsule_watch` is a cfg-windows-gated `pub mod` in shell/mod.rs, so an
// unconditional `use super::capsule_watch` is an unresolved import on every
// other platform. This file arrived with one, so 0.3.31 could not be compiled
// for macOS at all: `cargo check` there stopped at E0432 before it reached a
// single line of product code.
//
// ⚠️ Nothing on Windows could have caught it. `cargo`, `clippy` and every gate
// in this repo run there, where the import resolves; and `verify:lint`'s
// `platform-cfg-count` tripwire counts non-Windows cfg SITES, so a MISSING
// windows gate leaves that number untouched — it passed at 81 sites while
// the crate was unbuildable. This is CLAUDE.md's standing rule collecting on
// itself: a change that touches platform gating gets ZERO proof from the
// Windows gate, and the only instrument that answers is a run on the Mac.
#[cfg(windows)]
use tauri::Manager;
#[cfg(windows)]
use super::{capsule_watch, CAPSULE};

/// Make the capsule non-activating and keep it off the taskbar / alt-tab
/// (07 §4 ruling 1). Called once at setup.
///
/// 🔴 FAILS LOUD (REQ-13-16). Both lookups used to be silent `if let`s, so the
/// case 「the anti-focus-steal ex-style was never applied at all」 produced exactly
/// the same log as the case where it was applied and later lost — and the whole
/// R8 §2-1 investigation had to start by ruling that out by reading code, since
/// no run could answer it. Nothing about the WRITE changed; only its silence.
///
/// The ex-style is READ BACK after the write and the log reports what the OS
/// actually holds, not what we asked for — same discipline as the autostart
/// registry write. The read-back is also the reference the `capsule_watch`
/// instrument compares live windows against.
#[cfg(windows)]
pub fn configure_capsule_window(app: &AppHandle) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };
    let Some(w) = app.get_webview_window(CAPSULE) else {
        crate::forensic::record(
            "capsule",
            "configure: REFUSED — no window labelled `capsule`; WS_EX_NOACTIVATE + \
             WS_EX_TOOLWINDOW were NEVER applied and the capsule can take foreground",
        );
        return;
    };
    // Hand NOACTIVATE to tao BEFORE touching the ex-style ourselves — see the
    // header. This is the line that makes the bit survive every later
    // `set_ignore_cursor_events`; the manual OR below only makes it true *now*.
    if let Err(e) = w.set_focusable(false) {
        crate::forensic::record(
            "capsule",
            &format!(
                "configure: set_focusable(false) FAILED ({e}) — tao will keep regenerating an \
                 ex-style WITHOUT WS_EX_NOACTIVATE, so the bits OR'd in below will be lost again \
                 at the next window-flag change and the capsule will take foreground on click"
            ),
        );
    }
    let h = match w.hwnd() {
        Ok(h) => h,
        Err(e) => {
            crate::forensic::record(
                "capsule",
                &format!(
                    "configure: REFUSED — the `capsule` window has no HWND yet ({e}); \
                     WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW were NEVER applied"
                ),
            );
            return;
        }
    };
    let hwnd = HWND(h.0);
    let (before, after) = unsafe {
        let before = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = before | (WS_EX_NOACTIVATE.0 as isize) | (WS_EX_TOOLWINDOW.0 as isize);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        (before, GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
    };
    capsule_watch::note_configured(h.0 as isize, after);
    crate::forensic::record(
        "capsule",
        &format!(
            "configure: hwnd=0x{:X} before {} -> after {}",
            h.0 as usize,
            capsule_watch::decode(before),
            capsule_watch::decode(after)
        ),
    );
}

/// Let clicks through the capsule, or stop doing so. Set on the window itself and not
/// through tao's `set_ignore_cursor_events`: `surface_capsule_native` shows the capsule
/// around tao, so tao holds it for hidden and its `apply_diff` calls
/// `ShowWindow(SW_HIDE)` at every flag change. That took each confirmation off the
/// screen at the moment it appeared (ledger NR-498). This never shows or hides the
/// window, so it cannot bring back a capsule that was closed either.
#[cfg(windows)]
pub(super) fn click_through_windows(w: &tauri::WebviewWindow, ignore: bool) {
    capsule_watch::observe_window(w, "click_through");
    let Ok(h) = w.hwnd() else {
        crate::forensic::record("capsule", "click-through FAILED: no HWND for the capsule window");
        return;
    };
    let now = set_click_through(windows::Win32::Foundation::HWND(h.0), ignore);
    if now != click_through_style(now, ignore) {
        crate::forensic::record(
            "capsule",
            &format!("click-through {ignore} FAILED: still {}", capsule_watch::decode(now)),
        );
    }
}

/// Only the two bits tao uses for this; every other bit stays as it is.
#[cfg(windows)]
fn click_through_style(ex_style: isize, ignore: bool) -> isize {
    use windows::Win32::UI::WindowsAndMessaging::{WS_EX_LAYERED, WS_EX_TRANSPARENT};
    let bits = (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0) as isize;
    if ignore { ex_style | bits } else { ex_style & !bits }
}

/// Returns the ex-style the window holds afterwards.
#[cfg(windows)]
fn set_click_through(hwnd: windows::Win32::Foundation::HWND, ignore: bool) -> isize {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, SWP_FRAMECHANGED,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
    };
    unsafe {
        let want = click_through_style(GetWindowLongPtrW(hwnd, GWL_EXSTYLE), ignore);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        let keep = SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE;
        let _ = SetWindowPos(hwnd, None, 0, 0, 0, 0, keep | SWP_FRAMECHANGED);
        GetWindowLongPtrW(hwnd, GWL_EXSTYLE)
    }
}

#[cfg(target_os = "linux")]
pub fn configure_capsule_window(app: &AppHandle) {
    use gtk::prelude::*;
    use tauri::Manager;
    let Some(window) = app.get_webview_window(super::CAPSULE) else {
        crate::forensic::record("capsule", "Linux configure refused: capsule window missing");
        return;
    };
    // This function runs during Tauri setup on GTK's main thread. These are
    // compositor hints, not proof that an arbitrary compositor honors them.
    // Live acceptance must observe both the external target and this window.
    if let Err(error) = window.set_focusable(false) {
        crate::forensic::record("capsule", &format!("Linux set_focusable failed: {error}"));
    }
    match window.gtk_window() {
        Ok(native) => {
            native.set_accept_focus(false);
            native.set_focus_on_map(false);
            // WSLg maps a normal toplevel as an activating host window even
            // with both focus hints false. A status bubble needs its own role.
            native.set_type_hint(gtk::gdk::WindowTypeHint::Notification);
            native.set_skip_taskbar_hint(true);
            native.set_skip_pager_hint(true);
            let backend = crate::focus::linux_session::current_backend();
            let display = native.display().name();
            let wslg = matches!(display.as_str(), ":0" | ":0.0")
                && std::path::Path::new("/mnt/wslg/versions.txt").is_file();
            let _ = LINUX_AMBIENT_POLICY.set(linux_ambient_policy(backend, wslg));
            crate::forensic::record("capsule", &format!(
                "Linux configure backend={:?} accept_focus={} focus_on_map={} active={}",
                crate::focus::linux_session::current_backend(), native.accepts_focus(),
                native.gets_focus_on_map(), native.is_active(),
            ));
        }
        Err(error) => crate::forensic::record("capsule", &format!("Linux GTK window lookup failed: {error}")),
    }
}

#[cfg(all(not(windows), not(target_os = "linux")))]
pub fn configure_capsule_window(_app: &AppHandle) {}

// ── FR-D3: WHERE THE LINUX CAPSULE TAKES A CLICK ─────────────────────────────
//
// On X11 the capsule window does not shrink to the height it is asked for. Measured
// on Ubuntu 22.04 Xorg with 0.3.120: `xwininfo` read 560x200 while the requests were
// 76 and 140. The extra area paints nothing and still takes clicks, so an idle capsule
// always on top sat over whatever was below it: the first rows of the first-run
// language card, the Cloud relay tab of the pairing dialog.
//
// So on Linux the capsule takes clicks only inside the rectangle it asked for. The
// shape is set on the GTK widget, which keeps it across realize and map, so a capsule
// that has never been shown needs no special case.
//
// 🔴 THIS IS THE SHAPE'S ONLY AUTHOR. tao's `set_ignore_cursor_events(false)` sets
// the widget's shape to none, which is the whole window, and it arrives later on the
// event loop than anything done here. Calling it would undo the rectangle after every
// `just_injected`, so click-through goes through this state instead.

/// The input shape as logical px, from the two facts that decide it. Width and height
/// are the last `capsule_resize` request; `ignore` is the `just_injected` click-through.
#[cfg(any(test, target_os = "linux"))]
fn capsule_input_rect(width: f64, height: f64, ignore: bool) -> (i32, i32) {
    // 1x1 and not an empty region: the same choice tao makes for click-through.
    if ignore {
        return (1, 1);
    }
    (width.ceil().max(1.0) as i32, height.ceil().max(1.0) as i32)
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy)]
struct LinuxCapsuleInput {
    width: f64,
    height: f64,
    ignore: bool,
}

/// Starts at the window's declared size (tauri.conf.json) until the first request.
#[cfg(target_os = "linux")]
static LINUX_CAPSULE_INPUT: std::sync::Mutex<LinuxCapsuleInput> =
    std::sync::Mutex::new(LinuxCapsuleInput { width: 560.0, height: 76.0, ignore: false });

#[cfg(target_os = "linux")]
fn apply_linux_input_shape(window: &tauri::WebviewWindow) {
    use gtk::prelude::*;
    let capsule = window.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        let input = match LINUX_CAPSULE_INPUT.lock() {
            Ok(state) => *state,
            Err(poisoned) => *poisoned.into_inner(),
        };
        let (width, height) = capsule_input_rect(input.width, input.height, input.ignore);
        match capsule.gtk_window() {
            Ok(native) => {
                let region = gtk::cairo::Region::create_rectangle(&gtk::cairo::RectangleInt::new(0, 0, width, height));
                native.input_shape_combine_region(Some(&region));
            }
            Err(error) => crate::forensic::record("capsule", &format!("Linux input shape GTK lookup failed: {error}")),
        }
    }) {
        crate::forensic::record("capsule", &format!("Linux input shape dispatch failed: {error}"));
    }
}

#[cfg(target_os = "linux")]
fn update_linux_input(window: &tauri::WebviewWindow, change: impl FnOnce(&mut LinuxCapsuleInput)) {
    match LINUX_CAPSULE_INPUT.lock() {
        Ok(mut state) => change(&mut state),
        Err(poisoned) => change(&mut poisoned.into_inner()),
    }
    apply_linux_input_shape(window);
}

#[cfg(target_os = "linux")]
pub(super) fn click_through_linux(window: &tauri::WebviewWindow, ignore: bool) {
    update_linux_input(window, |input| input.ignore = ignore);
}

#[cfg(target_os = "linux")]
pub(super) fn requested_size_linux(window: &tauri::WebviewWindow, width: f64, height: f64) {
    update_linux_input(window, |input| {
        input.width = width;
        input.height = height;
    });
}

// ── WHERE THE LINUX CAPSULE COMES UP ─────────────────────────────────────────
//
// A window that is not resizable and changed its size while hidden is placed anew by the
// window manager at the next show. Measured with 0.5.17 on xfwm4: first at 520,12, from
// the second sentence on in the middle of the screen. So the place is remembered here and
// given back at every show. Only two things are a place: one we asked for (`capsule_move`)
// and one the user dragged the capsule to. Where the window manager put it is not.

#[cfg(target_os = "linux")]
#[derive(Default)]
struct LinuxPlace {
    at: Option<(f64, f64)>,
    dragged: bool,
}

#[cfg(target_os = "linux")]
static LINUX_PLACE: std::sync::Mutex<LinuxPlace> = std::sync::Mutex::new(LinuxPlace { at: None, dragged: false });

#[cfg(target_os = "linux")]
fn linux_place() -> std::sync::MutexGuard<'static, LinuxPlace> {
    LINUX_PLACE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// `capsule_move` asked for this place (logical px).
#[cfg(target_os = "linux")]
pub(super) fn placed_linux(x: f64, y: f64) {
    *linux_place() = LinuxPlace { at: Some((x, y)), dragged: false };
}

/// The user took hold of the capsule: where it is when it goes away is its new place.
#[cfg(target_os = "linux")]
pub(super) fn dragged_linux() {
    linux_place().dragged = true;
}

#[cfg(target_os = "linux")]
pub(super) fn hide_linux(window: &tauri::WebviewWindow) {
    use tauri::Manager;
    let mut place = linux_place();
    if std::mem::take(&mut place.dragged) {
        if let Some(p) = super::capsule_drag::capsule_position(window.app_handle().clone()) {
            place.at = Some((p.x, p.y));
        }
    }
    drop(place);
    let _ = window.hide();
}

/// Is any part of a capsule at `at` on one of these monitors (x, y, width, height)?
#[cfg(any(test, target_os = "linux"))]
fn on_some_monitor(at: (f64, f64), size: (f64, f64), monitors: &[(f64, f64, f64, f64)]) -> bool {
    monitors.iter().any(|&(x, y, w, h)| {
        at.0 < x + w && at.0 + size.0 > x && at.1 < y + h && at.1 + size.1 > y
    })
}

/// Its remembered place, unless the monitor it was on is gone: then the window manager
/// chooses, and the capsule can at least be seen.
#[cfg(target_os = "linux")]
fn linux_place_on_screen(window: &tauri::WebviewWindow) -> Option<tauri::LogicalPosition<f64>> {
    use gtk::prelude::*;
    let at = linux_place().at?;
    let display = window.gtk_window().ok()?.display();
    let monitors: Vec<_> = (0..display.n_monitors())
        .filter_map(|i| display.monitor(i))
        .map(|m| m.geometry())
        .map(|g| (f64::from(g.x()), f64::from(g.y()), f64::from(g.width()), f64::from(g.height())))
        .collect();
    let size = match LINUX_CAPSULE_INPUT.lock() {
        Ok(state) => (state.width, state.height),
        Err(poisoned) => { let s = poisoned.into_inner(); (s.width, s.height) }
    };
    on_some_monitor(at, size, &monitors).then(|| tauri::LogicalPosition::new(at.0, at.1))
}

#[cfg(target_os = "linux")]
fn linux_ambient_policy(backend: crate::focus::linux_session::DisplayBackend, wslg: bool) -> Result<(), String> {
    if backend != crate::focus::linux_session::DisplayBackend::X11 {
        Err(format!("backend={backend:?} has no verified non-activating surface"))
    } else if wslg {
        Err("WSLg X11 first-map activates the host window despite GTK focus hints".into())
    } else {
        Ok(())
    }
}

/// Why the capsule is not shown in this session, or `None` when it may be.
#[cfg(target_os = "linux")]
fn linux_suppression(policy: Option<&Result<(), String>>) -> Option<&str> {
    match policy {
        Some(Ok(())) => None,
        Some(Err(reason)) => Some(reason.as_str()),
        None => Some("native capsule configuration unavailable"),
    }
}

/// Can the capsule come up without somebody asking for it? The two web views read it
/// here (`src/lib/capsule-autohide.ts`): where it cannot, hiding it after every sentence
/// would take it away for good. The same answers that `surface_capsule` acts on.
#[tauri::command]
#[allow(unreachable_code)] // Linux returns first; the last line still compiles everywhere
pub fn capsule_shows_by_itself() -> bool {
    #[cfg(target_os = "linux")]
    return linux_suppression(LINUX_AMBIENT_POLICY.get()).is_none();
    cfg!(windows) || super::ambient_surface_may_show(false)
}

#[cfg(target_os = "linux")]
pub(super) fn surface_linux(window: &tauri::WebviewWindow, user_gesture: bool) {
    use gtk::prelude::*;
    use tauri::Manager;
    use std::sync::atomic::{AtomicBool, Ordering};
    static REPORTED: AtomicBool = AtomicBool::new(false);
    if let Some(reason) = linux_suppression(LINUX_AMBIENT_POLICY.get()) {
        if !REPORTED.swap(true, Ordering::Relaxed) {
            crate::forensic::record("capsule", &format!("Linux ambient capsule suppressed: {reason}; main window remains available"));
        }
        if user_gesture {
            let app = window.app_handle().clone();
            let dispatch = app.clone();
            if let Err(error) = dispatch.run_on_main_thread(move || {
                super::show_main_window(&app);
                let parent = app.get_webview_window(super::MAIN)
                    .and_then(|window| window.gtk_window().ok());
                let message = crate::ui_i18n::text(crate::ui_i18n::current(),
                    crate::ui_i18n::Msg::LinuxCapsuleUnavailable);
                let dialog = gtk::MessageDialog::new(parent.as_ref(), gtk::DialogFlags::DESTROY_WITH_PARENT,
                    gtk::MessageType::Info, gtk::ButtonsType::Close, message);
                dialog.connect_response(|dialog, _| dialog.close());
                dialog.show();
            }) {
                crate::forensic::record("capsule", &format!("Linux fallback dispatch failed: {error}"));
            }
        }
        return;
    }
    // Ambient UI is permitted only while an external X11 target is verified.
    // An explicit tray gesture may show even with no external target.
    if !user_gesture && crate::focus::current_foreground_target().is_none() {
        return;
    }
    // Before the show, so it is not seen elsewhere first; after it, for a window manager
    // that does not honour the first one. Not while it is on screen: the page asks for a
    // show every 2 s, and the user may be dragging it.
    let place = if window.is_visible().unwrap_or(false) { None } else { linux_place_on_screen(window) };
    let put = || if let Some(at) = place { let _ = window.set_position(at); };
    put();
    // GTK keeps the configured accept-focus/focus-on-map hints while mapping.
    // The capsule remains nonfocusable even when summoned from the tray.
    if let Err(error) = window.show() {
        crate::forensic::record("capsule", &format!("Linux surface failed user_gesture={user_gesture}: {error}"));
    }
    put();
}

#[cfg(all(test, target_os = "linux"))]
mod linux_ambient_tests {
    use super::{linux_ambient_policy, linux_suppression};
    use crate::focus::linux_session::DisplayBackend;

    #[test]
    fn only_a_real_x11_session_lets_the_capsule_come_up_by_itself() {
        let shows = |backend, wslg| linux_suppression(Some(&linux_ambient_policy(backend, wslg))).is_none();
        assert!(shows(DisplayBackend::X11, false));
        assert!(!shows(DisplayBackend::X11, true));
        assert!(!shows(DisplayBackend::Wayland, false));
        assert!(!shows(DisplayBackend::Unknown, false));
    }

    #[test]
    fn a_capsule_that_was_never_configured_does_not() {
        assert!(linux_suppression(None).is_some());
    }
}

#[cfg(test)]
mod place_tests {
    use super::on_some_monitor;

    #[test]
    fn a_place_counts_only_while_some_of_the_capsule_would_be_on_a_monitor() {
        let two = [(0.0, 0.0, 1920.0, 1080.0), (-1280.0, 0.0, 1280.0, 1024.0)];
        let size = (560.0, 76.0);
        assert!(on_some_monitor((520.0, 12.0), size, &two));
        assert!(on_some_monitor((-1000.0, 500.0), size, &two));
        assert!(on_some_monitor((-300.0, 500.0), size, &two[..1])); // partly over the edge
        assert!(!on_some_monitor((-1000.0, 500.0), size, &two[..1])); // that monitor is gone
        assert!(!on_some_monitor((500.0, 1080.0), size, &two));
    }
}

#[cfg(test)]
mod input_shape_tests {
    use super::capsule_input_rect;

    #[test]
    fn it_takes_clicks_only_inside_the_rectangle_it_asked_for() {
        assert_eq!(capsule_input_rect(560.0, 76.0, false), (560, 76));
        assert_eq!(capsule_input_rect(560.0, 140.0, false), (560, 140));
    }

    #[test]
    fn a_fractional_request_never_cuts_the_card_short() {
        assert_eq!(capsule_input_rect(560.0, 75.2, false), (560, 76));
    }

    #[test]
    fn just_injected_passes_clicks_whatever_was_requested() {
        assert_eq!(capsule_input_rect(560.0, 220.0, true), (1, 1));
    }

    /// `set_ignore_cursor_events(false)` would set the shape to the whole window later
    /// on the event loop, after every `just_injected`. The name is assembled at runtime
    /// so this file's own explanation cannot satisfy or trip the check.
    #[test]
    fn linux_never_hands_the_shape_back_to_tao() {
        const SRC: &str = include_str!("capsule_style.rs");
        let body = SRC
            .split("pub(super) fn click_through_linux(")
            .nth(1)
            .and_then(|rest| rest.split("pub(super) fn requested_size_linux(").next())
            .expect("control: the Linux click-through function is here");
        assert!(body.contains("input.ignore = ignore"), "control: it records the fact");
        assert!(!body.contains(&format!("set_{}", "ignore_cursor_events")));
    }
}

#[cfg(test)]
mod tests {
    /// The fix is ONE LINE inside a function no test can run: it needs a real
    /// AppHandle, a real capsule window and a real HWND. So this pins the line
    /// itself, the same way the Vue side pins a control that renders but calls
    /// nothing. It is a weak instrument and it is the only one there is — what it
    /// can catch is the tidy-up that deletes the call or reorders it, which would
    /// fail SILENTLY (the bits look right at setup and vanish at the first
    /// injection, hours later, with nothing in the log but `capsule_watch`).
    ///
    /// 🔴 THE NEEDLE IS ASSEMBLED AT RUNTIME, AND THAT IS THE WHOLE POINT.
    /// The first draft of these two tests searched for the plain name
    /// `set_focusable(false)` — a string this file ALSO contains in the header
    /// that explains the fix, in the failure message, and (had it been a literal)
    /// in the tests themselves. `contains` was therefore satisfied by a COMMENT,
    /// `find` returned the header's offset, and the ordering test could not fail:
    /// a reverse control that genuinely moved the call below the manual OR left
    /// both tests green. 先核你的尺子 ("check your ruler first") — the ruler was
    /// measuring the documentation. Splitting the name means the needle cannot
    /// match prose and cannot match itself.
    const SRC: &str = include_str!("capsule_style.rs");

    fn windows_configuration() -> &'static str {
        // The Linux window.set_focusable call ends with the same substring.
        // Restrict this Win32 regression check to its actual function body.
        SRC.split("pub fn configure_capsule_window(app: &AppHandle)").nth(1).expect("Windows configure body")
    }

    fn call_site() -> String {
        format!("w.set_{}(false)", "focusable")
    }

    #[test]
    fn tao_is_handed_the_non_activating_bit_rather_than_us_repainting_it() {
        assert_eq!(
            windows_configuration().matches(&call_site()).count(),
            1,
            "exactly one CALL (not a mention): without it, tao regenerates an ex-style with no \
             WS_EX_NOACTIVATE on every window-flag change and the capsule steals foreground on click",
        );
    }

    #[test]
    fn it_is_handed_over_before_we_touch_the_ex_style_ourselves() {
        // `set_focusable` is ITSELF a flag change, so it rewrites the ex-style.
        // After the manual OR it would wipe what the OR just wrote; before it, the
        // OR runs last and the read-back reports the truth.
        let hand_over = windows_configuration().find(&call_site()).expect("guarded by the test above");
        let manual_or = windows_configuration()
            .find("SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want)")
            .expect("control: the manual OR must still be here, or this ordering test is vacuous");
        assert!(
            hand_over < manual_or,
            "the hand-over must come FIRST — it rewrites the ex-style from tao's flags",
        );
    }

    /// Runs everywhere: the window library must not be asked for click-through on
    /// Windows. Its name is assembled at runtime so that prose cannot match it.
    #[test]
    fn windows_does_not_switch_click_through_with_tao() {
        let body = include_str!("mod.rs")
            .split("pub fn capsule_click_through(")
            .nth(1)
            .and_then(|rest| rest.split("#[tauri::command]").next())
            .expect("control: the command is in mod.rs");
        assert!(body.contains("#[cfg(windows)]\n        capsule_style::click_through_windows(&w, ignore);"));
        let tao = format!("w.set_{}(ignore)", "ignore_cursor_events");
        let gate = "#[cfg(all(not(windows), not(target_os = \"linux\")))]\n        let _ = ";
        assert_eq!(body.matches(&tao).count(), 1, "control: the Mac still asks tao");
        assert!(body.contains(&format!("{gate}{tao}")), "tao hides the capsule on Windows");
    }

    /// A real window, shown around tao like the capsule: the switch neither hides it
    /// nor shows a hidden one, takes no focus, and touches no other ex-style bit.
    #[cfg(windows)]
    #[test]
    fn the_switch_never_hides_shows_or_activates_the_window() {
        use windows::core::w;
        use windows::Win32::UI::WindowsAndMessaging::*;
        unsafe {
            let base = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
            let hwnd = CreateWindowExW(
                base, w!("STATIC"), w!("click-through test"), WS_POPUP, 10, 10, 80, 40, None, None, None, None,
            )
            .expect("a window");
            let bits = |v: isize| v as u32 & (WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0);
            let start = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let front = GetForegroundWindow();
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            if !IsWindowVisible(hwnd).as_bool() {
                // A service or ssh: windows are never shown there, whoever asks.
                eprintln!("NOT CHECKED: this session has no desktop");
                let _ = DestroyWindow(hwnd);
                return;
            }
            for shown in [true, false] {
                let _ = ShowWindow(hwnd, if shown { SW_SHOWNOACTIVATE } else { SW_HIDE });
                for _ in 0..3 {
                    let on = super::set_click_through(hwnd, true);
                    assert_eq!(bits(on), WS_EX_TRANSPARENT.0 | WS_EX_LAYERED.0);
                    assert_eq!(on as u32 & base.0, base.0);
                    assert_eq!(IsWindowVisible(hwnd).as_bool(), shown);
                    assert_eq!(super::set_click_through(hwnd, false), start);
                    assert_eq!(IsWindowVisible(hwnd).as_bool(), shown);
                }
            }
            assert_eq!(GetForegroundWindow(), front);
            let _ = DestroyWindow(hwnd);
        }
    }
}
