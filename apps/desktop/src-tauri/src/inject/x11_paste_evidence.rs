// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §14 (Linux V1, text/keys row; DL-1 addendum)
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md G-28
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// What an X11 paste may claim after its keys were pressed, decided from who
// asked us for the pasted text. Pure and compiled on every platform, like
// `x11_paste_chord.rs`; the X reads that feed it are in
// `inject/linux/requestor.rs` and `inject/linux/paste.rs`.
//
// An X11 paste is a pull: the target, on our key, asks the selection owner
// (us) for the text. If nobody but ourselves or a clipboard manager asked for
// the text during the whole hold, the target did not paste it — xterm and the
// VS Code terminal panel given Ctrl+V, a GNOME Terminal that ignored its key.
// Reporting `injected` then is the false-success red line, so the answer is
// `INJECT_SUBMISSION_UNCERTAIN`. A read is still not a landing receipt: a
// bridge (VM agent, remote desktop) we cannot recognise can ask too, which is
// why only a read from the target's own X client may shorten the hold.

use std::time::Duration;

/// Who asked us for the pasted text, as far as the X server lets us tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Requestor {
    /// A window of the same X client as the paste target.
    Target,
    /// One of our own selection-owner windows, or a window of this process.
    Ourselves,
    /// A client recognised as a clipboard manager: it owns the ICCCM
    /// `CLIPBOARD_MANAGER` selection or names itself as one
    /// ([`is_clipboard_manager_name`]). Managers copy every new owner's text.
    ClipboardManager,
    /// Any other client. Counted for the verdict (it may be the real paste,
    /// e.g. a toolkit that reads through a helper process), never for the hold.
    Other,
}

/// Did anybody who could be the paste read the text after the keys?
/// `reads` are the requestors of content reads that arrived after the keys.
pub fn some_paste_read(reads: &[Requestor]) -> bool {
    reads
        .iter()
        .any(|r| matches!(r, Requestor::Target | Requestor::Other))
}

/// After the target's own client has been fully served, how long the hold
/// still keeps our text on the selection before it may end (NR-126). Covers a
/// second read by the same paste. Measured 2026-12-16 (Xvfb, load average
/// ~45): each target made exactly one text read per paste; the last request
/// that followed it came 0 ms after (xterm 390, a GTK 3 TextView) and 8 ms
/// after (VS Code 1.151.0 editor: three TARGETS). 150 ms is ~19x that tail.
pub const TARGET_READ_MARGIN_MS: u64 = 150;

/// May the post-key hold end now? `since_keys` is the time since the paste
/// keys; `target_served_for` how long ago the target's own client finished
/// reading the text through a toolkit that reads when it pastes
/// ([`read_ends_hold_early`]); `None` while it has not.
///
/// The restore that follows the hold is what the 2026-08-22 P0 was about: a
/// target that reads AFTER the restore pastes the user's old clipboard. Such
/// a read answered in full is the target having taken our text; the margin
/// covers it asking again. Anything else (a manager, a bridge, a toolkit that
/// reads ahead, no read) keeps the full hold.
pub fn hold_may_end(since_keys: Duration, hold: Duration, target_served_for: Option<Duration>) -> bool {
    since_keys >= hold
        || target_served_for.is_some_and(|d| d >= Duration::from_millis(TARGET_READ_MARGIN_MS))
}

/// May a complete read by the target's own client end the hold early?
/// `property` names the property the reader had us write into; its
/// toolkit's selection code picks it. Only toolkits whose X client reads when
/// it pastes, measured 2026-12-16 under Xvfb + openbox with the target busy:
/// GTK 3 (`GDK_SELECTION`: event loop blocked 1600 ms, first read at
/// 1599 ms), which includes Firefox 162 (multi-process, its parent reads
/// through GTK: content process blocked 1200 or 2000 ms on the Ctrl+V
/// keydown, no read until 2-30 ms after it was free, our text 30 of 30 with
/// idle), and Xt/xterm (`_XT_SELECTION_<n>`: X client stopped across the
/// keys, one read on resume, 5 of 5). Chromium and Electron read through
/// `CHROME_SELECTION` from the browser process, not the renderer that pastes:
/// renderer blocked 1200 or 2000 ms on the Ctrl+V keydown, the browser read
/// the text 3-19 ms after the keys, the hold ended 150 ms later and the
/// renderer pasted the user's old clipboard, 20 of 20 (native test
/// `linux_paste_busy_chromium_renderer_pastes_our_text`). Any other or
/// unknown toolkit keeps the full hold.
pub fn read_ends_hold_early(property: &str) -> bool {
    property == "GDK_SELECTION"
        || property
            .strip_prefix("_XT_SELECTION_")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Clipboard managers that do not own `CLIPBOARD_MANAGER`, by WM_CLASS half
/// or executable basename (exact, case-insensitive). [documented names, not
/// measured here] The falsifier: one of them on a paste that did not land,
/// reported `injected`.
const CLIPBOARD_MANAGERS: &[&str] = &[
    "gsd-clipboard",
    "clipit",
    "parcellite",
    "diodon",
    "copyq",
    "xfce4-clipman",
    "klipper",
    "gpaste-daemon",
    "greenclip",
    "clipmenud",
    "clipster",
    "xclipboard",
    "glipper",
];

/// Is this WM_CLASS half or executable name a known clipboard manager?
pub fn is_clipboard_manager_name(name: &str) -> bool {
    let name = name.strip_suffix(" (deleted)").unwrap_or(name);
    !name.is_empty() && CLIPBOARD_MANAGERS.iter().any(|m| name.eq_ignore_ascii_case(m))
}

#[cfg(test)]
#[path = "x11_paste_evidence_tests.rs"]
mod tests;
