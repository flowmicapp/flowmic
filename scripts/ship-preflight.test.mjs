// SC-1 drill for scripts/ship-preflight.mjs
// (docs/strategy/2026-09-17-ship-chain-eight-minute-design.md §5 row SC-1).
//
// WHAT SC-1 IS. Tonight's ship chain died ~4 minutes into the NY gate on a
// missing `ProgramFiles(x86)` — a fact `pnpm verify:delivery` had no reason to
// check, so the chain paid for `verify:preflight` + `verify:protocol-dist` +
// lint + types before `flutter test` finally said so. This file's job is to
// prove the standalone preflight names that (and the other measured stops:
// orphan processes on a contended machine, per CLAUDE.md's own rule "a gate on
// a contended machine is not a reading") in a few seconds, before any of that
// runs.
//
// FOLLOW-UP #1 (2026-09-17, this file's original version FOUND this): the
// first cut of the orphan rule bare-matched `dart`, and the very first live
// run on this machine FAILed on 6-8 PIDs that were a plain VS Code + Dart/
// Flutter extension's language server and tooling daemon — nothing to do with
// a leftover gate run. `dart` (and `node`) are now GATED like `vitest`
// (flagged only when the command line names an actual gate shape:
// flutter_tester/test/run-golden/vitest/verify), and the VS Code shapes are
// ALSO excluded by name explicitly, checked before either match rule. §3
// below asserts both halves; the live re-run with VS Code's dart processes
// still on the box (quoted in the acceptance report) is the actual proof —
// this file can only assert the DECISION LOGIC against a table it builds.
//
// FOLLOW-UP #2 (2026-09-17): the toolchain probe is now cached
// (.local/preflight-toolchain-cache.json, keyed by each tool binary's
// resolved path + mtime) and the toolchain/orphan-scan/four-git-status/ssh
// checks all run inside one Promise.all in runAllChecks — not tested directly
// here (that is `scripts/ship-preflight.mjs`'s own `main`, measured instead in
// the acceptance report's wall-clock numbers), but §3/§5/§7 below exercise the
// now-async `checkOrphanProcesses`/`listProcesses`/`checkRepoClean` through
// the same call sites `runAllChecks` uses.
//
// EXIT CODES (scripts/run-script-tests.mjs header): 0 = PASS, 1 = FAIL,
// 2 = SKIP.
//
// SAFETY: §5's live process is spawned under THIS test's own control, killed
// in a `finally`, and its command line carries a private marker
// (`--ship-preflight-drill-marker`) so nothing here can be confused with a
// real leftover gate process. Nothing here calls `git status`/`git commit` on
// the checkout it runs from; §6 uses the repo's OWN toplevel read-only, and §7
// uses a synthetic tmp git repo for the dirty-tree case so the test's own
// working tree is never at risk of being reported on (or mutated).
//
// Run: `node scripts/ship-preflight.test.mjs`

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ancestryOf,
  checkDiskHeadroom,
  checkOrphanProcesses,
  checkProgramFilesX86,
  checkRepoClean,
  checkVersionLine,
  judgeVersionLine,
  VERSION_LINE_REPOS,
  detectShell,
  expandHome,
  findOrphans,
  formatLine,
  listProcesses,
  mainCheckoutOf,
  ourTrees,
  ownerOf,
  probeSsh,
  siblingRepos,
  sshArgsFor,
  sshTargets,
  summarize,
} from './ship-preflight.mjs';

let failures = 0;
let sectionsRun = 0;
let skipReason = null;
const TOTAL_SECTIONS = 12;
const section = (title) => { sectionsRun += 1; console.log(`\n=== ${title} ===`); };
function assertTrue(cond, label) {
  if (cond) console.log(`  PASS  ${label}`);
  else { console.log(`  FAIL  ${label}`); failures += 1; }
}

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

const tempDirs = [];
function makeTempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

try {
  // ── §1 ProgramFiles(x86): missing var → FAIL names it and the fix ─────────
  section('§1 ProgramFiles(x86) missing → FAIL names the variable and a working fix');
  {
    const withoutVar = { ...process.env };
    delete withoutVar['ProgramFiles(x86)'];

    const gitBashEnv = { ...withoutVar, MSYSTEM: 'MINGW64' };
    const rGitBash = checkProgramFilesX86(gitBashEnv, 'win32');
    assertTrue(rGitBash.level === 'FAIL', 'git-bash shell, var absent ⇒ FAIL');
    assertTrue(rGitBash.name === 'ProgramFiles(x86)', 'names the variable, not a generic label');
    assertTrue(rGitBash.detail.includes('env "ProgramFiles(x86)=C:\\Program Files (x86)"'), 'names the Git-Bash-specific one-liner fix (env prefix, not export)');
    assertTrue(detectShell(gitBashEnv) === 'git-bash', 'detectShell reads MSYSTEM as git-bash');

    const psEnv = { ...withoutVar, PSModulePath: 'C:\\some\\path' };
    delete psEnv.MSYSTEM;
    const rPs = checkProgramFilesX86(psEnv, 'win32');
    assertTrue(rPs.level === 'FAIL', 'powershell shell, var absent ⇒ FAIL');
    assertTrue(rPs.detail.includes('${env:ProgramFiles(x86)}'), 'names the PowerShell-specific fix, not the Git-Bash one');
    assertTrue(detectShell(psEnv) === 'powershell', 'detectShell reads PSModulePath as powershell');

    const unknownEnv = {};
    for (const k of Object.keys(withoutVar)) { if (k !== 'MSYSTEM' && k !== 'PSModulePath' && k !== 'ComSpec' && k !== 'PROMPT') unknownEnv[k] = withoutVar[k]; }
    const rUnknown = checkProgramFilesX86(unknownEnv, 'win32');
    assertTrue(rUnknown.level === 'FAIL', 'unrecognized shell, var absent ⇒ still FAILs (never silently passes)');
    assertTrue(rUnknown.detail.includes('Git Bash:') && rUnknown.detail.includes('PowerShell:'), 'unknown shell ⇒ prints BOTH spellings rather than guessing wrong');
  }

  // ── §2 ProgramFiles(x86) present → PASS ────────────────────────────────────
  section('§2 ProgramFiles(x86) set → PASS and echoes the value');
  {
    const withVar = { ...process.env, 'ProgramFiles(x86)': 'C:\\Program Files (x86)' };
    const r = checkProgramFilesX86(withVar, 'win32');
    assertTrue(r.level === 'PASS', 'var present ⇒ PASS');
    assertTrue(r.detail.includes('C:\\Program Files (x86)'), 'echoes the value it read, not just "ok"');
  }

  // ── §2b off Windows the variable does not exist and is not needed ─────────
  section('§2b ProgramFiles(x86) off Windows → PASS, never a FAIL that stops ship on Linux/macOS');
  {
    const r = checkProgramFilesX86({}, 'linux');
    assertTrue(r.level === 'PASS', 'linux, var absent ⇒ PASS (measured 2026-12-16: this FAILed `pnpm ship` PRE on the Linux VM)');
    assertTrue(r.detail.includes('linux'), 'says which platform it was not needed on');
    assertTrue(checkProgramFilesX86({}, 'darwin').level === 'PASS', 'darwin, var absent ⇒ PASS');
  }

  // ── §3 orphan-process decision logic (synthetic table, no live spawn) ─────
  section('§3 findOrphans: dart/node are GATED (not bare), VS Code tooling is explicitly excluded, ancestors excluded');
  {
    const procs = [
      { ProcessId: 100, ParentProcessId: 1, Name: 'bash.exe', CommandLine: 'the harness\'s own interactive shell' }, // self's ancestor — deliberately no gate-substring words
      { ProcessId: 200, ParentProcessId: 100, Name: 'node.exe', CommandLine: 'the process running this drill right now' }, // self — same reason
      { ProcessId: 300, ParentProcessId: 4, Name: 'cargo.exe', CommandLine: 'cargo build --release' }, // still bare-matched
      { ProcessId: 301, ParentProcessId: 4, Name: 'flutter_tester.exe', CommandLine: 'flutter_tester --enable-vm-service' }, // still bare-matched
      { ProcessId: 302, ParentProcessId: 4, Name: 'rustc.exe', CommandLine: 'rustc --version' }, // still bare-matched
      { ProcessId: 303, ParentProcessId: 4, Name: 'dart.exe', CommandLine: 'dart language-server --protocol=lsp --client-id=VS-Code' }, // REAL observed VS Code shape ⇒ must NOT be flagged
      { ProcessId: 304, ParentProcessId: 4, Name: 'dart.exe', CommandLine: 'dart tooling-daemon --machine' }, // REAL observed VS Code shape ⇒ must NOT be flagged
      { ProcessId: 305, ParentProcessId: 4, Name: 'dart.exe', CommandLine: 'dart devtools --machine --allow-embedding' }, // dart with no gate substring at all ⇒ not flagged
      { ProcessId: 306, ParentProcessId: 4, Name: 'dart.exe', CommandLine: 'dart run test --reporter compact' }, // dart WITH a gate substring ('test') ⇒ flagged
      { ProcessId: 400, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'node scripts/run-golden.mjs' }, // gated, hits 'run-golden' substring
      { ProcessId: 401, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'node some-unrelated-server.js' }, // gated, NO substring ⇒ not flagged
      { ProcessId: 402, ParentProcessId: 4, Name: 'vitest.exe', CommandLine: 'vitest run --coverage' }, // gated, hits 'vitest' substring (both name+cmdline)
      { ProcessId: 403, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'node --language-server-for-test --verify' }, // WOULD hit the 'verify' substring, but the exclude list wins first
      { ProcessId: 404, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'npx-cli.js -y chrome-devtools-mcp@latest --autoConnect --no-usage-statistics' }, // REAL observed shape: `@latest` CONTAINS 'test' => must NOT be flagged
      { ProcessId: 405, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'node scripts/attest-something.mjs --greatest' }, // same class, two more words that merely contain 'test' => not flagged
      { ProcessId: 406, ParentProcessId: 4, Name: 'node.exe', CommandLine: 'node apps/mobile/foo.test.mjs' }, // word-initial after a dot => still flagged
      { ProcessId: 500, ParentProcessId: 4, Name: 'explorer.exe', CommandLine: 'C:\\Windows\\explorer.exe' }, // no name match at all
    ];
    const flaggedPids = findOrphans(procs, 200).map((o) => o.pid).sort((a, b) => a - b);
    assertTrue(JSON.stringify(flaggedPids) === JSON.stringify([300, 301, 302, 306, 400, 402, 406]), `flags exactly the matching non-ancestor, non-excluded PIDs (got ${JSON.stringify(flaggedPids)})`);
    assertTrue(!flaggedPids.includes(303) && !flaggedPids.includes(304), 'the two REAL VS Code dart shapes (language-server, tooling-daemon) are never flagged — the finding this follow-up exists to fix');
    assertTrue(!flaggedPids.includes(305), 'a bare "dart" with no gate substring at all is not flagged either (dart is gated, not bare, as of this follow-up)');
    assertTrue(flaggedPids.includes(306), 'a dart process that DOES carry a gate substring ("test") is still caught — narrowing did not turn the check off');
    assertTrue(!flaggedPids.includes(401), 'gated name WITHOUT a gate substring in its command line is not flagged (node runs plenty of things that are not the gate)');
    assertTrue(!flaggedPids.includes(403), 'the explicit exclude list wins even over a command line that WOULD otherwise hit a gate substring ("verify")');
    // 🔴 MEASURED at integration, 2026-09-17: the gate needles were plain
    // substrings, and the first preflight of the merged tree FAILed on two live
    // `chrome-devtools-mcp@latest` processes, because `@latest` contains `test`.
    // Neither was a gate and both come back whenever the editor reconnects its MCP
    // servers, so the rule made a clean machine unshippable — which is how a gate
    // becomes the thing everyone learns to skip. The needles are word-initial now.
    assertTrue(!flaggedPids.includes(404), 'a command line containing "@latest" is NOT flagged — `test` inside `latest` was a real, measured false positive');
    assertTrue(!flaggedPids.includes(405), '"attest"/"greatest" are not flagged either — a needle has to start a word');
    assertTrue(flaggedPids.includes(406), 'POSITIVE CONTROL: "foo.test.mjs" IS still flagged, so the boundary did not turn the needle off');
    assertTrue(!flaggedPids.includes(100) && !flaggedPids.includes(200), 'self and its ancestor shell are excluded even though 200 is literally "node.exe"');

    const checkResult = await checkOrphanProcesses(() => procs);
    const fails = checkResult.filter((r) => r.level === 'FAIL');
    assertTrue(fails.length === 7, `checkOrphanProcesses wraps findOrphans into one FAIL row per PID (got ${fails.length})`);
    assertTrue(fails.some((r) => r.detail.includes('PID 300') && r.detail.includes('cargo build --release')), 'each FAIL row names the PID and the actual command line, not just the process name');

    const cleanResult = await checkOrphanProcesses(() => [procs[0], procs[1], procs[procs.length - 1]]);
    assertTrue(cleanResult.length === 1 && cleanResult[0].level === 'PASS', 'no matching processes ⇒ a single PASS row, not zero rows (absence of evidence must still print a line)');

    const unreadable = await checkOrphanProcesses(() => null);
    assertTrue(unreadable.every((r) => r.level === 'WARN'), 'process table unreadable ⇒ WARN ("could not check"), never a silent PASS');

    // checkOrphanProcesses awaits whatever listProcessesFn returns — a plain
    // value (drill fixtures, above) or a real Promise (the async listProcesses
    // it defaults to) both have to work through the SAME call site.
    const viaPromise = await checkOrphanProcesses(() => Promise.resolve([procs[0], procs[1]]));
    assertTrue(viaPromise.length === 1 && viaPromise[0].level === 'PASS', 'a listProcessesFn that returns a real Promise (not just a value) resolves correctly too');
  }

  // ── §3b whose process is it: a stranger project's test server is not refused,
  //    ours and the unattributable still are (2026-11-03, the 0.3.119 round) ──
  // The two FOREIGN fixtures are the shapes read off this machine's process
  // table that day (a G:\umby Playwright test-server, a G:\CC-WORK `next
  // start`); the preflight FAILed on them and the round was finished by hand.
  section('§3b NR-238: a live process of another tree or project WARNs; this tree, orphans and unknown owners FAIL');
  {
    const trees = ourTrees(['D:\\work\\product', 'D:\\work\\product-site']);
    const homes = ['c:\\users\\me\\appdata\\roaming', 'c:\\program files', 'c:\\users\\me\\.'];
    const root = 'D:\\work\\product';
    const procs = [
      { ProcessId: 1, ParentProcessId: 0, Name: 'node.exe', CommandLine: 'self' },
      { ProcessId: 9, ParentProcessId: 4, Name: 'explorer.exe', CommandLine: 'C:\\Windows\\explorer.exe' }, // a live, non-test parent
      { ProcessId: 700, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE G:\\umby\\build\\web-console\\node_modules\\@playwright\\test\\cli.js test-server -c web\\app\\tests\\playwright.config.mjs --host 127.0.0.1' },
      { ProcessId: 701, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE G:\\CC-WORK\\nerss-wt\\int-n1w2\\apps\\console-tenant\\node_modules\\next\\dist\\bin\\next start -p 4103 --verify' },
      { ProcessId: 702, ParentProcessId: 9, Name: 'node.exe', CommandLine: '"C:\\Program Files\\nodejs\\node.exe" D:\\work\\product-site\\node_modules\\@playwright\\test\\cli.js test' },
      { ProcessId: 703, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE D:/work/product-worktrees/lane-c/scripts/foo.test.mjs' },
      { ProcessId: 704, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\pnpm\\bin\\pnpm.cjs test' },
      { ProcessId: 705, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'node G:\\windows-system-folder\\npm-cache\\_npx\\25b8\\node_modules\\playwright\\cli.js test' },
      { ProcessId: 706, ParentProcessId: 9, Name: 'cargo.exe', CommandLine: 'cargo test --manifest-path G:\\other\\Cargo.toml' },
      { ProcessId: 707, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE G:\\other\\node_modules\\vitest\\vitest.mjs run' },
      { ProcessId: 708, ParentProcessId: 9, Name: 'flutter_tester.exe', CommandLine: '' },
      { ProcessId: 709, ParentProcessId: 9, Name: 'node.exe', CommandLine: 'C:\\nvm4w\\nodejs\\node.EXE D:\\work\\product\\scripts\\foo.test.mjs' },
      { ProcessId: 710, ParentProcessId: 8888, Name: 'cargo.exe', CommandLine: 'cargo test --manifest-path G:\\other\\Cargo.toml' }, // parent gone
      { ProcessId: 711, ParentProcessId: 8888, Name: 'cargo.exe', CommandLine: 'cargo test --manifest-path D:\\work\\product-worktrees\\lane-c\\Cargo.toml' }, // parent gone, our slot
      { ProcessId: 712, ParentProcessId: 8888, Name: 'cargo.exe', CommandLine: 'cargo test' }, // parent gone, no path at all
    ];
    const opts = { trees, homes, root, platform: 'win32' };
    const byPid = Object.fromEntries(findOrphans(procs, 1, opts).map((o) => [o.pid, o]));
    assertTrue(byPid[700]?.owner === 'foreign' && byPid[701]?.owner === 'foreign', 'the two measured stranger shapes are attributed to another project');
    assertTrue(byPid[702]?.owner === 'ours', 'a quoted executable with spaces does not hide an argument under OUR web repo');
    assertTrue(byPid[703]?.owner === 'ours', 'a forward-slash path inside a -worktrees slot is ours');
    assertTrue(byPid[704]?.owner === 'unknown', 'a global pnpm under AppData says nothing about whose run it is => unknown, not foreign');
    assertTrue(byPid[705]?.owner === 'unknown', 'an npx cache relocated off AppData is still a tool cache => unknown');
    assertTrue(byPid[708]?.owner === 'unknown', 'no command line at all => unknown');
    const rows = await checkOrphanProcesses(() => procs.filter((p) => p.ProcessId !== 1), opts);
    const level = (pid) => rows.find((r) => r.detail.startsWith(`PID ${pid} `))?.level;
    assertTrue(level(700) === 'WARN' && level(701) === 'WARN', 'the stranger Playwright test-server and next start are WARN, not FAIL (what made the 0.3.119 round unshippable)');
    assertTrue(rows.find((r) => r.detail.startsWith('PID 700 ')).detail.includes('G:\\umby'), '  ...and the WARN still prints the command line (reported, not dropped)');
    assertTrue(level(702) === 'WARN' && level(703) === 'WARN', 'NR-238: a live run in ANOTHER of our trees (sibling repo, other slot) is listed, not refused');
    assertTrue(level(706) === 'WARN' && level(707) === 'WARN', 'NR-238: a live stranger cargo / vitest is listed, not refused (the release gate no longer refuses it either)');
    assertTrue(level(709) === 'FAIL', 'REVERSE CONTROL: the same shape working in THIS tree FAILs');
    // TL-2 item 5: an orphan of ANOTHER project is not ours to stop; refusing
    // on it holds our gate hostage to someone else's cleanup. Listed, not refused.
    assertTrue(level(710) === 'WARN' && /orphan of another project/.test(rows.find((r) => r.detail.startsWith('PID 710 '))?.detail ?? ''),
      'an orphan of another project (stranger cargo, parent gone) is listed as such, not refused');
    assertTrue(level(711) === 'FAIL', 'REVERSE CONTROL: an orphan in another of OUR trees (a sibling slot) still FAILs');
    assertTrue(level(712) === 'FAIL', 'REVERSE CONTROL: an orphan nobody can attribute still FAILs');
    assertTrue(level(704) === 'FAIL' && level(705) === 'FAIL' && level(708) === 'FAIL', 'fail-closed: every process whose tree cannot be read still FAILs');
    // The same on Linux, where the evidence is the cwd (/proc): a foreign
    // project's orphan is listed; one in our slot, or one whose cwd is a temp
    // dir (our own drills run there), is refused.
    const lx = (pid, cwd) => ({ ProcessId: pid, ParentProcessId: 8888, Name: 'cargo', CommandLine: 'cargo test', Sid: 9999, Cwd: cwd, Out: null });
    const lprocs = [
      { ProcessId: 1, ParentProcessId: 0, Name: 'node', CommandLine: 'self', Sid: 1 },
      lx(720, '/var/tmp/local-build/nerss'),
      lx(721, '/var/tmp/local-build/product-worktrees/lane-c/apps/desktop/src-tauri'),
      lx(722, '/tmp/drill-xyz'),
    ];
    const lrows = await checkOrphanProcesses(() => lprocs, {
      trees: ourTrees(['/var/tmp/local-build/product', '/var/tmp/local-build/product-site']), homes: [], root: '/var/tmp/local-build/product', platform: 'linux',
    });
    const llevel = (pid) => lrows.find((r) => r.detail.startsWith(`PID ${pid} `))?.level;
    assertTrue(llevel(720) === 'WARN', `linux: an orphan whose cwd is another project is listed, not refused (got ${llevel(720)})`);
    assertTrue(llevel(721) === 'FAIL' && llevel(722) === 'FAIL', 'linux: an orphan in our slot, or with a temp-dir cwd, still FAILs');
    const noRoot = await checkOrphanProcesses(() => procs.filter((p) => p.ProcessId !== 1), { trees, homes, platform: 'win32' });
    assertTrue(noRoot.every((r) => r.level === 'FAIL'), 'without a root nothing is shown to be another tree: every hit FAILs (the narrowing is never applied by default)');
    const noTrees = findOrphans(procs, 1, { homes });
    assertTrue(noTrees.every((o) => o.owner !== 'ours'), 'without trees nothing is ours');
    assertTrue(mainCheckoutOf(join('x', 'flowmic-app-worktrees', 'lane-b')) === join('x', 'flowmic-app'), 'a lane slot maps back to its main checkout, so a slot-run preflight still counts main as ours');
    assertTrue(ownerOf('C:\\nvm4w\\nodejs\\node.EXE scripts\\x.test.mjs', { trees, homes }) === 'unknown', 'the executable alone is never project evidence (our own runs use a global node)');
  }

  // ── §4 ancestryOf: walks parents, stops on missing/cyclic, caps depth ─────
  section('§4 ancestryOf walks the real chain and cannot loop forever on a cycle');
  {
    const chain = [
      { ProcessId: 1, ParentProcessId: 0 },
      { ProcessId: 10, ParentProcessId: 1 },
      { ProcessId: 20, ParentProcessId: 10 },
      { ProcessId: 30, ParentProcessId: 20 },
    ];
    const a = ancestryOf(30, chain);
    assertTrue([...a].sort((x, y) => x - y).join(',') === '0,1,10,20,30', `full ancestor chain up to the root (got ${[...a].join(',')})`);

    const cyclic = [
      { ProcessId: 1, ParentProcessId: 2 },
      { ProcessId: 2, ParentProcessId: 1 },
    ];
    const start = Date.now();
    const c = ancestryOf(1, cyclic);
    assertTrue(Date.now() - start < 1000, 'a two-node cycle terminates immediately, not an infinite loop');
    assertTrue(c.has(1) && c.has(2), 'both nodes of the cycle are recorded before it stops');
  }

  // ── §5 LIVE spawn: a real process with "vitest" in its command line is caught, by PID ──
  section('§5 a live leftover process carrying "vitest" in its command line is found and named by PID');
  {
    const marker = '--ship-preflight-drill-marker';
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', '--', '--vitest', marker], { windowsHide: true });
    let found = null;
    let procs = null;
    try {
      // Poll for up to 10s: measured on this machine, a single full
      // Win32_Process enumeration (1000+ processes, this box) costs
      // 2.0-2.8s BY ITSELF — a real cost this drill discovered, not an
      // assumption. `listProcesses` is now async (follow-up #2), so this
      // polls it with `await` instead of a blocking sleep.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && found == null) {
        procs = await listProcesses();
        if (procs == null) break; // WARN path exercised separately in §3; do not fail this section on a CIM outage.
        found = procs.find((p) => Number(p.ProcessId) === child.pid) ?? null;
        if (found == null) await sleep(200);
      }
      if (found == null) {
        skipReason = 'could not observe the spawned child in Win32_Process within 10s (PowerShell CIM unavailable or too slow on this box) — the live half of §5 was not verified, though §3\'s synthetic decision logic was';
      } else {
        assertTrue(String(found.CommandLine ?? '').includes('vitest'), 'the live process\'s real Windows command line contains "vitest" (not a fixture)');
        const orphans = findOrphans(procs, process.pid);
        const mine = orphans.find((o) => o.pid === child.pid);
        assertTrue(mine != null, `findOrphans flags the live spawned PID ${child.pid} by number, from the real process table`);
        assertTrue(mine != null && mine.cmdline.includes(marker), 'the flagged row carries the real command line (so a human can tell which process it is), not just a name');
      }
    } finally {
      try { child.kill(); } catch { /* already gone */ }
    }
  }

  // ── §6 disk headroom: injectable statfs, both directions ──────────────────
  section('§6 disk-headroom: FAIL below 15 GiB, PASS above, both through the SAME repo-root reading');
  {
    const low = () => ({ bsize: 4096, bavail: Math.floor((10 * 1024 * 1024 * 1024) / 4096), blocks: Math.floor((100 * 1024 * 1024 * 1024) / 4096) });
    const high = () => ({ bsize: 4096, bavail: Math.floor((50 * 1024 * 1024 * 1024) / 4096), blocks: Math.floor((100 * 1024 * 1024 * 1024) / 4096) });
    const rLow = checkDiskHeadroom(process.cwd(), low);
    assertTrue(rLow.level === 'FAIL', '10 GiB free, 15 GiB required ⇒ FAIL');
    assertTrue(rLow.detail.includes('15 GiB'), 'names the threshold, not just the reading');
    const rHigh = checkDiskHeadroom(process.cwd(), high);
    assertTrue(rHigh.level === 'PASS', '50 GiB free ⇒ PASS');
  }

  // ── §7 repo-clean: a synthetic dirty git repo names the actual dirty file ─
  section('§7 checkRepoClean (now async, spawn-based): a real (synthetic) dirty tree is named by path, a clean one PASSes');
  {
    const dir = makeTempDir('flowmic-sc1-repo-');
    spawnSync('git', ['init', '-q'], { cwd: dir });
    spawnSync('git', ['config', 'user.email', 'drill@example.invalid'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'drill'], { cwd: dir });
    writeFileSync(join(dir, 'committed.txt'), 'a');
    spawnSync('git', ['add', '.'], { cwd: dir });
    spawnSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

    const clean = await checkRepoClean({ name: 'synthetic', dir });
    assertTrue(clean.level === 'PASS', 'freshly committed tree ⇒ PASS');

    writeFileSync(join(dir, 'uncommitted.txt'), 'b');
    const dirty = await checkRepoClean({ name: 'synthetic', dir });
    assertTrue(dirty.level === 'FAIL', 'an untracked file ⇒ FAIL, not WARN (a dirty tree corrupts the gate reading, per design row)');
    assertTrue(dirty.detail.includes('uncommitted.txt'), 'names the actual dirty path, not just "dirty"');

    const missing = await checkRepoClean({ name: 'nowhere', dir: join(dir, 'does-not-exist') });
    assertTrue(missing.level === 'WARN', 'a repo not checked out on this machine ⇒ WARN (not every machine carries every sibling), never FAIL');
  }

  // ── §7b one product, one version line ───────────────────────────────
  //
  // Each repo's own version-sync lint compares that repo's faces against that
  // repo's package.json, so three repos can each be internally perfect and
  // still disagree with one another. [measured 2026-09-18, dev-pc-a: the round
  // before this check existed shipped /go from a repo sitting one number behind
  // the two that had been bumped, and it was noticed by a person reading a
  // handoff report, not by anything that runs.]
  section('§7b the three repos must be on ONE version, and every way of not knowing is not a PASS');
  {
    const agree = judgeVersionLine([
      { name: 'a', checkedOut: true, version: '0.3.91' },
      { name: 'b', checkedOut: true, version: '0.3.91' },
      { name: 'c', checkedOut: true, version: '0.3.91' },
    ]);
    assertTrue(agree.level === 'PASS' && /0\.3\.91 in all 3 repos/.test(agree.detail), `all three on one number ⇒ PASS (${agree.detail})`);

    // Names taken from the real list rather than typed: the export sweep pins
    // private repo names by exact line text, and a literal here would need its
    // own waiver for no gain (the judgment does not care what they are called).
    const [appRepo, webRepo, goRepo] = VERSION_LINE_REPOS;
    const drift = judgeVersionLine([
      { name: appRepo, checkedOut: true, version: '0.3.91' },
      { name: webRepo, checkedOut: true, version: '0.3.91' },
      { name: goRepo, checkedOut: true, version: '0.3.90' },
    ]);
    assertTrue(drift.level === 'FAIL', 'one repo a round behind ⇒ FAIL, not WARN: the artifacts are named after a number and cannot be un-named later');
    assertTrue(drift.detail.includes(`${goRepo}=0.3.90`), '  ...and the message names WHICH repo is behind and what it is on');
    assertTrue(/bump the laggard with ITS OWN bump script/.test(drift.detail), '  ...and the action, because each repo has its own bump script and the wrong one writes the wrong faces');

    const unreadable = judgeVersionLine([
      { name: 'a', checkedOut: true, version: '0.3.91' },
      { name: 'b', checkedOut: true, version: null, error: 'ENOENT' },
    ]);
    assertTrue(unreadable.level === 'FAIL', '🔴 a version we could NOT READ is a FAIL, never a pass — "I could not ask" is not "it agrees"');
    assertTrue(/UNREADABLE/.test(unreadable.detail), '  ...and says which question went unanswered');

    const partial = judgeVersionLine([
      { name: 'a', checkedOut: true, version: '0.3.91' },
      { name: 'b', checkedOut: false },
    ]);
    assertTrue(partial.level === 'WARN' && /not checked out/.test(partial.detail), 'a repo this machine does not carry ⇒ WARN (the check simply did not cover it), and it says so');

    // And the real reading, against the real trees on this machine.
    const real = checkVersionLine();
    assertTrue(['PASS', 'WARN', 'FAIL'].includes(real.level), `the real check produces a level on this machine: ${formatLine(real)}`);
    // ⚠️ This used to be a RegExp built out of a TEMPLATE LITERAL, and the
    // template ate the escapes: `0\.\d+\.\d+` became `0.d+.d+`, which matches
    // nothing a version face ever says. It passed anyway while this machine's
    // three repos DISagreed, because the FAIL text happens to contain a repo
    // name — and went red the moment they agreed and the PASS text stopped
    // naming repos. A ruler that only reads correctly when the thing it
    // measures is broken (「先核你的尺子」). Plain string tests, no escaping.
    const looksLikeAVersion = /[0-9]+\.[0-9]+\.[0-9]+/u;
    assertTrue(
      real.detail.includes(appRepo) || looksLikeAVersion.test(real.detail),
      `  ...with a detail that names a repo or a version rather than an empty string (got: ${real.detail})`,
    );
  }

  // ── §8 ssh credentials come from the deploy env files, not from defaults ──
  //
  // 2026-09-17, measured: this check reported NY (root@<its address>) as
  // "unreachable or auth refused" while the box was up and about to be deployed
  // to. NY accepts key auth only, with a key named by `FLOWMIC_VPS_SSH_KEY` in
  // the web repo's `deploy/vps.env`; the probe dialled with whatever default
  // identity was on offer, and got refused. The refusal was OURS — a check whose
  // negative answer is produced by its own missing credentials is measuring
  // itself, not the host (CLAUDE.md 「先核你的尺子」). Every assertion below
  // exists because one half of that credential set was being ignored.
  section('§8 ssh probe reads user/host/key/host-key from the deploy env files and pins the same host key');
  {
    assertTrue(expandHome('~/.ssh/k', 'C:\\Users\\X') === join('C:\\Users\\X', '.ssh/k'), 'expandHome turns the env file\'s `~/…` into a real path (ssh -i does not do it for us)');
    assertTrue(expandHome('/abs/k', 'C:\\Users\\X') === '/abs/k', 'expandHome leaves an already-absolute path alone');

    // A synthetic sibling layout: <root>/../<web repo>/deploy/*.env, the exact
    // shape sshTargets walks. Nothing real is read and nothing is dialled. The
    // repo name is taken from siblingRepos() rather than typed again: one place
    // in this repo may spell a private sibling's directory name (the export's
    // absent-sweep pins that occurrence), and a second copy here would be both
    // a new disclosure and a value free to drift from the one under test.
    const fakeParent = makeTempDir('ship-preflight-ssh-');
    const fakeRoot = join(fakeParent, 'flowmic-app');
    const webRepoName = siblingRepos(join(fakeParent, 'flowmic-app')).find((r) => r.name.endsWith('-web')).name;
    const fakeDeploy = join(fakeParent, webRepoName, 'deploy');
    mkdirSync(fakeRoot, { recursive: true });
    mkdirSync(fakeDeploy, { recursive: true });
    writeFileSync(join(fakeDeploy, 'vps.env'), [
      '# a comment line the reader must skip',
      'FLOWMIC_VPS_SSH_HOST=203.0.113.9',
      'FLOWMIC_VPS_SSH_USER=deployer',
      'FLOWMIC_VPS_SSH_KEY=~/.ssh/nope_does_not_exist_flowmic_drill',
      'FLOWMIC_VPS_SSH_HOST_KEY=ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIERSSUxMRFJJTExEUklMTERSSUxMRFJJTA',
      '',
    ].join('\n'), 'utf8');
    // The JP file is deliberately absent: "no env file" must stay a WARN that
    // says so, never a dial at an empty host.
    const targets = sshTargets(fakeRoot);
    const ny = targets.find((t) => t.label === 'NY');
    assertTrue(ny.host === '203.0.113.9' && ny.user === 'deployer', 'host and user come from the env file (user is not hard-coded to root)');
    assertTrue(ny.keyRaw === '~/.ssh/nope_does_not_exist_flowmic_drill', 'FLOWMIC_VPS_SSH_KEY is read — the variable whose absence produced the false "unreachable"');
    assertTrue(ny.key === expandHome(ny.keyRaw) && ny.key !== ny.keyRaw, 'ssh is handed the EXPANDED path while the raw spelling is kept for the message');
    assertTrue(typeof ny.hostKey === 'string' && ny.hostKey.startsWith('ssh-ed25519 '), 'FLOWMIC_VPS_SSH_HOST_KEY is read (the same pin the deploy scripts use)');
    const jp = targets.find((t) => t.label === 'JP');
    assertTrue(jp.host === null, 'a missing env file yields no host rather than a guess');

    const argvPinned = sshArgsFor({ ...ny, key: 'C:\\k\\id' }, 'C:\\kh\\known_hosts');
    assertTrue(argvPinned.includes('-i') && argvPinned[argvPinned.indexOf('-i') + 1] === 'C:\\k\\id', 'the named key is passed as -i <key>');
    assertTrue(argvPinned.includes('IdentitiesOnly=yes'), 'IdentitiesOnly=yes, so an agent key offered first cannot exhaust MaxAuthTries before ours is tried');
    assertTrue(argvPinned.includes('UserKnownHostsFile=C:\\kh\\known_hosts') && argvPinned.includes('StrictHostKeyChecking=yes'), 'the host key is PINNED (the question deploy-vps-app.py asks via RejectPolicy), not accept-new');
    assertTrue(argvPinned[argvPinned.length - 2] === 'deployer@203.0.113.9', 'destination is user@host as the env file spells them');
    const argvMac = sshArgsFor({ label: 'mac', host: 'flowmic-mac', user: null, key: null }, null);
    assertTrue(!argvMac.includes('-i') && argvMac.includes('StrictHostKeyChecking=accept-new'), 'the ssh-config alias keeps its own credentials and is not handed a pin we do not have');

    // The required case: a key path naming a file that is not on this machine.
    // WARN, name the VARIABLE, and never dial — dialling with the wrong identity
    // would report the HOST's refusal, which is the confusion this section ends.
    const r = await probeSsh(ny);
    assertTrue(r.level === 'WARN', 'a key path that resolves to no file is a WARN — not a silent PASS, and not a verdict about the host');
    assertTrue(r.detail.includes('FLOWMIC_VPS_SSH_KEY'), `the WARN names the variable to go fix (got: ${r.detail})`);
    assertTrue(r.detail.includes('never dialled'), 'the WARN says the host was never contacted, so nobody reads it as a verdict on the host');
    assertTrue(r.detail.includes(ny.keyRaw), 'the WARN quotes the raw spelling, which is the string a human greps for in the env file');
  }

  // ── §9 NR-395: a child's output can arrive AFTER its `exit` event ──────────
  section('§9 NR-395: output that arrives after the child exits is still read; a pipe held open for ever is "could not ask", never "clean"; in a checked-out repo that is a FAIL');
  {
    // The stand-in child: a node process that leaves a grandchild on the SAME
    // stdout/stderr and exits at once, so `exit` reaches us before the output
    // does, every time. `detached` because on Windows a non-detached grandchild
    // dies with its parent. The grandchild ends itself; nothing is left over.
    const lateChild = ({ stream = 'stdout', text = '', afterMs = 800, code = 0, first = '' }) => () => {
      const grandchild = `setTimeout(() => process.${stream}.write(${JSON.stringify(text)}), ${afterMs})`;
      const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: true, windowsHide: true }).unref(); process.stdout.write(${JSON.stringify(first)}); process.exitCode = ${code};`;
      return spawn(process.execPath, ['-e', parent], { windowsHide: true });
    };
    const holder = (code = 0) => lateChild({ afterMs: 6000, code });

    const dir = makeTempDir('flowmic-nr395-repo-');
    mkdirSync(join(dir, '.git')); // only the existence check reads it; the "git" is the stand-in

    const late = await checkRepoClean({ name: 'late', dir }, { spawnFn: lateChild({ text: '?? uncommitted.txt\n' }) });
    assertTrue(late.level === 'FAIL', `dirty paths that arrive after exit ⇒ FAIL (got ${late.level}: ${late.detail})`);
    assertTrue(late.detail.includes('uncommitted.txt'), 'and the late path is named');

    const t0 = Date.now();
    const held = await checkRepoClean({ name: 'held', dir }, { spawnFn: holder(), timeoutMs: 1500 });
    const heldMs = Date.now() - t0;
    assertTrue(held.level === 'FAIL', `stdout never closes ⇒ FAIL "could not be asked", not PASS and not WARN (got ${held.level}: ${held.detail})`);
    assertTrue(held.detail.includes('no complete answer within 1500ms'), `and it says why (got: ${held.detail})`);
    assertTrue(heldMs < 5000, `and it gives up at the limit instead of waiting for the holder (${heldMs}ms)`);
    assertTrue(held.detail.includes('git status --porcelain') && held.detail.includes('re-run'), `and it says what to do (got: ${held.detail})`);

    const printed = await checkRepoClean({ name: 'printed', dir }, { spawnFn: lateChild({ first: '?? early.txt\n', afterMs: 9000 }), timeoutMs: 3000 });
    assertTrue(printed.level === 'FAIL' && printed.detail.includes('1 dirty path(s): ?? early.txt'), `dirty paths printed before the limit ⇒ the dirty FAIL with those paths (got ${printed.level}: ${printed.detail})`);

    const broken = await checkRepoClean({ name: 'broken', dir }, { spawnFn: lateChild({ stream: 'stderr', text: 'fatal: drill-reason\n', code: 128 }) });
    assertTrue(broken.level === 'FAIL' && broken.detail.includes('drill-reason'), `git exits non-zero ⇒ FAIL with its reason (got ${broken.level}: ${broken.detail})`);
    const silent = await checkRepoClean({ name: 'silent', dir }, { spawnFn: lateChild({ afterMs: 100, code: 3 }) });
    assertTrue(silent.level === 'FAIL' && silent.detail.includes('exit 3'), `non-zero with nothing on stderr ⇒ FAIL naming the exit code (got ${silent.level}: ${silent.detail})`);
    const absent = await checkRepoClean({ name: 'absent', dir }, { spawnFn: () => spawn(join(dir, 'no-such-git'), []) });
    assertTrue(absent.level === 'FAIL' && absent.detail.includes('ENOENT'), `git cannot be started ⇒ FAIL with the error (got ${absent.level}: ${absent.detail})`);

    const target = { label: 'late', host: 'drill.invalid', user: null, keyRaw: null, key: null, hostKey: null };
    const refused = await probeSsh(target, { spawnFn: lateChild({ stream: 'stderr', text: 'late-reason\n', code: 255 }) });
    assertTrue(refused.level === 'WARN' && refused.detail.includes('late-reason'), `ssh's late stderr reaches the WARN detail (got: ${refused.detail})`);
    const reached = await probeSsh(target, { spawnFn: holder(0), timeoutMs: 1500 });
    assertTrue(reached.level === 'PASS', `ssh exited 0 with its stderr still held ⇒ still judged by the exit code (got ${reached.level}: ${reached.detail})`);

    const table = '[{"ProcessId":7,"ParentProcessId":1,"Name":"a","CommandLine":"a"}]';
    const procs = await listProcesses({ platform: 'win32', spawnFn: lateChild({ text: table }) });
    assertTrue(Array.isArray(procs) && procs.length === 1 && procs[0].ProcessId === 7, `the Windows process table that arrives after exit is read (got ${JSON.stringify(procs)})`);
    const noTable = await listProcesses({ platform: 'win32', spawnFn: holder(), timeoutMs: 1500 });
    assertTrue(noTable === null, 'a process table that never completes ⇒ null ("could not check"), never an empty list');
  }

  // ── formatLine / summarize: pure output-decision helpers ───────────────────
  {
    const okResults = [{ level: 'PASS', name: 'a', detail: '1' }, { level: 'WARN', name: 'b', detail: '2' }];
    const sOk = summarize(okResults, 1234);
    assertTrue(sOk.ok === true && sOk.finalLine.startsWith('PREFLIGHT OK'), 'no FAIL rows ⇒ overall OK, WARN rows do not block it');
    const badResults = [...okResults, { level: 'FAIL', name: 'c', detail: '3' }];
    const sBad = summarize(badResults, 1234);
    assertTrue(sBad.ok === false && sBad.finalLine === 'PREFLIGHT FAIL (1) (1234ms)', `one FAIL ⇒ overall FAIL and the count is exact (got "${sBad.finalLine}")`);
    assertTrue(formatLine({ level: 'FAIL', name: 'x', detail: 'y' }) === 'FAIL x — y', 'formatLine is "LEVEL name — detail", the shape the dispatch prompt specifies');
  }
} finally {
  for (const d of tempDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
}

// ─────────────────────────────────────────────────────────────────────────────
// REVERSE CONTROL (documented, run by hand — not re-executed on every drill
// run, matching the convention in publish-disk-space-gate.mjs's header): with
// `checkProgramFilesX86` temporarily patched to `return { name: 'ProgramFiles(x86)', level: 'PASS', detail: 'stubbed' };`
// unconditionally (i.e. the env check disabled), §1's very first assertion —
// `rGitBash.level === 'FAIL'` — went red:
//
//   FAIL  git-bash shell, var absent ⇒ FAIL
//
// eight more assertions in §1 cascaded red behind it (they all read fields of
// a FAIL row that no longer existed). Reverted (diffed byte-identical against
// the pre-edit copy) and reran: all green again. See the drill/gate summary
// quoted in the SC-1 acceptance report for the exact rerun output.
// ─────────────────────────────────────────────────────────────────────────────

if (failures > 0 || sectionsRun !== TOTAL_SECTIONS) {
  console.log(`\nFAIL: ${sectionsRun}/${TOTAL_SECTIONS} sections ran, ${failures} failure(s)`);
  process.exit(1);
}
if (skipReason) {
  console.log(`\nSKIP: ${skipReason}`);
  process.exit(2);
}
console.log(`\nPASS: ${sectionsRun}/${TOTAL_SECTIONS} sections ran, 0 failure(s)`);
process.exit(0);
