use super::*;
use std::collections::{HashMap, HashSet};

/// In-memory fake clipboard that records the open/empty/set call ordering
/// so the round-trip (save → replace → restore) is provable headless.
#[derive(Default)]
pub(crate) struct FakeClip {
    pub(crate) store: HashMap<u32, Vec<u8>>,
    /// Formats that enumerate but refuse to be read — the GDI-handle class
    /// behind the Win32-error-6 failures (CF_BITMAP & friends).
    pub(crate) unreadable: HashSet<u32>,
    pub(crate) arena: Vec<Vec<u8>>,
    pub(crate) is_open: bool,
    pub(crate) log: Vec<String>,
}

impl ClipboardApi for FakeClip {
    type Handle = usize;

    fn open(&mut self) -> Result<(), u32> {
        self.is_open = true;
        self.log.push("open".into());
        Ok(())
    }
    fn close(&mut self) -> Result<(), u32> {
        self.is_open = false;
        self.log.push("close".into());
        Ok(())
    }
    fn empty(&mut self) -> Result<(), u32> {
        self.store.clear();
        self.log.push("empty".into());
        Ok(())
    }
    fn enum_next(&mut self, previous: u32) -> Result<Option<u32>, u32> {
        let mut keys: Vec<u32> = self.store.keys().chain(&self.unreadable).copied().collect();
        keys.sort_unstable();
        Ok(keys.into_iter().find(|&k| k > previous))
    }
    fn read(&mut self, format: u32) -> Result<Vec<u8>, u32> {
        if self.unreadable.contains(&format) {
            return Err(6); // ERROR_INVALID_HANDLE — the real failure signature
        }
        self.store.get(&format).cloned().ok_or(0)
    }
    fn allocate(&mut self, size: usize) -> Result<Self::Handle, u32> {
        self.arena.push(vec![0u8; size]);
        Ok(self.arena.len() - 1)
    }
    fn write(&mut self, handle: Self::Handle, bytes: &[u8]) -> Result<(), u32> {
        self.arena[handle] = bytes.to_vec();
        Ok(())
    }
    fn set(&mut self, format: u32, handle: Self::Handle) -> Result<(), u32> {
        let bytes = self.arena[handle].clone();
        self.store.insert(format, bytes);
        self.log.push(format!("set:{format}"));
        Ok(())
    }
    fn free(&mut self, _handle: Self::Handle) {}
}

#[test]
fn an_unreadable_format_is_skipped_and_named_never_fatal() {
    // v0.2.10 (Win32 error: 6): a clipboard holding a GDI-handle format
    // (CF_BITMAP = 2) used to fail the WHOLE snapshot, and with it every
    // image paste, before the paste was even attempted.
    let mut clip = FakeClip::default();
    clip.store.insert(1, b"user text".to_vec());
    clip.unreadable.insert(2); // enumerates, then errors at read — the real signature
    clip.store.insert(13, vec![0xDE, 0xAD]);

    let snap = save_with(&mut clip).expect("an unreadable format must not fail the save");
    assert_eq!(snap.formats.len(), 2, "every readable format is still kept");
    assert_eq!(snap.skipped, vec![2], "the unreadable one is named, in order");

    // The restore brings back what was readable; the skipped format is
    // gone — the trade the module header states out loud.
    replace_with(&mut clip, snap.formats).expect("restore");
    assert_eq!(clip.store.get(&1).unwrap(), b"user text");
    assert_eq!(clip.store.get(&13).unwrap(), &vec![0xDE, 0xAD]);
}

/// 🔴 THE SHAPE A REAL WINDOWS CLIPBOARD PRESENTS WHEN IT HOLDS A PICTURE,
/// measured 2026-08-26 on the Windows lead box with raw `EnumClipboardFormats`:
/// CF_BITMAP errors at read, and the OS-synthesised CF_DIB / CF_DIBV5 sit
/// right beside it as plain HGLOBALs. The picture therefore SURVIVES, and
/// `unrecoverable()` must say so — otherwise a 「we lost your clipboard」
/// notice fires on every screenshot, about a loss that did not happen.
#[test]
fn a_bitmap_is_skipped_but_not_lost_the_dib_carries_it() {
    let mut clip = FakeClip::default();
    clip.unreadable.insert(2); // CF_BITMAP — GlobalSize err 6
    clip.store.insert(8, vec![0x28, 0x00]); // CF_DIB — 308 bytes on the real box
    clip.store.insert(17, vec![0x7C, 0x00]); // CF_DIBV5

    let snap = save_with(&mut clip).expect("save");
    assert_eq!(snap.skipped, vec![2], "the handle form is still reported as skipped");
    assert!(
        snap.unrecoverable().is_empty(),
        "a sibling of the same synthesis family was captured, so nothing was lost"
    );
}

/// The other direction, so the family logic cannot pass by answering
/// 「nothing is ever lost」: a metafile has no HGLOBAL sibling to fall back
/// on, and CF_PALETTE has no family at all.
#[test]
fn a_metafile_and_a_palette_really_are_lost() {
    let mut clip = FakeClip::default();
    clip.store.insert(1, b"user text".to_vec());
    clip.unreadable.insert(3); // CF_METAFILEPICT
    clip.unreadable.insert(14); // CF_ENHMETAFILE — same family, also a handle
    clip.unreadable.insert(9); // CF_PALETTE — no family

    let snap = save_with(&mut clip).expect("save");
    let mut lost = snap.unrecoverable();
    lost.sort_unstable();
    assert_eq!(lost, vec![3, 9, 14], "every one of these is content the user will not get back");
}

/// A bitmap whose DIB is ALSO unreadable is a genuine loss — the family
/// rule must key on what was CAPTURED, not on the family existing.
#[test]
fn a_bitmap_with_no_readable_sibling_is_lost() {
    let mut clip = FakeClip::default();
    clip.unreadable.insert(2);
    clip.unreadable.insert(8);
    let snap = save_with(&mut clip).expect("save");
    let mut lost = snap.unrecoverable();
    lost.sort_unstable();
    assert_eq!(
        lost,
        vec![2, 8],
        "the family exists, but nothing from it was captured — that is a loss"
    );
}

#[test]
fn save_then_restore_is_byte_identical() {
    let mut clip = FakeClip::default();
    clip.store.insert(1, b"user text".to_vec());
    clip.store.insert(13, vec![0xDE, 0xAD]);

    let snap = save_with(&mut clip).expect("save");
    assert_eq!(snap.formats.len(), 2);

    // Overwrite with something else, then restore the snapshot.
    replace_with(&mut clip, vec![(1, b"injected".to_vec())]).expect("replace");
    assert_eq!(clip.store.get(&1).unwrap(), b"injected");

    replace_with(&mut clip, snap.formats).expect("restore");
    assert_eq!(clip.store.get(&1).unwrap(), b"user text");
    assert_eq!(clip.store.get(&13).unwrap(), &vec![0xDE, 0xAD]);
}

/// RV-38: the memory-safety gate itself. `read` hands its argument to
/// `GlobalSize`, and for a handle-typed format that call kills the process
/// with STATUS_HEAP_CORRUPTION — so the ONLY thing standing between the
/// user's clipboard and a silent process death is this predicate being
/// right about which ids are HGLOBALs of bytes.
///
/// It is a pure function on purpose: the crash it prevents is only
/// reproducible when a picture happens to be on the real clipboard, and a
/// guarantee that can only be tested when the weather is right is not a
/// guarantee. Formats are spelled as literals here deliberately — restating
/// the Winuser.h numbers is the point; importing the same constant the
/// implementation uses would only prove it equals itself.
#[cfg(target_os = "windows")]
#[test]
fn handle_typed_formats_never_reach_the_hglobal_api() {
    for gdi in [
        2u32,   // CF_BITMAP — the one that actually killed us
        3,      // CF_METAFILEPICT
        9,      // CF_PALETTE
        14,     // CF_ENHMETAFILE
        0x0080, // CF_OWNERDISPLAY
        0x0082, // CF_DSPBITMAP
        0x0083, // CF_DSPMETAFILEPICT
        0x008E, // CF_DSPENHMETAFILE
        0x0200, 0x0250, 0x02FF, // CF_PRIVATEFIRST..=CF_PRIVATELAST
        0x0300, 0x0350, 0x03FF, // CF_GDIOBJFIRST..=CF_GDIOBJLAST
    ] {
        assert!(
            !is_hglobal_bytes_format(gdi),
            "format {gdi:#06X} is handle-typed; GlobalSize on it can fail-fast the process"
        );
    }
    for bytes in [
        1u32,   // CF_TEXT
        4,      // CF_SYLK
        5,      // CF_DIF
        6,      // CF_TIFF
        7,      // CF_OEMTEXT
        8,      // CF_DIB — the format the image path itself writes
        10,     // CF_PENDATA
        11,     // CF_RIFF
        12,     // CF_WAVE
        13,     // CF_UNICODETEXT — the format the text path writes
        15,     // CF_HDROP
        16,     // CF_LOCALE
        17,     // CF_DIBV5
        0x0081, // CF_DSPTEXT
        0x01FF, // just below CF_PRIVATEFIRST
        0x0400, // just above CF_GDIOBJLAST
        0xC0F1, // a registered format (RegisterClipboardFormat range)
    ] {
        assert!(
            is_hglobal_bytes_format(bytes),
            "format {bytes:#06X} is an HGLOBAL of bytes and must still round-trip"
        );
    }
}

#[test]
fn replace_empties_before_setting() {
    let mut clip = FakeClip::default();
    clip.store.insert(1, b"old".to_vec());
    replace_with(&mut clip, vec![(1, b"new".to_vec())]).expect("replace");
    let empty_idx = clip.log.iter().position(|s| s == "empty").unwrap();
    let set_idx = clip.log.iter().position(|s| s == "set:1").unwrap();
    assert!(empty_idx < set_idx, "EmptyClipboard must precede SetClipboardData");
}

/// Something else was copied between our look and the opening: it stays.
#[test]
fn what_was_copied_meanwhile_is_not_overwritten() {
    let mut clip = FakeClip::default();
    clip.store.insert(13, b"copied just now".to_vec());
    assert!(!replace_if(&mut clip, vec![(13, b"old".to_vec())], &|| false).expect("no error"));
    assert_eq!(clip.store.get(&13).unwrap(), b"copied just now");
    assert_eq!(clip.log, vec!["open", "close"]);
}

/// The real clipboard is one for the whole test program.
#[cfg(target_os = "windows")]
pub(crate) static ONE_CLIPBOARD: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// NR-390: Windows lets a program without a window open a clipboard that
/// somebody else without one has open, and the first one's work breaks off in
/// the middle. With a window it does not.
#[cfg(target_os = "windows")]
#[test]
fn nobody_opens_the_clipboard_while_we_have_it() {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::DataExchange::{CloseClipboard, OpenClipboard};
    let _one = ONE_CLIPBOARD.lock().unwrap_or_else(|p| p.into_inner());
    // Another program that opens it the old way, without a window.
    let other = || {
        std::thread::spawn(|| unsafe {
            OpenClipboard(HWND::default()).is_ok_and(|()| CloseClipboard().is_ok())
        })
        .join()
        .expect("thread")
    };
    let mut ours = WinClipboardApi::default();
    ours.open().expect("open");
    let while_open = other();
    ours.close().expect("close: it was still ours");
    assert!(!while_open, "it was opened under our hands");
    // Something that watches the clipboard may have it for a moment.
    let free = (0..100).any(|_| {
        other() || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            false
        }
    });
    assert!(free, "and afterwards anybody can");
}

/// The two threads of FlowMic that meet here: a paste saves and gives back the
/// person's clipboard on the socket's thread, and the capsule's copy button
/// (`shell/clipboard_copy.rs`, `shell/clipboard_image.rs`) writes to it on
/// another, outside the injection gate. With a screenshot there, reading takes
/// long enough to be hit.
#[cfg(target_os = "windows")]
#[test]
fn a_copy_during_a_save_leaves_both_whole() {
    let _one = ONE_CLIPBOARD.lock().unwrap_or_else(|p| p.into_inner());
    let mut dib = vec![7u8; 40 + 1920 * 1080 * 4];
    // BITMAPINFOHEADER: size 40, 1920 x 1080, 1 plane, 32 bits, BI_RGB.
    dib[..40].fill(0);
    dib[..16].copy_from_slice(&[40, 0, 0, 0, 128, 7, 0, 0, 0x38, 4, 0, 0, 1, 0, 32, 0]);
    let word: Vec<u8> = "copied\0".encode_utf16().flat_map(u16::to_le_bytes).collect();
    for round in 0..20u64 {
        write_clipboard_formats(vec![(8, dib.clone())]).expect("the screenshot");
        let word = word.clone();
        let button = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_micros(round * 200));
            write_clipboard_formats(vec![(13, word)])
        });
        let saved = save_clipboard();
        button.join().expect("thread").expect("the copy button wrote it");
        let saved = saved.expect("the save").formats;
        let of = |f: u32| saved.iter().find(|(g, _)| *g == f).map(|(_, b)| b.len());
        assert!(
            of(8).is_some_and(|n| n >= dib.len()) || of(13).is_some_and(|n| n >= 14),
            "round {round}: neither the screenshot nor the copied word: {:?}",
            saved.iter().map(|(f, b)| (*f, b.len())).collect::<Vec<_>>()
        );
        let now = save_clipboard().expect("afterwards").formats;
        assert!(now.iter().any(|(f, b)| *f == 13 && b.starts_with(b"c\0o\0p\0")), "round {round}");
    }
}

/// Every place in the product that opens the clipboard, named: each with a
/// window of its own (`HWND::default()` or a null pointer there is NR-390). It
/// looks for the bare name, so an import under another name is found too, and
/// for the line that makes the window. That the window is really there is what
/// `nobody_opens_the_clipboard_while_we_have_it` proves, on Windows only.
#[test]
fn the_clipboard_is_opened_only_with_a_window() {
    fn rs_files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).expect("source folder") {
            let p = e.expect("entry").path();
            if p.is_dir() {
                rs_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut all = Vec::new();
    rs_files(&src, &mut all);
    let mut found = Vec::new();
    for p in all {
        let name = p.strip_prefix(&src).expect("under src").to_string_lossy().replace('\\', "/");
        if name.ends_with("_tests.rs") {
            continue;
        }
        let text = std::fs::read_to_string(&p).expect("utf-8");
        for line in text.lines().map(str::trim).filter(|l| !l.starts_with("//")) {
            // The name in quotes is a word in a log line, and asking who has it open opens nothing.
            let line = line.replace("\"OpenClipboard\"", "").replace("GetOpenClipboardWindow", "");
            let named = ["OpenClipboard", "OleSetClipboard", "self.make_window()"];
            if named.iter().any(|w| line.contains(w)) {
                found.push(format!("{name}: {line}"));
            }
        }
    }
    found.sort();
    assert_eq!(
        found,
        [
            "inject/clipboard_owner.rs: OpenClipboard, SetClipboardData,",
            "inject/clipboard_owner.rs: match OpenClipboard(hwnd) {",
            "inject/clipboard_snapshot.rs: match unsafe { OpenClipboard(self.window) } {",
            "inject/clipboard_snapshot.rs: self.make_window()?;",
            "inject/clipboard_snapshot.rs: use windows::Win32::System::DataExchange::OpenClipboard;",
        ],
        "open it with a window of its own, and name the place here"
    );
}
