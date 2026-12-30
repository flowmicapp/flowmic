use std::sync::{Arc, Mutex};

use super::*;
use crate::focus::state::{FocusEvent, FocusStateMachine};
use crate::socket::dedup::InjectDeduper;

fn in_front_of(app: &str, title: &str) -> InjectHandles {
    let mut fsm = FocusStateMachine::new(1_000);
    let _ = fsm.handle(FocusEvent::ForegroundChanged { hwnd: 7, app_name: app.into(), window_title: title.into() }, 1);
    // Locked, because without a lock the window that is really in front of the machine running
    // this test wins (`choose_target`): on a Mac with somebody's desktop that is their program.
    let _ = fsm.handle(FocusEvent::SpeakStarted, 2);
    InjectHandles {
        allowlist: Arc::new(None),
        fsm: Arc::new(Mutex::new(fsm)),
        lock_deadline: Arc::new(Mutex::new(None)),
        deduper: Arc::new(Mutex::new(InjectDeduper::new(64, 1500))),
    }
}

/// NR-424: "Inject again" on a row, into a window that shows another computer. The answer goes
/// straight to our own page, not through `forward_verdict`, and has to say the same.
#[test]
fn inject_again_into_a_window_of_another_computer_says_so() {
    let to = |app: &str, title: &str| {
        let h = in_front_of(app, title);
        let mut said = None;
        let _ = crate::inject::delivery_test_sink::recording(|| said = reinject_text_with_handles(&h, "hello", "en-1", &h.aim()));
        let said = said.expect("an answer");
        assert_eq!(said["ok"], true, "{said}");
        said.get("to_other_computer").cloned()
    };
    assert_eq!(to("rustdesk", "123 456 789 - RustDesk"), Some(Value::from(true)));
    assert_eq!(to("notepad", "notes"), None);
}
