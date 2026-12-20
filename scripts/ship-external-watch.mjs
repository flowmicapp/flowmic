// scripts/ship-external-watch.mjs — hands the four outside queues to the detached watcher.
//
// Split out of scripts/ship.mjs on 2026-12-16 VERBATIM (body and comments
// unchanged) because that file reached 801 lines against its 800-line cap. This
// family comes out whole: it is the one function in ship.mjs that starts a
// detached child, and its only caller is the end of main(). ship.mjs imports it
// by the same name, so the split is a fact about where the lines live.

import { spawn } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { join } from 'node:path';

// ── handing the four outside queues to somebody who can wait (SC-9) ──────────
//
// §3.2: Apple's notary service, TestFlight processing, the public repo's CI and
// the download centre's rotation all finish on somebody else's clock, and none of
// them is allowed to hold the eight-minute line. So the last thing this file does
// is start `scripts/ship-watch.mjs` DETACHED and stop caring about it.
//
// 🔴 It is started, not awaited, and its first pass is not run here. A `--once`
// pass costs two ssh round trips to the Mac plus a GitHub call — small, but it is
// time spent inside the very window this whole design exists to shrink, buying an
// answer that is guaranteed to be PENDING (nothing external can have finished in
// the seconds since PUBLISH). The watcher writes its four PENDING rows the moment
// it starts, so the file exists immediately either way.
//
// 🔴 --adopt is NOT passed. Adoption uploads bytes to the download centre; it is
// an action, and actions belong to a person who typed them. A watcher left
// running by an orchestrator must be safe to forget about.
export function startExternalWatch({ root, sha, version, logDir }) {
  const watcher = join(root, 'scripts', 'ship-watch.mjs');
  if (!existsSync(watcher)) {
    // The IT-33 treatment: "this capability was never shipped to you" and "this
    // step failed" are different sentences, and only one of them needs acting on.
    console.log('EXTERNAL not watched — scripts/ship-watch.mjs is not in this tree (the export omits the internal watcher).');
    return null;
  }
  try {
    const out = openSync(join(logDir, 'ship-watch.log'), 'a');
    const child = spawn(process.execPath, [watcher, sha, '--version', version], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', out, out],
    });
    child.unref();
    console.log(`EXTERNAL watching MAC, TESTFLIGHT, PUBLIC_CI, DC_ROTATION (pid ${child.pid}) -> ${join(root, '.local', 'ship', sha, 'external.status')}`);
    console.log('         read it any time with: node scripts/release-status.mjs');
    return child;
  } catch (err) {
    // Failing to start the watcher must not fail a release that actually shipped
    // — but it must not go quiet either, because the four queues are then nobody's.
    console.log(`EXTERNAL not watched — could not start ship-watch.mjs: ${err?.message ?? err}. Start it by hand: node scripts/ship-watch.mjs ${sha} --version ${version}`);
    return null;
  }
}
