// NR-267-A — tests for the short-lived ELEVATED refusal memory (socket/dedup_elevated.rs)
// as `run_inject` composes it. A separate file because inject_ops_tests.rs sits near the
// 800-line cap; a child of inject_ops, so it drives the same `run_inject` the socket does.
//
// HOW THESE STAY OFF THE KEYBOARD: every target is a bogus HWND. An equal-integrity frame
// therefore reaches Stage 1, where the real `SetForegroundWindow` answers FALSE and the
// pipeline returns INJECT_FOCUS_LOST before any key or clipboard write. The elevated frame
// is refused by the UIPI hook before Stage 1, through the thread-local test facts.
//
// THE OBSERVABLES for "did not look, did not touch":
//   · `uipi::take_seen()` — every window the pipeline's UIPI hook judged. Empty ⇒ the
//     pipeline was never entered.
//   · the FSM still `SpeakingLocked` ⇒ no `InjectStarted` ⇒ no Stage 1 ⇒ no
//     `SetForegroundWindow`, no clipboard, no `SendInput` (they all live inside it).
// Each negative assertion has a positive control in the same harness that moves both.

use super::*;
use crate::socket::dedup::elevated::{ElevatedRefusalAction, ELEVATED_MEMORY_CAP, ELEVATED_MEMORY_MS};
use inject::uipi::{take_seen, with_test_facts, IntegrityReading::Rid, UipiFacts};

const HWND_ELEVATED: u64 = 0x00E1_E000;
const HWND_ORDINARY: u64 = 0x00A1_A000;

/// An FSM speaking-locked onto `hwnd` (process `notepad`), as if that window is in front.
fn locked_on(hwnd: u64) -> Mutex<FocusStateMachine> {
    let m = Mutex::new(FocusStateMachine::new(1_000));
    {
        let mut g = m.lock().unwrap();
        let _ = g.handle(
            FocusEvent::ForegroundChanged {
                hwnd,
                app_name: "notepad".to_string(),
                window_title: format!("window {hwnd:x}"),
            },
            1,
        );
        let _ = g.handle(FocusEvent::SpeakStarted, 2);
    }
    m
}

fn allow() -> Option<Vec<String>> {
    Some(vec!["notepad".to_string()])
}

fn elevated_facts() -> UipiFacts {
    UipiFacts { sender: Rid(0x2000), sender_ui_access: Some(false), target: Rid(0x3000), target_pid: 42 }
}

fn text_req(rid: &str, origin: inject::InjectOrigin) -> wire::InjectRequest {
    wire::InjectRequest {
        text: "hello there".to_string(),
        source: "stt".to_string(),
        request_id: Some(rid.to_string()),
        entry_id: Some(format!("eid-{rid}")),
        image_b64: None,
        image_mime: None,
        origin,
        origin_stated: true,
        user_resend: false,
    }
}

fn still_locked(fsm: &Mutex<FocusStateMachine>) -> bool {
    matches!(fsm.lock().unwrap().state(), FocusState::SpeakingLocked { .. })
}

/// Refuse `req` against an elevated window in front; returns the refusal frame.
fn refuse_once(req: &wire::InjectRequest, dedup: &Mutex<InjectDeduper>) -> Value {
    let fsm = locked_on(HWND_ELEVATED);
    let _ = take_seen();
    let out = {
        let _g = with_test_facts(elevated_facts());
        run_inject(req, &allow(), &fsm, &Mutex::new(None), dedup, TargetIntent::LiveForeground)
            .expect("a refusal is answered")
    };
    assert_eq!(out["error"], serde_json::json!(error_codes::INJECT_TARGET_ELEVATED), "precondition: refused");
    assert_eq!(take_seen(), vec![HWND_ELEVATED], "precondition: judged on the elevated window");
    out
}

/// 🔴 THE HOLE: refused, the user switches to an ordinary window, an old phone re-sends
/// the same id inside its live window ⇒ the refusal is replayed, the new window is never
/// read or touched. Positive control: a different id in the same harness reaches Stage 1.
#[test]
fn a_resent_elevated_refusal_is_replayed_without_touching_the_window_now_in_front() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let req = text_req("rid-same", inject::InjectOrigin::Live);
    let first = refuse_once(&req, &dedup);

    // The user is now in an ORDINARY window (equal integrity: the default test facts).
    let fsm = locked_on(HWND_ORDINARY);
    let dl = Mutex::new(None);
    let again = run_inject(&req, &allow(), &fsm, &dl, &dedup, TargetIntent::LiveForeground).expect("answered");
    assert_eq!(again, first, "the first refusal is replayed verbatim (ids echoed, same verdict)");
    assert_eq!(take_seen(), Vec::<u64>::new(), "the window now in front was never judged");
    assert!(still_locked(&fsm), "no InjectStarted ⇒ no focus switch, no clipboard, no key");
    assert!(dl.lock().unwrap().is_none());

    // POSITIVE CONTROL: a different id in the SAME harness goes through to the pipeline.
    let other = run_inject(&text_req("rid-other", inject::InjectOrigin::Live), &allow(), &fsm, &dl, &dedup, TargetIntent::LiveForeground)
        .expect("answered");
    assert_eq!(take_seen(), vec![HWND_ORDINARY], "a fresh id is judged on the window in front");
    assert_eq!(other["error"], serde_json::json!(error_codes::INJECT_FOCUS_LOST), "reached Stage 1 (bogus hwnd)");
    assert!(!still_locked(&fsm), "the fresh id entered the pipeline");
    assert_eq!(dedup.lock().unwrap().elevated_refusal_count(), 1, "only the ELEVATED outcome is remembered");
}

/// Past the window the same id is judged afresh — the old phone's resend works again.
#[test]
fn after_the_window_the_same_id_is_judged_afresh() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let stale_at = (crate::socket::client::now_millis().max(0) as u64) - ELEVATED_MEMORY_MS - 1_000;
    let seeded = serde_json::json!({ "ok": false, "mode": "cached", "error": error_codes::INJECT_TARGET_ELEVATED });
    dedup.lock().unwrap().remember_elevated_refusal(Some("rid-stale"), &seeded, stale_at);

    let fsm = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let out = run_inject(&text_req("rid-stale", inject::InjectOrigin::Live), &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
        .expect("answered");
    assert_eq!(take_seen(), vec![HWND_ORDINARY], "expired ⇒ the ordinary path judges the window in front");
    assert_eq!(out["error"], serde_json::json!(error_codes::INJECT_FOCUS_LOST));
}

/// A deferred re-send keeps its own answer (never auto-typed, named as deferred).
#[test]
fn a_deferred_resend_of_a_remembered_refusal_keeps_the_deferred_answer() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    refuse_once(&text_req("rid-d", inject::InjectOrigin::Live), &dedup);
    let fsm = locked_on(HWND_ORDINARY);
    let out = run_inject(&text_req("rid-d", inject::InjectOrigin::Deferred), &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
        .expect("answered");
    assert_eq!(out["error"], serde_json::json!(error_codes::INJECT_DEFERRED_NOT_AUTOINJECTED));
    assert!(still_locked(&fsm));
}

/// Pictures take the same memory: a refused paste is not re-pasted into the next window.
#[test]
fn a_refused_picture_resent_is_replayed_too() {
    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let mut req = text_req("rid-img", inject::InjectOrigin::Live);
    req.source = "image".to_string();
    req.text = String::new();
    req.image_b64 = Some(PNG_1X1.to_string());
    req.image_mime = Some("image/png".to_string());
    if cfg!(target_os = "linux") {
        // Linux has no picture paste: inject/image.rs `decode_pixels` (the
        // not-Windows, not-macOS arm) refuses every picture, and
        // inject/pipeline.rs `inject_image_with_probe` returns that refusal on the
        // PAYLOAD, before any window is looked at. So no elevated refusal exists
        // to replay here. What must hold instead: in front of the elevated window
        // and then the ordinary one, the picture is refused as unsupported and
        // neither window is judged. (The FSM is NOT a usable observable on this
        // path: measured on Linux, it leaves SpeakingLocked even though the
        // refusal comes before any focus or clipboard step.) Public CI for
        // 0.3.118, verify-linux: the Windows-only precondition below failed with
        // INJECT_IMAGE_UNSUPPORTED.
        for hwnd in [HWND_ELEVATED, HWND_ORDINARY] {
            let fsm = locked_on(hwnd);
            let _ = take_seen();
            let out = {
                let _g = with_test_facts(elevated_facts());
                run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
                    .expect("answered")
            };
            assert_eq!(out["error"], serde_json::json!(error_codes::INJECT_IMAGE_UNSUPPORTED), "hwnd {hwnd:x}");
            assert_eq!(take_seen(), Vec::<u64>::new(), "no window judged (hwnd {hwnd:x})");
        }
        return;
    }
    let first = refuse_once(&req, &dedup);

    let fsm = locked_on(HWND_ORDINARY);
    let again = run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground).expect("answered");
    assert_eq!(again, first);
    assert_eq!(take_seen(), Vec::<u64>::new());
    assert!(still_locked(&fsm), "no focus switch, no clipboard write");
}

// ── the memory itself ────────────────────────────────────────────────────────

#[test]
fn the_memory_is_bounded_and_evicts_the_oldest() {
    let mut d = InjectDeduper::new(64, 1500);
    let v = serde_json::json!({ "error": error_codes::INJECT_TARGET_ELEVATED });
    for i in 0..ELEVATED_MEMORY_CAP + 10 {
        d.remember_elevated_refusal(Some(&format!("r{i}")), &v, 1_000_000 + i as u64);
    }
    assert_eq!(d.elevated_refusal_count(), ELEVATED_MEMORY_CAP);
    let now = 1_000_000 + ELEVATED_MEMORY_CAP as u64 + 10;
    assert!(
        matches!(d.check_or_clear_elevated_refusal(Some("r0"), now, false), ElevatedRefusalAction::None),
        "oldest evicted"
    );
    assert!(
        matches!(
            d.check_or_clear_elevated_refusal(Some(&format!("r{}", ELEVATED_MEMORY_CAP + 9)), now, false),
            ElevatedRefusalAction::Replay(..)
        ),
        "newest kept"
    );
}

#[test]
fn the_window_is_105_s_symmetric_and_never_refreshed_by_a_replay() {
    assert_eq!(ELEVATED_MEMORY_MS, 105_000, "60 s live window + 45 s in-flight watchdog");
    let mut d = InjectDeduper::new(64, 1500);
    let v = serde_json::json!({});
    let t0 = 10_000_000;
    d.remember_elevated_refusal(Some("r"), &v, t0);
    assert_eq!(
        match d.check_or_clear_elevated_refusal(Some("r"), t0 + 100_000, false) {
            ElevatedRefusalAction::Replay(_, age) => Some(age),
            _ => None,
        },
        Some(100_000)
    );
    // A replay did not refresh it: still measured from t0, so 105 s + 1 ms is gone.
    assert!(matches!(
        d.check_or_clear_elevated_refusal(Some("r"), t0 + ELEVATED_MEMORY_MS + 1, false),
        ElevatedRefusalAction::None
    ));
    // A wall clock that jumps BACKWARDS past the window does not keep it alive either.
    d.remember_elevated_refusal(Some("b"), &v, t0);
    assert!(matches!(
        d.check_or_clear_elevated_refusal(Some("b"), t0 - ELEVATED_MEMORY_MS - 1, false),
        ElevatedRefusalAction::None
    ));
    // No id ⇒ nothing to key on ⇒ nothing remembered.
    d.remember_elevated_refusal(None, &v, t0);
    assert_eq!(d.elevated_refusal_count(), 0);
}

/// NR-290: a panic while the table lock was held (poison) must not stop `run_inject`
/// from judging and answering. The refusal (`classify_claiming`, `remember_elevated_refusal`)
/// and its replay (`check_or_clear_elevated_refusal`) both go through the poisoned table.
#[test]
fn a_poisoned_dedup_table_still_refuses_and_replays() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let poisoner = std::thread::scope(|s| {
        s.spawn(|| {
            let _held = dedup.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            panic!("NR-290 test: a panic while holding the dedup table (expected)");
        })
        .join()
    });
    assert!(poisoner.is_err() && dedup.is_poisoned(), "precondition: the table is poisoned");

    let req = text_req("rid-poisoned", inject::InjectOrigin::Live);
    let first = refuse_once(&req, &dedup);
    let fsm = locked_on(HWND_ORDINARY);
    let again = run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground).expect("answered");
    assert_eq!(again, first, "the remembered refusal is replayed through the recovered table");
    assert_eq!(take_seen(), Vec::<u64>::new(), "the window now in front was never judged");
    assert!(still_locked(&fsm));
}

#[test]
fn a_windows_password_box_refusal_is_replayed_for_same_id_until_new_id_or_local_reinject() {
    use inject::delivery_test_sink::recording;
    use inject::field_check::{with_test_facts as with_field_facts, FieldFacts, UiaFocusReading};

    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let req = text_req("rid-pw", inject::InjectOrigin::Live);
    let pw_facts = FieldFacts {
        fg_hwnd: 0x1001,
        fg_pid: 4242,
        uia: Some(UiaFocusReading {
            answered: true,
            is_password: true,
            pid: 4242,
            fg_before: 0x1001,
            fg_after: 0x1001,
            ..Default::default()
        }),
        ..FieldFacts::none()
    };

    let mut outcomes = Vec::new();
    let sent = recording(|| {
        let first = {
            let _pw = with_field_facts(pw_facts);
            let fsm = locked_on(HWND_ORDINARY);
            let _ = take_seen();
            run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
                .expect("password refusal answered")
        };
        assert_eq!(first["ok"], false);
        assert_eq!(first["mode"], "cached");
        assert_eq!(first["error"], serde_json::json!(error_codes::INJECT_SECURE_INPUT_ACTIVE));
        outcomes.push(first.clone());

        // Focus moves to an ordinary non-password window (default FieldFacts::none()).
        // The phone's automatic retry with the same request_id must replay the refusal.
        let fsm = locked_on(HWND_ORDINARY);
        let _ = take_seen();
        let replay = run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("replayed");
        assert_eq!(replay, first, "same refusal replayed without touching the new window");
        assert_eq!(take_seen(), Vec::<u64>::new(), "pipeline was not entered on replay");
        assert!(still_locked(&fsm), "no InjectStarted on replay");

        // "Insert again" on PC timeline (no request_id) and resend with a new request_id still work.
        let local = wire::local_reinject_request("hello there", "eid-pw");
        let local_out = run_inject(&local, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("local reinject answered");
        assert_eq!(local_out["ok"], true);

        let fsm_new = locked_on(HWND_ORDINARY);
        let fresh = run_inject(
            &text_req("rid-pw-new", inject::InjectOrigin::Live),
            &allow(),
            &fsm_new,
            &Mutex::new(None),
            &dedup,
            TargetIntent::LiveForeground,
        )
        .expect("fresh request_id answered");
        assert_eq!(fresh["ok"], true);
    });
    assert_eq!(sent, vec!["hello there ".to_string(), "hello there ".to_string()]);
}

#[test]
fn macos_secure_input_refusal_is_not_remembered_and_rejudges_on_retry() {
    use inject::delivery_test_sink::recording;
    use inject::preflight::{with_test_facts as with_preflight_facts, SyntheticInputFacts};

    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let req = text_req("rid-mac-secure", inject::InjectOrigin::Live);

    let sent = recording(|| {
        let first = {
            let _mac = with_preflight_facts(SyntheticInputFacts {
                accessibility_trusted: true,
                secure_event_input: true,
            });
            let fsm = locked_on(HWND_ORDINARY);
            run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
                .expect("macos secure input refusal answered")
        };
        assert_eq!(first["ok"], false);
        assert_eq!(first["mode"], "cached");
        assert_eq!(first["error"], serde_json::json!(error_codes::INJECT_SECURE_INPUT_ACTIVE));
        assert_eq!(dedup.lock().unwrap().elevated_refusal_count(), 0, "macOS preflight must not populate short-lived memory");

        // Secure Input turns off; phone's automatic retry with the same request_id proceeds.
        let fsm = locked_on(HWND_ORDINARY);
        let retry = run_inject(&req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("retry answered");
        assert_eq!(retry["ok"], true);
    });
    assert_eq!(sent, vec!["hello there ".to_string()]);
}

#[test]
fn a_remembered_windows_password_refusal_keeps_deferred_and_expires_after_window() {
    use inject::delivery_test_sink::recording;
    use inject::field_check::{with_test_facts as with_field_facts, FieldFacts, UiaFocusReading};

    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let pw_facts = FieldFacts {
        fg_hwnd: 0x1001,
        fg_pid: 4242,
        uia: Some(UiaFocusReading {
            answered: true,
            is_password: true,
            pid: 4242,
            fg_before: 0x1001,
            fg_after: 0x1001,
            ..Default::default()
        }),
        ..FieldFacts::none()
    };

    let sent = recording(|| {
        {
            let _pw = with_field_facts(pw_facts);
            let fsm = locked_on(HWND_ORDINARY);
            let out = run_inject(
                &text_req("rid-pw-def", inject::InjectOrigin::Live),
                &allow(),
                &fsm,
                &Mutex::new(None),
                &dedup,
                TargetIntent::LiveForeground,
            )
            .expect("refused");
            assert_eq!(out["error"], serde_json::json!(error_codes::INJECT_SECURE_INPUT_ACTIVE));
        }

        // Deferred resend still keeps its own deferred verdict.
        let fsm = locked_on(HWND_ORDINARY);
        let def_out = run_inject(
            &text_req("rid-pw-def", inject::InjectOrigin::Deferred),
            &allow(),
            &fsm,
            &Mutex::new(None),
            &dedup,
            TargetIntent::LiveForeground,
        )
        .expect("deferred answered");
        assert_eq!(def_out["error"], serde_json::json!(error_codes::INJECT_DEFERRED_NOT_AUTOINJECTED));

        // Expired password refusal is judged afresh.
        let stale_at = (crate::socket::client::now_millis().max(0) as u64) - ELEVATED_MEMORY_MS - 1_000;
        let seeded = serde_json::json!({ "ok": false, "mode": "cached", "error": error_codes::INJECT_SECURE_INPUT_ACTIVE });
        dedup.lock().unwrap().remember_elevated_refusal(Some("rid-pw-stale"), &seeded, stale_at);
        let fsm2 = locked_on(HWND_ORDINARY);
        let fresh = run_inject(
            &text_req("rid-pw-stale", inject::InjectOrigin::Live),
            &allow(),
            &fsm2,
            &Mutex::new(None),
            &dedup,
            TargetIntent::LiveForeground,
        )
        .expect("expired answered");
        assert_eq!(fresh["ok"], true);
    });
    assert_eq!(sent, vec!["hello there ".to_string()]);
}

#[test]
fn should_remember_cached_refusal_only_for_elevated_and_field_check_password() {
    use inject::pipeline::RefusalOrigin;
    assert!(should_remember_cached_refusal(Some(error_codes::INJECT_TARGET_ELEVATED), RefusalOrigin::Other));
    assert!(should_remember_cached_refusal(Some(error_codes::INJECT_TARGET_ELEVATED), RefusalOrigin::FieldCheck));
    assert!(should_remember_cached_refusal(Some(error_codes::INJECT_SECURE_INPUT_ACTIVE), RefusalOrigin::FieldCheck));
    assert!(!should_remember_cached_refusal(Some(error_codes::INJECT_SECURE_INPUT_ACTIVE), RefusalOrigin::Other));
    assert!(!should_remember_cached_refusal(Some(error_codes::INJECT_NO_TEXT_TARGET), RefusalOrigin::FieldCheck));
    assert!(!should_remember_cached_refusal(Some(error_codes::INJECT_FOCUS_LOST), RefusalOrigin::Other));
    assert!(!should_remember_cached_refusal(None, RefusalOrigin::FieldCheck));
}

#[test]
fn password_box_refusal_is_replayed_on_auto_retry_but_cleared_by_user_resend() {
    use inject::delivery_test_sink::recording;
    use inject::field_check::{with_test_facts as with_field_facts, FieldFacts, UiaFocusReading};

    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let auto_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello there",
        "source": "stt",
        "request_id": "rid-pw-ur",
        "entry_id": "eid-pw-ur",
        "inject_origin": "live",
    }))
    .unwrap();
    let pw_facts = FieldFacts {
        fg_hwnd: 0x1001,
        fg_pid: 4242,
        uia: Some(UiaFocusReading {
            answered: true,
            is_password: true,
            pid: 4242,
            fg_before: 0x1001,
            fg_after: 0x1001,
            ..Default::default()
        }),
        ..FieldFacts::none()
    };

    let sent = recording(|| {
        let first = {
            let _pw = with_field_facts(pw_facts);
            let fsm = locked_on(HWND_ORDINARY);
            let _ = take_seen();
            run_inject(&auto_req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
                .expect("password refusal answered")
        };
        assert_eq!(first["ok"], false);
        assert_eq!(first["mode"], "cached");
        assert_eq!(first["error"], serde_json::json!(error_codes::INJECT_SECURE_INPUT_ACTIVE));
        assert_eq!(dedup.lock().unwrap().elevated_refusal_count(), 1);

        // Focus moves to an ordinary window: automatic retry without user_resend replays the refusal.
        let fsm_auto = locked_on(HWND_ORDINARY);
        let _ = take_seen();
        let auto_retry = run_inject(&auto_req, &allow(), &fsm_auto, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("replayed");
        assert_eq!(auto_retry, first);
        assert_eq!(take_seen(), Vec::<u64>::new(), "auto retry must not enter pipeline");
        assert!(still_locked(&fsm_auto));

        // User presses Resend -> user_resend: true clears the remembered password refusal and tries once.
        let resend_req = wire::parse_inject_request(&serde_json::json!({
            "text": "hello there",
            "source": "stt",
            "request_id": "rid-pw-ur",
            "entry_id": "eid-pw-ur",
            "inject_origin": "live",
            "user_resend": true,
        }))
        .unwrap();
        let fsm_resend = locked_on(HWND_ORDINARY);
        let _ = take_seen();
        let resent = run_inject(&resend_req, &allow(), &fsm_resend, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("user_resend answered");
        assert_eq!(resent["ok"], true);
        assert_eq!(take_seen(), vec![1], "user_resend entered pipeline and probed test-sink target once");
        assert!(!still_locked(&fsm_resend), "entered pipeline once");
        assert_eq!(dedup.lock().unwrap().elevated_refusal_count(), 0, "cleared password refusal memory");

        // A duplicate copy of the user_resend frame replays the typed result and does not type twice.
        let fsm_dup = locked_on(HWND_ORDINARY);
        let _ = take_seen();
        let dup = run_inject(&resend_req, &allow(), &fsm_dup, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
            .expect("replayed typed result");
        assert_eq!(dup, resent);
        assert_eq!(take_seen(), Vec::<u64>::new());
        assert!(still_locked(&fsm_dup));
    });
    assert_eq!(sent, vec!["hello there ".to_string()]);
}

#[test]
fn user_resend_forgets_remembered_refusal_and_tries_once_within_window() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let auto_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello there",
        "source": "stt",
        "request_id": "rid-ur-1",
        "entry_id": "eid-ur-1",
        "inject_origin": "live",
    }))
    .unwrap();
    let first = refuse_once(&auto_req, &dedup);

    // Within 105 s: automatic retry (no user_resend) replays refusal without reading window.
    let fsm = locked_on(HWND_ORDINARY);
    let dl = Mutex::new(None);
    let auto_retry = run_inject(&auto_req, &allow(), &fsm, &dl, &dedup, TargetIntent::LiveForeground).expect("answered");
    assert_eq!(auto_retry, first);
    assert_eq!(take_seen(), Vec::<u64>::new());
    assert!(still_locked(&fsm));

    // User presses Resend -> wire carries user_resend: true -> forgets refusal and tries once.
    let resend_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello there",
        "source": "stt",
        "request_id": "rid-ur-1",
        "entry_id": "eid-ur-1",
        "inject_origin": "live",
        "user_resend": true,
    }))
    .unwrap();
    let tried = run_inject(&resend_req, &allow(), &fsm, &dl, &dedup, TargetIntent::LiveForeground).expect("answered");
    assert_eq!(take_seen(), vec![HWND_ORDINARY], "user_resend must forget cached refusal and probe live window");
    assert_eq!(tried["error"], serde_json::json!(error_codes::INJECT_FOCUS_LOST));
    assert!(!still_locked(&fsm), "entered pipeline once");
    assert_eq!(dedup.lock().unwrap().elevated_refusal_count(), 0, "cleared old refusal memory");
}

#[test]
fn user_resend_never_overrides_already_typed_or_repeats_typing() {
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let typed = serde_json::json!({
        "ok": true,
        "mode": "sendinput",
        "request_id": "rid-typed-ur",
        "entry_id": "eid-typed-ur",
    });
    dedup.lock().unwrap().record("stt", Some("rid-typed-ur"), "hello", &typed, 1_000);
    // Even if an earlier elevated refusal were somehow seeded alongside it, typed wins.
    let old_refusal = serde_json::json!({ "ok": false, "mode": "cached", "error": error_codes::INJECT_TARGET_ELEVATED });
    dedup.lock().unwrap().remember_elevated_refusal(Some("rid-typed-ur"), &old_refusal, 1_000);

    let resend_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello",
        "source": "stt",
        "request_id": "rid-typed-ur",
        "entry_id": "eid-typed-ur",
        "inject_origin": "live",
        "user_resend": true,
    }))
    .unwrap();
    let fsm = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let out = run_inject(&resend_req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
        .expect("replayed");
    assert_eq!(out, typed, "user_resend must replay typed result verbatim");
    assert_eq!(take_seen(), Vec::<u64>::new(), "already typed -> never enters pipeline");
    assert!(still_locked(&fsm));
}

#[test]
fn user_resend_repeats_and_disk_ledger_and_in_flight_never_type_twice() {
    use crate::socket::dedup::claim::{classify_claiming, Claimed, CLAIM_WAIT_BUDGET};
    use std::thread;
    use std::time::Duration;

    // 1. After user_resend tries once and types, a repeated copy of the same frame
    // replays the typed result and does not re-enter the pipeline.
    let dedup = Mutex::new(InjectDeduper::new(64, 1500));
    let req0 = text_req("rid-repeat-ur", inject::InjectOrigin::Live);
    refuse_once(&req0, &dedup);

    let resend_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello there",
        "source": "stt",
        "request_id": "rid-repeat-ur",
        "entry_id": "eid-repeat-ur",
        "inject_origin": "live",
        "user_resend": true,
    }))
    .unwrap();
    let fsm = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let _ = run_inject(&resend_req, &allow(), &fsm, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
        .expect("first user_resend enters pipeline");
    assert_eq!(take_seen(), vec![HWND_ORDINARY]);

    // Simulate that attempt having typed and recorded its result.
    let typed = serde_json::json!({ "ok": true, "mode": "sendinput", "request_id": "rid-repeat-ur" });
    dedup.lock().unwrap().record("stt", Some("rid-repeat-ur"), "hello there", &typed, 2_000);
    let fsm2 = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let repeated = run_inject(&resend_req, &allow(), &fsm2, &Mutex::new(None), &dedup, TargetIntent::LiveForeground)
        .expect("replayed");
    assert_eq!(repeated, typed);
    assert_eq!(take_seen(), Vec::<u64>::new());
    assert!(still_locked(&fsm2));

    // 2. Old relay strips user_resend -> honest refusal is replayed within 105 s.
    let dedup_stripped = Mutex::new(InjectDeduper::new(64, 1500));
    let refusal = refuse_once(&text_req("rid-stripped", inject::InjectOrigin::Live), &dedup_stripped);
    let stripped_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hello there",
        "source": "stt",
        "request_id": "rid-stripped",
        "inject_origin": "live",
    }))
    .unwrap();
    assert!(!stripped_req.user_resend);
    let fsm3 = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let out3 = run_inject(&stripped_req, &allow(), &fsm3, &Mutex::new(None), &dedup_stripped, TargetIntent::LiveForeground)
        .expect("refused");
    assert_eq!(out3, refusal);
    assert_eq!(take_seen(), Vec::<u64>::new());
    assert!(still_locked(&fsm3));

    // 3. On-disk typed ledger hit is never overridden by user_resend.
    let path = std::env::temp_dir().join(format!("flowmic-ur-ledger-{}.json", uuid::Uuid::new_v4()));
    {
        let mut prior = InjectDeduper::load_spec_default(path.clone());
        prior.record("stt", Some("rid-disk-ur"), "hi", &serde_json::json!({ "ok": true, "mode": "clipboard", "request_id": "rid-disk-ur" }), 1);
    }
    let disk_dedup = Mutex::new(InjectDeduper::load_spec_default(path.clone()));
    let disk_req = wire::parse_inject_request(&serde_json::json!({
        "text": "hi",
        "source": "stt",
        "request_id": "rid-disk-ur",
        "entry_id": "eid-disk-ur",
        "inject_origin": "live",
        "user_resend": true,
    }))
    .unwrap();
    let fsm4 = locked_on(HWND_ORDINARY);
    let _ = take_seen();
    let disk_out = run_inject(&disk_req, &allow(), &fsm4, &Mutex::new(None), &disk_dedup, TargetIntent::LiveForeground)
        .expect("disk replay");
    assert_eq!(disk_out["ok"], true);
    assert_eq!(disk_out["mode"], "clipboard");
    assert_eq!(take_seen(), Vec::<u64>::new());
    assert!(still_locked(&fsm4));
    let _ = std::fs::remove_file(&path);

    // 4. In-flight claim blocks user_resend until first run finishes and replays its typed result.
    let race_dedup = Mutex::new(InjectDeduper::default_spec());
    let fsm5 = locked_on(HWND_ORDINARY);
    let race_typed = serde_json::json!({ "ok": true, "mode": "sendinput", "request_id": "rid-flight-ur" });
    let Claimed::Decided { claim: Some(first), .. } =
        classify_claiming(&race_dedup, "stt", Some("rid-flight-ur"), "hello there", 1, CLAIM_WAIT_BUDGET)
    else {
        panic!("precondition: claim held");
    };
    let waited_out = thread::scope(|s| {
        let h = s.spawn(|| {
            let mut r = text_req("rid-flight-ur", inject::InjectOrigin::Live);
            r.user_resend = true;
            run_inject(&r, &allow(), &fsm5, &Mutex::new(None), &race_dedup, TargetIntent::LiveForeground)
        });
        thread::sleep(Duration::from_millis(80));
        assert!(!h.is_finished());
        race_dedup.lock().unwrap().record("stt", Some("rid-flight-ur"), "hello there", &race_typed, 2);
        drop(first);
        h.join().unwrap()
    });
    assert_eq!(waited_out, Some(race_typed));
    assert!(still_locked(&fsm5));
}
