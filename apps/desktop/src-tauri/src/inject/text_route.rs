// SPEC-REF:
//   docs/archive/strategy/2026-08-21-ime-safe-inject-routing-design.md §2 (the content
//     route: CJK/fullwidth text → clipboard paste, pure-ASCII → typing)
//   docs/archive/strategy/2026-08-21-wechat-ime-punctuation-corruption-findings.md
//     (why: a CN-state IME in some TSF apps doubles every fullwidth punctuation
//     mark typed as a VK_PACKET stream and swallows the character after it —
//     measured byte-for-byte on WeChat 4.x with stock Microsoft Wubi; DingTalk
//     reproduces, Feishu does not)
//   *** HUMAN-AUDIT SENSITIVE (injection path) ***
//
// The inject route decision, kept pure so it is provable without a desktop.
//
// 🔴 2026-08-26 — THIS MODULE GREW. It used to answer exactly one question
// (「does this text have to avoid the typed path?」 — `needs_ime_immune_path`,
// unchanged below). It now owns the WHOLE route decision (`route_text`), and
// the default flipped: the clipboard is the road, typing is the exception. The
// long-form reason sits above `route_text`; the short one is that typing fails
// silently and pasting fails visibly.
//
// Deliberately a function of the TEXT alone — no target probe, no app list, no
// IME-state detection. All three alternatives were measured dead or ruled out
// (design §1/§4): cross-process IME-state probes answer a different question
// than they are asked (two APIs, two rounds of measurements, readings decoupled
// from ground truth), an app allowlist has no compatibility story (owner
// 2026-08-21), and post-hoc read-back corrupts first and verifies second. A
// pure text predicate behaves identically for every app that exists today and
// every app that does not yet.

/// Must `text` NEVER be typed as VK_PACKET keystrokes? True when any character
/// is CJK or a fullwidth form — the character classes a Chinese-mode IME takes
/// an interest in.
///
/// ⚠️ 2026-08-26: this is now a stronger statement than 「it pastes」, because
/// everything pastes by default. It is the one rule that overrides the console
/// exception, and it is the one backed by a byte-for-byte measurement.
///
/// The corruption itself keys on FULLWIDTH PUNCTUATION (，。？…), but the
/// trigger here is deliberately the wider CJK families: a hanzi text without
/// punctuation costs nothing extra to paste, and routing the whole family means
/// the decision does not depend on which punctuation marks a given IME happens
/// to mangle (only Microsoft Wubi is measured; Pinyin/Sogou are not).
pub fn needs_ime_immune_path(text: &str) -> bool {
    text.chars().any(is_cjk_or_fullwidth)
}

/// The routed character classes, block by block. Each range below is asserted
/// in the tests; extending the set means adding a test row, not just a range.
///
/// ⚠️ DELIBERATELY NOT INCLUDED: General Punctuation (U+2000–U+206F — the …
/// U+2026, — U+2014 and curly quotes a Chinese IME also produces). Real CJK
/// output containing them virtually always carries hanzi too (which routes),
/// while English prose with smart quotes would be pushed onto the paste path
/// for a corruption never observed on Latin text. If a measurement ever shows
/// a CN-state IME mangling those marks in pure-Latin text, add the block WITH
/// the measurement, not on suspicion.
fn is_cjk_or_fullwidth(c: char) -> bool {
    matches!(u32::from(c),
        0x1100..=0x11FF     // Hangul Jamo
        | 0x2E80..=0x2FDF   // CJK Radicals Supplement + Kangxi Radicals
        | 0x3000..=0x303F   // CJK Symbols and Punctuation (。、「」 and IDEOGRAPHIC SPACE)
        | 0x3040..=0x30FF   // Hiragana + Katakana
        | 0x3130..=0x318F   // Hangul Compatibility Jamo
        | 0x31C0..=0x31EF   // CJK Strokes
        | 0x31F0..=0x31FF   // Katakana Phonetic Extensions
        | 0x3200..=0x33FF   // Enclosed CJK Letters/Months + CJK Compatibility
        | 0x3400..=0x4DBF   // CJK Unified Ideographs Extension A
        | 0x4E00..=0x9FFF   // CJK Unified Ideographs
        | 0xAC00..=0xD7AF   // Hangul Syllables
        | 0xF900..=0xFAFF   // CJK Compatibility Ideographs
        | 0xFE10..=0xFE1F   // Vertical Forms (presentation punctuation)
        | 0xFE30..=0xFE4F   // CJK Compatibility Forms
        | 0xFF00..=0xFFEF   // Halfwidth and Fullwidth Forms (，？！ and fullwidth ASCII)
        | 0x20000..=0x3FFFF // CJK Unified Ideographs Extensions B..H (astral)
    )
}

// ─────────────────────────────────────────────────────────────────────────────
// THE WHOLE ROUTE DECISION (2026-08-26) — the default flipped.
//
// Until today the default was TYPING and the clipboard was the exception. It is
// now the other way round, and the reason is a failure-mode asymmetry, not a
// preference:
//
//   · TYPING fails SILENTLY. `SendInput` returning Ok(n) means 「Windows queued
//     n events」, never 「the target received n characters」. Two independent
//     measured corruptions ride that gap — a CN-state IME doubling fullwidth
//     punctuation in some TSF apps (2026-08-21, WeChat/DingTalk), and an
//     Electron target dropping synthesised keystrokes outright (2026-08-26,
//     owner on Cursor: 「注入的时候里面会少了很多的英文字符」). In BOTH cases we
//     report success. There is no receipt to be had: a post-hoc read-back can
//     only ever say YES (`inject/readback.rs`), so 「I could not tell」 and 「it
//     worked」 are the same value at this seam. R11 says a verdict whose
//     evidence never reached the layer making it is right only by accident.
//
//   · PASTING fails VISIBLY. It cannot half-arrive: either the target takes the
//     clipboard content or nothing appears and the user sees it and says the
//     sentence again. Its real cost is that it borrows the user's clipboard —
//     which is why `clipboard_snapshot.rs` saves and restores it, and why
//     `ClipboardSnapshot::unrecoverable()` exists to say when that promise
//     could not be kept.
//
// A defect the user cannot see beats a defect the user can see, every time. So
// the clipboard becomes the road and typing becomes the exception.
//
// ⚠️ WHAT THIS COSTS, said out loud rather than discovered later: every text
// injection now takes over the clipboard for the ~100ms of the paste (19 real
// injections measured 91–127ms, `2026-08-22-clipboard-restore-race-findings.md`)
// and restores it afterwards. That used to be the minority path. The user is
// told about it in the desktop settings rather than left to notice.
// ─────────────────────────────────────────────────────────────────────────────

/// Which physical path a piece of text takes into the focused window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextRoute {
    /// Put it on the clipboard and press Ctrl+V. The default.
    Paste(PasteReason),
    /// Synthesise VK_PACKET keystrokes. The documented exception only.
    Type(TypeReason),
}

/// Why a paste was chosen. Rides the forensic line, so a log can answer
/// 「why did this one go by clipboard」 without anyone re-deriving the rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PasteReason {
    /// The text carries CJK/fullwidth characters that a CN-state IME mangles
    /// when typed. The one rule that overrides everything below it.
    ImeUnsafeText,
    /// This app returned a hard error from `SendInput` before, so typing here
    /// is not merely unverifiable — it is known broken.
    TypingHardRejected,
    /// No reason to do anything else. The default since 0.3.32.
    DefaultPath,
}

/// Why typing was chosen — there is exactly one such reason today, and it is
/// an enum rather than a bool so that adding a second one cannot be done
/// without naming it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TypeReason {
    /// The target is a console/terminal host. See [`is_console_target`].
    ConsoleTarget,
}

impl PasteReason {
    /// The phrase the forensic line carries. Kept here beside the rule that
    /// produces it so the two cannot drift (anti-façade ④: a comment asserting
    /// behaviour elsewhere needs an anchor — this IS the anchor).
    pub fn forensic_phrase(self) -> &'static str {
        match self {
            PasteReason::ImeUnsafeText => {
                "ime-safe content route: text carries CJK/fullwidth chars, and a CN-state IME in \
                 some TSF apps doubles typed fullwidth punctuation and swallows the next char — \
                 docs/archive/strategy/2026-08-21-ime-safe-inject-routing-design.md"
            }
            PasteReason::TypingHardRejected => {
                "this app hard-rejected SendInput before (per-app learning), so typing here is \
                 known broken rather than merely unverifiable"
            }
            PasteReason::DefaultPath => {
                "default path since 0.3.32: a typed injection cannot be verified (SendInput Ok \
                 means Windows queued the events, not that the target received them) and its \
                 failures are silent — measured on Cursor 2026-08-26 and WeChat 2026-08-21"
            }
        }
    }
}

/// The route decision, whole and pure, so it is provable without a desktop.
///
/// Ordering is the contract, and each rule is here because the one above it
/// could not answer:
///
///   1. [`needs_ime_immune_path`] — a MEASURED corruption. Wins over
///      everything, including the console exception: CJK into a terminal still
///      pastes.
///   2. `typing_hard_rejected` — the OS itself refused our keystrokes in this
///      app. Beats the exception for the same reason: the exception is a
///      preference, this is a fact.
///   3. [`is_console_target`] — the ONE documented exception (owner-approved
///      2026-08-26: keep an exception with a stated reason rather than a
///      blanket rule).
///   4. Otherwise paste.
///
/// ⚠️ Rules 2 and 4 both end in a paste, so rule 2 changes nothing except
/// whether rule 3 gets to speak. That is its entire remaining job and it is
/// stated here rather than left as a branch that looks redundant.
pub fn route_text(text: &str, app_id: Option<&str>, typing_hard_rejected: bool) -> TextRoute {
    if needs_ime_immune_path(text) {
        return TextRoute::Paste(PasteReason::ImeUnsafeText);
    }
    if typing_hard_rejected {
        return TextRoute::Paste(PasteReason::TypingHardRejected);
    }
    if is_console_target(app_id) {
        return TextRoute::Type(TypeReason::ConsoleTarget);
    }
    TextRoute::Paste(PasteReason::DefaultPath)
}

/// The console/terminal exception: is `app_id` (an executable basename without
/// `.exe`, from `focus::tracker::current_app_name`) a console host?
///
/// ── WHY AN EXCEPTION AT ALL, AND WHY THIS ONE ────────────────────────────────
///
/// Ctrl+V is a CONTENDED key inside a console in a way it is not in an ordinary
/// edit control. What Ctrl+V does there is decided by whatever program is
/// running INSIDE the console — vim takes it for visual-block, less for
/// literal-next, emacs -nw for quoted-insert, and any raw-mode TUI may claim it
/// — and we cannot see that program. Typed characters are not contended: a
/// console input path delivers them whatever is running.
///
/// 🔴 [unverified] — say it plainly: NOBODY HAS MEASURED Ctrl+V failing in any
/// of these targets. The list is reasoning about a mechanism, not a reading.
/// The falsifier is cheap and named: if a console target is ever measured
/// DROPPING typed ASCII, delete it from this list (or delete the list). Do not
/// answer it by adding a probe — cross-process probes of the target input state
/// have been measured dead twice (design §1/§4).
///
/// ⚠️ THE RISK OF THIS LIST, since an app allowlist was explicitly ruled out
/// for the 2026-08-21 routing: a WRONG entry here means we type into an app
/// that should have pasted, i.e. exactly the silent corruption the default now
/// exists to avoid. Two things bound the blast radius, and neither is luck:
///   · rule 1 runs first, so this list can never touch CJK/fullwidth text;
///   · rule 2 runs first, so an app that hard-rejects typing escapes the list
///     after one attempt.
/// What is left is ASCII into an app we NAMED. That is a bounded, auditable
/// wrong-answer set, which is what the 2026-08-21 rejection of allowlists was
/// really about — that list would have had to enumerate every app that
/// corrupts, including ones not yet written.
///
/// Matching is case-insensitive because the basename keeps the executable own
/// casing (`WindowsTerminal`, `Hyper`, `MobaXterm`) — comparing it raw is the
/// kind of ruler error this repo has paid for repeatedly.
pub fn is_console_target(app_id: Option<&str>) -> bool {
    let Some(id) = app_id else { return false };
    CONSOLE_TARGETS
        .iter()
        .any(|known| id.eq_ignore_ascii_case(known))
}

/// Console hosts, by executable basename (no `.exe`). Extending this list means
/// adding a test row, and means accepting the risk stated on
/// [`is_console_target`] for that app.
const CONSOLE_TARGETS: &[&str] = &[
    // Windows own
    "cmd",
    "conhost",
    "openconsole",
    "powershell",
    "pwsh",
    "windowsterminal",
    "wt",
    // third-party terminal emulators
    "alacritty",
    "conemu",
    "conemu64",
    "hyper",
    "kitty",
    "mintty",
    "mobaxterm",
    "putty",
    "tabby",
    "terminus",
    "wezterm",
    "wezterm-gui",
    "xshell",
    // SSH/serial clients whose window IS a terminal
    "securecrt",
];

// ─────────────────────────────────────────────────────────────────────────────
// A LINE BREAK INTO A CONSOLE IS A COMMAND BEING RUN (D-MKT-5, 2026-11-05)
//
// Measured on Windows 10 19045, cmd in conhost: a two-paragraph text was typed
// with a line break between the paragraphs, cmd ran the first paragraph as a
// command, and the phone and the PC both reported success
// (docs/marketing/05b-defects-found.md D-MKT-5). NR-253 had already measured
// that Shift+Enter runs the line in cmd exactly like Enter (block above).
//
// No mechanism inserts a line break into a console without submitting it, for
// the whole class: cmd has no bracketed paste and no continuation key, and
// PSReadLine's Shift+Enter continuation holds only while PSReadLine is the
// program reading input, which we cannot see (`is_console_target`, 「WHY AN
// EXCEPTION AT ALL」). Refusing is worse: no existing error code says this, so
// a refusal would name a false reason. So each run of line breaks becomes ONE
// space before routing, on every road into a console. The words all arrive, in
// order, on one line that waits for the user's own Enter.
//
// Contract: docs/rebuild/07-DESKTOP-SPEC.md §2 「控制台目标的换行」, which also
// lists what this does NOT cover.
// ─────────────────────────────────────────────────────────────────────────────

/// `text` with its line breaks replaced for a console target, and how many
/// runs were replaced (for the forensic line).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlattenedLineBreaks {
    pub text: String,
    pub runs: usize,
    /// What made the target a console when its process name did not
    /// ([`is_console_target`]); said on the forensic line. `NotSeen` = the name.
    pub by: ConsoleSight,
}

/// What Stage 1c saw that makes a target a console whatever its process name
/// says (`field_check::FieldFacts::console_sight`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ConsoleSight {
    /// Nothing beyond the name.
    #[default]
    NotSeen,
    /// The foreground window is a classic console (NR-255 gap 1).
    WindowClass,
    /// The focused element is an xterm.js terminal (VS Code, Cursor, Windsurf
    /// terminal panel; NR-255 gap 2).
    TerminalPanel,
}

/// `Some` iff the target is a console — `app_id` is a console target
/// ([`is_console_target`]) or `sight` says it is one whatever process it
/// reports ([`ConsoleSight`]) — AND `text` carries a CR or LF. Each maximal run of CR/LF characters (so `\r\n`, `\n\n`
/// and `\r\n\r\n` alike) becomes exactly one ASCII space; nothing else in the
/// text changes. CR and LF are exactly the characters the typed path turns into
/// keystrokes (`SendInputClient::type_text` splits on `['\r', '\n']`); other
/// vertical whitespace (U+000B, U+0085, U+2028…) is typed as a character there
/// and is left alone here.
///
/// Platform-free on purpose: the Windows-only decision is the caller's
/// (`text_dispatch::type_or_paste` passes true only on Windows).
pub fn flatten_line_breaks_for_console(
    text: &str,
    app_id: Option<&str>,
    sight: ConsoleSight,
) -> Option<FlattenedLineBreaks> {
    let by_name = is_console_target(app_id);
    if !(by_name || sight != ConsoleSight::NotSeen) || !text.contains(['\r', '\n']) {
        return None;
    }
    let mut out = String::with_capacity(text.len());
    let mut runs = 0usize;
    let mut in_run = false;
    for c in text.chars() {
        if c == '\r' || c == '\n' {
            if !in_run {
                out.push(' ');
                runs += 1;
                in_run = true;
            }
        } else {
            out.push(c);
            in_run = false;
        }
    }
    let by = if by_name { ConsoleSight::NotSeen } else { sight };
    Some(FlattenedLineBreaks { text: out, runs, by })
}

impl FlattenedLineBreaks {
    /// The forensic note. Its prefix is the grep anchor named in the contract.
    pub fn forensic_note(&self, app_id: Option<&str>) -> String {
        format!(
            "console line breaks flattened: {} line-break run(s) sent as single spaces to console \
             target {:?}{}, because a line break there is an Enter that runs the text before it \
             (D-MKT-5, docs/rebuild/07-DESKTOP-SPEC.md §2)",
            self.runs,
            app_id.unwrap_or("-"),
            match self.by {
                ConsoleSight::NotSeen => "",
                ConsoleSight::WindowClass => " by window class ConsoleWindowClass",
                ConsoleSight::TerminalPanel => " by its focused xterm.js terminal element",
            },
        )
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// WHICH KEYSTROKE A TYPED LINE BREAK BECOMES (NR-253, 2026-10-14)
//
// Only the TYPED path has this question. A paste carries the text's own line
// breaks as characters and presses no Enter at all, and paste is the default
// road (`route_text`), so this answers for the two places typing still runs:
// the console exception (ASCII into a terminal) and the fallback after a
// failed paste — which can land in ANY app, chat boxes included.
//
// Shift+Enter everywhere, plain Enter only for targets MEASURED to need it.
// Not a table of chat apps: a chat table would have to name every chat and AI
// input that exists or will exist (and an IDE's AI panel shares a process
// with its editor), and its failure — a missing entry — sends someone's
// half-finished message. An allow-list fails the other way: a missing entry
// gives that app Shift+Enter, which is NOT always harmless (corrected after
// review, 2026-10-14; the mechanisms are the apps' documented bindings, not
// measured here): it RUNS the cell in Jupyter / Colab / VS Code notebooks and
// leaves the next cell in command mode, where the following letters act as
// commands; it runs the line in a Python terminal from a VS Code .py editor;
// in Excel it commits the cell and moves up, and the rest of the text
// overwrites that cell. Kept anyway: the typed path reaches those apps only
// after a paste already failed (or for ASCII into a console), and a sent chat
// message cannot be undone. Measured on this machine, 2026-10-14
// (docs/strategy/2026-10-14-nr253-safe-line-breaks.md):
//   · Chromium textarea / contenteditable with an Enter-to-send handler:
//     Shift+Enter → a new line, nothing sent; plain Enter → sent (control).
//   · conhost cmd: Shift+Enter runs the line exactly like Enter (no change).
//   · conhost pwsh (PSReadLine): Shift+Enter continues the input, nothing
//     runs until the user's own Enter — strictly safer than Enter.
//   · Windows 11 Notepad: Shift+Enter stores U+000B (a soft break), plain
//     Enter a real CR ⇒ the one entry below. Its AI prompt box runs in the
//     same process, so it gets plain Enter too — which submits that prompt.
// ⚠️ D-MKT-5 (2026-11-05): on Windows the console half above no longer
// happens — a console target's line breaks are flattened to spaces before
// routing (`flatten_line_breaks_for_console`, below), because the cmd row
// above means a typed break there RUNS the line. This keystroke choice now
// only answers for the fallback after a failed paste into a non-console app.
// ─────────────────────────────────────────────────────────────────────────────

/// The line-break keystroke for typed text going to `app_id` (an executable
/// basename without `.exe`, as for [`is_console_target`]). Unknown or absent
/// target ⇒ Shift+Enter: we cannot tell whether Enter sends there, and that
/// is the irreversible way to be wrong.
pub fn line_break_key_for(app_id: Option<&str>) -> crate::inject::sendinput::LineBreakKey {
    use crate::inject::sendinput::LineBreakKey;
    let measured_plain = app_id.is_some_and(|id| {
        PLAIN_ENTER_TARGETS
            .iter()
            .any(|known| id.eq_ignore_ascii_case(known))
    });
    if measured_plain {
        LineBreakKey::Enter
    } else {
        LineBreakKey::ShiftEnter
    }
}

/// Targets measured to need a plain Enter for a real line break, by
/// executable basename (no `.exe`). Adding a row needs a measurement that
/// Shift+Enter is wrong there AND a stated account of what plain Enter does in
/// every input that app hosts (Notepad's own AI prompt box submits on Enter).
const PLAIN_ENTER_TARGETS: &[&str] = &[
    // Windows 11 Notepad (and classic notepad.exe — same basename). Measured
    // 2026-10-14: Shift+Enter → U+000B in the document, Enter → CR.
    "notepad",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pure_ascii_keeps_the_typing_path() {
        assert!(!needs_ime_immune_path("hello world 123"));
        assert!(!needs_ime_immune_path("git commit -m \"fix: x\" && echo done!?"));
        assert!(!needs_ime_immune_path(""));
    }

    #[test]
    fn ascii_punctuation_is_not_fullwidth_punctuation() {
        // The halfwidth marks the corruption was never observed on stay typed.
        assert!(!needs_ime_immune_path("a, b. c? d! e; f:"));
    }

    #[test]
    fn hanzi_routes_even_without_punctuation() {
        assert!(needs_ime_immune_path("好的"));
    }

    #[test]
    fn the_measured_corruption_text_routes() {
        // The exact test text from the findings report — every mark that was
        // doubled on the real device is in one of the routed blocks.
        assert!(needs_ime_immune_path(
            "在里面也是等过山车，你钱留在外面也是一样。所以你说哪个对呢？"
        ));
    }

    #[test]
    fn a_single_fullwidth_mark_in_latin_text_routes() {
        // U+FF0C fullwidth comma / U+3002 ideographic full stop — the two marks
        // measured doubling — route even with no hanzi around them.
        assert!(needs_ime_immune_path("ok，done"));
        assert!(needs_ime_immune_path("done。"));
        assert!(needs_ime_immune_path("really？"));
    }

    #[test]
    fn kana_hangul_and_astral_cjk_route() {
        assert!(needs_ime_immune_path("テスト"));   // Katakana
        assert!(needs_ime_immune_path("ひらがな")); // Hiragana
        assert!(needs_ime_immune_path("한국어"));   // Hangul syllables
        assert!(needs_ime_immune_path("𠀀"));       // U+20000, Extension B
    }

    #[test]
    fn general_punctuation_alone_does_not_route() {
        // The documented exclusion: … — and curly quotes are shared with Latin
        // typography and unmeasured; they must not push English prose onto the
        // paste path. (Real CJK output carrying them also carries hanzi.)
        assert!(!needs_ime_immune_path("wait… “sure” — fine"));
    }

    #[test]
    fn emoji_do_not_route() {
        // Emoji are astral but not CJK; typing them is measured-safe (the
        // sendinput tests cover surrogate pairs) and they appear in Latin chats.
        assert!(!needs_ime_immune_path("nice 😀🎉"));
    }
}

// ── the whole-decision function (2026-08-26): the default is now the paste ────
#[cfg(test)]
mod route_tests {
    use super::*;

    fn paste_reason(text: &str, app: Option<&str>, rejected: bool) -> PasteReason {
        match route_text(text, app, rejected) {
            TextRoute::Paste(r) => r,
            TextRoute::Type(t) => panic!("expected a paste, got Type({t:?})"),
        }
    }

    #[test]
    fn plain_english_into_an_ordinary_app_now_pastes() {
        // THE FLIP, asserted at the point that decides it. This exact input —
        // pure-ASCII English into a non-console app — is what the owner reported
        // losing characters in Cursor on 2026-08-26, and until today it typed.
        assert_eq!(
            route_text("Let me know if that works for you.", Some("Cursor"), false),
            TextRoute::Paste(PasteReason::DefaultPath),
        );
    }

    #[test]
    fn an_app_we_know_nothing_about_pastes() {
        assert_eq!(
            paste_reason("hello", None, false),
            PasteReason::DefaultPath,
            "no app identity is not a reason to take the unverifiable path",
        );
    }

    #[test]
    fn a_console_target_is_the_one_exception_and_it_types() {
        for term in ["cmd", "pwsh", "WindowsTerminal", "Alacritty", "MobaXterm"] {
            assert_eq!(
                route_text("git status", Some(term), false),
                TextRoute::Type(TypeReason::ConsoleTarget),
                "{term} is a console host",
            );
        }
    }

    #[test]
    fn the_console_list_is_matched_case_insensitively() {
        // The basename keeps the executable own casing, so a raw compare would
        // have silently excluded every capitalised entry — the ruler error this
        // repo keeps paying for. Reverse control: a near-miss must NOT match.
        assert!(is_console_target(Some("WINDOWSTERMINAL")));
        assert!(is_console_target(Some("windowsterminal")));
        assert!(!is_console_target(Some("windowsterminalx")));
        assert!(!is_console_target(Some("terminal")));
        assert!(!is_console_target(None));
    }

    #[test]
    fn cjk_into_a_console_still_pastes_the_measured_rule_wins() {
        // Rule 1 over rule 3. If this ever reverses, the 2026-08-21 WeChat-class
        // corruption comes back inside terminals and nothing would report it.
        assert_eq!(
            paste_reason("提交，然后推送。", Some("WindowsTerminal"), false),
            PasteReason::ImeUnsafeText,
        );
    }

    #[test]
    fn an_app_that_hard_rejected_typing_pastes_even_if_it_is_a_console() {
        // Rule 2 over rule 3: the exception is a preference, a hard rejection is
        // a fact. Without this, a console where SendInput physically fails would
        // be sent back to typing for ever.
        assert_eq!(
            paste_reason("ls -la", Some("cmd"), true),
            PasteReason::TypingHardRejected,
        );
    }

    // ── NR-253: a typed line break must never be a send ──────────────────────

    #[test]
    fn chat_and_unknown_targets_get_shift_enter() {
        use crate::inject::sendinput::LineBreakKey;
        // Real process basenames of Enter-to-send inputs, plus an IDE whose AI
        // panel shares the editor's process, plus "no idea where focus is".
        let ids = [
            "slack", "ms-teams", "Teams", "WeChat", "Weixin", "Discord", "chrome", "msedge",
            "Code", "Cursor", "Telegram", "WindowsTerminal", "pwsh", "",
        ];
        for id in ids {
            assert_eq!(line_break_key_for(Some(id)), LineBreakKey::ShiftEnter, "{id:?}");
        }
        assert_eq!(line_break_key_for(None), LineBreakKey::ShiftEnter);
    }

    #[test]
    fn only_measured_targets_get_plain_enter() {
        use crate::inject::sendinput::LineBreakKey;
        // Case-insensitive: Windows 11 Notepad reports "Notepad".
        for id in ["Notepad", "notepad", "NOTEPAD"] {
            assert_eq!(line_break_key_for(Some(id)), LineBreakKey::Enter, "{id}");
        }
        // A prefix or substring is not the app.
        assert_eq!(line_break_key_for(Some("notepad++")), LineBreakKey::ShiftEnter);
        assert_eq!(line_break_key_for(Some("Notepads")), LineBreakKey::ShiftEnter);
    }

    // ── D-MKT-5: a line break into a console must not be a submitted line ────

    #[test]
    fn console_line_breaks_become_one_space_per_run() {
        // The D-MKT-5 repro text, exactly as the phone sent it.
        let repro = "V01 block one. First paragraph: the export job runs every night at two and \
                     writes a CSV to the shared folder.\nSecond paragraph: please add a check that \
                     stops the job when the folder is missing, and report it in the log.";
        let flat = flatten_line_breaks_for_console(repro, Some("cmd"), ConsoleSight::NotSeen).expect("cmd is a console");
        assert!(!flat.text.contains(['\r', '\n']), "{:?}", flat.text);
        assert_eq!(flat.text, repro.replace('\n', " "));
        assert_eq!(flat.runs, 1);
        // Every spelling of a break, and runs of them (a blank line between
        // paragraphs), collapse to ONE space per run; nothing else moves.
        for (input, want, runs) in [
            ("a\r\nb", "a b", 1),
            ("a\rb", "a b", 1),
            ("a\n\nb", "a b", 1),
            ("a\r\n\r\nb\nc", "a b c", 2),
            ("\nleading", " leading", 1),
            ("rm -rf build\n", "rm -rf build ", 1),
            ("  indented\n\tline", "  indented \tline", 1),
        ] {
            let got = flatten_line_breaks_for_console(input, Some("WindowsTerminal"), ConsoleSight::NotSeen).unwrap();
            assert_eq!((got.text.as_str(), got.runs), (want, runs), "{input:?}");
        }
    }

    /// NR-255 gap 1: a classic console window started directly as ssh/python/
    /// wsl reports that program's name, which is not on the list; its window
    /// class alone makes it a console.
    #[test]
    fn a_console_window_is_a_console_whatever_its_process_name() {
        for app in [Some("ssh"), Some("python"), Some("wsl"), None] {
            assert_eq!(flatten_line_breaks_for_console("a\nb", app, ConsoleSight::NotSeen), None, "{app:?}");
            let flat = flatten_line_breaks_for_console("a\nb", app, ConsoleSight::WindowClass).expect("console window");
            assert_eq!((flat.text.as_str(), flat.runs, flat.by), ("a b", 1, ConsoleSight::WindowClass));
            assert!(flat.forensic_note(app).contains("by window class ConsoleWindowClass"));
        }
        let named = flatten_line_breaks_for_console("a\nb", Some("cmd"), ConsoleSight::WindowClass).unwrap();
        assert_eq!(named.by, ConsoleSight::NotSeen, "a listed name keeps its own reason");
        assert!(!named.forensic_note(Some("cmd")).contains("window class"));
    }

    /// NR-255 gap 2: an xterm.js terminal panel inside an editor process
    /// (`code`, `Cursor`) is a console for the line-break rule; the same
    /// editor without that sight keeps its line breaks.
    #[test]
    fn an_editor_terminal_panel_is_a_console_and_the_editor_is_not() {
        for app in [Some("Code"), Some("Cursor"), Some("Windsurf")] {
            assert_eq!(flatten_line_breaks_for_console("a\nb", app, ConsoleSight::NotSeen), None, "{app:?}");
            let flat = flatten_line_breaks_for_console("a\r\nb\nc", app, ConsoleSight::TerminalPanel)
                .expect("terminal panel");
            assert_eq!((flat.text.as_str(), flat.runs, flat.by), ("a b c", 2, ConsoleSight::TerminalPanel));
            assert!(flat.forensic_note(app).contains("xterm.js terminal"));
        }
    }

    #[test]
    fn console_flattening_leaves_everything_else_alone() {
        // Single-line text into a console: no change at all (10/10 exact on cmd).
        assert_eq!(flatten_line_breaks_for_console("git status", Some("cmd"), ConsoleSight::NotSeen), None);
        // Not a console: line breaks are the target's business (paste carries
        // them as characters; NR-253 picks the typed keystroke).
        assert_eq!(flatten_line_breaks_for_console("a\nb", Some("Code"), ConsoleSight::NotSeen), None);
        assert_eq!(flatten_line_breaks_for_console("a\nb", Some("notepad"), ConsoleSight::NotSeen), None);
        assert_eq!(flatten_line_breaks_for_console("a\nb", None, ConsoleSight::NotSeen), None);
        // Other vertical whitespace is not a keystroke on the typed path.
        assert_eq!(flatten_line_breaks_for_console("a\u{2028}b\u{0B}c", Some("cmd"), ConsoleSight::NotSeen), None);
    }

    #[test]
    fn every_paste_reason_carries_a_distinct_forensic_phrase() {
        // Three reasons that arrive at the same physical path — if their forensic
        // phrases collapsed, a log could no longer answer WHICH rule fired, and
        // 「why did this one paste」 is the only question this line exists for.
        let phrases = [
            PasteReason::ImeUnsafeText.forensic_phrase(),
            PasteReason::TypingHardRejected.forensic_phrase(),
            PasteReason::DefaultPath.forensic_phrase(),
        ];
        for (i, a) in phrases.iter().enumerate() {
            assert!(!a.is_empty());
            for b in phrases.iter().skip(i + 1) {
                assert_ne!(a, b, "two rules must not be indistinguishable in the log");
            }
        }
    }
}
