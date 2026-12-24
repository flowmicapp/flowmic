// Which text boxes have shown a text of ours, and which keep silent. In memory only, and never
// the text: an element's id and, for a box that has an id of its own, its kind.
//
// WHY. 「The box does not show it」 is worth nothing in general: Devin's box answers one space
// whatever is in it (`readback.rs`, measured 2026-08-22). But a box in which we once saw a text
// arrive is no such box, and when it stays as it was for 8 s, `injected` would be a lie
// (Edge, page busy for 6 s, 2026-12-22: 5 of 5 texts lost, 5 times `injected`).

use std::collections::HashMap;
use std::sync::Mutex;

use crate::inject::readback::FocusReading;

#[derive(Debug, Clone, Copy, Default)]
struct Memory {
    shown: bool,
    /// Texts in a row that it never showed.
    missed: u8,
}

/// Silent this often in a row, and a box that has shown a text is not believed any more: every
/// text would be waited for 8 s and called uncertain. Not after two: a page can be stuck for
/// several texts in a row (Edge, 6 s each, 2026-12-22: the third was called `injected` again).
pub(crate) const NOT_BELIEVED_AFTER: u8 = 5;
/// Far more boxes than anybody dictates into; past it everything is forgotten.
const MOST: usize = 500;

static BOXES: Mutex<Option<HashMap<String, Memory>>> = Mutex::new(None);

fn names(b: &FocusReading) -> impl Iterator<Item = String> {
    let element = (!b.element.is_empty()).then(|| format!("{:?}", b.element));
    element.into_iter().chain(b.kind.clone())
}

fn known(b: &FocusReading) -> Memory {
    let g = BOXES.lock().unwrap_or_else(|p| p.into_inner());
    let Some(m) = g.as_ref() else { return Memory::default() };
    // The element itself knows better than its kind.
    names(b).find_map(|n| m.get(&n).copied()).unwrap_or_default()
}

fn change(b: &FocusReading, f: impl Fn(&mut Memory)) {
    let mut g = BOXES.lock().unwrap_or_else(|p| p.into_inner());
    let m = g.get_or_insert_default();
    if m.len() >= MOST {
        m.clear();
    }
    for n in names(b) {
        f(m.entry(n).or_default());
    }
}

pub(crate) fn shown(b: &FocusReading) {
    change(b, |m| *m = Memory { shown: true, missed: 0 });
}

pub(crate) fn missed(b: &FocusReading) {
    change(b, |m| m.missed = m.missed.saturating_add(1));
}

pub(crate) fn shows_our_texts(b: &FocusReading) -> bool {
    let m = known(b);
    m.shown && m.missed < NOT_BELIEVED_AFTER
}

/// A window that answers no question about its box though texts arrive in it: like a silent box.
fn window(hwnd: u64) -> FocusReading {
    FocusReading { element: Vec::new(), value: String::new(), kind: Some(format!("window {hwnd}")) }
}

/// A whole hold is over: did the window answer anything about its box?
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn window_was(hwnd: u64, mute: bool) {
    change(&window(hwnd), |m| m.missed = if mute { m.missed.saturating_add(1) } else { 0 });
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn window_is_mute(hwnd: u64) -> bool {
    known(&window(hwnd)).missed >= NOT_BELIEVED_AFTER
}

pub(crate) fn is_silent(b: &FocusReading) -> bool {
    let m = known(b);
    m.missed >= if m.shown { NOT_BELIEVED_AFTER } else { 1 }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same box after its page was loaded again: another element, the same kind.
    #[test]
    fn a_box_is_known_again_by_its_kind() {
        let b = |element: i32, kind: Option<&str>| FocusReading { element: vec![88, element], value: String::new(), kind: kind.map(Into::into) };
        shown(&b(1, Some("50004|textarea|t|Chrome|4711")));
        assert!(shows_our_texts(&b(1, None)) && shows_our_texts(&b(2, Some("50004|textarea|t|Chrome|4711"))));
        for _ in 0..NOT_BELIEVED_AFTER {
            assert!(!window_is_mute(4711));
            window_was(4711, true);
        }
        assert!(window_is_mute(4711) && !window_is_mute(4712));
        window_was(4711, false);
        assert!(!window_is_mute(4711), "it has answered");
        assert!(!shows_our_texts(&b(2, None)) && !shows_our_texts(&b(3, Some("50004|textarea|q|Chrome|4711"))));
    }
}
