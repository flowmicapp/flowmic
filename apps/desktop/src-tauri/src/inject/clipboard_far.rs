// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §0 (a window that shows another
//     computer: when Ctrl+V is sent, and when not)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// BEFORE THE KEY, FOR A PROGRAM THAT SENDS THE CLIPBOARD TO ANOTHER COMPUTER.
//
// RustDesk passes a key on at once. The text it has to read here first and send after it, so the
// key came first and the other computer pasted what it had before: 3 of 10 texts, all called
// `injected` (2026-12-23). So the key waits until the program has read the text, and a while
// longer. How long is in `paste_rules.rs` (`goes_over`), nowhere in here.
//
// WHO READ IT. Windows names a reader by the window it opened the clipboard with, and RustDesk
// opens it without one (10 of 10). But a reader stands still until we hand the text over, waiting
// for the thread that owns the clipboard, and Windows can say whom a thread waits for
// (`GetThreadWaitChain`): so the threads of the target's own program are asked.

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{CloseHandle, FILETIME};
use windows::Win32::System::Diagnostics::Debug::{
    CloseThreadWaitChainSession, GetThreadWaitChain, OpenThreadWaitChainSession, WctThreadType,
    OPEN_THREAD_WAIT_CHAIN_SESSION_FLAGS, WAITCHAIN_NODE_INFO, WAIT_CHAIN_THREAD_OPTIONS,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, Thread32First, Thread32Next, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use windows::Win32::System::Threading::{GetCurrentThreadId, GetSystemTimes};
use windows::Win32::UI::WindowsAndMessaging::{GetGUIThreadInfo, GUITHREADINFO};

use crate::forensic;
use crate::inject::clipboard_deliver::ours_would_be_pasted;
use crate::inject::clipboard_owner::{Formats, Hold};
use crate::inject::paste_rules::{goes_over, nobody_free, Before, GiveBack, Key, HOLD, SOON};
use crate::inject::sendinput::InjectError;
use crate::inject::target_window::TargetWindow;

/// The reader stands still while we look for it, so not for long. To ask one thread took 45 to
/// 290 ms on a busy computer; RustDesk has 13 to be asked, 560 ms on a calm one (2026-12-23).
const LOOK_FOR_IT: Duration = Duration::from_secs(2);

/// The thread that was found last: a program reads with the same one each time, so it is asked
/// first. Only a guess, it is asked like any other.
static LAST: AtomicU32 = AtomicU32::new(0);

/// Is it a thread of the target's own program that waits for this one, which owns the clipboard?
/// Asked before the text is handed over. `false` = another one, or it could not be found out.
pub(super) fn the_target_waits_for_us(target: &TargetWindow) -> bool {
    let began = Instant::now();
    let me = unsafe { GetCurrentThreadId() };
    let its = its_processes(target);
    let session = unsafe { OpenThreadWaitChainSession(OPEN_THREAD_WAIT_CHAIN_SESSION_FLAGS(0), None) };
    if session.is_null() {
        return false;
    }
    let mut asked = 0;
    // Only a thread that has to do with windows can have opened the clipboard, and to ask that is quick.
    let mut threads: Vec<u32> = threads().into_iter().filter(|(pid, t)| its.contains(pid) && has_input(*t)).map(|(_, t)| t).collect();
    let last = LAST.load(Ordering::Relaxed);
    threads.sort_by_key(|t| *t != last);
    let found = threads.into_iter().take_while(|_| began.elapsed() < LOOK_FOR_IT).any(|thread| {
        asked += 1;
        let it_is = unsafe { waits_for(session, thread, me) };
        if it_is {
            LAST.store(thread, Ordering::Relaxed);
        }
        it_is
    });
    unsafe { CloseThreadWaitChainSession(session) };
    forensic::record("inject", &format!("clipboard: its reader is {}the target's own program; {asked} thread(s) asked in {}ms", if found { "" } else { "not known to be " }, began.elapsed().as_millis()));
    found
}

/// The processes of the target's program. By the name of the file first: asking every process for
/// its path took longer than a third of a second.
fn its_processes(target: &TargetWindow) -> Vec<u32> {
    let (mut its, me) = (Vec::new(), std::process::id());
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return its };
        let mut p = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut more = Process32FirstW(snapshot, &mut p).is_ok();
        while more {
            let file: Vec<u16> = p.szExeFile.iter().copied().take_while(|c| *c != 0).collect();
            if p.th32ProcessID != me && target.runs_a(&String::from_utf16_lossy(&file)) && target.is_its_program(p.th32ProcessID) {
                its.push(p.th32ProcessID);
            }
            more = Process32NextW(snapshot, &mut p).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    its
}

/// Every thread there is, with its process.
fn threads() -> Vec<(u32, u32)> {
    let mut all = Vec::new();
    unsafe {
        let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) else { return all };
        let mut t = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
        let mut more = Thread32First(snapshot, &mut t).is_ok();
        while more {
            all.push((t.th32OwnerProcessID, t.th32ThreadID));
            more = Thread32Next(snapshot, &mut t).is_ok();
        }
        let _ = CloseHandle(snapshot);
    }
    all
}

fn has_input(thread: u32) -> bool {
    let mut g = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    unsafe { GetGUIThreadInfo(thread, &mut g) }.is_ok()
}

unsafe fn waits_for(session: *const core::ffi::c_void, thread: u32, whom: u32) -> bool {
    let mut nodes = [WAITCHAIN_NODE_INFO::default(); 8];
    let mut n = nodes.len() as u32;
    let mut cycle = Default::default();
    GetThreadWaitChain(session, 0, WAIT_CHAIN_THREAD_OPTIONS(0), thread, &mut n, nodes.as_mut_ptr(), &mut cycle).is_ok()
        && nodes.iter().take(n as usize).skip(1).any(|x| x.ObjectType == WctThreadType && x.Anonymous.ThreadObject.ThreadId == whom)
}

/// The time the processors had nothing to do, and all their time.
pub(super) fn processors() -> (u64, u64) {
    let n = |t: FILETIME| (t.dwHighDateTime as u64) << 32 | t.dwLowDateTime as u64;
    let (mut idle, mut kernel, mut user) = Default::default();
    // The kernel's time has the idle time in it.
    unsafe { GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)) }.map_or((0, 0), |()| (n(idle), n(kernel) + n(user)))
}

/// `Some(sure)`: the key may go out; `sure` = the program had read the text, and this computer had
/// time for it. `None`: something else was copied meanwhile, offer ours again.
pub(super) fn wait_for_the_program(
    hold: &Hold,
    formats: &Formats,
    at_once: bool,
    last_call: Instant,
    moved: impl Fn() -> Option<InjectError>,
) -> Result<Option<bool>, InjectError> {
    let (began, busy) = (Instant::now(), processors());
    let mut put_there_anew = None::<Instant>;
    loop {
        if let Some(e) = moved() {
            hold.leave(GiveBack::Now);
            return Err(e);
        }
        let h = hold.held();
        if !h.ours && put_there_anew.is_none() {
            if !ours_would_be_pasted(hold, formats) {
                return Ok(None);
            }
            // The same text, but no longer from us: nobody tells us who reads it.
            put_there_anew = Some(Instant::now());
        }
        let before = match (put_there_anew, h.before_the_key) {
            (Some(at), Before::Nobody) => Before::Another(at.elapsed()),
            (_, b) => b,
        };
        let no_time_left = Instant::now() + SOON > last_call;
        // `since_key` counts from the offer until the key is sent.
        let key = if no_time_left { Key::Never } else { goes_over(at_once, h.since_key, before) };
        match key {
            Key::NotYet => std::thread::sleep(Duration::from_millis(5)),
            Key::Now { sure } => {
                let crowded = nobody_free(busy, processors());
                forensic::record("inject", &format!("clipboard: the text goes to another computer; the key {}ms after the text, {before:?}, no processor free: {crowded}", h.since_key.as_millis()));
                return Ok(Some(sure && !crowded));
            }
            Key::Never => {
                // A program that gets to it late still finds the text and not what the person had.
                hold.leave(GiveBack::After(HOLD));
                return Err(InjectError::TargetNotReady(format!(
                    "a program that sends the clipboard to another computer, and after {}ms {}: \
                     Ctrl+V would paste something else there; no key was sent",
                    began.elapsed().as_millis(),
                    if no_time_left { "there was no time left to wait for it" } else { "it has not read the text" },
                )));
            }
        }
    }
}
