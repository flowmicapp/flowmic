// verify/fullgate-lock.mjs — one heavy gate run at a time on every VM of the
// cluster (the lock is a directory under /shared/locks, which every VM mounts).
//
// `pnpm verify:delivery:fast` and `pnpm verify:delivery:release` re-run
// themselves under `shared-ctl lock --timeout 3000 solo-r2-fullgate --` when
// shared-ctl exists (the dev-vm cluster) and they are not already inside that
// lock. Two full gates side by side are what turned assertions that race a
// wall clock red on the VM (triage-E TIME row 1: load average 69 on 32 cores);
// queueing costs one gate's minutes, a load red costs a rerun plus the time to
// decide it was load. The lock name is the one agreed with the other sessions
// on this VM (_dispatch/2026-12-16-r0137/COORDINATION.md "Full gates share one
// lock"); shared-ctl's lock is an atomic mkdir under /shared/locks.
//
// While queued, the holder (host, pid, since, command, age) is printed from
// the lock's owner.json, once at the start and again every `pollMs` until the
// lock is ours, so a waiting gate says what it is waiting for.
//
// A holder killed on THIS host (SIGKILL, a closed session) never runs
// shared-ctl's cleanup, and its lock dir would make every later gate wait the
// full LOCK_TIMEOUT_S. When owner.json names this host and no live process
// with that pid runs shared-ctl, the gate refuses at once with the holder, its
// age and the command that removes the lock; the same check runs on every
// poll while queued. A holder on another VM cannot be checked from here: it
// is waited for, with its age and how to check it.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import { listProcesses } from './process-table.mjs';

export const FULLGATE_LOCK = 'solo-r2-fullgate';
export const LOCK_TIMEOUT_S = 3000;

/** The argv for `shared-ctl lock`. The options go BEFORE the lock name:
 *  shared-ctl's parser takes everything after the name as the command
 *  (argparse REMAINDER), so `lock NAME --timeout 3 -- cmd` silently waits the
 *  default 60 s. Measured on dev-vm-11 by the r0137 coordinator (13 s on a
 *  held lock with --timeout 3 after the name; honoured before it), and pinned
 *  against the real tool in scripts/fullgate-lock.test.mjs. */
export function lockArgs(name, timeoutS, cmd) {
  return ['lock', '--timeout', String(timeoutS), name, '--', ...cmd];
}
/** Set in the child's environment by `relockUnderSharedCtl`: "this process is
 *  already the one holding the lock". */
export const LOCK_ENV = 'FLOWMIC_FULLGATE_LOCK_HELD';

export const lockDirOf = (name = FULLGATE_LOCK, env = process.env) =>
  path.join(env.FLOWMIC_SHARED_LOCKS_DIR || '/shared/locks', `${name}.lock`);

/** The lock's owner.json, or null when the lock is free or unreadable. */
export function readHolder(lockDir) {
  try {
    return JSON.parse(readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

export function describeHolder(h) {
  if (!h) return 'a holder that has not written owner.json yet';
  return `${h.host ?? '?'} pid ${h.pid ?? '?'} since ${h.acquired_at_utc ?? '?'}: ${h.cmd ?? '?'}`;
}

/** Seconds the lock has been held: owner.json's epoch, else the dir's mtime
 *  (the shape shared-ctl itself uses), else null. */
export function lockAgeS(lockDir, h, now = Date.now()) {
  const at = Number(h?.acquired_at_epoch);
  if (Number.isFinite(at) && at > 0) return Math.max(0, Math.round(now / 1000 - at));
  try {
    return Math.max(0, Math.round((now - statSync(lockDir).mtimeMs) / 1000));
  } catch {
    return null;
  }
}

export function formatAge(s) {
  if (s == null) return 'an unknown time';
  if (s < 120) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** 'gone' when owner.json names this host and no live process with that pid
 *  runs shared-ctl (a missing pid, or a recycled one running something else);
 *  'live'; 'elsewhere' for another host; 'unknown' when there is no holder or
 *  the process table cannot be read. */
const shortHost = (h) => String(h ?? '').split('.')[0];

export function holderState(h, { host = hostname(), readProcs = listProcesses } = {}) {
  if (!h || !(Number(h.pid) > 1)) return 'unknown';
  // shared-ctl records the short host name (socket.gethostname().split('.')[0]).
  if (shortHost(h.host) !== shortHost(host)) return 'elsewhere';
  const table = readProcs();
  if (!table.ok) return 'unknown';
  const p = table.procs.find((q) => q.pid === Number(h.pid));
  return p && /shared-ctl/.test(p.cmd ?? '') ? 'live' : 'gone';
}

function goneText(lockDir, h, age) {
  return `x heavy-run lock ${path.basename(lockDir)} is held by a process that no longer exists:\n`
    + `    ${describeHolder(h)} (held for ${formatAge(age)})\n`
    + `    pid ${h.pid} is not running shared-ctl on ${h.host}, so this lock will never be released.\n`
    + `    Remove it, then re-run:  rm -rf ${lockDir}\n`;
}

function waitingText(lockDir, h, age) {
  const line = `held by ${describeHolder(h)}, for ${formatAge(age)}`;
  if (h && shortHost(h.host) !== shortHost(hostname())) {
    return `${line}\n    (on another VM; if pid ${h.pid} is gone on ${h.host}, the lock is stale: rm -rf ${lockDir})`;
  }
  return line;
}

/** shared-ctl on PATH (or `FLOWMIC_SHARED_CTL`), else null: off the cluster
 *  there is nothing to queue behind and the gate runs as before. */
export function findSharedCtl(env = process.env) {
  if (env.FLOWMIC_SHARED_CTL) return env.FLOWMIC_SHARED_CTL === 'none' ? null : env.FLOWMIC_SHARED_CTL;
  if (process.platform === 'win32') return null;
  const r = spawnSync('sh', ['-c', 'command -v shared-ctl'], { encoding: 'utf8', env });
  const p = (r.stdout ?? '').trim();
  return r.status === 0 && p ? p : null;
}

/** Already inside the lock: our env says so, or the holder recorded in
 *  owner.json is one of our ancestors on this host (someone ran
 *  `shared-ctl lock solo-r2-fullgate -- pnpm verify:delivery:…` by hand). */
export function insideLock({ env = process.env, holder = null, ancestry = null, host = hostname() } = {}) {
  if (env[LOCK_ENV] === '1') return true;
  if (!holder || holder.host !== host || !ancestry || !(Number(holder.pid) > 1)) return false;
  return ancestry.has(Number(holder.pid));
}

function selfAncestry() {
  const r = listProcesses();
  if (!r.ok) return null;
  const byPid = new Map(r.procs.map((p) => [p.pid, p]));
  const out = new Set([process.pid]);
  for (let cur = byPid.get(process.pid), i = 0; cur && i < 64 && !out.has(cur.ppid); i += 1) {
    out.add(cur.ppid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

/**
 * Re-run `script argv` under the shared lock. Returns null when no lock is
 * taken (no shared-ctl, or already inside it) and the caller should simply go
 * on; otherwise the exit code of the locked run.
 */
export async function relockUnderSharedCtl({
  script,
  argv = [],
  env = process.env,
  write = (s) => process.stdout.write(s),
  sharedCtl = findSharedCtl(env),
  lockDir = lockDirOf(FULLGATE_LOCK, env),
  ancestry = undefined,
  pollMs = 60_000,
  readProcs = listProcesses,
} = {}) {
  if (!sharedCtl) return null;
  const holder = readHolder(lockDir);
  if (insideLock({ env, holder, ancestry: ancestry === undefined ? (holder ? selfAncestry() : null) : ancestry })) return null;

  const args = lockArgs(FULLGATE_LOCK, LOCK_TIMEOUT_S, [process.execPath, script, ...argv]);
  write(`  heavy-run lock: ${FULLGATE_LOCK} via ${sharedCtl} (one full gate at a time on every VM; the lock is in ${path.dirname(lockDir)})\n`);
  const held = holder != null || existsSync(lockDir);
  if (held && holderState(holder, { readProcs }) === 'gone') {
    write(goneText(lockDir, holder, lockAgeS(lockDir, holder)));
    return 1;
  }
  if (held) write(`  waiting: ${waitingText(lockDir, holder, lockAgeS(lockDir, holder))}\n`);

  const t0 = Date.now();
  const child = spawn(sharedCtl, args, { stdio: 'inherit', env: { ...env, [LOCK_ENV]: '1' } });
  let waiting = held;
  let finished = false;
  let gone = false;
  const timer = setInterval(() => {
    const h = readHolder(lockDir);
    if (h && Number(h.pid) === child.pid) {
      if (waiting) write(`  heavy-run lock acquired after ${Math.round((Date.now() - t0) / 1000)} s\n`);
      clearInterval(timer);
      return;
    }
    if (h && holderState(h, { readProcs }) === 'gone') {
      // Stop our own queued shared-ctl (not yet holding anything) and say why.
      clearInterval(timer);
      gone = true;
      write(goneText(lockDir, h, lockAgeS(lockDir, h)));
      if (!finished) child.kill('SIGTERM');
      return;
    }
    waiting = true;
    write(`  still waiting (${Math.round((Date.now() - t0) / 1000)} s): ${waitingText(lockDir, h, lockAgeS(lockDir, h))}\n`);
  }, pollMs);
  return new Promise((resolve) => {
    child.on('error', (e) => {
      clearInterval(timer);
      write(`x could not start ${sharedCtl}: ${e.message}\n`);
      resolve(1);
    });
    child.on('close', (code) => {
      finished = true;
      clearInterval(timer);
      resolve(gone ? 1 : code ?? 1);
    });
  });
}
