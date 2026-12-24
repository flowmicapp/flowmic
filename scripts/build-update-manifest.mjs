// FlowMic in-app update manifest generator (L-④, owner 2026-08-02).
//
// SPEC-REF:
//   docs/decisions/2026-08-02-in-app-update-both-ends.md
//   docs/archive/strategy/2026-08-02-l4-in-app-update-design.md §1 (contract) / §2.2 ① (hash gate, first stage)
//   apps/server-core/src/http/update-routes.ts (endpoint, the second stage of the same shape rules)
//   docs/decisions/2026-08-10-owner-seven-rulings-after-0261.md ① (manifest semantics)
//
// Reads artifacts in ./publish that **have already been verified by publish.mjs** + their .sha256 sidecars,
// and writes publish/update-manifest.json — this file's contents are exactly what both clients
// receive when they GET /api/updates/latest.
//
// Since owner ruling ① (2026-08-10) the manifest's meaning is "latest
// DOWNLOADABLE per platform", not "what this round built": the script fetches
// the LIVE manifest and merges — a platform with no artifact in this round's
// ./publish keeps its live entry (re-verified byte-for-byte below like
// everything else), and a platform present in both takes the higher version.
// Measured cost of the old semantics: 0.2.61 shipped windows+android only and
// macos-arm64 (live at 0.2.59) vanished from the manifest wholesale.
//
// Two ways to run it, both valid:
//        node scripts/build-update-manifest.mjs           # standalone, writes the file
//        node scripts/build-update-manifest.mjs --check   # verify only, do not write
//    ⚠️ **Both ways still do the remote verification** (闸 ②, card UP-10). `--check` especially
//    must not be an exception: it answers "can this manifest be generated", and **a manifest
//    that points at 404s does not count as generable**.
//    Offline drills add `--skip-remote-verify` (off by default; prints a loud banner).
//    A third, narrow way exists for the round where ONLY a store row moves:
//        node scripts/build-update-manifest.mjs --store-only --ios <x.y.z> [--ios-store-url <https://…>]
//    see the "store-only mode" block below the flag parsing for what it ignores and why.
//    And publish.mjs chains it via `--with-manifest` (called **only after the LAN download
//    center upload has succeeded**, so 「先产物后清单」 is a call-order fact in that file,
//    not an oral rule).
//
// 🔴 This paragraph originally said 「**本轮刻意不接进 publish.mjs**……接进 publish.mjs 是一行
//    execFileSync，等 0.2.49 发完再动」. That sentence was true when written, **today it is false**:
//    `--with-manifest` has long been wired in〔measured 2026-08-08, this machine dev-pc-a:
//    `grep -n with-manifest scripts/publish.mjs` hits the `WITH_MANIFEST` constant and
//    the trailing `execFileSync(..., 'build-update-manifest.mjs')`〕.
//    The original is not kept: it described a "not yet done" state, and that work is finished —
//    leaving it would only make the next person think they still have to wire it themselves.
//    **A stale truth is more dangerous than an obvious falsehood,
//    because it reads as if someone already checked.**
//
// ── Why a script produces this instead of hand-maintaining it ──────────────
//
// A hand-maintained manifest will drift, and it drifts in the worst way: it points at a file
// that does not exist, or carries a sha256 that does not match, and then every client refuses
// to install — a "updates are broken" failure that looks locally like everything is fine.
// Same shape as the version-sync rule: **two means answering the same question is what bites**.
// The publish chain has already computed the hashes and already uploaded RELEASE_NOTES;
// this step only structures facts that already exist.
//
// ── 🔴 Hash gate, stage ① ──────────────────────────────────────────────────
//
// Artifact has no .sha256 sidecar / sidecar does not match the file ⇒ **the whole manifest
// is not produced**, rather than emitting an entry with no hash. Reason: the download center
// is HTTP-only, and stage-one Windows is unsigned ⇒ until code signing lands, sha256 is the
// only integrity guarantee for the installer.
// A manifest entry with no sha256 is quietly taking that only gate off.
//
// ── 🔴 Ordering iron rule ──────────────────────────────────────────────────
//
// **Upload the artifacts first, then update the manifest.** The other way around hands every
// client that checks for updates during the gap a URL that points at a file that does not exist.
//
// 🔴 这一段原本收尾于 「**这条脚本拦不住它 —— 它是流程约束，写在发布 runbook
//    里**」. That sentence was true when written, **and is false after card UP-10 (2026-08-09)**:
//    it can be blocked now, see **gate ②** below. The original is not kept, for the same reason
//    as the correction above, word for word — leaving a stale truth that says "there is no gate
//    here" means the next person will never even ask "is there already a gate",
//    and that is exactly where a stale truth costs the most: it keeps a question from being asked.
//
// ⚠️ The order itself **has not been cancelled; it only moved from "someone has to remember"
//    to "no manifest comes out unless you do it"**.
//    In `publish.mjs`, `--with-manifest` still only calls this script after the download-center
//    upload has succeeded, and `--with-manifest` paired with `--skip-lan` is already refused
//    explicitly on that side. Gate ② is the **third stage**; it covers the cases those two
//    cannot: **this script is run on its own** (after a failed upload, before an upload,
//    after the publish key was rejected by the site, or after only half the artifacts went up).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// classify() and the round-artifact predicate moved VERBATIM (comments included)
// to scripts/update-manifest-lib.mjs for owner ruling ① (2026-08-10): the
// end-of-publish gate (scripts/verify-live-update-manifest.mjs) needs the same
// "which platform is this artifact for" answer, and this file is all top-level
// statements — nothing can import from it without running it. The lib is where
// the pack-portable.mjs naming-contract import now lives, for the same
// one-owner reason it lived here.
import {
  classify,
  compareVersions,
  fetchLiveManifest,
  isRoundArtifactName,
  mergeLivePlatforms,
  mergeLiveStorePlatforms,
  nonPublicUpdateUrls,
  resolveLiveManifestUrl,
  resolveUpdateDownloadBase,
  updateArtifactUrl,
  updateNotesUrl,
} from './update-manifest-lib.mjs';
// Card UP-10's gate ②. Lives in a separate module rather than in this file, for the
// same reason as portable-self-update-marker.mjs: this file **is entirely top-level
// statements**, so importing it is running it once, and a drill script cannot import
// this file to drive the gate. That module is pure (zero side effects, zero I/O at
// import), so the up10 drill can drive the real function against a real loopback
// HTTP server, instead of rewriting the same judgment in the test — a test that
// re-implements its own subject only proves it agrees with itself.
import {
  REMOTE_VERIFY_SKIP_FLAG,
  gateRemoteArtifacts,
  remoteVerifySkipBanner,
} from './verify-remote-artifact.mjs';
import { relayVerdict } from './update-manifest-relay-check.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Test seam only: scripts/store-only-update-manifest.test.mjs points this at a
 *  throwaway directory so it can run this whole script without touching the
 *  real ./publish (the publish-github-release.mjs FLOWMIC_PUBLISH_GITHUB_RELEASE_DIR
 *  precedent). Unset ⇒ ./publish, exactly as before. */
const OUT_DIR_ENV = 'FLOWMIC_UPDATE_MANIFEST_OUT_DIR';
const OUT = process.env[OUT_DIR_ENV] ? join(process.env[OUT_DIR_ENV]) : join(ROOT, 'publish');
const MANIFEST = join(OUT, 'update-manifest.json');
// `PROJECT` / `CHANNEL` lived here to compose the download-centre path segments
// (`/files/<project>/<channel>/…`). Since the URLs moved to the public release
// area (2026-08-15) nothing in this file consumes them, and a constant with no
// consumer is the same shape as a capability with no caller. They still exist
// where they are still true: publish-download-center.mjs, which is what
// actually uploads to that site.

/** Version is read from the root package.json — the same reference face as
 *  publish.mjs:49 / publish-download-center.mjs:35, and the one version-sync
 *  lint compares the other 8 faces against.
 *  🔴 Never hard-code: the portable README.txt once shipped a hard-coded `0.1.0` with
 *  the artifacts for four versions (CLAUDE.md version-number discipline). */
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

/** Where a client is told to fetch the bytes (owner, 2026-08-15 — full account,
 *  including the measured dead link that prompted it, in update-manifest-lib.mjs).
 *  🔴 This used to be the LAN download centre, which meant the manifest's URLs
 *  only worked for someone on 100.64.7.0/24. The download centre is still where
 *  publish.mjs uploads — the two are now separate questions: 「产物存到哪」 and
 *  「告诉客户端去哪拿」, and only the second one is what this file answers. */
const DOWNLOAD_BASE = resolveUpdateDownloadBase();

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');

/** `--flag value` or `--flag=value`, or null. */
function flagValue(name) {
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

// ── store_platforms seeding (iOS, owner 2026-08-20) ─────────────────────────
//
// iOS ships through TestFlight / the App Store, so its manifest entry is NEWS
// (version + pages), never an artifact — and no file in ./publish can ever
// produce it. It enters the manifest one of two ways:
//   · carried forward verbatim from the live manifest (ruling ① merge below),
//   · seeded/advanced by the operator: `--ios <version>` on the round whose
//     TestFlight build actually went live, plus optional
//     `--ios-store-url <https://…>` (the TestFlight invite / store listing).
// 🔴 `--ios` is deliberately MANUAL, not derived from this round's version:
// the manifest must announce what a phone can actually GET, and TestFlight
// processing lags the artifact round — stamping it automatically would prompt
// users toward a build that is not there yet (R11: every claim must be
// backable).
const IOS_VERSION = flagValue('--ios');
const IOS_STORE_URL = flagValue('--ios-store-url');
/** 🔴 Card UP-10's escape hatch, **off by default**. Exists only for offline
 *  drills; it is never derived from any failure (one 'unreachable' **will not**
 *  automatically degrade into a skip — that would make this flag redundant,
 *  and make this gate a gate that cannot fail). Full reasoning is in the
 *  header of verify-remote-artifact.mjs. */
const SKIP_REMOTE_VERIFY = args.includes(REMOTE_VERIFY_SKIP_FLAG);

// ── store-only mode (2026-11-02) ────────────────────────────────────────────
//
// The round this exists for, measured that day: iOS 0.3.118 reached the App
// Store while the live manifest still said ios 0.3.107 — and the normal run
// could not move that one row. It takes the round version from the root
// package.json (0.3.119, unreleased), finds the 0.3.119 linux/mac portable zips
// another round left in ./publish, supersedes the live 0.3.118 rows with them,
// and then fails gate ② because download/v0.3.119 is a 404. Had that release
// existed, the same run would have announced 0.3.119 to every Linux and Mac
// client — a version nobody had decided to ship.
//
// `--store-only` answers a narrower question: "the artifact rows stay exactly
// as live says; move only the store rows". So, in this mode:
//   · ./publish is NOT read and the package.json version is NOT used — the
//     artifact list is empty by construction, so the ruling-① merge below
//     carries every live platform entry forward verbatim (mergeLivePlatforms
//     with an empty map retains every key, by reference);
//   · the live manifest is REQUIRED: 'absent' refuses here (in the normal run it
//     means "this round is the whole truth"; with no round, there is nothing),
//     and --skip-remote-verify is refused outright, because in the normal run
//     that flag also skips the live fetch;
//   · --ios and/or --ios-store-url is REQUIRED, and a run whose store block
//     comes out identical to live is refused — a store-only manifest that moves
//     nothing is a deploy with no purpose;
//   · gates ③ and ② still run on the carried rows: re-verifying what is live is
//     what keeps "latest DOWNLOADABLE" a measured claim (ruling ①).
// After the carry-forward, every artifact row is compared against the live
// answer and any difference refuses the run (it should be impossible; it is
// checked because "should be impossible" is what the 0.3.119 accident was).
//
// ⚠️ The relay deploy compares the file it is about to overwrite, not the
// endpoint we fetched: `manifest_conflicts()` in the web repo's
// deploy/post_switch.py refuses an equal-version entry that differs. The endpoint
// is a re-projection of that file (validateUpdateManifest() in
// apps/server-core/src/http/update-routes.ts copies the known fields only), so
// the carried rows are equal to the file's rows unless the file holds fields the
// relay strips.
const STORE_ONLY = args.includes('--store-only');

let failed = false;
const fail = (m) => { console.error(`✗ ${m}`); failed = true; };
const ok = (m) => console.log(`✓ ${m}`);

if (STORE_ONLY) {
  if (IOS_VERSION === null && IOS_STORE_URL === null) {
    fail('--store-only moves only the store rows, and none was given — pass --ios <x.y.z> and/or --ios-store-url <https://…>');
  }
  if (SKIP_REMOTE_VERIFY) {
    fail(
      `--store-only cannot run with ${REMOTE_VERIFY_SKIP_FLAG}: that flag skips the live-manifest fetch, ` +
        'and store-only is nothing but the live manifest carried forward',
    );
  }
  if (failed) {
    console.error('\n✗ 清单未生成 — store-only refused before reading anything.');
    process.exit(1);
  }
  console.log(`── store-only: ./publish and package.json (${VERSION}) are ignored; artifact rows come from the live manifest only ──`);
}

/* classify(filename) lived here until ruling ① (2026-08-10); it is now the
 * shared scripts/update-manifest-lib.mjs export imported above, moved verbatim
 * — every comment line, including the kind-is-a-cross-language-contract
 * ledger, travels with the function it explains. */

if (!STORE_ONLY && !existsSync(OUT)) {
  console.error('✗ no ./publish — run node scripts/publish.mjs first');
  process.exit(1);
}

// Only accept this version's artifacts. Mixing in a cross-version leftover is
// the manifest-shaped version of the old 「装了哪一版」 problem
// (publish.mjs:266-268 handles the same fact). The predicate itself (including
// the reason for 「narrow zip match, not a blanket `\.zip$`」) moved with
// classify() into update-manifest-lib.mjs as isRoundArtifactName — which files
// to accept and how to classify them are two halves of one question; split
// across two places they will drift.
// Store-only: no file is collected at all (see the store-only block above).
const files = STORE_ONLY ? [] : readdirSync(OUT).filter((f) => isRoundArtifactName(f, VERSION));
if (!STORE_ONLY && files.length === 0) {
  console.error(`✗ ./publish has no ${VERSION} installer — run node scripts/publish.mjs first`);
  process.exit(1);
}

const platforms = {};
/** The optional store-delivered block (iOS). Filled only by the ruling-①
 *  carry-forward and the operator's `--ios` seed — never by ./publish, which
 *  by construction holds nothing for a store-delivered platform. */
const storePlatforms = {};
/** Store-only: the live manifest as fetched, kept to prove afterwards that the
 *  artifact rows were carried unchanged and that the store block did move. */
let storeOnlyLive = null;
for (const name of files.sort()) {
  const cls = classify(name);
  if (!cls) { fail(`${name} 认不出平台/kind — the manifest must not carry an artifact nobody knows how to use`); continue; }

  const path = join(OUT, name);
  const sidecar = `${path}.sha256`;

  // 🔴 Gate ①-a: no sidecar ⇒ this is not an artifact publish.mjs verified.
  if (!existsSync(sidecar)) {
    fail(`${name} 缺 .sha256 侧车 — it is not an artifact publish.mjs verified; refuse to write it into the manifest`);
    continue;
  }
  const declared = readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0];
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');

  // 🔴 Gate ①-b: sidecar does not match the file ⇒ the artifact was mutated.
  // Here we **deliberately recompute** rather than copy the sidecar: a copied
  // hash only proves "what the sidecar says"; the recomputed one proves "what
  // the bytes about to be downloaded actually are". The manifest answers the latter.
  if (declared !== actual) {
    fail(`${name} 与侧车哈希不符 (sidecar ${declared.slice(0, 12)}… / recomputed ${actual.slice(0, 12)}…) — the artifact was mutated; refuse to write it into the manifest`);
    continue;
  }
  if (!/^[0-9a-f]{64}$/.test(actual)) {
    fail(`${name} computed sha256 has the wrong shape (${actual})`);
    continue;
  }

  const p = (platforms[cls.platform] ??= {
    version: VERSION,
    // The release page for this version — it carries the same notes
    // publish-download-center.mjs uploads as FlowMic-<v>-RELEASE_NOTES.md, on a
    // host a user outside the office can actually open. Version-pinned; the
    // reason is word-for-word the same as artifacts[].url below.
    notes_url: updateNotesUrl(DOWNLOAD_BASE, VERSION),
    artifacts: [],
  });
  p.artifacts.push({
    kind: cls.kind,
    locale: cls.locale,
    filename: name,
    // 🔴 Version-pinned: `<release base>/download/v<version>/<file>`.
    //
    // ⚠️ THE HOST CHANGED (owner, 2026-08-15), THE PINNING LESSON DID NOT. The
    // paragraph below is kept because the lesson it paid for is what makes the
    // GitHub shape the right one too; only the base moved, from the LAN
    // download centre to the public release area (full account, with the
    // measured dead link, in update-manifest-lib.mjs).
    //
    // This originally wrote `/dl/<project>/<channel>/<file>`, and **the comment
    // above it defended that**: roughly 「带了文件名就不是那个永远指向最新的稳定链了，所以固定的
    // sha256 配得上它」. **The first half of that defense is true; the conclusion is false**,
    // and what overturned it was a measurement, not a deduction【measured, 2026-08-09, dev-pc-a, site 100.64.7.68】:
    //
    //   404  /dl/flowmic/release/FlowMic-0.2.58-release.apk
    //   200  /files/flowmic/release/0.2.58/FlowMic-0.2.58-release.apk
    //   200  /dl/flowmic/release/FlowMic-0.2.59-release.apk   ← only because 0.2.59 is latest at that moment
    //   (RELEASE_NOTES, same two shapes: /files form 200, /dl form 404)
    //
    // ⇒ hanging a named file under `/dl/` **stops 「发错字节」, it does not stop 404**:
    // the moment the version is no longer latest, the whole chain vanishes. A hash
    // mismatch is reported honestly by the client, while a 404 is "the update feature
    // does nothing" — **two failure modes, the latter quieter**.
    //
    // 🔴 This conflicts directly with the repo's existing 「零协议改动 ⇒ 中继不需要重新部署」:
    // with `/dl/`, any round that 「上传了产物、按那条规矩跳过中继部署」 would hand **every
    // old client a 404**. Pinning the version makes the conflict disappear — the right
    // fix is to change the URL shape, **not to add another rule someone has to remember**.
    url: updateArtifactUrl(DOWNLOAD_BASE, VERSION, name),
    sha256: actual,
    size: statSync(path).size,
  });
  ok(`${cls.platform}  ${name}  ${actual.slice(0, 12)}…  ${(statSync(path).size / 1024 / 1024).toFixed(1)} MB`);
}

if (failed) {
  console.error('\n✗ 清单未生成 — each line above is 「这份清单会让客户端装上一个没法验的包」。');
  process.exit(1);
}

// Not a single entry for any platform ⇒ do not emit a manifest.
// 🔴 An empty manifest is worse than no manifest: the client will read it as
//    "no platform has an update", when the truth is "this manifest has no content".
//    Unknown ≠ latest.
if (!STORE_ONLY && Object.keys(platforms).length === 0) {
  console.error('✗ no artifact that can be written into the manifest — 拒绝产出一份空清单 (the client would read it as 「已是最新」)');
  process.exit(1);
}

// ── 🔴 owner ruling ① (2026-08-10): manifest semantics = latest DOWNLOADABLE per platform ──
//
// docs/decisions/2026-08-10-owner-seven-rulings-after-0261.md ①. Measured cost
// of the old "this round's artifacts" semantics: 0.2.61 shipped windows+android
// only, and `macos-arm64` — still live at 0.2.59 — vanished from the manifest
// wholesale. Clients ask "is there an update for MY platform", not "how many
// platforms did this round build". So: the live manifest is fetched and merged
// IN PLACE into `platforms` — a platform absent from this round keeps its live
// entry verbatim (including its own notes_url: it describes THAT version), and
// a platform present in both takes the higher version.
//
// This runs BEFORE gate ② below, deliberately: retained entries flow through
// the same remote byte-verification as this round's artifacts, so "latest
// DOWNLOADABLE" is a measured claim every round, not an assumption inherited
// from the round that originally published the entry.
//
// "Could not ask" is a hard refusal, NOT a fallback to building local-only:
// a manifest built blind may silently shrink — the exact shape ruling ① exists
// to end. 'absent' (404/503) is different: that is a DEFINITE answer that
// nothing usable is live, so there is nothing to preserve and this round's
// platforms are the whole truth, said out loud.
if (SKIP_REMOTE_VERIFY) {
  console.log(`\n🔴 ${REMOTE_VERIFY_SKIP_FLAG}: live-manifest merge (ruling ① 2026-08-10) SKIPPED too —`);
  console.log('   any platform not in this round\'s ./publish would be DROPPED from this manifest.');
  console.log('   Offline drills only; a manifest produced under this flag must not be deployed.');
} else {
  const liveUrl = resolveLiveManifestUrl();
  console.log(`\n── manifest semantics (ruling ① 2026-08-10): merge live entries — GET ${liveUrl} ──`);
  const live = await fetchLiveManifest({ url: liveUrl });
  if (live.verdict === 'unreachable') {
    fail(
      `could not ask the live endpoint what is currently downloadable (${live.error}). ` +
        `Refusing to build blind: a manifest built without knowing the live entries may silently ` +
        `DROP a platform (the 0.2.61 macos-arm64 loss ruling ① exists to end). Restore the route ` +
        `and re-run; for offline drills ${REMOTE_VERIFY_SKIP_FLAG} exists and prints what it costs.`,
    );
  } else if (live.verdict === 'invalid') {
    fail(
      `the live endpoint answered in a shape this script cannot honestly merge ` +
        `(HTTP ${live.status ?? '?'}, ${live.detail}). Inspect GET ${liveUrl} by hand — building ` +
        `over an answer we do not understand risks silently dropping a live platform entry.`,
    );
  } else if (live.verdict === 'absent') {
    const detail = live.detail ? `, ${live.detail}` : '';
    if (STORE_ONLY) {
      fail(
        `--store-only: the live endpoint serves no usable manifest (HTTP ${live.status}${detail}), so there ` +
          `are no rows to carry forward. Refusing rather than publishing a manifest with no artifact rows; ` +
          `a first manifest comes from a normal run over a real ./publish.`,
      );
    } else {
      console.log(
        `· live endpoint serves no usable manifest (HTTP ${live.status}${detail}) — nothing to merge; ` +
          `this round's platforms are the whole manifest`,
      );
    }
  } else {
    if (STORE_ONLY) storeOnlyLive = live.manifest;
    const merged = mergeLivePlatforms({ platforms, liveManifest: live.manifest });
    const storeMerged = mergeLiveStorePlatforms({ storePlatforms, liveManifest: live.manifest });
    for (const r of storeMerged.retained) {
      console.log(`· store_platforms.${r.platform}  retained from the live manifest @ ${r.version}`);
    }
    for (const key of storeMerged.unreadable) {
      fail(
        `live store_platforms.${key} is not a shape this script can merge — refusing rather than ` +
          `silently dropping a fielded announcement or re-publishing garbage. Inspect the live manifest by hand.`,
      );
    }
    for (const r of merged.retained) {
      ok(
        `${r.platform}  retained from the live manifest @ ${r.version} — no ${r.platform} artifact ` +
          `this round, and clients on it still deserve an answer (ruling ①)`,
      );
    }
    if (merged.retained.length > 0) {
      console.log(
        '  · retained entries are re-verified at their own published URLs below. If one has been ' +
          'rotated out (the center keeps only the latest 3 versions), the verification will refuse ' +
          'the whole manifest — the action then is to re-upload that version\'s artifact, or ship ' +
          'a new artifact for that platform.',
      );
    }
    for (const k of merged.keptLiveNewer) {
      console.log(
        `⚠ ${k.platform}: live manifest already advertises ${k.live}, NEWER than this round's ` +
          `${k.built} — keeping the live entry (ruling ①: higher version wins). If that surprises ` +
          `you, establish which round is actually the latest before deploying anything.`,
      );
    }
    for (const s of merged.superseded) {
      if (s.from !== s.to) console.log(`· ${s.platform}: ${s.from} (live) superseded by ${s.to} (this round)`);
    }
  }
  if (failed) {
    console.error('\n✗ 清单未生成 — refuse to merge when live entries cannot be asked / cannot be read (an absent platform would be silently dropped, the exact shape ruling ① exists to end).');
    process.exit(1);
  }
}

// Store-only: the artifact rows must be the live rows, every key, every field.
if (STORE_ONLY) {
  const liveRows = storeOnlyLive?.platforms ?? {};
  const keys = new Set([...Object.keys(liveRows), ...Object.keys(platforms)]);
  for (const key of keys) {
    if (JSON.stringify(platforms[key]) !== JSON.stringify(liveRows[key])) {
      fail(
        `--store-only: platforms.${key} is not the live row (live ${liveRows[key]?.version ?? '<missing>'}, ` +
          `would publish ${platforms[key]?.version ?? '<missing>'}) — this mode must never change an artifact row`,
      );
    }
  }
  if (failed) {
    console.error('\n✗ 清单未生成 — store-only would have changed an artifact row.');
    process.exit(1);
  }
  ok(`store-only: ${keys.size} artifact rows carried forward unchanged from the live manifest`);
}

// ── 🔴 Gate ③: is every URL one an OUTSIDE user can actually fetch ─────────
//
// Card PUB-1 (owner, 2026-08-15). Gate ② asks 「这些字节真的在那个地址上吗」 and
// answers it honestly — **from this machine**. That is the loophole: the build
// machine sits on the office LAN, so a download-centre URL verifies perfectly
// here and is a dead link for every user who is not on that subnet.
// A gate that can only pass is not a gate; this one asks the question gate ②
// structurally cannot.
//
// 🔴 It runs on the MERGED map, not on this round's artifacts — that is the
// whole point. This round's URLs are composed by this script and are public by
// construction; the ones that can be stale are the entries ruling ① RETAINED
// from the live manifest, which are copied verbatim, url included. A
// single-platform round is exactly when that bites, and it would bite quietly.
//
// ── the --ios seed, applied on top of whatever the merge carried ────────────
if (IOS_STORE_URL !== null && IOS_VERSION === null && !storePlatforms.ios) {
  fail('--ios-store-url given, but there is no ios entry to attach it to — pass --ios <version> too');
}
if (IOS_VERSION !== null) {
  if (!/^\d+\.\d+\.\d+$/.test(IOS_VERSION)) {
    fail(`--ios ${IOS_VERSION} is not x.y.z`);
  } else if (IOS_STORE_URL !== null && !/^https:\/\//.test(IOS_STORE_URL)) {
    // Stricter than the wire validators (they take http too): an artifact URL
    // over http is saved by its sha256; a store PAGE has no hash to save it,
    // so the generator refuses to mint one without TLS.
    fail(`--ios-store-url must be https:// (got: ${IOS_STORE_URL})`);
  } else {
    const carried = storePlatforms.ios;
    if (carried && compareVersions(carried.version, IOS_VERSION) > 0) {
      console.log(
        `⚠ store_platforms.ios: the live manifest already advertises ${carried.version}, NEWER than ` +
          `--ios ${IOS_VERSION} — keeping the live entry (ruling ①: higher version wins).`,
      );
    } else {
      storePlatforms.ios = {
        version: IOS_VERSION,
        notes_url: updateNotesUrl(DOWNLOAD_BASE, IOS_VERSION),
        // A link minted earlier survives a version advance: the TestFlight
        // invite is per-app, not per-version.
        store_url: IOS_STORE_URL ?? carried?.store_url ?? null,
      };
      ok(`store_platforms.ios → ${IOS_VERSION}${IOS_STORE_URL ? ` (store page: ${IOS_STORE_URL})` : ''}`);
    }
  }
} else if (IOS_STORE_URL !== null && storePlatforms.ios) {
  // Minting the link later, without advancing the version, is a legal round.
  storePlatforms.ios = { ...storePlatforms.ios, store_url: IOS_STORE_URL };
  ok(`store_platforms.ios: store page → ${IOS_STORE_URL} (version stays ${storePlatforms.ios.version})`);
}
if (STORE_ONLY && !failed) {
  const before = storeOnlyLive?.store_platforms ?? {};
  const moved = Object.keys({ ...before, ...storePlatforms }).filter(
    (k) => JSON.stringify(before[k]) !== JSON.stringify(storePlatforms[k]),
  );
  if (moved.length === 0) {
    fail('--store-only: the store block comes out identical to the live one — nothing to publish');
  }
  for (const k of moved) {
    console.log(`· store-only: store_platforms.${k}  ${before[k]?.version ?? '<none>'} → ${storePlatforms[k]?.version ?? '<none>'}`);
  }
}
if (failed) {
  console.error('\n✗ 清单未生成 — the store_platforms lines above would announce something a phone cannot back.');
  process.exit(1);
}

// It runs BEFORE gate ② deliberately: no reason to stream 220 MB through sha256
// to prove that a URL nobody outside can open does contain the right bytes.
// ⚠️ store_platforms is deliberately NOT fed through gate ③/②: its store_url
// points at Apple's infrastructure (never under DOWNLOAD_BASE), and there are
// no bytes of ours at the far end to verify — the news is the payload.
{
  const offenders = nonPublicUpdateUrls(platforms, DOWNLOAD_BASE);
  if (offenders.length > 0) {
    console.log('\n── public reachability (gate ③, card PUB-1) ──');
    for (const o of offenders) {
      fail(
        `${o.platform} ${o.filename}: ${o.field} points at ${o.url}, which is not under ${DOWNLOAD_BASE} — ` +
          `that is an address only this network can open, so every user off it gets 「更新功能什么都不做」. ` +
          `This entry was retained from the live manifest (ruling ①), so the action is to publish that ` +
          `platform's ${o.platform === 'android' ? 'APK' : 'artifact'} to the public release for its version ` +
          `(node scripts/publish-github-release.mjs --repo=flowmicapp/flowmic), or to ship a new artifact for ` +
          `that platform this round so this script composes the URL itself.`,
      );
    }
    console.error('\n✗ 清单未生成 — a manifest that is half public and half LAN-only is worse than one platform less: it looks complete.');
    process.exit(1);
  }
  ok(`public reachability: every url/notes_url sits under ${DOWNLOAD_BASE} (gate ③)`);
}

// ── 🔴 Gate ②: are these bytes actually on the site (card UP-10) ───────────
//
// Gate ① asks "what is this file in ./publish". It answers honestly, and it
// **is not the question the manifest has to answer** — what the manifest hands
// the client is a **URL**, not a local path.
// "We have it locally" and "the site has it" are two different facts, and until
// now **no step asked the latter**.
//
// So here every already-composed URL is actually fetched: follow through to the
// final 200 (`/dl/`-shaped URLs 302, so redirects are followed explicitly),
// stream the returned bytes through sha256 and count them; both must match the
// local copy word for word. ⚠️ Deliberately not HEAD, and not "fetch then throw
// the body away": the manifest does not claim "something is there", it claims
// "**that file is there, and the hash is this**", and a stale leftover from the
// previous round still 200s, still has this name, and is simply the wrong copy.
//
// 🔴 Four verdicts, three actions, and "could not ask" must never be said as
// "there is none" — the same contract as the UP-9 gate. Full reasoning
// (including why this escape hatch exists and the UP-9 one does not) is in the
// header of the imported module.
if (SKIP_REMOTE_VERIFY) {
  for (const line of remoteVerifySkipBanner()) console.log(line);
} else {
  console.log('\n── remote verify: does the published URL actually serve these bytes (card UP-10) ──');
  const outcome = await gateRemoteArtifacts({ platforms, fail, ok });
  if (outcome.refused > 0) {
    console.error(
      `\n✗ 清单未生成 — ${outcome.checked} artifacts, ${outcome.refused} of them do not match at their published URL.`,
    );
    console.error('  Each line above is 「这份清单会把客户端指向一个取不到、或者取回来不是它的文件」。');
    console.error('  「先产物后清单」 is now delivered by this step, not by someone remembering.');
    process.exit(1);
  }
  ok(`remote verify passed: ${outcome.checked} artifacts match byte-for-byte at their published URL`);
}

const manifest = {
  manifest_version: 1,
  generated_at: new Date().toISOString(),
  platforms,
  // Only when non-empty: an absent key and an empty block mean the same thing
  // to every client, and absence keeps pre-iOS manifests byte-identical.
  ...(Object.keys(storePlatforms).length > 0 ? { store_platforms: storePlatforms } : {}),
};

// Gate ④: would the relay serve this list? One row it refuses makes it answer 503
// to every app for the whole list, so the relay's own check runs here, on the
// exact text that is written below. See update-manifest-relay-check.mjs.
const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
{
  let verdict;
  try {
    verdict = await relayVerdict(manifestText);
  } catch (err) {
    verdict = { ok: false, reason: `the check could not run: ${String(err?.message ?? err).slice(0, 300)}` };
  }
  if (!verdict.ok) {
    fail(`the relay would refuse this list (${verdict.reason}), and every app would get a 503 instead of it`);
    console.error('\n✗ 清单未生成 — fix the row named above; nothing was written.');
    process.exit(1);
  }
  ok('the relay accepts this list (gate ④, its own check)');
}

if (CHECK_ONLY) {
  console.log('\n' + JSON.stringify(manifest, null, 2));
  ok('--check: manifest is generable, not written');
  process.exit(0);
}

// Store-only never required ./publish to exist; a normal run already refused without it.
if (STORE_ONLY) mkdirSync(OUT, { recursive: true });
writeFileSync(MANIFEST, manifestText);
ok(`update-manifest.json → ${MANIFEST}`);

// Say which platform is missing, rather than quietly shipping half a set.
// One 「APK 忘了重出」 would hand every phone a manifest with no android entry,
// and what they see is "check failed" —
// nobody would think to look at this step as the cause.
for (const expected of ['windows-x64', 'android']) {
  if (!platforms[expected]) {
    console.log(`· the manifest has no ${expected} — this round's ./publish has no artifact for it (if that was not intended, rebuild the artifact and re-run)`);
  }
}

console.log(`
next steps (this script only produces a file, it does not publish — the same split as publish.mjs RV-73):
  · put it where the relay can read it (live = /etc/flowmic-app/updates.json,
    same place as the existing /etc/flowmic-app/env); on the relay, FLOWMIC_UPDATE_MANIFEST_PATH points at it;
  · 🔴 order: **upload the artifacts to the download center first, then update the manifest**. The other way around
    hands every client that checks for updates during the gap a URL that points at a file that does not exist.`);
