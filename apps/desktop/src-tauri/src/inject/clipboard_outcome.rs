// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (three-stage injection pipeline, Stage 3)
//   docs/archive/strategy/2026-07-30-inject-state-narrowing-design.md §3
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// WHAT A PASTE MEANS — the clipboard half of the truth mapping.
//
// Split out of `pipeline.rs` at the 800-line src cap. 🔴 NOTHING CHANGED IN THE
// MOVE: every line below is the verbatim text that was in pipeline.rs, and the
// only edits are the three `pub(crate)` visibilities the file boundary requires.
// Any diff beyond 「the move」 would be a bug in this split rather than a change anyone
// asked for.
//
// THE CUT IS THE ONE `sendinput_outcome.rs` ALREADY MAKES, one path over: that
// file holds 「SendInput accepted N events — does that count as one injected」 and pipeline.rs holds
// the act itself (`run_sendinput`). This file is the same boundary for the paste —
// `run_clipboard` / `inject_image_with_probe` perform the act over there, and
// 「what gives us the right to call it injected / failed」 is decided here. Both mappers are PURE over
// their `Result`, which is what lets the rule be asserted without a live
// clipboard (pipeline_tests.rs drives all three functions directly).
//
// ⚠️ Callers are unchanged: pipeline.rs `use`s both mappers, so `run_clipboard`
// and `inject_image_with_probe` read exactly as they did, and pipeline_tests.rs's
// `use super::*` still resolves `map_clipboard_outcome` / `map_image_outcome` /
// `receipt_phrase` without touching a single test.

use crate::error_codes;
#[cfg(any(not(target_os = "linux"), test))]
use crate::inject::app_learning::AppLearningStore;
use crate::inject::clipboard_confirm::ConfirmOutcome;
use crate::inject::clipboard_paste::PasteOutcome;
#[cfg(target_os = "macos")]
use crate::inject::clipboard_paste::PASTE_HOLD;
use crate::inject::readback::LandingEvidence;
use crate::inject::pipeline::{InjectMode, InjectOutcome};
use crate::inject::sendinput::InjectError;

/// How a delayed-render receipt is written on a forensic line.
///
/// RV-44 (2026-07-30): a measurement without its window is an unfalsifiable claim.
/// Since 0.5.11 a Windows paste waits for different lengths of time, so the number is the
/// measured one, `held=` in [`evidence_phrase`], and no constant.
///
/// 🔴 2026-08-22 TOOK THE WORD 「consumed」 OUT, AND IT MUST NOT COME BACK.
/// It said 「the target consumed our text」, and that is measurably not what the
/// flag means: the message arrives 13ms after Ctrl+V whether or not the target is
/// in any state to paste — identically in a run that ended with our text inserted
/// and a run that ended with the user's old clipboard inserted. A log sentence
/// that names the wrong mechanism is worse than no sentence, because it stops the
/// next reader from measuring. The question it kept being asked is answered by
/// `LandingEvidence` now.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub(crate) fn receipt_phrase(confirmed: bool) -> String {
    if confirmed {
        "render-receipt=served(somebody fetched our format — NOT evidence the target inserted it)"
            .to_string()
    } else {
        "render-receipt=none(nobody fetched our format; for how long: `held`)".to_string()
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn receipt_phrase(confirmed: bool) -> String {
    if confirmed {
        "render-receipt claimed on Linux: impossible; no target-read instrument exists".into()
    } else {
        "render-receipt n/a on Linux: X11 selection requests do not identify a target landing".into()
    }
}

/// The whole evidence sentence for one paste: what was fetched, whether the text
/// was seen to land, and how long it was reachable. Built in ONE place — on BOTH
/// platforms — so the three facts cannot drift into contradicting each other
/// across two call sites. Only `receipt_phrase` is platform-specific, because
/// only the receipt is.
pub(crate) fn evidence_phrase(confirmed: bool, landing: LandingEvidence, held_ms: u32) -> String {
    format!(
        "{} {} held={held_ms}ms",
        receipt_phrase(confirmed),
        landing.phrase()
    )
}

/// D-MKT-8 (2026-11-05): is the TEXT paste's `confirmed == false` a measurement
/// on this platform, or only the absence of an instrument?
///
/// A measurement on Windows alone. There the text exists nowhere but in this
/// process until some process asks for it: `clipboard_owner::
/// put_there` announces `CF_UNICODETEXT` with a NULL handle, the
/// bytes leave only through `WM_RENDERFORMAT` (`clipboard_owner::
/// serve` notes a reader only after `SetClipboardData` took them), and
/// `WM_RENDERALLFORMATS` is deliberately not answered. So `false` there says no
/// process, the target included, ever received our text during the hold.
///
/// macOS and Linux have no receipt (the two non-Windows `receipt_phrase` arms):
/// their `confirmed` is false by construction and says nothing, so this is
/// `false` there and both keep the verdict they had. Pinned against the
/// platform's own receipt sentence by `paste_verdict_tests`.
pub(crate) const RECEIPT_IS_OBSERVED: bool = cfg!(windows);

/// D-MKT-8: did this paste provably hand our text to nobody?
///
/// The one NEGATIVE fact a paste can measure, and only where the receipt is
/// observed. Read-back may only ever say yes (`readback.rs`, "THE ONE RULE"), so
/// it is used here in that direction alone: a `Confirmed` landing overrules the
/// missing receipt (the text was seen, so the receipt instrument was blind);
/// `NotObserved` / `Unavailable` change nothing, in either direction.
pub(crate) fn text_never_left_us(outcome: &PasteOutcome, receipt_observed: bool) -> bool {
    receipt_observed && !outcome.confirmed && outcome.landing != LandingEvidence::Confirmed
}

/// The verdict for a paste whose text never left us: `failed`
/// (INJECT_CLIPBOARD_FAIL), the existing code whose phone sentence says the paste
/// did not complete (`injectVerdictNote_INJECT_CLIPBOARD_FAIL`, i18n/mobile/en.json).
/// Not `cached`: that means the keyboard
/// was never touched (the dedup does not record it and re-runs the same id),
/// and our Ctrl+V did go out. Not INJECT_SUBMISSION_UNCERTAIN: its copy says
/// part of the text may be in the target, and none of ours can be.
fn never_fetched(outcome: &PasteOutcome, route: &str) -> InjectOutcome {
    crate::forensic::record(
        "inject",
        &format!(
            "text paste NOT TAKEN — {} {route} → reporting failed (INJECT_CLIPBOARD_FAIL): our \
             text leaves this process only when a reader asks for it, nobody asked during the \
             hold, so no window can hold it; not typed again, the Ctrl+V already reached the \
             target (D-MKT-8)",
            evidence_phrase(outcome.confirmed, outcome.landing, outcome.held_ms),
        ),
    );
    InjectOutcome {
        ok: false,
        mode: InjectMode::Clipboard,
        error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
        error_message: Some(format!(
            "Ctrl+V was sent but no process fetched our text in the {}ms it was held ({}); \
             none of it can be in the target",
            outcome.held_ms,
            outcome.landing.phrase()
        )),
        focus_evidence: None,
    }
}

/// The same line on a platform that has no receipt to report (MAC-05).
///
/// 🔴 THIS ARM EXISTS BECAUSE THE WINDOWS SENTENCE WOULD BE A CATEGORY ERROR HERE,
/// not merely false. 「nobody fetched our format」 tells the next reader that we
/// watched for something and did not see it, and they would go looking for a
/// target that refused to read. NSPasteboard has no delayed-rendering callback at
/// all (inject/macos/pasteboard.rs), so `confirmed` is false STRUCTURALLY: it says
/// 「this platform cannot answer that question」 and nothing whatsoever about the
/// target. The hold is still named, because it is real — it is how long the
/// user's pasteboard was held before being restored — but it is named as what it
/// is, a fixed delay, not a window we observed over.
#[cfg(target_os = "macos")]
pub(crate) fn receipt_phrase(confirmed: bool) -> String {
    // The word 「consumed」 is deliberately absent from both arms: it is the word
    // that turns a structural n/a into an apparent measurement of the target, and
    // it is what the Windows sentence means. Two platforms, two sentences, and the
    // reader can tell which one they are holding.
    if confirmed {
        // Unreachable through the production path — `inject/macos/pasteboard.rs`
        // returns `confirmed:false` by construction and has a test pinning it.
        // It is a LOUD LINE rather than a `debug_assert`, for two reasons: the
        // pure mapping functions (`map_clipboard_outcome` / `map_image_outcome`)
        // are legitimately driven with `true` by unit tests, so asserting here
        // would fail the suite for something that is not a defect; and a panic
        // inside the injection path is a worse answer than a log line anywhere.
        return "render-receipt claims consumed=true on macOS — IMPOSSIBLE: this platform has \
                no receipt mechanism, so the flag was invented somewhere upstream"
            .to_string();
    }
    format!(
        "render-receipt n/a on macOS (NSPasteboard has no WM_RENDERFORMAT equivalent, so there \
         is nothing to observe; the pasteboard was held {}ms as a FIXED delay, which says \
         nothing whatsoever about the target)",
        PASTE_HOLD.as_millis()
    )
}

/// Map an image `paste_image` result to the truthful InjectOutcome.
///
/// ── 2026-07-30: the receipt stopped being a gate (design §3) ────────────────
///
/// owner:「for images ... there's no need to force it, we just need to have
/// actually performed the action」. So what an image
/// `injected` claims is 「delivered to the PC and the paste action was executed,
/// the file has been saved to the data directory」 — three
/// things we do know — and NOT 「the target app accepted the picture」, which is the target app's
/// business and not observable as a promise we can keep.
///
/// `WM_RENDERFORMAT` (the target fetching the bytes) is therefore no longer the
/// ok/fail gate, but it is still RECORDED: it is free evidence, and throwing away
/// evidence because it stopped being a verdict is the wrong lesson. It goes to
/// forensic, not to the user, because the user cannot act on it — 0.2.x spent
/// three releases telling owner 「not injected」 for pictures that were sitting in the
/// target's composer.
///
/// A real ERROR is still a failure: `Err(..)` means one of our own Win32 steps
/// failed (or the user's clipboard could not be restored), which is a thing we
/// did wrong and knowably did not do.
/// (2026-11-10: a failed restore reaches here as `Err` only when the paste step
/// itself also failed; after a performed paste it is a forensic line and the
/// `Ok` arm below decides — `clipboard_paste.rs` `paste_image`.)
///
/// ── 2026-08-03 F-4: a DROPPED offer is that same failure, one layer up ────────
///
/// The receipt is not a gate, but the WITHDRAWAL that ends the paste is our step
/// too. When it did not take, the OS discards the announced formats unrendered
/// (`ConfirmOutcome::dropped_unrendered`) — and if the target ALSO read nothing,
/// the picture reached no one and the paste act did not complete. That is failed,
/// not a performed delivery. It is distinct from `!confirmed` alone, which owner
/// blessed as a delivery, because here it is OUR teardown that broke, not the
/// target that declined. See the `dropped_unrendered && !confirmed` branch.
pub(crate) fn map_image_outcome(result: Result<ConfirmOutcome, InjectError>) -> InjectOutcome {
    match result {
        Err(InjectError::SubmissionUncertain(detail)) => submission_uncertain(detail),
        Err(InjectError::TargetChanged(detail)) => target_changed(detail),
        Err(InjectError::TargetNotReady(detail)) => target_not_ready(detail),
        Ok(ConfirmOutcome {
            confirmed,
            requested_format,
            dropped_unrendered,
            landing,
            held_ms,
        }) => {
            // ── F-4 (2026-08-03 M5): an incomplete paste is NOT a delivery ──────
            //
            // owner de-gated the RECEIPT for pictures (「for images ... there's no
            // need to force it, we just need to have actually performed the
            // action」), so `!confirmed` ALONE stays `injected`. But when
            // our OWN RV-39 teardown did not take and the OS DROPPED the announced
            // formats unrendered (`dropped_unrendered`) AND the target consumed
            // nothing (`!confirmed`), the paste act did not complete — the offer the
            // target would have read was destroyed before anyone read it. That is our
            // mechanism failing, the same category as the `Err` arm below, so it is
            // FAILED (INJECT_CLIPBOARD_FAIL → the relay maps ok=false to failed).
            // This is the exact M5 signature — image → Notepad, `consumed=false` +
            // `DROPPED unrendered`, both ends said 「success」 — made honest so the phone
            // can learn the picture did not land.
            //
            // 🔴 `confirmed` OUTRANKS the drop: a target that read a format HAS the
            // picture, so a dropped SIBLING format is moot. And this keys on the
            // WITHDRAWAL dropping the offer, never on the receipt alone — owner's
            // ruling for a clean unconfirmed paste is untouched.
            //
            // ⚠️ The picture is STILL kept: `socket::row_transit::mint_row` writes it
            // to the timeline-images store (RV-93) on every image frame regardless of
            // this verdict, so 「failed」 here means 「did not land in the target」, not
            // 「lost」 — the copy the user can open lives on this PC's timeline. The
            // false-reporting red line is what this closes: 「success」 for a paste that did not land.
            if dropped_unrendered && !confirmed {
                crate::forensic::record(
                    "inject",
                    &format!(
                        "image paste FAILED — announced formats were DROPPED unrendered (RV-39 \
                         withdrawal did not take) and the target consumed nothing; reporting \
                         failed so the phone does not hear 「success」 for a picture that did not \
                         land (F-4). requested_format={}",
                        requested_format
                            .map(|f| f.to_string())
                            .unwrap_or_else(|| "(none asked)".into()),
                    ),
                );
                return InjectOutcome {
                    ok: false,
                    mode: InjectMode::Clipboard,
                    error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
                    error_message: Some(format!(
                        "image paste offer dropped unrendered (RV-39 withdrawal did not take) with \
                         no target consumption; requested_format={requested_format:?}"
                    )),
                    focus_evidence: None,
                };
            }
            // Both remaining branches are `injected`; only the evidence differs, and
            // it is recorded so a later 「the picture didn't go in」 report has something to read.
            crate::forensic::record(
                "inject",
                &format!(
                    "image paste DONE — {} requested_format={} \
                     (not a gate since 2026-07-30: 「injected」 claims the paste was performed, \
                     not that the target accepted it; `landing` is structurally unavailable \
                     here — an image has no text to read back, so this path always pays the \
                     full hold)",
                    evidence_phrase(confirmed, landing, held_ms),
                    requested_format
                        .map(|f| f.to_string())
                        .unwrap_or_else(|| "(none asked)".into()),
                ),
            );
            InjectOutcome {
                ok: true,
                mode: InjectMode::Clipboard,
                error_code: None,
                error_message: None,
                focus_evidence: None, // stamped by the caller, which holds the reading
            }
        }
        Err(paste_err) => InjectOutcome {
            ok: false,
            mode: InjectMode::Clipboard,
            error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
            error_message: Some(format!("image clipboard paste failed; paste={paste_err}")),
            focus_evidence: None,
        },
    }
}

/// Map a clipboard `paste_text` result to the truthful InjectOutcome. Pulled out
/// of `run_clipboard` so the rule is unit-provable without a live clipboard.
///
/// ── 2026-07-30: the same de-gating as the image path, for the same reason ────
///
/// The TEXT fallback shares the very same delayed-render receipt machinery as the
/// picture path, so it gets the very same rule (design §3 ⚠️): the receipt is
/// recorded, not enforced. Under the narrowed definition of `injected` the paste
/// has done everything it claims — Stage 1 owned the foreground, Stage 1b found
/// the focus in an input state, and Ctrl+V went to that focus.
///
/// Truth:
///   Ok(..)   → the paste was performed at a verified focus → `injected`. The
///              receipt (`confirmed`) rides the forensic line.
///   Err(..)  → one of OUR Win32 steps failed, or the user's clipboard could not
///              be restored → `failed` (INJECT_CLIPBOARD_FAIL).
///
/// 🔴 CORRECTED IN PLACE (2026-11-05, D-MKT-8; the paragraph above is kept as
/// written): on Windows an `Ok(..)` whose text NOBODY fetched is no longer
/// `injected` — see [`text_never_left_us`]. Measured on a Windows 10 test PC
/// into Notepad: 3/3 deliberate clipboard races and 2 of 89 ordinary sends
/// ended `render-receipt=none … read-back=not-observed`, the window empty, and
/// the row said 「Injected (input confirmed)」. The receipt is still not a gate
/// in the other direction: `confirmed == true` proves nothing landed either.
/// Map a paste taken by the ROUTED path — which, since 2026-08-26, is the
/// DEFAULT path for text, not a special case. `reason` says which rule sent it
/// here (`text_route::route_text`) and rides the forensic line, so a reader can
/// tell 「the text carried CJK」 from 「this app hard-rejected typing」 from
/// 「nothing else was called for」 without re-deriving the rules.
///
/// One deliberate difference from [`map_clipboard_outcome`], from one fact —
/// this paste says NOTHING about the app: there is NO `AppLearningStore` write,
/// and that is enforced by the signature (no store parameter exists to misuse).
/// The route was chosen by the text and by rules, not by evidence about this
/// app; the single fact the store still carries is written in exactly one place
/// (`map_sendinput_outcome`, on a hard rejection).
///
/// The truth mapping itself is identical to the other mapper: an error-free
/// paste at the verified focus is `injected`; a hard error is
/// INJECT_CLIPBOARD_FAIL, after which the dispatch falls back to typing
/// (`text_dispatch::type_or_paste_with`) rather than dropping the utterance.
///
/// D-MKT-8 (2026-11-05): plus the third answer — an error-free paste whose text
/// nobody fetched is INJECT_CLIPBOARD_FAIL too, and the dispatch does NOT type
/// after it, because its Ctrl+V already went to the target
/// (`text_dispatch::type_or_paste_routed`, the `act_completed` flag).
pub(crate) fn map_routed_paste_outcome(
    result: Result<PasteOutcome, InjectError>,
    reason: crate::inject::text_route::PasteReason,
) -> InjectOutcome {
    map_routed_paste_on(result, reason, RECEIPT_IS_OBSERVED)
}

/// [`map_routed_paste_outcome`] with the platform fact passed in, so both values
/// of [`RECEIPT_IS_OBSERVED`] are provable on every host.
pub(crate) fn map_routed_paste_on(
    result: Result<PasteOutcome, InjectError>,
    reason: crate::inject::text_route::PasteReason,
    receipt_observed: bool,
) -> InjectOutcome {
    match result {
        Err(InjectError::SubmissionUncertain(detail)) => submission_uncertain(detail),
        Err(InjectError::TargetChanged(detail)) => target_changed(detail),
        Err(InjectError::TargetNotReady(detail)) => target_not_ready(detail),
        Err(InjectError::NotTaken(detail)) => not_taken(detail, reason),
        Ok(outcome) if text_never_left_us(&outcome, receipt_observed) => never_fetched(
            &outcome,
            &format!("sendinput=not-attempted({})", reason.forensic_phrase()),
        ),
        Ok(PasteOutcome {
            confirmed,
            landing,
            held_ms,
        }) => {
            crate::forensic::record(
                "inject",
                &format!(
                    "text paste DONE — {} sendinput=not-attempted({})",
                    evidence_phrase(confirmed, landing, held_ms),
                    reason.forensic_phrase(),
                ),
            );
            InjectOutcome {
                ok: true,
                mode: InjectMode::Clipboard,
                error_code: None,
                error_message: None,
                focus_evidence: None, // stamped by `inject_text_with_probe`
            }
        }
        Err(paste_err) => InjectOutcome {
            ok: false,
            mode: InjectMode::Clipboard,
            error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
            error_message: Some(format!(
                "clipboard route failed ({}); paste={paste_err}",
                reason.forensic_phrase()
            )),
            focus_evidence: None,
        },
    }
}

#[cfg(any(not(target_os = "linux"), test))]
pub(crate) fn map_clipboard_outcome(
    result: Result<PasteOutcome, InjectError>,
    app_id: Option<&str>,
    store: &AppLearningStore,
) -> InjectOutcome {
    if let Err(InjectError::SubmissionUncertain(detail)) = result {
        return submission_uncertain(detail);
    }
    if let Err(InjectError::TargetChanged(detail)) = result {
        return target_changed(detail);
    }
    if let Err(InjectError::TargetNotReady(detail)) = result {
        return target_not_ready(detail);
    }
    // Per-app learning now follows the same narrowing: only a hard error counts as
    // this app rejecting the paste path. An unconsumed-but-error-free paste used to
    // be recorded as a failure, which then bounced the app back onto SendInput —
    // a preference flip driven by a receipt we have just agreed not to trust.
    if let Some(id) = app_id {
        store.record_outcome(id, InjectMode::Clipboard, result.is_ok());
    }
    match result {
        // D-MKT-8. Learning above is unchanged on purpose: the store records only
        // a HARD error as this app rejecting the paste path, and nothing errored.
        Ok(outcome) if text_never_left_us(&outcome, RECEIPT_IS_OBSERVED) => {
            never_fetched(&outcome, "sendinput=failed")
        }
        Ok(PasteOutcome {
            confirmed,
            landing,
            held_ms,
        }) => {
            // WHY the delivery ended up on the paste path is a diagnostic, and this
            // line is where diagnostics live. It used to ride the RECEIPT instead
            // (see below), where it was both invisible to every reader and shaped
            // like a failure.
            crate::forensic::record(
                "inject",
                &format!(
                    "text paste DONE — {} sendinput={} (receipt not a gate since 2026-07-30)",
                    evidence_phrase(confirmed, landing, held_ms),
                    "failed",
                ),
            );
            InjectOutcome {
                ok: true,
                mode: InjectMode::Clipboard,
                // RV-48: this branch used to ship `INJECT_SENDINPUT_FAIL` on an
                // `ok:true` receipt, defended by 「this is how the UI learns the
                // delivery went by paste rather than by typing」. Grepped across all
                // three ends 2026-07-30 — that reader does not exist:
                //   · desktop: the wire field is `error`, and `capsule/controller.ts`
                //     reads it ONLY inside `if (!ok)` (`const code = str(r.error)`);
                //     `error_code|errorCode` has ZERO hits in all of apps/desktop/src;
                //   · phone: `timeline_store.applyInjectResult` maps status from `ok`
                //     and `mode`; every `INJECT_SENDINPUT_FAIL` test it has sends
                //     `ok:false`;
                //   · server: the relay maps ok/mode → status and never reads the code
                //     on a success.
                // So it was a failure code riding a success — the repo's #1 shape (one
                // value answering two questions) kept alive by a defence that named a
                // consumer nobody had checked for.
                //
                // 「Which physical path did this take」 is `mode`'s question and `mode:
                // clipboard` answers it. 「Why we ended up there」 is diagnostic and now
                // rides the forensic line above (`sendinput=failed`
                // ), which is where a fact no user can act on
                // belongs. Nothing is lost; one lie is.
                error_code: None,
                error_message: None,
                focus_evidence: None, // stamped by `inject_text_with_probe`
            }
        }
        Err(paste_err) => InjectOutcome {
            ok: false,
            mode: InjectMode::Clipboard,
            error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
            error_message: Some(format!("both paths failed; paste={paste_err}")),
            focus_evidence: None,
        },
    }
}

pub(crate) fn submission_uncertain(detail: String) -> InjectOutcome {
    crate::forensic::record("inject", &format!("input submission UNCERTAIN; no automatic retry: {detail}"));
    InjectOutcome {
        ok: false,
        mode: InjectMode::Clipboard,
        error_code: Some(error_codes::INJECT_SUBMISSION_UNCERTAIN),
        error_message: Some(detail),
        focus_evidence: None,
    }
}

/// DW-1: the Linux paste's own negative evidence ([`InjectError::NotTaken`]),
/// answered as [`never_fetched`] answers it on Windows: `failed`, not typed.
fn not_taken(detail: String, reason: crate::inject::text_route::PasteReason) -> InjectOutcome {
    crate::forensic::record(
        "inject",
        &format!(
            "text paste NOT TAKEN — {detail} ({}) → reporting failed (INJECT_CLIPBOARD_FAIL); \
             not typed again, the paste keys already reached the target",
            reason.forensic_phrase()
        ),
    );
    InjectOutcome {
        ok: false,
        mode: InjectMode::Clipboard,
        error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
        error_message: Some(format!("paste keys were sent but nobody took the text: {detail}")),
        focus_evidence: None,
    }
}

/// No key was sent, and the text before is what stands in the way. Not INJECT_TARGET_NOT_READY,
/// although it was made for this: published phones say "will retry automatically" to that one and
/// do not, because any answer ends their own retries (read in the phone's queue with a made-up
/// clock, 2026-12-23: 1 send in 30 minutes).
pub(crate) fn target_not_ready(detail: String) -> InjectOutcome {
    crate::forensic::record("inject", &format!("NOT SENT, the target is not ready: {detail}"));
    InjectOutcome {
        ok: false,
        mode: InjectMode::Clipboard,
        error_code: Some(error_codes::INJECT_CLIPBOARD_FAIL),
        error_message: Some(detail),
        focus_evidence: None,
    }
}

pub(crate) fn target_changed(detail: String) -> InjectOutcome {
    InjectOutcome { ok: false, mode: InjectMode::Cached,
        error_code: Some(error_codes::INJECT_FOCUS_LOST), error_message: Some(detail), focus_evidence: None }
}

// D-MKT-8 truth table, the dispatcher's no-typing rule and their reverse
// controls. A file of its own so pipeline_tests.rs stays under the 800-line cap.
#[cfg(test)]
#[path = "paste_verdict_tests.rs"]
mod paste_verdict_tests;
