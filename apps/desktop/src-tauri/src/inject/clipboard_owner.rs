// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (the clipboard while a text of ours is on it)
//   docs/strategy/2026-12-23-desktop-paste-hold-design.md §1
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// THE THREAD THAT OWNS THE CLIPBOARD WHILE OUR TEXT OR PICTURE IS ON IT.
//
// Whoever reads the clipboard waits for its owner, so the owner does nothing else and always
// answers. It puts our formats there ONCE, without their data (delayed rendering), and nothing
// touches the clipboard again until it is given back: any change between our Ctrl+V and the
// target's read makes Chromium drop the paste, the same text put there anew included (measured
// on FlowMic Solo 2026-12-22). It keeps what the user had and gives it back when it is told to
// (`paste_rules::GiveBack`), or by itself when whoever was to tell it is gone.
//
// Three facts paid for elsewhere and kept here:
//   · RV-39: a window that is destroyed while its formats are still only promised makes the OS
//     drop them. So the clipboard is given back FIRST and the window goes after that.
//   · D-MKT-8: the data leaves this process only through `WM_RENDERFORMAT` below. No such
//     message = nobody has the text (`clipboard_outcome::text_never_left_us`).
//   · NR-390: the clipboard is never opened without a window (`clipboard_snapshot.rs`).

use std::cell::RefCell;
use std::sync::{mpsc, Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{GetLastError, SetLastError, HANDLE, HWND, LPARAM, LRESULT, WIN32_ERROR, WPARAM};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardOwner, GetClipboardSequenceNumber, GetOpenClipboardWindow,
    OpenClipboard, SetClipboardData,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetForegroundWindow, MsgWaitForMultipleObjects,
    PeekMessageW, PostMessageW, RegisterClassW, HWND_MESSAGE, MSG, PM_REMOVE, QS_ALLINPUT, WINDOW_EX_STYLE,
    WINDOW_STYLE, WM_APP, WM_DESTROYCLIPBOARD, WM_RENDERFORMAT, WNDCLASSW,
};

use crate::forensic;
use crate::inject::clipboard_snapshot::person::{format_id, Person};
use crate::inject::clipboard_snapshot::{replace_if, WinClipboardApi};
use crate::inject::image::{CF_BITMAP_U32, CF_DIB_U32};
use crate::inject::boxes_seen;
use crate::inject::clipboard_far::the_target_waits_for_us;
use crate::inject::paste_rules::{is_over, Before, Fetched, GiveBack, InBox, AWAKE_FOR, FAR_HOLD, HOLD, SOON, STUCK_HOLD};
use crate::inject::person_keys::PersonKeys;
use crate::inject::readback::{LandingEvidence, LandingWatch};
use crate::inject::target_window::{pid_of, program_of, Pulse, TargetWindow};

#[path = "clipboard_render.rs"]
mod render;
#[path = "clipboard_transient.rs"]
mod transient;

const CF_UNICODETEXT_U32: u32 = 13;
const MSG_WAKE: u32 = WM_APP + 1;
/// Whoever was to say when to give back is gone (a panic): it happens by itself this long after
/// the longest hold.
const FORGOTTEN: Duration = Duration::from_secs(4);
/// Another program can keep the clipboard open. Giving back is tried again this often, at first
/// and later, for so long.
const TRY_EVERY: (Duration, Duration) = (Duration::from_millis(5), Duration::from_millis(50));
/// While ours is on it, the keys of the person are looked at this often (`person_keys.rs`): from
/// Ctrl to V a person needs some 50 ms at least.
const LOOK_EVERY: Duration = Duration::from_millis(10);
const TRY_OFTEN_FOR: Duration = Duration::from_secs(5);
const TRY_FOR: Duration = Duration::from_secs(60);

pub(super) type Formats = Vec<(u32, Vec<u8>)>;

/// Why our formats did not go on the clipboard.
#[derive(Debug)]
pub(super) enum NoStart {
    /// It is not as it was when it was read: read it again. Nothing was touched.
    Changed,
    Failed(&'static str, u32),
}

struct State {
    formats: Formats,
    /// Waiting to take the place of `formats`.
    next: Option<Formats>,
    fetched: Fetched,
    /// When the target read it, since the key.
    target_read: Option<Duration>,
    /// The first who read it before the key: was it the target, and when. Only asked for a target
    /// that sends the clipboard to another computer.
    before_the_key: Option<(bool, Instant)>,
    /// ... and it is being found out now.
    being_read: bool,
    /// The format the first reader asked for.
    asked_for: Option<u32>,
    ours: bool,
    person: Option<Person>,
    /// Since when the user's own content is away.
    away: Instant,
    /// Our Ctrl+V, or the offer until it is sent.
    key: Instant,
    key_sent: bool,
    /// `None` = not decided yet.
    plan: Option<GiveBack>,
    watch: LandingWatch,
    /// What the watch said last: it ends with the hold, and the answer to the phone may come after.
    said_last: Option<(InBox, LandingEvidence)>,
    target: TargetWindow,
    /// The user has their clipboard back, or something else is on it, or it was given up.
    over: bool,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

impl State {
    /// Nothing can be read about the box, and it has been so for several texts: as if it could not be asked.
    fn is_mute(&self) -> bool {
        self.watch.is_mute() == Some(true) && boxes_seen::window_is_mute(self.target.hwnd)
    }

    fn in_box(&self) -> InBox {
        if let Some((b, _)) = self.said_last {
            return b;
        }
        match self.watch.in_box() {
            InBox::Late if self.is_mute() => InBox::CannotTell,
            b => b,
        }
    }
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// How a hold stands.
#[derive(Debug, Clone, Copy)]
pub(super) struct Held {
    pub fetched: Fetched,
    pub target_read: Option<Duration>,
    pub before_the_key: Before,
    pub key_sent: bool,
    pub asked_for: Option<u32>,
    pub ours: bool,
    pub over: bool,
    pub plan: Option<GiveBack>,
    pub since_key: Duration,
    /// The text may still turn up in its box ([`LandingWatch::may_still_show_it`],
    /// [`LandingWatch::may_show_it_in_front`]).
    pub awaited: bool,
    pub in_box: InBox,
}

/// Our formats on the clipboard. The thread behind it lives on without this handle.
#[derive(Clone)]
pub(super) struct Hold {
    shared: Arc<Shared>,
    hwnd: isize,
}

impl Hold {
    pub fn start(formats: Formats, person: Person, target: TargetWindow) -> Result<Hold, NoStart> {
        let now = Instant::now();
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                formats,
                next: None,
                fetched: Fetched::Nobody,
                target_read: None,
                before_the_key: None,
                being_read: false,
                asked_for: None,
                ours: true,
                person: Some(person),
                away: now,
                key: now,
                key_sent: false,
                plan: None,
                watch: LandingWatch::inert(),
                said_last: None,
                target,
                over: false,
            }),
            changed: Condvar::new(),
        });
        let (tx, rx) = mpsc::channel();
        let for_thread = shared.clone();
        std::thread::Builder::new()
            .name("flowmic-clipboard".into())
            .spawn(move || run(&for_thread, &tx))
            .map_err(|_| NoStart::Failed("clipboard thread", 0))?;
        let hwnd = rx.recv().unwrap_or(Err(NoStart::Failed("clipboard thread ended", 0)))?;
        Ok(Hold { shared, hwnd })
    }

    pub fn held(&self) -> Held {
        let s = self.shared.lock();
        Held {
            fetched: s.fetched,
            target_read: s.target_read,
            before_the_key: match s.before_the_key {
                None if s.being_read => Before::Reading,
                None => Before::Nobody,
                Some((true, at)) => Before::TheTarget(at.elapsed()),
                Some((false, at)) => Before::Another(at.elapsed()),
            },
            key_sent: s.key_sent,
            asked_for: s.asked_for,
            ours: s.ours,
            over: s.over,
            plan: s.plan,
            since_key: s.key.elapsed(),
            awaited: !s.is_mute() && s.watch.may_still_show_it() || (s.watch.may_show_it_in_front() && is_in_front(s.target.hwnd)),
            in_box: s.in_box(),
        }
    }

    pub fn landing(&self) -> LandingEvidence {
        let s = self.shared.lock();
        s.said_last.map_or_else(|| s.watch.evidence(), |(_, e)| e)
    }

    pub fn target_hwnd(&self) -> u64 {
        self.shared.lock().target.hwnd
    }

    pub fn watch_with(&self, watch: LandingWatch) {
        self.shared.lock().watch = watch;
    }

    /// Called just before it does: a reader can be quicker than the return of the call.
    pub fn key_goes_out(&self) {
        let mut s = self.shared.lock();
        (s.key, s.key_sent) = (Instant::now(), true);
    }

    /// When the user's own content goes back.
    pub fn leave(&self, plan: GiveBack) {
        self.shared.lock().plan = Some(plan);
        self.wake();
    }

    /// `formats` take the place of what we offer now; what the user had stays with us. `false` =
    /// the clipboard is not ours any more, or it could not be done `within` this time (another
    /// program keeps it open); then the user's own content goes back, and `formats` nowhere.
    pub fn replace(&self, formats: Formats, target: TargetWindow, within: Duration) -> bool {
        {
            let mut s = self.shared.lock();
            if s.over || !s.ours {
                return false;
            }
            (s.next, s.target, s.plan, s.key, s.key_sent) = (Some(formats), target, None, Instant::now(), false);
            (s.watch, s.said_last) = (LandingWatch::inert(), None);
        }
        self.wake();
        let mut s = self.wait(within, |s| s.over || !s.ours || s.next.is_none());
        if s.next.take().is_some() {
            s.plan = Some(GiveBack::Now);
            return false;
        }
        !s.over && s.ours
    }

    /// Wait at most `within` for the hold to be over.
    pub fn is_over_within(&self, within: Duration) -> bool {
        self.wait(within, |s| s.over).over
    }

    fn wait(&self, within: Duration, until: impl Fn(&State) -> bool) -> MutexGuard<'_, State> {
        self.shared.changed.wait_timeout_while(self.shared.lock(), within, |s| !until(s)).unwrap_or_else(|p| p.into_inner()).0
    }

    fn wake(&self) {
        let _ = unsafe { PostMessageW(HWND(self.hwnd as *mut _), MSG_WAKE, WPARAM(0), LPARAM(0)) };
    }
}

thread_local! {
    static OWNER: RefCell<Option<Arc<Shared>>> = const { RefCell::new(None) };
    /// We are changing the clipboard ourselves: `WM_DESTROYCLIPBOARD` is our own doing.
    static OURSELVES: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn ourselves<R>(f: impl FnOnce() -> R) -> R {
    OURSELVES.set(true);
    let r = f();
    OURSELVES.set(false);
    r
}

/// The OS calls this, and a panic that leaves it ends the process without a word (0.2.1).
unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let owner = || OWNER.with(|o| o.borrow().clone());
        match msg {
            WM_RENDERFORMAT => {
                if let Some(o) = owner() {
                    serve(&o, wp.0 as u32);
                }
                LRESULT(0)
            }
            WM_DESTROYCLIPBOARD => {
                if let Some(o) = owner().filter(|_| !OURSELVES.get()) {
                    o.lock().ours = false;
                    o.changed.notify_all();
                }
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }))
    .unwrap_or(LRESULT(0))
}

/// Somebody reads: hand the data over, and note who it is. The clipboard is open, by them.
fn serve(o: &Shared, want: u32) {
    let window = unsafe { GetOpenClipboardWindow() }.map_or(0, |h| h.0 as u64);
    // The reader waits for this answer, so it is looked for only where the key depends on it.
    let ask = {
        let mut s = o.lock();
        s.being_read = s.target.sends_over.is_some() && !s.key_sent && s.before_the_key.is_none();
        s.being_read.then(|| s.target.clone())
    };
    let first = ask.map(|t| match pid_of(window) {
        0 => the_target_waits_for_us(&t),
        pid => t.is_its_program(pid),
    });
    let data = {
        let s = o.lock();
        let of = |f: u32| s.formats.iter().find(|(x, _)| *x == f).map(|(_, b)| b.clone());
        // CF_BITMAP is offered beside a DIB and is no memory: made from the DIB.
        of(want).map(|b| (b, false)).or_else(|| (want == CF_BITMAP_U32).then(|| of(CF_DIB_U32)).flatten().map(|b| (b, true)))
    };
    let served = data.and_then(|(bytes, as_bitmap)| unsafe {
        let handle = if as_bitmap { render::hbitmap_from_dib(&bytes) } else { render::alloc_bytes(&bytes) }?;
        SetClipboardData(want, HANDLE(handle)).ok()
    });
    // Who it was comes after the data: the reader is waiting.
    let pid = pid_of(window);
    let mut s = o.lock();
    s.being_read = false;
    s.asked_for = s.asked_for.or(Some(want));
    if served.is_none() {
        drop(s);
        return forensic::record("inject", &format!("clipboard: format {want} was asked for and could not be handed over"));
    }
    if !s.key_sent && s.before_the_key.is_none() {
        s.before_the_key = first.map(|is_target| (is_target, Instant::now()));
    }
    let is_target = pid != 0 && s.target.is_its_program(pid);
    if is_target && s.key_sent {
        s.fetched = Fetched::Target;
        s.target_read = Some(s.target_read.unwrap_or_else(|| s.key.elapsed()));
    } else if s.fetched == Fetched::Nobody {
        s.fetched = Fetched::Somebody;
    }
    let after = s.key.elapsed().as_millis();
    drop(s);
    o.changed.notify_all();
    let who = program_of(pid).map(|p| p.rsplit('\\').next().unwrap_or_default().to_string());
    forensic::record(
        "inject",
        &format!(
            "clipboard: format {want} read {after}ms after the key (or the offer) by {} — {}",
            who.as_deref().unwrap_or("a program Windows does not name"),
            match pid {
                0 => "it may be the target",
                _ if is_target => "the target's own program",
                _ => "not the target",
            },
        ),
    );
}

fn run(shared: &Arc<Shared>, ready: &mpsc::Sender<Result<isize, NoStart>>) {
    static CLASS: std::sync::Once = std::sync::Once::new();
    let class = w!("FlowMicClipboardRender");
    CLASS.call_once(|| {
        let c = WNDCLASSW { lpfnWndProc: Some(wndproc), lpszClassName: class, ..Default::default() };
        let _ = unsafe { RegisterClassW(&c) };
    });
    let made = unsafe {
        CreateWindowExW(WINDOW_EX_STYLE(0), class, PCWSTR::null(), WINDOW_STYLE(0), 0, 0, 0, 0, HWND_MESSAGE, None, None, None)
    };
    let hwnd = match made {
        Ok(h) => h,
        Err(e) => {
            let _ = ready.send(Err(NoStart::Failed("CreateWindow", e.code().0 as u32)));
            return;
        }
    };
    OWNER.with(|o| *o.borrow_mut() = Some(shared.clone()));
    let as_of = shared.lock().person.as_ref().map(|p| p.as_of);
    let formats = shared.lock().formats.clone();
    let put = put_there(hwnd, &formats, || as_of.is_none_or(|n| n == 0 || n == unsafe { GetClipboardSequenceNumber() }));
    // Emptied, and then a step failed: the user's own content goes back at once.
    let emptied = matches!(put, Err(NoStart::Failed(step, _)) if step != "OpenClipboard");
    let holds = put.is_ok() || emptied;
    if emptied {
        shared.lock().plan = Some(GiveBack::Now);
    }
    shared.lock().key = Instant::now();
    let _ = ready.send(put.map(|()| hwnd.0 as isize));
    if holds {
        hold(shared, hwnd);
    }
    {
        let mut s = shared.lock();
        (s.over, s.person) = (true, None);
        // The picture or text of a finished paste is not kept.
        (s.formats, s.next) = (Vec::new(), None);
        s.said_last = Some((s.in_box(), s.watch.evidence()));
        s.watch = LandingWatch::inert();
    }
    shared.changed.notify_all();
    let _ = unsafe { DestroyWindow(hwnd) };
    OWNER.with(|o| *o.borrow_mut() = None);
}

/// Until the clipboard is given back or somebody else has it.
fn hold(shared: &Shared, hwnd: HWND) {
    let mut giving: Option<Instant> = None;
    let mut pulse: Option<Pulse> = None;
    let mut keys = PersonKeys::default();
    loop {
        let every = match giving {
            Some(since) if since.elapsed() < TRY_OFTEN_FOR => TRY_EVERY.0,
            Some(_) => TRY_EVERY.1,
            None => LOOK_EVERY,
        };
        unsafe {
            // Every message ends the wait, one that is sent to us (a reader) included.
            MsgWaitForMultipleObjects(None, false, every.as_millis() as u32, QS_ALLINPUT);
            let mut m = MSG::default();
            while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                DispatchMessageW(&m);
            }
        }
        if !shared.lock().ours {
            forensic::record("inject", "clipboard: something else was copied meanwhile; it stays, and the user's earlier content is not put back over it");
            return;
        }
        let next = shared.lock().next.clone();
        if let Some(formats) = next {
            match put_there(hwnd, &formats, || is_owner(hwnd)) {
                Ok(()) => {
                    let mut s = shared.lock();
                    (s.formats, s.next, s.fetched, s.asked_for, s.target_read) = (formats, None, Fetched::Nobody, None, None);
                    // It is offered from now on: another program may have kept the clipboard open.
                    (s.before_the_key, s.key) = (None, Instant::now());
                    (giving, pulse, keys) = (None, None, PersonKeys::default());
                    drop(s);
                    shared.changed.notify_all();
                }
                // Still open in another program: again in a moment, `replace` waits.
                Err(NoStart::Failed("OpenClipboard", _)) => {}
                Err(_) => giving = giving.or(Some(Instant::now())),
            }
            if giving.is_none() {
                continue;
            }
        }
        let asked = keys.asked();
        if giving.is_none() && is_due(shared, &mut pulse, asked) {
            giving = Some(Instant::now());
        }
        let Some(since) = giving else { continue };
        if try_to_give_back(shared, hwnd, since) {
            return;
        }
        if since.elapsed() >= TRY_FOR {
            forensic::record("inject", "clipboard: another program kept it open for a minute; the user's earlier content could NOT be put back");
            return;
        }
    }
}

fn is_due(shared: &Shared, pulse: &mut Option<Pulse>, asked: bool) -> bool {
    let (plan, held, hwnd, far, seen, late) = {
        let s = shared.lock();
        let late = s.target.behind && s.key_sent && s.fetched != Fetched::Nobody && s.in_box() == InBox::Late;
        (s.plan, s.key.elapsed(), s.target.hwnd, s.target.far, s.watch.confirmed(), late)
    };
    let due = match plan {
        // Nothing is known of the text, and it was so until 0.5.11: their own paste comes first.
        None if late && asked && held >= SOON => true,
        None => held >= if far { FAR_HOLD } else { HOLD } + FORGOTTEN,
        Some(GiveBack::Now) => true,
        Some(GiveBack::After(d)) => is_over(d, held, seen, asked),
        Some(GiveBack::WhenAwake) => {
            // Asked without the lock: a reader's message can come in meanwhile.
            let awake = pulse.get_or_insert_with(|| Pulse::of(hwnd)).answering_for();
            seen || held >= STUCK_HOLD || awake.is_some_and(|a| a >= AWAKE_FOR) || !is_in_front(hwnd)
        }
    };
    if due && held >= HOLD {
        let s = shared.lock();
        s.watch.never_seen(is_in_front(hwnd));
        if let Some(mute) = s.watch.is_mute() {
            boxes_seen::window_was(hwnd, mute);
        }
    }
    due
}

/// One try: a program that keeps the clipboard open may be waiting for our text. `true` = done,
/// one way or the other.
fn try_to_give_back(shared: &Shared, hwnd: HWND, since: Instant) -> bool {
    if unsafe { GetOpenClipboardWindow() }.is_ok_and(|h| !h.0.is_null()) {
        return false;
    }
    let (formats, secret_too_late, lost, away) = {
        let s = shared.lock();
        let away = s.away.elapsed();
        match &s.person {
            Some(p) if p.too_late(away) => (Vec::new(), true, false, away),
            Some(p) => (p.with_marks(&format_id), false, p.lost, away),
            None => (Vec::new(), false, false, away),
        }
    };
    let kept = formats.len();
    let mut api = WinClipboardApi::once();
    let done = ourselves(|| replace_if(&mut api, formats, &|| is_owner(hwnd)));
    match done {
        Err(e) => {
            // Open in another program after all, or a step failed: again in a moment.
            if since.elapsed() >= TRY_FOR {
                forensic::record("inject", &format!("clipboard: putting the user's content back failed at last: {e}"));
            }
            false
        }
        Ok(false) => {
            shared.lock().ours = false;
            true
        }
        Ok(true) => {
            forensic::record(
                "inject",
                &format!(
                    "clipboard: given back after {}ms ({kept} format(s) with the marks{}{}); tried for {}ms",
                    away.as_millis(),
                    if secret_too_late { "; left EMPTY: it came from a password manager, which may not clear it any more" } else { "" },
                    if lost { "; its content could NOT be saved before" } else { "" },
                    since.elapsed().as_millis(),
                ),
            );
            shared.lock().ours = false;
            true
        }
    }
}

fn is_in_front(hwnd: u64) -> bool {
    unsafe { GetForegroundWindow() }.0 as u64 == hwnd
}

fn is_owner(hwnd: HWND) -> bool {
    unsafe { GetClipboardOwner() }.is_ok_and(|o| o == hwnd)
}

/// Our formats on the clipboard, without their data, if `still` says so once it is open.
fn put_there(hwnd: HWND, formats: &Formats, still: impl Fn() -> bool) -> Result<(), NoStart> {
    unsafe {
        open_retrying(hwnd).map_err(|c| NoStart::Failed("OpenClipboard", c))?;
        let r = if still() {
            ourselves(|| {
                EmptyClipboard().map_err(|e| NoStart::Failed("EmptyClipboard", e.code().0 as u32))?;
                for f in announced(formats) {
                    set_delayed(f).map_err(|c| NoStart::Failed(set_step(f), c))?;
                }
                // Not a step that can fail the paste: the text can be pasted without the marks.
                transient::mark_transient_content();
                Ok(())
            })
        } else {
            Err(NoStart::Changed)
        };
        let _ = CloseClipboard();
        r
    }
}

/// The formats ANNOUNCED on the clipboard: every row of the table, plus CF_BITMAP whenever a
/// CF_DIB is present. CF_BITMAP is announced without being a table row because it is served as a
/// GDI handle (see `serve`); announcing it explicitly means a target that asks for CF_BITMAP is
/// answered directly rather than relying on the system's synthesis of a still-unrendered delayed
/// format.
fn announced(formats: &[(u32, Vec<u8>)]) -> Vec<u32> {
    let mut out: Vec<u32> = formats.iter().map(|(f, _)| *f).collect();
    if out.contains(&CF_DIB_U32) && !out.contains(&CF_BITMAP_U32) {
        out.push(CF_BITMAP_U32);
    }
    out
}

/// `SetClipboardData(format, NULL)` — the DELAYED-RENDERING announcement.
///
/// 2026-07-29, reproduced deterministically on a CLEAN clipboard
/// (tests/clipboard_gdi_repro.rs): this call was reported as failing with
/// hr=0x80070006 every single time, and that verdict was FALSE.
///
/// `SetClipboardData` returns the handle it stored. For delayed rendering
/// the stored handle IS NULL — that is what "the data will be supplied
/// later" means — so a successful delayed announcement returns NULL, which
/// is byte-for-byte the value windows-rs treats as failure. It then builds
/// an error from whatever `GetLastError` happened to be holding — 6,
/// ERROR_INVALID_HANDLE, in the owner's record — and a perfectly good
/// clipboard write came back as a Win32 error.
///
/// Where that particular 6 came from is NOT established: the run that
/// produced it left no 「clipboard snapshot skipped」 line, so the snapshot's
/// GDI probe (the obvious suspect) had not failed that time. The number is
/// residue of unproven origin, and saying more than that would be inventing
/// a cause. It does not matter for the fix — clearing the code first makes
/// the verdict independent of whatever was left lying around.
///
/// Consequences, now visible in the record: EVERY image paste failed here
/// before the picture was ever offered to the target, and the text path's
/// clipboard-first attempt failed here too — text simply had SendInput to
/// fall through to (「clipboard-first failed …, fell through to a verified
/// SendInput」 on every such line in window-forensics.log), so nothing ever
/// surfaced. The delayed-render receipt mechanism has never once run.
///
/// The documented discriminator is the error code, not the return value:
/// clear it, make the call, and a NULL return with `GetLastError() == 0` is
/// success. The repo already uses exactly this shape for the other
/// zero-is-ambiguous clipboard API (`clipboard_snapshot.rs`
/// `enum_next`/EnumClipboardFormats).
unsafe fn set_delayed(format: u32) -> Result<(), u32> {
    SetLastError(WIN32_ERROR(0));
    if SetClipboardData(format, HANDLE(std::ptr::null_mut())).is_ok() {
        return Ok(());
    }
    // Read AFTER the call: this is the only thing that can tell a stored
    // NULL (success) from a refused write (failure).
    match GetLastError().0 {
        0 => Ok(()),
        code => Err(code),
    }
}

/// `OpenClipboard`, retried briefly on ERROR_ACCESS_DENIED.
///
/// The clipboard is a single global lock every app on the machine contends
/// for — clipboard managers, Electron apps and the shell all grab it for a
/// few milliseconds at a time, and the very repro run that found the bug
/// above ALSO hit 「access denied」 (0x80070005) on an unrelated open. One attempt
/// turns someone else's 5 ms into our failed delivery.
unsafe fn open_retrying(hwnd: HWND) -> Result<(), u32> {
    const ATTEMPTS: usize = 10;
    const GAP: Duration = Duration::from_millis(15);
    let mut last = 0u32;
    for attempt in 0..ATTEMPTS {
        match OpenClipboard(hwnd) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = e.code().0 as u32;
                // Only contention is worth waiting out; anything else is a
                // real refusal and retrying only delays the honest report.
                if last != HR_ACCESS_DENIED {
                    return Err(last);
                }
                if attempt + 1 < ATTEMPTS {
                    std::thread::sleep(GAP);
                }
            }
        }
    }
    Err(last)
}

/// HRESULT_FROM_WIN32(ERROR_ACCESS_DENIED) — what OpenClipboard returns
/// while another process holds the clipboard open.
const HR_ACCESS_DENIED: u32 = 0x8007_0005;

/// Name the SetClipboardData step by the format it was announcing — the
/// two GDI-handle formats behave differently from the byte formats, so
/// 「which format」 is the first thing the next reader needs to know.
fn set_step(format: u32) -> &'static str {
    match format {
        f if f == CF_DIB_U32 => "SetClipboardData(CF_DIB)",
        f if f == CF_BITMAP_U32 => "SetClipboardData(CF_BITMAP)",
        f if f == CF_UNICODETEXT_U32 => "SetClipboardData(CF_UNICODETEXT)",
        _ => "SetClipboardData(other)",
    }
}

#[cfg(test)]
#[path = "clipboard_owner_tests.rs"]
mod tests;
