// `field_check_win_tests.rs`: Windows wiring verification tests.

#[test]
fn read_uia_focus_uses_build_cache_checks_is_password_and_logs_setup_source() {
    let win_src = include_str!("field_check_win.rs");
    assert!(
        win_src.contains("CreateCacheRequest")
            && win_src.contains("GetFocusedElementBuildCache")
            && win_src.contains("UIA_ClassNamePropertyId")
            && win_src.contains("UIA_AriaRolePropertyId")
            && win_src.contains("UIA_IsPasswordPropertyId")
            && win_src.contains("UIA_ProcessIdPropertyId")
            && win_src.contains("el.CachedClassName()")
            && win_src.contains("el.CachedAriaRole()")
            && win_src.contains("el.CachedIsPassword().ok().map(|b| b.as_bool())")
            && win_src.contains("el.CachedProcessId()")
            && !win_src.contains("CurrentIsPassword"),
        "read_uia_focus must cache and read all four properties in one GetFocusedElementBuildCache call"
    );
    assert!(
        !win_src.contains(concat!("CachedIsPassword().map(|b| b.as_bool()).", "unwrap_or(false)"))
            && !win_src.contains(concat!("CachedIsPassword().", "unwrap_or"))
            && !win_src.contains("let _ = a2.SetConnectionTimeout")
            && !win_src.contains("let _ = a2.SetTransactionTimeout"),
        "read_uia_focus must not turn IsPassword errors into false or silently discard timeout errors"
    );
    assert!(
        win_src.contains("used_cui_fallback")
            && win_src.contains("no_uia2")
            && win_src.contains("conn_timeout_failed")
            && win_src.contains("tx_timeout_failed"),
        "read_uia_focus must record CUI fallback and timeout/UIA2 failures for the forensic log"
    );
}

#[test]
fn windows_uia_and_msaa_bounded_wiring_and_com_guard_source() {
    let win_src = include_str!("field_check_win.rs");
    let msaa_src = include_str!("msaa_focus.rs");

    // Card 1 item 4: CUIAutomation8 primary + CUIAutomation fallback, then IUIAutomation2 timeouts.
    let cui8_pos = win_src
        .find("CoCreateInstance(&CUIAutomation8")
        .expect("read_uia_focus must try CUIAutomation8 primary");
    let cui_pos = win_src
        .find("CoCreateInstance(&CUIAutomation,")
        .expect("read_uia_focus must keep CUIAutomation fallback");
    assert!(cui8_pos < cui_pos, "CUIAutomation8 must be tried before CUIAutomation");
    assert!(
        win_src.contains("try_with_fallback_noted")
            && win_src.contains("cast::<IUIAutomation2>()")
            && win_src.contains("SetConnectionTimeout")
            && win_src.contains("SetTransactionTimeout"),
        "UIA reader must use CUIAutomation8 fallback helper and set IUIAutomation2 timeouts"
    );

    // Bounded workers in both production callers, not direct unbounded spawns.
    assert!(
        win_src.contains("run_bounded_worker(\n        uia_slots()"),
        "read_uia_focus_bounded must run through bounded uia_slots worker pool"
    );
    assert!(
        msaa_src.contains("run_bounded_worker(\n        msaa_slots()"),
        "read_focus_bounded must run through bounded msaa_slots worker pool"
    );

    // CoUninitialize inside shared drop guard; inner COM scope drops all COM objects before `_com`.
    let win_coinit_pos = win_src
        .find("CoInitializeEx(")
        .expect("read_uia_focus must initialize COM");
    let win_guard_pos = win_src
        .find("CoUninitGuard")
        .expect("read_uia_focus must wrap CoInitializeEx in CoUninitGuard");
    assert!(
        win_guard_pos < win_coinit_pos,
        "CoUninitGuard must wrap CoInitializeEx"
    );
    let win_cocreate_pos = win_src[win_coinit_pos..]
        .find("CoCreateInstance(")
        .expect("read_uia_focus must create automation object after CoInitializeEx");
    assert!(
        win_src[win_coinit_pos..win_coinit_pos + win_cocreate_pos].contains("{\n"),
        "UIA COM objects must live inside an inner scope that drops before _com"
    );
    assert!(
        msaa_src.contains("CoUninitialize()"),
        "shared CoUninitGuard must call CoUninitialize"
    );
}

#[test]
fn windows_child_pid_msaa_target_and_console_probe_wiring_source() {
    let win_src = include_str!("field_check_win.rs");
    let msaa_src = include_str!("msaa_focus.rs");

    assert!(
        win_src.contains("EnumChildWindows")
            && win_src.contains("GetWindowThreadProcessId")
            && win_src.contains("facts.fg_child_pids = collect_child_window_pids(ev.fg_hwnd);"),
        "read_field_facts must collect descendant window PIDs for ev.fg_hwnd via EnumChildWindows"
    );
    assert!(
        win_src.contains("super::msaa_reading_for_target(ev.fg_hwnd, fg_after, msaa)")
            && msaa_src.contains("out.fg_hwnd = fg_hwnd;")
            && msaa_src.contains("out.fg_after_hwnd = GetForegroundWindow().0 as u64;"),
        "read_field_facts and msaa read_focus must keep target-window before/after matching wired"
    );
    assert!(
        win_src.contains("wait_probe_exit_with(")
            && win_src.contains("CONSOLE_KILL_REAP_MS")
            && win_src.contains("OpenProcess(")
            && win_src.contains("pid_check != pid")
            && win_src.contains("console_selection_for_target(ev.fg_hwnd, fg_after, pid, pid_after, raw)"),
        "console probe must keep bounded reap wait, OpenProcess hold, and post-probe PID/window check wired"
    );
}

#[cfg(windows)]
#[test]
fn windows_real_uia_reader_returns_in_budget_frees_slots_and_uninitialises_com() {
    use super::*;
    use std::time::Duration;
    use windows::Win32::Foundation::S_OK;
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED,
    };

    let started = std::time::Instant::now();
    let r = super::read_uia_focus_bounded();
    let elapsed = started.elapsed();
    let margin = Duration::from_millis(UIA_BUDGET_MS * 4 + 2000);
    assert!(elapsed < margin, "UIA bounded reader exceeded margin: {elapsed:?}");
    assert_ne!(r.note, "panicked", "real UIA reader panicked: {}", r.note);

    assert!(
        uia_slots().await_total_zero(margin),
        "UIA worker slots must all be released after bounded read completes"
    );

    // Confirm `read_uia_focus()` uninitialises its MTA via `CoUninitGuard`: switching
    // to STA on the same worker thread only succeeds (returns S_OK, not RPC_E_CHANGED_MODE)
    // if COM was uninitialised cleanly.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        // SAFETY: read foreground handle once to pass cleanly into `read_uia_focus`.
        let fg = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as u64 };
        let _ = super::win::read_uia_focus(fg);
        // SAFETY: probe COM apartment availability on this worker thread after `read_uia_focus`.
        let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        if hr.is_ok() {
            // SAFETY: balance the CoInitializeEx above before exiting the worker thread.
            unsafe { CoUninitialize() };
        }
        let _ = tx.send(hr.0);
    });
    let hr = rx
        .recv_timeout(margin)
        .expect("read_uia_focus worker did not complete within budget + margin");
    assert_eq!(
        hr, S_OK.0,
        "COM must be re-initialisable in STA after UIA read_uia_focus returns (got 0x{hr:x})"
    );
}

#[test]
fn field_probe_reads_args_with_args_os_source() {
    let probe_src = include_str!("../../examples/field_probe.rs");
    assert!(
        probe_src.contains("args_os") && !probe_src.contains("std::env::args()"),
        "examples/field_probe.rs must read arguments via args_os so non-UTF-8 args cannot panic"
    );
}

#[test]
fn bounded_readers_pass_fg_hwnd_to_workers_and_field_facts_source() {
    let win_src = include_str!("field_check_win.rs");
    let msaa_src = include_str!("msaa_focus.rs");

    assert!(
        msaa_src.contains("pub(crate) fn read_focus(fg_hwnd: u64)")
            && msaa_src.contains("move || read_focus(fg)"),
        "read_focus_bounded must pass the single-read fg HWND into read_focus"
    );
    assert!(
        win_src.contains("pub fn read_uia_focus_bounded_for(fg_hwnd: u64)")
            && win_src.contains("move || read_uia_focus(fg_hwnd)")
            && win_src.contains("read_uia_focus_bounded_for(ev.fg_hwnd)"),
        "read_field_facts must pass ev.fg_hwnd directly to read_uia_focus_bounded_for and read_uia_focus"
    );
    assert!(
        win_src.contains("if fg_now != expected_fg")
            && msaa_src.contains("if fg_now != fg_hwnd"),
        "workers must bail before cross-process COM calls if foreground already moved from the slot key"
    );
}
