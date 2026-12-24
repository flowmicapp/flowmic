// SPEC-REF:
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §0 (what a paste may claim)
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (Stage 3 clipboard paste, Windows)
//   docs/strategy/2026-12-23-desktop-paste-hold-design.md
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// ONE PASTE ON WINDOWS: wait for the one before, save what the user has, offer ours, send
// Ctrl+V once, and wait until something can be said about it. The answer comes from here; the
// user's own clipboard goes back later, from the thread that owns it (`clipboard_owner.rs`).
// What is said and when is decided in `paste_rules.rs`, nowhere in here.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::forensic;
use crate::inject::clipboard_far::wait_for_the_program;
use crate::inject::clipboard_confirm::{ConfirmOutcome, CLIPBOARD_SETTLE};
use crate::inject::clipboard_outcome::target_not_ready;
use crate::inject::clipboard_owner::{Formats, Hold, NoStart};
use crate::inject::clipboard_snapshot::person::{read_person, READ_FOR};
use crate::inject::paste_rules::{self, answer, give_back, once_it_is_free, Answer, Fetched, GiveBack, Look, CLIPBOARD_FREE_WITHIN, SOON};
use crate::inject::pipeline::InjectOutcome;
use crate::inject::readback;
use crate::inject::sendinput::InjectError;
use crate::inject::target_window::{Pulse, TargetWindow};

/// The hold there is now, or the last one.
static NOW: Mutex<Option<Hold>> = Mutex::new(None);

fn now() -> Option<Hold> {
    NOW.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

pub(super) fn text_formats(text: &str) -> Formats {
    vec![(13, text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect())]
}

/// Paste `formats` into the window `target` (the one in front, where the caller has none).
/// `text` = what a text paste is expected to leave in the box.
///
/// `Ok` = the paste was performed, with what was seen of it. `Err` = nothing was sent, or
/// `SubmissionUncertain`.
pub(super) fn deliver(formats: Formats, text: Option<&str>, target: Option<u64>) -> Result<ConfirmOutcome, InjectError> {
    if formats.is_empty() {
        return Ok(ConfirmOutcome::default());
    }
    let last_call = paste_rules::answer_by();
    let hwnd = target.filter(|h| *h != 0).unwrap_or_else(crate::focus::current_foreground_hwnd);
    // The pipeline has waited already, before it looked at the window; this is for a caller
    // without the pipeline.
    after_the_one_before(hwnd, last_call)?;
    // The keys go to whatever is in front. While we wait for the clipboard the person can change
    // windows, and then neither a paste nor typed text belongs there.
    let front = crate::focus::current_foreground_hwnd();
    let moved = || match crate::focus::current_foreground_hwnd() {
        now if now == front || now == 0 || front == 0 => None,
        now => Some(InjectError::TargetChanged(format!("window {front} was in front, now {now} is; no key was sent"))),
    };
    let target = TargetWindow::look_at(hwnd);
    let (far, behind, chromium) = (target.far, target.behind, target.chromium);
    let mut tries = 0;
    let (hold, sure) = loop {
        let hold = offer(formats.clone(), target.clone(), last_call).map_err(|e| moved().unwrap_or(e))?;

        // The box is read BEFORE the key (readback.rs, 「why a baseline」).
        let settle_from = Instant::now();
        hold.watch_with(text.map_or_else(readback::LandingWatch::inert, readback::watch));
        // Windows apps need a moment between the change of the clipboard and the key; the number
        // comes from the legacy line (`CLIPBOARD_SETTLE`).
        std::thread::sleep(CLIPBOARD_SETTLE.saturating_sub(settle_from.elapsed()));
        let sure = match target.sends_over {
            Some(at_once) => wait_for_the_program(&hold, &formats, at_once, last_call, moved)?,
            None => Some(true),
        };
        if let Some(sure) = sure.filter(|_| ours_would_be_pasted(&hold, &formats)) {
            break (hold, sure);
        }
        tries += 1;
        if tries == 3 {
            return Err(InjectError::Native("something else was copied each time, just before the key; no key was sent".into()));
        }
    };

    hold.key_goes_out();
    let key = Instant::now();
    if let Err(e) = moved().map_or_else(send_ctrl_v, Err) {
        hold.leave(GiveBack::Now);
        return Err(e);
    }
    let mut pulse = Pulse::of(hwnd);
    let (said, look) = loop {
        let answering_for = pulse.answering_for();
        let h = hold.held();
        let look = Look {
            past: key.elapsed(),
            fetched: h.fetched,
            target_read: h.target_read,
            in_box: h.in_box,
            answering_for,
            ours: h.ours,
            far,
            unsure: !sure,
            behind,
            chromium,
            out_of_time: Instant::now() >= last_call,
        };
        if let Some(a) = answer(&look) {
            break (a, look);
        }
        std::thread::sleep(Duration::from_millis(4));
    };
    let plan = give_back(said, &look);
    hold.leave(plan);
    let held_ms = look.past.as_millis() as u32;
    let landing = hold.landing();
    forensic::record("inject", &format!("clipboard paste answered after {held_ms}ms: {said:?}, clipboard back {plan:?}, may still show it: {}; {look:?}", hold.held().awaited));
    match said {
        Answer::Uncertain => Err(InjectError::SubmissionUncertain(format!(
            "Ctrl+V was sent, and after {held_ms}ms it is not known whether the text came: read by {:?}, box {:?}, \
             window {}; the user's own clipboard goes back {plan:?}",
            look.fetched,
            look.in_box,
            if look.answering_for.is_some() { "answers" } else { "does not answer" },
        ))),
        _ => Ok(ConfirmOutcome {
            confirmed: look.fetched != Fetched::Nobody,
            landing,
            held_ms,
            requested_format: hold.held().asked_for,
            // The offer is taken back before its window goes (RV-39), always.
            dropped_unrendered: false,
        }),
    }
}

/// Just before the key: something copied since would be pasted instead. Some clipboard programs
/// put the same text there anew, and then it is ours all the same.
pub(super) fn ours_would_be_pasted(hold: &Hold, formats: &Formats) -> bool {
    hold.held().ours || read_person().is_ok_and(|p| p.formats.iter().any(|f| formats.contains(f)))
}

/// The text before may still be on its way: its key waits in the target, and with the clipboard
/// changed under it the target would paste this text twice and that one never. Waiting comes
/// before Stage 1: the person may change windows meanwhile.
fn after_the_one_before(hwnd: u64, last_call: Instant) -> Result<(), InjectError> {
    let began = Instant::now();
    if began >= last_call {
        return Err(InjectError::TargetNotReady("the time to answer it was over before its turn came; no key was sent".into()));
    }
    while let Some(h) = now() {
        let held = h.held();
        if may_follow(held.over, held.plan, held.awaited && h.target_hwnd() == hwnd, held.fetched, held.since_key, held.key_sent) {
            break;
        }
        // Not without the time to be answered itself.
        let stuck = held.plan == Some(GiveBack::WhenAwake) && h.target_hwnd() == hwnd;
        if stuck || Instant::now() + SOON * 2 > last_call {
            return Err(InjectError::TargetNotReady(format!(
                "the text before has not come through in this window ({}, waited {}ms); no key was sent for this one",
                if stuck { "it does not answer" } else { "no time left" },
                began.elapsed().as_millis()
            )));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if began.elapsed() > Duration::from_millis(200) {
        forensic::record("inject", &format!("clipboard paste waited {}ms for the text before it", began.elapsed().as_millis()));
    }
    Ok(())
}

/// The pipeline's first question. `Some` = this one cannot be sent now, and nothing was done.
pub(crate) fn not_yet(target: Option<u64>) -> Option<InjectOutcome> {
    let hwnd = target.filter(|h| *h != 0).unwrap_or_else(crate::focus::current_foreground_hwnd);
    match after_the_one_before(hwnd, paste_rules::answer_by()) {
        Err(InjectError::TargetNotReady(detail)) => Some(target_not_ready(detail)),
        _ => None,
    }
}

/// Is the text before out of the way of the next one? `awaited`: its box may still show it, and it
/// is in the window this one goes to as well. A text for another window does not wait for that.
fn may_follow(over: bool, plan: Option<GiveBack>, awaited: bool, fetched: Fetched, since_key: Duration, key_sent: bool) -> bool {
    over || match plan {
        // `Now` is a matter of milliseconds, and the user's content has to be back before it is
        // saved again.
        None | Some(GiveBack::Now) | Some(GiveBack::WhenAwake) => false,
        // No key of ours is on its way: nothing can be pasted twice.
        Some(GiveBack::After(_)) if !key_sent => true,
        Some(GiveBack::After(_)) => since_key >= paste_rules::HOLD || (fetched != Fetched::Nobody && !awaited),
    }
}

/// Ours takes the place of what is on the clipboard: of the text before, or of the user's own.
fn offer(formats: Formats, target: TargetWindow, last_call: Instant) -> Result<Hold, InjectError> {
    let since = Instant::now();
    let until = (since + CLIPBOARD_FREE_WITHIN).min(last_call.checked_sub(SOON * 2).unwrap_or(last_call));
    if let Some(h) = now() {
        if h.replace(formats.clone(), target.clone(), until.saturating_duration_since(Instant::now())) {
            return Ok(h);
        }
        // It is being given back, or something else was copied.
        if !h.is_over_within(until.saturating_duration_since(Instant::now()).max(Duration::from_millis(100))) {
            return Err(InjectError::Native("another program keeps the clipboard open".into()));
        }
    }
    let hold = once_it_is_free(until, || start(&formats, &target));
    if since.elapsed() > Duration::from_millis(400) {
        forensic::record("inject", &format!("clipboard paste waited {}ms for the clipboard, which another program kept open", since.elapsed().as_millis()));
    }
    hold
}

fn start(formats: &Formats, target: &TargetWindow) -> Result<Hold, InjectError> {
    let began = Instant::now();
    loop {
        let mut person = read_person()?;
        if began.elapsed() > READ_FOR {
            // Something changes it all the time. Taken as it is.
            person.as_of = 0;
        }
        match Hold::start(formats.clone(), person, target.clone()) {
            Ok(h) => {
                *NOW.lock().unwrap_or_else(|p| p.into_inner()) = Some(h.clone());
                return Ok(h);
            }
            Err(NoStart::Changed) => continue,
            Err(NoStart::Failed(step, code)) => {
                forensic::record("inject", &format!("clipboard paste: {step} failed hr=0x{code:08X}"));
                return Err(InjectError::Win32Step(step, code));
            }
        }
    }
}

/// The user gets their own clipboard back now: the program ends. `false` = not in time.
#[cfg(feature = "app")]
pub(crate) fn give_back_now(within: Duration) -> bool {
    now().is_none_or(|h| {
        h.leave(GiveBack::Now);
        h.is_over_within(within)
    })
}

fn send_ctrl_v() -> Result<(), InjectError> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, INPUT, VK_CONTROL, VK_V};
    let (ctrl, v) = (VK_CONTROL.0, VK_V.0);
    let plan = [(ctrl, false), (v, false), (v, true), (ctrl, true)];
    let inputs = crate::inject::key_input::key_inputs(&plan);
    let sent = unsafe { SendInput(&inputs, std::mem::size_of::<INPUT>() as i32) };
    // D3 (2026-09-02 audit §3-D): a partial Ctrl+V (e.g. Ctrl went down but
    // V never did) is a failure, not a success — same rule as
    // `sendinput.rs`'s wrappers and `flow_key.rs`'s chord sender. Three
    // SendInput call sites answering three different questions about what
    // "sent" means is exactly the shape this repo's #1 bug class takes.
    if !crate::inject::sendinput::sendinput_fully_sent(sent, inputs.len()) {
        let err = unsafe { windows::Win32::Foundation::GetLastError() };
        // NR-253 review: a cut batch can leave Ctrl held (or Ctrl+V down).
        crate::inject::sendinput::release_keys_left_down("Ctrl+V", &plan, sent);
        return Err(if err.0 == 0 {
            InjectError::AppRejected
        } else {
            InjectError::Win32(err.0)
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// It waited in the queue behind others until its time was over.
    #[test]
    fn a_text_whose_time_is_over_is_not_begun() {
        let r = after_the_one_before(0, Instant::now());
        assert!(matches!(r, Err(InjectError::TargetNotReady(_))), "{r:?}");
    }

    /// Three texts in a row into a page that is busy for 2 s each (Edge 2026-12-22): the second
    /// one put on the clipboard before the first was in meant the first was never seen again.
    #[test]
    fn the_next_text_waits_for_one_that_may_still_come() {
        const AFTER: Option<GiveBack> = Some(GiveBack::After(paste_rules::HOLD));
        let at = Duration::from_millis;
        assert!(!may_follow(false, AFTER, true, Fetched::Target, at(1_600), true), "the box may still show it");
        assert!(may_follow(false, AFTER, true, Fetched::Target, at(8_000), true), "but not for ever");
        assert!(may_follow(false, AFTER, false, Fetched::Target, at(1_600), true), "a box that shows nothing: as before 0.5.11");
        assert!(!may_follow(false, AFTER, false, Fetched::Nobody, at(1_600), true));
        assert!(!may_follow(false, None, false, Fetched::Target, at(20_000), true));
        assert!(!may_follow(false, Some(GiveBack::WhenAwake), false, Fetched::Somebody, at(20_000), true));
        assert!(!may_follow(false, Some(GiveBack::Now), false, Fetched::Target, at(20_000), true));
        assert!(may_follow(true, None, false, Fetched::Nobody, at(0), true));
        assert!(may_follow(false, AFTER, true, Fetched::Nobody, at(1_600), false), "no key was sent for it");
    }
}
