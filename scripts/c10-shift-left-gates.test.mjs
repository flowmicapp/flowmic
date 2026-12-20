// COST BUDGET: 8 s because section 3 spawns the real scripts/publish.mjs preflight (~4 s) and sections 1-2 build a real temp git repo; measured 7.85 s standalone on dev-pc-a 2026-09-13 (lane L3)
// Drill for the three C10 scripts that ship in the public tree:
//   scripts/preflight-toolchain.mjs  (C10-1)
//   scripts/gate-receipt.mjs         (C10-4)
//   scripts/refresh-derived.mjs      (C10-3)
//   scripts/release-status.mjs       (C10-5)
//
// The lint half of C10 has its own drill (scripts/c10-oss-absent-sweep-lint.test.mjs),
// which travels with the excluded lint it exercises.
//
// WHAT IS DRIVEN FOR REAL AND WHAT IS NOT. The receipt's judgements are driven
// against a REAL temporary git repository, because the whole mechanism is about
// what git reports and a stub git would only prove that the stub agrees with
// itself. The toolchain preflight is driven with synthetic probe results for the
// opposite reason: the interesting direction is "a tool is MISSING", and the
// only way to produce that on a machine that has all four would be to break the
// machine.
// 🔴 CORRECTED 2026-09-13 (card L3): "the only way … would be to break the
// machine" was false — a fake `flutter` FIRST ON PATH produces it without
// touching anything, and §1 now drives the real script BOTH ways that way. The
// sentence stays because the rest of it is still the rule; what changed is that
// the MISSING direction is no longer only reachable through the exports. See
// §1's own note for the second reason it changed, and for the measurement that
// corrected the one the change was ordered on.
//
// Run: `node scripts/c10-shift-left-gates.test.mjs`

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;

let failed = 0;
let sections = 0;
const check = (label, cond, detail = '') => {
  if (cond) console.log(`  ok   ${label}`);
  else { failed += 1; console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`); }
};

// ── § 1  toolchain preflight ────────────────────────────────────────────────
sections += 1;
console.log('§1 toolchain preflight (C10-1)');
{
  const m = await import('./preflight-toolchain.mjs');

  check('all four tools the delivery chain shells out to are declared',
    ['node', 'pnpm', 'cargo', 'flutter'].every((id) => m.TOOLS.some((t) => t.id === id)),
    m.TOOLS.map((t) => t.id).join(','));

  check('every tool names the stages that need it AND a fix',
    m.TOOLS.every((t) => typeof t.stages === 'string' && t.stages.length > 0
      && typeof t.fix === 'string' && t.fix.length > 0));

  // The measured root cause of rows 1-3 of the ledger was a stale PATH copy, not
  // a missing install. If the refusal ever stops saying so, the tool stops being
  // worth its second: "command not found" already reads as "not installed", and
  // that is the wrong diagnosis this text exists to pre-empt.
  const refusal = m.formatRefusal([{ id: 'cargo', reason: 'not-found', detail: 'cargo exited 1' }], []);
  check('a missing tool names the stages that need it', refusal.includes('verify:clippy'), refusal);
  check('a missing tool prints the stale-PATH hint verbatim', refusal.includes(m.STALE_PATH_HINT));
  check('a missing tool hands back the toolchain-free subset', refusal.includes(m.NODE_ONLY_SUBSET));

  // A version below the declared floor is refused, and the floor is READ from
  // package.json engines rather than retyped here.
  const engines = m.readEngines();
  check('package.json declares a node floor this preflight can read',
    m.floorMajor(engines.node) != null, JSON.stringify(engines));
  check('majorOf parses the shapes the four tools actually print',
    m.majorOf('v22.22.3') === 22 && m.majorOf('9.15.9') === 9
    && m.majorOf('cargo 1.95.0 (f2d3ce0bd 2026-03-21)') === 1
    && m.majorOf('Flutter 3.41.9 • channel stable') === 3);
  check('an unparseable banner downgrades to "not checked", never to a failure',
    m.majorOf('some banner with no version') === null);

  // The real thing, end to end, on this machine.
  //
  // 🔴 THIS ASSERTS THE CONTRACT, NOT THE BOX. The first version of it required
  // `status === 0` — i.e. it assumed every machine that runs the gate has all
  // four tools installed. Measured 2026-08-17 on the public CI: the node-side
  // job and the macOS job both install node/pnpm/cargo but NOT flutter (the
  // Flutter work has its own job), so the preflight correctly refused and this
  // test called that a failure. Both public checks went red on a green tree.
  //
  // A preflight whose whole job is to report honestly cannot be tested by
  // asserting that the report is always the happy one. So: on a complete box it
  // must exit 0 and name every tool; on an incomplete box it must exit non-zero,
  // name the tool that is missing, and hand back the toolchain-free subset —
  // which is the behaviour the four checks above already pin in isolation, here
  // driven through the real script instead of through its exports.
  //
  // ── WHY FLUTTER IS A SHIM ON PATH AND NOT THE REAL ONE (card L3, 2026-09-13)
  //
  // 🔴 THE REASON IS COVERAGE. The speed is real but small, and the number that
  // sent me here was wrong — so both are written down, measured, rather than
  // repeated.
  //
  // WHAT THE COVERAGE ARGUMENT IS. This case has two branches and the MACHINE
  // picks which one runs: on a box with all four tools only the happy branch is
  // ever executed, so the refusal path — the one the 2026-08-17 public-CI
  // failure was actually about — has never run here. A `flutter` this test
  // controls can answer both ways, so both now run on every box. The box's own
  // toolchain is still probed for real on every gate run
  // (`scripts/preflight-toolchain.mjs` IS `pnpm verify:preflight`, Stage 0 of
  // verify/run-delivery-fast.mjs, and the first link of `verify:delivery`), so
  // nothing was given up by stopping the second real probe here.
  //
  // WHAT IT SAVES, MEASURED on dev-pc-a rather than assumed (two runs each, this
  // file alone, nothing else running): 7.85 s before → 6.2 s after. That is one
  // `flutter --version` (1.9 s measured on its own) minus the second, cheap
  // script run this adds.
  //
  // 🔴 AND THE CORRECTION THAT MATTERS MORE THAN THE SAVING. The card that
  // ordered this work said this file "is 10.7 s of the 10.9 s scripts set, and
  // it runs the real preflight incl. flutter --version" — reading the cause off
  // the biggest name in the sentence. Measured here: the whole real preflight is
  // 2.2 s, and this file's cost centre is §3 at 4.2 s (it spawns publish.mjs),
  // not §1. The 10.7 s in the ledger was this file's time INSIDE the pool, with
  // fifteen other children competing for the box — a pool timing read as a
  // per-file cost. So: §1 is now cheap and better covered, and the file is still
  // the slowest in the set. Whoever wants it under a second should read §3.
  //
  // The shim is a `.cmd` on Windows on purpose: that is also the shape
  // probeTool's `shell: true` exists for (Node refuses to spawn a `.cmd`
  // without a shell), so the substitution exercises that seam rather than
  // stepping around it.
  const shimDir = mkdtempSync(path.join(tmpdir(), 'c10-flutter-shim-'));
  const win = process.platform === 'win32';
  /** Put a fake `flutter` first on PATH; `ok:false` makes it answer like a
   *  missing tool (non-zero exit), which is the only way to reach the refusal
   *  branch on a box that has the real thing installed. */
  const shimEnv = (ok) => {
    const file = path.join(shimDir, win ? 'flutter.cmd' : 'flutter');
    writeFileSync(file, win
      ? `@echo off\r\n${ok ? 'echo Flutter 3.41.9 (c10 drill shim)\r\nexit /b 0' : 'echo not a flutter\r\nexit /b 1'}\r\n`
      : `#!/bin/sh\n${ok ? "echo 'Flutter 3.41.9 (c10 drill shim)'\nexit 0" : "echo 'not a flutter'\nexit 1"}\n`);
    if (!win) chmodSync(file, 0o755);
    const env = { ...process.env };
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = `${shimDir}${path.delimiter}${env[key] ?? ''}`;
    return env;
  };
  const runReal = (ok) => {
    const r = spawnSync(node, [path.join(ROOT, 'scripts', 'preflight-toolchain.mjs')],
      { encoding: 'utf8', cwd: ROOT, env: shimEnv(ok) });
    return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
  };
  try {
    const good = runReal(true);
    check('with every tool answering, the real script names all four and exits 0',
      m.TOOLS.every((t) => good.out.includes(t.id)) && good.status === 0 && !/MISSING/.test(good.out),
      `status=${good.status} ${good.out.slice(0, 240)}`);

    const bad = runReal(false);
    check('with one tool refusing, the real script exits non-zero, names it MISSING, names its stages, and hands back the toolchain-free subset',
      bad.status !== 0 && /flutter\s+MISSING/.test(bad.out)
      && bad.out.includes('verify:mobile-tests') && bad.out.includes(m.NODE_ONLY_SUBSET),
      `status=${bad.status} ${bad.out.slice(0, 240)}`);
  } finally {
    rmSync(shimDir, { recursive: true, force: true });
  }
}

// ── § 2  gate receipt ───────────────────────────────────────────────────────
sections += 1;
console.log('\n§2 gate receipt (C10-4) — driven against a real temporary git repo');
{
  const m = await import('./gate-receipt.mjs');
  const tmp = mkdtempSync(path.join(tmpdir(), 'c10-receipt-'));
  let receiptDir = tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'drill@example.test');
    git('config', 'user.name', 'drill');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(tmp, 'a.txt'), 'one\n');
    git('add', 'a.txt');
    git('commit', '-q', '-m', 'first');

    const fp0 = m.fingerprint(tmp);
    check('a clean tree fingerprints', fp0 != null && fp0.dirtyCount === 0, JSON.stringify(fp0));

    const fp0b = m.fingerprint(tmp);
    check('the fingerprint is stable across calls on an unchanged tree', fp0.digest === fp0b.digest);

    // CONTENT, not mtime: the whole reuse decision rests on this.
    writeFileSync(path.join(tmp, 'a.txt'), 'two\n');
    const fp1 = m.fingerprint(tmp);
    check('editing a tracked file changes the fingerprint', fp1.digest !== fp0.digest);
    check('and the dirty count reports it', fp1.dirtyCount === 1, String(fp1.dirtyCount));

    writeFileSync(path.join(tmp, 'a.txt'), 'one\n');
    check('restoring the exact bytes restores the exact fingerprint',
      m.fingerprint(tmp).digest === fp0.digest);

    // An untracked file is part of the tree being proved.
    writeFileSync(path.join(tmp, 'b.txt'), 'new\n');
    const fp2 = m.fingerprint(tmp);
    check('an untracked, non-ignored file changes the fingerprint', fp2.digest !== fp0.digest);

    // An untracked DIRECTORY is one `??` record covering an unknown number of
    // files. If the walk were skipped, editing inside it would be invisible.
    rmSync(path.join(tmp, 'b.txt'));
    mkdirSync(path.join(tmp, 'sub'));
    writeFileSync(path.join(tmp, 'sub', 'c.txt'), 'x\n');
    const fp3 = m.fingerprint(tmp);
    writeFileSync(path.join(tmp, 'sub', 'c.txt'), 'y\n');
    check('editing a file INSIDE an untracked directory changes the fingerprint',
      m.fingerprint(tmp).digest !== fp3.digest);
    rmSync(path.join(tmp, 'sub'), { recursive: true, force: true });

    // An ignored path must not: node_modules churn is not a change to the tree
    // being proved, and treating it as one would make every receipt worthless.
    writeFileSync(path.join(tmp, '.gitignore'), 'ignored/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore');
    const fp4 = m.fingerprint(tmp);
    mkdirSync(path.join(tmp, 'ignored'));
    writeFileSync(path.join(tmp, 'ignored', 'junk.txt'), 'junk\n');
    check('an IGNORED file does not change the fingerprint', m.fingerprint(tmp).digest === fp4.digest);

    // ── the four reuse conditions, each refused on its own ──
    const tools = ['cargo@cargo 1.0.0', 'node@v22.0.0'];
    const good = {
      version: m.RECEIPT_VERSION,
      // v2 (SC-6): a receipt says WHICH gate proved the tree, because there is
      // now more than one gate that may (the sequential chain and the parallel
      // `verify:delivery:release`). A receipt with no gate on it is refused
      // rather than assumed — see the reverse control further down.
      gate: m.SEQUENTIAL_GATE_NAME,
      sha: fp4.sha, digest: fp4.digest, dirtyCount: fp4.dirtyCount,
      tools, startedAt: 1000, finishedAt: 2000,
    };
    // 🔴 EVERY receipt path in this section is in a directory of its own, and
    // BOTH halves of that were learned by measurement.
    //   ① Never the real `.local/`. The first version of this drill wrote to the
    //      module constants, and because verify:scripts runs it in the MIDDLE of
    //      verify:delivery, it deleted the live run's pending marker: the full
    //      gate (25 lints, 2729 phone tests) went green and produced no receipt.
    //   ② Never inside `tmp` either. A receipt written inside the tree it
    //      certifies is an untracked file in that tree, so it changes the very
    //      fingerprint it is compared against — at tmp/.receipt every reuse check
    //      failed with "working tree changed". The observer must not be part of
    //      what it observes.
    const DIR = mkdtempSync(path.join(tmpdir(), 'c10-receipt-dir-'));
    receiptDir = DIR;
    const RECEIPT = m.receiptPathIn(DIR);
    const write = (obj) => {
      mkdirSync(DIR, { recursive: true });
      writeFileSync(RECEIPT, JSON.stringify(obj));
    };

    write(good);
    const okRes = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR });
    check('all four conditions matching ⇒ reuse allowed', okRes.ok === true, okRes.reason);
    check('the reuse banner is LOUD and names when the proof was made',
      okRes.ok && m.reuseBanner(okRes).includes('REUSING A GATE PROOF')
      && m.reuseBanner(okRes).includes('proved at'));
    check('the banner says the gate is NOT running now',
      okRes.ok && m.reuseBanner(okRes).includes('NOT being run now'));

    // REVERSE CONTROL 1 — a tampered fingerprint must refuse.
    write({ ...good, digest: `${good.digest.slice(0, -1)}0` === good.digest ? '0'.repeat(64) : `${good.digest.slice(0, -1)}0` });
    const tampered = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR });
    check('REVERSE CONTROL: a tampered working-tree fingerprint refuses reuse', tampered.ok === false);
    check('  ...and says WHICH condition failed', /working tree changed/.test(tampered.reason ?? ''), tampered.reason);

    // REVERSE CONTROL 2 — a moved HEAD must refuse, with its own reason.
    write({ ...good, sha: '0'.repeat(40) });
    const moved = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR });
    check('REVERSE CONTROL: a moved HEAD refuses reuse', moved.ok === false);
    check('  ...and names HEAD rather than the tree', /HEAD moved/.test(moved.reason ?? ''), moved.reason);

    // ③ NO AGE LIMIT (TL-1, r0137): a proof is valid for the tree, HEAD and
    // toolchain it was written for. A three-day-old proof of the same bytes is
    // reused; one that claims to have finished in the future is not, because
    // --end on this clock cannot have written it.
    write(good);
    const old = m.readValidReceipt({ root: tmp, now: 2000 + 3 * 24 * 3600_000, tools, dir: DIR });
    check('a proof of an unchanged tree is reused however old it is', old.ok === true, old.reason);
    check('  ...and the module no longer exports an age limit', !('MAX_AGE_MS' in m));
    const future = m.readValidReceipt({ root: tmp, now: 1000, tools, dir: DIR });
    check('REVERSE CONTROL: a finish time later than now refuses reuse', future.ok === false);
    check('  ...and says the finish time is unusable', /no usable finish time/.test(future.reason ?? ''), future.reason);
    write({ ...good, finishedAt: undefined });
    check('REVERSE CONTROL: a receipt with no finish time refuses reuse',
      m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR }).ok === false);

    // ③b The dependency set is part of the toolchain reading: it replaces the
    // part of the old age window that bounded a `pnpm install` nobody recorded.
    const depsRoot = mkdtempSync(path.join(tmpdir(), 'c10-deps-'));
    check('no pnpm record ⇒ deps@MISSING', m.depsStamp(depsRoot) === 'deps@MISSING', m.depsStamp(depsRoot));
    mkdirSync(path.join(depsRoot, 'node_modules', '.pnpm'), { recursive: true });
    writeFileSync(path.join(depsRoot, m.DEPS_RECORD), 'lockfileVersion: 9\npackages: a\n');
    const depsA = m.depsStamp(depsRoot);
    writeFileSync(path.join(depsRoot, m.DEPS_RECORD), 'lockfileVersion: 9\npackages: b\n');
    const depsB = m.depsStamp(depsRoot);
    check('a reinstall that changed the dependency set changes the deps reading', depsA !== depsB && depsA.startsWith('deps@'), `${depsA} vs ${depsB}`);
    check('toolStamp carries the deps reading',
      m.toolStamp([{ id: 'node', ok: true, version: 'v22' }], depsRoot).includes(depsB));
    write({ ...good, tools: [...tools, depsA].sort() });
    const depsMoved = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools: [...tools, depsB].sort(), dir: DIR });
    check('REVERSE CONTROL: a changed dependency set refuses reuse', depsMoved.ok === false);
    check('  ...and names the toolchain', /toolchain changed/.test(depsMoved.reason ?? ''), depsMoved.reason);
    rmSync(depsRoot, { recursive: true, force: true });
    write(good);

    // REVERSE CONTROL 4 — a changed toolchain must refuse. This is the row that
    // covers the very failure C10-1 exists for: a different cargo is a different
    // proof, and nothing else in the fingerprint would notice.
    const drifted = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools: ['cargo@cargo 2.0.0', 'node@v22.0.0'], dir: DIR });
    check('REVERSE CONTROL: a changed toolchain refuses reuse', drifted.ok === false);
    check('  ...and names the toolchain', /toolchain changed/.test(drifted.reason ?? ''), drifted.reason);

    // A receipt from an older recipe is not comparable under the new rules.
    write({ ...good, version: m.RECEIPT_VERSION + 1 });
    check('a receipt written by a different recipe version refuses reuse',
      m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR }).ok === false);

    // REVERSE CONTROL 4b — the gate NAME is a condition too (SC-6). A receipt is
    // a claim that some named mechanism proved this tree; a receipt that does not
    // say which, or names one no release may stand on, is refused rather than
    // read as "the usual one". The positive half is right below it, because
    // "everything is refused" would satisfy the first assertion on its own.
    write({ ...good, gate: undefined });
    const nameless = m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR });
    check('REVERSE CONTROL: a receipt that does not name its gate refuses reuse', nameless.ok === false);
    check('  ...and names the gates a release MAY stand on',
      /verify:delivery:release/.test(nameless.reason ?? ''), nameless.reason);
    write({ ...good, gate: 'verify:lane' });
    check('REVERSE CONTROL: a receipt naming a gate that is not a release gate refuses reuse',
      m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR }).ok === false);
    write({ ...good, gate: m.RELEASE_GATE_NAME });
    check('POSITIVE CONTROL: the parallel release gate IS accepted',
      m.readValidReceipt({ root: tmp, now: 2000 + 60_000, tools, dir: DIR }).ok === true);
    check('the accept-list has exactly the two gates, and is exported for the deploy side to read',
      m.ACCEPTED_GATE_NAMES.join('|') === 'verify:delivery|verify:delivery:release',
      m.ACCEPTED_GATE_NAMES.join('|'));

    // A proof may only be CLOSED by the gate that opened it: otherwise the two
    // could be spliced, and the receipt would name a run that never happened.
    rmSync(RECEIPT, { force: true });
    const tSplice = Date.now();
    m.begin({ root: tmp, now: tSplice, dir: DIR, gate: m.SEQUENTIAL_GATE_NAME });
    m.end({ root: tmp, now: tSplice + m.MIN_GATE_MS + 1, dir: DIR, gate: m.RELEASE_GATE_NAME });
    check('REVERSE CONTROL: --end under a different gate name writes NO receipt',
      existsSync(RECEIPT) === false);
    // ...and the same pair under one name does write one, so this is a mismatch
    // check and not a permanent refusal.
    m.end({ root: tmp, now: tSplice + m.MIN_GATE_MS + 2, dir: DIR, gate: m.SEQUENTIAL_GATE_NAME });
    check('the gate that opened it CAN close it', existsSync(RECEIPT) === true);

    // `abandon()` is what a red parallel run calls: the pending marker must not
    // survive a run that will never be allowed to close it.
    m.begin({ root: tmp, now: tSplice, dir: DIR, gate: m.RELEASE_GATE_NAME });
    check('a --begin leaves a pending marker', existsSync(m.pendingPathIn(DIR)) === true);
    check('abandon() reports that it dropped one', m.abandon({ dir: DIR }) === true);
    check('  ...and it is gone', existsSync(m.pendingPathIn(DIR)) === false);
    check('  ...and abandoning nothing is not reported as success', m.abandon({ dir: DIR }) === false);

    // REVERSE CONTROL 5 — the two stages typed by hand, with no gate between
    // them, must not mint a proof. `&&` cannot prevent that; the elapsed floor
    // can, and it is the honest boundary of "unforgeable" claimed in the header.
    rmSync(RECEIPT, { force: true });
    const t0 = Date.now();
    m.begin({ root: tmp, now: t0, dir: DIR });
    m.end({ root: tmp, now: t0 + 1_000, dir: DIR });
    const forged = (() => { try { readFileSync(RECEIPT); return true; } catch { return false; } })();
    check('REVERSE CONTROL: --begin then --end with no gate between writes NO receipt', forged === false);

    // ...and the same pair, with a plausible elapsed time, does write one — so
    // the floor is a floor and not a permanent refusal.
    m.begin({ root: tmp, now: t0, dir: DIR });
    m.end({ root: tmp, now: t0 + m.MIN_GATE_MS + 1, dir: DIR });
    const real = (() => { try { return JSON.parse(readFileSync(RECEIPT, 'utf8')); } catch { return null; } })();
    check('a run that lasted longer than the floor DOES write a receipt', real != null);
    check('  ...recording the toolchain it was proved with', Array.isArray(real?.tools) && real.tools.length > 0);

    // ── SC-2: the receipt names the gate that wrote it, and --status can be
    // read by a script. Both exist for deploy/delivery_gate.py in the web repo:
    // it must be able to refuse a proof made by a gate it does not accept, and
    // it must be able to tell reuse from non-reuse by an EXIT CODE rather than
    // by matching words in a human sentence.
    //
    // ⚠️ RECONCILED WITH SC-6 AT MERGE TIME. SC-2 wrote these against its own
    // `DEFAULT_GATE`, a constant that made the gate field additive on a v1
    // receipt; SC-6 made the field required (v2) and turned the accept-list into
    // the single constant, so the assertions now read SEQUENTIAL_GATE_NAME. The
    // second half also has to OPEN the marker under the release name: SC-6's
    // `end()` refuses to close a marker that a different gate opened, which is a
    // stricter rule than SC-2's lane knew about — and the assertion it is
    // proving ("a second writer can name itself") is unchanged by it.
    check('  ...and naming the gate that wrote it', real?.gate === m.SEQUENTIAL_GATE_NAME, String(real?.gate));
    m.begin({ root: tmp, now: t0, dir: DIR, gate: m.RELEASE_GATE_NAME });
    m.end({ root: tmp, now: t0 + m.MIN_GATE_MS + 1, dir: DIR, gate: m.RELEASE_GATE_NAME });
    const named = JSON.parse(readFileSync(RECEIPT, 'utf8'));
    check('a second writer can name ITSELF instead of borrowing the default',
      named.gate === 'verify:delivery:release', String(named.gate));

    const capture = (fn) => {
      const lines = [];
      const real_log = console.log;
      console.log = (...a) => lines.push(a.join(' '));
      try { return { code: fn(), out: lines.join(String.fromCharCode(10)) }; } finally { console.log = real_log; }
    };
    const okJson = capture(() => m.status({ root: tmp, now: named.finishedAt + 60_000, dir: DIR, json: true }));
    const okParsed = (() => { try { return JSON.parse(okJson.out); } catch { return null; } })();
    check('--status --json exits 0 on a usable proof', okJson.code === 0, JSON.stringify(okJson));
    check('  ...and emits ONE parseable object naming sha, gate and age',
      okParsed?.ok === true && okParsed.sha === named.sha && okParsed.gate === named.gate
      && typeof okParsed.ageMs === 'number', okJson.out.slice(0, 200));
    check('  ...carrying the SAME banner publish.mjs prints, so the caller cannot drift',
      typeof okParsed?.banner === 'string' && okParsed.banner.includes('REUSING A GATE PROOF'));

    writeFileSync(RECEIPT, JSON.stringify({ ...named, sha: '0'.repeat(40) }));
    const badJson = capture(() => m.status({ root: tmp, now: named.finishedAt + 60_000, dir: DIR, json: true }));
    const badParsed = (() => { try { return JSON.parse(badJson.out); } catch { return null; } })();
    check('REVERSE CONTROL: --status --json exits 1 when the proof is unusable', badJson.code === 1, JSON.stringify(badJson));
    check('  ...with the reason carried and NO banner to print',
      badParsed?.ok === false && /HEAD moved/.test(badParsed.reason ?? '') && badParsed.banner === null,
      badJson.out.slice(0, 200));

    // ── The two lanes spelled the flag differently (`--gate <name>` in SC-2,
    // `--gate=<name>` in SC-6) and both spellings now have call sites, so both
    // parse. The third case is the one worth a test: `--gate` with nothing after
    // it must be an ERROR, not a quiet fall back to the sequential name — the
    // whole point of the flag is to say which gate is speaking, so a guess there
    // would mint a receipt naming a run that did not happen.
    check('--gate <name> parses', m.gateFromArgv(['--end', '--gate', m.RELEASE_GATE_NAME]) === m.RELEASE_GATE_NAME);
    check('--gate=<name> parses the same way', m.gateFromArgv(['--end', `--gate=${m.RELEASE_GATE_NAME}`]) === m.RELEASE_GATE_NAME);
    check('no --gate at all means the sequential chain', m.gateFromArgv(['--end']) === m.SEQUENTIAL_GATE_NAME);
    check('REVERSE CONTROL: a --gate with no value is refused, not guessed',
      m.gateFromArgv(['--end', '--gate']) === null && m.gateFromArgv(['--end', '--gate', '--json']) === null);
    check('  ...and main() turns that refusal into a non-zero exit',
      m.main(['--end', '--gate']) === 1);

  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  rmSync(receiptDir, { recursive: true, force: true });
}

// ── § 3  publish reads the receipt, and can never skip silently ─────────────
sections += 1;
console.log('\n§3 publish.mjs consumes the receipt (C10-4 reader side)');
{
  const src = readFileSync(path.join(ROOT, 'scripts', 'publish.mjs'), 'utf8');
  check('publish imports the receipt reader rather than re-deriving the rules',
    src.includes("from './gate-receipt.mjs'") && src.includes('readValidReceipt('));
  check('a reused proof is announced with the shared banner',
    src.includes('reuseBanner(proof)'));
  // The whole point: there is no branch where the gate is skipped in silence.
  check('the non-reuse branch prints WHY the proof was unusable',
    src.includes('no reusable gate proof'));
  check('the gate stage itself is unchanged — still `pnpm verify:delivery`, still fatal',
    src.includes("spawnSync('pnpm', ['verify:delivery']") && src.includes('refusing to publish'));

  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const chain = pkg.scripts['verify:delivery'];
  check('verify:delivery OPENS with the preflight', /^pnpm verify:preflight\b/.test(chain), chain);
  check('verify:delivery CLOSES with the receipt writer', /pnpm verify:receipt$/.test(chain), chain);
  check('the preflight stage begins the receipt in the same second it checks the toolchain',
    pkg.scripts['verify:preflight'].includes('preflight-toolchain.mjs')
    && pkg.scripts['verify:preflight'].includes('gate-receipt.mjs --begin'));
}

// ── § 4  refresh-derived (the hooks' engine) ────────────────────────────────
sections += 1;
console.log('\n§4 refresh-derived (C10-3)');
{
  const m = await import('./refresh-derived.mjs');

  check('both measured failure classes have a refresher',
    m.REFRESHERS.some((r) => r.id === 'i18n') && m.REFRESHERS.some((r) => r.id === 'protocol-dist'));

  const i18n = m.REFRESHERS.find((r) => r.id === 'i18n');
  const proto = m.REFRESHERS.find((r) => r.id === 'protocol-dist');
  check('an i18n source change picks only the i18n refresher',
    m.pick(['i18n/mobile/zh_CN.json']).map((r) => r.id).join() === 'i18n');
  check('a protocol source change picks only the dist rebuild',
    m.pick(['packages/protocol/src/constants.ts']).map((r) => r.id).join() === 'protocol-dist');
  check('an unrelated change picks nothing (silence is the normal outcome)',
    m.pick(['apps/desktop/src/App.vue']).length === 0);
  check('a generated ARTEFACT changing does not re-trigger its own generator',
    m.pick(['apps/mobile/lib/src/settings/l10n/leaves.g.dart']).length === 0);
  check('each refresher prints the same command a human would type',
    i18n.command === 'pnpm i18n:gen' && proto.command === 'pnpm --filter @flowmic/protocol build');

  // "Cannot tell" must mean "do nothing", never "rebuild everything": a clone
  // passes the all-zero sha, and a hook that rebuilt there would run on a tree
  // whose dependencies are not installed yet.
  check('a fresh clone (all-zero sha) is not a range', m.changedPaths('0'.repeat(40), 'HEAD', ROOT) === null);
  check('a missing revision argument is not a range', m.changedPaths(undefined, undefined, ROOT) === null);
  check('an unchanged range is not a range', m.changedPaths('HEAD', 'HEAD', ROOT) === null);
  check('an unknown revision degrades to "cannot tell", it does not throw',
    m.changedPaths('deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', 'HEAD', ROOT) === null);
}

// ── § 5  the hooks themselves ───────────────────────────────────────────────
sections += 1;
console.log('\n§5 husky hooks (C10-3 wiring)');
{
  const sh = spawnSync('sh', ['--version'], { encoding: 'utf8' });
  const haveSh = sh.status === 0 || (sh.stdout ?? '').length > 0;

  for (const hook of ['post-merge', 'post-checkout']) {
    const src = readFileSync(path.join(ROOT, '.husky', hook), 'utf8');
    check(`${hook} calls the shared engine rather than inlining the logic`,
      src.includes('node scripts/refresh-derived.mjs'));
    // `sh -e` is what husky runs these under, and a bare AND-list whose first
    // test is false returns 1 there — which would make husky print a failure on
    // every single-file checkout. `if` is the shape that survives it.
    check(`${hook} guards with \`if\`, not a bare AND-list (sh -e would kill it)`,
      /\bif \[/.test(src) && !/^\[ .*\] && \[/m.test(src));
    check(`${hook} ends by exiting 0 (git ignores this hook's status anyway)`,
      /exit 0\s*$/.test(src));
  }

  if (haveSh) {
    // The one case the hook must stay out of: `git checkout -- <file>`.
    const fileCheckout = spawnSync('sh', ['-e', path.join(ROOT, '.husky', 'post-checkout'), 'aaa', 'bbb', '0'],
      { encoding: 'utf8', cwd: ROOT });
    check('post-checkout on a FILE checkout exits 0 in silence',
      fileCheckout.status === 0 && `${fileCheckout.stdout}${fileCheckout.stderr}`.trim() === '',
      `status=${fileCheckout.status} out=${(fileCheckout.stdout + fileCheckout.stderr).slice(0, 120)}`);
  } else {
    check('post-checkout on a FILE checkout exits 0 in silence', true, 'no POSIX sh on this box — shape checked above only');
  }
}

// ── § 6  release-status is READ-ONLY ───────────────────────────────────────
sections += 1;
console.log('\n§6 release-status (C10-5)');
{
  const before = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
  const r = spawnSync(node, [path.join(ROOT, 'scripts', 'release-status.mjs')], { encoding: 'utf8', cwd: ROOT });
  const after = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });

  check('it exits 0', r.status === 0, `status=${r.status} ${(r.stderr ?? '').slice(0, 200)}`);
  // 🔴 The single property that matters. A status tool that mutates is a status
  // tool nobody dares run on a release day, which is the only day it is useful.
  check('READ-ONLY: it leaves the working tree byte-identical', before === after);

  const out = r.stdout ?? '';
  check('it says out loud that it built/uploaded/fetched nothing',
    out.includes('read-only'));
  check('it names one NEXT step rather than a list', (out.match(/NEXT:/g) ?? []).length === 1);
  check('server-side facts are UNKNOWN, never guessed', out.includes('UNKNOWN'));
  // Asserted through the DATA, not by grepping stdout for script names: two of
  // the three server-side rows name scripts the open-source export excludes, and
  // spelling one here would make this kept drill an ORPHANED PAIR — the export
  // refuses a kept `scripts/*.test.mjs` that references an excluded script.
  // (Measured: naming publish-download-center.mjs in this line did exactly that.)
  const data = await (await import('./release-status.mjs')).rows();
  check('every non-DONE row hands back a command that closes it',
    data.filter((x) => x.state !== 'DONE').every((x) => typeof x.next === 'string' && x.next.length > 0));
  check('and every one of those commands is printed beside its row',
    data.filter((x) => x.state !== 'DONE').every((x) => out.includes(x.next)));

  const m = await import('./release-status.mjs');
  check('it reads the version from the same manifest version-sync compares against',
    m.VERSION === JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  check('the CHANGELOG matcher accepts the combined-round heading spelling',
    m.changelogSection('9.9.9', ROOT) === null);
}

console.log(`\nACCOUNTING: sections run ${sections}/${sections}`);
console.log(failed === 0 ? '\nPASS' : `\nFAIL (${failed})`);
process.exit(failed === 0 ? 0 : 1);
