// The window a Ctrl+V went to, as far as the paste rules (`paste_rules.rs`) ask about it:
// does it answer, is a reader of the clipboard its program, and can our key be waiting
// where the window itself does not show it.
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***

use std::time::{Duration, Instant};

use windows::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetAncestor, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, SendMessageTimeoutW, GA_ROOT, SMTO_ABORTIFHUNG, WM_NULL,
};

use crate::inject::typed_text::{sends_the_clipboard_over, shows_another_computer};

/// The window of Windows' own Remote Desktop, also inside other programs. The rest are known by
/// their names: `typed_text.rs`, one list for typing and pasting.
const FAR: [&str; 1] = ["TscShellContainerClass"];

/// A part of a window that belongs to a program whose pages or documents run apart from the
/// thread that answers for the window: Chromium with everything built on it (Edge, Chrome,
/// Electron, WebView2), Firefox, Java (AWT), and the frame Windows puts around a Store app.
/// Edge 2026-12-22: page busy for 4 s, the window answered all the while.
fn hides_waiting_keys(class: &str) -> bool {
    ["Chrome_", "Mozilla", "SunAwt", "ApplicationFrame", "Windows.UI.Core"].iter().any(|p| class.starts_with(p))
}

#[derive(Debug, Clone, Default)]
pub(super) struct TargetWindow {
    pub hwnd: u64,
    pub far: bool,
    /// Its program sends the clipboard to that computer by itself, and our key has to wait for it
    /// (`typed_text.rs`, `FAR_PROGRAMS`; `clipboard_far.rs`).
    pub sends_over: Option<bool>,
    pub behind: bool,
    /// The window itself is Chromium's.
    pub chromium: bool,
    /// Every process that owns a part of it (a Store app's frame is Windows', its content the
    /// app's), and their programs: Electron reads the clipboard in a process of its own too.
    pids: Vec<u32>,
    programs: Vec<String>,
}

impl TargetWindow {
    pub fn look_at(hwnd: u64) -> Self {
        Self::look_with(hwnd, program_of)
    }

    fn look_with(hwnd: u64, program_of: impl Fn(u32) -> Option<String>) -> Self {
        unsafe extern "system" fn part(h: HWND, lp: LPARAM) -> BOOL {
            let t = &mut *(lp.0 as *mut TargetWindow);
            let class = class_of(h);
            t.behind |= hides_waiting_keys(&class);
            t.far |= FAR.contains(&class.as_str());
            let pid = pid_of(h.0 as u64);
            if pid != 0 && !t.pids.contains(&pid) {
                t.pids.push(pid);
            }
            BOOL(1)
        }
        let mut t = Self { hwnd, ..Self::default() };
        if hwnd != 0 {
            let lp = LPARAM(&mut t as *mut TargetWindow as isize);
            unsafe {
                let _ = part(HWND(hwnd as *mut _), lp);
                let _ = EnumChildWindows(HWND(hwnd as *mut _), Some(part), lp);
            }
        }
        t.chromium = hwnd != 0 && class_of(HWND(hwnd as *mut _)).starts_with("Chrome_");
        t.programs = t.pids.iter().filter_map(|p| program_of(*p)).collect();
        // RustDesk reads every change of the clipboard by itself, and noted as the paste that
        // would give the user's own content back long before the other computer gets to it.
        t.far |= shows_another_computer(None, &title_of(hwnd)) || t.programs.iter().any(|p| shows_another_computer(Some(p), ""));
        t.sends_over = t.programs.iter().find_map(|p| sends_the_clipboard_over(p));
        t
    }

    #[cfg(test)]
    pub fn this_process() -> Self {
        Self { pids: vec![std::process::id()], ..Self::default() }
    }

    /// This process, seen as a program that has more of them.
    #[cfg(test)]
    pub fn this_program(sends_over: Option<bool>) -> Self {
        Self { programs: program_of(std::process::id()).into_iter().collect(), far: sends_over.is_some(), sends_over, ..Self::default() }
    }

    /// Is one of its programs a file of this name?
    pub fn runs_a(&self, file: &str) -> bool {
        let file = file.to_lowercase();
        self.programs.iter().any(|p| p.rsplit('\\').next() == Some(&file))
    }

    pub fn is_its_program(&self, pid: u32) -> bool {
        self.pids.contains(&pid) || program_of(pid).is_some_and(|p| self.programs.contains(&p))
    }
}

/// Is `now` the window that was meant? A part of a window is as good as the window.
pub(super) fn same_window(meant: u64, now: u64) -> bool {
    let whole = |h: u64| unsafe { GetAncestor(HWND(h as *mut _), GA_ROOT) }.0 as u64;
    meant == now || (whole(meant) != 0 && whole(meant) == whole(now))
}

/// (class, title, does a part of it show another computer): `typed_text.rs` `Kind`.
pub(super) fn known_by(hwnd: u64) -> (String, String, bool) {
    (class_of(HWND(hwnd as *mut _)), title_of(hwnd), TargetWindow::look_at(hwnd).far)
}

/// From the frame alone: Windows keeps the title of another program's window itself, and does not
/// ask the program for it.
fn title_of(hwnd: u64) -> String {
    let mut title = [0u16; 512];
    let n = unsafe { GetWindowTextW(HWND(hwnd as *mut _), &mut title) };
    String::from_utf16_lossy(&title[..n.max(0) as usize])
}

fn class_of(h: HWND) -> String {
    let mut name = [0u16; 128];
    let n = unsafe { GetClassNameW(h, &mut name) };
    String::from_utf16_lossy(&name[..n.max(0) as usize])
}

pub(super) fn pid_of(hwnd: u64) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(HWND(hwnd as *mut _), Some(&mut pid)) };
    pid
}

/// The full path of a process's program, in small letters.
pub(super) fn program_of(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut path = [0u16; 1024];
        let mut n = path.len() as u32;
        let ok = QueryFullProcessImageNameW(process, PROCESS_NAME_FORMAT(0), windows::core::PWSTR(path.as_mut_ptr()), &mut n);
        let _ = CloseHandle(process);
        ok.ok()?;
        Some(String::from_utf16_lossy(&path[..n as usize]).to_lowercase())
    }
}

/// Since when a window has answered without a break. Asked now and then, never for long: a
/// stuck window costs [`Pulse::WAIT`] each time.
pub(super) struct Pulse {
    hwnd: u64,
    since: Option<Instant>,
    asked: Option<Instant>,
}

impl Pulse {
    const EVERY: Duration = Duration::from_millis(100);
    const WAIT: u32 = 50;

    pub fn of(hwnd: u64) -> Self {
        Self { hwnd, since: None, asked: None }
    }

    pub fn answering_for(&mut self) -> Option<Duration> {
        if self.asked.is_none_or(|t| t.elapsed() >= Self::EVERY) {
            let began = Instant::now();
            // Messages that are sent to this thread meanwhile are still handled.
            let r = unsafe {
                SendMessageTimeoutW(HWND(self.hwnd as *mut _), WM_NULL, WPARAM(0), LPARAM(0), SMTO_ABORTIFHUNG, Self::WAIT, None)
            };
            self.since = (r.0 != 0).then(|| self.since.unwrap_or(began));
            self.asked = Some(Instant::now());
        }
        self.since.map(|t| t.elapsed())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_that_can_hide_a_waiting_key_is_known_by_its_parts() {
        for c in ["Chrome_WidgetWin_1", "Chrome_RenderWidgetHostHWND", "MozillaWindowClass", "SunAwtFrame", "ApplicationFrameWindow"] {
            assert!(hides_waiting_keys(c), "{c}");
        }
        for c in ["Notepad", "Edit", "OpusApp", "CASCADIA_HOSTING_WINDOW_CLASS", "TscShellContainerClass", ""] {
            assert!(!hides_waiting_keys(c), "{c}");
        }
    }

    /// The window is any that is always there; whose it is, is made up.
    #[test]
    fn a_window_of_a_remote_program_shows_another_computer() {
        let some = unsafe { windows::Win32::UI::WindowsAndMessaging::GetDesktopWindow() }.0 as u64;
        let look = |path: &'static str| TargetWindow::look_with(some, |_| Some(path.to_string()));
        let of = |path| look(path).far;
        assert_eq!(look(r"c:\program files\rustdesk\rustdesk.exe").sends_over, Some(true));
        assert_eq!(look(r"c:\windows\system32\mstsc.exe").sends_over, None);
        assert!(of(r"c:\program files\rustdesk\rustdesk.exe") && of(r"c:\tools\tvnviewer.exe"));
        assert!(!of(r"c:\windows\system32\notepad.exe"));
    }

    /// No window at all answers nothing and belongs to nobody.
    #[test]
    fn nothing_is_not_a_target() {
        let t = TargetWindow::look_at(0);
        assert!(!t.is_its_program(0) && !t.is_its_program(std::process::id()));
        assert_eq!(Pulse::of(0).answering_for(), None);
    }

    #[test]
    fn a_program_is_known_by_its_path() {
        let me = program_of(std::process::id()).expect("own path");
        assert!(me.ends_with(".exe") && me == me.to_lowercase(), "{me}");
        let t = TargetWindow { programs: vec![me], ..Default::default() };
        assert!(t.is_its_program(std::process::id()));
    }
}
