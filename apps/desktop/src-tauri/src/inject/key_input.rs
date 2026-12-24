// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (injection pipeline)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// The one place that builds a VIRTUAL-KEY event for `SendInput`: Ctrl+V
// (clipboard_deliver.rs), the control keys (flow_key.rs), a line break and the
// release of keys a cut batch left down (sendinput.rs).
//
// NR-391: those four used to send `wScan: 0`. Local programs read `wVk` and did
// not care; a remote-control window that forwards the SCAN CODE (RustDesk,
// measured 2026-12-22: 3 of 3 with a scan code, 0 of 3 without) passed nothing
// on, while we reported the text as sent. `wVk` stays what it was.
//
// Characters (`KEYEVENTF_UNICODE`) are not built here: their `wScan` IS the
// character — `sendinput.rs::real_send_unicode`.

/// `EXTENDEDKEY` for `vk`? A table, because Windows does not tell: measured on
/// Windows 11 (2026-12-23), `MapVirtualKeyExW(.., MAPVK_VK_TO_VSC_EX, ..)`
/// answers 0x53 for Delete and 0x4B for Left with no 0xE0 in front, the codes
/// the NUMPAD keys share with them; it gives 0xE0 for right Ctrl, right Alt,
/// the Windows keys and numpad `/`. Without the flag a far computer gets the
/// numpad key, which types a digit or a dot while NumLock is on.
#[cfg(any(test, target_os = "windows"))]
fn is_navigation_key(vk: u16) -> bool {
    // PageUp PageDown End Home Left Up Right Down (0x21..=0x28), Insert,
    // Delete, NumLock — Winuser.h.
    matches!(vk, 0x21..=0x28 | 0x2D | 0x2E | 0x90)
}

/// `(wScan, extended)` from what `MAPVK_VK_TO_VSC_EX` answered for `vk`.
/// Pause and Print Screen are not covered (their codes are of another kind);
/// nobody sends them.
#[cfg(any(test, target_os = "windows"))]
fn scan_code(vk: u16, mapped: u32) -> (u16, bool) {
    // The high byte is 0xE0 for some of the extended keys; `wScan` takes the low
    // byte, and the flag says the rest.
    let scan = (mapped & 0xFF) as u16;
    (
        scan,
        scan != 0 && (mapped >> 8 == 0xE0 || is_navigation_key(vk)),
    )
}

/// Every `(virtual key, key_up)` of `plan` as one `SendInput` batch, with the
/// scan codes of the keyboard layout the keys are going to.
#[cfg(target_os = "windows")]
pub(crate) fn key_inputs(
    plan: &[(u16, bool)],
) -> Vec<windows::Win32::UI::Input::KeyboardAndMouse::INPUT> {
    crate::inject::person_keys::these_are_ours(plan);
    key_inputs_on(plan, focused_layout())
}

/// The keyboard layout of the thread that has the keyboard focus, so the scan
/// code is the one the person's own key would have: on Dvorak the V key sits
/// elsewhere, and a remote-control window forwards that place, not the letter.
/// All 218 layouts of Windows 11 have a V; on five it is not at 0x2F (Dvorak,
/// Dvorak for the right hand, Latvian, Turkish F, French BÉPO; read from the
/// layout files, 2026-12-23).
/// Windows keeps a layout per thread; ours need not be the one in front.
#[cfg(target_os = "windows")]
fn focused_layout() -> windows::Win32::UI::Input::KeyboardAndMouse::HKL {
    use windows::Win32::UI::Input::KeyboardAndMouse::GetKeyboardLayout;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetGUIThreadInfo, GetWindowThreadProcessId, GUITHREADINFO,
    };
    unsafe {
        // Thread 0 = the foreground thread; its focus can be another thread's
        // window (a Store app inside its frame).
        let mut gui = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let known = GetGUIThreadInfo(0, &mut gui).is_ok() && !gui.hwndFocus.0.is_null();
        let hwnd = if known {
            gui.hwndFocus
        } else {
            GetForegroundWindow()
        };
        GetKeyboardLayout(GetWindowThreadProcessId(hwnd, None))
    }
}

#[cfg(target_os = "windows")]
fn key_inputs_on(
    plan: &[(u16, bool)],
    layout: windows::Win32::UI::Input::KeyboardAndMouse::HKL,
) -> Vec<windows::Win32::UI::Input::KeyboardAndMouse::INPUT> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyboardLayout, MapVirtualKeyExW, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS,
        KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC_EX, VIRTUAL_KEY,
    };
    plan.iter()
        .map(|&(vk, up)| {
            // 0 = a layout Windows does not know, or one without this key: then
            // ours, and with neither the key goes out by its virtual key alone.
            let on = |l| unsafe { MapVirtualKeyExW(u32::from(vk), MAPVK_VK_TO_VSC_EX, l) };
            let mapped = Some(on(layout))
                .filter(|&m| m != 0)
                .unwrap_or_else(|| on(unsafe { GetKeyboardLayout(0) }));
            let (scan, extended) = scan_code(vk, mapped);
            let mut flags = KEYBD_EVENT_FLAGS(0);
            if up {
                flags |= KEYEVENTF_KEYUP;
            }
            if extended {
                flags |= KEYEVENTF_EXTENDEDKEY;
            }
            INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 {
                    ki: KEYBDINPUT {
                        wVk: VIRTUAL_KEY(vk),
                        wScan: scan,
                        dwFlags: flags,
                        time: 0,
                        dwExtraInfo: 0,
                    },
                },
            }
        })
        .collect()
}

#[cfg(test)]
#[path = "key_input_tests.rs"]
mod tests;
