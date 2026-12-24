// SPEC-REF:
//   docs/rebuild/07-DESKTOP-SPEC.md §2 (three-stage injection pipeline)
//   docs/rebuild/05-DATA-MODEL.md §1 (status = delivery truth: injected/cached/
//     failed — inject:result carries the TRUE outcome, never optimistic)
//   docs/rebuild/13-LESSONS-LEARNED.md §3 D4 (inject provenance: entry_id/
//     request_id exact echo, not FIFO)
//   master-plan §4 / CLAUDE.md red line: no silent failures — LLM/STT text is never
//     silently re-injected; a lost focus is reported cached, both-paths-fail
//     is reported failed.
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
//   docs/archive/strategy/2026-07-30-inject-state-narrowing-design.md §1/§3
//   docs/decisions/2026-07-30-injected-means-delivered-to-keyboard-focus.md
//
// Stage 1  — switch focus: `focus_switcher(target_hwnd)` BEFORE any keystroke.
//   No target, or the switch refused → INJECT_FOCUS_LOST, mode=Cached (ok=false).
// Stage 1b — is the keyboard focus in an input state? (target_probe.rs)
//   Provably not (nothing focused / a menu is up) → INJECT_NO_TEXT_TARGET, failed.
//   Inconclusive → PROCEED. That default is load-bearing; see target_probe.rs.
// Stage 2  — SendInput (skipped when per-app learning prefers Clipboard).
// Stage 3  — clipboard paste. Both paths erroring → mode=Clipboard, ok=false,
//   INJECT_CLIPBOARD_FAIL (the relay maps this to status=failed).
//
// ── what each word claims, as of owner's 2026-07-30 ruling (design §1) ─────────
//
//   injected — 「delivered to the keyboard focus, and the focus was in an
//              input-capable state at that moment」. Three pieces of evidence,
//              all held BEFORE the act: ① Stage 1 got the foreground window,
//              ② Stage 1b did not prove the focus unusable, ③ SendInput accepted
//              N events (or the paste completed without a Win32 error). It does
//              NOT claim the target app kept the text — that is the target's
//              business and nothing on this platform will tell us out of process.
//   failed   — a premise did not hold, or our own act errored. We KNOW it did not
//              happen.
//   cached   — 🔴 card L7 (owner 2026-08-02): this line originally read 「nothing
//              was **delivered** and it can be re-**delivered** later」 —
//              **both uses of "delivered" are borrowed terms**. This entire file
//              lives inside **part ② (PC → focus window = injection)**: a frame
//              that reaches Stage 1 has **already been delivered successfully**
//              (it is sitting in this PC's memory). The correct wording is
//              「**not injected — the content stays on the timeline and can be
//              re-injected later**」 — docs/rebuild/15 §2.0's two-part
//              terminology table, rule 1 「the same word must never be reused
//              across the two parts」.
//              This borrowed term once made it all the way to the user's screen:
//              the capsule was, as a result, saying 「not delivered」.
//              🔴 card L8 (owner 2026-08-02, same batch as the one above):
//              **from now on `cached` has two causes, and they have opposite
//              implications for what the user should do** — ① Stage 1 「could not
//              find a focus」 ⇒ clicking into an input field would make it land;
//              ② `inject_origin:'deferred'` 「this is an automatic re-delivery,
//              deliberately not injected」 ⇒ doing anything to the window is
//              useless, the user has to actively click "re-inject" on the
//              timeline. The two are separated by **different error codes**
//              (INJECT_FOCUS_LOST / INJECT_DEFERRED_NOT_AUTOINJECTED), and
//              doc 15 requires the UI to display them separately as well: one
//              status word must not answer two questions.
//              🔴 owner's 2026-08-02 F1a reversal ruling added **a third
//              cause**: ③ the focus is on FlowMic's **own window**, and the
//              window holds no editable element (`INJECT_SELF_WINDOW_NO_INPUT`,
//              `self_window_stage0`). It differs from ① in that 「we can name
//              that window, and it is right in front of the user」, and from
//              ② in that 「doing one thing to the window (clicking into an input
//              field) solves it」.
//              **The same batch also turned the OPPOSITE of ① into a feature**:
//              when the cursor really is inside our own input field ⇒ **inject
//              as usual**, and this path's `injected` and the cross-process
//              `injected` **carry the same meaning**
//              (delivered to the keyboard focus, and the focus is not provably
//              non-input-capable) — only the own-window half of that sentence
//              is **exact** rather than 「when it cannot be proven, let it
//              through」.
//              🔴 `injected` must NEVER be allowed to carry two meanings
//              (docs/decisions/2026-07-30-rv45-is-an-optional-enhancement-not-a-prerequisite.md).
//
// Retired here in the same pass: the UIA pre-check and the before/after read-back,
// both of which demanded evidence the platform does not hand out, and both of
// which produced an owner P0 in the two days before this (0.2.19 refused every
// browser dictation; 0.2.21 called landed text 「not injected」).
//
// Truth table for inject:result mapped by the relay handler
// (server-core relay.handler.ts):
//   ok=true                       → status injected  (mode sendinput|clipboard)
//   ok=false, mode=cached         → status cached
//   ok=false, mode=sendinput|clip → status failed

use crate::error_codes;
use crate::inject::clipboard_paste::ClipboardFallbackClient;
use crate::inject::image;
// 🔴 THE TWO PRE-PIPELINE GATES LIVE IN `preflight.rs` (800-line cap split). They
// are imported rather than re-implemented — `self_window_stage0` is consulted from
// `inject_text_with_probe` below and `deferred_outcome` from `socket/inject_ops.rs`,
// which is the whole reason they are not private to either file.
use crate::inject::preflight::{self_window_stage0, synthetic_input_preflight};
use crate::inject::self_focus::{current_verdict, SelfFocusProbe};
use crate::inject::uipi::uipi_preflight;
use crate::inject::target_probe::{
    focused_input_state, image_refusal_for, refusal_for, TargetProbe,
};
use crate::inject::gate::lock_inject_gate;
// The paste OUTCOME-MAPPING rules live in `clipboard_outcome.rs` (800-line cap
// split), mirroring `sendinput_outcome.rs` for the typing path. Imported rather
// than re-implemented.
use crate::inject::clipboard_outcome::map_image_outcome;
// ⚠️ TEST-ONLY RE-EXPORTS, and they are what makes 「not one test moved for this
// split」 literally true. `pipeline_tests.rs` reaches its subjects through
// `use super::*`, so seven names the PRODUCTION build no longer needs still have to
// resolve in this module's namespace. Gated rather than left plain because clippy's
// `-D unused-imports` is right about the non-test build: they really are unused
// there, and silencing that with an `#[allow]` would hide the next real one.
#[cfg(test)]
use crate::inject::app_learning::AppLearningStore;
#[cfg(test)]
use crate::inject::clipboard_confirm::ConfirmOutcome;
#[cfg(test)]
use crate::inject::clipboard_outcome::map_clipboard_outcome;
#[cfg(all(test, not(target_os = "linux")))]
use crate::inject::clipboard_outcome::receipt_phrase;
#[cfg(test)]
use crate::inject::clipboard_paste::PasteOutcome;
#[cfg(all(test, target_os = "macos"))]
use crate::inject::clipboard_paste::PASTE_HOLD;
#[cfg(test)]
use crate::inject::sendinput::InjectError;

/// Hard upper bound on a single injection's text length. Over-limit is REJECTED
/// (never silently truncated) — the protocol adds a zod `.max()` on its side;
/// this is the desktop's own guard. 100k chars is orders of magnitude beyond
/// any real utterance/compose output.
///
/// 🔴 G7 (WP-8, 2026-09-02) — this number is hand-copied on THREE ends (this
/// constant, `packages/protocol/src/protocol-schemas-inject.ts`'s
/// `INJECT_TEXT_MAX_CHARS` zod `.max()`, and Dart's `compose_gate.dart` /
/// `plus_panel_selection.dart`), and until now nothing would go red the day
/// they drifted apart — they simply happened to agree.
/// `text_cap_mirror_tests.rs`'s `inject_text_max_chars_matches_the_protocol_source`
/// reads the TS file and pins this constant against it; change this value
/// there first.
pub const INJECT_TEXT_MAX_CHARS: usize = 100_000;

/// Which physical path an inject attempt took / would take next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InjectMode {
    /// SendInput primary path.
    SendInput,
    /// Clipboard paste fallback ran into a live target.
    Clipboard,
    /// No live target — the utterance was cached, **not injected**.
    ///
    /// card L7: the original text read 「not delivered」. It **had already** been
    /// delivered successfully (the frame is right here on this PC); what did not
    /// happen is the **injection**. See the `cached` note at this file's header
    /// and docs/rebuild/15 §2.0.
    Cached,
}

impl InjectMode {
    /// The wire token used on inject:result.mode (protocol InjectResultSchema).
    pub fn wire(self) -> &'static str {
        match self {
            InjectMode::SendInput => "sendinput",
            InjectMode::Clipboard => "clipboard",
            InjectMode::Cached => "cached",
        }
    }
}

/// The truthful outcome of one injection attempt. `error_code` is a protocol
/// error-code constant (error_codes.rs) present on every non-`injected`
/// outcome — never absent, never a silent success.
///
/// And, since RV-48 (2026-07-30), ABSENT on every `injected` one: an outcome that
/// claims a delivery does not also carry a failure code. `error_message` never
/// reaches the wire at all (`socket/wire.rs` builds the frame from `ok`, `mode`
/// and `error_code` only) — it is forensic detail, which is why a note may still
/// ride an `ok:true` outcome while the CODE may not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InjectOutcome {
    pub ok: bool,
    pub mode: InjectMode,
    pub error_code: Option<&'static str>,
    pub error_message: Option<String>,
    /// IJ-01 — WHAT STAGE 1b READ on this attempt, carried out of the pipeline
    /// instead of being computed and thrown away.
    ///
    /// 🔴 `None` MEANS 「we didn't ask」, NOT 「we asked and could not answer」. The latter is
    /// `Some(FocusInputState::Unknown)`. Every outcome produced BEFORE the focus is
    /// read at all (an empty utterance, the length cap, the macOS preflight, a
    /// Stage-1 focus loss) leaves this `None` on purpose — the wire key is then
    /// omitted entirely, which is the only honest thing an unasked question can say.
    /// Same rule as `gui_ok` in target_probe.rs, and the same one IJ-03 §2.2-3
    /// restated for MSAA's `d=0 CLIENT`.
    ///
    /// 🔴 IT IS NOT 「Stage 1b's enum」 — it is 「do we have positive evidence for this focus」. Those are
    /// two different sentences, and defining the field by its INSTRUMENT rather than
    /// by its QUESTION is this repo's headline bug shape. Two instruments feed it:
    /// the cross-process Stage-1b probe, and — for our own window — the in-process
    /// DOM-focus verdict in `self_focus.rs`, which is the only thing in this repo
    /// that can prove `Input` at all. Evidence is not discarded for arriving through
    /// the other one.
    ///
    /// It is REPORTING ONLY: no branch anywhere reads it to decide anything.
    /// `refusal_for` remains the single judge (spec §A-5 — this card changes no
    /// verdict, it only stops discarding one that was already computed).
    pub focus_evidence: Option<crate::inject::target_probe::FocusInputState>,
}

impl InjectOutcome {
    fn ok(mode: InjectMode) -> Self {
        Self {
            ok: true,
            mode,
            error_code: None,
            error_message: None,
            focus_evidence: None,
        }
    }

    /// Stamp the Stage-1b reading onto an outcome produced downstream of it. Done at
    /// the ONE place that holds the reading rather than threaded through
    /// `run_sendinput`/`run_clipboard`, which answer 「how to get the text out」 and nothing else.
    fn with_evidence(
        mut self,
        state: Option<crate::inject::target_probe::FocusInputState>,
    ) -> Self {
        self.focus_evidence = state;
        self
    }
}

/// Focus-switch seam: force the OS foreground onto `hwnd`, returning whether
/// the switch succeeded. Production passes `focus::tracker::set_foreground_window`;
/// tests pass a fake.
pub type FocusSwitcher = fn(u64) -> bool;

/// Inject `text` into the OS. `locked_hwnd` is the SPEAKING-locked / live
/// foreground target; `app_id` is that window's process name (drives per-app
/// learning). `focus_switcher` is the Stage-1 seam.
///
/// Empty text short-circuits ok before the focus check — there is nothing to
/// inject, so there is no focus to lose.
///
/// 2026-07-30: this function used to have a body — a SECOND UIA probe after a
/// refusal, so the forensic line could carry the evidence and not only the
/// conclusion. The evidence now rides the probe itself
/// (`target_probe::focused_input_state` records one line per injection, refusal or
/// not), so there is nothing left to do here. Logging only failures was half the
/// reason the 0.2.19 root cause stayed ambiguous for two days: with no line for
/// the successes there was no baseline to compare a false refusal against.
pub fn inject_text(
    text: &str,
    locked_hwnd: Option<u64>,
    app_id: Option<&str>,
    focus_switcher: FocusSwitcher,
) -> InjectOutcome {
    inject_text_checking(text, locked_hwnd, app_id, focus_switcher, synthetic_input_preflight).0
}

/// Where a text-pipeline refusal came from when `inject_ops` decides whether a
/// `Cached` refusal must be remembered briefly (`dedup_elevated.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RefusalOrigin {
    FieldCheck,
    Other,
}

/// Wire text has already read the platform verdict before deciding its payload.
/// Reuse that reading: macOS/Linux refusal logging must not be evaluated twice.
/// Raw text and control-key callers continue to use `inject_text` above.
pub(crate) fn inject_text_with_preflight(
    text: &str,
    locked_hwnd: Option<u64>,
    app_id: Option<&str>,
    focus_switcher: FocusSwitcher,
    preflight: Option<InjectOutcome>,
) -> (InjectOutcome, RefusalOrigin) {
    inject_text_checking(text, locked_hwnd, app_id, focus_switcher, || preflight)
}

fn inject_text_checking(
    text: &str,
    locked_hwnd: Option<u64>,
    app_id: Option<&str>,
    focus_switcher: FocusSwitcher,
    preflight: impl FnOnce() -> Option<InjectOutcome>,
) -> (InjectOutcome, RefusalOrigin) {
    #[cfg(test)]
    if super::delivery_test_sink::active() {
        return inject_text_with_checks(
            text, Some(1), app_id, |_| true,
            || crate::inject::target_probe::FocusInputState::Input,
            crate::inject::self_focus::never_ours,
            preflight,
        );
    }
    inject_text_with_checks(
        text,
        locked_hwnd,
        app_id,
        focus_switcher,
        focused_input_state,
        current_verdict,
        preflight,
    )
}

/// [`inject_text`] with both probes injected — the seam the tests drive.
///
/// `self_probe` is a SECOND seam and not a flag on the first: the two answer
/// different questions (「does the cross-process focus look input-capable」 vs 「does our own window have an input focus」)
/// and have opposite defaults on an inconclusive reading. Tests pass
/// `self_focus::never_ours` so no assertion here depends on which window happened
/// to be in front of the machine running the suite.
pub fn inject_text_with_probe(
    text: &str,
    locked_hwnd: Option<u64>,
    app_id: Option<&str>,
    focus_switcher: FocusSwitcher,
    probe: TargetProbe,
    self_probe: SelfFocusProbe,
) -> InjectOutcome {
    inject_text_with_checks(text, locked_hwnd, app_id, focus_switcher, probe, self_probe, synthetic_input_preflight).0
}

fn inject_text_with_checks(
    text: &str,
    locked_hwnd: Option<u64>,
    app_id: Option<&str>,
    focus_switcher: FocusSwitcher,
    probe: TargetProbe,
    self_probe: SelfFocusProbe,
    preflight: impl FnOnce() -> Option<InjectOutcome>,
) -> (InjectOutcome, RefusalOrigin) {
    if text.is_empty() {
        return (InjectOutcome::ok(InjectMode::SendInput), RefusalOrigin::Other);
    }
    // Everything past here touches the clipboard, the keyboard, or the focused
    // window. One at a time (see `inject_gate`).
    let _gate = lock_inject_gate();

    // ── Guard: hard length cap — reject, never silently truncate ──────
    let char_len = text.chars().count();
    if char_len > INJECT_TEXT_MAX_CHARS {
        return (
            InjectOutcome {
                ok: false,
                // Non-`cached` mode → the server maps this ok=false to status=failed.
                mode: InjectMode::SendInput,
                error_code: Some(error_codes::INJECT_TARGET_INVALID),
                error_message: Some(format!(
                    "inject text {char_len} chars exceeds cap {INJECT_TEXT_MAX_CHARS}; rejected"
                )),
                // Refused on the FRAME, before any window was looked at.
                focus_evidence: None,
            },
            RefusalOrigin::Other,
        );
    }

    // ── Stage 0a (MAC-05): will the OS deliver a synthetic keystroke at all? ──
    //
    // Windows has no machine-wide verdict here (its per-window UIPI check is
    // Stage 0b below). macOS checks Accessibility / Secure Input;
    // Linux checks the selected display backend. Wire text supplies the verdict
    // it read before spacing; raw/control-key callers read it at this stage.
    //
    // It runs FIRST among the gates because the two things it reads (Accessibility
    // permission, secure event input) make ⌘V vanish with NO api returning an
    // error — the pasteboard write succeeds, the activation succeeds, the events
    // post, and not one character arrives. A verdict built on those return values
    // would be the false-reporting direction of no-silent-failures with a completely clean conscience.
    // Refusing here means nothing has been typed, written or activated yet.
    if let Some(refused) = preflight() {
        return (refused, RefusalOrigin::Other);
    }
    // ── The text before (0.5.11): it may still be on its way into a busy window.
    #[cfg(target_os = "windows")]
    if let Some(wait) = crate::inject::clipboard_deliver::not_yet(locked_hwnd) {
        return (wait, RefusalOrigin::Other);
    }

    // ── Stage 0: is the window in front of the user OURS? (owner 2026-08-02) ──
    let self_target = match self_window_stage0(locked_hwnd, self_probe) {
        // Our window, no editable focus — the answer, already truthful and named.
        Some(Err(cached)) => return (cached, RefusalOrigin::Other),
        // Our window, an editable focus. Type into it.
        Some(Ok(hwnd)) => Some(hwnd),
        // Not our window: this card changes nothing about the frame.
        None => None,
    };
    let self_window = self_target.is_some();

    // ── Stage 0b (UIPI): will Windows deliver input into THIS window? ──
    // Judged on the window the frame is about to be typed into, BEFORE Stage 1,
    // so a refusal takes no foreground and touches no clipboard. Not asked for our
    // own window (one process, one integrity). Refuses `TargetAbove` as
    // INJECT_TARGET_ELEVATED (mode cached); `Unknown` and `Deliverable` proceed —
    // see `uipi::refusal_for`, pinned by `uipi_tests.rs`
    // `the_hook_refuses_a_higher_target_by_name_as_cached`.
    if let (None, Some(hwnd)) = (self_target, locked_hwnd.filter(|h| *h != 0)) {
        if let Some(refused) = uipi_preflight(hwnd) {
            return (refused, RefusalOrigin::Other);
        }
    }

    // ── Stage 1: focus ────────────────────────────────────────────────
    //
    // SKIPPED for our own window, and that is a statement rather than a shortcut:
    // Stage 0 established the foreground by READING it (`GetForegroundWindow` +
    // `GetCurrentProcessId`), so there is nothing to switch. Calling
    // `SetForegroundWindow` on the window that is already in front would be an act
    // with no effect whose only possible outcome is a spurious `FALSE` → a
    // fabricated INJECT_FOCUS_LOST for a delivery we just proved can land.
    let expected_target = if let Some(hwnd) = self_target {
        hwnd
    } else {
        match stage1_focus(locked_hwnd, focus_switcher) {
            Ok(hwnd) => hwnd,
            Err(cached) => return (cached, RefusalOrigin::Other),
        }
    };

    // ── Stage 1b: is the keyboard focus in an input state? ────────────
    //
    // 🔴 ALSO SKIPPED for our own window, and this one is load-bearing. Stage 1b is
    // the CROSS-PROCESS gate: it reads `GetGUIThreadInfo` about a process whose
    // internals it cannot see, and its whole design is 「when it cannot be proven, let it through」. Stage 0
    // answered the SAME question about our own process PRECISELY — the WebView told
    // us which element has DOM focus. Letting the weaker instrument veto the
    // stronger one is 「when two answers conflict, the weaker one wins」; owner's ruling for our own window
    // is explicit that the judgement here is exact and the cross-process boundary
    // does not apply to it.
    //
    // Stage 1 proved we own the foreground WINDOW; this is the second of the three
    // things `injected` now claims (design §1). Its job is NOT to predict success
    // — see the long note in target_probe.rs for why that was impossible from
    // outside the target's process — but to refuse the cases where typing is
    // actively DESTRUCTIVE: nothing holds keyboard focus, or a menu is up and every
    // character is a mnemonic.
    //
    // Inconclusive readings type. That direction of error costs one stray
    // utterance; the other direction cost owner several days of a feature that
    // refused everything.
    let state = if self_window { None } else { Some(probe()) };
    if let Some(code) = state.and_then(refusal_for) {
        return (
            InjectOutcome {
                ok: false,
                // Non-`cached` → the relay maps ok=false to status=failed, which is the
                // truth: we know it was **not injected** (card L7 — it WAS delivered,
                // that is how we come to be judging it). The utterance is NOT lost — it
                // is in the timeline and the phone names the reason, so the user knows
                // to click into a field.
                mode: InjectMode::SendInput,
                error_code: Some(code),
                error_message: Some(
                    "keyboard focus is not in an input state (nothing focused, or a menu / \
                     move-resize is active) — synthetic characters there fire the app's \
                     single-key accelerators, so nothing was typed"
                        .to_string(),
                ),
                // The very reading this refusal was made from — reported, not re-derived.
                focus_evidence: state,
            },
            RefusalOrigin::Other,
        );
    }

    // ── IJ-01: what this attempt is entitled to SAY about the focus ───
    //
    // A SEPARATE binding from `state`, deliberately. `state` is the CROSS-PROCESS
    // gate's reading and feeds `refusal_for` above; touching it would move a
    // verdict, and this card moves none (§A-5). This one is the REPORT, and the two
    // differ in exactly one place:
    //   · our own window — Stage 0 proved an editable DOM focus IN OUR OWN PROCESS
    //     (self_focus.rs). That is not 「Stage 1b says Input」, it is a STRONGER
    //     instrument answering the same question precisely, and evidence is not
    //     thrown away for arriving through the instrument this field was not named
    //     after. Its mirror image — our own window, no editable focus — returns at Stage 0 and
    //     reports `not_editable` from there (`preflight::self_window_no_input`), so
    //     the two halves of one probe are treated alike.
    //   · anything else — verbatim `state`, including `None` (never asked).
    // ⚠️ 🔴 CORRECTED 2026-08-07 (adversarial review). The previous two sentences
    // here read 「Third-party windows are therefore `unknown` today … Every other app
    // on the machine reads `unknown`」 — **that is too strong and it is false**, and
    // the same over-broad sentence had already been copied into a window handoff
    // before anyone checked it against this function.
    //
    // What is actually true, per `target_probe::classify_focus`:
    //   · `editable`   — OUR OWN WINDOW ONLY. Cross-process `ImmGetContext` always
    //                    answers null (measured, see target_probe.rs), so the only
    //                    positive proof available is Stage 0's in-process DOM focus.
    //   · `not_editable` — has TWO producers, not one: (a) our own window with no
    //                    editable DOM focus, reported at Stage 0 by
    //                    `preflight::self_window_no_input`; and (b) a THIRD-PARTY
    //                    window where Stage 1b proves it — a menu/move-size mode is
    //                    up, or nothing holds keyboard focus at all. So a third-party
    //                    app CAN read `not_editable`; it simply can never read
    //                    `editable`.
    //   · `unknown`    — the overwhelming majority of third-party readings.
    //   · absent       — never probed (deferred, admission refusal, disk replay).
    //
    // ⚠️ Do not re-shorten this to 「third parties are unknown」. That shorter
    // sentence is the one that was wrong, and it reads more quotable than it is.
    //
    // 🔴 UPDATED BY IJ-05 (2026-08-08) — the bill above is PART-PAID, and only the
    // part that was actually measured. The paragraph used to end 「with MSAA unwired,
    // the strong tier is reachable ONLY by speaking into FlowMic's own window」. MSAA
    // is now wired, so:
    //   · `editable` — our own window (Stage 0, in-process DOM focus) OR a
    //                  third-party window where MSAA positively identified an
    //                  enabled, writable TEXT element holding focus.
    //   · everything else in the list above is UNCHANGED.
    // MSAA is consulted ONLY here, on the REPORT, and `msaa_focus::upgrade` can make
    // exactly one transition — `Unknown → Input`. It cannot reach `NotInput`, so it
    // cannot reach `refusal_for`, so no verdict moves (§A-5). That is asserted
    // exhaustively over every (base, verdict) pair in `msaa_focus`'s tests, not
    // promised here.
    //
    // ⚠️ [unverified] HOW BIG the new strong tier is in the field. The IJ-03 spike
    // measured that chrome / Cursor / explorer / XshellCore CAN be told apart, and
    // that 360极速浏览器X (360 Speed Browser X) and WeChat cannot (they answer with the window shell, which
    // `judge` rejects by construction) — but the ordinary-user configuration
    // (Medium-integrity FlowMic reading a Medium-integrity target) has never been
    // measured on any machine, and IJ-03b could not measure it either. So the honest
    // statement is 「some third-party apps now reach the strong tier」, and NOT a
    // percentage. Do not let anyone write one here without a measurement.
    // 🔴 TWO COSTS THIS INTRODUCES, named because 「no verdict moved」 invites a reader
    // to conclude 「nothing changed」, and two things did (adversarial review
    // 2026-08-08):
    //
    // ① UP TO `MSAA_BUDGET_MS` OF NEW BLOCKING WORK now sits between Stage 1b and the
    //    keystroke, under the process-wide inject gate, on the MAJORITY path (the
    //    guard below is `Unknown`, and the note above calls that the overwhelming
    //    majority of third-party readings). That WIDENS the existing TOCTOU window
    //    between reading the focus and typing into it: `INJECT_FOCUS_LOST` and
    //    mis-targeted keystrokes are probabilistic, and this makes them marginally
    //    more likely. The budget is [unverified] on every machine so far.
    //
    // ② THE IMAGE PATH IS DELIBERATELY NOT WIRED, and the asymmetry is user-visible.
    //    `inject_image_with_probe` ends `.with_evidence(Some(state))` with no
    //    `upgrade`, so in the SAME window at the SAME instant a sentence can report
    //    `editable` while a pasted picture reports `unknown` — the timeline will show
    //    「✓ injected → Cursor (confirmed input-capable)」 for one and 「delivered
    //    (unconfirmed)」 for the
    //    other. Why it is still right: the image path's `probe()` runs AFTER
    //    `stage1_focus`, and the image policy NEVER refuses (owner 2026-07-29), so a
    //    stronger instrument there changes no behaviour and only buys a second COM
    //    round-trip. ⇒ A DECISION, not an oversight — but one that has to be stated,
    //    because a user comparing two adjacent rows can see it.
    // The MSAA reading is kept for Stage 1c's password check (DW-2).
    let mut msaa_reading = None;
    let evidence = if self_window {
        Some(crate::inject::target_probe::FocusInputState::Input)
    } else {
        // Only asked when Stage 1b was inconclusive: `upgrade` is the identity for
        // every other input, so paying for a COM round-trip would buy nothing. This
        // keeps the cost off the refusal path and off our own window entirely.
        if state == Some(crate::inject::target_probe::FocusInputState::Unknown) {
            let (verdict, reading) = crate::inject::msaa_focus::msaa_verdict_and_reading();
            msaa_reading = reading;
            crate::inject::msaa_focus::upgrade(state, verdict)
        } else {
            state
        }
    };

    // ── Stage 1c (DW-2): what kind of field holds the focus ───────────
    // A password box or a console in Mark mode refuses here, before the
    // clipboard or the keyboard is touched; an xterm.js terminal panel is a
    // console for the line-break rule. Not asked for our own window (Stage 0
    // knew it exactly). Every reading that did not answer changes nothing
    // (`inject/field_check.rs`, pinned by `field_check_tests.rs`).
    let sight = if self_window {
        crate::inject::text_route::ConsoleSight::NotSeen
    } else {
        let field = crate::inject::field_check::field_facts(msaa_reading.as_ref());
        if let Some(refused) = field.refusal(evidence) {
            return (refused, RefusalOrigin::FieldCheck);
        }
        field.console_sight()
    };
    #[cfg(test)]
    if let Some(outcome) = super::delivery_test_sink::capture(text) {
        return (outcome.with_evidence(evidence), RefusalOrigin::Other);
    }
    (
        crate::inject::text_dispatch::type_or_paste(text, app_id, expected_target, sight)
            .with_evidence(evidence),
        RefusalOrigin::Other,
    )
}




/// Stage 1, shared by the text and image paths: take the SPEAKING-locked / live
/// target and force the OS foreground onto it. `Err(outcome)` is the truthful
/// CACHED result for "there was nothing to inject into" — never a silent no-op,
/// and never an `injected` claim for a window we could not reach.
fn stage1_focus(
    locked_hwnd: Option<u64>,
    focus_switcher: FocusSwitcher,
) -> Result<u64, InjectOutcome> {
    #[cfg(target_os = "linux")]
    let locked_hwnd = locked_hwnd.filter(|hwnd| *hwnd != 0).or_else(|| {
        crate::focus::current_foreground_target().map(|(hwnd, _, _)| hwnd)
    });
    let hwnd = match locked_hwnd {
        Some(h) if h != 0 => h,
        _ => {
            return Err(InjectOutcome {
                ok: false,
                mode: InjectMode::Cached,
                error_code: Some(error_codes::INJECT_FOCUS_LOST),
                error_message: Some("Stage-1: no locked/live target HWND".to_string()),
                // The focus read is downstream of here — nothing was asked (§A-4).
                focus_evidence: None,
            });
        }
    };
    if !focus_switcher(hwnd) {
        return Err(InjectOutcome {
            ok: false,
            mode: InjectMode::Cached,
            error_code: Some(error_codes::INJECT_FOCUS_LOST),
            error_message: Some(format!(
                "Stage-1: SetForegroundWindow(hwnd={hwnd}) returned FALSE"
            )),
            focus_evidence: None,
        });
    }
    Ok(hwnd)
}

/// R6 T-4 ②: inject an IMAGE into the focused target.
///
/// The shape deliberately mirrors [`inject_text`] minus Stage 2: there is no
/// SendInput path for a picture, so the clipboard is not a *fallback* here — it
/// is the only path. Everything else is identical and non-negotiable:
///
///   - the payload is validated and decoded BEFORE Stage 1, so a bad frame
///     never steals the user's foreground or touches their clipboard;
///   - Stage 1 focus failure is CACHED (nothing was **injected**; card L7 — the
///     picture was delivered, it is in this process's memory), not failed;
///   - the paste goes through `ClipboardFallbackClient::paste_image`, which
///     saves and ALWAYS restores the user's clipboard;
///   - what an image `injected` CLAIMS (owner 2026-07-30 ruling, design §3):
///     「delivered to the PC, the paste action was executed, and the file has
///     been saved to the data directory」. Whether the target app
///     then accepts an image paste is the target's business — `WM_RENDERFORMAT`
///     is no longer the ok/fail gate, only forensic evidence. See
///     [`map_image_outcome`].
///
/// Per-app learning is deliberately NOT updated from this path: the store
/// records whether an app prefers SendInput or paste for TEXT, and an app that
/// cannot take a picture must not thereby be marked as rejecting typing.
pub fn inject_image(
    image_b64: &str,
    image_mime: &str,
    locked_hwnd: Option<u64>,
    focus_switcher: FocusSwitcher,
) -> InjectOutcome {
    inject_image_with_probe(
        image_b64,
        image_mime,
        locked_hwnd,
        focus_switcher,
        focused_input_state,
    )
}

/// [`inject_image`] with the target probe injected — the seam the tests drive.
pub fn inject_image_with_probe(
    image_b64: &str,
    image_mime: &str,
    locked_hwnd: Option<u64>,
    focus_switcher: FocusSwitcher,
    probe: TargetProbe,
) -> InjectOutcome {
    // Same gate as the text path — the picture path shares `PENDING`, the
    // clipboard save/restore, and the focused window.
    let _gate = lock_inject_gate();
    // ── Guard: decode + validate before any focus/clipboard side effect ──
    let formats = match image::clipboard_formats(image_b64, image_mime) {
        Ok(f) => f,
        Err(err) => {
            return InjectOutcome {
                ok: false,
                // Non-`cached` mode → the server maps this ok=false to failed.
                mode: InjectMode::Clipboard,
                error_code: Some(error_codes::INJECT_IMAGE_UNSUPPORTED),
                error_message: Some(err.reason()),
                // Refused on the PAYLOAD, before any window was looked at.
                focus_evidence: None,
            };
        }
    };

    // ── Stage 0a (MAC-05): same gate, same reason as the text path ────
    //
    // AFTER the payload validation above and BEFORE Stage 1, so a bad frame is
    // still named as a bad frame (that verdict is platform-independent and
    // cheaper), and so a refusal still costs the user no foreground switch.
    if let Some(refused) = synthetic_input_preflight() {
        return refused;
    }
    // ── The text before (0.5.11): it may still be on its way into a busy window.
    #[cfg(target_os = "windows")]
    if let Some(wait) = crate::inject::clipboard_deliver::not_yet(locked_hwnd) {
        return wait;
    }
    // ── Stage 0b (UIPI): same hook as the text path — Ctrl+V is a SendInput too.
    if let Some(hwnd) = locked_hwnd.filter(|h| *h != 0) {
        if let Some(refused) = uipi_preflight(hwnd) {
            return refused;
        }
    }

    // ── Stage 1: focus ────────────────────────────────────────────────
    let target = match stage1_focus(locked_hwnd, focus_switcher) {
        Ok(hwnd) => hwnd,
        Err(cached) => return cached,
    };

    // ── Stage 1b: what does the focus look like? ─────────────────────
    //
    // v0.2.9 — the PICTURE path used to refuse when the text gate refused, a check
    // borrowed verbatim from the text path above. owner 2026-07-29:「pictures still
    // cannot be injected into the focused input field ... the legacy project could
    // inject successfully」— and that gate is exactly what the legacy
    // line does not have.
    //
    // A picture is delivered by Ctrl+V, and what accepts an image paste is far
    // wider than what accepts typed characters — chat composers, rich editors,
    // canvases, image editors and file panes. And unlike a stray character, a stray
    // Ctrl+V is not an accelerator storm, so the 「don't break anything」 argument that keeps
    // the text gate alive does not apply here either
    // (`docs/decisions/2026-07-29-image-target-policy-differs-from-text.md`).
    //
    // The state is still READ — the forensic line is the point — but
    // `image_refusal_for` refuses nothing. The `if` is kept rather than dropped so
    // that policy stays a named, testable function instead of an absence.
    let state = probe();
    if let Some(code) = image_refusal_for(state) {
        return InjectOutcome {
            ok: false,
            mode: InjectMode::Clipboard,
            error_code: Some(code),
            error_message: Some("picture refused before touching the clipboard".to_string()),
            focus_evidence: Some(state),
        };
    }

    // ── Stage 3 (the only stage an image has): paste it ───────────────
    //
    // IJ-01: the picture path probes and never refuses (owner 2026-07-29), so this
    // reading has ALWAYS been computed and discarded. It now rides the outcome.
    map_image_outcome(ClipboardFallbackClient::for_target(target).paste_image(&formats))
        .with_evidence(Some(state))
}



#[cfg(test)]
#[path = "pipeline_tests.rs"]
mod tests;
