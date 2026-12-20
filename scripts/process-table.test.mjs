#!/usr/bin/env node
// Drill for verify/process-table.mjs (NR-238): what counts as a true orphan,
// which tree a process works in, and the /proc reader. Synthetic tables only,
// plus one live read of this process on Linux.
//
// REVERSE CONTROLS (each made red alone, then restored):
//   - isOrphan: drop the `writesToLiveFile` exception -> "an agent's background
//     task writing to a live file is not an orphan" goes red.
//   - isOrphan: treat a session leader with a dead parent as an orphan -> "a
//     session root ... is live" goes red.
//   - treeOf: compare with plain startsWith (no separator) -> "lane-jj is not
//     inside lane-j" goes red.
//
// Exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { classify, isOrphan, listProcesses, parsePsOutput, pathsIn, projectOf, treeOf, treesBeside } from '../verify/process-table.mjs';

const skipProcSymlinks = process.platform === 'win32';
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

const ROOT = '/w/flowmic-app-worktrees/lane-j';
const P = (pid, ppid, sid, name, cmd, cwd = null, out = null) => ({ pid, ppid, sid, name, cmd, cwd, out });

console.log('\norphans on Linux (session ids known):');
{
  const shell = P(10, 1, 10, 'bash', 'bash', '/root'); // a session root: its own leader
  const procs = [
    shell,
    P(11, 10, 10, 'node', 'node verify/run-delivery-fast.mjs', ROOT),
    P(12, 11, 10, 'flutter_tester', 'flutter_tester', `${ROOT}/apps/mobile`),
    // a run whose agent shell (sid 20) was killed: reparented, leader gone, stdout a pipe
    P(21, 1, 20, 'node', 'node vitest.mjs run', '/w/x', 'pipe:[123]'),
    P(22, 21, 20, 'node', 'node (vitest 1)', '/w/x', 'pipe:[123]'),
    // an agent's background task: reparented, leader gone, stdout a live file
    P(31, 1, 30, 'bash', 'bash -c pnpm exec vitest run', '/w/y', '/tmp/tasks/b1.output'),
    // the same shape after its agent finished: the output file was deleted
    P(41, 1, 40, 'bash', 'bash -c pnpm exec vitest run', '/w/z', '/tmp/tasks/b2.output (deleted)'),
    // nohup'd under a live shell (leader 10 alive)
    P(51, 1, 10, 'node', 'node run-golden.mjs', '/w/q', '/dev/null'),
    // adopted by a per-user systemd (a subreaper), leader gone, writing to a terminal
    P(60, 1, 60, 'systemd', 'systemd --user', '/'),
    P(61, 60, 55, 'cargo', 'cargo test', '/w/r', '/dev/pts/3'),
  ];
  const o = (pid) => isOrphan(procs.find((p) => p.pid === pid), procs);
  check(o(12) === false, 'a test under a live chain that ends at a session root is live');
  check(o(10) === false, 'a session root (its own leader, parent init) is live');
  check(o(21) === true, 'a run whose agent shell died (parent init, leader gone, stdout a pipe) is an orphan');
  check(o(22) === true, '...and so is its worker, whose own parent is still alive');
  check(o(31) === false, "an agent's background task writing to a live file is not an orphan");
  check(o(41) === true, '...but once that file is deleted, nobody will read it: orphan');
  check(o(51) === false, "a nohup'd job whose session leader is alive is not an orphan");
  check(o(61) === true, 'a process adopted by systemd --user with its session gone is an orphan');
}

console.log('\norphans without session ids (Windows CIM, BSD ps):');
{
  const gate = (p) => /flutter_tester|flutter_tools/.test(p?.name ?? '') || /flutter_tools/.test(p?.cmd ?? '');
  const procs = [
    P(100, 4, null, 'explorer.exe', 'explorer'), // parent long gone: normal on Windows
    P(101, 100, null, 'node.exe', 'node pnpm verify'),
    P(102, 101, null, 'flutter_tester.exe', 'flutter_tester'),
    P(200, 9, null, 'dart.exe', 'dart flutter_tools.snapshot test'), // its pnpm was killed
    P(201, 200, null, 'flutter_tester.exe', 'flutter_tester'),
  ];
  const o = (pid) => isOrphan(procs.find((p) => p.pid === pid), procs, { isGateProc: gate });
  check(o(102) === false, 'a tester whose non-test parent is alive is live (an ancient root does not taint it)');
  check(o(200) === true, 'a `flutter test` whose parent is gone is an orphan');
  check(o(201) === true, '...and so is its tester, through its test-process parent');
}

console.log('\nwhich tree:');
{
  check(treeOf(P(1, 0, 0, 'x', '', ROOT), ROOT, 'linux') === 'this', 'cwd at the root is this tree');
  check(treeOf(P(1, 0, 0, 'x', '', `${ROOT}/apps/mobile`), ROOT, 'linux') === 'this', 'cwd below the root is this tree');
  check(treeOf(P(1, 0, 0, 'x', '', `${ROOT}j/apps`), ROOT, 'linux') === 'other', 'lane-jj is not inside lane-j');
  check(treeOf(P(1, 0, 0, 'x', `flutter_tester --packages=${ROOT}/apps/mobile/.dart_tool/p.json`, null), ROOT, 'linux') === 'this',
    'a --flag=/path argument inside the root makes it this tree');
  check(treeOf(P(1, 0, 0, 'x', 'node (vitest 3)', null), ROOT, 'linux') === 'unknown', 'no cwd and no path: unknown');
  check(treeOf(P(1, 0, 0, 'n.exe', 'C:\\nvm\\node.exe F:/Repo/Lane-J/x.test.mjs', null), 'F:\\repo\\lane-j', 'win32') === 'this',
    'Windows: drive paths compare case-insensitively across separators');
  check(JSON.stringify(pathsIn('a --p=/x/y "/q r/s" rel/z', 'linux')) === JSON.stringify(['/x/y', '/q r/s']), 'pathsIn reads posix paths, quoted and --flag= forms');

  const procs = [
    P(1, 0, 1, 'init', 'init', '/'),
    P(5, 1, 5, 'bash', 'bash', '/root'),
    P(6, 5, 5, 'dart', 'dart flutter_tools.snapshot test', '/w/lane-b/apps/mobile'),
    P(7, 6, 5, 'flutter_tester', 'flutter_tester', null),
  ];
  const c = classify(procs[3], procs, { root: ROOT, platform: 'linux' });
  check(c.tree === 'other' && c.refuse === false, 'a tester caught mid-exec (no cwd yet) takes its parent tree, and is listed, not refused');
  const blind = [P(5, 1, 5, 'bash', 'bash', null), P(8, 5, 5, 'flutter_tester', 'flutter_tester', null)];
  const u = classify(blind[1], blind, { root: ROOT, platform: 'linux' });
  check(u.refuse === true, 'with no readable tree anywhere in its chain it is refused (fail closed)');
}

console.log('\nthe /proc reader:');
const tmp = mkdtempSync(path.join(tmpdir(), 'process-table-'));
try {
  const mk = (pid, stat, cmdline, cwd, out) => {
    const d = path.join(tmp, String(pid));
    mkdirSync(path.join(d, 'fd'), { recursive: true });
    writeFileSync(path.join(d, 'stat'), stat);
    writeFileSync(path.join(d, 'cmdline'), cmdline);
    if (!skipProcSymlinks) {
      if (cwd) symlinkSync(cwd, path.join(d, 'cwd'));
      if (out) symlinkSync(out, path.join(d, 'fd', '1'));
    }
  };
  mk(42, '42 (node (vitest 1)) S 41 42 40 0 -1 ...', 'node (vitest 1)\0', '/w/a', '/w/a/out.log');
  mk(43, '43 (flutter_tester) S 1 43 43 0', '/x/flutter_tester\0--packages=/w/b/p.json\0', null, null);
  mkdirSync(path.join(tmp, 'self')); // non-numeric entries are skipped
  const r = listProcesses({ platform: 'linux', procDir: tmp });
  const a = r.procs.find((p) => p.pid === 42);
  const b = r.procs.find((p) => p.pid === 43);
  check(r.ok && r.procs.length === 2, 'two numeric entries read, the rest skipped');
  check(a?.name === 'node (vitest 1)' && a?.ppid === 41 && a?.sid === 40, 'a name with spaces and parens does not shift ppid/sid');
  if (skipProcSymlinks) {
    skipCase('cwd and stdout are read from the links', 'Linux /proc symlink reader is Linux-only; win32 rewrites POSIX symlink targets');
  } else {
    check(a?.cwd === '/w/a' && a?.out === '/w/a/out.log', 'cwd and stdout are read from the links');
  }
  check(b?.cmd === '/x/flutter_tester --packages=/w/b/p.json' && b?.cwd === null, 'cmdline NULs become spaces; an unreadable cwd is null, not a throw');
  const empty = listProcesses({ platform: 'linux', procDir: path.join(tmp, 'nope') });
  check(empty.ok === false && /could not read/.test(empty.reason), 'an unreadable /proc is "could not ask", never an empty table');

  console.log('\nwhose project (TL-2):');
  const top = path.join(tmp, 'disk');
  for (const d of ['repo', 'repo-worktrees/lane-a', 'repo-web', 'repoish', 'other']) mkdirSync(path.join(top, d), { recursive: true });
  const fromSlot = treesBeside(path.join(top, 'repo-worktrees', 'lane-a')).sort();
  check(JSON.stringify(fromSlot) === JSON.stringify(['repo', 'repo-web', 'repo-worktrees'].map((d) => path.join(top, d)).sort()),
    `a slot sees its checkout, the slots and the repo-… siblings, not repoish or other (got ${JSON.stringify(fromSlot)})`);
  const linuxTop = '/w/disk';
  const ours = [`${linuxTop}/repo`, `${linuxTop}/repo-worktrees`];
  check(projectOf(P(1, 0, 0, 'cargo', 'cargo test', '/srv/other'), ours, 'linux') === 'foreign', 'a cwd elsewhere is another project');
  check(projectOf(P(1, 0, 0, 'cargo', 'cargo test', `${linuxTop}/repo-worktrees/lane-b`), ours, 'linux') === 'ours', 'a cwd in one of our slots is ours');
  check(projectOf(P(1, 0, 0, 'cargo', `cargo test --manifest-path=${linuxTop}/repo/Cargo.toml`, '/srv/other'), ours, 'linux') === 'ours', 'one of our paths anywhere makes it ours');
  check(projectOf(P(1, 0, 0, 'cargo', 'cargo test', '/tmp/drill-1'), ours, 'linux') === 'unknown', 'a temp-dir cwd is no evidence (our drills run there)');
  check(projectOf(P(1, 0, 0, 'cargo', 'cargo test', null), ours, 'linux') === 'unknown', 'nothing readable: unknown');
  const orphanForeign = classify(P(9, 1, 777, 'cargo', 'cargo test', '/srv/other'), [P(9, 1, 777, 'cargo', 'cargo test', '/srv/other')], { root: ours[0], platform: 'linux', ours });
  check(orphanForeign.orphan && orphanForeign.refuse === false, 'classify: an orphan of another project is listed, not refused');
  const orphanNoOurs = classify(P(9, 1, 777, 'cargo', 'cargo test', '/srv/other'), [P(9, 1, 777, 'cargo', 'cargo test', '/srv/other')], { root: ours[0], platform: 'linux' });
  check(orphanNoOurs.refuse === true, 'classify without `ours`: every orphan is refused, as before');

  console.log('\nthe BSD/macOS ps parser:');
  const psRows = parsePsOutput([
    '27137 27136 node             27137 /Users/runner/.local/node-v22/bin/node -e setTimeout(()=>{},60000) -- --vitest --marker',
    '  692     1 Activity Monitor   692 /System/Applications/Utilities/Activity Monitor.app/Contents/MacOS/Activity Monitor',
    '  999     1 defunct            999',
  ].join('\n'));
  check(psRows.length === 3, `parses all three ps rows (got ${psRows.length})`);
  check(
    psRows[0]?.pid === 27137 && psRows[0]?.ppid === 27136 && psRows[0]?.name === 'node'
      && psRows[0]?.cmd.includes('--vitest --marker'),
    'absolute-path node keeps basename name ("node") and full args',
  );
  check(
    psRows[1]?.name === 'Activity Monitor'
      && psRows[1]?.cmd === '/System/Applications/Utilities/Activity Monitor.app/Contents/MacOS/Activity Monitor',
    'ucomm with spaces does not spill into cmd',
  );
  check(psRows[2]?.name === 'defunct' && psRows[2]?.cmd === '', 'empty args yields empty cmd rather than dropping the row');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (process.platform === 'linux') {
  const live = listProcesses();
  const me = live.procs.find((p) => p.pid === process.pid);
  check(live.ok && me != null && me.cwd === process.cwd(), 'live: this process is in the real table, with its real cwd');
} else if (process.platform === 'darwin') {
  const live = listProcesses();
  const me = live.procs.find((p) => p.pid === process.pid);
  check(live.ok && me != null && me.name === 'node', `live (darwin): this process is in the real table with basename name "node" (got ${JSON.stringify(me?.name)})`);
}

if (failures > 0) {
  console.log(`\nFAIL process-table: ${failures}/${checks} failed`);
  process.exit(1);
}
if (skippedCases.length > 0) {
  console.log(`\nSKIP: on ${process.platform}, Linux /proc link assertions were NOT verified (${skippedCases.join('; ')}); ${checks}/${checks} cross-platform checks passed`);
  process.exit(2);
}
console.log(`\nPASS process-table: ${checks}/${checks} checks`);
process.exit(0);
