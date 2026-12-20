#!/usr/bin/env node
// Drill for verify/fullgate-lock.mjs: the fast and release gates re-run
// themselves under `shared-ctl lock --timeout 3000 solo-r2-fullgate --` once,
// never twice, and never where shared-ctl does not exist. A fake shared-ctl
// (a node script) records its argv and runs the command after `--`; the real
// /shared/locks is never touched.
//
// REVERSE CONTROLS (each made red alone, then restored):
//   - insideLock: drop the LOCK_ENV check -> "a gate already inside the lock
//     does not lock again" goes red.
//   - relockUnderSharedCtl: drop `[LOCK_ENV]: '1'` from the child env -> "the
//     locked child is told it holds the lock" goes red.
//   - wiring: delete the relock call in run-delivery-release.mjs main() -> the
//     static "both gates call it" check goes red.
//   - relockUnderSharedCtl: drop the holderState checks -> "a lock whose
//     holder is gone on this host is refused at once" and "a holder killed
//     while we wait ends the wait" go red (TL-2 item 4; before, the gate
//     queued silently behind a dead holder for LOCK_TIMEOUT_S).
//   - lockArgs: put --timeout after the lock name (the original order) -> the
//     argv pin goes red, and so does the REAL-TOOL case: shared-ctl waits its
//     default 60 s on a held throwaway lock instead of the 2 s asked for.
//
// Exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FULLGATE_LOCK,
  LOCK_ENV,
  describeHolder,
  findSharedCtl,
  holderState,
  insideLock,
  lockArgs,
  lockDirOf,
  readHolder,
  relockUnderSharedCtl,
} from '../verify/fullgate-lock.mjs';
import { listProcesses } from '../verify/process-table.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const skipPosixSharedCtl = process.platform === 'win32';
let failures = 0;
let checks = 0;
const skippedCases = [];
function check(ok, what) {
  checks += 1;
  if (ok) console.log(`  PASS ${what}`);
  else { failures += 1; console.log(`  FAIL ${what}`); }
}
function skipCase(what, reason) {
  skippedCases.push(what);
  console.log(`  SKIP ${what} — ${reason}`);
}

const tmp = mkdtempSync(path.join(tmpdir(), 'fullgate-lock-'));
try {
  const record = path.join(tmp, 'argv.json');
  const fake = path.join(tmp, 'shared-ctl');
  if (!skipPosixSharedCtl) {
    writeFileSync(fake, [
      `#!${process.execPath}`,
      "const { spawnSync } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      'const argv = process.argv.slice(2);',
      `writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, held: process.env.${LOCK_ENV} ?? null }));`,
      "const cmd = argv.slice(argv.indexOf('--') + 1);",
      "const r = spawnSync(cmd[0], cmd.slice(1), { stdio: 'inherit' });",
      'process.exit(r.status ?? 1);',
      '',
    ].join('\n'));
    chmodSync(fake, 0o755);
  }
  const child = path.join(tmp, 'gate.mjs');
  writeFileSync(child, 'process.exit(Number(process.argv[2] ?? 0));\n');
  const lockDir = path.join(tmp, 'locks', `${FULLGATE_LOCK}.lock`);

  console.log('\nwhen to lock:');
  check(await relockUnderSharedCtl({ script: child, sharedCtl: null, lockDir, write: () => {} }) === null,
    'no shared-ctl (off the cluster): no lock, the gate runs as before');
  check(insideLock({ env: { [LOCK_ENV]: '1' } }) === true, 'a gate already inside the lock does not lock again');
  check(insideLock({ env: {}, holder: { host: hostname(), pid: 4242 }, ancestry: new Set([1, 4242, 99]) }) === true,
    'a holder that is one of our ancestors (locked by hand) counts as inside');
  check(insideLock({ env: {}, holder: { host: hostname(), pid: 4242 }, ancestry: new Set([1, 99]) }) === false,
    'a holder that is someone else is waited for');
  check(insideLock({ env: {}, holder: { host: 'another-vm', pid: 99 }, ancestry: new Set([1, 99]) }) === false,
    'the same pid on another host is not us');
  if (skipPosixSharedCtl) {
    skipCase('lockDirOf default /shared/locks POSIX path', 'shared-ctl /shared/locks is Linux cluster-only (win32 uses backslash separators)');
  } else {
    check(lockDirOf(FULLGATE_LOCK, {}) === '/shared/locks/solo-r2-fullgate.lock', 'the real lock is the one the sessions on this VM agreed on');
  }

  console.log('\nthe locked run:');
  let out = '';
  if (skipPosixSharedCtl) {
    skipCase('the locked run (fake shared-ctl spawn, exit code, argv, LOCK_ENV)', 'shared-ctl is a Linux cluster tool; win32 cannot execute POSIX shebang scripts');
  } else {
    const code = await relockUnderSharedCtl({
      script: child, argv: ['7'], sharedCtl: fake, lockDir, env: {}, ancestry: null, write: (s) => { out += s; },
    });
    const seen = JSON.parse(readFileSync(record, 'utf8'));
    check(code === 7, `the locked run's exit code is the gate's (got ${code})`);
    check(JSON.stringify(seen.argv) === JSON.stringify(['lock', '--timeout', '3000', FULLGATE_LOCK, '--', process.execPath, child, '7']),
      `shared-ctl gets: lock --timeout 3000 ${FULLGATE_LOCK} -- node <script> <args>, options before the name (got ${JSON.stringify(seen.argv)})`);
    check(seen.held === '1', 'the locked child is told it holds the lock, so it does not lock again');
  }

  console.log('\nwhile waiting:');
  mkdirSync(lockDir, { recursive: true });
  if (skipPosixSharedCtl) {
    skipCase('while waiting (held lock banner via fake shared-ctl)', 'shared-ctl is a Linux cluster tool; win32 cannot execute POSIX shebang scripts');
  } else {
    const holder = { host: 'another-vm', pid: 31337, acquired_at_utc: '2026-12-16T11:00:00Z', acquired_at_epoch: Math.floor(Date.now() / 1000) - 600, cmd: 'pnpm verify:delivery:release' };
    writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(holder));
    out = '';
    await relockUnderSharedCtl({ script: child, sharedCtl: fake, lockDir, env: {}, ancestry: new Set([1]), write: (s) => { out += s; } });
    check(out.includes(`waiting: held by ${describeHolder(holder)}`), 'a held lock names its holder before waiting (host, pid, since, command)');
    check(/for 10 min/.test(out) && out.includes('another-vm'), `...how long it has held it, and that it is on another VM (got ${JSON.stringify(out)})`);
    check(/every VM/.test(out) && !/on this machine/.test(out), 'the lock is described as covering every VM, not this machine');
  }

  // TL-2 item 4: a holder killed on THIS host leaves the lock dir behind and
  // shared-ctl would wait the full 3000 s for it. Say whose it is, how old,
  // and the command that removes it, at once, without queueing.
  console.log('\na holder that is gone:');
  const sleeper = path.join(tmp, 'shared-ctl-sleeps');
  const started = path.join(tmp, 'sleeper-started');
  if (!skipPosixSharedCtl) {
    writeFileSync(sleeper, [`#!${process.execPath}`, `require('node:fs').writeFileSync(${JSON.stringify(started)}, String(process.pid));`, 'setTimeout(() => process.exit(0), 30000);', ''].join('\n'));
    chmodSync(sleeper, 0o755);
  }
  const shellTable = (extra = []) => ({ ok: true, procs: [{ pid: 1, ppid: 0, cmd: '/sbin/init' }, ...extra] });
  const dead = { host: hostname(), pid: 4242, acquired_at_utc: '2026-12-16T09:00:00Z', acquired_at_epoch: Math.floor(Date.now() / 1000) - 7200, cmd: 'node verify/run-delivery-fast.mjs' };
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(dead));
  out = '';
  const within = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res('still waiting'), ms))]);
  const goneCode = await within(relockUnderSharedCtl({
    script: child, sharedCtl: sleeper, lockDir, env: {}, ancestry: new Set([1]), write: (s) => { out += s; }, readProcs: () => shellTable(),
  }), 5000);
  check(goneCode === 1, `a lock whose holder is gone on this host is refused at once, exit 1 (got ${goneCode})`);
  check(!existsSync(started), '...without queueing behind it in shared-ctl');
  check(out.includes(`pid ${dead.pid}`) && /2 h 0 min/.test(out) && out.includes(`rm -rf ${lockDir}`),
    `...naming whose it is, how old, and the command that removes it (got ${JSON.stringify(out)})`);
  out = '';
  const recycled = await within(relockUnderSharedCtl({
    script: child, sharedCtl: sleeper, lockDir, env: {}, ancestry: new Set([1]), write: (s) => { out += s; },
    readProcs: () => shellTable([{ pid: 4242, ppid: 1, cmd: 'bash' }]),
  }), 5000);
  check(recycled === 1 && !existsSync(started), 'a pid now running something other than shared-ctl is a recycled number: still gone');

  // Killed while we wait: the next check notices, stops our own shared-ctl child.
  if (skipPosixSharedCtl) {
    skipCase('a holder killed while we wait (queued shared-ctl SIGTERM stop)', 'shared-ctl is a Linux cluster tool; win32 cannot execute POSIX shebang scripts');
  } else {
    const liveHolder = [{ pid: 4242, ppid: 1, cmd: '/usr/bin/python3 /usr/local/bin/shared-ctl lock --timeout 3000 solo-r2-fullgate -- node x' }];
    let calls = 0;
    out = '';
    const t0 = Date.now();
    const midway = await within(relockUnderSharedCtl({
      script: child, sharedCtl: sleeper, lockDir, env: {}, ancestry: new Set([1]), write: (s) => { out += s; }, pollMs: 200,
      readProcs: () => { calls += 1; return shellTable(calls <= 2 ? liveHolder : []); },
    }), 8000);
    check(midway === 1 && Date.now() - t0 < 8000, `a holder killed while we wait ends the wait at the next check (exit ${midway}, ${Date.now() - t0} ms)`);
    const sleeperPid = existsSync(started) ? Number(readFileSync(started, 'utf8')) : null;
    let sleeperAlive = false;
    if (sleeperPid) { try { process.kill(sleeperPid, 0); sleeperAlive = true; } catch { /* gone */ } }
    check(sleeperPid != null && !sleeperAlive, '...and our queued shared-ctl is stopped, not left waiting');
  }
  rmSync(path.join(lockDir, 'owner.json'));

  // THE REAL TOOL, when this machine has it. The argv above is only right if
  // shared-ctl reads it the way we think: hold a throwaway lock under a private
  // SHARED_ROOT (never /shared/locks) and ask for a 2 s timeout with the argv
  // lockArgs builds. Honoured => refused within seconds; ignored => the
  // default 60 s.
  console.log('\nthe real shared-ctl:');
  const real = findSharedCtl(process.env);
  if (!real) {
    console.log('  (no shared-ctl on this machine: real-tool case not run)');
  } else {
    const root = path.join(tmp, 'shared-root');
    const name = `tl1-drill-${process.pid}`;
    mkdirSync(path.join(root, 'locks', `${name}.lock`), { recursive: true });
    writeFileSync(path.join(root, 'locks', `${name}.lock`, 'owner.json'), JSON.stringify({
      lock: name, host: hostname(), pid: 1, acquired_at_epoch: Math.floor(Date.now() / 1000), cmd: 'drill holder',
    }));
    const t0 = Date.now();
    const r = spawnSync(real, lockArgs(name, 2, [process.execPath, '-e', 'process.exit(0)']), {
      env: { ...process.env, SHARED_ROOT: root }, encoding: 'utf8', timeout: 90_000,
    });
    const s = (Date.now() - t0) / 1000;
    check(r.status !== 0, `a held lock refuses the run (exit ${r.status})`);
    check(s < 15, `the 2 s timeout is honoured: refused after ${s.toFixed(1)} s (the default is 60 s)`);

    // The holder check against the owner.json the real tool writes: live while
    // it runs, gone once it is SIGKILLed (no cleanup, the lock dir stays).
    const killName = `tl2-drill-${process.pid}`;
    const killDir = path.join(root, 'locks', `${killName}.lock`);
    const holderProc = spawn(real, lockArgs(killName, 5, [process.execPath, '-e', 'setTimeout(() => {}, 8000)']), {
      env: { ...process.env, SHARED_ROOT: root }, stdio: 'ignore',
    });
    let owner = null;
    for (let i = 0; i < 50 && !owner; i += 1) {
      await new Promise((res) => setTimeout(res, 100));
      owner = readHolder(killDir);
    }
    check(owner?.pid === holderProc.pid && holderState(owner) === 'live', `the real tool's live holder reads as live (pid ${owner?.pid})`);
    const kids = listProcesses().procs.filter((p) => p.ppid === holderProc.pid).map((p) => p.pid);
    holderProc.kill('SIGKILL');
    for (const k of kids) { try { process.kill(k, 'SIGKILL'); } catch { /* already gone */ } }
    await new Promise((res) => holderProc.on('close', res));
    check(existsSync(killDir) && holderState(readHolder(killDir)) === 'gone', 'after SIGKILL the lock dir stays and its holder reads as gone');
  }

  console.log('\nwiring:');
  for (const f of ['verify/run-delivery-fast.mjs', 'verify/run-delivery-release.mjs']) {
    const src = readFileSync(path.join(ROOT, f), 'utf8');
    check(/relockUnderSharedCtl\(\{ script: fileURLToPath\(import\.meta\.url\), argv \}\)/.test(src), `${f} re-runs itself under the lock`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\nFAIL fullgate-lock: ${failures}/${checks} failed`);
  process.exit(1);
}
if (skippedCases.length > 0) {
  console.log(`\nSKIP: on ${process.platform}, Linux cluster shared-ctl assertions were NOT verified (${skippedCases.join('; ')}); ${checks}/${checks} platform-independent checks passed`);
  process.exit(2);
}
console.log(`\nPASS fullgate-lock: ${checks}/${checks} checks`);
process.exit(0);
