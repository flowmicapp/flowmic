// verify/process-table.mjs — read the process table and say, for one process,
// whether it is a true orphan and which tree it works in (NR-238).
//
// Shared by the release gate (verify/run-delivery-release.mjs) and ship's
// preflight (scripts/ship-preflight-orphans.mjs), so the two cannot disagree
// about the same process.
//
// Why this exists: on the Linux VM five lane trees and two other projects run
// tests at once, all alive and all watched. The release gate used to refuse on
// any matching process anywhere (measured 2026-12-16: 27 matches, none with
// ppid 1), which made it unusable whenever anyone else was working. What it
// must refuse is (a) a leftover nobody is waiting for and (b) anything working
// in the tree it is about to prove. Everything else is listed, not refused;
// the heavy-run lock (verify/fullgate-lock.mjs) is what keeps two full gates
// from running at once.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** One process: `{ pid, ppid, sid, name, cmd, cwd, out }`. `sid`, `cwd` and
 *  `out` (where fd 1 points) are null where the platform does not tell us
 *  (Windows CIM, BSD ps). */
function readLinuxProc(dir = '/proc') {
  const procs = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (e) {
    return { ok: false, procs: [], reason: `could not read ${dir} (${e.message})` };
  }
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    try {
      const stat = readFileSync(path.join(dir, ent, 'stat'), 'utf8');
      const open = stat.indexOf('(');
      const close = stat.lastIndexOf(')');
      const name = stat.slice(open + 1, close);
      // Fields after the name: state ppid pgrp session ...
      const rest = stat.slice(close + 2).split(' ');
      const ppid = Number(rest[1]);
      const sid = Number(rest[3]);
      let cmd = '';
      try {
        cmd = readFileSync(path.join(dir, ent, 'cmdline'), 'utf8').split('\0').filter(Boolean).join(' ');
      } catch { /* exited, or a kernel thread */ }
      let cwd = null;
      try {
        cwd = readlinkSync(path.join(dir, ent, 'cwd'));
      } catch { /* exited, or not ours to read */ }
      let out = null;
      try {
        out = readlinkSync(path.join(dir, ent, 'fd', '1'));
      } catch { /* exited, or no stdout */ }
      procs.push({ pid: Number(ent), ppid, sid, name, cmd, cwd, out });
    } catch {
      // The process exited between readdir and read: it is not running.
    }
  }
  if (procs.length === 0) return { ok: false, procs: [], reason: `${dir} listed no processes` };
  return { ok: true, procs };
}

/** Parse `ps -ww -eo pid=,ppid=,ucomm=,pid=,args=` output (macOS / BSD).
 *  Uses `ucomm` (the kernel's executable basename, e.g. `node`, `flutter_tester`),
 *  not `comm`: on macOS `comm` is the full `argv[0]` path truncated to 16 chars
 *  when not the last column, so `/Users/.../bin/node` becomes `/Users/FlowMic-a`
 *  and never matches by process name. Repeating `pid=` right after `ucomm=`
 *  delimits names containing spaces (e.g. `Activity Monitor`, `Cursor Helper`)
 *  without hardcoding column widths. */
export function parsePsOutput(stdout) {
  const procs = [];
  for (const line of String(stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s+\1(?:\s+(.*))?$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), sid: null, name: m[3], cmd: m[4] ?? '', cwd: null });
  }
  return procs;
}

/** Read the process table. Returns `{ ok, procs, reason }` — never throws, and
 *  never reports an empty list as success when the read itself failed. */
export function listProcesses({ platform = process.platform, procDir = '/proc' } = {}) {
  if (platform === 'win32') {
    const r = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress -Depth 2',
      ],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );
    if (r.error || r.status !== 0) {
      return { ok: false, procs: [], reason: `powershell could not list processes (${r.error?.message ?? `exit ${r.status}`})` };
    }
    let raw;
    try {
      raw = JSON.parse(r.stdout);
    } catch (e) {
      return { ok: false, procs: [], reason: `the process list did not parse as JSON (${e.message})` };
    }
    const rows = Array.isArray(raw) ? raw : [raw];
    return {
      ok: true,
      procs: rows.map((p) => ({
        pid: Number(p.ProcessId),
        ppid: Number(p.ParentProcessId),
        sid: null,
        name: String(p.Name ?? ''),
        cmd: String(p.CommandLine ?? ''),
        cwd: null,
      })),
    };
  }
  if (platform === 'linux') return readLinuxProc(procDir);
  const r = spawnSync('ps', ['-ww', '-eo', 'pid=,ppid=,ucomm=,pid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    return { ok: false, procs: [], reason: `ps could not list processes (${r.error?.message ?? `exit ${r.status}`})` };
  }
  return { ok: true, procs: parsePsOutput(r.stdout) };
}

const known = (n) => Number.isInteger(n) && n > 0;

/** A detached job whose output still goes to a file somebody can read (an
 *  agent's background task, `nohup … > log`) is still being waited for. A
 *  pipe, a terminal, /dev/null or a deleted file has no reader left. Measured
 *  on dev-vm-11 2026-12-16: an agent's background shell is reparented to init
 *  with a dead session leader and writes to its task's `.output` file; the
 *  same shape whose `.output` file shows `(deleted)` belonged to a finished
 *  agent. */
function writesToLiveFile(p) {
  const out = String(p.out ?? '');
  return out.startsWith('/') && !out.startsWith('/dev/') && !out.endsWith(' (deleted)');
}

/** Processes that adopt orphans: init, and the per-user `systemd` manager,
 *  which is a child subreaper. A process whose parent is one of these was
 *  either started as a service or lost its real parent. */
const REAPERS = new Set(['systemd', 'init']);

/** Was this process's parent taken away (ppid 0/1, a reaper, or a parent that
 *  is not in the table any more)? */
function reparented(p, byPid) {
  if (!known(p.ppid) || p.ppid === 1 || !byPid.has(p.ppid)) return true;
  return REAPERS.has(String(byPid.get(p.ppid).name ?? '').toLowerCase());
}

/**
 * A true orphan: walking up from `p`, the first process whose parent is gone
 * does not belong to a live session.
 *
 * Where the platform gives session ids (Linux), that first reparented process
 * decides: if it leads its own session it IS a session root (a tmux server,
 * a detached shell, an editor's server shell, sshd) and the chain under it is
 * live; if its session leader is still running it is a nohup'd job under a live
 * shell; if its session leader is gone, whatever started it has died, and it
 * is an orphan unless its output still goes to a live file (`writesToLiveFile`). Measured on dev-vm-11 2026-12-16: every agent shell
 * leads its own session (`ps -o sid` = pid), so a test left behind by a killed
 * agent shell carries a sid that no process has.
 *
 * Without session ids (Windows, BSD ps) the only evidence is the parent pid:
 * `p`, or an ancestor that is itself a gate/test process (`isGateProc`), lost
 * its parent. A leftover chain whose top is a non-test helper (make, a shell)
 * is not caught there; that is the documented limit of the platform data.
 */
export function isOrphan(p, procs, { byPid = new Map(procs.map((q) => [q.pid, q])), isGateProc = () => false } = {}) {
  let cur = p;
  for (let i = 0; i < 64 && cur; i += 1) {
    if (reparented(cur, byPid)) {
      if (known(cur.sid)) {
        if (cur.sid === cur.pid || byPid.has(cur.sid)) return false;
        return !writesToLiveFile(cur);
      }
      return cur === p || isGateProc(cur);
    }
    const parent = byPid.get(cur.ppid);
    if (!known(cur.sid) && !isGateProc(parent)) return false;
    cur = parent;
  }
  return false;
}

/** Normalise a path for prefix comparison: one separator, no trailing one,
 *  case-folded only on Windows. */
function normPath(p, platform) {
  let s = String(p).replace(/^\\\\\?\\/, '').replace(/["']+$/, '').replace(/^["']+/, '');
  if (platform === 'win32') s = s.replace(/\//g, '\\').toLowerCase();
  return s.replace(/[\\/]+$/, '');
}

function isUnder(p, root, platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  return p === root || p.startsWith(`${root}${sep}`);
}

/** Absolute paths among a command line's arguments (drive paths on Windows,
 *  `/…` paths elsewhere), including `--flag=/path` forms. */
export function pathsIn(cmd, platform = process.platform) {
  const tokens = (String(cmd).match(/"[^"]*"|\S+/g) ?? []).map((t) => t.replace(/^"|"$/g, ''));
  const out = [];
  // The executable says where a tool is installed, never whose run it is.
  for (const t of tokens.slice(1)) {
    const at = platform === 'win32' ? t.search(/[A-Za-z]:[\\/]/) : t.search(/(^|=)\//);
    if (at < 0) continue;
    out.push(t.slice(platform === 'win32' ? at : t.indexOf('/', at)));
  }
  return out;
}

/** Which tree does `p` work in, relative to `root`?
 *    'this'    — its cwd, or a path in its command line, is inside `root`;
 *    'other'   — it has a cwd or command-line paths, none inside `root`;
 *    'unknown' — neither is readable: nobody can say it is NOT this tree. */
export function treeOf(p, root, platform = process.platform, ignorePath = () => false) {
  const r = normPath(root, platform);
  const paths = [p.cwd, ...pathsIn(p.cmd, platform).filter((x) => !ignorePath(x))]
    .filter(Boolean).map((x) => normPath(x, platform));
  if (paths.some((x) => isUnder(x, r, platform))) return 'this';
  return paths.length > 0 ? 'other' : 'unknown';
}

/** Our trees seen from `root`, without a list of names: the checkout `root`
 *  belongs to (a `<repo>-worktrees/<slot>` maps back to `<repo>`) and every
 *  directory beside it whose name starts with `<repo>` (its slots, and sibling
 *  repos named `<repo>-…` with their slots). */
export function treesBeside(root) {
  const parent = path.dirname(root);
  const m = /^(.*)-worktrees$/.exec(path.basename(parent));
  const main = m ? path.join(path.dirname(parent), m[1]) : root;
  const base = path.basename(main);
  let names = [];
  try {
    names = readdirSync(path.dirname(main)).filter((n) => n === base || n.startsWith(`${base}-`));
  } catch { /* unreadable: the checkout itself is still ours */ }
  return [...new Set([main, `${main}-worktrees`, ...names.map((n) => path.join(path.dirname(main), n))])];
}

/** Which project `p` belongs to, given every tree we call ours (this repo,
 *  its slots, its sibling repos):
 *    'ours'    — its cwd or a command-line path lies under one of them;
 *    'foreign' — the evidence names somewhere else: its cwd where the platform
 *                gives one (Linux), else a command-line path (Windows CIM);
 *    'unknown' — nothing readable. A temp-dir path is no evidence: our own
 *                drills and their children run in mkdtemp dirs. */
export function projectOf(p, ours, platform = process.platform, ignorePath = () => false) {
  const roots = ours.map((r) => normPath(r, platform));
  const temps = [tmpdir(), '/tmp'].map((t) => normPath(t, platform));
  const args = pathsIn(p.cmd, platform).filter((x) => !ignorePath(x));
  const all = [p.cwd, ...args].filter(Boolean).map((x) => normPath(x, platform));
  if (all.some((x) => roots.some((r) => isUnder(x, r, platform)))) return 'ours';
  const evidence = (p.cwd ? [p.cwd] : args).map((x) => normPath(x, platform))
    .filter((x) => !temps.some((t) => isUnder(x, t, platform)));
  return evidence.length > 0 ? 'foreign' : 'unknown';
}

/** The gate's decision for one matched process: refuse on a true orphan, on
 *  anything working in this tree, and on a process whose tree cannot be read.
 *  A live process of another tree or project is listed, not refused. With
 *  `ours` given, an orphan of ANOTHER project is listed too (TL-2): it shares
 *  none of our paths, and it is not ours to stop, so refusing on it would hold
 *  our gate until someone else cleans up. An orphan of one of our trees, or
 *  of nobody we can name, is still refused. */
export function classify(p, procs, { root, platform = process.platform, byPid, isGateProc, ignorePath, ours = null } = {}) {
  const map = byPid ?? new Map(procs.map((q) => [q.pid, q]));
  const orphan = isOrphan(p, procs, { byPid: map, isGateProc });
  // A process caught mid-exec or mid-exit has no readable cwd yet (measured:
  // one flutter_tester in ~30 per table read). Its parent started it in the
  // parent's tree, so the nearest readable ancestor answers for it.
  let tree = treeOf(p, root, platform, ignorePath);
  for (let q = map.get(p.ppid), i = 0; tree === 'unknown' && q && i < 8; q = map.get(q.ppid), i += 1) {
    tree = treeOf(q, root, platform, ignorePath);
  }
  const project = ours ? projectOf(p, ours, platform, ignorePath) : null;
  const refuse = (orphan && project !== 'foreign') || tree !== 'other';
  return { orphan, tree, refuse, project };
}
