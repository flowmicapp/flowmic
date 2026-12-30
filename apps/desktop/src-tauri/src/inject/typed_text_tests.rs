//! A box that loses keys, as the new Notepad does (NR-396).

use std::sync::{Arc, Mutex};

use super::*;
use crate::inject::app_learning::AppLearningStore;
use crate::inject::paste_rules::{CLIPBOARD_FREE_WITHIN, TEXT_ANSWERED_WITHIN};
use crate::inject::pipeline::InjectOutcome;
use crate::inject::sendinput_outcome::map_sendinput_outcome;

/// A program that needs 5 ms for a key and keeps 8 of them waiting; every further one is lost.
#[derive(Default)]
struct Slow {
    value: Vec<u16>,
    waiting_us: u64,
    /// Every key that was sent to it, lost ones included.
    sent: usize,
}

impl Slow {
    const KEY_US: u64 = 5_000;
    fn key(&mut self, unit: u16) {
        self.sent += 1;
        if self.waiting_us < 8 * Self::KEY_US {
            self.waiting_us += Self::KEY_US;
            self.value.push(unit);
        }
    }
}

struct Desk(Arc<Mutex<Slow>>);

impl Desk {
    fn with(value: &str) -> Self {
        Desk(Arc::new(Mutex::new(Slow { value: value.encode_utf16().collect(), ..Slow::default() })))
    }
    fn client(&self) -> SendInputClient {
        let (k, b, p) = (self.0.clone(), self.0.clone(), self.0.clone());
        SendInputClient::with_fakes(
            move |units| {
                units.iter().for_each(|u| k.lock().unwrap().key(*u));
                Ok(units.len())
            },
            move |_| {
                b.lock().unwrap().key(u16::from(b'\r'));
                Ok(1)
            },
        )
        .with_pause(move |_, for_so_long| {
            let mut s = p.lock().unwrap();
            s.waiting_us = s.waiting_us.saturating_sub(for_so_long.as_micros() as u64);
            Ok(())
        })
    }
    fn text(&self) -> String {
        String::from_utf16_lossy(&self.0.lock().unwrap().value)
    }
    /// What the box tells whoever reads it. `element` is its name in this test alone: which boxes
    /// have shown a text is remembered for the whole process.
    fn reading(&self, element: i32) -> impl FnMut() -> Option<FocusReading> {
        let s = self.0.clone();
        move || {
            let mut s = s.lock().unwrap();
            // A look takes 20 ms, and the program goes on meanwhile.
            s.waiting_us = s.waiting_us.saturating_sub(20_000);
            Some(FocusReading { element: vec![396, element], value: String::from_utf16_lossy(&s.value), kind: None })
        }
    }
}

const QUICK: Waits = Waits { settled: Duration::from_millis(30), longest: Duration::from_millis(80), between: Duration::from_millis(5), first: Duration::from_millis(60), next: Duration::from_millis(100), space: Duration::from_millis(40) };
const LUNCH: &str = "Thanks, I'll call you after lunch.";

/// Enough for every text here, reckoned as for the slowest box.
fn soon() -> Instant {
    Instant::now() + Duration::from_secs(60)
}

fn told(r: Result<usize, InjectError>, store: &AppLearningStore) -> InjectOutcome {
    map_sendinput_outcome(r, Some("Notepad"), store)
}

const UNCERTAIN: Option<&str> = Some(crate::error_codes::INJECT_SUBMISSION_UNCERTAIN);

/// The repair of the speed: red with `Pace::AT_ONCE`, which is what 0.5.9 did.
#[test]
fn a_box_that_loses_keys_gets_the_whole_text() {
    for text in [LUNCH, "two lines\nand a \u{1F600} pair of them, longer than the box can keep waiting"] {
        let desk = Desk::with("before. ");
        let out = type_and_look(&desk.client(), text, Some("Notepad"), (0, Kind::Other), &mut desk.reading(1), QUICK, soon());
        assert_eq!(desk.text(), format!("before. {}", text.replace('\n', "\r")));
        let out = told(out, &AppLearningStore::new());
        assert!(out.ok && out.error_code.is_none(), "{out:?}");
    }
}

/// The new Notepad on a slow PC (2026-12-23): it gets to a key late, and then the key has the letter
/// of a later one. No pause helped (10 and 50 ms); only the next key has to wait for the last.
struct Late {
    value: String,
    keys: usize,
    letter: char,
    /// It has got to so many of a key's 130 ms.
    ms: u64,
}

impl Late {
    fn wait(&mut self, ms: u64) {
        self.ms += ms;
        while self.keys > 0 && self.ms >= 130 {
            self.ms -= 130;
            self.keys -= 1;
            self.value.push(self.letter);
        }
        if self.keys == 0 {
            self.ms = 0;
        }
    }
}

/// (what is in the box in the end, what is told). A look at the box takes 20 ms.
fn into_a_late_one(text: &str, element: i32, follow: bool) -> (String, InjectOutcome) {
    let box_ = Arc::new(Mutex::new(Late { value: String::new(), keys: 0, letter: ' ', ms: 0 }));
    let (k, p, r) = (box_.clone(), box_.clone(), box_.clone());
    let client = SendInputClient::with_fakes(
        move |units| {
            let mut b = k.lock().unwrap();
            b.keys += 1;
            b.letter = String::from_utf16_lossy(units).chars().next().unwrap();
            Ok(units.len())
        },
        |_| Ok(1),
    )
    .with_pause(move |_, d| {
        p.lock().unwrap().wait(d.as_millis() as u64);
        Ok(())
    });
    let mut read = || {
        let mut b = r.lock().unwrap();
        b.wait(20);
        Some(FocusReading { element: vec![396, element], value: b.value.clone(), kind: None })
    };
    let out = if follow {
        // A key takes seven looks, 5 ms of real time each: far less than any of these. They are
        // real time too, and only a letter that never comes waits them out: 400 ms was once less
        // than this thread stood still beside a full check (2026-12-28).
        let long = Duration::from_secs(5);
        let waits = Waits { settled: long, longest: long * 8, first: long, next: long, space: long, ..QUICK };
        type_and_look(&client, text, None, (0, Kind::Other), &mut read, waits, soon())
    } else {
        client.with_pace(Pace { units: 1, pause: Duration::from_millis(50) }).type_text_for_app(text, None)
    };
    read();
    (0..200).for_each(|_| drop(read()));
    let value = box_.lock().unwrap().value.clone();
    (value, told(out, &AppLearningStore::new()))
}

#[test]
fn a_box_that_is_late_gets_the_whole_text_because_each_letter_waits_for_the_last() {
    let (came, out) = into_a_late_one(LUNCH, 10, true);
    assert_eq!((came.as_str(), out.ok), (LUNCH, true), "{out:?}");
    let (came, _) = into_a_late_one(LUNCH, 11, false);
    assert_ne!(came, LUNCH, "the box of this test is one that a pause of 50 ms does not help");
}

/// Slow with its first space, and it keeps two keys waiting; every further one is lost. In the
/// Notepad of 2026-12-23 one text of 20 came as "Thanks, 'll call you after lunch.".
#[test]
fn a_space_that_comes_late_is_still_only_a_space() {
    #[derive(Default)]
    struct Box_ { value: String, waiting: Vec<char>, since: Option<Instant>, spaces: usize }
    impl Box_ {
        fn go_on(&mut self) {
            let Some(c) = self.waiting.first().copied() else { return };
            // The first space, and the letter after it, which was sent before the space was seen.
            let needs = match (c, self.spaces) {
                (' ', 0) => 700,
                ('I', _) => 300,
                _ => 15,
            };
            if self.since.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(needs) {
                self.spaces += usize::from(c == ' ');
                self.value.push(self.waiting.remove(0));
                self.since = None;
            }
        }
    }
    let b = Arc::new(Mutex::new(Box_::default()));
    let (k, r) = (b.clone(), b.clone());
    let client = SendInputClient::with_fakes(
        move |units| {
            let mut b = k.lock().unwrap();
            b.go_on();
            if b.waiting.len() < 2 {
                b.waiting.push(String::from_utf16_lossy(units).chars().next().unwrap());
            }
            Ok(units.len())
        },
        |_| Ok(1),
    );
    let mut read = || {
        let mut b = r.lock().unwrap();
        b.go_on();
        Some(FocusReading { element: vec![396, 18], value: b.value.clone(), kind: None })
    };
    let long = Duration::from_secs(2);
    let waits = Waits { settled: long, longest: long * 4, first: long, next: long, space: Duration::from_millis(400), ..QUICK };
    let out = type_and_look(&client, LUNCH, None, (0, Kind::Other), &mut read, waits, soon());
    assert_eq!(b.lock().unwrap().value, LUNCH);
    assert!(out.is_ok(), "{out:?}");
}

/// An editor that corrects a word: typed to the end, not left half done, and not called whole.
#[test]
fn a_box_that_changes_words_gets_the_rest_too() {
    let desk = Desk::with("");
    let mut plain = desk.reading(12);
    let mut read = || plain().map(|r| FocusReading { value: r.value.replace("teh ", "the "), ..r });
    let r = type_and_look(&desk.client(), "teh whole text", None, (0, Kind::Other), &mut read, QUICK, soon());
    assert_eq!(desk.text(), "teh whole text");
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
}

/// It showed the first letters and then nothing more: the rest would land who knows when.
#[test]
fn a_box_that_stops_showing_letters_gets_no_more_of_them() {
    let desk = Desk::with("");
    let mut plain = desk.reading(13);
    let mut read = || plain().map(|r| FocusReading { value: r.value.chars().take(5).collect(), ..r });
    let began = Instant::now();
    let r = type_and_look(&desk.client(), LUNCH, None, (0, Kind::Other), &mut read, QUICK, soon());
    assert_eq!(desk.text(), "Thanks");
    assert!(began.elapsed() < Duration::from_secs(5), "not waited for until the time is over");
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
}

/// Whatever the speed: a text that did not arrive whole is not called sent, and is not typed again.
#[test]
fn a_damaged_text_is_never_called_sent_and_never_typed_twice() {
    let (desk, store) = (Desk::with(""), AppLearningStore::new());
    let out = type_and_look(&desk.client().with_pace(Pace::AT_ONCE), LUNCH, Some("Notepad"), (0, Kind::Other), &mut desk.reading(2), QUICK, soon());
    assert_eq!(desk.text(), "Thanks, ", "the box of this test loses keys");
    let out = told(out, &store);
    assert_eq!((out.ok, out.error_code), (false, UNCERTAIN), "{out:?}");
    assert_eq!(desk.0.lock().unwrap().sent, LUNCH.len());
    assert_eq!(store.preferred_mode_for("Notepad"), None, "says nothing about the app");
}

/// A text that shows no sign of itself in a box that can be read may be anywhere.
#[test]
fn a_box_that_stays_as_it_was_is_no_success() {
    let (desk, other) = (Desk::with(""), Desk::with(""));
    let read = |element| move || Some(FocusReading { element: vec![396, element], value: "as before".into(), kind: None });
    let into = |desk: &Desk, kind, element| type_and_look(&desk.client(), LUNCH, None, (0, kind), &mut read(element), QUICK, soon());
    // The second time it is known to keep silent and not waited for; it still says nothing.
    for _ in 0..2 {
        let r = into(&desk, Kind::Browser, 3);
        assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
    }
    // Any other program: one letter, and the next text is not begun.
    let r = into(&other, Kind::Other, 4);
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
    let r = into(&other, Kind::Other, 4);
    assert!(matches!(r, Err(InjectError::Native(_))), "{r:?}");
    assert_eq!(other.text(), "T");
}

/// The new Notepad before it answers, 2026-12-23: 0 of 20 whole, and 20 times `injected`.
#[test]
fn where_nothing_can_be_read_only_what_was_measured_gets_letters() {
    let desk = Desk::with("");
    let into = |text, app, kind, read: &mut dyn FnMut() -> Option<FocusReading>| type_and_look(&desk.client(), text, app, (0, kind), read, QUICK, soon());
    let r = into(LUNCH, None, Kind::Other, &mut || None);
    assert!(matches!(r, Err(InjectError::Native(_))), "{r:?}");
    // Another computer: not even with a box that can be read.
    let r = into(LUNCH, None, Kind::Far, &mut desk.reading(14));
    assert!(matches!(r, Err(InjectError::Native(_))), "{r:?}");
    assert_eq!(desk.text(), "", "nothing was typed");
    // Edge took all of it 10 times of 10; the page in it may show another computer.
    let r = into(LUNCH, None, Kind::Browser, &mut || None);
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
    assert_eq!(desk.0.lock().unwrap().sent, LUNCH.len());
    // A console is not read at all.
    let mut screen = || -> Option<FocusReading> { panic!("a console was read") };
    assert!(into("git status", Some("cmd"), Kind::Console, &mut screen).is_ok());
    let r = into("\u{4e0b}\u{5348}", Some("cmd"), Kind::Console, &mut screen);
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "an input method may have changed it: {r:?}");
}

/// It answered at first, and not after the last letter: what came of that nobody knows.
#[test]
fn a_box_that_stops_answering_is_no_success() {
    let desk = Desk::with("");
    let mut plain = desk.reading(15);
    let mut read = || plain().filter(|r| r.value.len() < LUNCH.len());
    let r = type_and_look(&desk.client(), LUNCH, None, (0, Kind::Other), &mut read, QUICK, soon());
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
    // The first answer may take a moment.
    let desk = Desk::with("");
    let (mut plain, mut asked) = (desk.reading(16), 0);
    let mut late = || {
        asked += 1;
        if asked < 5 { None } else { plain() }
    };
    // Longer than QUICK's, which a slow machine can spend on the five reads alone.
    let waits = Waits { first: Duration::from_secs(2), ..QUICK };
    assert!(type_and_look(&desk.client(), LUNCH, None, (0, Kind::Other), &mut late, waits, soon()).is_ok());
    assert_eq!(desk.text(), LUNCH);
}

#[test]
fn which_window_is_what() {
    let of = |app, class, title| Kind::of(Some(app), class, title, false);
    assert_eq!(of("msedge", "Chrome_WidgetWin_1", "Notes - Edge"), Kind::Browser);
    assert_eq!(of("chrome", "Chrome_WidgetWin_1", "Notes - Google Chrome"), Kind::Browser);
    // Built on Chromium, and not measured.
    for app in ["Code", "Cursor", "slack", "brave", "vivaldi"] {
        assert_eq!(of(app, "Chrome_WidgetWin_1", "main.rs"), Kind::Other, "{app}");
    }
    assert_eq!(of("WindowsTerminal", "CASCADIA_HOSTING_WINDOW_CLASS", ""), Kind::Console);
    assert_eq!(of("Notepad", "Notepad", "notes"), Kind::Other);
    assert_eq!(of("RustDesk", "FLUTTER_RUNNER_WIN32_WINDOW", ""), Kind::Far);
    // Built on Chromium, and shows another computer all the same.
    assert_eq!(of("chrome", "Chrome_WidgetWin_1", "PC - Chrome Remote Desktop"), Kind::Far);
    assert_eq!(of("AnyDesk", "Chrome_WidgetWin_1", ""), Kind::Far);
    assert_eq!(Kind::of(None, "Chrome_WidgetWin_1", "", true), Kind::Far);
    // The paste asks the same list, with the path of the program.
    assert!(shows_another_computer(Some(r"c:\program files\rustdesk\rustdesk.exe"), "") && !shows_another_computer(Some(r"c:\rustdesk\notepad.exe"), ""));
    let over = [r"c:\program files\rustdesk\rustdesk.exe", "AnyDesk", "mstsc.exe", "notepad.exe"].map(sends_the_clipboard_over);
    assert_eq!(over, [Some(true), Some(false), None, None]);
}

/// What the pause was asked about, and what came of it: the window it was meant for (396) is in
/// front for `looks` looks.
fn with_another_window_after(looks: usize) -> (String, Option<&'static str>) {
    let desk = Desk::with("");
    let n = Arc::new(Mutex::new(0));
    let client = desk.client().with_pause(move |meant, _| {
        assert_eq!(meant, 396);
        *n.lock().unwrap() += 1;
        if *n.lock().unwrap() <= looks { Ok(()) } else { Err(InjectError::TargetChanged("another window".into())) }
    });
    let store = AppLearningStore::new();
    let out = told(type_and_look(&client, LUNCH, Some("Notepad"), (396, Kind::Browser), &mut || None, QUICK, soon()), &store);
    assert_eq!((out.ok, store.preferred_mode_for("Notepad")), (false, None), "{out:?}");
    (desk.text(), out.error_code)
}

/// Half a text in one window and half in the next, or half of it twice, is what must not happen.
#[test]
fn another_window_in_front_ends_it() {
    assert_eq!(with_another_window_after(5), ("Thank".into(), UNCERTAIN));
}

/// The clipboard was waited for up to 5 s, and the person went to another window meanwhile.
#[test]
fn another_window_in_front_before_the_first_letter_gets_none() {
    assert_eq!(with_another_window_after(0), (String::new(), Some(crate::error_codes::INJECT_FOCUS_LOST)));
}

/// Not begun without the time to finish it; and that is no fault of the app.
#[test]
fn a_text_there_is_no_time_for_is_not_begun() {
    let (desk, store) = (Desk::with(""), AppLearningStore::new());
    // 15 s less the 5 s for the clipboard. A box that is waited for: 30 characters are begun, 35
    // are not (the slow Notepad). One that is not: 90 words, and not 120.
    let left = || Instant::now() + TEXT_ANSWERED_WITHIN - CLIPBOARD_FREE_WITHIN;
    assert!(Pace::BOX.time_for(&"word ".repeat(90), false) < TEXT_ANSWERED_WITHIN - CLIPBOARD_FREE_WITHIN);
    assert!(Pace::BOX.time_for(&"word ".repeat(6), true) < TEXT_ANSWERED_WITHIN - CLIPBOARD_FREE_WITHIN);
    let (mut answers, mut silent) = (desk.reading(17), || None);
    let reads: [(&mut dyn FnMut() -> Option<FocusReading>, usize); 2] = [(&mut silent, 120), (&mut answers, 7)];
    for (read, words) in reads {
        let long = "word ".repeat(words);
        let out = told(type_and_look(&desk.client(), &long, Some("Notepad"), (0, Kind::Browser), read, QUICK, left()), &store);
        assert_eq!((desk.text().as_str(), out.error_code), ("", Some(crate::error_codes::INJECT_SENDINPUT_FAIL)));
    }
    assert_eq!(store.preferred_mode_for("Notepad"), None);
}

/// The phone gives up after 20 s: a program that takes its keys slower than reckoned gets no more.
#[test]
fn typing_ends_when_the_answer_is_due() {
    let desk = Desk::with("");
    let client = desk.client().with_pause(|_, _| {
        std::thread::sleep(Duration::from_millis(70));
        Ok(())
    });
    let until = Instant::now() + Pace::BOX.time_for(LUNCH, false) + Duration::from_millis(50);
    let r = type_and_look(&client, LUNCH, None, (0, Kind::Browser), &mut || None, QUICK, until);
    assert!(matches!(r, Err(InjectError::SubmissionUncertain(_))), "{r:?}");
    assert!(Instant::now() < until + Duration::from_secs(1) && desk.text().len() < LUNCH.len());
}

#[test]
fn what_counts_as_the_whole_text() {
    let b = |value: &str| FocusReading { element: vec![396, 9], value: value.into(), kind: None };
    let c = |was: &str, is: &str, text: &str| compare(&b(was), &b(is), text);
    assert_eq!(c("ab", "a one b", " one "), Some(Arrived::Whole), "in the middle");
    assert_eq!(c("", "a\u{a0}b\r\rc", "a b\nc "), Some(Arrived::Whole), "hard spaces, other line ends");
    assert_eq!(c("lunch", "lunch", "lunch"), Some(Arrived::Nothing), "it was there before");
    assert_eq!(c("lunch ", "lunch lun", "lunch"), Some(Arrived::Different));
    assert_eq!(c("", "Thanks, I'll F lunch.", LUNCH), Some(Arrived::Different));
    assert_eq!(compare(&b(""), &FocusReading { element: vec![1], value: LUNCH.into(), kind: None }, LUNCH), None);
}

#[test]
fn pieces_keep_pairs_together_and_lose_nothing() {
    let p = Pace { units: 3, pause: Duration::ZERO };
    let text = "ab\u{1F600}c\u{1F600}\u{1F600}";
    let pieces = p.pieces(text);
    assert_eq!(pieces.concat(), text);
    assert!(pieces.iter().all(|p| p.encode_utf16().count() <= 3), "{pieces:?}");
    assert_eq!(Pace { units: 1, pause: Duration::ZERO }.pieces("\u{1F600}").len(), 1);
    assert_eq!(Pace::AT_ONCE.pieces(text).len(), 1);
}
