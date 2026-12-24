// Tests for `inject/readback.rs`, moved out VERBATIM (one indent level removed,
// nothing else) when NR-254 put that file over the 800-line src cap.

use super::*;

// ── P2 (2026-09-02): the reuse worker must reuse on success, replace on
//    timeout, and never hand a caller a stale answer from an abandoned
//    call — tested with a fake `work()`, no Win32/UIA involved. ─────────

#[test]
fn consecutive_fast_calls_reuse_the_same_worker_thread() {
    use std::sync::atomic::AtomicU32;
    static STARTS: AtomicU32 = AtomicU32::new(0);
    STARTS.store(0, Ordering::SeqCst);
    let worker = BoundedReuseWorker::spawn(
        || {
            STARTS.fetch_add(1, Ordering::SeqCst);
        },
        || 7u32,
    );
    for _ in 0..5 {
        assert_eq!(worker.call_bounded(Duration::from_millis(200)), Ok(7));
    }
    assert_eq!(
        STARTS.load(Ordering::SeqCst),
        1,
        "on_start (the CoInitializeEx stand-in) must run ONCE per worker thread, not once per call"
    );
}

#[test]
fn a_call_that_never_returns_times_out_instead_of_blocking_forever() {
    let (gate_tx, gate_rx) = std::sync::mpsc::channel::<()>();
    // `work` blocks forever on a channel nobody ever sends to — exactly
    // the shape of a UIA call into a target that never replies.
    let worker = BoundedReuseWorker::spawn(
        || {},
        move || {
            let _: Result<(), _> = gate_rx.recv();
            0u32
        },
    );
    let result = worker.call_bounded(Duration::from_millis(50));
    assert_eq!(result, Err(NoAnswer::Late), "a stuck work() must time out, not hang the caller");
    drop(gate_tx); // let the abandoned thread unblock and exit cleanly
}

#[test]
fn reverse_control_a_slow_but_within_budget_call_still_succeeds() {
    // NEGATIVE CONTROL for the timeout test: a call that is slow but
    // finishes inside the budget must still answer `Ok`. Without this, a
    // version of `call_bounded` that always returned `Err` would still
    // pass the test above.
    let worker = BoundedReuseWorker::spawn(
        || {},
        || {
            std::thread::sleep(Duration::from_millis(5));
            42u32
        },
    );
    assert_eq!(worker.call_bounded(Duration::from_millis(500)), Ok(42));
}

/// A target that is stuck for a while: every poll comes back empty in time, no second thread is
/// started and no second question is put behind the first, and when it wakes up its answer counts.
#[test]
fn a_late_worker_is_waited_for_and_not_replaced() {
    use std::sync::atomic::AtomicU32;
    let asked = Arc::new(AtomicU32::new(0));
    let (wake, sleep) = std::sync::mpsc::channel::<()>();
    let worker = BoundedReuseWorker::spawn(|| {}, {
        let asked = asked.clone();
        move || {
            let n = asked.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                let _ = sleep.recv();
            }
            n
        }
    });
    for _ in 0..5 {
        assert_eq!(worker.call_bounded(Duration::from_millis(10)), Err(NoAnswer::Late));
    }
    // On a busy PC the worker may not have got to the question yet.
    let began = std::time::Instant::now();
    while asked.load(Ordering::SeqCst) == 0 && began.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1, "one question for five polls");
    wake.send(()).unwrap();
    assert_eq!(worker.call_bounded(Duration::from_secs(5)), Ok(1), "the answer that was owed");
    assert_eq!(worker.call_bounded(Duration::from_secs(5)), Ok(2), "and then a new question");
}

#[test]
fn a_worker_that_is_gone_is_said_to_be_gone() {
    let worker = BoundedReuseWorker::<u32>::spawn(|| {}, || std::panic::resume_unwind(Box::new(())));
    assert_eq!(worker.call_bounded(Duration::from_secs(5)), Err(NoAnswer::Gone));
    assert_eq!(worker.call_bounded(Duration::from_secs(5)), Err(NoAnswer::Gone));
}

#[test]
fn a_changed_value_ending_with_the_text_confirms() {
    assert_eq!(
        evaluate(Some("hello "), Some("hello 你好世界"), "你好世界"),
        LandingEvidence::Confirmed
    );
}

#[test]
fn an_unchanged_value_never_confirms_even_when_it_matches() {
    // The defect this guard exists for: the box ALREADY ended with our text,
    // so "ends with" is satisfied by a paste that never happened.
    assert_eq!(
        evaluate(Some("你好世界"), Some("你好世界"), "你好世界"),
        LandingEvidence::NotObserved
    );
}

#[test]
fn a_changed_value_that_does_not_match_is_not_observed_not_failed() {
    // Devin's contenteditable answers with a one-space placeholder. That must
    // read as "this instrument is blind here", never as "the paste failed".
    assert_eq!(
        evaluate(Some(" "), Some("  "), "你好世界"),
        LandingEvidence::NotObserved
    );
}

#[test]
fn no_readable_value_is_unavailable() {
    assert_eq!(
        evaluate(Some("x"), None, "你好世界"),
        LandingEvidence::Unavailable
    );
    assert_eq!(evaluate(None, None, "你好世界"), LandingEvidence::Unavailable);
}

// ── NR-254 (2026-10-14): read-back confirmed text that never arrived ──────
//
// This test used to be `an_unreadable_baseline_does_not_block_a_later_confirmation`
// and asserted `evaluate(None, Some("prefix 你好世界"), "你好世界") == Confirmed`.
// That is the defect, written down as the spec: with no baseline there is no
// way to tell 「the paste just arrived」 from 「the box already ended with it」
// (for example a second identical single-line paste into the same buffer). NOT
// shown to be what happened in the NR-253 incident: that paste was two lines,
// and Notepad stores a bare CR, which `normalise` does not map, so read-back
// could not have confirmed it at all. A `Confirmed` releases the user's clipboard early, so a false one hands
// the target the user's OLD clipboard. With no baseline the hold now simply runs
// its full window: slower, never wrong.
#[test]
fn nr254_an_unreadable_baseline_can_never_confirm() {
    assert_eq!(
        evaluate(None, Some("prefix 你好世界"), "你好世界"),
        LandingEvidence::NotObserved
    );
}

#[test]
fn nr254_text_that_was_already_at_the_end_needs_one_more_copy() {
    // The box already ended with the text (an earlier identical paste) and
    // changed SOMEWHERE ELSE. Ends-with plus changed was satisfied; nothing landed.
    assert_eq!(
        evaluate(Some("hello world"), Some("x hello world"), "hello world"),
        LandingEvidence::NotObserved
    );
    // Positive control: the second identical paste that DID land.
    assert_eq!(
        evaluate(Some("hello world"), Some("hello worldhello world"), "hello world"),
        LandingEvidence::Confirmed
    );
}

fn reading(element: &[i32], value: &str) -> FocusReading {
    FocusReading { element: element.to_vec(), value: value.to_string(), kind: None }
}

#[test]
fn nr254_a_different_element_is_not_a_change_of_the_target() {
    // Baseline from Notepad's AI prompt box, current from the editor that
    // already ended with the text: two elements, not one that changed.
    assert_eq!(
        evaluate_readings(
            Some(&reading(&[42, 7], "draft")),
            Some(&reading(&[42, 9], "notes hello world")),
            "hello world"
        ),
        LandingEvidence::NotObserved
    );
    // An element whose id could not be read cannot vouch for itself either.
    assert_eq!(
        evaluate_readings(Some(&reading(&[], "")), Some(&reading(&[], "hello world")), "hello world"),
        LandingEvidence::NotObserved
    );
    // Positive control: same element, text arrived.
    assert_eq!(
        evaluate_readings(
            Some(&reading(&[42, 9], "notes ")),
            Some(&reading(&[42, 9], "notes hello world")),
            "hello world"
        ),
        LandingEvidence::Confirmed
    );
    assert_eq!(evaluate_readings(Some(&reading(&[1], "a")), None, "a"), LandingEvidence::Unavailable);
}

/// Drive `watch_with` with a scripted reading sequence; return whether it
/// confirmed within `window`.
fn replay(script: Vec<Option<FocusReading>>, expected: &str, window_ms: u64) -> bool {
    let mut it = script.into_iter();
    let mut tail = None;
    let w = watch_with(
        expected,
        Duration::from_millis(1),
        Duration::from_millis(1000),
        move || match it.next() {
            Some(r) => {
                tail = r.clone();
                r
            }
            None => tail.clone(),
        },
    );
    let until = std::time::Instant::now() + Duration::from_millis(window_ms);
    while std::time::Instant::now() < until && !w.confirmed() {
        std::thread::sleep(Duration::from_millis(2));
    }
    w.confirmed()
}

#[test]
fn nr254_replay_baseline_timed_out_and_nothing_landed() {
    // The incident shape: the baseline read timed out (None) and the editor
    // still holds the previous identical paste. Nothing new ever arrives.
    let old = reading(&[42, 9], "hello world");
    assert!(!replay(vec![None, Some(old.clone()), Some(old)], "hello world", 80));
}

#[test]
fn nr254_replay_focus_moved_between_baseline_and_poll() {
    let script = vec![
        Some(reading(&[42, 7], "")),
        Some(reading(&[42, 9], "notes hello world")),
    ];
    assert!(!replay(script, "hello world", 80));
}

#[test]
fn nr254_replay_positive_control_a_real_landing_still_confirms() {
    let script = vec![
        Some(reading(&[42, 9], "hello world")),
        Some(reading(&[42, 9], "hello world")),
        Some(reading(&[42, 9], "hello worldhello world")),
    ];
    assert!(replay(script, "hello world", 1000));
}

#[test]
fn nr254_the_baseline_is_taken_before_watch_returns() {
    // `watch` is called before Ctrl+V so that the baseline predates the
    // keystroke. Calling it first is not enough if it returns before the
    // first read has happened: the paste then races the baseline.
    use std::sync::atomic::AtomicU32;
    let reads = Arc::new(AtomicU32::new(0));
    let r = reads.clone();
    let _w = watch_with("x", Duration::from_millis(5), Duration::from_millis(1000), move || {
        if r.load(Ordering::SeqCst) == 0 {
            std::thread::sleep(Duration::from_millis(60));
        }
        r.fetch_add(1, Ordering::SeqCst);
        None
    });
    assert!(reads.load(Ordering::SeqCst) >= 1, "watch returned before taking its baseline");
}

#[test]
fn empty_deliveries_cannot_confirm_anything() {
    // "ends_with(\"\")" is true for every string on earth.
    assert_eq!(evaluate(Some("a"), Some("b"), ""), LandingEvidence::NotObserved);
    assert_eq!(
        evaluate(Some("a"), Some("b"), "   \n "),
        LandingEvidence::NotObserved
    );
}

#[test]
fn crlf_rewriting_editors_still_confirm() {
    assert_eq!(
        evaluate(Some(""), Some("line1\r\nline2"), "line1\nline2"),
        LandingEvidence::Confirmed
    );
}

#[test]
fn trailing_whitespace_added_by_the_target_still_confirms() {
    assert_eq!(
        evaluate(Some("x"), Some("x你好世界\n"), "你好世界"),
        LandingEvidence::Confirmed
    );
}

#[test]
fn a_prefix_match_is_not_a_match() {
    // The text landing at the START of the box means something else is at the
    // end — most likely we are reading a different element than we injected
    // into. Not evidence.
    assert_eq!(
        evaluate(Some(""), Some("你好世界 trailing"), "你好世界"),
        LandingEvidence::NotObserved
    );
}

#[test]
fn the_inert_watch_never_confirms_and_says_so() {
    let w = LandingWatch::inert();
    assert!(!w.confirmed());
    assert_eq!(w.evidence(), LandingEvidence::Unavailable);
}

#[test]
fn every_arm_has_a_distinct_forensic_phrase() {
    let all = [
        LandingEvidence::Confirmed,
        LandingEvidence::NotObserved,
        LandingEvidence::Unavailable,
    ];
    for (i, a) in all.iter().enumerate() {
        for b in all.iter().skip(i + 1) {
            assert_ne!(a.phrase(), b.phrase(), "{a:?} and {b:?} read the same");
        }
    }
}

// The evidence sentence has to carry all three facts, because it is the only line
// anybody will read when the next 「it pasted the wrong text」 report arrives. The
// held= number is the one that makes the failure falsifiable at all: the defect
// was 「the payload was reachable for 110ms」, and no reader could have known that
// from the old line.
#[test]
fn the_evidence_sentence_carries_the_receipt_the_landing_and_the_hold() {
    use crate::inject::clipboard_outcome::evidence_phrase;
    use crate::inject::readback::LandingEvidence;
    let s = evidence_phrase(true, LandingEvidence::Confirmed, 214);
    assert!(s.contains("held=214ms"), "{s}");
    assert!(s.contains("read-back"), "{s}");
    // The two facts must stay distinguishable: a served receipt with NO landing
    // evidence is exactly the state the P0 lived in, and it must not read the
    // same as a confirmed landing.
    let unconfirmed = evidence_phrase(true, LandingEvidence::Unavailable, 1500);
    assert_ne!(s, unconfirmed);
    assert!(unconfirmed.contains("unavailable"), "{unconfirmed}");
}

/// What the next text and the answer may conclude from a box that does not show the text: nothing,
/// until it has shown one; and nothing any more after it kept silent several times.
#[test]
fn a_box_is_believed_after_it_has_shown_a_text() {
    let id = [77, 1, 9];
    // Reads the same whatever is pasted, until `shows`.
    let paste = |text: &str, shows: bool| {
        let (mut n, text) = (0, text.to_string());
        let w = watch_with(&text.clone(), Duration::from_millis(1), Duration::from_secs(1), move || {
            n += 1;
            Some(reading(&id, if shows && n > 1 { &text } else { "" }))
        });
        std::thread::sleep(Duration::from_millis(60));
        w
    };
    let w = paste("one", false);
    assert_eq!((w.in_box(), w.may_still_show_it()), (InBox::CannotTell, true), "never seen before: waited for once");
    w.never_seen(true);
    let w = paste("two", false);
    assert_eq!((w.in_box(), w.may_still_show_it()), (InBox::CannotTell, false), "a silent box is not waited for");
    let w = paste("three", true);
    assert_eq!((w.in_box(), w.may_still_show_it()), (InBox::Seen, false));
    let w = paste("four", false);
    assert_eq!((w.in_box(), w.may_still_show_it()), (InBox::NotThere, true), "it has shown one");
    for _ in 1..boxes_seen::NOT_BELIEVED_AFTER {
        w.never_seen(true);
    }
    assert_eq!(paste("five", false).in_box(), InBox::NotThere, "a page that is stuck for several texts");
    w.never_seen(true);
    assert_eq!(paste("six", false).in_box(), InBox::CannotTell, "silent too often: not believed any more");
}

/// Edge just started, or busy: the first reading is not there in time. The first later one that
/// does not have the text yet serves as the baseline; one that has it already says nothing.
#[test]
fn a_late_baseline_serves_unless_the_text_is_in_it() {
    let paste = |id: i32, values: &[Option<&str>]| {
        let mut left: Vec<_> = values.iter().map(|v| v.map(|v| reading(&[78, id], v))).rev().collect();
        let w = watch_with("one", Duration::from_millis(1), Duration::from_secs(1), move || {
            if left.len() > 1 { left.pop().unwrap() } else { left[0].clone() }
        });
        std::thread::sleep(Duration::from_millis(60));
        (w.in_box(), w.may_still_show_it())
    };
    assert_eq!(paste(1, &[None, Some("")]), (InBox::CannotTell, true), "the next text waits");
    assert_eq!(paste(1, &[None, Some("before one ")]), (InBox::CannotTell, false), "there, but since when?");
    assert_eq!(paste(1, &[None, Some("before "), Some("before one ")]), (InBox::Seen, false));
    assert_eq!(paste(1, &[None, Some("before ")]), (InBox::NotThere, true), "it has shown one: never `injected`");
}

/// The first reading was of the page around the box: nothing for the answer, but the next text
/// waits while the target is in front.
#[test]
fn a_box_that_is_not_the_one_of_the_baseline_is_waited_for() {
    let mut n = 0;
    let w = watch_with("one", Duration::from_millis(1), Duration::from_secs(1), move || {
        n += 1;
        Some(if n == 1 { reading(&[79, 0], "the page") } else { reading(&[79, 1], "") })
    });
    std::thread::sleep(Duration::from_millis(60));
    assert_eq!((w.in_box(), w.may_still_show_it(), w.may_show_it_in_front()), (InBox::CannotTell, false, true));
    w.never_seen(false);
    assert!(w.may_show_it_in_front(), "another window was in front: that says nothing about this box");
    w.never_seen(true);
    assert!(!w.may_show_it_in_front(), "waited for once");
}

/// A box that does not answer in time has not said that it is empty. The next text waits for it, and
/// what it said before still counts (Edge on a busy PC, 2026-12-23: with a late answer taken for none,
/// 3 of 9 texts in a row were replaced on the clipboard before the page got to them).
#[test]
fn a_late_answer_is_not_no_answer() {
    let paste = |id: i32, first: Option<Option<&str>>| {
        let mut first = first.map(|v| v.map(|v| reading(&[80, id], v)));
        let w = watch_with("one", Duration::from_millis(1), Duration::from_secs(1), {
            let mut n = 0;
            move || {
                n += 1;
                match (&mut first, n) {
                    (Some(r), 1 | 2) => Read::from(r.clone()),
                    _ => Read::Late,
                }
            }
        });
        std::thread::sleep(Duration::from_millis(60));
        w
    };
    let w = paste(1, None);
    assert_eq!((w.in_box(), w.may_still_show_it(), w.is_mute()), (InBox::Late, true, Some(true)), "nothing is known yet");
    let w = paste(1, Some(Some("")));
    assert_eq!((w.in_box(), w.may_still_show_it(), w.is_mute()), (InBox::Late, true, Some(false)), "it was empty, and is late now");
    w.never_seen(true);
    assert!(paste(1, Some(Some(""))).may_still_show_it(), "a box that is late has not kept silent about a text");
    boxes_seen::shown(&reading(&[80, 1], ""));
    assert_eq!(paste(1, Some(Some(""))).in_box(), InBox::NotThere, "a box that shows our texts did not, and is late now");
    boxes_seen::missed(&reading(&[80, 2], ""));
    assert!(!paste(2, Some(Some(""))).may_still_show_it(), "a silent box is not waited for, late or not");
    // One that answers and has nothing to read is not waited for.
    let w = watch_with("one", Duration::from_millis(1), Duration::from_secs(1), || None);
    std::thread::sleep(Duration::from_millis(60));
    assert_eq!((w.in_box(), w.may_still_show_it(), w.is_mute()), (InBox::CannotTell, false, Some(false)));
    assert_eq!(LandingWatch::inert().is_mute(), None, "a picture: no box was asked");
}

/// Edge drops a paste when its page is stuck for some 5 s. Afterwards the box answers again, and in one
/// that never showed a text of ours 「empty」 says nothing: what counts is how long it was silent.
#[test]
fn a_box_that_was_silent_too_long_stays_in_doubt() {
    let after = |silent: Duration| {
        let began = Instant::now();
        let w = watch_with("one", Duration::from_millis(1), Duration::from_millis(1), move || {
            if began.elapsed() < silent { Read::Late } else { Read::Is(reading(&[81, silent.as_millis() as i32], "")) }
        });
        std::thread::sleep(silent + Duration::from_millis(100));
        w.in_box()
    };
    assert_eq!(after(Duration::from_millis(300)), InBox::CannotTell);
    assert_eq!(after(PAGE_GAVE_UP + Duration::from_millis(200)), InBox::Late);
}
