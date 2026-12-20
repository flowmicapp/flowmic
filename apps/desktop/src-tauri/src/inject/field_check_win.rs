//! Windows-only readers for Stage 1c (`field_check.rs`).

use super::{
    console_selection_for_target, reading_from_cached, try_with_fallback_noted, uia_slots,
    wait_probe_exit_with, ConsoleSelection, FieldFacts, UiaFocusReading, UiaSetupFlags,
    CONSOLE_KILL_REAP_MS, CONSOLE_PROBE_BUDGET_MS, CONSOLE_PROBE_FLAG, PROBE_EXIT_ATTACH_FAILED,
    PROBE_EXIT_INFO_FAILED, PROBE_EXIT_NOT_SELECTING, PROBE_EXIT_SELECTING, UIA_BUDGET_MS,
};

pub(super) fn console_selection_exit_code(pid: u32) -> i32 {
    use windows::Win32::System::Console::{
        AttachConsole, FreeConsole, GetConsoleSelectionInfo, CONSOLE_SELECTION_INFO,
        CONSOLE_SELECTION_IN_PROGRESS,
    };
    // SAFETY: console attach/detach of THIS short-lived process and one read
    // into a locally owned struct.
    unsafe {
        let _ = FreeConsole();
        if AttachConsole(pid).is_err() {
            return PROBE_EXIT_ATTACH_FAILED;
        }
        let mut info = CONSOLE_SELECTION_INFO::default();
        let read = GetConsoleSelectionInfo(&mut info);
        let _ = FreeConsole();
        match read {
            Err(_) => PROBE_EXIT_INFO_FAILED,
            Ok(()) if info.dwFlags & CONSOLE_SELECTION_IN_PROGRESS != 0 => PROBE_EXIT_SELECTING,
            Ok(()) => PROBE_EXIT_NOT_SELECTING,
        }
    }
}

/// Ask `exe` in console-probe mode whether the console `pid` is attached to is
/// selecting. Bounded by [`CONSOLE_PROBE_BUDGET_MS`]; the child is killed when
/// it overruns and the post-kill wait is bounded by [`CONSOLE_KILL_REAP_MS`].
pub fn console_selection_via(exe: &std::path::Path, pid: u32) -> ConsoleSelection {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Duration;
    // DETACHED_PROCESS: the child gets no console of its own, so a console-
    // subsystem (debug) build opens no window either.
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let Ok(mut child) = Command::new(exe)
        .arg(CONSOLE_PROBE_FLAG)
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(DETACHED_PROCESS)
        .spawn()
    else {
        return ConsoleSelection::Unknown;
    };
    wait_probe_exit_with(
        &mut child,
        Duration::from_millis(CONSOLE_PROBE_BUDGET_MS),
        Duration::from_millis(CONSOLE_KILL_REAP_MS),
        |c| c.try_wait().map(|opt| opt.map(|s| s.code())),
        |c| {
            let _ = c.kill();
        },
    )
}

/// Read the focused element through UI Automation for `fg_hwnd`, giving up
/// after [`UIA_BUDGET_MS`]. Keys the worker slot by `fg_hwnd` so the worker
/// only reads while `fg_hwnd` remains in front.
pub fn read_uia_focus_bounded_for(fg_hwnd: u64) -> UiaFocusReading {
    crate::inject::msaa_focus::run_bounded_worker(
        uia_slots(),
        fg_hwnd,
        std::time::Duration::from_millis(UIA_BUDGET_MS),
        move || read_uia_focus(fg_hwnd),
        crate::inject::msaa_focus::WorkerOutcomes {
            on_refused: |reason: crate::inject::msaa_focus::WorkerBusyReason| UiaFocusReading {
                note: reason.as_note(),
                ..Default::default()
            },
            on_timeout: || UiaFocusReading {
                note: "budget exceeded",
                elapsed_ms: UIA_BUDGET_MS as u32,
                ..Default::default()
            },
            on_panic: || UiaFocusReading {
                note: "panicked",
                ..Default::default()
            },
        },
    )
}

/// Read the focused element through UI Automation for the current foreground
/// window, giving up after [`UIA_BUDGET_MS`]. The work runs on a thread we can
/// abandon; at most two unfinished workers per foreground window and eight in
/// total may be in flight before a request answers unknown.
pub fn read_uia_focus_bounded() -> UiaFocusReading {
    // SAFETY: read-only lookup of the foreground handle passed to both slot and worker.
    let fg = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as u64 };
    read_uia_focus_bounded_for(fg)
}

pub(super) fn read_uia_focus(expected_fg: u64) -> UiaFocusReading {
    use windows::core::Interface;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomation2,
        UIA_AriaRolePropertyId, UIA_ClassNamePropertyId, UIA_IsPasswordPropertyId,
        UIA_ProcessIdPropertyId,
    };
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

    let started = std::time::Instant::now();
    let mut out = UiaFocusReading::default();
    // SAFETY: COM initialised on this worker thread and uninitialised via `_com`
    // after every COM object in the inner scope drops (even on panic).
    unsafe {
        let _com = crate::inject::msaa_focus::CoUninitGuard(
            CoInitializeEx(None, COINIT_MULTITHREADED).is_ok(),
        );
        {
            let (automation, used_fallback): (IUIAutomation, bool) =
                match try_with_fallback_noted(
                    || CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER),
                    || CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER),
                ) {
                    Ok(pair) => pair,
                    Err(_) => {
                        out.note = "CoCreateInstance(CUIAutomation8/CUIAutomation) failed";
                        out.elapsed_ms = started.elapsed().as_millis() as u32;
                        return out;
                    }
                };
            let mut setup = UiaSetupFlags {
                used_cui_fallback: used_fallback,
                ..Default::default()
            };
            match automation.cast::<IUIAutomation2>() {
                Ok(a2) => {
                    setup.conn_timeout_failed =
                        a2.SetConnectionTimeout(UIA_BUDGET_MS as u32).is_err();
                    setup.tx_timeout_failed =
                        a2.SetTransactionTimeout(UIA_BUDGET_MS as u32).is_err();
                }
                Err(_) => setup.no_uia2 = true,
            }
            out.setup = setup;
            let Ok(cache) = automation.CreateCacheRequest() else {
                out.note = "CreateCacheRequest failed";
                out.elapsed_ms = started.elapsed().as_millis() as u32;
                return out;
            };
            for prop in [
                UIA_ClassNamePropertyId,
                UIA_AriaRolePropertyId,
                UIA_IsPasswordPropertyId,
                UIA_ProcessIdPropertyId,
            ] {
                if cache.AddProperty(prop).is_err() {
                    out.note = "AddProperty failed";
                    out.elapsed_ms = started.elapsed().as_millis() as u32;
                    return out;
                }
            }
            let fg_now = GetForegroundWindow().0 as u64;
            if fg_now != expected_fg {
                out.fg_before = fg_now;
                out.fg_after = fg_now;
                out.elapsed_ms = started.elapsed().as_millis() as u32;
                out.note = "foreground changed before UIA read";
                return out;
            }
            out.fg_before = fg_now;
            match automation.GetFocusedElementBuildCache(&cache) {
                Err(_) => {
                    out.fg_after = GetForegroundWindow().0 as u64;
                    out.note = "GetFocusedElementBuildCache failed";
                }
                Ok(el) => {
                    let fg_after = GetForegroundWindow().0 as u64;
                    out = reading_from_cached(
                        setup,
                        out.fg_before,
                        fg_after,
                        el.CachedClassName().ok().map(|b| b.to_string()),
                        el.CachedAriaRole().ok().map(|b| b.to_string()),
                        el.CachedIsPassword().ok().map(|b| b.as_bool()),
                        el.CachedProcessId().ok().and_then(|p| u32::try_from(p).ok()),
                    );
                }
            }
        }
    }
    out.elapsed_ms = started.elapsed().as_millis() as u32;
    out
}

/// `ES_PASSWORD` of `focus_hwnd` when its class is an edit control.
fn edit_password(focus_hwnd: u64, focus_class: &str) -> Option<bool> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, GWL_STYLE};
    if focus_hwnd == 0 || !super::is_edit_class(focus_class) {
        return None;
    }
    // SAFETY: a read of another window's style word.
    let style = unsafe { GetWindowLongPtrW(HWND(focus_hwnd as *mut core::ffi::c_void), GWL_STYLE) };
    Some(style as u32 & super::ES_PASSWORD != 0)
}

/// Collect the distinct non-zero PIDs of all descendant windows of `hwnd`.
/// `EnumChildWindows` and `GetWindowThreadProcessId` are local Win32 calls that
/// send no messages to the target window.
fn collect_child_window_pids(hwnd: u64) -> Vec<u32> {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetWindowThreadProcessId};

    // SAFETY: `lparam` points to `pids: Vec<u32>` owned by this function for the
    // synchronous duration of `EnumChildWindows`, and `GetWindowThreadProcessId`
    // performs only a local kernel handle lookup.
    unsafe extern "system" fn collect_pid(child: HWND, lparam: LPARAM) -> BOOL {
        if lparam.0 == 0 {
            return TRUE;
        }
        let pids = &mut *(lparam.0 as *mut Vec<u32>);
        let mut pid = 0u32;
        GetWindowThreadProcessId(child, Some(&mut pid));
        if pid != 0 && !pids.contains(&pid) {
            pids.push(pid);
        }
        TRUE
    }

    if hwnd == 0 {
        return Vec::new();
    }
    let mut pids = Vec::new();
    let ptr = (&mut pids as *mut Vec<u32>) as isize;
    // SAFETY: synchronous Win32 walk over `hwnd`'s descendants; `pids` outlives the call.
    unsafe {
        let _ = EnumChildWindows(
            HWND(hwnd as *mut core::ffi::c_void),
            Some(collect_pid),
            LPARAM(ptr),
        );
    }
    pids
}

/// Read every Stage-1c fact off the OS. Read-only towards the target. `msaa`
/// is the Stage-1b MSAA reading of this frame, when one was taken.
pub fn read_field_facts(msaa: Option<&crate::inject::msaa_focus::MsaaReading>) -> FieldFacts {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    let ev = crate::inject::target_probe::focus_evidence();
    let mut facts = FieldFacts::none();
    if ev.fg_hwnd == 0 {
        return facts;
    }
    facts.fg_hwnd = ev.fg_hwnd;
    let mut pid = 0u32;
    // SAFETY: a read of the foreground window's owner.
    unsafe { GetWindowThreadProcessId(HWND(ev.fg_hwnd as *mut core::ffi::c_void), Some(&mut pid)) };
    facts.fg_pid = pid;
    facts.console_window = crate::inject::target_probe::is_console_window_class(&ev.foreground_class);
    if facts.console_window {
        // For this class the window's pid is the program inside the console
        // (`target_probe::is_console_window_class`), i.e. a process attached
        // to it — the one AttachConsole needs.
        facts.console_selection = match std::env::current_exe() {
            Ok(exe) if pid != 0 => {
                struct OwnedHandle(windows::Win32::Foundation::HANDLE);
                impl Drop for OwnedHandle {
                    fn drop(&mut self) {
                        // SAFETY: closes the handle opened below once the probe finishes.
                        unsafe {
                            let _ = windows::Win32::Foundation::CloseHandle(self.0);
                        }
                    }
                }
                // Hold a handle so Windows cannot recycle `pid` during the probe,
                // then re-check both before and after that `ev.fg_hwnd` still
                // belongs to `pid` and remains in front.
                // SAFETY: read-only handle open on the target pid.
                let _proc_hold = unsafe {
                    windows::Win32::System::Threading::OpenProcess(
                        windows::Win32::System::Threading::PROCESS_QUERY_LIMITED_INFORMATION,
                        false,
                        pid,
                    )
                }
                .ok()
                .map(OwnedHandle);
                let mut pid_check = 0u32;
                // SAFETY: read of the foreground window's current owner.
                unsafe {
                    GetWindowThreadProcessId(
                        HWND(ev.fg_hwnd as *mut core::ffi::c_void),
                        Some(&mut pid_check),
                    )
                };
                if pid_check != pid {
                    ConsoleSelection::Unknown
                } else {
                    let raw = console_selection_via(&exe, pid);
                    // SAFETY: read of the foreground window and its owner after the probe.
                    let fg_after = unsafe { GetForegroundWindow().0 as u64 };
                    let mut pid_after = 0u32;
                    unsafe {
                        GetWindowThreadProcessId(
                            HWND(ev.fg_hwnd as *mut core::ffi::c_void),
                            Some(&mut pid_after),
                        )
                    };
                    console_selection_for_target(ev.fg_hwnd, fg_after, pid, pid_after, raw)
                }
            }
            _ => ConsoleSelection::Unknown,
        };
        return facts;
    }
    facts.edit_password = edit_password(ev.focus_hwnd, &ev.focus_class);
    if facts.edit_password == Some(true) {
        return facts;
    }
    // MSAA before UIA: in the Edge measurement it named the password box on the
    // first contact, while the first UIA read of that browser ran over budget.
    // SAFETY: read of the current foreground handle for comparison with ev.fg_hwnd.
    let fg_after = unsafe { GetForegroundWindow().0 as u64 };
    facts.msaa_protected = super::msaa_reading_for_target(ev.fg_hwnd, fg_after, msaa).map(super::msaa_protected);
    if facts.msaa_protected == Some(true) {
        return facts;
    }
    let mut uia = read_uia_focus_bounded_for(ev.fg_hwnd);
    // SAFETY: read of the foreground window after UIA finished.
    let fg_after_read = unsafe { GetForegroundWindow().0 as u64 };
    if uia.answered && uia.fg_after == ev.fg_hwnd && fg_after_read != ev.fg_hwnd {
        uia.fg_after = fg_after_read;
    }
    if uia.answered && uia.fg_before == ev.fg_hwnd && uia.fg_after == ev.fg_hwnd {
        facts.fg_child_pids = collect_child_window_pids(ev.fg_hwnd);
    }
    facts.uia = Some(uia);
    facts
}
