// FlowMic release publisher (owner 2026-07-27).
//
// Assembles ./publish from artifacts that are ALREADY BUILT — it never builds, so
// it can never paper over a stale binary. Run it after `pnpm tauri:build` (or
// `bash scripts/linux-jammy-build.sh` on Linux); the bundle guard
// (apps/desktop/scripts/verify-bundle.mjs) has already refused a stale exe by
// then, and this script re-checks the same markers (plus Ubuntu 22.04 symbol
// ceilings on Linux) on what it copies because ./publish is where every
// install/distribution starts from
// (13 §4 lesson: always take installers from the publish directory, never a build/ tree).
//
// ⚠️ ./publish IS A PRODUCT DIRECTORY, NOT A RUN DIRECTORY (RV-73, owner
// 2026-07-31 — docs/decisions/2026-07-31-owner-b2-outbox-rulings.md §Options 4).
// It used to be both, and one directory answering two questions cost a
// deterministic `EBUSY: resource busy or locked, copyfile … FlowMic.exe` on EVERY
// round: Windows write-locks the image of a running exe, and the owner's running
// FlowMic was that exe. The run copy now lives elsewhere and gets there by an
// explicit action — `node scripts/install-local.mjs` — never as a side effect of
// publishing. This script writes ONLY under ./publish and must stay that way.
//
// Three products land here:
//   1. the two MSI installers (en-US / zh-CN),
//   2. the Android APK (copied through if a built one exists),
//   3. FlowMic-portable/ — the ONE-CLICK bundle the owner asked for: the desktop
//      exe, the sidecar server, and a private node runtime in one directory.
//      Distribute it (or hand it to install-local.mjs); do not launch it in place.
//
// The portable bundle deliberately has NO .cmd/.bat launcher. A batch file opens
// a console window, which is precisely what「运行时不要出现SERVER的黑窗口」rules
// out. FlowMic.exe is the entry point: it is a /SUBSYSTEM:WINDOWS binary (see
// src-tauri/src/main.rs) and it spawns the sidecar with CREATE_NO_WINDOW (see
// sidecar/io.rs), so nothing in the chain owns a console.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  stage as stageFile,
  stageAndroidApk,
} from './publish-apk-gates.mjs';
import { verifyArtifactsCarryNoLanIp } from './publish-lan-ip-gate.mjs';
import { verifyCopyAudited } from './copy-scent-receipt.mjs';
import { verifyNoticeCurrent } from './publish-notice-gate.mjs';
import { verifyDiskHeadroom } from './publish-disk-space-gate.mjs';
import { applyLinuxAdoptedDisposition, hostRoundPlatform, removeAllExcept, verifyAdoptedArtifactsSurvive } from './publish-adopted-artifact-gate.mjs';
import { verifyLinuxZipsHaveNoDevCopy } from './linux-dev-copy-gate.mjs';
import { publishPortableArchive } from './publish-portable-archive.mjs';
import { readValidReceipt, reuseBanner } from './gate-receipt.mjs';
import {
  DESKTOP_BUILD_COMMAND,
  EXE_CONTROL_MARKER,
  resolveGatedSha,
  verifyArtifactBuildSha,
} from './build-stamp/artifact-sha-gate.mjs';
import { releaseFolderReadmeText } from './publish-portable-readme.mjs';
import { FREEZE_FLAG, freezeNotice } from './publish-freeze-round.mjs';
import { DEFERRED_FLAG, deferredNotice } from './publish-manifest-deferred.mjs';
import { publishArgvRefusal } from './publish-argv.mjs';
import { PORTABLE_MAIN_EXE, verifyWindowsArtifactsSigned } from './windows-signature-gate.mjs';
import {
  assembleWindowsPortableTree,
  listVersionedMsis,
  verifyShippedReadmeVersion,
  verifyWindowsBuildInputs,
} from './publish-windows-gates.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = join(ROOT, 'apps', 'desktop');
const TAURI = join(DESKTOP, 'src-tauri');
const RELEASE = join(TAURI, 'target', 'release');
const BUNDLE = join(RELEASE, 'bundle', 'msi');
const OUT = join(ROOT, 'publish');
const PORTABLE = join(OUT, 'FlowMic-portable');

/** The reference version — the same root package.json version-sync compares
 *  every other face against. Artifact NAMES derive from it so a filename can
 *  never disagree with what is inside it. */
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

let failed = false;
const fail = (m) => { console.error(`✗ ${m}`); failed = true; };
const ok = (m) => console.log(`✓ ${m}`);
const stage = (src, destDir, destName = null) => stageFile(src, destDir, destName, ok);

// ── S7 (0.3.0): manifest-before-artifacts, enforced not remembered ──────────
//
// scripts/build-update-manifest.mjs reads ./publish and writes
// update-manifest.json with URLs that point into the LAN download center
// (DOWNLOAD_BASE) — so the manifest only tells the truth once those bytes are
// actually ON the download center, not merely once they are staged locally in
// ./publish. `--skip-lan` means THIS run never uploads anything anywhere, so
// pairing it with `--with-manifest` would write a manifest whose URLs
// dereference to nothing until a human separately remembers to (a) run the
// upload and (b) run the manifest step, in that order, by hand — which is
// exactly the "先产物后清单 is an oral rule" hole this card exists to close.
//
// Checked FIRST, before any artifact/build-output work below, so the refusal
// is reachable (and provable) independent of whether a real MSI/APK/exe has
// been built on this machine — it is a flag-combination fact, not a build-state
// fact.
const WITH_MANIFEST = process.argv.includes('--with-manifest');

// ── freeze round (owner 2026-09-09) ────────────────────────────────────────
// Checked HERE, beside the other flag-combination fact, for the same reason:
// it is a fact about the arguments, not about the build, so the refusal is
// reachable before a single byte is written. What the flag does — and the
// three things it deliberately does NOT do — is in publish-freeze-round.mjs.
const FREEZE_ROUND = process.argv.includes(FREEZE_FLAG);

// ── manifest deferred (orchestrated round) ─────────────────────────────────
// Same spot, same reason again: a fact about the arguments and the environment,
// so the refusal is reachable before a byte is written. This flag does NOT skip
// ruling ①'s gate — it moves the assertion to the step of the same `pnpm ship`
// run that can answer it honestly, and it is refused outside such a run. All of
// the reasoning is in publish-manifest-deferred.mjs.
const MANIFEST_DEFERRED = process.argv.includes(DEFERRED_FLAG);

// All three flag-combination refusals above (freeze allowlist, deferral lock,
// --with-manifest with --skip-lan) plus the adopted-artifact disposition are
// asked through ONE function, the same one scripts/ship-publish-argv.test.mjs
// feeds every command line ship.mjs can build (publish-argv.mjs says why).
{
  const refusal = publishArgvRefusal(process.argv.slice(2));
  if (refusal) { console.error(refusal); process.exit(1); }
}

// ── GATE 0-pre: two facts about the disk, read before anything is written ───
// docs/RELEASE-IRONRULES.md's 「磁盘」 and 「跨机产物」 rules, promoted out of its
// human-only §1 into §2 by this wiring (cited by NAME: that list renumbered
// twice on the day this was written). Both are pure reads, so they precede
// Gate 0's minutes — and the disk one precedes the first byte this process
// writes. Measurements, thresholds and refusal texts live in the two modules.
if (!verifyDiskHeadroom(ROOT, fail, ok)) process.exit(1);
const ROUND_PLAT = hostRoundPlatform();
const adoptedPre = verifyAdoptedArtifactsSurvive({ outDir: OUT, version: VERSION, roundPlatform: ROUND_PLAT });
if (adoptedPre.refusal) { fail(adoptedPre.refusal); process.exit(1); }
ok(adoptedPre.notice);

// ── GATE 0: `pnpm verify:delivery`, red means stop (B7, owner 2026-08-02) ────
//
// THE FIRST THING THIS SCRIPT DOES, before it even looks at the binaries.
//
// Why it is automated instead of written down: 「红着没人知道」 has now happened
// TWICE on the same gate. G12 was red from 0.2.4 onward and nobody saw it for a
// day; G17 was red for a whole round because the pricing doc it quotes had been
// half-superseded. Both times the gate existed, was correct, and simply was not
// run — because the only thing that ran it was a human remembering to. The repo's
// own rule about that is explicit: 「要靠人记住的纪律，已经被漏掉两次，就该自动化。」
// This is the third time, so it does not get to depend on memory again.
//
// Why HERE and NOT in pre-commit: owner's B7 ruling. The golden paths start a real
// server and a real socket (~35s+), which cannot live in a per-commit hook — that
// is exactly how a gate becomes something everyone disables. pre-commit keeps its
// second-scale lint+types gate and is deliberately NOT touched by this change.
// Publishing, by contrast, happens a handful of times a round and is the last
// moment before an artifact reaches the owner, so it can afford the full run.
//
// There is deliberately NO bypass flag and NO env override. An env var is
// invisible to the next reader; a flag becomes the thing everyone types. If this
// gate has to be skipped, the honest way is to delete these lines in a commit —
// then the bypass is a diff somebody can see, which is the whole point.
//
// ── C10-4: a RECENT PROOF OF THE SAME TREE MAY STAND IN FOR A RERUN ─────────
// Measured on 0.3.6: this gate and deploy/delivery_gate.py each ran the full
// chain, twice on a tree that had not changed a byte since the previous green
// run — six to ten minutes per round re-deriving a proof that already existed.
//
// 🔴 THE RULE, AND IT IS NOT A CACHE. A receipt stands in ONLY when HEAD sha,
// the working-tree fingerprint, the toolchain readings AND the age window all
// match (scripts/gate-receipt.mjs owns every one of those judgements). When it
// does, that fact is ANNOUNCED at the same volume as the gate's own heading,
// naming the minute the proof was made — a silent skip would make a reused
// proof and a fresh one look identical in this log, which is the precise defect
// this repo keeps paying for. When any condition fails, the reason is printed
// and the full chain runs; there is no path where "reused" is quiet and no flag
// that forges a receipt (the only writer is the last link of the chain itself).
{
  const proof = readValidReceipt();
  if (proof.ok) {
    console.log(reuseBanner(proof));
  } else {
  console.log('── verify:delivery (lint + types + clippy + golden) ─────────────');
  console.log(`   (no reusable gate proof: ${proof.reason})`);
  const t0 = Date.now();
  const gate = spawnSync('pnpm', ['verify:delivery'], { cwd: ROOT, stdio: 'inherit', shell: true });
  if (gate.error) {
    console.error(`✗ could not run \`pnpm verify:delivery\`: ${gate.error.message}`);
    console.error('  A gate that cannot run is a FAILED gate, not a skipped one.');
    process.exit(1);
  }
  if (gate.status !== 0) {
    console.error(`✗ verify:delivery FAILED (exit ${gate.status}) — refusing to publish.`);
    console.error('  Fix it. Do not publish around it: an artifact built on a red gate is');
    console.error('  exactly the state the owner cannot tell apart from a green one.');
    process.exit(1);
  }
  ok(`verify:delivery green (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
}

// GATE 0b (NOTICE current, card L4) lives in scripts/publish-notice-gate.mjs —
// extracted VERBATIM, reasoning and all, to pay for GATE 0e below (same
// precedent as publish-apk-gates.mjs). It exits the process on failure.
verifyNoticeCurrent(ROOT, ok);

// APK content gates (version / self-update / disclosure copy) live in
// scripts/publish-apk-gates.mjs — extracted so this file stays under the
// 800-line cap (same precedent as publish-portable-archive.mjs for UP-9).

const gated = resolveGatedSha({ root: ROOT });
if (process.platform === 'linux') {
  const { publishLinuxArtifacts } = await import('./publish-linux.mjs');
  publishLinuxArtifacts({ root: ROOT, outDir: OUT, version: VERSION, expectedBuildSha: gated.sha, log: ok });
  stageAndroidApk({ root: ROOT, outDir: OUT, version: VERSION, gated, fail, ok });
  if (failed) {
    console.error('\n✗ publish FAILED');
    process.exit(1);
  }
  const linuxAdopted = applyLinuxAdoptedDisposition({ outDir: OUT, version: VERSION, roundPlatform: ROUND_PLAT, log: ok });
  if (linuxAdopted.refusal) { fail(linuxAdopted.refusal); process.exit(1); }
} else {
const winInputs = verifyWindowsBuildInputs({ root: ROOT, desktopDir: DESKTOP, tauriDir: TAURI, releaseDir: RELEASE, fail, ok });
if (!winInputs.ok) process.exit(1);
const { exePath, exeBuf, serverJs, serverPkg, stagedNode, noticeSrc, mainAsset } = winInputs;

// ── GATE 0f: the artifacts were built from the commit the gate proved (SC-5) ─
//
// The blocks above ask "are these the right bytes for THIS build?" — the right
// frontend, the pinned runtime, a current sidecar. None of them can answer the
// question the parallel ship chain creates: WHICH COMMIT are these bytes from?
// Gate 0 proves a TREE and writes a receipt naming its sha; the builds now run
// in parallel with that gate, on warm worktrees with a warm `target/`, so "the
// exe is one commit behind the receipt" is a state that occurs and that looks
// exactly like a correct round. Risk R1 of the 2026-09-17 ship-chain design.
//
// The reference sha and the three-way verdict (ok / unstamped / mismatch, with
// BLIND decided first off a control marker) live in
// scripts/build-stamp/artifact-sha-gate.mjs; the stamp itself is put into the
// exe by apps/desktop/src-tauri/build.rs and into the APK by the
// `--dart-define` in apps/mobile/Makefile, both fed by ONE rule
// (scripts/build-stamp/require-clean-sha.mjs).
//
// No bypass flag, matching Gate 0's precedent verbatim.
console.log(`\n── build provenance (GATE 0f) — reference: ${gated.source} ──`);
if (!verifyArtifactBuildSha({
  label: 'desktop exe',
  buf: exeBuf,
  controlMarker: EXE_CONTROL_MARKER,
  expectedSha: gated.sha,
  buildCommand: DESKTOP_BUILD_COMMAND,
  fail,
  ok,
})) process.exit(1);

// ── GATE 0d: no UNDECLARED LAN address in the bytes about to ship (OSS-DEFAULTS)
//
// The block above asks "are these the RIGHT bytes?". This asks "what is IN
// them?" — and it is asked here, before the clean/stage section below, because
// after that point server.js has already been copied into publish/ and the
// portable bundle, i.e. the leak has already been staged for distribution.
//
// Closes the open account scripts/scan-artifact-lan-ip.mjs was left holding
// ("an unrun scanner is worth exactly as much as an unrun test"). The accounting
// that keeps this gate green on a correct tree — and the argument for why the
// preset catalogue is DECLARED rather than waived away — lives in the helper:
// scripts/publish-lan-ip-gate.mjs. Same shape as the APK content gates above:
// import the scanner's functions, refuse rather than guess, no bypass flag.
//
// Deliberately scans the SOURCE artifacts, not publish/: at this moment publish/
// still holds last round's output, and refusing this round over last round's
// bytes measures the wrong build (W6R 「否则我量的是别人」).
if (!verifyArtifactsCarryNoLanIp(fail, ok)) process.exit(1);

// ── GATE 0e: the outward copy in this build has been through the AI-scent audit
//
// The gate above asks what is IN the bytes. This asks who WROTE them — whether
// the strings a stranger is about to read have been looked at by the reviewer
// that docs/rebuild/21-OUTWARD-COPY-VOICE-CONTRACT.md §M4 always said this half
// of the contract needed, and that nothing implemented until 2026-09-01.
//
// It reads a RECEIPT rather than calling the model: a release that depended on
// one LAN host being up would acquire a skip flag the first afternoon that host
// was down. The audit happens at acceptance time, when there is a person to
// argue with; publish only asks whether the copy has moved since.
//
// ⚠️ TODAY IT WARNS, and the arming switch is not a date but the stock sweep's
// own completion (`$stockSweep` in verify/copy-scent/baseline.json). 13,349
// units across nine locales have never been read by the auditor; a refusal
// landing before that sweep would be red on day one for a reason nobody could
// clear in one sitting, which is how gates die here. The module says all of
// this out loud on every run rather than passing silently.
if (!(await verifyCopyAudited(fail, ok))) process.exit(1);

// ── GATE 0g: every Windows PE that ships is signed AND timestamped (IT-19) ──
// Asked before the clean below, so a refusal leaves last round's ./publish
// intact. Only THIS version's installers (the bundle dir keeps every MSI it
// ever built — staging both would be a coin-flip about which one installs).
// What counts as signed, the verifier controls and the refusal texts live in
// scripts/windows-signature-gate.mjs; the portable tree is asked again below.
const SIGN_SCRATCH = join(ROOT, '.local', 'windows-signature-gate');
const msis = listVersionedMsis(BUNDLE, VERSION);
if (msis.length === 0) { fail(`no ${VERSION} MSI in target/release/bundle/msi (stale bundle? run tauri:build)`); process.exit(1); }
if (!verifyWindowsArtifactsSigned({
  msis: msis.map((f) => join(BUNDLE, f)),
  // The DIRECT variant — what the in-app updater, the download centre and
  // GitHub serve. A store-variant (offline WebView2) MSI left in the bundle
  // dir is refused here by content (scripts/msi-webview2-offline.mjs).
  msiVariant: 'direct',
  trees: [{ dir: join(TAURI, 'resources'), label: 'staged resources' }],
  files: [{ path: exePath, label: 'desktop exe', requireOurs: true }],
  scratchRoot: SIGN_SCRATCH, fail, ok,
})) process.exit(1);

// ── clean + recreate ────────────────────────────────────────────────────────
// A best-effort clean, NOT a precondition. On Windows a shell whose cwd is inside
// publish/, an editor watching it, or an antivirus scanning a fresh MSI all hold
// the directory and rmdir fails EBUSY. Refusing to publish over that would block
// staging for a reason that has nothing to do with the artifacts, which is worse
// than a stale leftover: every file below is overwritten by name anyway, and the
// SHA256 sidecars make "which build is this" answerable regardless. So: try to
// clean, say so if we could not, and carry on.
//
// Post-RV-73 there is ONE holder this branch should no longer ever see: a FlowMic
// running out of publish/. That was the every-round EBUSY, and the run copy now
// lives outside this tree — so if it happens anyway, say what to do about it
// instead of quietly absorbing it (this is the only place that state is visible).
//
// The cross-machine gate is asked AGAIN here, next to the removal it governs:
// publish/ is shared between windows (up6 measured another window staging an
// artifact there mid-card) and Gate 0 takes minutes, so the earlier answer is a
// claim about a directory that has since moved on.
const adoptedNow = verifyAdoptedArtifactsSurvive({ outDir: OUT, version: VERSION, roundPlatform: ROUND_PLAT });
if (adoptedNow.refusal) { fail(adoptedNow.refusal); process.exit(1); }
// NR-107: no `DEV:` placeholder ships in a Linux portable zip carried through this round.
try { verifyLinuxZipsHaveNoDevCopy(OUT, adoptedNow.keep); } catch (e) { fail(e.message); process.exit(1); }
try {
  if (adoptedNow.keep.length > 0) removeAllExcept(OUT, adoptedNow.keep, (m) => console.log(m));
  else rmSync(OUT, { recursive: true, force: true });
} catch (e) {
  console.log(`· could not clear ${OUT} (${e.code}) — overwriting in place`);
  console.log('  (if the holder is a FlowMic launched from publish/: the run directory has already been split out,');
  console.log('   use `node scripts/install-local.mjs` to update the run copy, do not launch from here again — RV-73)');
  // Whatever survived, an artifact from ANOTHER version must not linger beside
  // this one: two MSIs a digit apart in one directory is precisely the「装了哪
  // 一版」confusion the per-round bump exists to end. Drop them by name.
  for (const f of readdirSync(OUT)) {
    // `zip` joined this list with card UP-1: the portable bundle is now shipped
    // as FlowMic-<VERSION>-portable-<platform>.zip, so a leftover from an older
    // round is the same 「装了哪一版」 confusion two MSIs side by side would be.
    if (!/\.(msi|apk|zip|deb)(\.sha256)?$/i.test(f) || f.includes(VERSION)) continue;
    try {
      rmSync(join(OUT, f), { force: true });
      console.log(`· dropped stale ${f}`);
    } catch { /* locked too — the SHA sidecars still disambiguate */ }
  }
}
mkdirSync(join(PORTABLE, 'resources'), { recursive: true });

console.log('\n── license notice (card L4) ──');
// Third-party attribution owed under Apache-2.0 §4(d) + the bundled MIT
// dependencies' own terms — belongs beside BOTH distribution forms, not just
// the one Vite embeds into the exe's webview (apps/desktop/public/NOTICE):
// the portable bundle and the MSI's install directory are both places a user
// or reviewer might look for it without ever opening the app.
stage(noticeSrc, OUT);
stage(noticeSrc, PORTABLE);

console.log('\n── installers ──');
// `msis` = this version's installers only, chosen (and signature-gated) at GATE 0g.
const staged = msis.map((f) => stage(join(BUNDLE, f), OUT));

stageAndroidApk({ root: ROOT, outDir: OUT, version: VERSION, gated, fail, ok });

const { nodeVersion } = assembleWindowsPortableTree({
  desktopDir: DESKTOP,
  tauriDir: TAURI,
  portableDir: PORTABLE,
  noticeSrc,
  exePath,
  serverJs,
  serverPkg,
  stagedNode,
  version: VERSION,
  fail,
  ok,
  stageNotice: false,
});

// ── the manifest owner-facing README ──────────────────────────────────────
const filesBlock = staged.map((s) => `#   ${s.name}\n#     SHA256 ${s.hash}`).join('\n');
let head = '';
try {
  head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
} catch { /* not fatal — the hashes below are the real identity */ }

writeFileSync(join(OUT, 'README.txt'), releaseFolderReadmeText({ version: VERSION, head, mainAsset, nodeVersion, filesBlock }));
ok('README.txt (release folder)');
// The two text files above are the only user-facing prose this script emits, and
// they carried a hard-coded `0.1.0` for four minor versions — shipped in every
// bundle, telling the owner 「版本号恒为 0.1.0」 long after the per-round bump had
// made that false. Filenames were templated; prose was not, and nothing checked.
verifyShippedReadmeVersion({ label: 'README.txt (release folder)', file: join(OUT, 'README.txt'), version: VERSION, nodeVersion, fail });
ok(`shipped text mentions ${VERSION} and nothing staler`);

// GATE 0g, second half: the portable tree exactly as it is about to be zipped.
if (!verifyWindowsArtifactsSigned({
  trees: [{ dir: PORTABLE, label: 'FlowMic-portable', mainExe: PORTABLE_MAIN_EXE }],
  scratchRoot: SIGN_SCRATCH, fail, ok,
})) process.exit(1);

if (failed) {
  console.error('\n✗ publish FAILED');
  process.exit(1);
}

// The portable bundle as a distributable FILE (card UP-1), then the gate that
// refuses it when the exe inside lacks the in-place self-updater (card UP-9).
//
// Both halves live in scripts/publish-portable-archive.mjs, comments verbatim —
// not for tidiness: this file stood at 798 lines against verify:lint's 800-line
// cap, so the UP-9 gate physically could not be added inline, and 「按仓里成例
// 做结构拆分而不是删证据」is the repo's rule for exactly that situation.
//
// The CALL SITE stays here, in this position — after every preflight above,
// before the download-center step below — because that ordering is the whole
// wiring: it makes "the portable ships too, and only if it is not stale" a
// call-order fact in this file rather than a step someone has to remember.
//
// 🔴 It EXITS on refusal rather than setting `failed`: this runs AFTER the last
// `if (failed) process.exit(1)` above, so a flag nobody reads again would let a
// refused artifact upload anyway.
publishPortableArchive({ root: ROOT, outDir: OUT, version: VERSION, fail, ok });
}

console.log(`\n✓ published → ${OUT}`);

// ── LAN download center (owner 2026-07-31) ──────────────────────────────────
// A release = two halves: ./publish (local artifact area) + the LAN download
// center (team distribution face). Doing only the first half and not saying
// the second half was skipped is silent failure at the process layer — so they
// are chained by default; skipping must be an explicit --skip-lan (for offline
// rounds). On failure the local staging is still intact; re-run
// `node scripts/publish-download-center.mjs` alone to catch up, no need to
// re-walk the whole publish.
if (!process.argv.includes('--skip-lan')) {
  console.log('\n── LAN download center ──');
  // Card IT-33. scripts/publish-download-center.mjs is the internal LAN
  // publisher (site address, how the publish key is fetched, network
  // whitelist) and is DELIBERATELY excluded from the open-source export
  // (docs/archive/strategy/2026-08-02-opensource-content-list-and-history-audit.md
  // §4-③, §5 last row). A tree built from that export will never have this
  // file — that is the tree's permanent shape, not a transient fault.
  //
  // Routing this through the same catch block as a real upload failure
  // (below) was considered and rejected: that message tells the operator to
  // re-run `node scripts/publish-download-center.mjs`, which is actively
  // wrong advice for a file that will never exist here — it reads as "this
  // failed, try again", not "this capability was never shipped to you".
  // Skipping it silently was rejected too, for the reason written into the
  // comment above this block: "只做前半而不说后半没做，就是流程层的静默
  // 失败" — a silent skip here would recreate exactly that shape, in the one
  // tree where nobody has a real LAN download center to notice the gap
  // against. So: named, loud, and — deliberately — NOT fatal. Treating
  // "this capability is absent by design" as a hard failure would mean
  // publish.mjs cannot succeed even once on an open-source checkout unless
  // every invocation remembers an undocumented-to-them flag; that is a worse
  // outcome than a very visible non-fatal notice, for a tree where this was
  // never going to work regardless of what today's run does differently.
  const downloadCenterScript = join(ROOT, 'scripts', 'publish-download-center.mjs');
  if (!existsSync(downloadCenterScript)) {
    console.log('⚠ scripts/publish-download-center.mjs is ABSENT from this tree.');
    console.log('  This is the open-source export, which does not ship the internal LAN');
    console.log('  publisher (site address, publish-key fetch procedure, network whitelist).');
    console.log('  Nothing was uploaded anywhere. ./publish/ above is already complete and');
    console.log('  correct on its own — to distribute it yourself, host those files however');
    console.log('  fits your infrastructure, or run `node scripts/install-local.mjs` for a');
    console.log('  local run copy.');
    if (WITH_MANIFEST) {
      console.log('  · --with-manifest also skipped: it writes URLs into the same LAN download');
      console.log('    center this tree has no way to publish to.');
    }
  } else {
    try {
      execFileSync(process.execPath, [downloadCenterScript], { stdio: 'inherit' });
    } catch {
      console.error('\n✗ 内网下载中心发布 FAILED（本地 ./publish 已完成且可用；修复后单独重跑 node scripts/publish-download-center.mjs）');
      process.exit(1);
    }
    // S7: wired in HERE — after the upload above has already returned success —
    // and nowhere earlier, so "artifacts first, then manifest" is a call-order
    // fact in this file instead of a rule someone has to remember to follow by
    // hand. Opt-in via --with-manifest: build-update-manifest.mjs remains a
    // fully standalone, independently-runnable script (unchanged by this) for
    // anyone who wants to publish and update the manifest as two separate,
    // deliberate acts instead.
    if (WITH_MANIFEST) {
      console.log('\n── update manifest (--with-manifest) ──');
      try {
        execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-update-manifest.mjs')], { stdio: 'inherit' });
      } catch {
        console.error('\n✗ update-manifest generation FAILED (artifacts and LAN download center are both ready; after the fix, re-run node scripts/build-update-manifest.mjs alone)');
        process.exit(1);
      }
    }

    // ── ruling ① companion gate (owner 2026-08-10): the LIVE face must agree ──
    //
    // Measured on 0.2.61's release evening (device-line handoff §8-1): relay
    // health, three APK byte gates, download-center /latest and artifact sha256
    // were ALL green while the public /api/updates/latest still advertised
    // 0.2.59 — every gate measured "is the package right", none measured "will
    // the update service tell anyone it exists". This gate asks exactly that,
    // at the only moment it can be asked honestly: after the artifacts are on
    // the download center. It runs on every LAN-publishing run — with or
    // without --with-manifest, because the live face can be stale either way
    // (skipping the manifest step entirely is precisely how 0.2.61 shipped).
    //
    // It fails HARD on mismatch so a publish run cannot end green while clients
    // are still being told the previous version is the latest. That means a
    // normal first run ends RED here until the manifest is deployed — that is
    // the ruling's stated shape («不让你以为做完了», not «帮你生成»), not a
    // defect: this script deploys nothing (production deploys belong to the
    // device line — docs/archive/FLEET.md), so "done" is simply not this script's to
    // declare until the public endpoint says so. The message below names what
    // remains; the gate re-runs standalone until green.
    // 🔴 The freeze exit replaces the gate; it never makes the gate pass. Same
    // stopping point, same sentence ("the live manifest was not updated, and
    // here is what it still points at"), different exit code — because in a
    // freeze round that state is where the round was always going to end. The
    // flag is the only thing separating it from a round that forgot.
    if (FREEZE_ROUND) {
      console.log(await freezeNotice({ version: VERSION }));
    } else if (MANIFEST_DEFERRED) {
      console.log(await deferredNotice({ version: VERSION }));
    } else {
    console.log('\n── live update-manifest check (ruling ① 2026-08-10 companion gate) ──');
    try {
      execFileSync(process.execPath, [join(ROOT, 'scripts', 'verify-live-update-manifest.mjs')], { stdio: 'inherit' });
    } catch {
      console.error('\n✗ live /api/updates/latest has not yet announced this round\'s version —— 发布还没有做完。');
      console.error('  The artifact and LAN-download-center halves are fine; what is missing is the 「更新服务告诉客户端有新版」 half-step:');
      console.error('    1. node scripts/build-update-manifest.mjs   (if this round did not use --with-manifest)');
      console.error('    2. deploy publish/update-manifest.json as live /etc/flowmic-app/updates.json');
      console.error('       (production deploys belong to the device line — docs/archive/FLEET.md)');
      console.error('    3. node scripts/verify-live-update-manifest.mjs   (re-run this gate until green)');
      process.exit(1);
    }
    }
  }
} else {
  console.log('\n· --skip-lan：跳过内网下载中心（本轮产物只在 ./publish，团队拿不到 —— 补发跑 node scripts/publish-download-center.mjs）');
  if (FREEZE_ROUND) {
    console.log(`  · ${FREEZE_FLAG} had nothing to do this round: the manifest gate only runs after a download-centre upload, and this run uploaded nothing.`);
  }
}

// ./publish is a PRODUCT directory (RV-73). Nothing above launched anything and
// nothing above wrote outside it — so the last word here is the one action that
// takes a build from "staged" to "the copy I actually run", named out loud.
console.log('\n下一步（发布不会替你做，这是 RV-73 的整个要点）：');
console.log('  · update the local run copy:  node scripts/install-local.mjs');
console.log('  · install on the phone:       node scripts/serve-apk.mjs  then open the printed URL on the phone');
console.log('  ⚠ do not launch FlowMic from publish/ — these files will be overwritten next round.');
if (!WITH_MANIFEST) {
  console.log('  · update manifest: not generated this round (off by default). Add --with-manifest to generate');
  console.log('    update-manifest.json automatically after a successful LAN download-center publish; or run node scripts/build-update-manifest.mjs later on its own.');
}

