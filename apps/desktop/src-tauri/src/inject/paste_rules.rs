// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §0 (what `injected` claims
//     for a paste on Windows, and how long the text stays on the clipboard)
//   docs/strategy/2026-12-23-desktop-paste-hold-design.md §2 (the table these rules are)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// TWO QUESTIONS ABOUT A PASTE THAT IS UNDER WAY, AND THEY HAVE TWO ANSWERS
//   · [`answer`]: what may the phone be told, and when;
//   · [`give_back`]: when may the user's own clipboard go back.
//
// Until 0.5.11 one clock of 1.5 s answered both. A target that got to our Ctrl+V later
// than that pasted the user's OLD clipboard, or nothing (Chromium drops a paste whose
// clipboard changed under it), and the phone had been told `injected`: measured on
// FlowMic 2026-12-22, Edge busy for 2 and 4 s, 10 of 10 texts lost
// (`examples/slow_paste_probe.rs`).
//
// Pure, with every reading handed in, so that both can be tested with a made-up clock
// on every platform. Only the Windows paste (`clipboard_deliver.rs`) uses them.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::time::{Duration, Instant};

use crate::inject::sendinput::InjectError;

/// Nothing is said before this, unless the text was seen in the box: the time `injected`
/// has meant since 2026-07-30.
pub(crate) const SOON: Duration = Duration::from_millis(1500);
/// A Chromium window whose program has not read the text by now is not going to: Edge read it 30
/// to 765 ms after the key, its page busy or not, the processor busy or not (2026-12-22). Not
/// measured: Firefox, Java, Store apps. They get [`HOLD`].
pub(crate) const UNREAD_BY_CHROMIUM: Duration = Duration::from_secs(3);
/// How long a text is offered at most to a target that has not been seen to take it. The
/// phone waits 20 s for the answer, the relay 15 s for a picture's.
pub(crate) const HOLD: Duration = Duration::from_secs(8);
/// ... and to a window that shows ANOTHER computer: that one fetches the text when its own
/// program gets to the paste, and nobody here sees when that is.
pub(crate) const FAR_HOLD: Duration = Duration::from_secs(20);
/// A window that was stuck gets this long, after it answers again, to get to our Ctrl+V.
pub(crate) const AWAKE_FOR: Duration = Duration::from_secs(1);
/// ... and the text waits at most this long for it to wake up.
pub(crate) const STUCK_HOLD: Duration = Duration::from_secs(60);

/// A page that was stuck this long may have dropped our Ctrl+V: Edge gives a paste up after some
/// 5 s (busy for 4 s: 20 of 20 texts came, for 6 s: 0 of 10, 2026-12-22).
pub(crate) const PAGE_GAVE_UP: Duration = Duration::from_millis(4500);

/// Another program has the clipboard open: our text waits this long for it to be free. Until
/// 0.5.11 it was about 0.4 s, and then the text was typed, which some programs lose half of
/// (`typed_text.rs`). Any paste is quicker than that, so it is waited for as long as the answer
/// allows: 15 s less 5 leaves 10 s for the text that has to be typed after all, some 450 letters.
pub(crate) const CLIPBOARD_FREE_WITHIN: Duration = Duration::from_secs(5);

/// Again and again until `until`, as long as it fails for the clipboard being open elsewhere.
pub(crate) fn once_it_is_free<T>(until: Instant, mut take: impl FnMut() -> Result<T, InjectError>) -> Result<T, InjectError> {
    loop {
        match take() {
            Err(e) if open_elsewhere(&e) && Instant::now() < until => std::thread::sleep(Duration::from_millis(15)),
            r => return r,
        }
    }
}

/// ERROR_ACCESS_DENIED from `OpenClipboard`, as `clipboard_snapshot.rs` and `clipboard_owner.rs`
/// report it.
fn open_elsewhere(e: &InjectError) -> bool {
    matches!(e, InjectError::Win32(5) | InjectError::Win32Step("OpenClipboard", 0x8007_0005))
}

/// Who has read the text off the clipboard.
///
/// 🔴 A READER IS NOT AN ARRIVAL (2026-08-22, and again 2026-12-22): clipboard programs read
/// every change, and Windows tells us about the FIRST reader only. So `Somebody` hides a
/// target that has read it since, and only `Nobody` proves anything: the text cannot be
/// anywhere.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fetched {
    Nobody,
    /// Another program, or one Windows does not name.
    Somebody,
    /// The program the Ctrl+V went to, and after it: one that reads every change of the clipboard
    /// by itself says nothing about the paste (`clipboard_owner.rs`, `serve`).
    Target,
}

/// Who has read the text before our key went out, and how long ago.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Before {
    Nobody,
    /// Somebody does so at this moment, and who it is is being found out.
    Reading,
    /// The program the key is for (`clipboard_far.rs`, `the_target_waits_for_us`).
    TheTarget(Duration),
    /// Another one, or one that is not known. It hides the target, see [`Fetched`].
    Another(Duration),
}

/// For a program that sends the clipboard to another computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Key {
    NotYet,
    /// `sure`: nothing speaks against the text being there before the key.
    Now { sure: bool },
    /// Over there it would paste something else.
    Never,
}

/// A program that sends the clipboard over reads the text within this: RustDesk 0.01 to 0.47 s
/// after the change (some 100 texts, FlowMic Solo and FlowMic, 2026-12-22 and 23).
const READ_WITHIN: Duration = Duration::from_millis(1500);
/// ... and one of which it is not known that it does is waited for this long.
const READ_WITHIN_IF_EVER: Duration = Duration::from_millis(500);
/// From there to the other computer's clipboard: RustDesk 0.66 s at most (94 texts, some on a line
/// of 300 ms there and back). On a computer without a free processor no time is enough, see
/// [`nobody_free`].
const WAY_OVER: Duration = Duration::from_millis(800);

/// May our Ctrl+V go out, `offered` after the text was put on the clipboard? `at_once`: the program
/// is known to read it at once (`typed_text.rs`, `FAR_PROGRAMS`).
pub(crate) fn goes_over(at_once: bool, offered: Duration, before: Before) -> Key {
    match before {
        Before::TheTarget(ago) if ago >= WAY_OVER => Key::Now { sure: true },
        // As long as it could have taken the target, and then it is not known. It may have been the
        // target after all, not known in time: it has its way over from when it got the text.
        Before::Another(ago) if ago >= WAY_OVER && offered >= READ_WITHIN + WAY_OVER => Key::Now { sure: !at_once },
        Before::Nobody if at_once && offered >= READ_WITHIN => Key::Never,
        Before::Nobody if !at_once && offered >= READ_WITHIN_IF_EVER => Key::Now { sure: true },
        _ => Key::NotYet,
    }
}

/// No processor was free meanwhile (at most 0.5 % of their time). The text then needs up to 11 s to
/// the other computer, however long the key waits (FlowMic Solo 2026-12-23: 13 of 40 texts over
/// 0.9 s; with 61 to 95 % of the time taken none of 20 over 0.44 s). `since`, `now`: (time free, all
/// their time); without figures there was one free.
pub(crate) fn nobody_free(since: (u64, u64), now: (u64, u64)) -> bool {
    let (free, all) = (now.0.saturating_sub(since.0), now.1.saturating_sub(since.1));
    all > 0 && free * 200 <= all
}

/// What reading the box said (`readback.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InBox {
    Seen,
    /// The box reads as it did before the key, and it is one in which a text of ours was
    /// seen before: here, and only here, 「not seen」 is worth something.
    NotThere,
    /// It has not answered since the key, or did not for [`PAGE_GAVE_UP`] and does not show the
    /// text now.
    Late,
    CannotTell,
}

/// Everything the rules look at.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Look {
    /// Since our Ctrl+V.
    pub past: Duration,
    pub fetched: Fetched,
    /// When the target's own program read it, from the same moment.
    pub target_read: Option<Duration>,
    pub in_box: InBox,
    /// Since when the target's window has answered without a break; `None` = it does not.
    pub answering_for: Option<Duration>,
    /// Our text is still what the clipboard holds.
    pub ours: bool,
    /// The window shows another computer (`typed_text.rs`, `shows_another_computer`).
    pub far: bool,
    /// ... and it is not known whether the text was there before our key ([`Key::Now`]).
    pub unsure: bool,
    /// The window can answer while the page or program behind it is stuck and our key waits
    /// there: browsers, Electron, Java (`target_window.rs`).
    pub behind: bool,
    /// ... and it is one of Chromium's, whose program reads the clipboard at once all the same.
    pub chromium: bool,
    /// The phone cannot wait any longer.
    pub out_of_time: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Answer {
    /// The paste was performed; not more than that (2026-07-30).
    Injected,
    /// Nobody read the text: it is nowhere.
    NotTaken,
    /// Read, and not in a box that would show it; or the target is stuck with our key in it.
    Uncertain,
}

/// `None` = nothing can be said yet.
pub(crate) fn answer(l: &Look) -> Option<Answer> {
    match said(l) {
        // The other computer may have pasted what it had before.
        Some(Answer::Injected) if l.unsure && l.in_box != InBox::Seen => Some(Answer::Uncertain),
        a => a,
    }
}

fn said(l: &Look) -> Option<Answer> {
    if l.in_box == InBox::Seen {
        return Some(Answer::Injected);
    }
    let last_call = l.past >= HOLD || l.out_of_time;
    let page_is_silent = l.in_box == InBox::Late && l.behind && !l.far;
    if l.past < SOON && !last_call {
        return None;
    }
    if !l.ours {
        // Something else was copied: nobody can get our text any more, so no waiting.
        return Some(match (l.fetched, l.in_box) {
            (Fetched::Nobody, _) => Answer::NotTaken,
            (_, InBox::NotThere) => Answer::Uncertain,
            _ if page_is_silent => Answer::Uncertain,
            _ => Answer::Injected,
        });
    }
    let at_the_end = |a| last_call.then_some(a);
    match l.answering_for {
        // Stuck with our key in it, unless it was the target itself that read the text.
        // The program of a browser is not its page.
        None if l.fetched == Fetched::Target && l.in_box != InBox::NotThere && !page_is_silent => Some(Answer::Injected),
        None => at_the_end(Answer::Uncertain),
        Some(awake) => match (l.fetched, l.in_box) {
            // Awake for a while: a window that was stuck answers us before it gets to the keys that
            // wait in it, and given back too early it would paste the user's OLD content.
            (Fetched::Nobody, _) if l.chromium && !l.far && l.past >= UNREAD_BY_CHROMIUM && awake >= AWAKE_FOR => {
                Some(Answer::NotTaken)
            }
            // It may still be waiting behind the window, or on the other computer. Called off
            // before its time, that is not known.
            (Fetched::Nobody, _) if l.behind || l.far => {
                at_the_end(if l.past >= HOLD { Answer::NotTaken } else { Answer::Uncertain })
            }
            (Fetched::Nobody, _) if awake >= AWAKE_FOR => Some(Answer::NotTaken),
            (Fetched::Nobody, _) => at_the_end(Answer::Uncertain),
            (_, InBox::NotThere) => at_the_end(Answer::Uncertain),
            // The program has read the text, and its page has not got to it: until 0.5.11 that was
            // `injected` after 1.5 s, also for the texts Edge dropped (NR-403).
            _ if page_is_silent => at_the_end(Answer::Uncertain),
            _ => Some(Answer::Injected),
        },
    }
}

/// When the user's own clipboard goes back, once the answer is given.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GiveBack {
    Now,
    /// So long after our Ctrl+V, or as soon as the text is seen in the box.
    After(Duration),
    /// When the window has answered again for [`AWAKE_FOR`], another one is in front, or
    /// [`STUCK_HOLD`] is over. Until then the stuck target would paste the OLD content.
    WhenAwake,
}

pub(crate) fn give_back(a: Answer, l: &Look) -> GiveBack {
    match a {
        _ if l.in_box == InBox::Seen || !l.ours => GiveBack::Now,
        Answer::Uncertain if l.answering_for.is_none() => GiveBack::WhenAwake,
        Answer::Injected if l.far => GiveBack::After(FAR_HOLD),
        Answer::Uncertain if l.unsure => GiveBack::After(FAR_HOLD),
        // An ordinary window reads the text in the moment it pastes it, so the user's own can be
        // back as soon as it was before 0.5.11, but not in the very moment of a late reading: it
        // may ask for another format. Not a browser: Edge reads it while its page is still busy,
        // and drops the paste when the clipboard changes before the page gets to it (NR-388: 0 of
        // 10 with 1.5 s, 20 of 20 with 8 s).
        Answer::Injected if !l.behind && l.answering_for.is_some() && l.target_read.is_some() => {
            GiveBack::After(SOON.max(l.target_read.unwrap_or_default() + READ_TO_THE_END))
        }
        Answer::Injected => GiveBack::After(HOLD),
        Answer::Uncertain if l.past < HOLD => GiveBack::After(HOLD),
        Answer::NotTaken | Answer::Uncertain => GiveBack::Now,
    }
}

/// So long after a program has begun to read, it has read what it wants.
const READ_TO_THE_END: Duration = Duration::from_secs(1);

/// Is a [`GiveBack::After`] over? `seen` = the text is in its box. `asked` = the person presses
/// Ctrl or the right mouse button (`person_keys.rs`): most likely they are about to paste
/// something of their own. Not before the time at which it was back until 0.5.11.
pub(crate) fn is_over(after: Duration, held: Duration, seen: bool, asked: bool) -> bool {
    seen || held >= after || (asked && held >= SOON)
}

/// How long after its arrival a text is answered at the latest: the phone waits 20 s
/// (`compose_gate.dart` `kInjectResultTimeout`), and a picture's answer goes through the relay's 15 s.
pub(crate) const TEXT_ANSWERED_WITHIN: Duration = Duration::from_secs(15);
pub(crate) const IMAGE_ANSWERED_WITHIN: Duration = Duration::from_secs(13);

thread_local! {
    static ANSWER_BY: std::cell::Cell<Option<Instant>> = const { std::cell::Cell::new(None) };
}

/// Runs `f`, whose pastes are answered by `by`. A frame may have waited in the queue before it
/// is its turn, and the phone has counted from the start.
pub(crate) fn with_answer_by<R>(by: Instant, f: impl FnOnce() -> R) -> R {
    struct Back(Option<Instant>);
    impl Drop for Back {
        fn drop(&mut self) {
            ANSWER_BY.set(self.0);
        }
    }
    let _back = Back(ANSWER_BY.replace(Some(by)));
    f()
}

pub(crate) fn answer_by() -> Instant {
    ANSWER_BY.get().unwrap_or_else(|| Instant::now() + TEXT_ANSWERED_WITHIN)
}

#[cfg(test)]
#[path = "paste_rules_tests.rs"]
mod tests;
