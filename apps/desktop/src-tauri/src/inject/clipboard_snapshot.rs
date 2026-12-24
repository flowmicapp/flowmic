// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (Stage 3 clipboard fallback — snapshot
//     → write CF_UNICODETEXT → paste → unconditionally restore the original clipboard)
//
// Win32 clipboard backup and ownership-safe replacement, byte-preserving for
// everything that IS bytes. The `ClipboardApi` trait is the test seam;
// production wires `WinClipboardApi`. Non-Windows definitions keep cross-target
// `cargo check` compiling.
//
// v0.2.10 (owner 2026-07-29, confirmed INJECT_CLIPBOARD_FAIL paste=Win32 error: 6):
// not every clipboard format is an HGLOBAL — CF_BITMAP / CF_METAFILEPICT /
// CF_ENHMETAFILE / CF_PALETTE are GDI handles, and GlobalSize on one fails with
// ERROR_INVALID_HANDLE (6). The old all-or-nothing read let ONE such format
// (a screenshot the user copied earlier) fail the whole snapshot, which failed
// every image paste before the paste was even attempted. A format that cannot
// be read as bytes is now SKIPPED and NAMED on the forensic record; the paste
// proceeds, and the restore brings back everything that was readable. The
// skipped format does not survive the restore — said out loud, never silent.
//
// 🔴 CORRECTED 2026-08-26 (measured, the Windows lead box). The last clause of the
// paragraph above — 「the skipped format does not survive the restore」 — is
// OVERSTATED for the case users actually hit. Raw `EnumClipboardFormats` with a
// bitmap on the clipboard returns CF_BITMAP (2, GlobalSize err 6, skipped) AND
// the synthesised CF_DIB (8, 308 bytes) AND CF_DIBV5 (17, 392 bytes) — both
// HGLOBALs, both captured. The PICTURE is snapshotted and restored; what is
// skipped is one handle form of it, which Windows regenerates from the DIB.
// Original text left in place: it was written from a true observation about
// CF_BITMAP itself, and the repo does not rewrite records.
// What genuinely does not come back: metafiles (CF_METAFILEPICT /
// CF_ENHMETAFILE — every member of that family is a GDI handle) and CF_PALETTE.
// Ask `ClipboardSnapshot::unrecoverable()`, never `skipped`, when the answer
// will be shown to a user.
//
// RV-38 (2026-07-30): that policy was RIGHT and its MECHANISM was fatal. See
// `is_hglobal_bytes_format` — 「GlobalSize on a GDI handle returns an error」 was
// an observation, not a contract, and the other outcome is a dead process.
//
// *** HUMAN-AUDIT SENSITIVE (injection path) ***

#[cfg(any(not(target_os = "linux"), test))]
use crate::inject::sendinput::InjectError;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClipboardSnapshot {
    pub formats: Vec<(u32, Vec<u8>)>,
    /// Formats that were on the clipboard but could not be snapshotted as
    /// bytes (GDI-handle formats such as CF_BITMAP — see the module header).
    ///
    /// 🔴 A FORMAT IN HERE HAS NOT NECESSARILY BEEN LOST. Ask
    /// [`ClipboardSnapshot::unrecoverable`] instead — see its measurement.
    pub skipped: Vec<u32>,
}

/// Windows' documented automatic-conversion families: put ONE member on the
/// clipboard and the OS synthesises the others into the enumeration on demand.
/// Restoring any member therefore restores the content for the whole family.
///
/// Only the families that matter to a snapshot are listed. The text family
/// (CF_TEXT/CF_OEMTEXT/CF_UNICODETEXT) is deliberately absent: every member of
/// it is an HGLOBAL, so none of them is ever skipped and it could not change an
/// answer here.
fn synthesis_family(format: u32) -> Option<&'static [u32]> {
    const BITMAP: &[u32] = &[2, 8, 17]; // CF_BITMAP, CF_DIB, CF_DIBV5
    const METAFILE: &[u32] = &[3, 14]; // CF_METAFILEPICT, CF_ENHMETAFILE
    match format {
        2 | 8 | 17 => Some(BITMAP),
        3 | 14 => Some(METAFILE),
        _ => None,
    }
}

impl ClipboardSnapshot {
    /// The formats whose CONTENT this snapshot genuinely cannot bring back.
    ///
    /// 🔴 WHY THIS IS NOT JUST `skipped` — MEASURED 2026-08-26 on the Windows
    /// lead box, raw `EnumClipboardFormats` with a bitmap on the clipboard:
    /// CF_BITMAP (2) errors at read (GlobalSize err 6) and is skipped, while
    /// the OS-synthesised CF_DIB (8, 308 bytes) and CF_DIBV5 (17, 392 bytes)
    /// sit beside it as plain HGLOBALs and ARE captured. So the picture is
    /// snapshotted and restored already; what is skipped is one HANDLE FORM of
    /// it, which the OS regenerates from the DIB on demand. The module header's
    /// flat 「does not survive the restore」 is corrected there with this reading.
    ///
    /// 🔴 AND THIS DISTINCTION IS THE WHOLE POINT: a user-facing 「we could not
    /// preserve your clipboard」 notice wired to `skipped` would fire on EVERY
    /// injection that happens while an image is on the clipboard, about a loss
    /// that did not occur. This repo has already shipped one warning that fired
    /// 36 times out of 36 because it measured something other than its own name
    /// (`dropped_unrendered`, 2026-08-22). A notice that always fires is not a
    /// notice. Wire the notice to THIS.
    ///
    /// What still genuinely goes: metafiles (CF_METAFILEPICT / CF_ENHMETAFILE —
    /// both members of that family are GDI handles, so neither can be captured)
    /// and CF_PALETTE, which has no family at all.
    pub fn unrecoverable(&self) -> Vec<u32> {
        self.skipped
            .iter()
            .copied()
            .filter(|&fmt| {
                let Some(family) = synthesis_family(fmt) else {
                    return true; // no sibling can stand in for it
                };
                !family.iter().any(|sib| self.formats.iter().any(|(f, _)| f == sib))
            })
            .collect()
    }
}

/// ⚠️ GATED 2026-08-07 (MAC-05): this trait and the two functions below are the
/// WIN32 seam — `open`/`empty`/`EnumClipboardFormats`/HGLOBAL is a Windows shape,
/// and macOS reaches NSPasteboard through `inject/macos/pasteboard.rs` instead. On
/// a macOS build they would otherwise be dead code (a warning, and `verify:clippy`
/// runs with `-D warnings`). `test` is in the gate because the round-trip proofs
/// below drive them through `FakeClip` on EVERY platform, which is the whole point
/// of the seam and must not be lost to a cfg.
#[cfg(any(target_os = "windows", test))]
pub(super) trait ClipboardApi {
    type Handle: Copy;

    fn open(&mut self) -> Result<(), u32>;
    fn close(&mut self) -> Result<(), u32>;
    fn empty(&mut self) -> Result<(), u32>;
    fn enum_next(&mut self, previous: u32) -> Result<Option<u32>, u32>;
    fn read(&mut self, format: u32) -> Result<Vec<u8>, u32>;
    fn allocate(&mut self, size: usize) -> Result<Self::Handle, u32>;
    fn write(&mut self, handle: Self::Handle, bytes: &[u8]) -> Result<(), u32>;
    fn set(&mut self, format: u32, handle: Self::Handle) -> Result<(), u32>;
    fn free(&mut self, handle: Self::Handle);
}

#[cfg(any(target_os = "windows", test))]
fn save_with(api: &mut impl ClipboardApi) -> Result<ClipboardSnapshot, InjectError> {
    api.open().map_err(InjectError::Win32)?;
    let result = (|| {
        let mut formats = Vec::new();
        let mut skipped = Vec::new();
        let mut previous = 0;
        while let Some(format) = api.enum_next(previous).map_err(InjectError::Win32)? {
            // A single unreadable format (a GDI handle, an owner that refuses
            // to render) must not veto the whole snapshot — skip it by id and
            // keep the rest (v0.2.10, the Win32-error-6 fix).
            match api.read(format) {
                Ok(bytes) => formats.push((format, bytes)),
                Err(_) => skipped.push(format),
            }
            previous = format;
        }
        Ok(ClipboardSnapshot { formats, skipped })
    })();
    let close_err = api.close().err();
    if let Err(e) = result {
        return Err(e);
    }
    if let Some(code) = close_err {
        return Err(InjectError::Win32(code));
    }
    Ok(result.expect("inner result was Ok"))
}

#[cfg(any(target_os = "windows", test))]
fn replace_with<A: ClipboardApi>(
    api: &mut A,
    formats: Vec<(u32, Vec<u8>)>,
) -> Result<(), InjectError> {
    replace_if(api, formats, &|| true).map(|_| ())
}

/// As [`replace_with`], if `still` says so once the clipboard is open and nobody else can change
/// it. `Ok(false)` = it did not, and nothing was touched.
#[cfg(any(target_os = "windows", test))]
pub(super) fn replace_if<A: ClipboardApi>(
    api: &mut A,
    formats: Vec<(u32, Vec<u8>)>,
    still: &dyn Fn() -> bool,
) -> Result<bool, InjectError> {
    // Allocate + populate every handle BEFORE the destructive EmptyClipboard.
    let mut owned: Vec<(u32, Option<A::Handle>)> = Vec::with_capacity(formats.len());
    for (format, bytes) in formats {
        match api.allocate(bytes.len()) {
            Ok(handle) => {
                if let Err(code) = api.write(handle, &bytes) {
                    api.free(handle);
                    for (_, pending) in owned.drain(..) {
                        api.free(pending.expect("owned handle"));
                    }
                    return Err(InjectError::Win32(code));
                }
                owned.push((format, Some(handle)));
            }
            Err(code) => {
                for (_, handle) in owned.drain(..) {
                    api.free(handle.expect("owned handle"));
                }
                return Err(InjectError::Win32(code));
            }
        }
    }

    if let Err(code) = api.open() {
        for (_, handle) in owned.drain(..) {
            api.free(handle.expect("owned handle"));
        }
        return Err(InjectError::Win32(code));
    }

    if !still() {
        let _ = api.close();
        for (_, handle) in owned.drain(..) {
            api.free(handle.expect("owned handle"));
        }
        return Ok(false);
    }

    // Explicit Result type: bare `result?` cannot infer E (InjectError has
    // multiple From impls); the old `if let Err(e) = result { return Err(e); }`
    // avoided that, and clippy::question_mark wants `?` once the type is known.
    let result: Result<(), InjectError> = (|| {
        api.empty().map_err(InjectError::Win32)?;
        for (format, handle) in &mut owned {
            let value = handle.expect("owned handle before transfer");
            api.set(*format, value).map_err(InjectError::Win32)?;
            // SetClipboardData success transfers ownership to the system.
            *handle = None;
        }
        Ok(())
    })();
    let close_err = api.close().err();
    for (_, handle) in owned {
        if let Some(value) = handle {
            api.free(value);
        }
    }
    result?;
    if let Some(code) = close_err {
        return Err(InjectError::Win32(code));
    }
    Ok(true)
}

/// Whether `GetClipboardData(format)` yields an HGLOBAL of BYTES — the only
/// thing `GlobalSize`/`GlobalLock` may legally be handed, and the only thing a
/// byte-level save/restore can round-trip.
///
/// *** RV-38 — this is the STATUS_HEAP_CORRUPTION root cause, not a style rule.
///
/// The v0.2.10 note above says a GDI-handle format 「fails with
/// ERROR_INVALID_HANDLE (6)」. That is not a contract — it is one outcome of
/// undefined behaviour. Measured on the owner's machine 2026-07-30, with a
/// picture on the clipboard, `GlobalSize` fed the handle that
/// `GetClipboardData(CF_BITMAP)` returns:
///
/// ```text
///     in this binary   0xffffffffac053dd6 / 0x12052211 / 0xffffffffa5051e43
///                      → 3 of 3 killed the process, 0xC0000374
///                        (STATUS_HEAP_CORRUPTION), and one of those runs did
///                        NOTHING else first — no decode, no paste, no
///                        snapshot — so this call IS the corruption, not a
///                        later detector of someone else's
///     in a bare pwsh   the same API on the same clipboard → 6 of 6 returned 0
///                      harmlessly
/// ```
///
/// The handle is an HBITMAP: a 32-bit GDI handle sign-extended into a 64-bit
/// slot, which is not a heap pointer and never was. Which branch of
/// GlobalSize/RtlSizeHeap then decides to fail-fast rather than shrug is NOT
/// established here, and guessing at it would be inventing a cause (the same
/// discipline this layer applied to `SetClipboardData`'s own unexplained 6). What IS established is the only thing that matters: the outcome is not
/// predictable from the call site, it is unrecoverable when it goes the other
/// way — no SEH, no `catch_unwind`, no forensic line, no last words — and
/// therefore 「it returned 6 last time」 and 「the tests pass now」 are both worth
/// nothing. The decision has to be made from the FORMAT ID, before the handle
/// is touched at all.
///
/// Probably — not provably — also the 2026-07-28 crash `gate.rs` was written
/// for: WER logged FlowMic.exe 0.2.0.0 dying twice with this same 0xC0000374 in
/// ntdll, same StackHash, immediately after re-injecting an image from the
/// phone's history menu, which is precisely when a picture is on the clipboard
/// and this snapshot runs. What is certain is that this hazard needs no
/// concurrency at all — one injection on one thread reaches it. That does NOT
/// retire `inject_gate()`: the interleaving it prevents (a shared `PENDING`
/// render slot, a restore putting back the other run's clipboard) is a real
/// second defect and still needs the lock.
///
/// Denied here, with the handle type each one really carries (Winuser.h):
///   CF_BITMAP / CF_DSPBITMAP          HBITMAP
///   CF_PALETTE                        HPALETTE
///   CF_ENHMETAFILE / CF_DSPENHMETAFILE HENHMETAFILE
///   CF_METAFILEPICT / CF_DSPMETAFILEPICT
///       an HGLOBAL, so Global* would not crash — but it EMBEDS an HMETAFILE
///       that `EmptyClipboard` deletes, so a byte copy 「restored」 afterwards
///       hands the next consumer a dangling GDI handle. Not memory-unsafe for
///       us; still not round-trippable, and the same answer serves both.
///   CF_OWNERDISPLAY                   no data at all (the owner draws it)
///   CF_PRIVATEFIRST..=CF_PRIVATELAST  owner-defined; the OS neither owns nor
///                                     frees them, so the handle type is
///                                     unknown by construction
///   CF_GDIOBJFIRST..=CF_GDIOBJLAST    GDI object handles by definition
///
/// Everything else — CF_TEXT / CF_DIB / CF_DIBV5 / CF_UNICODETEXT / CF_HDROP /
/// CF_LOCALE / CF_WAVE / CF_TIFF and every registered format — is an HGLOBAL of
/// bytes and still round-trips exactly as before.
#[cfg(target_os = "windows")]
fn is_hglobal_bytes_format(format: u32) -> bool {
    const CF_BITMAP: u32 = 2;
    const CF_METAFILEPICT: u32 = 3;
    const CF_PALETTE: u32 = 9;
    const CF_ENHMETAFILE: u32 = 14;
    const CF_OWNERDISPLAY: u32 = 0x0080;
    const CF_DSPBITMAP: u32 = 0x0082;
    const CF_DSPMETAFILEPICT: u32 = 0x0083;
    const CF_DSPENHMETAFILE: u32 = 0x008E;
    const CF_PRIVATEFIRST: u32 = 0x0200;
    const CF_PRIVATELAST: u32 = 0x02FF;
    const CF_GDIOBJFIRST: u32 = 0x0300;
    const CF_GDIOBJLAST: u32 = 0x03FF;
    !matches!(
        format,
        CF_BITMAP
            | CF_METAFILEPICT
            | CF_PALETTE
            | CF_ENHMETAFILE
            | CF_OWNERDISPLAY
            | CF_DSPBITMAP
            | CF_DSPMETAFILEPICT
            | CF_DSPENHMETAFILE
    ) && !(CF_PRIVATEFIRST..=CF_PRIVATELAST).contains(&format)
        && !(CF_GDIOBJFIRST..=CF_GDIOBJLAST).contains(&format)
}

/// The clipboard, opened under a window made for it (NR-390).
///
/// NEVER WITHOUT ONE. `OpenClipboard(NULL)` keeps other windows out, but lets
/// in the next caller who has no window either, in this process or another: the
/// data we are reading is freed in the middle and the read crashes. Measured on
/// Windows 11, 2026-12-23, with these very functions: a copy button
/// (`shell/clipboard_copy.rs`, on another thread and outside the injection gate)
/// during a save of a screenshot ended the process 3 times of 3 with
/// STATUS_ACCESS_VIOLATION (`a_copy_during_a_save_leaves_both_whole`).
#[cfg(target_os = "windows")]
#[derive(Default)]
pub(super) struct WinClipboardApi {
    window: windows::Win32::Foundation::HWND,
    /// See [`WinClipboardApi::once`].
    once: bool,
}

#[cfg(target_os = "windows")]
impl WinClipboardApi {
    /// Tries to open the clipboard once, for a caller who must not be kept (`clipboard_owner.rs`).
    pub(super) fn once() -> Self {
        Self { once: true, ..Self::default() }
    }

    /// A message-only window on this thread; it receives nothing we need.
    fn make_window(&mut self) -> Result<(), u32> {
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, HWND_MESSAGE, WINDOW_EX_STYLE, WINDOW_STYLE,
        };
        if self.window.0.is_null() {
            self.window = unsafe {
                CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    w!("STATIC"),
                    PCWSTR::null(),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    None,
                    None,
                    None,
                )
            }
            .map_err(|e| e.code().0 as u32)?;
        }
        Ok(())
    }
}

/// Whatever was written stays on the clipboard: it is all there already, no
/// format is left to be rendered by the window.
#[cfg(target_os = "windows")]
impl Drop for WinClipboardApi {
    fn drop(&mut self) {
        if !self.window.0.is_null() {
            let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::DestroyWindow(self.window) };
        }
    }
}

#[cfg(target_os = "windows")]
impl ClipboardApi for WinClipboardApi {
    type Handle = windows::Win32::Foundation::HGLOBAL;

    fn open(&mut self) -> Result<(), u32> {
        // Retried on ERROR_ACCESS_DENIED, and it is not a rare case here: the
        // RESTORE runs immediately after Ctrl+V, exactly while the target app is
        // opening the clipboard to READ what we just pasted. owner 2026-07-29
        // (0.2.14, a real image send): `paste=Win32 error: 5` — the picture had
        // been pasted and the restore lost the race, and because a restore error
        // outranks the paste result the delivery was reported as failed.
        //
        // 10×15 ms. Only
        // contention is waited out; any other error is returned at once.
        use windows::Win32::Foundation::GetLastError;
        use windows::Win32::System::DataExchange::OpenClipboard;
        const ATTEMPTS: usize = 10;
        const ACCESS_DENIED: u32 = 5;
        self.make_window()?;
        let mut last = 0u32;
        let attempts = if self.once { 1 } else { ATTEMPTS };
        for attempt in 0..attempts {
            match unsafe { OpenClipboard(self.window) } {
                Ok(()) => return Ok(()),
                Err(_) => {
                    last = unsafe { GetLastError() }.0;
                    if last != ACCESS_DENIED {
                        return Err(last);
                    }
                    if attempt + 1 < attempts {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                    }
                }
            }
        }
        Err(last)
    }

    fn close(&mut self) -> Result<(), u32> {
        use windows::Win32::Foundation::GetLastError;
        use windows::Win32::System::DataExchange::CloseClipboard;
        unsafe { CloseClipboard().map_err(|_| GetLastError().0) }
    }

    fn empty(&mut self) -> Result<(), u32> {
        use windows::Win32::Foundation::GetLastError;
        unsafe {
            windows::Win32::System::DataExchange::EmptyClipboard().map_err(|_| GetLastError().0)
        }
    }

    fn enum_next(&mut self, previous: u32) -> Result<Option<u32>, u32> {
        use windows::Win32::Foundation::{GetLastError, SetLastError, WIN32_ERROR};
        use windows::Win32::System::DataExchange::EnumClipboardFormats;
        unsafe {
            SetLastError(WIN32_ERROR(0));
            let format = EnumClipboardFormats(previous);
            if format != 0 {
                return Ok(Some(format));
            }
            let error = GetLastError().0;
            if error == 0 {
                Ok(None)
            } else {
                Err(error)
            }
        }
    }

    fn read(&mut self, format: u32) -> Result<Vec<u8>, u32> {
        use windows::Win32::Foundation::{GetLastError, HGLOBAL};
        use windows::Win32::System::DataExchange::GetClipboardData;
        use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
        // RV-38: decided from the FORMAT ID, before the handle is fetched, let
        // alone passed to the HGLOBAL API. For a handle-typed format the next
        // line is not 「returns an error we can report」 — it is 「the process is
        // killed by ntdll with no last words」. See `is_hglobal_bytes_format`.
        if !is_hglobal_bytes_format(format) {
            // ERROR_INVALID_HANDLE — the very code v0.2.10 built the skip path
            // around, so the CALLER's behaviour is byte-for-byte what it already
            // was: `save_with` skips this format and `save_clipboard` names it on
            // the forensic record. Only the way we arrive here changes, from
            // 「a wild Global* call happened to come back」 to 「we never made it」.
            return Err(6);
        }
        unsafe {
            let handle = GetClipboardData(format).map_err(|_| GetLastError().0)?;
            let global = HGLOBAL(handle.0);
            let size = GlobalSize(global);
            if size == 0 {
                return Err(GetLastError().0);
            }
            let source = GlobalLock(global) as *const u8;
            if source.is_null() {
                return Err(GetLastError().0);
            }
            let bytes = std::slice::from_raw_parts(source, size).to_vec();
            let _ = GlobalUnlock(global);
            Ok(bytes)
        }
    }

    fn allocate(&mut self, size: usize) -> Result<Self::Handle, u32> {
        use windows::Win32::Foundation::GetLastError;
        use windows::Win32::System::Memory::{GlobalAlloc, GMEM_MOVEABLE};
        unsafe { GlobalAlloc(GMEM_MOVEABLE, size).map_err(|_| GetLastError().0) }
    }

    fn write(&mut self, memory: Self::Handle, bytes: &[u8]) -> Result<(), u32> {
        use windows::Win32::Foundation::GetLastError;
        use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
        unsafe {
            let target = GlobalLock(memory) as *mut u8;
            if target.is_null() {
                return Err(GetLastError().0);
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), target, bytes.len());
            let _ = GlobalUnlock(memory);
            Ok(())
        }
    }

    fn set(&mut self, format: u32, handle: Self::Handle) -> Result<(), u32> {
        use windows::Win32::Foundation::{GetLastError, HANDLE};
        unsafe {
            windows::Win32::System::DataExchange::SetClipboardData(format, HANDLE(handle.0))
                .map(|_| ())
                .map_err(|_| GetLastError().0)
        }
    }

    fn free(&mut self, handle: Self::Handle) {
        unsafe {
            let _ = windows::Win32::Foundation::GlobalFree(handle);
        }
    }
}

#[cfg(target_os = "windows")]
pub fn save_clipboard() -> Result<ClipboardSnapshot, InjectError> {
    let snap = save_with(&mut WinClipboardApi::default())?;
    if !snap.skipped.is_empty() {
        // Two different facts, said separately on purpose (2026-08-26). A
        // skipped format is a HANDLE we could not read; a LOST format is
        // content the user will not get back. For a bitmap they are not the
        // same thing — CF_BITMAP is skipped while the picture rides home in
        // CF_DIB — and collapsing them is how a user-facing notice ends up
        // crying wolf on every screenshot. Kept to ids and counts: the data
        // itself may be the user's private content.
        let lost = snap.unrecoverable();
        crate::forensic::record(
            "inject",
            &format!(
                "clipboard snapshot skipped {} non-byte format(s) {:?}; unrecoverable={} {:?}",
                snap.skipped.len(),
                snap.skipped,
                lost.len(),
                lost
            ),
        );
    }
    Ok(snap)
}

#[cfg(target_os = "windows")]
pub fn write_clipboard_formats(formats: Vec<(u32, Vec<u8>)>) -> Result<(), InjectError> {
    replace_with(&mut WinClipboardApi::default(), formats)
}

#[cfg(target_os = "windows")]
pub fn restore_clipboard(snapshot: ClipboardSnapshot) -> Result<(), InjectError> {
    write_clipboard_formats(snapshot.formats)
}

// ── macOS (MAC-05): the real save/restore ───────────────────────────────────
//
// The `ClipboardApi` trait above is a Win32 shape (open/empty/enumerate/HGLOBAL),
// so macOS does not implement it — NSPasteboard is a different machine and its
// three calls live in `inject/macos/pasteboard.rs`. What is IDENTICAL is the
// contract these two functions owe their caller, and that is the part that
// matters: save every readable type, name what could not be read, and put back
// exactly what was there.

#[cfg(target_os = "macos")]
pub fn save_clipboard() -> Result<ClipboardSnapshot, InjectError> {
    crate::inject::macos::pasteboard::save()
}

/// 🔴 NOT the macOS restore path, and the split is deliberate rather than an
/// omission. This function's signature takes WIN32 format ids — numbers with no
/// macOS meaning. Resolving one against the pasteboard type registry would
/// either fail or, worse, hit whatever UTI happened to be interned in that slot.
///
/// So: a NAMED refusal. This is byte-for-byte the behaviour macOS already had
/// (the old arm returned `Err(Win32(0))`); only the message changes, from a zero
/// with no call site to a sentence.
///
/// B3 (2026-08-11) did exactly what the previous version of this note asked
/// for: `shell/clipboard_copy.rs` grew a platform-neutral entry whose macOS
/// half calls `inject::macos::pasteboard::write_text`, so on macOS this
/// function now has NO caller outside the inject layer. The refusal stays as
/// the tripwire for any future caller that hands a Win32 id to this platform.
#[cfg(target_os = "macos")]
pub fn write_clipboard_formats(_: Vec<(u32, Vec<u8>)>) -> Result<(), InjectError> {
    Err(InjectError::Unsupported(
        "write_clipboard_formats takes WIN32 clipboard format ids, which have no meaning on \
         macOS. The restore path uses inject::macos::pasteboard::restore instead; a caller that \
         wants to put text on the macOS pasteboard needs a platform-neutral entry point",
    ))
}

#[cfg(target_os = "macos")]
pub fn restore_clipboard(snapshot: ClipboardSnapshot) -> Result<(), InjectError> {
    crate::inject::macos::pasteboard::restore(snapshot)
}

// ── every other host: FAIL, LOUDLY ──────────────────────────────────────────
//
// 🔴 `save_clipboard` USED TO RETURN `Ok(ClipboardSnapshot::default())` AND
// `restore_clipboard` `Ok(())`. Both are friendly empty implementations of the
// exact kind doc 13 §7 F1 ② forbids, and together with `paste_with_confirmation`'s
// `Ok(false)` they made a complete, silent, end-to-end lie:
// `ClipboardFallbackClient::paste_text` would run save → paste → restore, get
// three `Ok`s, and hand `pipeline::map_clipboard_outcome` a delivery. The user's
// clipboard was never read, never written and never restored, and the phone said
// injected.
//
// It could not be reached while focus tracking was a no-op on those hosts, which
// is exactly why it survived — an unreachable lie looks like a harmless stub. The
// macOS window made the same stub reachable for macOS, so the flip lands with the
// implementation (breakdown §0-2) and every remaining host now errors by name.
//
// ⚠️ `restore_clipboard` erroring is the SAFE direction: `clipboard_paste.rs`
// gives a restore failure priority over the paste result, so a host with no
// implementation reports INJECT_CLIPBOARD_FAIL instead of `injected`.

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn save_clipboard() -> Result<ClipboardSnapshot, InjectError> {
    Err(InjectError::Unsupported(
        "clipboard snapshot: this platform has no implementation. Returning an empty snapshot \
         here makes the restore that follows silently discard the user's clipboard",
    ))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn write_clipboard_formats(_: Vec<(u32, Vec<u8>)>) -> Result<(), InjectError> {
    Err(InjectError::Unsupported(
        "clipboard write: this platform has no implementation",
    ))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn restore_clipboard(_: ClipboardSnapshot) -> Result<(), InjectError> {
    Err(InjectError::Unsupported(
        "clipboard restore: this platform has no implementation. Returning Ok here claims the \
         user's clipboard was put back when nothing was ever saved",
    ))
}

/// What the user has on it, read within a second, for the paste that will take its place.
#[cfg(any(target_os = "windows", test))]
#[path = "clipboard_person.rs"]
pub(super) mod person;

#[cfg(test)]
#[path = "clipboard_snapshot_tests.rs"]
pub(crate) mod tests;

#[cfg(target_os = "linux")]
pub use super::linux::{restore_clipboard, save_clipboard, write_clipboard_formats};
