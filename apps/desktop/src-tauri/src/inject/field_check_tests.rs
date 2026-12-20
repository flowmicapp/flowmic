// Stage 1c (DW-2): the pure rules, and their wiring into the text pipeline.
// The readers need a live Windows desktop; their measurements are in the
// contract (docs/rebuild/07-DESKTOP-SPEC.md §2 「焦点字段的种类（DW-2）」).

use super::*;
use crate::inject::delivery_test_sink::recording;

const FG: u32 = 4242;
const FG_HWND: u64 = 0x1001;

fn uia(class: &str, password: bool, pid: u32) -> Option<UiaFocusReading> {
    Some(UiaFocusReading {
        answered: true,
        class_name: class.into(),
        aria_role: String::new(),
        is_password: password,
        pid,
        fg_before: FG_HWND,
        fg_after: FG_HWND,
        elapsed_ms: 3,
        ..Default::default()
    })
}

fn facts(uia: Option<UiaFocusReading>) -> FieldFacts {
    FieldFacts { fg_hwnd: FG_HWND, fg_pid: FG, uia, ..FieldFacts::none() }
}

fn console(selection: ConsoleSelection) -> FieldFacts {
    FieldFacts { fg_pid: FG, console_window: true, console_selection: selection, ..FieldFacts::none() }
}

// ── password box (D-MKT-4) ──────────────────────────────────────────────────

#[test]
fn a_password_box_is_refused_as_secure_input_and_kept_on_the_row() {
    for f in [
        facts(uia("", true, FG)),
        FieldFacts { edit_password: Some(true), ..facts(None) },
        FieldFacts { msaa_protected: Some(true), ..facts(None) },
    ] {
        let out = f.refusal(Some(FocusInputState::Unknown)).expect("password box refused");
        assert!(!out.ok);
        assert_eq!(out.error_code, Some(error_codes::INJECT_SECURE_INPUT_ACTIVE));
        // Cached: the delivery succeeded, the words stay on the row.
        assert_eq!(out.mode, InjectMode::Cached);
        assert_eq!(out.focus_evidence, Some(FocusInputState::Unknown));
    }
}

#[test]
fn no_reading_of_a_password_box_types_as_before() {
    for f in [
        FieldFacts::none(),
        facts(None),
        facts(uia("", false, FG)),
        // Shown in clear text (type switched to text): not a password box.
        facts(uia("pw", false, FG)),
        // The foreground window moved before or during the UIA read: void, never a refusal.
        facts(Some(UiaFocusReading { fg_before: FG_HWND + 1, ..uia("", true, FG).unwrap() })),
        facts(Some(UiaFocusReading { fg_after: FG_HWND + 1, ..uia("", true, FG).unwrap() })),
        // It did not answer.
        facts(Some(UiaFocusReading { is_password: true, pid: FG, fg_before: FG_HWND, fg_after: FG_HWND, ..Default::default() })),
        // The foreground window is unknown.
        FieldFacts { fg_hwnd: 0, fg_pid: 0, ..facts(uia("", true, 0)) },
        FieldFacts { fg_hwnd: 0, fg_pid: 0, ..facts(Some(UiaFocusReading { fg_before: 0, fg_after: 0, ..uia("", true, FG).unwrap() })) },
        FieldFacts { edit_password: Some(false), ..facts(None) },
        FieldFacts { msaa_protected: Some(false), ..facts(None) },
    ] {
        assert_eq!(f.refusal(None), None, "{}", f.one_line());
    }
}

/// The Edge password box, as MSAA answered it on the first contact
/// (role 0x2a, state 0x20100004 = PROTECTED | FOCUSABLE | FOCUSED, depth 2).
fn edge_password_reading() -> crate::inject::msaa_focus::MsaaReading {
    crate::inject::msaa_focus::MsaaReading {
        answered: true,
        depth: 2,
        role: 0x2a,
        state: 0x2010_0004,
        name_equals_window_title: false,
        fg_hwnd: 0x1001,
        fg_after_hwnd: 0x1001,
        elapsed_ms: 4,
        note: "",
    }
}

#[test]
fn msaa_protected_counts_only_a_reading_of_the_focused_element() {
    let pw = edge_password_reading();
    assert!(msaa_protected(&pw));
    for (why, r) in [
        ("not answered", crate::inject::msaa_focus::MsaaReading { answered: false, ..pw.clone() }),
        ("window shell, depth 0", crate::inject::msaa_focus::MsaaReading { depth: 0, ..pw.clone() }),
        ("window shell, title", crate::inject::msaa_focus::MsaaReading { name_equals_window_title: true, ..pw.clone() }),
        ("state not answered", crate::inject::msaa_focus::MsaaReading { state: -1, ..pw.clone() }),
        ("plain text box", crate::inject::msaa_focus::MsaaReading { state: 0x0010_0004, ..pw.clone() }),
        ("foreground unknown", crate::inject::msaa_focus::MsaaReading { fg_hwnd: 0, fg_after_hwnd: 0, ..pw.clone() }),
        ("foreground moved", crate::inject::msaa_focus::MsaaReading { fg_after_hwnd: pw.fg_hwnd + 1, ..pw.clone() }),
    ] {
        assert!(!msaa_protected(&r), "{why}");
    }
}

#[test]
fn msaa_reading_of_another_or_moved_window_is_no_evidence() {
    let pw = edge_password_reading();
    let target = pw.fg_hwnd;
    // Positive control: same window before, after, and on the MSAA reading itself.
    let matched = msaa_reading_for_target(target, target, Some(&pw));
    assert!(matched.is_some());
    assert!(msaa_protected(matched.unwrap()));

    for (why, fg_before, fg_after, reading) in [
        ("reading from another window", target, target, crate::inject::msaa_focus::MsaaReading { fg_hwnd: target + 1, fg_after_hwnd: target + 1, ..pw.clone() }),
        ("foreground moved during MSAA walk", target, target, crate::inject::msaa_focus::MsaaReading { fg_after_hwnd: target + 1, ..pw.clone() }),
        ("foreground moved during field check", target, target + 1, pw.clone()),
        ("foreground unknown (0)", 0, 0, crate::inject::msaa_focus::MsaaReading { fg_hwnd: 0, fg_after_hwnd: 0, ..pw.clone() }),
        ("msaa fg unknown (0)", target, target, crate::inject::msaa_focus::MsaaReading { fg_hwnd: 0, fg_after_hwnd: 0, ..pw }),
    ] {
        let got = msaa_reading_for_target(fg_before, fg_after, Some(&reading));
        assert!(got.is_none(), "{why}: must be discarded");
        let f = FieldFacts {
            msaa_protected: got.map(msaa_protected),
            ..facts(None)
        };
        assert_eq!(f.refusal(None), None, "{why}: must not refuse");
        assert_eq!(f.console_sight(), ConsoleSight::NotSeen, "{why}: must not flatten");
    }
}

// ── console Mark mode (D-MKT-9) ─────────────────────────────────────────────

#[test]
fn a_console_that_is_selecting_refuses_as_no_text_target() {
    let out = console(ConsoleSelection::Selecting).refusal(None).expect("refused");
    assert_eq!(out.error_code, Some(error_codes::INJECT_NO_TEXT_TARGET));
    // Not cached ⇒ failed, as every other INJECT_NO_TEXT_TARGET.
    assert_eq!(out.mode, InjectMode::SendInput);
    for s in [ConsoleSelection::NotSelecting, ConsoleSelection::Unknown, ConsoleSelection::NotAsked] {
        assert_eq!(console(s).refusal(None), None, "{s:?} must type as before");
    }
}

#[test]
fn only_the_two_answers_of_the_helper_are_answers() {
    assert_eq!(selection_from_exit(Some(PROBE_EXIT_SELECTING)), ConsoleSelection::Selecting);
    assert_eq!(selection_from_exit(Some(PROBE_EXIT_NOT_SELECTING)), ConsoleSelection::NotSelecting);
    for code in [
        None,
        Some(0),
        Some(1),
        Some(101),
        Some(PROBE_EXIT_ATTACH_FAILED),
        Some(PROBE_EXIT_INFO_FAILED),
        Some(PROBE_EXIT_BAD_ARGS),
    ] {
        assert_eq!(selection_from_exit(code), ConsoleSelection::Unknown, "{code:?}");
    }
}

#[test]
fn the_probe_mode_needs_its_flag_first_and_a_pid() {
    let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert_eq!(console_probe_child_mode(&a(&["FlowMic.exe"])), None);
    assert_eq!(console_probe_child_mode(&a(&["FlowMic.exe", "--hidden"])), None);
    assert_eq!(console_probe_child_mode(&a(&["FlowMic.exe", "x", CONSOLE_PROBE_FLAG, "1"])), None);
    assert_eq!(console_probe_child_mode(&a(&["FlowMic.exe", CONSOLE_PROBE_FLAG])), Some(PROBE_EXIT_BAD_ARGS));
    assert_eq!(console_probe_child_mode(&a(&["FlowMic.exe", CONSOLE_PROBE_FLAG, "pid"])), Some(PROBE_EXIT_BAD_ARGS));
}

// ── terminal panel (NR-255 gap 2) ───────────────────────────────────────────

#[test]
fn the_xterm_helper_textarea_is_a_terminal_and_nothing_else_is() {
    for class in ["xterm-helper-textarea", "foo XTERM-HELPER-TEXTAREA bar"] {
        assert_eq!(facts(uia(class, false, FG)).console_sight(), ConsoleSight::TerminalPanel, "{class}");
    }
    for class in [
        "",
        "native-edit-context",
        "inputarea monaco-mouse-cursor-text",
        "xterm-helper-textarea-x",
        "xterm",
    ] {
        assert_eq!(facts(uia(class, false, FG)).console_sight(), ConsoleSight::NotSeen, "{class}");
    }
    // Foreground window changed or unknown: void.
    assert_eq!(
        facts(Some(UiaFocusReading { fg_after: FG_HWND + 1, ..uia(XTERM_HELPER_CLASS, false, FG).unwrap() })).console_sight(),
        ConsoleSight::NotSeen
    );
    assert_eq!(
        FieldFacts { fg_hwnd: 0, ..facts(uia(XTERM_HELPER_CLASS, false, FG)) }.console_sight(),
        ConsoleSight::NotSeen
    );
    // A classic console keeps its own reason.
    assert_eq!(console(ConsoleSelection::NotSelecting).console_sight(), ConsoleSight::WindowClass);
}

#[test]
fn edit_classes_are_the_ones_whose_style_bit_means_es_password() {
    for c in ["Edit", "EDIT", "WindowsForms10.EDIT.app.0.141b42a_r9_ad1", "RichEdit20W", "RICHEDIT50W"] {
        assert!(is_edit_class(c), "{c}");
    }
    for c in ["", "Chrome_RenderWidgetHostHWND", "ConsoleWindowClass", "EditBox", "Scintilla"] {
        assert!(!is_edit_class(c), "{c}");
    }
    assert_eq!(ES_PASSWORD, 0x20);
}

// ── wiring: the pipeline asks Stage 1c and stops before anything goes out ───

fn inject(text: &str) -> InjectOutcome {
    let mut out = None;
    let sent = recording(|| {
        out = Some(crate::inject::pipeline::inject_text(text, Some(1), Some("chrome"), |_| true));
    });
    let out = out.unwrap();
    if out.ok {
        assert_eq!(sent, vec![text.to_string()], "a typed frame goes out once");
    } else {
        assert!(sent.is_empty(), "a refused frame must not reach the clipboard or keyboard: {sent:?}");
    }
    out
}

#[test]
fn the_pipeline_refuses_a_password_box_before_anything_goes_out() {
    let _g = with_test_facts(facts(uia("", true, FG)));
    let out = inject("my words");
    assert_eq!(out.error_code, Some(error_codes::INJECT_SECURE_INPUT_ACTIVE));
    assert_eq!(out.mode, InjectMode::Cached);
}

#[test]
fn the_pipeline_refuses_a_selecting_console_before_anything_goes_out() {
    let _g = with_test_facts(console(ConsoleSelection::Selecting));
    let out = inject("dir");
    assert_eq!(out.error_code, Some(error_codes::INJECT_NO_TEXT_TARGET));
}

#[test]
fn the_pipeline_types_when_stage_1c_saw_nothing() {
    // Positive control for the two tests above: the same harness lets a frame out.
    let _g = with_test_facts(console(ConsoleSelection::Unknown));
    assert!(inject("dir").ok);
}

#[test]
fn cross_process_uia_in_same_foreground_window_refuses_and_flattens_while_moved_foreground_is_void() {
    let child_pid = FG + 1;
    let child_facts = |reading| FieldFacts {
        fg_child_pids: vec![child_pid],
        ..facts(reading)
    };
    // WebView2 / UWP: focused UIA element belongs to a descendant window's PID, same foreground window.
    let oop_pw = child_facts(uia("", true, child_pid));
    let out = oop_pw.refusal(None).expect("child-process password box in same foreground must refuse");
    assert_eq!(out.error_code, Some(error_codes::INJECT_SECURE_INPUT_ACTIVE));
    assert_eq!(
        child_facts(uia(XTERM_HELPER_CLASS, false, child_pid)).console_sight(),
        ConsoleSight::TerminalPanel,
        "child-process xterm.js in same foreground must flatten"
    );

    // Same process counts directly through the pure target predicate too.
    let same_pw = uia("", true, FG).unwrap();
    assert!(uia_for_target(&same_pw, FG_HWND, &[FG]).is_some());
    assert!(uia_for_target(&same_pw, FG_HWND, &[child_pid]).is_none());

    // Moved foreground window during the UIA read -> void even for matching child PID.
    let moved_after = child_facts(Some(UiaFocusReading {
        fg_after: FG_HWND + 1,
        ..uia("", true, child_pid).unwrap()
    }));
    assert_eq!(moved_after.refusal(None), None);
    let moved_before = child_facts(Some(UiaFocusReading {
        fg_before: FG_HWND + 1,
        ..uia(XTERM_HELPER_CLASS, false, child_pid).unwrap()
    }));
    assert_eq!(moved_before.console_sight(), ConsoleSight::NotSeen);
}

#[test]
fn stale_uia_element_from_unrelated_process_is_no_evidence_and_pid_zero_is_void() {
    // Stale UIA reading from an unrelated process (neither foreground PID nor any
    // descendant window PID) must not refuse as password or flatten as terminal.
    let stale_pid = FG + 99;
    let child_pid = FG + 1;
    let stale_pw = FieldFacts {
        fg_child_pids: vec![child_pid],
        ..facts(uia("", true, stale_pid))
    };
    assert_eq!(stale_pw.refusal(None), None, "stale unrelated-process password must be no evidence");
    let line = stale_pw.one_line();
    assert!(
        line.contains("pid_outside_target") && line.contains(&format!("pid={stale_pid}")),
        "forensic line must show rejected unrelated pid and pid value: {line}"
    );
    let stale_term = FieldFacts {
        fg_child_pids: vec![child_pid],
        ..facts(uia(XTERM_HELPER_CLASS, false, stale_pid))
    };
    assert_eq!(stale_term.console_sight(), ConsoleSight::NotSeen, "stale unrelated-process xterm must not flatten");

    // Process id 0 is never evidence even if foreground handle matched or 0 appeared in the set.
    let zero_pw = facts(uia("", true, 0));
    assert_eq!(zero_pw.refusal(None), None, "pid 0 must never be evidence");
    let zero_reading = uia("", true, 0).unwrap();
    assert!(uia_for_target(&zero_reading, FG_HWND, &[0, FG]).is_none());
}

#[test]
fn abandoned_worker_blocks_spawning_another_until_it_returns() {
    use crate::inject::msaa_focus::{
        run_bounded_worker, WorkerBusyReason, WorkerOutcomes, WorkerSlots,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Arc};
    use std::time::Duration;

    let slots = Arc::new(WorkerSlots::default());
    let spawns = Arc::new(AtomicUsize::new(0));
    let (started_tx, started_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();

    // Two stuck workers on window X exhaust X's per-window limit (2), not Y's.
    let mut release_senders = Vec::new();
    for i in 0..2 {
        let s = Arc::clone(&spawns);
        let stx = started_tx.clone();
        let dtx = done_tx.clone();
        let (rtx, rrx) = mpsc::channel();
        release_senders.push(rtx);
        let res = run_bounded_worker(
            &slots,
            FG_HWND,
            Duration::from_millis(20),
            move || {
                s.fetch_add(1, Ordering::SeqCst);
                let _ = stx.send(i);
                let _ = rrx.recv();
                let _ = dtx.send(i);
                "ok-x"
            },
            WorkerOutcomes {
                on_refused: |reason: WorkerBusyReason| reason.as_note(),
                on_timeout: || "timeout",
                on_panic: || "panic",
            },
        );
        assert_eq!(res, "timeout");
        started_rx.recv_timeout(Duration::from_secs(2)).expect("worker started");
    }

    // Healthy different window Y is still read while X has two workers stuck.
    let sy = Arc::clone(&spawns);
    let ry = run_bounded_worker(
        &slots,
        FG_HWND + 1,
        Duration::from_millis(200),
        move || {
            sy.fetch_add(1, Ordering::SeqCst);
            "ok-y"
        },
        WorkerOutcomes {
            on_refused: |reason: WorkerBusyReason| reason.as_note(),
            on_timeout: || "timeout",
            on_panic: || "panic",
        },
    );
    assert_eq!(ry, "ok-y", "window X stuck must not block healthy window Y");

    // X's third call hits the per-window limit without spawning another thread.
    let s3 = Arc::clone(&spawns);
    let r3 = run_bounded_worker(
        &slots,
        FG_HWND,
        Duration::from_millis(20),
        move || {
            s3.fetch_add(1, Ordering::SeqCst);
            "ok-x-3"
        },
        WorkerOutcomes {
            on_refused: |reason: WorkerBusyReason| reason.as_note(),
            on_timeout: || "timeout",
            on_panic: || "panic",
        },
    );
    assert_eq!(r3, WorkerBusyReason::PerWindowLimit.as_note());
    assert_eq!(spawns.load(Ordering::SeqCst), 3, "third X worker must not spawn");

    // Release both stuck X workers and wait for slots to clear.
    for tx in release_senders {
        tx.send(()).unwrap();
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }
    assert!(slots.await_total_zero(Duration::from_secs(2)));
    assert_eq!(slots.snapshot(FG_HWND), (0, 0));

    // After a worker panics, its slot must also clear so subsequent reads still work.
    let s4 = Arc::clone(&spawns);
    let r4 = run_bounded_worker(
        &slots,
        FG_HWND,
        Duration::from_millis(500),
        move || {
            s4.fetch_add(1, Ordering::SeqCst);
            panic!("boom");
        },
        WorkerOutcomes {
            on_refused: |reason: WorkerBusyReason| reason.as_note(),
            on_timeout: || "timeout",
            on_panic: || "panic",
        },
    );
    assert_eq!(r4, "panic");

    let s5 = Arc::clone(&spawns);
    let r5 = run_bounded_worker(
        &slots,
        FG_HWND,
        Duration::from_millis(500),
        move || {
            s5.fetch_add(1, Ordering::SeqCst);
            "ok-5"
        },
        WorkerOutcomes {
            on_refused: |reason: WorkerBusyReason| reason.as_note(),
            on_timeout: || "timeout",
            on_panic: || "panic",
        },
    );
    assert_eq!(r5, "ok-5");
    assert_eq!(spawns.load(Ordering::SeqCst), 5);
}

#[test]
fn uia_automation_creation_falls_back_when_primary_fails() {
    let mut fallback_called = false;
    assert_eq!(
        try_with_fallback_noted::<_, &str>(
            || Ok("cui8"),
            || {
                fallback_called = true;
                Ok("cui")
            }
        ),
        Ok(("cui8", false))
    );
    assert!(!fallback_called);
    assert_eq!(
        try_with_fallback_noted::<_, &str>(|| Err("no cui8"), || Ok("cui")),
        Ok(("cui", true))
    );
}

#[test]
fn reading_from_cached_rejects_missing_is_password_and_logs_setup_flags() {
    let setup = UiaSetupFlags {
        used_cui_fallback: true,
        no_uia2: false,
        conn_timeout_failed: true,
        tx_timeout_failed: true,
    };
    // Failed CachedIsPassword read must NOT record answered=true or password=false.
    let failed_pw = reading_from_cached(
        setup,
        FG_HWND,
        FG_HWND,
        Some("Edit".into()),
        Some("textbox".into()),
        None,
        Some(FG),
    );
    assert!(!failed_pw.answered);
    assert_eq!(failed_pw.note, "CachedIsPassword failed");
    let f_failed = facts(Some(failed_pw));
    assert_eq!(f_failed.refusal(None), None);
    let line_failed = f_failed.one_line();
    assert!(
        line_failed.contains("no answer: CachedIsPassword failed")
            && !line_failed.contains("password=false")
            && line_failed.contains("cui_fallback")
            && line_failed.contains("conn_timeout_failed")
            && line_failed.contains("tx_timeout_failed"),
        "{line_failed}"
    );

    // Answered reading with no_uia2 logs no_uia2 and enforces password detection.
    let setup_no_uia2 = UiaSetupFlags { no_uia2: true, ..Default::default() };
    let answered_pw = reading_from_cached(
        setup_no_uia2,
        FG_HWND,
        FG_HWND,
        None,
        None,
        Some(true),
        Some(FG),
    );
    assert!(answered_pw.answered);
    let f_ok = facts(Some(answered_pw));
    assert!(f_ok.password_field());
    assert!(f_ok.one_line().contains("no_uia2"), "{}", f_ok.one_line());
}

#[test]
fn console_probe_post_kill_wait_is_bounded() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    let killed = AtomicBool::new(false);
    let post_kill_polls = AtomicUsize::new(0);
    let mut dummy = ();
    let out = wait_probe_exit_with::<(), ()>(
        &mut dummy,
        Duration::from_millis(10),
        Duration::from_millis(25),
        |_| {
            if killed.load(Ordering::SeqCst) {
                let n = post_kill_polls.fetch_add(1, Ordering::SeqCst);
                if n >= 60 {
                    return Ok(Some(None));
                }
            }
            Ok(None)
        },
        |_| {
            killed.store(true, Ordering::SeqCst);
        },
    );
    assert!(killed.load(Ordering::SeqCst));
    assert_eq!(out, ConsoleSelection::Unknown);
    assert!(
        post_kill_polls.load(Ordering::SeqCst) < 20,
        "post-kill reap wait must be bounded, polled {} times",
        post_kill_polls.load(Ordering::SeqCst)
    );

    #[cfg(unix)]
    {
        let mut child = std::process::Command::new("sleep")
            .arg("10")
            .spawn()
            .expect("spawn sleep");
        let t = std::time::Instant::now();
        let res = wait_probe_exit_with(
            &mut child,
            Duration::from_millis(20),
            Duration::from_millis(CONSOLE_KILL_REAP_MS),
            |c| c.try_wait().map(|opt| opt.map(|s| s.code())),
            |c| {
                let _ = c.kill();
            },
        );
        assert_eq!(res, ConsoleSelection::Unknown);
        assert!(t.elapsed() < Duration::from_secs(2));
    }
}

#[test]
fn console_selection_from_reused_pid_or_moved_window_is_unknown() {
    assert_eq!(
        console_selection_for_target(FG_HWND, FG_HWND, FG, FG, ConsoleSelection::Selecting),
        ConsoleSelection::Selecting
    );
    for (why, fg_b, fg_a, pid_b, pid_a) in [
        ("pid reused / process changed", FG_HWND, FG_HWND, FG, FG + 1),
        ("foreground window changed", FG_HWND, FG_HWND + 1, FG, FG),
        ("zero foreground", 0, 0, FG, FG),
        ("zero pid", FG_HWND, FG_HWND, 0, 0),
    ] {
        assert_eq!(
            console_selection_for_target(fg_b, fg_a, pid_b, pid_a, ConsoleSelection::Selecting),
            ConsoleSelection::Unknown,
            "{why}"
        );
    }
}

#[test]
fn main_and_golden_inject_handle_console_probe_without_panicking_on_args() {
    let main_src = include_str!("../main.rs");
    assert!(
        main_src.contains("args_os") && !main_src.contains("std::env::args()"),
        "main.rs must read arguments via args_os so non-UTF-8 args cannot panic"
    );
    let golden_src = include_str!("../../examples/golden_inject.rs");
    let probe_pos = golden_src
        .find("console_probe_child_mode")
        .expect("golden_inject.rs must handle console_probe_child_mode");
    let remove_pos = golden_src
        .find("remove_file")
        .expect("golden_inject.rs removes cred_path after startup");
    assert!(
        probe_pos < remove_pos,
        "golden_inject.rs must handle console_probe_child_mode before deleting credentials"
    );
}

#[cfg(unix)]
#[test]
fn the_probe_mode_handles_non_utf8_os_arguments_without_panicking() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    let bad = OsString::from_vec(vec![0xff, 0xfe]);
    assert_eq!(console_probe_child_mode(&[bad.clone(), OsString::from("--other")]), None);
    assert_eq!(console_probe_child_mode(&[OsString::from("FlowMic"), bad.clone()]), None);
    assert_eq!(
        console_probe_child_mode(&[OsString::from("FlowMic"), OsString::from(CONSOLE_PROBE_FLAG), bad]),
        Some(PROBE_EXIT_BAD_ARGS)
    );
}
