// Shared Windows preflight, node.exe pin gate (GATE 0c), content markers,
// and portable bundle tree assembly for scripts/publish.mjs and
// scripts/windows-stage.mjs.
//
// Extracted VERBATIM (comments and reasoning included) from scripts/publish.mjs
// following the same precedent as publish-apk-gates.mjs, publish-notice-gate.mjs,
// and publish-portable-archive.mjs: one source of truth called by both the
// full publisher on Windows and the Windows-box staging script, never two
// copies that can drift apart.

import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { refuseDirectRun } from './module-entrypoint-guard.mjs';
import { BUNDLED_NODE, hostPlatformKey } from './vendor/bundled-node.mjs';
import { stage as stageFile } from './publish-apk-gates.mjs';
import { stagePortableSherpaAddon } from './publish-portable-archive.mjs';
import { portableReadmeText } from './publish-portable-readme.mjs';

refuseDirectRun(import.meta.url, 'node scripts/publish.mjs (or node scripts/windows-stage.mjs)');

const mb = (p) => (statSync(p).size / 1024 / 1024).toFixed(1);

/** Versioned MSIs currently sitting in bundle/msi. */
export function listVersionedMsis(bundleDir, version) {
  return existsSync(bundleDir) ? readdirSync(bundleDir).filter((f) => f.endsWith('.msi') && f.includes(version)) : [];
}

/**
 * Verify that the Windows build inputs exist, staged node.exe matches the
 * pinned runtime (GATE 0c), and the exe / sidecar carry current content markers.
 *
 * Extracted VERBATIM from scripts/publish.mjs's Windows branch.
 */
export function verifyWindowsBuildInputs({ root, desktopDir, tauriDir, releaseDir, fail, ok }) {
  const ROOT = root;
  const DESKTOP = desktopDir;
  const TAURI = tauriDir;
  const RELEASE = releaseDir;
  let localFailed = false;
  const reportFail = (m) => { localFailed = true; fail(m); };

  // ── preflight: refuse to publish a stale or incomplete build ────────────────
  const exePath = join(RELEASE, 'flowmic-desktop.exe');
  const serverJs = join(TAURI, 'resources', 'server.js');
  const serverPkg = join(TAURI, 'resources', 'package.json');
  const stagedNode = join(TAURI, 'resources', 'node.exe');
  if (!existsSync(exePath)) reportFail(`no ${exePath} — run \`pnpm --filter @flowmic/desktop tauri:build\` first`);
  if (!existsSync(serverJs)) reportFail(`no ${serverJs} — run \`pnpm --filter @flowmic/desktop build:sidecar\` first`);
  if (!existsSync(serverPkg)) reportFail(`no ${serverPkg} ({"type":"module"}) — run \`pnpm --filter @flowmic/desktop build:sidecar\` first`);
  if (!existsSync(stagedNode)) reportFail(`no ${stagedNode} — run \`pnpm --filter @flowmic/desktop build:sidecar\` first`);
  const noticeSrc = join(ROOT, 'NOTICE');
  if (!existsSync(noticeSrc)) reportFail(`no ${noticeSrc} — run \`node scripts/generate-notice.mjs\` first (Gate 0b above should have already caught this)`);
  if (localFailed) return { ok: false };

  // ── GATE 0c: staged node.exe IS the pinned runtime (card IT-27) ────────────
  //
  // apps/desktop/scripts/verify-bundle.mjs already enforces this at BUILD time
  // (`pnpm --filter @flowmic/desktop tauri:build`): it reads scripts/vendor/
  // bundled-node.mjs (the SSOT declaring version + byte count + sha256 for the
  // Node runtime this platform ships) and hashes the staged binary against it —
  // not `existsSync`, because a truncated or wrong-architecture file "exists"
  // just as confidently as a correct one, and not version-only, because a
  // differently-built copy answers `-v` identically (appending one byte to the
  // staged binary leaves `node -v` saying the same thing; only the hash moves).
  //
  // That build-time gate only runs on whatever machine ran tauri:build. This
  // repo already has two developer machines whose staged node.exe disagree
  // (v22.22.3 / 86,969,160 B here vs v24.15.0 / 91,694,408 B there — see
  // docs/archive/strategy/2026-08-05-local-crosscheck-of-remote-window.md §4), and
  // nothing stopped a ./publish run from staging a node.exe that build gate
  // never re-examined — a leftover from an older checkout, a half-finished
  // re-stage, anything that leaves the right FILENAME in place with the wrong
  // BYTES. Re-verified here for the same reason the frontend/server.js content
  // markers just below are re-verified here: "a publish step that trusts an
  // earlier step is how a stale binary reaches the owner" (the 2026-07-26
  // incident this whole preflight section exists to end).
  //
  // Deliberately reads the SAME declaration verify-bundle.mjs reads (imported
  // above), rather than re-deriving what the pin "should" be — one answer to
  // "what Node do we ship", asked twice, not two answers that could drift
  // apart. Not a subprocess call to verify-bundle.mjs: that script also asserts
  // dist/NOTICE and the exe/sidecar content markers, which are their own
  // build-time concerns with their own preconditions (a staged dist/NOTICE
  // this script never requires) — invoking it wholesale here would make
  // publish depend on state this card was never asked to gate. The runtime's
  // version-usability floor (node:sqlite needs ≥ 22.13) is likewise a build-
  // time question, already enforced there; what belongs at the publish
  // boundary is the same question every other Gate 0 check asks: is what is
  // ABOUT TO SHIP actually the thing the repo declares it to be.
  {
  const platformKey = hostPlatformKey();
  const pin = BUNDLED_NODE[platformKey];
    if (!pin) {
      reportFail(`no pinned Node runtime declared for ${platformKey} in scripts/vendor/bundled-node.mjs — cannot verify what is about to be published`);
    } else {
      const stagedBytes = readFileSync(stagedNode);
      const actualBytes = statSync(stagedNode).size;
      const actualSha256 = createHash('sha256').update(stagedBytes).digest('hex');
      const problems = [];
      if (actualBytes !== pin.bytes) problems.push(`bytes: staged=${actualBytes} declared=${pin.bytes}`);
      if (actualSha256 !== pin.sha256) problems.push(`sha256: staged=${actualSha256} declared=${pin.sha256}`);
      if (problems.length > 0) {
        reportFail(
          `${stagedNode} is NOT the runtime scripts/vendor/bundled-node.mjs declares for ${platformKey} (${pin.version}) — ${problems.join('; ')}.\n` +
            `    ./NOTICE tells users we ship ${pin.version}; publishing a different binary makes that a false statement.\n` +
            `    Re-run \`pnpm --filter @flowmic/desktop tauri:build\` (its verify-bundle.mjs gate exists to catch exactly this)\n` +
            `    before publishing again. If the pin is meant to move, update scripts/vendor/bundled-node.mjs and re-run\n` +
            `    \`node scripts/generate-notice.mjs\` first.`,
        );
      } else {
        ok(`staged node.exe IS the pinned ${platformKey} runtime (${pin.version}, sha256 ${actualSha256.slice(0, 8)}…)`);
      }
    }
  }
  if (localFailed) return { ok: false };

  // The same content markers verify-bundle.mjs asserts, re-checked on the artifact
  // actually being published — a publish step that trusts an earlier step is how a
  // stale binary reaches the owner (the 2026-07-26 incident).
  const exeBuf = readFileSync(exePath);
  const assetDir = join(DESKTOP, 'dist', 'assets');
  const mainAsset = existsSync(assetDir) ? readdirSync(assetDir).find((f) => f.startsWith('main-') && f.endsWith('.js')) : null;
  if (!mainAsset) reportFail('no dist/assets/main-*.js — frontend not built');
  else if (!exeBuf.includes(Buffer.from(mainAsset))) reportFail(`exe does not embed the current frontend (${mainAsset}) — stale binary`);
  else ok(`exe embeds the current frontend (${mainAsset})`);
  for (const marker of ['stt:refined', 'PC_BUSY']) {
    if (readFileSync(serverJs).includes(Buffer.from(marker))) ok(`sidecar carries ${marker}`);
    else reportFail(`sidecar LACKS ${marker} — stale server.js`);
  }
  if (localFailed) return { ok: false };

  return { ok: true, exePath, exeBuf, serverJs, serverPkg, stagedNode, noticeSrc, mainAsset };
}

/** Verify shipped README text mentions the round version and no stale literals. */
export function verifyShippedReadmeVersion({ label, file, version, nodeVersion, fail }) {
  const text = readFileSync(file, 'utf8');
  let valid = true;
  if (!text.includes(version)) {
    fail(`${label} does not mention ${version} — a shipped file that lies about its own version`);
    valid = false;
  }
  const stale = [...text.matchAll(/\b\d+\.\d+\.\d+\b/g)].map((m) => m[0]).filter((v) => v !== version && v !== nodeVersion.replace(/^v/, ''));
  if (stale.length > 0) {
    fail(`${label} still carries stale version literal(s): ${[...new Set(stale)].join(', ')}`);
    valid = false;
  }
  return valid;
}

/**
 * Assemble the FlowMic-portable/ bundle directory (NOTICE, FlowMic.exe,
 * server.js, package.json, node.exe, sherpa-onnx addon, README.txt).
 *
 * Extracted VERBATIM from scripts/publish.mjs's Windows branch.
 */
export function assembleWindowsPortableTree({
  desktopDir,
  tauriDir,
  portableDir,
  noticeSrc,
  exePath,
  serverJs,
  serverPkg,
  stagedNode,
  version,
  fail,
  ok,
  stageNotice = true,
  probeNodeVersion = (nodePath) => execFileSync(nodePath, ['-v'], { encoding: 'utf8' }).trim(),
}) {
  const DESKTOP = desktopDir;
  const TAURI = tauriDir;
  const PORTABLE = portableDir;
  const VERSION = version;
  const stage = (src, destDir, destName = null) => stageFile(src, destDir, destName, ok);

  // ── the one-click portable bundle ───────────────────────────────────────────
  console.log('\n── portable (one-click, server bound in) ──');
  if (!existsSync(join(PORTABLE, 'resources'))) {
    mkdirSync(join(PORTABLE, 'resources'), { recursive: true });
  }
  if (stageNotice) stage(noticeSrc, PORTABLE);
  stage(exePath, PORTABLE, 'FlowMic.exe');
  copyFileSync(serverJs, join(PORTABLE, 'resources', 'server.js'));
  ok(`resources/server.js  (${mb(join(PORTABLE, 'resources', 'server.js'))} MB)`);
  // `{"type":"module"}` — the bundle is ESM in a `.js`, so without this beside it
  // Node falls back to guessing module syntax, which only happens by default from
  // 22.7. The portable bundle carries its own node.exe and would survive either
  // way; it is copied anyway so the two shapes stay byte-comparable and nobody
  // later concludes the file is MSI-only trivia.
  copyFileSync(serverPkg, join(PORTABLE, 'resources', 'package.json'));
  ok('resources/package.json  ({"type":"module"})');

  // The private Node runtime. resolve_node_exe() (sidecar/node_runtime.rs) checks
  // for an exe-sibling node.exe FIRST, so this copy is what the bundle runs against
  // — never whatever Node the host may or may not have. Without it the bundle would
  // only "work" on machines that already have Node, which is not portable at all.
  //
  // Copied from the STAGED runtime rather than from `process.execPath`, even though
  // build-sidecar.mjs stages it out of process.execPath in the first place: since
  // owner's 2026-08-03 ruling the MSI carries this runtime too, and the two
  // artifacts have to be able to answer "which Node" with one answer. Reading the
  // same file both installers were built from is that one answer; reading
  // process.execPath again would be a second source that merely happens to agree
  // today.
  copyFileSync(stagedNode, join(PORTABLE, 'node.exe'));
  ok(`node.exe  (${mb(join(PORTABLE, 'node.exe'))} MB)  from ${stagedNode}`);
  let nodeVersion = 'unknown';
  try {
    nodeVersion = probeNodeVersion(join(PORTABLE, 'node.exe'));
    ok(`bundled runtime answers: node ${nodeVersion}`);
  } catch (e) {
    fail(`bundled node.exe did not run: ${e.message}`);
  }

  // The sherpa addon — the half of fix-028 the distribution side never got
  // (card ENG-1b; the why/shape live on the function itself). Then the SAME gate
  // tauri:build ends with, aimed at THIS tree and running THIS bundle's node.exe
  // — a green gate on the staging dir was exactly how 0.2.62 shipped a portable
  // zip whose first utterance could not open the stock engine.
  if (stagePortableSherpaAddon({ tauriResources: join(TAURI, 'resources'), portableDir: PORTABLE, fail, ok })) {
    const sherpaGate = spawnSync(process.execPath, [
      join(DESKTOP, 'scripts', 'verify-sherpa-sidecar-addon.mjs'),
      '--resources', join(PORTABLE, 'resources'),
      '--node', join(PORTABLE, 'node.exe'),
    ], { stdio: 'inherit' });
    if (sherpaGate.status !== 0) fail('the portable tree cannot load the sherpa addon (gate output above)');
    else ok('portable tree loads sherpa with its own runtime');
  }

  writeFileSync(join(PORTABLE, 'README.txt'), portableReadmeText(VERSION));
  ok('README.txt (portable)');
  verifyShippedReadmeVersion({ label: 'README.txt (portable)', file: join(PORTABLE, 'README.txt'), version: VERSION, nodeVersion, fail });

  return { nodeVersion };
}
