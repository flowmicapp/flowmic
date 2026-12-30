// SPEC-REF: docs/rebuild/07-DESKTOP-SPEC.md §2 (NR-418), 15 §3 (a key that waited too long)
//
// A key from the phone that stood behind another delivery (`inject_queue::submit_within`).

use std::cell::Cell;
use std::time::Duration;

use super::control::press;
use super::*;
use crate::socket::control_row::{build_key_receipt, REASON_FAILED};

/// Never the window in front: no test of this file may press a key for real.
const NOT_IN_FRONT: u64 = 0xDEAD_0418;

thread_local! {
    static RAISED: Cell<usize> = const { Cell::new(0) };
    static PRESSED: Cell<usize> = const { Cell::new(0) };
}

fn raise(_hwnd: u64) -> bool {
    RAISED.with(|c| c.set(c.get() + 1));
    true
}

fn send(_seq: &[inject::KeyChord], _hwnd: u64) -> Result<(), inject::FlowKeyError> {
    PRESSED.with(|c| c.set(c.get() + 1));
    Ok(())
}

fn refuse(hwnd: u64) -> bool {
    raise(hwnd);
    false
}

fn press_after(kind: &str, waited: Duration) -> (control::ControlKeyRun, usize, usize) {
    press_with(kind, waited, raise)
}

/// Presses `kind` for a window that is not in front, `waited` after the key arrived.
fn press_with(kind: &str, waited: Duration, switch: inject::FocusSwitcher) -> (control::ControlKeyRun, usize, usize) {
    let aim = Aim {
        target: Some((NOT_IN_FRONT, "Untitled".into(), "notepad".into())),
        lock: 0,
        at: Instant::now().checked_sub(waited).expect("the machine is up longer than that"),
    };
    (RAISED.with(Cell::take), PRESSED.with(Cell::take));
    let run = press(kind, &None, &aim, switch, send);
    (run, RAISED.with(Cell::take), PRESSED.with(Cell::take))
}

#[test]
fn a_key_that_waited_raises_no_window_and_is_not_pressed() {
    let (run, raised, pressed) = press_after("enter", Duration::from_secs(2));
    assert_eq!((raised, pressed), (0, 0), "the person is in another window by now");
    assert_eq!(run.row, Some(ControlOutcome::ForegroundRefused));
    assert_eq!(run.receipt, KeyReceipt::Refused(REASON_FAILED));
}

/// Positive control, and today's behaviour: the window locked when speaking began.
#[test]
fn a_key_that_did_not_wait_still_brings_its_window_forward() {
    let (run, raised, pressed) = press_after("enter", Duration::ZERO);
    assert_eq!((raised, pressed), (1, 1));
    assert_eq!(run.receipt, KeyReceipt::Ok);
}

/// A punctuation key goes through the text pipeline. `delivery_test_sink` cannot be used here:
/// it answers the window switch itself. `refuse` keeps the test from typing for real.
#[test]
fn a_punctuation_key_that_waited_raises_no_window_either() {
    let (run, raised, _) = press_with("punct_period", Duration::from_secs(2), refuse);
    assert_eq!(raised, 0, "it only looks which window is in front");
    assert_eq!(run.receipt, KeyReceipt::Refused(REASON_FAILED));
    let (_, raised, _) = press_with("punct_period", Duration::ZERO, refuse);
    assert_eq!(raised, 1, "positive control: one that did not wait asks for its window");
}

/// What the phone is told when the time limit passes: a frame phones have understood since
/// MP-14, with no new word in it.
#[test]
fn a_key_that_is_too_late_says_that_it_was_not_pressed() {
    let waited = Duration::from_millis(5_002);
    let enter = control_key_too_late("enter", waited);
    assert_eq!(enter.row, Some(ControlOutcome::TooLate));
    assert_eq!(
        build_key_receipt("enter", Some("r1"), enter.receipt),
        serde_json::json!({ "kind": "enter", "ok": false, "reason": "failed", "request_id": "r1" })
    );
    let dot = control_key_too_late("punct_period", waited);
    assert!(dot.row.is_none(), "a punctuation key never mints a row");
    assert_eq!(dot.receipt, KeyReceipt::Refused(REASON_FAILED));
    let unknown = control_key_too_late("escape", waited);
    assert!(unknown.row.is_none());
    assert_eq!(unknown.receipt, KeyReceipt::Refused(REASON_UNSUPPORTED_HERE), "true however long it waited");
    let line = ChordExit::TooLate(waited).line("enter", None, 1);
    assert!(line.contains("NOT sent") && line.contains("5002 ms"), "{line}");
}
