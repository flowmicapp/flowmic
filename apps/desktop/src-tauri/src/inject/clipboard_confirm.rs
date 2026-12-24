// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (Stage 3 clipboard fallback)
//   docs/archive/strategy/R6-BACKLOG-AND-PLAN.md wave 2 T-4 ② (image injection must equally
//     go through confirmation)
//   master-plan §4 / CLAUDE.md red line: no silent failures / status only records
//     the delivery truth
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// Confirmed clipboard paste via DELAYED RENDERING — the fix for the paste→
// restore race. The old flow (write text → Ctrl+V → immediately restore the
// user's original clipboard) is a lie: SendInput's Ctrl+V is posted async into
// the target's message queue, so the target almost always reads the ALREADY-
// RESTORED clipboard (the user's previous content), not the injected text —
// reporting `injected` falsely AND leaking the user's prior clipboard into the
// target app.
//
// Instead we own the clipboard with NULL (delayed) handles and send Ctrl+V.
// When a process reads one of the formats, the OS sends WM_RENDERFORMAT to us and
// we supply the data. That message was the delivery GATE until 2026-07-30, when
// owner's narrowing of 「injected」 (design §3) demoted it to EVIDENCE.
//
// 🔴 2026-08-22 — IT IS NOT EVEN EVIDENCE OF WHAT ITS NAME SAYS, AND THE
// PARAGRAPH THAT USED TO SIT HERE WAS FALSE. It read: 「Because the target only
// ever pulls our injected data (never the user's restored original), the
// clipboard leak is closed either way.」 Measured on dev-pc-a against a
// real Chromium target, one variable (renderer idle vs blocked 1.2s):
//
//   idle     WM_RENDERFORMAT t+13ms after Ctrl+V → target inserted OUR text
//   blocked  WM_RENDERFORMAT t+13ms after Ctrl+V → target inserted THE USER'S
//                                                  OLD CLIPBOARD
//
// Same message, same timing, opposite outcome ⇒ the pull we answer is NOT the
// read that produces the insertion, and the leak was wide open in exactly the
// case the sentence promised it was closed. That sentence is why nobody
// re-measured for a year: a comment asserting behaviour elsewhere (anti-façade ④)
// keeps its wording while the thing it describes moves.
//
// What closes the leak now is HOLDING the payload (see the hold loop in
// `win::paste_formats`) and `inject/readback.rs` telling us when it actually
// landed. The receipt is still recorded, under a name that says what it is.
//
// R6 T-4 generalised the mechanism from "one CF_UNICODETEXT string" to "a table
// of clipboard formats", because an image is delivered as CF_DIB / CF_BITMAP /
// registered `PNG` rather than text. The confirmation contract is IDENTICAL for
// images — and, since that de-gating, equally non-binding on both.
//
// Teardown (RV-39, 2026-07-30): whoever announces a delayed format owes an answer
// for it. Handing the announcement BACK before the owner window dies is
// `teardown_owner`'s job — a bare `DestroyWindow` made the OS drop the offer and
// ask us about it with a `WM_RENDERALLFORMATS` that went to `DefWindowProcW`,
// i.e. 「announced it could provide the data, then silently failed to provide it」.
//
// Two image-specific Win32 facts drive the shape below:
//   - CF_BITMAP is a GDI HBITMAP handle, not an HGLOBAL, so it cannot be a row
//     in a bytes table. It is announced alongside CF_DIB and materialised with
//     CreateDIBitmap at render time.
//   - Which format a target asks for is target-specific and cannot be known in
//     advance, so the format the target DID ask for is recorded even on the
//     failure path — an unconfirmed image paste reports which format was
//     requested instead of a shrug.

// Gated 2026-08-07: on macOS both paste entry points are RE-EXPORTED from
// `inject/macos/pasteboard.rs` (NSPasteboard has no delayed-rendering machinery to
// put here), so no function in this file names `InjectError` on that target
// (nor on Windows, since 0.5.11).
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
use crate::inject::sendinput::InjectError;
use std::time::Duration;

/// Pause between owning the clipboard and synthesizing Ctrl+V, on Windows
/// in `clipboard_deliver::deliver`.
///
/// Carried over from the legacy line (inject/image_clipboard.rs, `CLIPBOARD_SETTLE_MS`):
/// 「Brief pause after clipboard write before Ctrl+V (Windows apps need this)」, a number that
/// line paid for on real machines. It applies to delayed rendering too: the target typically
/// ENUMERATES the formats before it asks for one, and an enumeration that races our
/// CloseClipboard finds nothing and asks for nothing, which looks exactly like an app that
/// "sometimes doesn't take pastes".
pub const CLIPBOARD_SETTLE: Duration = Duration::from_millis(80);

/// What one delayed-render paste attempt observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ConfirmOutcome {
    /// SOMEBODY asked us to render one of our formats (WM_RENDERFORMAT served).
    ///
    /// 🔴 THIS IS NOT 「the target consumed the paste」, AND THE TWO USED TO BE
    /// THE SAME FIELD. Measured 2026-08-22 on dev-pc-a against a real
    /// Chromium target whose renderer was blocked for 1.2s: this arrives 13ms
    /// after Ctrl+V in BOTH the idle and the blocked run — identical timing —
    /// while the text the target actually inserted differed (`INJECTED…` idle,
    /// the user's own restored clipboard when blocked). A signal that does not
    /// move when the outcome moves is not measuring the outcome.
    /// `landing` is the field that answers the question this one was being asked.
    pub confirmed: bool,
    /// Did the text we delivered actually turn up in the focused element?
    /// See `inject/readback.rs` — positive-only, so anything but `Confirmed`
    /// means 「this instrument could not see it」, never 「it did not land」.
    pub landing: crate::inject::readback::LandingEvidence,
    /// How long the payload was held on the clipboard before the user's own
    /// content went back. On the forensic line because the failure this whole
    /// mechanism exists for is 「we took it away before the target read it」, and
    /// that sentence is unfalsifiable without this number.
    pub held_ms: u32,
    /// The clipboard format the target asked for, when it asked for anything.
    /// Present even when `confirmed` is false (it asked for a format we could
    /// not serve) — this is the diagnostic that makes an unconfirmed image
    /// paste explainable instead of mysterious.
    pub requested_format: Option<u32>,
    /// Always `false` on Windows since 0.5.11: the clipboard is given back BEFORE the owner's
    /// window goes, so there is no announcement left for the OS to drop (`clipboard_owner.rs`).
    /// The history of the field:
    ///
    /// RV-39 / F-4 (2026-08-03 M5): the delayed-render ANNOUNCEMENT was DROPPED
    /// UNRENDERED — the pre-teardown withdrawal did not take, so the OS discarded
    /// the formats we had offered inside `DestroyWindow` (a `WM_RENDERALLFORMATS`
    /// arrived; see `teardown_owner`). That is OUR OWN teardown failing, not the
    /// target choosing not to read — the same category as an `Err` from a paste
    /// step. `map_image_outcome` therefore reports the paste FAILED when this is
    /// set AND the target consumed nothing (`!confirmed`), so the phone can learn
    /// the picture did not land instead of hearing 「success」 for one that is nowhere
    /// the target could reach. `confirmed` OUTRANKS it: a target that read a
    /// format has the picture, and a dropped SIBLING format is then moot.
    ///
    /// 🔴 STRUCTURALLY `false` ON macOS: NSPasteboard has no delayed-rendering
    /// announcement to withdraw (`inject/macos/pasteboard.rs`), so there is nothing
    /// that can be dropped and no path here can set it — the macOS analogue of the
    /// F-4 shape is a restore failure, already reported as INJECT_CLIPBOARD_FAIL.
    pub dropped_unrendered: bool,
}

// ── Windows ─────────────────────────────────────────────────────────────────
//
// `clipboard_deliver::deliver`: our formats stay on the clipboard after the answer, owned by a
// thread of their own (`clipboard_owner.rs`), so it is not a function of this shape.

// ── macOS: the real thing (MAC-05 / MAC-06) ─────────────────────────────────
//
// NSPasteboard has no delayed-rendering callback, so the whole mechanism is
// different and it lives in
// `inject/macos/pasteboard.rs`. These two lines are the seam, nothing more.
#[cfg(target_os = "macos")]
pub use crate::inject::macos::pasteboard::{
    paste_formats_with_confirmation, paste_with_confirmation,
};

// ── every other host: FAIL, LOUDLY ──────────────────────────────────────────
//
// 🔴 THESE TWO USED TO RETURN `Ok(false)` / `Ok(ConfirmOutcome::default())` under a
// comment reading 「Non-Windows hosts cannot inject and cannot confirm → never
// `injected`」. First half true, SECOND HALF FALSE, and the gap is a whole failure
// mode: `pipeline::map_clipboard_outcome` reads `Ok(..)` as the delivery (design §3,
// 2026-07-30 — the receipt stopped being the gate), so a friendly `Ok` here reports
// `ok:true`/`injected` with the clipboard untouched and not one character anywhere.
// It was unreachable only because focus tracking died first on those hosts
// (tracker.rs's no-op ⇒ Stage 1 always cached) — which is exactly why the flip and
// the real implementation above land in the SAME change (breakdown §0-2), and why a host
// that gets a focus source later finds an error here rather than a lie.
// doc 13 §7 F1 ②: a DI default must be the real thing or must throw.
#[cfg(target_os = "linux")]
pub fn paste_with_confirmation(_: &str, _: Duration) -> Result<ConfirmOutcome, InjectError> {
    Err(InjectError::Unsupported("Linux paste requires the explicit Stage-1 target; use for_linux_target"))
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
pub fn paste_with_confirmation(
    _text: &str,
    _hold: Duration,
) -> Result<ConfirmOutcome, InjectError> {
    Err(InjectError::Unsupported(
        "clipboard paste (text): this platform has no implementation. Returning Ok here would \
         be reported as `injected` by pipeline::map_clipboard_outcome",
    ))
}

/// Same flip, same reason — see the note above.
#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
pub fn paste_formats_with_confirmation(
    _formats: &[(u32, Vec<u8>)],
    _timeout: Duration,
) -> Result<ConfirmOutcome, InjectError> {
    Err(InjectError::Unsupported(
        "clipboard paste (format table): this platform has no implementation. Returning Ok here \
         would be reported as `injected` by pipeline::map_image_outcome",
    ))
}
