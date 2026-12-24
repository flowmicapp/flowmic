// The thread that owns the clipboard, on the real one: what is there while a text of ours is
// offered, and what the user finds afterwards. (What is said to the phone: paste_rules_tests.rs;
// a real target with a key: examples/slow_paste_probe.rs.)

use super::*;
use crate::inject::clipboard_snapshot::person::{read_person, GAVE_BACK, NOT_KEPT};
use crate::inject::clipboard_snapshot::{tests::ONE_CLIPBOARD, write_clipboard_formats};

#[test]
fn cf_bitmap_is_announced_alongside_a_dib_but_never_duplicated() {
    let table = vec![(CF_DIB_U32, vec![0u8; 44])];
    assert_eq!(announced(&table), vec![CF_DIB_U32, CF_BITMAP_U32]);
    // A text table announces exactly itself — no image formats invented.
    let text = vec![(CF_UNICODETEXT_U32, vec![0u8; 2])];
    assert_eq!(announced(&text), vec![CF_UNICODETEXT_U32]);
    // Already present → not added twice.
    let both = vec![(CF_DIB_U32, vec![]), (CF_BITMAP_U32, vec![])];
    assert_eq!(announced(&both), vec![CF_DIB_U32, CF_BITMAP_U32]);
}

fn one() -> std::sync::MutexGuard<'static, ()> {
    ONE_CLIPBOARD.lock().unwrap_or_else(|p| p.into_inner())
}

fn text(s: &str) -> Formats {
    vec![(13, s.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect())]
}

/// Somebody copies something.
fn copy(s: &str) {
    write_clipboard_formats(text(s)).expect("copy");
}

/// Somebody reads the clipboard. `None` = no text on it.
fn on_it() -> Option<String> {
    let p = read_person().expect("read");
    let bytes = &p.formats.iter().find(|(f, _)| *f == 13)?.1;
    let units: Vec<u16> = bytes.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).take_while(|u| *u != 0).collect();
    Some(String::from_utf16_lossy(&units))
}

fn offer(s: &str) -> Hold {
    let person = read_person().expect("read");
    Hold::start(text(s), person, TargetWindow::default()).expect("start")
}

#[test]
fn ours_is_read_and_then_the_users_own_comes_back_with_the_marks() {
    let _one = one();
    copy("mine");
    let h = offer("ours");
    assert_eq!(h.held().fetched, Fetched::Nobody, "announced, not handed over");
    assert_eq!(on_it().as_deref(), Some("ours"));
    let held = h.held();
    assert_eq!((held.fetched, held.asked_for, held.ours, held.over), (Fetched::Somebody, Some(13), true, false));
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("mine"));
    let back = read_person().expect("read");
    for name in NOT_KEPT.into_iter().chain([GAVE_BACK]) {
        assert!(back.formats.iter().any(|(f, _)| *f == format_id(name)), "{name}");
    }
    assert!(!back.secret, "what we gave back is not taken for a password");
}

/// The answer to the phone and the give-back are two things: nobody touches the clipboard until
/// the time that was said.
#[test]
fn it_goes_back_at_the_time_that_was_said_and_not_before() {
    let _one = one();
    copy("mine");
    let h = offer("ours");
    h.key_goes_out();
    h.leave(GiveBack::After(Duration::from_millis(600)));
    assert!(!h.is_over_within(Duration::from_millis(400)));
    assert_eq!(on_it().as_deref(), Some("ours"));
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("mine"));
}

#[test]
fn a_copy_made_before_the_key_is_noticed_and_the_same_text_anew_is_not_one() {
    use crate::inject::clipboard_deliver::ours_would_be_pasted;
    let _one = one();
    let h = offer("ours");
    assert!(ours_would_be_pasted(&h, &text("ours")));
    copy("a new copy");
    assert!(!ours_would_be_pasted(&h, &text("ours")));
    copy("ours");
    assert!(!h.held().ours && ours_would_be_pasted(&h, &text("ours")));
}

/// A program that reads every change of the clipboard by itself: that is no paste, and the key may
/// still be waiting in it.
#[test]
fn only_what_the_target_reads_after_the_key_counts_as_taken() {
    let _one = one();
    copy("mine");
    let h = Hold::start(text("first"), read_person().expect("read"), TargetWindow::this_process()).expect("start");
    assert_eq!((on_it().as_deref(), h.held().fetched), (Some("first"), Fetched::Somebody));
    assert_eq!(h.held().target_read, None);
    assert!(h.replace(text("second"), TargetWindow::this_process(), Duration::from_secs(1)));
    h.key_goes_out();
    assert_eq!((on_it().as_deref(), h.held().fetched), (Some("second"), Fetched::Target));
    assert!(h.held().target_read.is_some());
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
}

/// Three texts in a row: the user's own is saved once, and ours is never saved as theirs.
#[test]
fn the_next_text_takes_the_place_and_the_users_own_survives_it() {
    let _one = one();
    copy("mine");
    let h = offer("first");
    assert_eq!(on_it().as_deref(), Some("first"));
    h.leave(GiveBack::After(Duration::from_secs(30)));
    assert!(h.replace(text("second"), TargetWindow::default(), Duration::from_secs(1)));
    let held = h.held();
    assert_eq!((held.fetched, held.plan), (Fetched::Nobody, None), "the new one starts from nothing");
    assert_eq!(on_it().as_deref(), Some("second"));
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("mine"));
    assert!(!h.replace(text("third"), TargetWindow::default(), Duration::from_secs(1)), "it is over");
    assert_eq!(on_it().as_deref(), Some("mine"));
}

/// Another program keeps the clipboard open (NR-396): the text that was given up does not turn up
/// on the clipboard later, and the user's own comes back.
#[test]
fn a_text_that_could_not_take_the_place_never_does() {
    use crate::inject::clipboard_snapshot::ClipboardApi;
    let _one = one();
    copy("mine");
    let h = offer("first");
    h.leave(GiveBack::After(Duration::from_secs(30)));
    let mut other = WinClipboardApi::default();
    other.open().expect("open");
    let began = Instant::now();
    assert!(!h.replace(text("second"), TargetWindow::default(), Duration::from_millis(300)));
    assert!(began.elapsed() >= Duration::from_millis(300), "it was waited for");
    other.close().expect("close");
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("mine"));
}

#[test]
fn what_the_user_copies_meanwhile_stays() {
    let _one = one();
    copy("mine");
    let h = offer("ours");
    copy("copied meanwhile");
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert!(!h.held().ours);
    h.leave(GiveBack::Now);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(on_it().as_deref(), Some("copied meanwhile"));
}

/// The user copies something while the first text is still offered, and then dictates a second
/// one: what comes back after it is the newer copy, not what was there before the first.
#[test]
fn a_copy_between_two_texts_is_what_comes_back() {
    let _one = one();
    copy("old");
    let first = offer("first");
    first.leave(GiveBack::After(Duration::from_secs(30)));
    copy("copied between");
    assert!(!first.replace(text("second"), TargetWindow::default(), Duration::from_secs(1)), "the clipboard is the user's again");
    assert!(first.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("copied between"), "the second text did not go over it");
    let second = offer("second");
    assert_eq!(on_it().as_deref(), Some("second"));
    second.leave(GiveBack::Now);
    assert!(second.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("copied between"));
}

/// Copied between our reading and our writing: it would be gone for good.
#[test]
fn what_was_copied_after_the_reading_is_not_replaced() {
    let _one = one();
    copy("mine");
    let person = read_person().expect("read");
    copy("newer");
    let r = Hold::start(text("ours"), person, TargetWindow::default());
    assert!(matches!(r, Err(NoStart::Changed)), "{:?}", r.err());
    assert_eq!(on_it().as_deref(), Some("newer"));
}

/// Its password manager was to clear it and found our text instead.
#[test]
fn a_password_that_was_away_too_long_does_not_come_back() {
    let _one = one();
    let mut secret = text("hunter2");
    secret.push((format_id(NOT_KEPT[0]), vec![0; 4]));
    write_clipboard_formats(secret.clone()).expect("copy");
    let h = offer("ours");
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("hunter2"), "soon: it comes back");

    write_clipboard_formats(secret).expect("copy");
    let h = offer("ours");
    std::thread::sleep(crate::inject::clipboard_snapshot::person::SECRET_BACK_WITHIN + Duration::from_millis(100));
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it(), None);
}

/// The answer may be given after the hold is over: the person pressed Ctrl, or copied something. What was
/// known of the box must not be gone then, or a page that is stuck would be `injected` again (NR-403).
#[test]
fn what_the_box_said_last_outlives_the_hold() {
    use crate::inject::readback::{watch_with, Read};
    let _one = one();
    copy("mine");
    let ms = Duration::from_millis;
    let h = offer("ours");
    h.watch_with(watch_with("ours", ms(1), ms(100), || Read::Late));
    std::thread::sleep(ms(50));
    assert_eq!(h.held().in_box, InBox::Late);
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!((h.held().over, h.held().in_box), (true, InBox::Late));
    // Something is copied, and the box is one that shows our texts.
    let b = crate::inject::readback::FocusReading { element: vec![90, 1], value: String::new(), kind: None };
    boxes_seen::shown(&b);
    let h = offer("ours");
    h.watch_with(watch_with("ours", ms(1), ms(100), move || Read::Is(b.clone())));
    std::thread::sleep(ms(50));
    copy("their own");
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(h.held().in_box, InBox::NotThere);
}

/// Not a test of its own: the other process in the ones below. RustDesk reads like this, without a
/// window, and Windows gives no name for it.
#[test]
#[ignore = "started by the tests below"]
fn reads_without_a_window() {
    if std::env::var_os("FLOWMIC_TEST_READER").is_none() {
        return;
    }
    unsafe {
        while OpenClipboard(None).is_err() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let _ = windows::Win32::System::DataExchange::GetClipboardData(13);
        let _ = CloseClipboard();
    }
}

fn another_process_reads() {
    let me = std::env::current_exe().expect("own path");
    let done = std::process::Command::new(me)
        .args(["--exact", "inject::clipboard_owner::tests::reads_without_a_window", "--ignored"])
        .env("FLOWMIC_TEST_READER", "1")
        .output()
        .expect("reader");
    assert!(String::from_utf8_lossy(&done.stdout).contains("1 passed"), "{done:?}");
}

/// NR-391: whose read it was decides whether the key may follow, so another program's does not count.
#[test]
fn a_reader_that_windows_does_not_name_is_known_by_what_it_waits_for() {
    let _one = one();
    copy("mine");
    let start = |target| Hold::start(text("ours"), read_person().expect("read"), target).expect("start");
    let h = start(TargetWindow::this_program(Some(true)));
    assert_eq!(h.held().before_the_key, Before::Nobody);
    another_process_reads();
    assert!(matches!(h.held().before_the_key, Before::TheTarget(_)), "{:?}", h.held());
    // The next text starts from nothing, and this time the target is another program.
    let mut other = TargetWindow::default();
    (other.far, other.sends_over) = (true, Some(true));
    assert!(h.replace(text("next"), other, Duration::from_secs(1)));
    assert_eq!(h.held().before_the_key, Before::Nobody);
    another_process_reads();
    assert!(matches!(h.held().before_the_key, Before::Another(_)), "{:?}", h.held());
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
}

#[test]
fn no_key_for_a_text_the_program_has_not_read_and_the_text_stays_a_while() {
    use crate::inject::clipboard_far::wait_for_the_program;
    let _one = one();
    copy("mine");
    let far = || TargetWindow::this_program(Some(true));
    let h = Hold::start(text("ours"), read_person().expect("read"), far()).expect("start");
    let (at, last_call) = (Instant::now(), Instant::now() + Duration::from_secs(15));
    let r = wait_for_the_program(&h, &text("ours"), true, last_call, || None);
    assert!(matches!(r, Err(crate::inject::sendinput::InjectError::TargetNotReady(_))), "{r:?}");
    assert!(at.elapsed() >= Duration::from_millis(1_400), "{:?}", at.elapsed());
    assert!(!h.is_over_within(Duration::from_millis(500)), "a late reader would send what the person had");
    // The person says it again, and now it is read.
    assert!(h.replace(text("again"), far(), Duration::from_secs(1)));
    let reader = std::thread::spawn(another_process_reads);
    let r = wait_for_the_program(&h, &text("again"), true, last_call, || None);
    reader.join().expect("reader");
    // `Some(false)` on a machine without a free processor.
    assert!(matches!(r, Ok(Some(_))), "{r:?}");
    assert!(matches!(h.held().before_the_key, Before::TheTarget(ago) if ago >= Duration::from_millis(800)), "{:?}", h.held());
    h.leave(GiveBack::Now);
    assert!(h.is_over_within(Duration::from_secs(3)));
    assert_eq!(on_it().as_deref(), Some("mine"));
}
