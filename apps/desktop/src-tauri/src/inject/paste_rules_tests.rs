// The table of docs/strategy/2026-12-23-desktop-paste-hold-design.md §2, row by row, with a
// made-up clock. `run` lives through a paste as the loop in clipboard_deliver.rs does.

use super::*;

const fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

/// An ordinary window, awake all the time, that has not been seen to do anything.
fn look(at: u64) -> Look {
    Look {
        past: ms(at),
        fetched: Fetched::Nobody,
        target_read: None,
        in_box: InBox::CannotTell,
        answering_for: Some(ms(at)),
        ours: true,
        far: false,
        unsure: false,
        behind: false,
        chromium: false,
        out_of_time: false,
    }
}

/// When it is answered, what, and what becomes of the clipboard.
fn run(at: impl Fn(u64) -> Look) -> (u64, Answer, GiveBack) {
    for t in (0..=30_000).step_by(50) {
        let l = at(t);
        if let Some(a) = answer(&l) {
            return (t, a, give_back(a, &l));
        }
    }
    panic!("never answered");
}

/// 🔴 The P0 of 2026-08-22, in its new form: a reader does not end anything early, not the
/// answer and not the offer.
#[test]
fn a_reader_ends_neither_the_wait_nor_the_offer() {
    // When the window itself has read it, the user's own is back as soon as before 0.5.11.
    for (fetched, hold) in [(Fetched::Somebody, HOLD), (Fetched::Target, SOON)] {
        assert_eq!(answer(&Look { fetched, ..look(1_450) }), None);
        let read = (fetched == Fetched::Target).then_some(ms(200));
        assert_eq!(run(|t| Look { fetched, target_read: read, ..look(t) }), (1_500, Answer::Injected, GiveBack::After(hold)));
    }
    let late = |t| Look { fetched: Fetched::Target, target_read: Some(ms(1_400)), ..look(t) };
    assert_eq!(run(late), (1_500, Answer::Injected, GiveBack::After(ms(2_400))));
    // Edge read the text and dropped the paste when the clipboard changed (0 of 10).
    let edge = |t| Look { fetched: Fetched::Target, target_read: Some(ms(200)), behind: true, chromium: true, ..look(t) };
    assert_eq!(run(edge), (1_500, Answer::Injected, GiveBack::After(HOLD)));
    // A remote program reads every change by itself: its reading says nothing about the paste.
    let rustdesk = |t| Look { fetched: Fetched::Target, target_read: Some(ms(200)), far: true, ..look(t) };
    assert_eq!(run(rustdesk), (1_500, Answer::Injected, GiveBack::After(FAR_HOLD)));
}

/// The person presses Ctrl or the right mouse button: back at once, but not before 1.5 s.
#[test]
fn a_person_about_to_paste_ends_the_hold() {
    let over = |held, seen, asked| is_over(HOLD, ms(held), seen, asked);
    assert!(!over(1_450, false, true) && over(1_500, false, true));
    assert!(!over(7_950, false, false) && over(8_000, false, false));
    assert!(over(100, true, false), "it is in the box");
    assert!(is_over(FAR_HOLD, ms(2_000), false, true));
}

#[test]
fn seen_in_the_box_is_injected_at_once_and_the_clipboard_goes_back() {
    let seen = |t| Look { in_box: if t >= 150 { InBox::Seen } else { InBox::CannotTell }, ..look(t) };
    assert_eq!(run(seen), (150, Answer::Injected, GiveBack::Now));
}

/// A page that is busy for 2 or 4 s, in a box we can read: the answer waits for the text.
#[test]
fn a_box_that_would_show_it_is_waited_for() {
    let busy = |until: u64| move |t: u64| Look {
        fetched: Fetched::Target,
        behind: true,
        in_box: if t >= until { InBox::Seen } else { InBox::NotThere },
        ..look(t)
    };
    assert_eq!(run(busy(2_000)), (2_000, Answer::Injected, GiveBack::Now));
    assert_eq!(run(busy(4_000)), (4_000, Answer::Injected, GiveBack::Now));
    // Edge busy for 6 s drops the key itself: never `injected`.
    assert_eq!(run(busy(99_000)), (8_000, Answer::Uncertain, GiveBack::Now));
}

#[test]
fn nobody_read_it_and_the_window_is_awake() {
    assert_eq!(run(look), (1_500, Answer::NotTaken, GiveBack::Now));
}

/// Edge's window answers while its page is stuck with our key: neither the answer nor the old
/// content before the 8 s are over.
#[test]
fn nobody_read_it_and_the_key_can_wait_behind_the_window() {
    for (behind, far) in [(true, false), (false, true)] {
        assert_eq!(run(|t| Look { behind, far, ..look(t) }), (8_000, Answer::NotTaken, GiveBack::Now));
        // ... and when the page gets to it, that is a paste like any other.
        let at_4 = |t| Look { behind, far, fetched: if t >= 4_000 { Fetched::Target } else { Fetched::Nobody }, ..look(t) };
        let hold = if far { FAR_HOLD } else { HOLD };
        assert_eq!(run(at_4), (4_000, Answer::Injected, GiveBack::After(hold)));
    }
}

/// Edge has read it within 765 ms if it takes it at all, so there is nothing to wait 8 s for.
#[test]
fn a_chromium_window_that_has_not_read_it_will_not() {
    let silent = |t| Look { behind: true, chromium: true, ..look(t) };
    assert_eq!(run(silent), (3_000, Answer::NotTaken, GiveBack::Now));
    assert_eq!(run(|t| Look { far: true, ..silent(t) }), (8_000, Answer::NotTaken, GiveBack::Now));
}

/// It answers us before it gets to the key that waits in it. Taken for one that did not want the
/// text, it pasted the user's OLD content, and the phone was told that it failed.
#[test]
fn a_chromium_window_that_was_stuck_gets_a_second_to_paste() {
    let stuck = |t: u64| Look { behind: true, chromium: true, answering_for: t.checked_sub(4_000).map(ms), ..look(t) };
    let wakes = |t: u64| if t < 4_050 { stuck(t) } else {
        Look { fetched: Fetched::Target, target_read: Some(ms(4_050)), ..stuck(t) }
    };
    assert_eq!(run(wakes), (4_050, Answer::Injected, GiveBack::After(HOLD)));
    assert_eq!(run(stuck), (5_000, Answer::NotTaken, GiveBack::Now));
}

/// The native window that hangs: today's answer was `injected` because a clipboard program had
/// read the text, and what arrived was the old content (6 of 6).
#[test]
fn a_stuck_window_is_waited_for_whoever_else_read_the_text() {
    for fetched in [Fetched::Nobody, Fetched::Somebody] {
        let forever = |t| Look { fetched, answering_for: None, ..look(t) };
        assert_eq!(run(forever), (8_000, Answer::Uncertain, GiveBack::WhenAwake));
    }
    // Awake after 4 s; it reads the text itself.
    let wakes = |t: u64| Look {
        answering_for: t.checked_sub(4_000).map(ms),
        fetched: if t >= 4_050 { Fetched::Target } else { Fetched::Nobody },
        target_read: (t >= 4_050).then_some(ms(4_050)),
        ..look(t)
    };
    assert_eq!(run(wakes), (4_050, Answer::Injected, GiveBack::After(ms(5_050))));
    // Awake after 4 s, and it does not want it: one second for it to get there.
    let no = |t: u64| Look { answering_for: t.checked_sub(4_000).map(ms), ..look(t) };
    assert_eq!(run(no), (5_000, Answer::NotTaken, GiveBack::Now));
}

/// It read the text and hangs over it (a large document): it has it.
#[test]
fn a_target_that_read_it_and_then_hangs_has_it() {
    let l = |t| Look { fetched: Fetched::Target, target_read: Some(ms(200)), answering_for: None, ..look(t) };
    assert_eq!(run(l), (1_500, Answer::Injected, GiveBack::After(HOLD)));
}

#[test]
fn another_copy_ends_the_wait() {
    let copied = |fetched, in_box| move |t| Look { fetched, in_box, ours: false, behind: true, ..look(t) };
    assert_eq!(run(copied(Fetched::Nobody, InBox::CannotTell)), (1_500, Answer::NotTaken, GiveBack::Now));
    assert_eq!(run(copied(Fetched::Somebody, InBox::CannotTell)), (1_500, Answer::Injected, GiveBack::Now));
    assert_eq!(run(copied(Fetched::Target, InBox::NotThere)), (1_500, Answer::Uncertain, GiveBack::Now));
}

/// The phone cannot wait: what is not known is said to be not known, and the offer stays.
#[test]
fn an_answer_that_is_called_off_claims_nothing() {
    for l in [
        Look { behind: true, out_of_time: true, ..look(3_000) },
        Look { fetched: Fetched::Target, in_box: InBox::NotThere, out_of_time: true, ..look(3_000) },
    ] {
        assert_eq!(answer(&l), Some(Answer::Uncertain));
        assert_eq!(give_back(Answer::Uncertain, &l), GiveBack::After(HOLD));
    }
}

/// Another program keeps the clipboard open (NR-396): waited for, but not for ever, and nothing
/// else is waited for.
#[test]
fn an_open_clipboard_is_waited_for_and_no_other_failure() {
    use crate::inject::sendinput::InjectError;
    let at = |ms| Instant::now() + Duration::from_millis(ms);
    for busy in [|| InjectError::Win32(5), || InjectError::Win32Step("OpenClipboard", 0x8007_0005)] {
        let mut left = 3;
        let r = once_it_is_free(at(5_000), || {
            left -= 1;
            if left > 0 { Err(busy()) } else { Ok(left) }
        });
        assert!(matches!(r, Ok(0)), "{r:?}");
        assert!(once_it_is_free(at(40), || Err::<(), _>(busy())).is_err());
    }
    let mut tried = 0;
    let r = once_it_is_free(at(5_000), || {
        tried += 1;
        Err::<(), _>(InjectError::Win32Step("EmptyClipboard", 0x8007_0005))
    });
    assert!(r.is_err() && tried == 1);
}

/// Edge on a page that is stuck, in a box that has never shown a text of ours (NR-403): its program
/// reads the text at once, and nothing is heard from the box. It was `injected` after 1.5 s, 10 of
/// 10 times, and Edge had dropped all ten.
#[test]
fn a_page_that_is_not_heard_from_is_not_called_injected() {
    let edge = |until: u64, then: InBox| move |t: u64| Look {
        fetched: Fetched::Somebody,
        behind: true,
        chromium: true,
        in_box: if t >= until { then } else { InBox::Late },
        ..look(t)
    };
    assert_eq!(run(edge(99_000, InBox::Seen)), (8_000, Answer::Uncertain, GiveBack::Now));
    assert_eq!(run(edge(2_100, InBox::Seen)), (2_100, Answer::Injected, GiveBack::Now));
    assert_eq!(run(edge(2_100, InBox::CannotTell)), (2_100, Answer::Injected, GiveBack::After(HOLD)), "it answered in good time");
    // Not on another computer, whose box is not ours to ask, and not in an ordinary window.
    let not = |far, behind| move |t: u64| Look { fetched: Fetched::Somebody, far, behind, in_box: InBox::Late, ..look(t) };
    assert_eq!(run(not(true, true)), (1_500, Answer::Injected, GiveBack::After(FAR_HOLD)));
    assert_eq!(run(not(false, false)), (1_500, Answer::Injected, GiveBack::After(HOLD)));
    // The window missed one look: its program has the text, its page may not.
    let missed = |t: u64| Look { fetched: Fetched::Target, answering_for: None, ..edge(99_000, InBox::Seen)(t) };
    assert_eq!(run(missed), (8_000, Answer::Uncertain, GiveBack::WhenAwake));
    // The person copies something, or gets their own back because they press Ctrl.
    let gone = |t: u64| Look { ours: t < 2_000, ..edge(99_000, InBox::Seen)(t) };
    assert_eq!(run(gone), (2_000, Answer::Uncertain, GiveBack::Now));
}

/// NR-391: RustDesk's key was on the other computer before the text.
#[test]
fn the_key_waits_until_the_text_is_on_its_way_to_the_other_computer() {
    // When the key goes out, or that it never does. `who`: at which time who has read the text.
    let key = |at_once, who: &dyn Fn(u64) -> Before| {
        (0..=5_000).step_by(5).find_map(|t| match goes_over(at_once, ms(t), who(t)) {
            Key::NotYet => None,
            k => Some((t, k)),
        })
    };
    let sure = |sure| Key::Now { sure };
    let target = |from: u64| move |t: u64| if t < from { Before::Nobody } else { Before::TheTarget(ms(t - from)) };
    assert_eq!(key(true, &target(300)), Some((1_100, sure(true))));
    assert_eq!(key(true, &target(1_495)), Some((2_295, sure(true))), "it has read it: no refusal any more");
    assert_eq!(key(true, &|_| Before::Nobody), Some((1_500, Key::Never)), "its clipboard is not shared");
    // A clipboard history reads first, and Windows tells nothing of the ones after it.
    let another = |from: u64| move |t: u64| if t < from { Before::Reading } else { Before::Another(ms(t - from)) };
    assert_eq!(key(true, &another(0)), Some((2_300, sure(false))));
    // Who it was could not be found out in time, and until then nobody had the text.
    assert_eq!(key(true, &another(2_400)), Some((3_200, sure(false))));
    // To find out who reads takes a moment, and no key goes out in it.
    let late = |t: u64| if (1_400..2_400).contains(&t) { Before::Reading } else { target(2_400)(t) };
    assert_eq!(key(true, &late), Some((3_200, sure(true))));
    // Of which it is not known that it reads at once: as before 0.5.11, a little later.
    assert_eq!(key(false, &|_| Before::Nobody), Some((500, sure(true))));
    assert_eq!(key(false, &target(300)), Some((1_100, sure(true))));
    // NR-405: it may read in a process of another name, so this says nothing against the text.
    assert_eq!(key(false, &another(0)), Some((2_300, sure(true))));
}

#[test]
fn a_text_that_may_be_behind_its_key_is_not_called_injected() {
    let l = |at| Look { fetched: Fetched::Somebody, far: true, unsure: true, ..look(at) };
    assert_eq!(run(l), (1_500, Answer::Uncertain, GiveBack::After(FAR_HOLD)));
    assert_eq!(run(|at| Look { unsure: false, ..l(at) }), (1_500, Answer::Injected, GiveBack::After(FAR_HOLD)));
    assert_eq!(run(|at| Look { in_box: InBox::Seen, ..l(at) }).1, Answer::Injected);
}

#[test]
fn nobody_free_means_all_of_them_were_taken() {
    let since = (5_000, 9_000);
    for (free, all, none_free) in [(0, 1_000, true), (5, 1_000, true), (6, 1_000, false), (400, 1_000, false), (0, 0, false)] {
        assert_eq!(nobody_free(since, (since.0 + free, since.1 + all)), none_free, "{free} of {all}");
    }
    assert!(!nobody_free(since, (0, 0)), "Windows did not say");
}
