// Stage 1c: WHAT KIND OF FIELD holds the keyboard focus (DW-2, 2026-12-16).
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// Three questions Stage 1b cannot answer, asked once per text frame, after the
// focus gate and before anything touches the clipboard or the keyboard:
//   · a password box?           → refuse INJECT_SECURE_INPUT_ACTIVE (cached), the
//                                 words stay on the row (D-MKT-4 / NR-325);
//   · a classic console that is selecting text (Mark mode)?
//                               → refuse INJECT_NO_TEXT_TARGET (D-MKT-9 / NR-317);
//   · an xterm.js terminal panel (VS Code, Cursor, Windsurf)?
//                               → its line breaks are flattened as for a console
//                                 (NR-255, `text_route::flatten_line_breaks_for_console`).
//
// The failure direction is the module's whole design: every reading that did not
// answer, ran out of time or saw the foreground window move is `unknown`, and
// unknown types exactly as before this card. Nothing here can refuse on a guess.
//
// Contract: docs/rebuild/07-DESKTOP-SPEC.md §2 「焦点字段的种类（DW-2）」.

use crate::error_codes;
use crate::inject::pipeline::{InjectMode, InjectOutcome};
use crate::inject::target_probe::FocusInputState;
use crate::inject::text_route::ConsoleSight;

#[cfg(windows)]
#[path = "field_check_win.rs"]
mod win;

#[cfg(windows)]
pub use win::{
    console_selection_via, read_field_facts, read_uia_focus_bounded, read_uia_focus_bounded_for,
};

/// Diagnostic state of `IUIAutomation` creation and timeout setup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UiaSetupFlags {
    pub used_cui_fallback: bool,
    pub no_uia2: bool,
    pub conn_timeout_failed: bool,
    pub tx_timeout_failed: bool,
}

impl UiaSetupFlags {
    /// Append space-prefixed tokens for any non-default setup condition.
    pub fn push_tags(self, out: &mut String) {
        if self.used_cui_fallback {
            out.push_str(" cui_fallback");
        }
        if self.no_uia2 {
            out.push_str(" no_uia2");
        }
        if self.conn_timeout_failed {
            out.push_str(" conn_timeout_failed");
        }
        if self.tx_timeout_failed {
            out.push_str(" tx_timeout_failed");
        }
    }
}

/// What one UI Automation read of the focused element said. Raw values, so the
/// forensic line shows what the rule was applied to.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct UiaFocusReading {
    /// `false` ⇒ every other field is meaningless.
    pub answered: bool,
    /// `CachedClassName` (for web content: the element's HTML class list).
    pub class_name: String,
    /// `CachedAriaRole`.
    pub aria_role: String,
    /// `CachedIsPassword`.
    pub is_password: bool,
    /// `CachedProcessId` of the element.
    pub pid: u32,
    /// Foreground window handle right before `GetFocusedElementBuildCache` (`0` = none/not read).
    pub fg_before: u64,
    /// Foreground window handle right after reading the focused element (`0` = none/not read).
    pub fg_after: u64,
    pub elapsed_ms: u32,
    /// Fallback / `IUIAutomation2` / timeout setup diagnostics.
    pub setup: UiaSetupFlags,
    /// Why it did not answer. `""` when it did.
    pub note: &'static str,
}

/// What the console-selection helper answered (D-MKT-9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsoleSelection {
    /// Not a `ConsoleWindowClass` foreground: not asked.
    NotAsked,
    /// `GetConsoleSelectionInfo` reported `CONSOLE_SELECTION_IN_PROGRESS`.
    Selecting,
    /// It answered, no selection in progress.
    NotSelecting,
    /// Attach failed, the helper timed out or crashed: no conclusion.
    Unknown,
}

/// Everything Stage 1c read. `None` / `NotAsked` mean the question was not put.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldFacts {
    /// The foreground window checked by Stage 1c (`0` = none/unknown).
    pub fg_hwnd: u64,
    /// The process that owns the foreground window (0 = unknown).
    pub fg_pid: u32,
    /// Non-zero PIDs of descendant windows of `fg_hwnd`, collected when
    /// accepting UIA across child-window processes (WebView2 / UWP).
    pub fg_child_pids: Vec<u32>,
    /// The foreground window is a classic console (`ConsoleWindowClass`).
    pub console_window: bool,
    pub uia: Option<UiaFocusReading>,
    /// `ES_PASSWORD` on a focused Win32 edit control; `None` = not an edit
    /// control, or not read.
    pub edit_password: Option<bool>,
    /// MSAA `STATE_SYSTEM_PROTECTED` on the focused element (see
    /// [`msaa_protected`]); `None` = not read.
    pub msaa_protected: Option<bool>,
    pub console_selection: ConsoleSelection,
}

/// Accept a UIA reading only when it answered, `fg_hwnd` is non-zero and
/// matched before and after the read, `r.pid` is non-zero, and `r.pid` is in
/// `allowed_pids` (the foreground window's own PID or a descendant window's PID).
/// An element from any other process is no evidence (`None`).
pub fn uia_for_target<'a>(
    r: &'a UiaFocusReading,
    fg_hwnd: u64,
    allowed_pids: &[u32],
) -> Option<&'a UiaFocusReading> {
    if !r.answered
        || fg_hwnd == 0
        || r.fg_before != fg_hwnd
        || r.fg_after != fg_hwnd
        || r.pid == 0
        || !allowed_pids.contains(&r.pid)
    {
        return None;
    }
    Some(r)
}

impl FieldFacts {
    /// Facts that change nothing: no refusal, no console. The test default.
    pub fn none() -> Self {
        FieldFacts {
            fg_hwnd: 0,
            fg_pid: 0,
            fg_child_pids: Vec::new(),
            console_window: false,
            uia: None,
            edit_password: None,
            msaa_protected: None,
            console_selection: ConsoleSelection::NotAsked,
        }
    }

    /// PIDs owned by `fg_hwnd` or any of its Win32 descendant windows.
    pub fn allowed_uia_pids(&self) -> Vec<u32> {
        let mut pids = Vec::with_capacity(1 + self.fg_child_pids.len());
        if self.fg_pid != 0 {
            pids.push(self.fg_pid);
        }
        for &pid in &self.fg_child_pids {
            if pid != 0 && !pids.contains(&pid) {
                pids.push(pid);
            }
        }
        pids
    }

    /// The UIA reading, only if it answered, stayed on the checked non-zero
    /// `fg_hwnd` before and after, and came from an allowed process of `fg_hwnd`
    /// (`fg_pid` or one of its descendant windows' PIDs).
    fn uia_of_target(&self) -> Option<&UiaFocusReading> {
        let r = self.uia.as_ref()?;
        let allowed = self.allowed_uia_pids();
        uia_for_target(r, self.fg_hwnd, &allowed)
    }

    /// The focused element is a password box.
    pub fn password_field(&self) -> bool {
        self.edit_password == Some(true)
            || self.msaa_protected == Some(true)
            || self.uia_of_target().is_some_and(|r| r.is_password)
    }

    /// The focused element is an xterm.js terminal: its keyboard input is the
    /// hidden textarea xterm.js creates with class `xterm-helper-textarea`
    /// (measured in VS Code 1.151, see the contract).
    pub fn terminal_panel(&self) -> bool {
        self.uia_of_target().is_some_and(|r| {
            r.class_name
                .split_ascii_whitespace()
                .any(|c| c.eq_ignore_ascii_case(XTERM_HELPER_CLASS))
        })
    }

    /// How the line-break rule sees this target beyond its process name.
    pub fn console_sight(&self) -> ConsoleSight {
        if self.console_window {
            ConsoleSight::WindowClass
        } else if self.terminal_panel() {
            ConsoleSight::TerminalPanel
        } else {
            ConsoleSight::NotSeen
        }
    }

    /// The refusal these facts call for, if any. Password first: it is the one
    /// where typing does harm (the words go through the clipboard into a field
    /// whose content the user cannot see).
    pub fn refusal(&self, evidence: Option<FocusInputState>) -> Option<InjectOutcome> {
        if self.password_field() {
            return Some(InjectOutcome {
                ok: false,
                // Same shape as the macOS secure-input refusal
                // (`preflight::synthetic_input_verdict`): the delivery succeeded,
                // only the injection was withheld.
                mode: InjectMode::Cached,
                error_code: Some(error_codes::INJECT_SECURE_INPUT_ACTIVE),
                error_message: Some(format!(
                    "the focused field is a password box ({}); FlowMic does not type or paste \
                     into one, so nothing was typed and the clipboard was not touched",
                    self.one_line()
                )),
                focus_evidence: evidence,
            });
        }
        if self.console_selection == ConsoleSelection::Selecting {
            return Some(InjectOutcome {
                ok: false,
                // Non-cached ⇒ failed, as every INJECT_NO_TEXT_TARGET.
                mode: InjectMode::SendInput,
                error_code: Some(error_codes::INJECT_NO_TEXT_TARGET),
                error_message: Some(format!(
                    "the console is selecting text (Mark mode), where typed keys move the \
                     selection and the words are lost, so nothing was typed ({})",
                    self.one_line()
                )),
                focus_evidence: evidence,
            });
        }
        None
    }

    /// One copy-pasteable line of raw readings.
    pub fn one_line(&self) -> String {
        let uia = match &self.uia {
            None => "(not asked)".to_string(),
            Some(r) if !r.answered => {
                let mut tags = String::new();
                r.setup.push_tags(&mut tags);
                format!("(no answer: {}{} ms={})", r.note, tags, r.elapsed_ms)
            }
            Some(r) => {
                let mut tags = String::new();
                r.setup.push_tags(&mut tags);
                let allowed = self.allowed_uia_pids();
                let rejected = if self.fg_hwnd != 0
                    && r.fg_before == self.fg_hwnd
                    && r.fg_after == self.fg_hwnd
                    && (r.pid == 0 || !allowed.contains(&r.pid))
                {
                    format!(" rejected=pid_outside_target(pid={})", r.pid)
                } else {
                    String::new()
                };
                format!(
                    "class={:?} aria={:?} password={} pid={} fg=0x{:x}->0x{:x}{} ms={}{}",
                    r.class_name, r.aria_role, r.is_password, r.pid, r.fg_before, r.fg_after, tags, r.elapsed_ms, rejected
                )
            }
        };
        format!(
            "stage1c fg_hwnd=0x{:x} fg_pid={} console_window={} uia={} edit_password={} msaa_protected={} console_selection={:?}",
            self.fg_hwnd,
            self.fg_pid,
            self.console_window,
            uia,
            tri(self.edit_password),
            tri(self.msaa_protected),
            self.console_selection,
        )
    }
}

fn tri(v: Option<bool>) -> &'static str {
    match v {
        None => "(n/a)",
        Some(true) => "true",
        Some(false) => "false",
    }
}

/// `STATE_SYSTEM_PROTECTED` (oleacc): the element's content is a password.
pub const STATE_SYSTEM_PROTECTED: i32 = 0x2000_0000;

/// Accept an MSAA reading only when the foreground window checked here stayed
/// the same before and after, matches the window MSAA read, and MSAA's own
/// foreground window stayed the same before and after its walk. A reading of
/// another window is no evidence (`None`).
pub fn msaa_reading_for_target(
    fg_before: u64,
    fg_after: u64,
    msaa: Option<&crate::inject::msaa_focus::MsaaReading>,
) -> Option<&crate::inject::msaa_focus::MsaaReading> {
    msaa.filter(|r| {
        r.answered
            && fg_before != 0
            && fg_before == fg_after
            && r.same_foreground_window()
            && r.fg_hwnd == fg_before
    })
}

/// Does this MSAA reading show a focused password element? Only a reading
/// that walked into the focused element on a single stable foreground window
/// counts: depth 0 or a name equal to the window title is the window shell
/// (`msaa_focus::judge`), and `-1` is a state the provider did not answer.
pub fn msaa_protected(r: &crate::inject::msaa_focus::MsaaReading) -> bool {
    r.answered
        && r.same_foreground_window()
        && r.depth > 0
        && !r.name_equals_window_title
        && r.state != -1
        && r.state & STATE_SYSTEM_PROTECTED != 0
}

/// The class xterm.js gives the textarea that takes its keyboard input.
pub const XTERM_HELPER_CLASS: &str = "xterm-helper-textarea";

/// Budget for the UIA read. A wedged target must not hold the utterance.
pub const UIA_BUDGET_MS: u64 = 100;

/// Budget for the console-selection helper (spawn + attach + answer).
pub const CONSOLE_PROBE_BUDGET_MS: u64 = 300;
/// Bound on waiting to reap the console-selection child after `kill()`.
pub const CONSOLE_KILL_REAP_MS: u64 = 50;

/// `ES_PASSWORD`, as a plain number so the pure test below can pin it.
pub const ES_PASSWORD: u32 = 0x20;

/// Is `class` a Win32 edit control whose style bits mean what `ES_*` says?
/// `Edit`, WinForms' `WindowsForms10.EDIT.app…`, and the RichEdit classes.
pub fn is_edit_class(class: &str) -> bool {
    let c = class.to_ascii_uppercase();
    c == "EDIT" || c.contains(".EDIT.") || c.starts_with("RICHEDIT")
}

// ── the console-selection helper, child side ───────────────────────────────
//
// A process can be attached to one console at most, and attaching rebinds its
// std handles; FlowMic itself must never do that. So the question is asked by
// a short-lived child: our own executable started with `CONSOLE_PROBE_FLAG`,
// which does this and nothing else (no window, no sidecar, no single-instance
// lock: `main.rs` returns before `run()`). One byte comes back as the exit code.

/// The argument that puts our executable into console-probe mode.
pub const CONSOLE_PROBE_FLAG: &str = "--flowmic-console-probe";

pub const PROBE_EXIT_NOT_SELECTING: i32 = 0x10;
pub const PROBE_EXIT_SELECTING: i32 = 0x11;
pub const PROBE_EXIT_ATTACH_FAILED: i32 = 0x20;
pub const PROBE_EXIT_INFO_FAILED: i32 = 0x21;
pub const PROBE_EXIT_BAD_ARGS: i32 = 0x22;

/// The child's answer, from its exit code. Everything but the two answers is
/// `Unknown` (a crash, a kill on timeout, a failed attach).
pub fn selection_from_exit(code: Option<i32>) -> ConsoleSelection {
    match code {
        Some(PROBE_EXIT_SELECTING) => ConsoleSelection::Selecting,
        Some(PROBE_EXIT_NOT_SELECTING) => ConsoleSelection::NotSelecting,
        _ => ConsoleSelection::Unknown,
    }
}

/// `Some(exit code)` iff `args` (the process arguments, program name first)
/// ask for console-probe mode. The caller exits with it before doing anything
/// else. Accepts `OsString` slices so non-UTF-8 arguments never panic.
pub fn console_probe_child_mode<S: AsRef<std::ffi::OsStr>>(args: &[S]) -> Option<i32> {
    if args.get(1).and_then(|s| s.as_ref().to_str()) != Some(CONSOLE_PROBE_FLAG) {
        return None;
    }
    let Some(pid) = args
        .get(2)
        .and_then(|s| s.as_ref().to_str())
        .and_then(|p| p.parse::<u32>().ok())
    else {
        return Some(PROBE_EXIT_BAD_ARGS);
    };
    Some(console_selection_exit_code(pid))
}

#[cfg(windows)]
fn console_selection_exit_code(pid: u32) -> i32 {
    win::console_selection_exit_code(pid)
}

#[cfg(not(windows))]
fn console_selection_exit_code(_pid: u32) -> i32 {
    PROBE_EXIT_ATTACH_FAILED
}

// ── the readers, parent side (Windows) ─────────────────────────────────────

/// Wait up to `budget` for a probe process to exit; on overrun, kill it and
/// bound the post-kill reap wait to `reap_budget` so the inject gate cannot block.
#[cfg(any(test, windows))]
pub(crate) fn wait_probe_exit_with<C, E>(
    target: &mut C,
    budget: std::time::Duration,
    reap_budget: std::time::Duration,
    mut try_wait: impl FnMut(&mut C) -> Result<Option<Option<i32>>, E>,
    mut kill: impl FnMut(&mut C),
) -> ConsoleSelection {
    let started = std::time::Instant::now();
    loop {
        match try_wait(target) {
            Ok(Some(code)) => return selection_from_exit(code),
            Ok(None) if started.elapsed() < budget => {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            _ => {
                kill(target);
                let reap_started = std::time::Instant::now();
                loop {
                    match try_wait(target) {
                        Ok(Some(_)) | Err(_) => return ConsoleSelection::Unknown,
                        Ok(None) if reap_started.elapsed() < reap_budget => {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                        Ok(None) => return ConsoleSelection::Unknown,
                    }
                }
            }
        }
    }
}

/// Accept a console-selection reading only when the foreground window stayed the
/// same and still belongs to the same process afterwards, so a recycled PID or
/// foreground move cannot produce a refusal.
#[cfg(any(test, windows))]
pub fn console_selection_for_target(
    fg_before: u64,
    fg_after: u64,
    pid_before: u32,
    pid_after: u32,
    selection: ConsoleSelection,
) -> ConsoleSelection {
    if fg_before != 0 && fg_before == fg_after && pid_before != 0 && pid_before == pid_after {
        selection
    } else {
        ConsoleSelection::Unknown
    }
}

/// Try `primary`; fall back to `fallback` when `primary` fails, returning
/// `(value, used_fallback)`.
#[cfg(any(test, windows))]
pub(crate) fn try_with_fallback_noted<T, E>(
    primary: impl FnOnce() -> Result<T, E>,
    fallback: impl FnOnce() -> Result<T, E>,
) -> Result<(T, bool), E> {
    match primary() {
        Ok(v) => Ok((v, false)),
        Err(_) => fallback().map(|v| (v, true)),
    }
}

/// Assemble a [`UiaFocusReading`] from `Cached*` element properties.
/// A failed `CachedIsPassword` read (`None`) keeps `answered = false`
/// with a diagnostic note so it is never recorded as `password=false`.
#[cfg(any(test, windows))]
pub(crate) fn reading_from_cached(
    setup: UiaSetupFlags,
    fg_before: u64,
    fg_after: u64,
    class_name: Option<String>,
    aria_role: Option<String>,
    is_password: Option<bool>,
    pid: Option<u32>,
) -> UiaFocusReading {
    let mut out = UiaFocusReading {
        setup,
        fg_before,
        fg_after,
        ..Default::default()
    };
    match is_password {
        Some(pw) => {
            out.answered = true;
            out.class_name = class_name.unwrap_or_default();
            out.aria_role = aria_role.unwrap_or_default();
            out.is_password = pw;
            out.pid = pid.unwrap_or(0);
        }
        None => {
            out.answered = false;
            out.note = "CachedIsPassword failed";
        }
    }
    out
}

#[cfg(any(test, windows))]
pub(crate) fn uia_slots() -> &'static std::sync::Arc<crate::inject::msaa_focus::WorkerSlots> {
    static SLOTS: std::sync::OnceLock<std::sync::Arc<crate::inject::msaa_focus::WorkerSlots>> =
        std::sync::OnceLock::new();
    SLOTS.get_or_init(|| {
        std::sync::Arc::new(crate::inject::msaa_focus::WorkerSlots::default())
    })
}

/// Other platforms: nothing is read, nothing changes. macOS has its own
/// secure-input gate (`preflight.rs`); Linux and macOS terminal panels are open
/// rows in the contract.
#[cfg(not(windows))]
pub fn read_field_facts(_msaa: Option<&crate::inject::msaa_focus::MsaaReading>) -> FieldFacts {
    FieldFacts::none()
}

// ── the seam ───────────────────────────────────────────────────────────────
//
// Thread-local for the reason `msaa_focus` gives: tests run in parallel and the
// inject gate is process-wide. The default is `FieldFacts::none()`, which
// changes nothing, so no pre-existing test moves.

#[cfg(test)]
thread_local! {
    static TEST_FACTS: std::cell::RefCell<Option<FieldFacts>> = const { std::cell::RefCell::new(None) };
}

/// Production: read, record, return.
#[cfg(not(test))]
pub fn field_facts(msaa: Option<&crate::inject::msaa_focus::MsaaReading>) -> FieldFacts {
    let facts = read_field_facts(msaa);
    crate::forensic::record("inject", &facts.one_line());
    facts
}

#[cfg(test)]
pub fn field_facts(_msaa: Option<&crate::inject::msaa_focus::MsaaReading>) -> FieldFacts {
    TEST_FACTS.with(|f| f.borrow().clone()).unwrap_or_else(FieldFacts::none)
}

#[cfg(test)]
pub(crate) fn with_test_facts(facts: FieldFacts) -> TestFactsGuard {
    TEST_FACTS.with(|f| *f.borrow_mut() = Some(facts));
    TestFactsGuard
}

#[cfg(test)]
pub(crate) struct TestFactsGuard;

#[cfg(test)]
impl Drop for TestFactsGuard {
    fn drop(&mut self) {
        TEST_FACTS.with(|f| *f.borrow_mut() = None);
    }
}

#[cfg(test)]
#[path = "field_check_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "field_check_win_tests.rs"]
mod win_tests;
