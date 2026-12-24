// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (the clipboard while a text of ours is on it)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// IS THE PERSON ABOUT TO PASTE SOMETHING OF THEIR OWN?
//
// While a text of ours is on the clipboard, their Ctrl+V would paste ours again. So the thread
// that keeps the clipboard asks Windows now and then whether Ctrl or the right mouse button is
// down, and then gives the clipboard back (`paste_rules::is_over`; coordinator 2026-12-23).
//
// It is no keyboard hook, and it looks at these two and nothing else, only while a text of ours is
// on the clipboard. What it sees is written nowhere, the log included. Where Windows does not
// tell (a window of an administrator is in front), the clipboard goes back when its time is over.

use std::sync::Mutex;
use std::time::{Duration, Instant};

/// When keys of our own with a Ctrl in them were last made up: the Ctrl+V of this text and of the
/// next, and the control keys sent from the phone. Every one of them comes from `key_input.rs`.
#[cfg(target_os = "windows")]
static OURS: Ours = Ours(Mutex::new(None));
/// So long after that, a Ctrl may be ours. They go out at once; this is for a busy PC. A person's
/// Ctrl that is still down afterwards counts then.
const OURS_FOR: Duration = Duration::from_millis(200);

struct Ours(Mutex<Option<Instant>>);

impl Ours {
    fn note(&self, plan: &[(u16, bool)]) {
        // VK_CONTROL, VK_LCONTROL, VK_RCONTROL.
        if plan.iter().any(|(vk, _)| matches!(vk, 0x11 | 0xA2 | 0xA3)) {
            *self.0.lock().unwrap_or_else(|p| p.into_inner()) = Some(Instant::now());
        }
    }

    fn may_be_down(&self) -> bool {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).is_some_and(|t| t.elapsed() < OURS_FOR)
    }
}

#[cfg(target_os = "windows")]
pub(super) fn these_are_ours(plan: &[(u16, bool)]) {
    OURS.note(plan);
}

/// One for every text on the clipboard. A key that was down already when it began (a shortcut
/// that starts a recording, say) counts only after it was up once.
#[derive(Debug, Default)]
pub(super) struct PersonKeys {
    been_up: [bool; 2],
}

impl PersonKeys {
    #[cfg(target_os = "windows")]
    pub fn asked(&mut self) -> bool {
        self.asked_with(&OURS, down)
    }

    /// `down` = Ctrl, the right mouse button.
    fn asked_with(&mut self, ours: &Ours, down: impl FnOnce() -> [bool; 2]) -> bool {
        // In this order: ours are noted down before they are sent.
        let down = down();
        if ours.may_be_down() {
            return false;
        }
        let mut asked = false;
        for (up, down) in self.been_up.iter_mut().zip(down) {
            asked |= down && *up;
            *up |= !down;
        }
        asked
    }
}

#[cfg(target_os = "windows")]
fn down() -> [bool; 2] {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    unsafe {
        // Windows answers for the button itself, and a left-handed mouse has them the other way.
        let menu = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_LBUTTON } else { VK_RBUTTON };
        [VK_CONTROL, menu].map(|k| GetAsyncKeyState(i32::from(k.0)) < 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: [bool; 2] = [false, false];
    const CTRL: [bool; 2] = [true, false];
    const MENU: [bool; 2] = [false, true];

    #[test]
    fn only_a_key_the_person_presses_now_counts() {
        let ours = Ours(Mutex::new(None));
        let mut k = PersonKeys::default();
        assert!(!k.asked_with(&ours, || NONE) && !k.asked_with(&ours, || NONE));
        assert!(k.asked_with(&ours, || CTRL) && !k.asked_with(&ours, || NONE) && k.asked_with(&ours, || MENU));

        // Down since before the text was on the clipboard.
        let mut k = PersonKeys::default();
        assert!(!k.asked_with(&ours, || [true, true]) && !k.asked_with(&ours, || [true, true]));
        assert!(!k.asked_with(&ours, || CTRL), "the button went up, Ctrl was down all the time");
        assert!(k.asked_with(&ours, || [true, true]), "the button was pressed anew");
        assert!(!k.asked_with(&ours, || NONE) && k.asked_with(&ours, || CTRL));

        // Ours: sent between the two looks, and as a control key of the phone (Ctrl+Z).
        let mut k = PersonKeys::default();
        assert!(!k.asked_with(&ours, || NONE));
        ours.note(&[(0x11, false), (0x5A, false), (0x5A, true), (0x11, true)]);
        assert!(!k.asked_with(&ours, || CTRL));
        std::thread::sleep(OURS_FOR);
        assert!(k.asked_with(&ours, || CTRL), "still down long after ours is up: the person's");

        // A key of ours without Ctrl says nothing.
        ours.note(&[(0x0D, false), (0x0D, true)]);
        assert!(k.asked_with(&ours, || CTRL));
    }
}
