// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (「打字路」, NR-396)
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §0 (what `injected` may claim)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// TYPED TEXT: at what speed, and did all of it arrive?
//
// Windows accepts any number of key events at once and says so; the program that gets them may
// lose some. Measured 2026-12-22 (Windows 11, new Notepad, another program kept the clipboard
// open): "Thanks, I'll call you after lunch." arrived as "Thanks, I'll F lunch.", and the
// phone was told `injected`.
//
// No pause cures that. Measured 2026-12-23 on a slow PC: Notepad needs about 130 ms for a letter
// and falls behind at 10 and at 50 ms alike, and a key it gets to late gets the letter of a LATER
// key: "Can we move the" came as "Can ttttttttthe". (Such a key carries no letter of its own; how
// Notepad comes to take the wrong one is not known.) So where the box can be read, the next letter
// is typed when the last one is SEEN in it ([`Follow`]), and what is in the box at the end decides
// what is said. Where it cannot be read, a text is typed only into the kinds of window that were
// measured to take one whole ([`Kind`]); into any other it is not typed at all (the same Notepad,
// asked before it answers, 2026-12-23: 0 of 20 whole, 20 times `injected`). A text is NEVER typed a
// second time: what is there may be half of it.
//
// Elsewhere nothing is typed (`text_dispatch.rs`; macOS answers `Unsupported`).
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::time::{Duration, Instant};

use crate::inject::boxes_seen;
use crate::inject::readback::FocusReading;
use crate::inject::sendinput::{InjectError, SendInputClient};
use crate::inject::text_route::{is_console_target, needs_ime_immune_path};

/// So many characters at once (UTF-16 units; a pair is never split), then so long nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pace {
    pub units: usize,
    pub pause: Duration,
}

impl Pace {
    /// A box of any program. Edge 2026-12-23: 20 of 20 texts whole, at once 19 of 20; in the new
    /// Notepad 10 and 50 ms were no better.
    pub const BOX: Pace = Pace { units: 1, pause: Duration::from_millis(2) };
    /// Everything at once: every text until 0.5.11, and still into a console, which reads its keys
    /// from a buffer of its own (Windows Terminal 2026-12-22: 40 of 40 texts whole).
    pub const AT_ONCE: Pace = Pace { units: usize::MAX, pause: Duration::ZERO };

    pub fn for_app(app_id: Option<&str>) -> Pace {
        if is_console_target(app_id) { Pace::AT_ONCE } else { Pace::BOX }
    }

    /// How long `text` takes on a slow PC. At once is at once.
    fn time_for(self, text: &str, waits_for_each: bool) -> Duration {
        if self.pause.is_zero() {
            return Duration::ZERO;
        }
        let pieces = u32::try_from(text.encode_utf16().count().div_ceil(self.units)).unwrap_or(u32::MAX);
        // 2026-12-23, a PC with two processors: a letter that is waited for came after 114 to
        // 373 ms in Notepad and 12 to 226 ms in Edge; with a pause alone 15 to 60 ms went by.
        let each = Duration::from_millis(if waits_for_each { 300 } else { 20 });
        (self.pause + each).saturating_mul(pieces)
    }

    /// `run` in the pieces it is typed in.
    pub(crate) fn pieces(self, run: &str) -> Vec<&str> {
        let (mut out, mut from, mut units) = (Vec::new(), 0, 0);
        for (at, c) in run.char_indices() {
            if units > 0 && units + c.len_utf16() > self.units {
                out.push(&run[from..at]);
                (from, units) = (at, 0);
            }
            units += c.len_utf16();
        }
        if units > 0 {
            out.push(&run[from..]);
        }
        out
    }
}

/// What is known of a window as to letters typed into it, when its box cannot be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    /// Reads its keys from a buffer of its own (Windows Terminal: 40 of 40 whole). Shows no box.
    Console,
    /// One that was measured to take letters whole (2026-12-23): Edge 20 of 20, and 10 of 10 that
    /// could not be read; Chrome 20 of 20, and 3 of 3 with 210 letters. A page can still show
    /// another computer (noVNC), so a text that was not seen is not called sent.
    Browser,
    /// It shows another computer. RustDesk 2026-12-23: two sentences came as ";ddddcdddddddd".
    Far,
    /// Not known: only what can be seen is typed.
    Other,
}

/// By the file name without `.exe`. Others built on Chromium were not measured, and in Cursor
/// letters were lost (2026-08-26, typed all at once then).
const BROWSERS: [&str; 2] = ["msedge", "chrome"];

/// Programs that show another computer, by the file name without `.exe`: `CLIPBOARD_MIRRORS` of
/// FlowMic Solo (`policy.rs`) and the ones it leaves out for a reason of its own. RustDesk was
/// measured, of the others none.
///
/// With them: does the program send what is copied here to the other computer as it is copied, so
/// that our key has to wait for it (`clipboard_far.rs`)? `Some(true)`: it is known to read the text
/// at once, and a text it has not read is not going over. `Some(false)`: that is not known.
/// `None`: it reads the text only when the other computer pastes, so nothing is to be waited for
/// (VirtualBox: the guest asks for the data; the rest is Windows' Remote Desktop).
const FAR_PROGRAMS: [(&str, Option<bool>); 13] = [
    ("rustdesk", Some(true)),
    // Reads in its answer to WM_DRAWCLIPBOARD (`ProcessLocalClipboardChange` in its source).
    ("tvnviewer", Some(true)),
    ("vncviewer", Some(false)),
    ("anydesk", Some(false)),
    ("teamviewer", Some(false)),
    ("parsecd", Some(false)),
    ("vmware", Some(false)),
    ("vmplayer", Some(false)),
    ("virtualboxvm", None),
    ("vmconnect", None),
    ("mstsc", None),
    ("msrdc", None),
    ("msrdcw", None),
];

/// `program`: with its path or without, with `.exe` or without.
fn far_program(program: &str) -> Option<&'static (&'static str, Option<bool>)> {
    let name = program.rsplit(['\\', '/']).next().unwrap_or(program).to_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    FAR_PROGRAMS.iter().find(|(n, _)| *n == name)
}

/// Is it a window of one of those, or a page or an app of Chrome's own that is one? By name;
/// Windows' own Remote Desktop is also known by a part of its window (`target_window.rs`).
pub(crate) fn shows_another_computer(program: Option<&str>, title: &str) -> bool {
    program.is_some_and(|p| far_program(p).is_some()) || title.contains("Chrome Remote Desktop")
}

/// See [`FAR_PROGRAMS`]. `None` also for a program that is not there.
pub(crate) fn sends_the_clipboard_over(program: &str) -> Option<bool> {
    far_program(program)?.1
}

/// The text was handed to a program that sends it on to another computer. What became of it over
/// there cannot be seen from here (NR-424: nothing, if that is a Mac, for our key is Ctrl+V).
pub(crate) fn goes_to_another_computer(program: &str, title: &str) -> bool {
    sends_the_clipboard_over(program).is_some() || title.contains("Chrome Remote Desktop")
}

impl Kind {
    /// `class`, `title`: of the window itself. `far`: a part of it is a Remote Desktop session.
    pub fn of(app_id: Option<&str>, class: &str, title: &str, far: bool) -> Kind {
        let is_one_of = |names: &[&str]| app_id.is_some_and(|a| names.iter().any(|n| n.eq_ignore_ascii_case(a)));
        if is_console_target(app_id) {
            Kind::Console
        } else if far || shows_another_computer(app_id, title) {
            Kind::Far
        } else if class.starts_with("Chrome_WidgetWin_") && is_one_of(&BROWSERS) {
            Kind::Browser
        } else {
            Kind::Other
        }
    }

    pub fn of_window(hwnd: u64, app_id: Option<&str>) -> Kind {
        #[cfg(target_os = "windows")]
        let (class, title, far) = crate::inject::target_window::known_by(hwnd);
        #[cfg(not(target_os = "windows"))]
        let (class, title, far) = { let _ = hwnd; (String::new(), String::new(), false) };
        Kind::of(app_id, &class, &title, far)
    }

    fn takes_it_unseen(self) -> bool {
        matches!(self, Kind::Console | Kind::Browser)
    }
}

/// How long the box is looked at after the last key.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Waits {
    /// A box that has changed and stays the same for so long shows all it is going to show.
    pub settled: Duration,
    /// A box that has not changed may belong to a program that is busy (`paste_rules::HOLD`).
    pub longest: Duration,
    pub between: Duration,
    /// The first letter is not seen for so long: this box does not show what is typed. And so
    /// long a box is asked for its first answer.
    pub first: Duration,
    /// Letters were seen, and the next one is not for so long: the program is stuck.
    pub next: Duration,
    /// Some boxes do not show a space at the end.
    pub space: Duration,
}

impl Default for Waits {
    fn default() -> Self {
        Self {
            settled: Duration::from_secs(1),
            longest: crate::inject::paste_rules::HOLD,
            between: Duration::from_millis(30),
            first: Duration::from_secs(1),
            next: Duration::from_secs(2),
            space: Duration::from_millis(1500),
        }
    }
}

/// What the box says after the last key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Arrived {
    /// All of it is there.
    Whole,
    /// The box has changed, and our text is not in it as we typed it.
    Different,
    /// The box is as it was before the first key.
    Nothing,
    /// No box that can be read, or one that has kept silent about a text before.
    CannotTell,
}

/// What editors do to a text by themselves, and what no key gets lost by: hard spaces, line ends
/// of their own, spaces at the beginning of a line, round quotes, a capital at the beginning of a
/// sentence.
fn same_letters(s: &str) -> String {
    let s = s
        .replace("\r\n", "\n")
        .replace(['\r', '\u{2028}', '\u{2029}'], "\n")
        .replace('\u{a0}', " ")
        .replace(['\u{2018}', '\u{2019}'], "'")
        .replace(['\u{201c}', '\u{201d}'], "\"")
        .to_lowercase();
    let mut lines = s.split('\n');
    let first = lines.next().unwrap_or_default().to_string();
    lines.fold(first, |all, l| all + "\n" + l.trim_start())
}

/// ... and without spaces at the end of a line, and without empty lines.
fn plain(s: &str) -> String {
    same_letters(s).split('\n').map(str::trim_end).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

/// Holds the next letter back until the last one is in the box.
struct Follow<'a> {
    before: &'a FocusReading,
    kind: Kind,
    waits: Waits,
    until: Instant,
    /// What the box held when a letter of ours was last seen in it.
    seen: Option<String>,
    /// Does it show a space, or a line end, that nothing follows? `None` = not known yet.
    shows_spaces: Option<bool>,
    /// It does not show what is typed: from here on there is only the pause.
    given_up: bool,
}

impl<'a> Follow<'a> {
    fn new(before: &'a FocusReading, kind: Kind, waits: Waits, until: Instant) -> Self {
        Self { before, kind, waits, until, seen: None, shows_spaces: None, given_up: false }
    }

    fn came(&mut self, so_far: &str, read: &mut dyn FnMut() -> Option<FocusReading>) -> Result<(), InjectError> {
        let began = Instant::now();
        let space = so_far.ends_with(char::is_whitespace);
        if self.given_up || (space && self.shows_spaces == Some(false)) {
            return in_time(self.until);
        }
        let (typed, was) = (same_letters(so_far), same_letters(&self.before.value));
        let all_but_the_last = so_far.char_indices().next_back().map(|(at, _)| same_letters(&so_far[..at])).unwrap_or_default();
        loop {
            let now = read().filter(|n| n.element == self.before.element).map(|n| same_letters(&n.value));
            let one_more = |t: &str| !t.is_empty() && now.as_ref().is_some_and(|n| n.matches(t).count() > was.matches(t).count());
            // A space that was not waited for any longer has come after all: it does show them.
            if all_but_the_last.ends_with(char::is_whitespace) && one_more(&all_but_the_last) {
                self.shows_spaces = Some(true);
            }
            if one_more(&typed) {
                self.seen = now;
                if space {
                    self.shows_spaces = Some(true);
                }
                return Ok(());
            }
            let waited = began.elapsed();
            if space && self.shows_spaces.is_none() && waited >= self.waits.space {
                self.shows_spaces = Some(false);
                return Ok(());
            }
            // It came, and as something else: an editor that corrects words. Every further letter
            // would be waited for in vain; the end decides.
            if waited >= self.waits.space && self.seen.is_some() && now.is_some() && now != self.seen && !one_more(&all_but_the_last) {
                self.given_up = true;
                return Ok(());
            }
            let why = if Instant::now() >= self.until {
                "no time is left, the program takes its keys too slowly"
            } else if self.seen.is_some() && waited >= self.waits.next {
                "the last letter does not come"
            } else if self.seen.is_none() && waited >= self.waits.first && boxes_seen::shows_our_texts(self.before) {
                "the first letter does not come"
            } else if self.seen.is_none() && waited >= self.waits.first && self.kind.takes_it_unseen() {
                self.given_up = true;
                return Ok(());
            } else if self.seen.is_none() && waited >= self.waits.longest {
                // Not asked again: the next text is not even begun.
                boxes_seen::missed(self.before);
                "the box does not show what is typed"
            } else {
                std::thread::sleep(Duration::from_millis(5));
                continue;
            };
            return Err(InjectError::Native(why.into()));
        }
    }
}

/// The phone does not wait for ever: what is not typed by then is not typed.
fn in_time(until: Instant) -> Result<(), InjectError> {
    if Instant::now() < until { Ok(()) } else { Err(InjectError::Native("no time is left".into())) }
}

/// `None` = these are not two readings of the same box.
fn compare(before: &FocusReading, now: &FocusReading, text: &str) -> Option<Arrived> {
    if before.element.is_empty() || before.element != now.element {
        return None;
    }
    let (was, is, text) = (plain(&before.value), plain(&now.value), plain(text));
    // One copy more than before, wherever the caret was.
    Some(if !text.is_empty() && is.matches(&text).count() > was.matches(&text).count() {
        Arrived::Whole
    } else if was == is {
        Arrived::Nothing
    } else {
        Arrived::Different
    })
}

fn look(
    before: Option<&FocusReading>,
    text: &str,
    read: &mut dyn FnMut() -> Option<FocusReading>,
    waits: Waits,
    until: Instant,
) -> Arrived {
    let Some(before) = before.filter(|b| !boxes_seen::is_silent(b)) else { return Arrived::CannotTell };
    let (began, mut since, mut last) = (Instant::now(), Instant::now(), String::new());
    let mut said = Arrived::CannotTell;
    loop {
        if let Some(now) = read() {
            match compare(before, &now, text) {
                Some(Arrived::Whole) => {
                    boxes_seen::shown(before);
                    return Arrived::Whole;
                }
                Some(a) => {
                    if now.value != last || said != a {
                        (since, last) = (Instant::now(), now.value);
                    }
                    said = a;
                }
                // Another box has the focus: what was seen of ours last is all there is.
                None => {}
            }
        }
        let over = began.elapsed() >= waits.longest || Instant::now() >= until;
        // Nothing yet: waited for. Nothing that can be read: not for long.
        if over || (said != Arrived::Nothing && since.elapsed() >= waits.settled) {
            if said == Arrived::Nothing {
                boxes_seen::missed(before);
            }
            return said;
        }
        std::thread::sleep(waits.between);
    }
}

/// Type `text` once, and say `Ok` only if nothing speaks against it.
///
/// `target`, `kind` = the window the text is meant for (0 = whatever is in front), and what it is.
///
/// `Err(TargetChanged)` = another window is in front, and nothing was typed.
/// `Err(SubmissionUncertain)` = keys went out, and part of the text may be missing. Every other
/// `Err` = nothing was typed, and what is said then is why the paste before it failed.
pub(crate) fn type_and_look(
    client: &SendInputClient,
    text: &str,
    app_id: Option<&str>,
    (target, kind): (u64, Kind),
    read: &mut dyn FnMut() -> Option<FocusReading>,
    waits: Waits,
    until: Instant,
) -> Result<usize, InjectError> {
    if kind == Kind::Far {
        return Err(InjectError::Native("typed letters do not reach another computer whole; nothing was typed".into()));
    }
    // A console shows no box: what it answers is a screen, or nothing. Another program gets some
    // time for its first answer.
    let asked = Instant::now();
    let mut before = if kind == Kind::Console { None } else { read().or_else(&mut *read) };
    while before.is_none() && !kind.takes_it_unseen() && asked.elapsed() < waits.first {
        std::thread::sleep(waits.between);
        before = read();
    }
    let mut follow = before
        .as_ref()
        .filter(|b| !b.element.is_empty() && !boxes_seen::is_silent(b))
        .map(|b| Follow::new(b, kind, waits, until));
    if follow.is_none() && !kind.takes_it_unseen() {
        return Err(InjectError::Native("the box cannot be read, and letters get lost unseen; nothing was typed".into()));
    }
    // Half a text is worse than none: not begun if there is no time to finish it.
    let takes = client.pace_for(app_id).time_for(text, follow.is_some());
    if Instant::now() + takes > until {
        return Err(InjectError::Native(format!("typing this text would take {} ms, and there is no time for it", takes.as_millis())));
    }
    let began = Instant::now();
    let typed = client.type_following(text, app_id, target, &mut |so_far| match &mut follow {
        Some(f) => f.came(so_far, read),
        None => in_time(until),
    })?;
    let took = began.elapsed().as_millis();
    let arrived = look(before.as_ref(), text, read, waits, until);
    crate::forensic::record("inject", &format!("typed {typed} unit(s) in {took}ms; in the box: {arrived:?}"));
    let why = match arrived {
        Arrived::Different => "the box shows something else than what was typed",
        Arrived::Nothing => "the box shows nothing of it",
        Arrived::CannotTell if kind != Kind::Console => "the box does not answer",
        // Chinese, Japanese and Korean text goes through the input method when it is typed, which
        // changes it (`text_route::needs_ime_immune_path`, measured 2026-08-21).
        Arrived::CannotTell if needs_ime_immune_path(text) => "an input method may have changed it, and a console is not read",
        Arrived::Whole | Arrived::CannotTell => return Ok(typed),
    };
    Err(InjectError::SubmissionUncertain(format!("typed, and {why}; not typed again")))
}

#[cfg(test)]
#[path = "typed_text_tests.rs"]
mod tests;
