use std::cell::Cell;
use std::collections::HashMap;

use super::*;
use crate::inject::clipboard_snapshot::tests::FakeClip;

fn name(f: u32) -> String {
    match f {
        100 => "HTML Format".into(),
        101 => "Rich Text Format".into(),
        102 => "Star Object".into(),
        103 => "PNG".into(),
        200 => NOT_KEPT[0].into(),
        201 => NOT_KEPT[1].into(),
        202 => NOT_KEPT[2].into(),
        203 => NOT_KEPT[3].into(),
        204 => GAVE_BACK.into(),
        f => format!("format {f}"),
    }
}

fn id(n: &str) -> u32 {
    (200..=204).find(|f| name(*f) == n).expect("a mark")
}

fn clip(formats: &[u32]) -> FakeClip {
    let store: HashMap<u32, Vec<u8>> = formats.iter().map(|f| (*f, if *f >= 200 { vec![0; 4] } else { vec![*f as u8] })).collect();
    FakeClip { store, ..Default::default() }
}

/// Reads with a clock on which every format costs `each`: the time is asked for once after each.
fn read(mut c: FakeClip, each: u64) -> (Person, Vec<String>) {
    let now = Cell::new(0);
    let spent = || {
        now.set(now.get() + each);
        Duration::from_millis(now.get())
    };
    read_open(&mut c, &name, &spent, READ_FOR).expect("read")
}

fn ids(p: &Person) -> Vec<u32> {
    p.formats.iter().map(|f| f.0).collect()
}

#[test]
fn with_time_enough_everything_is_kept_in_the_order_of_its_program() {
    let (p, left_out) = read(clip(&[1, 8, 13, 15, 100, 101, 102, 103]), 0);
    assert_eq!(ids(&p), vec![1, 8, 13, 15, 100, 101, 102, 103]);
    assert!(left_out.is_empty() && !p.lost && !p.secret);
}

/// A table whose program needs 400 ms for each format: the text and its formatted forms, and then
/// nothing more is asked for. Without the clock all eight would be (12 formats of 1 s took 12.0 s
/// with the old save, `slow_paste_probe save 12 1000`).
#[test]
fn a_slow_program_costs_a_second_and_the_best_is_kept() {
    let (p, left_out) = read(clip(&[1, 8, 13, 15, 100, 101, 102, 103]), 400);
    assert_eq!(ids(&p), vec![13, 100, 101]);
    assert_eq!(left_out.len(), 5);
    assert!(!p.lost, "the text is there");
}

/// However slow the first one was, it was asked for: there is always something.
#[test]
fn the_best_format_is_read_whatever_the_clock_says() {
    let (p, _) = read(clip(&[8, 13]), 5_000);
    assert_eq!(ids(&p), vec![13]);
}

/// Only a picture on the clipboard: its plain form is the content, not a by-product.
#[test]
fn a_copied_picture_comes_before_what_its_program_knows() {
    let (p, _) = read(clip(&[8, 17, 102, 103]), 1_000);
    assert_eq!(ids(&p), vec![8]);
    assert!(!p.lost);
}

#[test]
fn what_cannot_be_read_is_named_and_a_lost_content_is_said() {
    let mut c = clip(&[102]);
    c.unreadable.insert(13);
    let (p, left_out) = read(c, 0);
    assert_eq!((ids(&p), left_out), (vec![102], vec!["format 13 (not handed over)".to_string()]));
    assert!(p.lost, "the text was the content");
    // Nothing there at all is not a loss.
    let (empty, _) = read(clip(&[]), 0);
    assert_eq!(empty, Person::default());
    assert!(empty.with_marks(&id).is_empty(), "an empty clipboard goes back empty");
}

#[test]
fn a_password_is_known_by_its_marks() {
    for marks in [&[13, 200][..], &[13, 201], &[13, 202], &[13, 200, 201, 202, 203]] {
        assert!(read(clip(marks), 0).0.secret, "{marks:?}");
        // The marks are read although the time is over.
        assert!(read(clip(marks), 5_000).0.secret, "{marks:?}, late");
    }
    assert!(!read(clip(&[13]), 0).0.secret);
    assert!(!read(clip(&[13, 203]), 0).0.secret, "only: not to other devices");
    let mut yes = clip(&[13, 202]);
    yes.store.insert(202, vec![1, 0, 0, 0]);
    assert!(!read(yes, 0).0.secret, "its program allows the history");
}

#[test]
fn a_password_that_was_away_too_long_does_not_come_back() {
    let (secret, plain) = (read(clip(&[13, 200]), 0).0, read(clip(&[13]), 0).0);
    assert!(!secret.too_late(Duration::from_millis(1_900)) && secret.too_late(Duration::from_millis(2_100)));
    assert!(!plain.too_late(Duration::from_secs(60)));
}

/// What we gave back carries the marks of a password. It must not be taken for one the next time,
/// and a password must not be excused.
#[test]
fn what_we_gave_back_is_not_a_password_and_a_password_stays_one() {
    let plain = read(clip(&[13]), 0).0.with_marks(&id);
    assert_eq!(plain.iter().map(|f| f.0).collect::<Vec<_>>(), vec![13, 200, 201, 202, 203, 204]);
    let again = FakeClip { store: plain.into_iter().collect(), ..Default::default() };
    assert!(!read(again, 0).0.secret);
    let secret = read(clip(&[13, 200]), 0).0.with_marks(&id);
    let again = FakeClip { store: secret.into_iter().collect(), ..Default::default() };
    assert!(read(again, 0).0.secret);
}
