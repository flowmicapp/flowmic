// verify/lint/platform-cfg-count.mjs
// Pin how many conditionally-compiled non-Windows branches exist in the desktop
// crate, so that adding one cannot pass unnoticed.
//
// ── WHAT THIS DEFENDS AGAINST ────────────────────────────────────────────────
// Every gate in this repo runs on Windows. Code behind `#[cfg(not(windows))]`,
// `#[cfg(unix)]` or `#[cfg(target_os = "macos")]` is NOT COMPILED there, so for
// that code `cargo test` on the lead box has exactly zero proving power — a
// syntax error inside such a branch is green. That is not a defect in the gate;
// it is what conditional compilation means. It is invisible by construction.
//
// Three cases in a single day (2026-08-10) made the cost concrete:
//   - two tests asserted path semantics that only hold on Windows: the Mac said
//     `574 passed; 2 failed` on the very tree where Windows said `593 passed`;
//   - credentials are stored as plaintext only off Windows (the protect function
//     is the identity branch there), and nothing on Windows can observe that;
//   - a comment on the non-Windows `confirm_quit` arm asserted "there is no tray
//     there either, so this branch is never reached in practice" — while macOS
//     reaches it on every tray Quit.
//
// ── WHAT THIS IS, STATED PLAINLY: A TRIPWIRE, NOT A PROOF ────────────────────
// 🔴 This gate cannot verify anything about macOS. It only makes the count
// visible. Editing the constant below is a one-line way to make it green without
// running anything on a Mac — that is not a hole to be plugged, it is the point:
// the same shape as this repo's protocol event-count and error-code-count
// guards. Their value is that changing the number forces you to read the note
// attached to it. Whoever bumps this one reads: run it on the Mac.
//
// ⚠️ Do not describe this gate as "macOS is covered". Say what it does: it
// counts. The only honest judge of a non-Windows branch is a run on the Mac —
// `./scripts/mac-verify.sh` on that machine (see docs/archive/FLEET.md §3).
//
// ── WHAT IT CANNOT SEE (and why the stricter design was rejected) ────────────
// Changing the BODY of an existing branch does not move the count, so this gate
// stays silent on it. The stricter alternative — record the rust subtree hash of
// the last all-green Mac run and fail when it drifts — was considered and
// deliberately NOT built: those branches live in 31 files including `inject/`
// and `shell/`, which change most days, so the gate would be red almost always.
// This repo has already paid for that mistake once and wrote the rule down:
// a gate that is red on arrival is ignored by the next day, which is worse than
// no gate, because it also teaches people to skim past red output.
//
// So the boundary is: this catches a NEW platform branch appearing. Verifying
// what any branch actually does remains a Mac run, enforced socially in FLEET.md
// and not here. Do not widen this comment into a claim the scanner cannot back.

import path from 'node:path';
import { ROOT, walk, readText, rel } from './_util.mjs';
import { refuseDirectRun } from '../../scripts/module-entrypoint-guard.mjs';

// `node verify/lint/platform-cfg-count.mjs` evaluates this file and exits 0
// without counting anything. On 2026-08-10 that silence was written down as
// "the tripwire did not fire" on a branch that had in fact moved the count —
// one step from retiring a gate that was working. See the guard's header.
//
// ⚠️ CORRECTED 2026-08-19: the line above used to say "Only this lint carries
// the guard; the other 16 still exit 0 when run directly" — the count had
// drifted (run-all.mjs registered 30 by then) and the exposure it named is
// closed: every lint registered in run-all.mjs now carries this same guard.
refuseDirectRun(import.meta.url, 'pnpm verify:lint');

export const name = 'platform-cfg-count';

const SRC = path.join(ROOT, 'apps', 'desktop', 'src-tauri', 'src');

// Measured 2026-08-10 on dev-pc-a at commit 290863e. If you changed one
// of these numbers, the change is invisible to every gate that runs on Windows:
// run `./scripts/mac-verify.sh` on the Mac (FlowMic-app@100.64.7.142) and quote
// its output, then update the number in the same commit.
//
// `cfg(unix)` 4 → 9 on 2026-08-10 (MAC-08 `ensure_user_only`: the fn, two call
// sites on the load paths, two tests). This is the gate's first real hit, and it
// behaved as designed — it fired on Windows, where none of those five lines
// compile, and the Mac run it demanded is quoted in the unified ledger.
//
// `cfg(target_os = "macos")` 25 → 26 and `cfg(windows)` 62 → 66 on 2026-08-11
// (B3, findings §3-1: `shell/clipboard_copy.rs` became a platform-neutral entry
// — the Windows half keeps the old CF_UNICODETEXT path byte-for-byte behind
// four new #[cfg(windows)] sites, and one new macOS arm dispatches to
// `inject::macos::pasteboard::write_text`).
// 🔴 THE MAC RUN THIS PROTOCOL DEMANDS HAS **NOT** HAPPENED FOR THIS BUMP.
// The change was prepared on the Windows lead box by the LAN lane; the macOS
// half is a PREPARED PATCH ONLY. The device line OWES: `./scripts/mac-verify.sh`
// on the Mac + a real capsule copy pasted into TextEdit, quoted in the ledger,
// before any delivery claim for B3. Updating this number does not stand in for
// that run — it only stops the tripwire from firing on a change that is
// already written down here by name.
// Two spellings added 2026-08-12 (NL-1 lane discovery): a new
// `#[cfg(not(target_os = "windows"))]` stub in inject/sendinput.rs sailed
// through this gate because the patterns pinned the short spellings only —
// the tripwire could not see the long form at all. Counts measured on
// dev-pc-b at the merge of the NL-1 lane: 11 long-form not-windows
// sites (10 predate the pattern and were never counted — this bump is the
// scanner widening, not code moving; the 11th is the NL-1 stub, whose owed
// Mac run is registered in audit-queue row 13) and 26 long-form windows
// sites as an added control.
// 0.3.8 (2026-08-17) — two non-Windows rows moved, and this time the Mac run
// the note demands HAS happened. `shell/autostart.rs` gained a real macOS
// read-back:
//   · `cfg(not(windows))` 24 → 23 — the do-nothing `registered_run_value`
//     narrowed from `not(windows)` to `not(any(windows, target_os = "macos"))`,
//     because macOS is no longer one of the platforms that cannot answer;
//   · `cfg(target_os = "macos")` 26 → 29 — two of the three are real
//     attributes (`registered_run_value`, `launch_agent_path`); ⚠️ THE THIRD IS
//     A COMMENT, the doc line on `launch_agent_command` explaining that a
//     `cfg(target_os = "macos")` change has zero proof on Windows. That is the
//     behaviour already written down below ("this scanner counts attribute text
//     wherever it appears, including inside comments") — recorded here as well
//     because a reader reconciling 3 against `grep -c '#\[cfg'` finds 2.
// 🔴 WHAT THAT STUB COST, since it is the reason the row moved: it returned
// `None`, `verify_enabled` read `None` as「not registered」, and so enabling
// autostart on a Mac reported FAILURE ON EVERY SUCCESS — with a correct
// LaunchAgent on disk the whole time (owner's Mac, 2026-08-17 08:35:29: the
// error line and the plist share a second).
// MEASURED ON THE MAC (Mac mini, FlowMic-app@100.64.7.142, macOS 26.5.1;
// exit codes captured, not inferred):
//   cargo test --lib --features app  → 688 passed; 0 failed  TESTS_EXIT=0
//   cargo test --lib                 → TESTS_NOFEAT_EXIT=0
//   cargo clippy --lib --features app -- -D warnings → CLIPPY_EXIT=0, 0 warnings
//   the four `launch_agent_tests` in particular: 4 passed; 0 failed
// ⚠️ That is NOT `pnpm verify:delivery` on the Mac — that machine has no pnpm.
// Say what ran, not what the gate is called (scripts/mac-verify.sh header).
//
// `cfg(target_os = "macos")` 29 → 32 in the very next commit: `shell/
// accessibility.rs`, which reports the Accessibility permission to the machine
// that can grant it (the switch is in System Settings on the Mac; the refusal
// only ever travelled to the phone in the user's pocket). Same Mac run as
// above — both files were on that machine for it, and the 688-test figure
// includes them.
const EXPECTED = {
  // NR-136: Unix lifetime pipe + Linux pre-exec PDEATHSIG/persistent spawn thread,
  // verified orphan reclamation (Linux pidfd), and Windows-only Job Object logs.
  // Native Mac at 4cea0f2b: --lib 910 / app 953 passed (1 ignored each);
  // real SIGKILL integration guarded + pipe-only + reclamation + refusal PASS,
  // disabled backstop FAIL after 3 seconds. Linux product/VM evidence is in
  // _dispatch/2026-10-02-nr136.report.md (external dispatch directory).
  // L-1 Linux directory roles: both sides of the new platform split are counted.
  // These are a tripwire only; the implementation needs a real Linux test run.
  // NR-117: strict installed runtime + payload checks; see the tracked Linux
  // runtime test in apps/desktop/src-tauri/src/sidecar/node_runtime.rs.
  // NR-122: Stage-1 cold foreground lookup and tracker startup seed (38 -> 40).
  // Real Linux GTK/Xvfb named tests and reverse controls: NR-122a dispatch report.
  // NR-125: Linux machine-id identity and proc hostname fallback (40 -> 46; not-linux 14 -> 15).
  // Injected-file Linux tests and the machine_uid reverse control ran in WSL; see the NR-125 report.
  // FR-D3: the Linux capsule's input shape, shell/capsule_style.rs and capsule_resize
  // (linux 52 -> 58, compound 34 -> 35). Proof is the Xorg run and mac-verify recorded
  // in the card's report, not this number.
  // rc-desktop-fixes (2026-11-07): server.js search order moved into the
  // platform-neutral sidecar/server_dirs.rs, so three Linux attributes are gone
  // (58 -> 55). Proof is the Ubuntu run with .deb and portable side by side.
  // 2026-12-23 (NR-388, the Windows paste answers before it gives the clipboard back): linux
  // 55 -> 56 (`clipboard_paste.rs::for_target` hands the target on where there is one) and
  // not-linux 18 -> 16 (the paste hold constant and the save/restore imports are macOS's and
  // Linux's only now). Ran on Ubuntu 24.04: clippy `--lib --features app -- -D warnings` clean,
  // `cargo test --lib --features app` 1261 passed, 0 failed.
  // 56 -> 61 (2026-12-28, LANG-MATCH): `sidecar/io.rs` gives the local service the glibc settings that
  // return a released speech model's memory (constant, function, call) plus their two tests. Same machine:
  // clippy `--lib --features app -- -D warnings` clean, `cargo test --lib --features app` 1301 passed, 0 failed.
  // 61 -> 64, compound 38 -> 39, `cfg!(windows)` 7 -> 8 (2026-12-30): `capsule_style.rs` names the check that
  // keeps the capsule away on Wayland (policy, reason, `capsule_shows_by_itself`) and tests it.
  // Same machine: clippy and `cargo test --lib --features app capsule` clean. No Mac-only line was added.
  // 64 -> 74, compound 39 -> 41, `cfg(not(windows))` 28 -> 27 (2026-12-30): the place the Linux capsule comes
  // up at (`capsule_style.rs` "WHERE THE LINUX CAPSULE COMES UP", its callers in `shell/mod.rs` and
  // `capsule_drag.rs`). Checked with a real X11 window manager: `src-tauri/tests/linux_capsule_live.rs`.
  // `capsule_hide` on macOS still calls the same `w.hide()`.
  'cfg(target_os = "linux")': 74,
  // not-linux 16 -> 15, compound 37 -> 38 (2026-12-30, NR-498): `capsule_click_through` asks tao
  // on the Mac only; Windows got a function of its own. The Mac line itself is unchanged.
  // Ran on the Mac mini at this commit: `cargo check` and `cargo test --lib --features app capsule`.
  'cfg(not(target_os = "linux"))': 15,
  // DN-2 (2026-12-16): compound 35 -> 36, `inject/text_dispatch.rs`
  // `ConsoleFlattening` carries the same `any(not(target_os = "linux"), test)`
  // gate as `type_or_paste_routed`, the one function that reads it (clippy's
  // too_many_arguments on Windows). Grouping only; no Linux branch was added.
  // 36 -> 37 (2026-12-23, NR-396): `text_dispatch.rs::is_not_typed_after`. Linux and macOS tests ran (1288 passed on the Mac).
  'cfg linux compound': 41,
  // Non-Windows: not compiled on the lead box. These are the ones that matter.
  //
  // 23 → 24 (2026-09-02, B2-X): `portable::commands::main_window_hwnd` gained
  // a non-Windows twin returning `0` ("no owner", the same value every caller
  // got before `hwnd()` was called at all). The bug this fixes was found BY a
  // real Mac run (`cargo test --lib --features app` on flowmic-mac): the
  // ungated `w.hwnd()` — Windows-only on `tauri::WebviewWindow` — failed the
  // whole crate to build there (`E0599`), so this row was not "23 branches,
  // all proven" but "22 branches plus one that did not compile anywhere".
  // 🔴 THE MAC RUN THIS PROTOCOL DEMANDS HAS NOT HAPPENED FOR THIS BUMP. This
  // fix was written and tested only on the Windows lead box (both feature
  // sets: `cargo clippy --lib [--features app] -- -D warnings` clean,
  // `cargo test --lib [--features app]` 836 / 890 passed). Updating this
  // number only stops the tripwire from firing on a change already written
  // down here by name — it does not stand in for `./scripts/mac-verify.sh` on
  // the Mac, which must confirm the non-Windows twin actually builds and
  // behaves before any delivery claim stronger than "written".
  //
  // 24 → 26 (2026-09-02, B2-T, landed the same day as B2-X above and merged
  // into the same tree): `shell/mod.rs`'s ambient-capsule surface gained two
  // non-Windows arms (never activate the window on mac/linux; the guard has
  // two call sites). This number is DERIVED FROM THE MERGED TREE'S OWN SCAN
  // (`pnpm verify:lint` reading its own count, not from adding B2-X's +1 and
  // B2-T's own branch-relative +2 from ITS base of 23) — the two branches
  // counted from different starting points, and a naive 24+2 or 23+1+2 would
  // both have been one off from what is actually in this file. 🔴 Same
  // caveat as above: WINDOWS-ONLY proof so far for both bumps.
  // 25 → 27 (2026-12-16, DW-2): `inject/field_check.rs` gives
  // `console_selection_exit_code` and `read_field_facts` non-Windows twins that
  // read nothing (console-selection helper answers "attach failed", Stage 1c
  // facts are `FieldFacts::none()`), the behaviour these platforms had before.
  // Linux: `cargo test --lib` 1056 passed on dev-vm-11 at the DW-2 merge.
  // Mac: `cargo test --lib inject::` 304 passed (1 ignored) on flowmic-mac,
  // a copy of the merged tree in ~/r0137-dw2, stable toolchain.
  // 27 → 28 (2026-12-30): `sidecar/job.rs` `end_all` answers `true` where there is
  // no job. Compiled and tested on Linux (`cargo test --lib --features app`); macOS
  // takes the same line.
  // 28 -> 27 (2026-12-30): `capsule_hide` has a Linux branch of its own, see the Linux row.
  'cfg(not(windows))': 27,
  // 11 → 12 (2026-08-22, the clipboard restore-race fix): ONE new non-Windows
  // arm — `readback::watch`'s inert stub for hosts with no UIA.
  //
  // 🔴 BLESSED FROM A REAL MAC RUN, NOT FROM THIS BOX. Mac mini, rustc 1.97.1,
  // this repo's inject/ tree copied onto it (inject/ has ZERO churn between the
  // Mac checkout's commit and main, so the copy is faithful — that was checked,
  // not assumed):
  //     cargo clippy --lib -- -D warnings   → Finished, EXIT=0
  //     cargo test --lib                    → 714 passed; 0 failed; 1 ignored
  // ⚠️ That is what was RUN. It is NOT `scripts/mac-verify.sh` and it is not
  // `verify:delivery` — say what ran, not what the gate is called.
  // The macOS side of this change is `macos/pasteboard.rs`'s
  // `paste_with_confirmation` returning a `ConfirmOutcome` instead of a bool,
  // and it took two rounds on the Mac to go green: the first found three
  // dead-code warnings and the second an unused `Duration` import, neither of
  // which any Windows gate can see.
  // 12 → 13 (card IMG-COPY, 2026-08-25, machine dev-pc-a, Windows): the new
  // shell/clipboard_image.rs carries ONE non-Windows arm — `copy_image_native`
  // returning a NAMED refusal (no clipboard image write on that host), the same
  // shape as clipboard_copy.rs's third arm. 🔴 NOT COMPILED by any gate on the
  // Windows lead box; it owes a ./scripts/mac-verify.sh run on the Mac before
  // any claim stronger than 「written」 (the device line's job, flagged in the
  // card's report).
  //
  // ✅ 13 → 14 (2026-08-26). THAT OWED RUN HAPPENED, AND IT PAID FOR ITSELF —
  // by exposing that the instrument this file names as the remedy could not see
  // the file in question. Mac mini (flowmic-mac), macOS 26.5.1:
  //
  //     cargo test --lib                  → 730 tests, ZERO of them shell::*
  //     cargo test --lib --features app   → 755 passed; 0 failed; 1 ignored
  //     …--features app, filtered to clipboard_image → 5 passed; 0 failed, incl.
  //       shell::clipboard_image::tests::
  //         this_platform_refuses_by_name_instead_of_claiming_the_copy_happened
  //
  // `pub mod shell` sits behind `#[cfg(feature = "app")]`, and mac-verify.sh ran
  // a bare `cargo test --lib` — so src/shell/ had NEVER been compiled on that
  // machine, and EIGHT of the files this gate counts live there. The header
  // above says 「the only honest judge of a non-Windows branch is a run on the
  // Mac — ./scripts/mac-verify.sh」; that sentence was true about the intent and
  // false about the tool. Fixed in the same commit: mac-verify §3b runs both
  // feature sets, the way `verify:rust-tests` has on Windows all along.
  //
  // The +1 itself is the test that makes the arm's promise checkable rather than
  // merely written: an `Ok` from that arm cannot pass it.
  //
  // ⚠️ What is still NOT proven: that a macOS user can copy a picture. There is
  // no macOS implementation — the arm's entire content is the refusal. That is
  // the product state, recorded, not a gap in this run.
  //
  // 23 → 25 (2026-09-02, AUD-D3 P1, machine dev-pc-a, Windows): this MOVED BY
  // PROSE, NOT CODE — `shell/mod.rs`'s `surface_capsule` `#[cfg(not(windows))]`
  // arm itself was not added or removed, only its body was fixed (the MAC-D1
  // ambient-surface-steals-focus bug: it used to call `w.show()`
  // unconditionally, now it gates on a new pure `ambient_surface_may_show`
  // helper before showing). Two new doc-comment mentions of the literal
  // `#[cfg(not(windows))]` attribute account for the whole +2, exactly the
  // "prose alone can demand a Mac run" property this file already documents
  // for the cfg(not(windows)) 24→26 case above.
  // 🔴 NOT RUN ON A MAC — this session has no Mac access. Windows-side proof
  // only: `cargo clippy --lib --features app -- -D warnings` and
  // `cargo test --lib --features app` (894 passed) both green on Windows, which
  // is exactly the proof this gate's header says counts for nothing about the
  // non-Windows arm itself. Owed: `./scripts/mac-verify.sh` on flowmic-mac
  // before this fix is anything stronger than "written" — flagged in the
  // card's report.
  // 2026-12-23 (NR-388): not-windows 12 -> 14 and macos 38 -> 40, the same split of the paste
  // hold in `inject/clipboard_paste.rs`, `clipboard_confirm.rs`, `clipboard_outcome.rs`; what
  // macOS does is unchanged. Ran on the Mac mini (macOS 26.6.2, the working tree copied over,
  // NOT scripts/mac-verify.sh): both clippy forms with `-D warnings` clean, `cargo test --lib`
  // 1147 passed, with `--features app` 1262 passed, 0 failed.
  // 14 -> 15 (2026-12-23, NR-396): `typed_text.rs::Kind::of_window`. Linux and macOS tests ran (1288 passed on the Mac).
  'cfg(not(target_os = "windows"))': 15,
  // 9 → 11 (2026-09-02, AUD-D3 P3, machine dev-pc-a, Windows): ONE genuinely
  // new non-Windows site — `socket/credentials.rs` gained a
  // `#[cfg(unix)]`-gated test (`second_save_replaces_the_file_via_a_new_inode
  // _not_in_place_truncate`) for the `write_user_only` atomic-write fix
  // (temp file + `rename` instead of truncate-in-place, closing a crash-loses-
  // the-credential window and a TOCTOU on `if path.exists() { ensure_user_only
  // (path)?; }`). The other +1 is a prose mention of the literal
  // `#[cfg(unix)]` attribute in `write_user_only`'s updated doc comment.
  // 🔴 NOT RUN ON A MAC — this session has no Mac access. The new test cannot
  // even be COMPILED on Windows (`#[cfg(unix)]` strips it before type-checking
  // reaches it), so `cargo test --lib` passing here proves nothing about it —
  // that is this gate's entire reason to exist. Owed: `./scripts/mac-verify.sh`
  // on flowmic-mac, specifically exercising
  // `socket::credentials::tests::second_save_replaces_the_file_via_a_new_inode
  // _not_in_place_truncate`, before this fix is anything stronger than
  // "written" — flagged in the card's report.
  // 18 → 17 (2026-10-10, card E-D, machine dev-pc-a, Windows): MOVED BY
  // PROSE, NOT CODE. `socket/credentials.rs` `atomic_write_tmp_path`'s doc
  // comment named 「`write_user_only`'s `#[cfg(unix)]` branch」 as its only
  // caller; the Windows branch now calls it too (temp file + rename instead of
  // `std::fs::write`), so that sentence and its `cfg_attr(windows,
  // allow(dead_code))` went. No unix branch was added or removed; the unix
  // body of `write_user_only` is byte-for-byte unchanged. Mac run for this
  // count: the card E-D row at the end of the sensitive-surface audit queue.
  // 17 → 18 (2026-12-16, card DN-1): `socket/net_watch.rs` `interface_addrs`
  // (getifaddrs). Linux: built and run against the netns rig on dev-vm-11.
  // Mac (flowmic-mac, ~/r0137, rustc 1.97.1): `cargo check --lib --tests`
  // clean for this file, and the socket::net_watch tests 9/9 pass, including
  // the one that enumerates this machine's interfaces.
  // 18 → 20 (2026-12-17, DW-2): two #[cfg(unix)] test sites in
  // `inject/field_check_tests.rs` (post-kill reap test using `sleep` child,
  // `OsStringExt` non-UTF-8 probe test). Executed and passed on Linux
  // (`cargo test --offline --features app`); not executed on macOS.
  'cfg(unix)': 20,
  // 32 → 37 (2026-08-24, 0.3.28 card B — the macOS default machine name).
  // Five new sites in `pc_name.rs` / `pc_name_tests.rs`: the two arms of
  // `read_name_half_uncached`, `read_scutil`, `read_hw_model`, and one
  // macOS-only test. (One of the five is prose — the tests file names the
  // attribute in a comment — which is the "prose alone can demand a Mac run"
  // property recorded below, working as designed.)
  //
  // 🔴 BLESSED FROM A REAL MAC RUN, AND THE RUN EARNED ITS KEEP. Mac mini
  // (flowmic-mac), macOS 26.5.1, rustc via that box's own toolchain, this
  // file's tree copied onto it:
  //     cargo clippy --lib -- -D warnings              → Finished, EXIT=0
  //     cargo clippy --lib --features app -- -D warnings → Finished, EXIT=0
  //     cargo test  --lib                              → 719 passed; 0 failed; 1 ignored
  // 🔴 The FIRST run of that clippy was RED — `error: unneeded return
  // statement` on the tail of the macOS arm, `-D clippy::needless_return`.
  // Windows had compiled the other arm and said nothing, twice. That is this
  // gate's whole thesis arriving on schedule: the count moved, the Mac was
  // asked, and the Mac had something to say.
  // ⚠️ What ran is the two clippy invocations and `cargo test --lib` above. It
  // was NOT `scripts/mac-verify.sh` and NOT `verify:delivery` — say what ran.
  // 38 -> 40 (2026-12-23, NR-388): see `cfg(not(target_os = "windows"))` above.
  'cfg(target_os = "macos")': 40,
  // Windows side, kept as a CONTROL. If every count collapses at once the
  // scanner broke; if only the non-Windows ones move, the code did. Those two
  // states must not produce the same verdict (the UP-7 marker lesson).
  // 66 → 71 (2026-08-13, LANE 6 / REQ-13-16). Five NEW Windows-only sites, all
  // for the `shell::capsule_watch` forensic instrument: its `mod` declaration
  // plus four touchpoint calls (capsule_resize / capsule_move /
  // capsule_click_through / capsule_drag). Windows-SIDE row, so this bump owes
  // no Mac run — and the non-Windows rows deliberately did not move, because the
  // instrument has no not-windows stub at all.
  // ⚠️ Learned the same day: this scanner counts ATTRIBUTE TEXT wherever it
  // appears, INCLUDING inside comments. Quoting `cfg(not(windows))` twice in a
  // module header moved the non-Windows census 24 → 26 with zero non-Windows
  // code in the change — i.e. prose alone can demand a Mac run. That is the
  // price of the "nobody can misread what it counts" design above and is worth
  // paying, but it has to be known: if a row moves and the diff has no matching
  // Rust item, look for the attribute in a comment before suspecting the code.
  // 71 → 72 (2026-08-22): the taskbar-icon fix. Only ONE of its two sites is a
  // bare `#[cfg(windows)]` — the call site inside `setup()`. The function itself
  // carries `#[cfg(all(windows, feature = "app"))]`, which this scanner's pattern
  // (an exact `#[cfg(windows)]`) does not match, and that is fine: the row is a
  // tripwire for "a platform branch appeared", not a census.
  // Windows-SIDE row, so it owes no Mac run; the mechanism is Win32-only because
  // the defect is (Tauri's cross-platform `set_icon` reaches ICON_SMALL only).
  // 72 → 74 (2026-08-24): capsule_style.rs arrived with an UNCONDITIONAL
  // `use super::{capsule_watch, CAPSULE}`, and capsule_watch is windows-gated —
  // so the desktop crate did not compile on macOS at all from the commit that
  // created the file. Both new sites are the imports that Windows function owns.
  // 🔴 Worth the four lines: this counter did NOT move while the crate was
  // unbuildable, because a MISSING gate is not a site. The instrument that found
  // it was ./scripts/mac-verify.sh, which is what the header already says.
  // 74 → 75 (2026-09-02, B2-X, same fix as the `cfg(not(windows))` row
  // above): the Windows half of `main_window_hwnd`'s split. Windows-SIDE row,
  // so it owes no Mac run on its own — but it moved in the same commit as a
  // non-Windows row that does, so the Mac run this file's tests demand covers
  // both.
  // L-1 adds a Windows-only subprocess regression test module for APPDATA.
  // 76 → 77 (2026-09-27): the CREATE_NO_WINDOW flag on the child process that
  // single_instance_tests.rs now runs the lock test in. Windows-SIDE row; the
  // test itself is unconditional and was run on the Mac.
  // 86 → 88 (2026-10-16, UIPI card): `inject/uipi.rs`'s Win32 token reader
  // module and its own-integrity smoke test. Windows-SIDE row; the same change
  // adds an uncounted compound `all(not(windows), not(test))` no-op arm of
  // `uipi_preflight`, which is what owes the Mac run.
  // 88 → 89 (2026-12-16, card DN-1): `socket/net_watch.rs` `interface_addrs`
  // (GetAdaptersAddresses). Windows-SIDE row; its unix twin is the row above.
  // 89 → 95 (2026-12-16, DW-2): `inject/field_check.rs` Windows readers
  // (console-selection helper child and parent, UIA read and its bounded
  // wrapper, `ES_PASSWORD` read, `read_field_facts`). Windows-SIDE row; the
  // non-Windows twins are the cfg(not(windows)) row above.
  // 95 → 96 (2026-12-17, DW-2): Windows readers split into `inject/field_check_win.rs`,
  // shared `CoUninitGuard` in `inject/msaa_focus.rs`, plus two Windows smoke tests
  // (`field_check_win_tests.rs`, `msaa_focus_tests.rs`). Type-checked on Linux via
  // `clippy-driver --target x86_64-pc-windows-msvc -D warnings` against cached
  // `windows-0.58.0` metadata; Windows runtime tests remain to be run on Windows.
  // 96 -> 97 (2026-12-23, NR-388): `shell/delivery_queue_tests.rs`. Windows-SIDE row.
  // 97 -> 101 (2026-12-24, NR-402): `webview_env.rs` (the Windows half and one
  // re-export) and the two call sites in `lib.rs`. Windows-SIDE row; other systems
  // have no WebView2.
  // 101 → 102 (2026-12-30): the same function on Windows.
  // 102 → 107 (2026-12-30, NR-498): `capsule_style.rs` click-through on the window
  // itself (three functions, one test, one quotation of the attribute in a test).
  'cfg(windows)': 107,
  // 26 → 31 (2026-08-22): five new Windows-only sites in `inject/readback.rs` —
  // the UIA `watch`, its bounded read, the read itself, `POLL_INTERVAL` and the
  // `Duration` import. Windows-SIDE row, so it owes no Mac run; it is here as the
  // CONTROL that tells 「the code moved」 apart from 「the scanner broke」.
  // 31 → 34 (card IMG-COPY, 2026-08-25): clipboard_image.rs's three Windows
  // sites — `image_formats_in` (the DIB needs WIC), `copy_image_native`, and
  // the byte-for-byte clipboard-table test. Windows-side rows owe no Mac run.
  // 34 → 35 (2026-08-26): the import split that unbroke verify-macos. The four
  // clipboard imports are used only by the Windows sites above, so on macOS they
  // were dead and `-D warnings` refused to compile the crate. Windows-side row,
  // owes no Mac run — but this one WAS measured there anyway, because the whole
  // point of the change is that Windows cannot see the failure it fixes:
  // clippy --lib 0/0, tests 729 + 755, doctests 0 on the Mac mini.
  // 35 → 34 (2026-09-02, WP-5 D3/P1): `sendinput.rs`'s Windows-only
  // `real_send_backspaces` was deleted along with `apply_correction` /
  // `CorrectionOps` / the `backspacer` seam (zero production callers, grepped
  // across `apps/desktop/src` and `src-tauri/src`). Windows-SIDE row, so it
  // owes no Mac run. The non-Windows counterpart (`cfg(not(target_os =
  // "windows"))`) was DELIBERATELY left in place, now orphaned, rather than
  // deleted alongside it — that deletion would move the non-Windows count and
  // this repo's law is that such a change is not this session's to make from
  // a Windows-only box; see the `#[allow(dead_code)]` note on that function.
  // 34 → 33 (2026-10-14, NR-253): `sendinput.rs`'s Windows-only
  // `real_send_vk_pairs` + `real_send_enter` became one `real_send_line_break`
  // (the line-break keystroke is now Shift+Enter by default). Windows-SIDE row,
  // owes no Mac run by itself — but the same commit renamed the non-Windows
  // stub's signature (count unchanged), and that half was run on the Mac
  // (docs/strategy/2026-10-14-nr253-safe-line-breaks.md).
  // 33 → 34 (2026-10-14, NR-253 review): `sendinput.rs`'s Windows-only
  // `release_keys_left_down` (key-ups after a cut Shift+Enter / Ctrl+V batch).
  // Windows-SIDE row, owes no Mac run.
  // 2026-12-23 (NR-391): 34 -> 40, inject/key_input.rs and its tests.
  // 2026-12-23 (NR-390): 40 -> 45, the clipboard window in inject/clipboard_snapshot.rs
  // and its tests on the real clipboard.
  // 2026-12-23 (NR-388): 45 -> 55, the Windows paste is modules of its own
  // (`clipboard_owner.rs`, `clipboard_deliver.rs`, `target_window.rs`) and gives the clipboard
  // back when the app ends (`lib.rs`).
  // 55 -> 56 (2026-12-23, NR-396): `readback.rs::box_reader`. Windows-SIDE row.
  // 56 -> 57 (2026-12-23, NR-396): `typed_text.rs::Kind::in_front`. Windows-SIDE row.
  // 57 -> 62 (2026-12-23, NR-396): `person_keys.rs` 4, `sendinput.rs::real_pause` 1.
  // 62 -> 63 (2026-12-24, NR-391): `mod.rs` `clipboard_far`.
  'cfg(target_os = "windows")': 63,
  // 5 → 6 (2026-11-05, integration of D-MKT-8 + D-MKT-5 on
  // lane/mkt-win-fixes-integration): each card bumped 4 → 5 on its own branch;
  // together they add two sites, recounted by `pnpm verify:lint` on the merged
  // tree. Both cards' notes follow verbatim.
  // 4 → 5 (2026-11-05, D-MKT-8): `inject/clipboard_outcome.rs`
  // `RECEIPT_IS_OBSERVED` — whether a text paste's `confirmed == false` is a
  // measurement (Windows delayed rendering) or only a missing instrument (macOS,
  // Linux). Macro form: the code compiles on every host and the Windows gate
  // type-checks it; both values are driven explicitly by `paste_verdict_tests`
  // through `map_routed_paste_on`. Windows-SIDE row, owes no Mac run by itself;
  // the claim "macOS/Linux verdicts unchanged" rests on the constant being
  // false there and was NOT run on either machine this round.
  // 4 → 5 (2026-11-05, D-MKT-5): `inject/text_dispatch.rs::type_or_paste`
  // passes `cfg!(windows)` as the console line-break rule's switch. Macro form:
  // the code compiles on every platform and macOS takes the `false` arm, which
  // is the behaviour it had before. Windows-SIDE row, owes no Mac run.
  // 6 → 7 (2026-12-16, DW-1 commit 8261c2f52, counted in DN-2):
  // `inject/text_dispatch.rs::type_or_paste` also reads the console window
  // class (`ConsoleFlattening::console_window`) only when `cfg!(windows)`;
  // elsewhere the short-circuit leaves it false, which is the behaviour macOS
  // had before. Windows-SIDE row; the Mac ran `cargo test --lib --features app`
  // at ea70c4886 (1092 passed, MAIN's run).
  // 7 → 6 (2026-12-16, DW-2): `type_or_paste` no longer reads the console
  // window class itself; Stage 1c hands it a `ConsoleSight`, so the second
  // `cfg!(windows)` short-circuit in that call is gone. Windows-SIDE row.
  // 6 -> 7 (2026-12-23, NR-388): `socket/inject_queue.rs` has its thread on Windows only;
  // elsewhere the job runs on the caller's thread, as before. Windows-SIDE row.
  'cfg!(windows)': 8,
};

// ⚠️ Still invisible after the 2026-08-12 widening — DECLARED, not silent
// (census of the whole crate that day, `grep -rEoh '#\[cfg\([^]]*\)\]'`):
// compound forms. The ones that do NOT compile on the lead box and therefore
// carry the same risk as the counted rows: 9× `all(not(target_os =
// "windows"), not(target_os = "macos"))`, 1× `all(not(windows),
// not(target_os = "macos"))`, 1× `all(feature = "app", not(target_os =
// "windows"))`, 1× `all(target_os = "macos", not(test))`.
// 0.3.8 adds five more to this hand-kept census, as the paragraph below
// requires — and all five are genuinely uncounted, because the `macos` pattern
// wants `cfg(` immediately followed by `target_os` and every one of these has
// something in between: 1× `#[cfg(not(any(windows, target_os = "macos")))]`,
// 1× `#[cfg(any(target_os = "macos", test))]` and 1× MACRO-form
// `cfg!(any(windows, target_os = "macos"))` — the constant
// `READ_BACK_IMPLEMENTED`, which exists so that 「no read-back on this
// platform」 and 「nothing is registered」 stop being the same `None` (all three
// in `shell/autostart.rs`); plus 3× `#[cfg(not(target_os = "macos"))]` in
// `shell/accessibility.rs`, the arms that make a Windows build answer
// 「this platform has no such permission」 rather than 「not granted」.
// Pinning those
// needs a cfg-expression parser, which would trade the tripwire's main
// virtue (nobody can misread what it counts) for coverage; rejected for the
// same reason the subtree-hash design above was. If a card adds MORE
// compound platform cfgs, extend this census by hand in the same commit.
//
// 2026-09-02 (B2-Z, mac clippy dead-code fixes) adds a SIXTH form, and it is
// a different shape from the five above: `#[cfg(any(test, target_os =
// "windows"))]`, on `focus/tracker.rs::{FanoutOutcome, fanout_focus_event}`,
// `inject/image.rs::dimensions_within_pixel_cap`,
// `inject/readback.rs::BoundedReuseWorker` (struct + impl block), and
// `inject/sendinput.rs::sendinput_fully_sent`. Unlike the five above, this
// one carries NO invisibility risk on the Windows lead box — `target_os =
// "windows"` alone makes it true there in both `cargo test` and a plain
// build, so every line behind it compiles on Windows exactly as it always
// did. It is recorded here only because the header above asks for every new
// compound form to be named, not because it hides anything from this
// machine: the branch it actually removes code from is a PLAIN (non-test)
// build on a non-Windows target, which is a real branch and this scanner's
// whole reason to exist, but it was already invisible before this pass (six
// mac clippy dead-code errors, commit 7d9a775c) — the fix does not make it
// MORE invisible, it gives it a name.

// L4 Linux native clippy excludes the legacy outcome mapper and its imports
// with any(not(target_os = "linux"), test), including one module inner cfg.
// These compound forms remain visible to Windows tests and native Linux tests.

// Attribute form `#[cfg(...)]` and macro form `cfg!(...)` are counted
// separately because they are different things: the attribute removes code from
// the build, the macro is a runtime-visible boolean in code that always
// compiles. Only the former can hide a compile error.
const PATTERNS = [
  ['cfg(target_os = "linux")', /#\[cfg\(target_os\s*=\s*"linux"\)\]/g],
  ['cfg(not(target_os = "linux"))', /#\[cfg\(not\(target_os\s*=\s*"linux"\)\)\]/g],
  ['cfg(not(windows))', /#\[cfg\(not\(windows\)\)\]/g],
  ['cfg(not(target_os = "windows"))', /#\[cfg\(not\(target_os\s*=\s*"windows"\)\)\]/g],
  ['cfg(unix)', /#\[cfg\(unix\)\]/g],
  ['cfg(target_os = "macos")', /cfg\(target_os\s*=\s*"macos"\)/g],
  ['cfg(windows)', /#\[cfg\(windows\)\]/g],
  ['cfg(target_os = "windows")', /#\[cfg\(target_os\s*=\s*"windows"\)\]/g],
  ['cfg!(windows)', /cfg!\(windows\)/g],
];

// Which keys sit on the Windows side (control rows). Membership, not
// string-prefix: `cfg(target_os = "windows")` does not start with
// `cfg(windows)`, so the old startsWith test would have routed a control-row
// drift into the "run the Mac" hint.
const WINDOWS_SIDE = new Set(['cfg(windows)', 'cfg(target_os = "windows")', 'cfg!(windows)']);

export default async function run() {
  // `walk` prunes `target/` via DEFAULT_SKIP_DIRS, so dependency build scripts
  // cannot inflate these counts.
  const files = (await walk(SRC)).filter((f) => f.endsWith('.rs'));
  if (files.length === 0) {
    return {
      status: 'FAIL',
      detail: `found 0 .rs files under ${rel(SRC)} — the scan is blind, which is not the same as clean`,
    };
  }

  const counts = Object.fromEntries(PATTERNS.map(([k]) => [k, 0]));
  counts['cfg linux compound'] = 0;
  for (const file of files) {
    const src = await readText(file);
    if (src == null) continue;
    for (const [key, re] of PATTERNS) {
      counts[key] += (src.match(re) ?? []).length;
    }
    // Includes inner attributes, cfg_attr, nested all/any/not, and line breaks.
    // Keep simple forms in their historical rows; count every remaining Linux
    // attribute, including production-only not(test) wiring, in this row.
    for (const [attribute] of src.matchAll(/#!?\s*\[\s*cfg(?:_attr)?\s*\([\s\S]*?\)\s*\]/g)) {
      if (/target_os\s*=\s*"linux"/.test(attribute) &&
          !PATTERNS.slice(0, 2).some(([, re]) => new RegExp(re.source).test(attribute))) {
        counts['cfg linux compound']++;
      }
    }
  }

  // Control assertion. Every count reading zero means the regexes stopped
  // matching rust, not that the crate became platform-neutral.
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) {
    return {
      status: 'FAIL',
      detail:
        `0 platform cfg sites across ${files.length} .rs files — this crate has dozens ` +
        `(Windows injection, macOS stubs), so the scanner is blind, not the code neutral`,
    };
  }

  const drift = [];
  const driftKeys = [];
  for (const [key, expected] of Object.entries(EXPECTED)) {
    const actual = counts[key];
    if (actual !== expected) {
      drift.push(`${key}: expected ${expected}, found ${actual}`);
      driftKeys.push(key);
    }
  }

  if (drift.length > 0) {
    const nonWindowsMoved = driftKeys.some((k) => !WINDOWS_SIDE.has(k));
    const hint = nonWindowsMoved
      ? `A non-Windows branch count moved. That code does NOT compile on this machine, so ` +
        `nothing here can tell you whether it works: run ./scripts/linux-verify.sh for Linux or ./scripts/mac-verify.sh for macOS ` +
        `and quote its output, then update EXPECTED in ${rel(path.join(ROOT, 'verify', 'lint', 'platform-cfg-count.mjs'))} in the same commit`
      : `Only Windows-side counts moved; update EXPECTED. (If ALL counts moved, suspect the scanner, not the code.)`;
    return { status: 'FAIL', detail: `${drift.join(' | ')} — ${hint}` };
  }

  const nonWin =
    counts['cfg(not(windows))'] +
    counts['cfg(not(target_os = "windows"))'] +
    counts['cfg(unix)'] +
    counts['cfg(target_os = "macos")'] + counts['cfg(target_os = "linux")'] + counts['cfg linux compound'];
  return {
    status: 'PASS',
    detail:
      `${files.length} .rs files, ${nonWin} non-Windows cfg site(s) unchanged ` +
      `(none of them compiled by this gate — see file header)`,
  };
}
