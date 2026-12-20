// Tests for `inject/x11_paste_evidence.rs`. Pure; the X wiring is proven by the
// ignored native tests in `inject/linux/terminal_paste_tests.rs`.
use super::*;
use std::time::Duration;

#[test]
fn no_read_or_only_our_own_and_managers_reads_is_not_a_paste() {
    use Requestor::*;
    assert!(!some_paste_read(&[]));
    assert!(!some_paste_read(&[Ourselves]));
    assert!(!some_paste_read(&[ClipboardManager, Ourselves, ClipboardManager]));
}

#[test]
fn a_read_by_the_target_or_an_unrecognised_client_counts() {
    use Requestor::*;
    assert!(some_paste_read(&[Target]));
    assert!(some_paste_read(&[ClipboardManager, Other]));
}

#[test]
fn clipboard_managers_match_exactly_and_ignore_case() {
    for name in ["gsd-clipboard", "CopyQ", "Klipper", "xfce4-clipman", "parcellite (deleted)"] {
        assert!(is_clipboard_manager_name(name), "{name}");
    }
    for name in ["", "copy", "gnome-terminal-server", "code", "xterm", "klipperx"] {
        assert!(!is_clipboard_manager_name(name), "{name}");
    }
}

#[test]
fn the_hold_ends_early_only_after_the_target_was_served_plus_the_margin() {
    let hold = Duration::from_millis(2500);
    let ms = Duration::from_millis;
    // Nobody from the target's client read: the full hold, whatever else read.
    assert!(!hold_may_end(ms(2499), hold, None));
    assert!(hold_may_end(ms(2500), hold, None));
    // Served: not before the margin has passed, then at once.
    assert!(!hold_may_end(ms(40), hold, Some(ms(0))));
    assert!(!hold_may_end(ms(40), hold, Some(ms(TARGET_READ_MARGIN_MS - 1))));
    assert!(hold_may_end(ms(40), hold, Some(ms(TARGET_READ_MARGIN_MS))));
}

#[test]
fn only_toolkits_that_read_when_they_paste_end_the_hold_early() {
    for property in ["GDK_SELECTION", "_XT_SELECTION_0", "_XT_SELECTION_12"] {
        assert!(read_ends_hold_early(property), "{property}");
    }
    // Chromium and Electron read ahead from the browser process (DL-2); the
    // rest are not measured; a requestor without a property names the target.
    for property in ["CHROME_SELECTION", "_QT_SELECTION", "UTF8_STRING", "", "_XT_SELECTION_", "_XT_SELECTION_x", "gdk_selection"] {
        assert!(!read_ends_hold_early(property), "{property}");
    }
}
