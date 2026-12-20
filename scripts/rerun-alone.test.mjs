#!/usr/bin/env node
// Drill for verify/rerun-alone.mjs and the fast gate's use of it: a red file is
// found from the lane's own output, re-run once alone, and a lane whose reds
// are all green alone (and whose unreached steps then pass) is "green alone";
// the fast gate turns that into a warning, never into a silent green.
//
// REVERSE CONTROLS (each made red alone, then restored):
//   - flutterRedFiles: record every file instead of the one whose `-N` went
//     up -> "only the files whose failure count rose" goes red.
//   - rerunRedsAlone: skip the steps the lane never reached -> "a step the lane
//     never reached is run" goes red.
//   - fastVerdict: return 'warning' when any lane recovered -> "one lane still
//     red keeps the run red" goes red.
//   - rerunRedsAlone: drop the reported/covered comparison -> the three
//     "keeps the step red" cases for an unnamed failure go red (TL-2 item 2).
//   - rerunRedsAlone: drop the alsoRun loop -> "a red alsoRun target keeps the
//     lane red" goes red (TL-2 item 1: a red plain run meant the store-channel
//     define run never ran, and the lane was called green alone).
//
// Exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  flutterRedFiles,
  flutterRerun,
  formatRerunReport,
  lastStepText,
  rerunRedsAlone,
  scriptsRerun,
  stepRerun,
  vitestRerun,
} from '../verify/rerun-alone.mjs';
import { LANES, ROOT, fastVerdict, spawnStep } from '../verify/run-delivery-fast.mjs';

let failures = 0;
let checks = 0;
function check(ok, what) {
  checks += 1;
  if (ok) console.log(`  PASS ${what}`);
  else { failures += 1; console.log(`  FAIL ${what}`); }
}

console.log('\nfinding red files in a lane log:');
{
  // Shapes copied from a real MOBILE.log (lane-a, 2026-12-16): one line is
  // rewritten with \r, failing tests raise `-N`.
  const flutter = [
    '01:01 +180: /t/apps/mobile/test/a_test.dart: fine',
    '01:02 +181 -1: /t/apps/mobile/test/ptt_link_loss_test.dart: exactly once [E]',
    '01:04 +185 -1: /t/apps/mobile/test/ptt_link_loss_test.dart: later, still -1\r01:04 +186 -1: /t/apps/mobile/test/b_test.dart: passes',
    '04:33 +1934 ~1 -3: /t/apps/mobile/test/legacy_manual_retranscribe_test.dart: the pending-recovery page [E]',
    '04:40 +1940 ~1 -4: loading /t/apps/mobile/test/broken_test.dart [E]',
  ].join('\n');
  check(JSON.stringify(flutterRedFiles(flutter)) === JSON.stringify([
    '/t/apps/mobile/test/ptt_link_loss_test.dart',
    '/t/apps/mobile/test/legacy_manual_retranscribe_test.dart',
    '/t/apps/mobile/test/broken_test.dart',
  ]), 'flutter: only the files whose failure count rose (a jump of two counts once), compile failures included');
  const vitestLog = '\x1b[31m FAIL \x1b[39m test/anon-cleanup.test.ts > the archive > copies\n FAIL  test/anon-cleanup.test.ts > the meter > b\n FAIL  test/x.test.ts > y\n';
  check(JSON.stringify(vitestRerun('@p').files(vitestLog)) === JSON.stringify(['test/anon-cleanup.test.ts', 'test/x.test.ts']), 'vitest: FAIL lines, ANSI stripped, one entry per file');
  check(JSON.stringify(vitestRerun('@p').command('test/x.test.ts')) === JSON.stringify({ cmd: 'pnpm', args: ['--filter', '@p', 'exec', 'vitest', 'run', 'test/x.test.ts'] }), 'vitest: re-run is that one file in that package');
  check(JSON.stringify(scriptsRerun('/s').files('PASS a.test.mjs (1ms)\nFAIL b.test.mjs (2ms, exit 1)\nSKIP c.test.mjs (3ms)\n')) === JSON.stringify(['b.test.mjs']), 'scripts: FAIL lines from run-script-tests');
  // vitest 3.2 prints a file that throws at import as ` FAIL  <file> [ <file> ]`
  // (measured: a planted top-level throw in packages/protocol/test, 2026-12-16).
  const vitestLoadLog = '\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m test/broken.test.ts\x1b[2m [ test/broken.test.ts ]\x1b[22m\n FAIL  test/flaky.test.ts > a\n';
  check(JSON.stringify(vitestRerun('@p').files(vitestLoadLog)) === JSON.stringify(['test/broken.test.ts', 'test/flaky.test.ts']), 'vitest: a file that failed to load is a red file too');
  check(JSON.stringify(scriptsRerun('/s').okCodes) === JSON.stringify([0]), 'scripts: only exit 0 recovers alone (exit 2 is a SKIP, and the runner FAILs an unexplained one)');
  check(lastStepText('x\n-- pnpm a ---\nA out\n-- pnpm b ---\nB out', 'pnpm b').includes('B out')
    && !lastStepText('x\n-- pnpm a ---\nA out\n-- pnpm b ---\nB out', 'pnpm b').includes('A out'), 'only the failed step\'s part of the log is read');
}

console.log('\nthe lane table:');
{
  const rr = (lane, script) => LANES.find((l) => l.name === lane).steps.find((s) => s.args[0] === script)?.rerun?.kind;
  check(rr('MOBILE', 'verify:mobile-tests') === 'flutter' && rr('VITEST', 'verify:server-tests') === 'vitest'
    && rr('SCRIPTS', 'verify:scripts') === 'scripts' && rr('GOLDEN', 'golden') === 'step', 'every test step says how it is re-run');
  check(rr('MOBILE', 'verify:mobile-analyze') === undefined && rr('TSC', 'verify:lint') === undefined
    && LANES.find((l) => l.name === 'RUST').steps.every((s) => !s.rerun), 'static checks and builds are never re-run');
  // apps/mobile/Makefile gate-test runs `flutter test` once plain and then once
  // more per define; make stops at the first red, so a red first run means the
  // define runs never happened. Every recipe line after the first must be a
  // target the re-run always runs (alsoRun), and a red file is re-run the way
  // the first run ran it: plain.
  const mobile = LANES.find((l) => l.name === 'MOBILE').steps[1].rerun;
  const make = readFileSync(path.join(ROOT, 'apps', 'mobile', 'Makefile'), 'utf8');
  const recipe = /^gate-test:[^\n]*\n((?:\t[^\n]*\n)+)/m.exec(make)?.[1] ?? '';
  const flutterLines = recipe.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('flutter test'));
  const also = (mobile.alsoRun ?? []).map((t) => `${t.cmd} ${t.args.join(' ')}`);
  check(flutterLines.length >= 2 && flutterLines.slice(1).every((l) => also.includes(l)),
    `every flutter run of gate-test after the first is always re-run (Makefile: ${JSON.stringify(flutterLines.slice(1))}; alsoRun: ${JSON.stringify(also)})`);
  check((mobile.alsoRun ?? []).every((t) => t.cwd === path.join(ROOT, 'apps', 'mobile')), '...from apps/mobile, where the Makefile runs them');
  const plain = mobile.command('/t/apps/mobile/test/quota_rules_store_channel_test.dart');
  check(!plain.args.some((a) => a.startsWith('--dart-define')), 'a red file is re-run plain, as the first run ran it');
}

console.log('\nre-running alone:');
const tmp = mkdtempSync(path.join(tmpdir(), 'rerun-alone-'));
try {
  const dir = path.join(tmp, 'scripts');
  mkdirSync(dir);
  const flag = path.join(tmp, 'loaded');
  // Red while the "load" flag file exists, green once it is gone.
  writeFileSync(path.join(dir, 'flaky.test.mjs'), `import { existsSync } from 'node:fs';\nprocess.exit(existsSync(${JSON.stringify(flag)}) ? 1 : 0);\n`);
  writeFileSync(path.join(dir, 'broken.test.mjs'), 'process.exit(1);\n');
  const reached = path.join(tmp, 'reached');
  const lane = (file) => ({
    name: 'L',
    steps: [
      { cmd: process.execPath, args: ['-e', `console.log('FAIL ${file} (1ms, exit 1)'); process.exit(1)`], rerun: scriptsRerun(dir) },
      { cmd: process.execPath, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(reached)}, 'x')`], rerun: stepRerun },
    ],
  });
  const logDir = path.join(tmp, 'logs');
  mkdirSync(logDir);
  const laneLog = (file) => {
    const p = path.join(logDir, `L-${file}.log`);
    writeFileSync(p, `\n-- x ---\nFAIL ${file} (1ms, exit 1)\n\nFAILED 0 pass / 0 skip / 1 fail — 1 release-script test file(s)\n`);
    return p;
  };
  const failedOf = (file) => [{ lane: 'L', code: 1, ran: 1, failedStep: 'x', logPath: laneLog(file) }];

  const recovered = await rerunRedsAlone({ failed: failedOf('flaky.test.mjs'), lanes: [lane('flaky.test.mjs')], runStep: spawnStep, logDir });
  check(recovered[0].outcome === 'green-alone' && recovered[0].items[0].verdict === 'green-alone', 'a file green alone: the lane is "red under load, green alone"');
  check(existsSync(reached) && recovered[0].items[1]?.verdict === 'green', 'a step the lane never reached is run, alone, and must be green too');
  check(/red under load, green alone/.test(formatRerunReport(recovered)), 'the report block says it in those words');
  check(readFileSync(recovered[0].logPath, 'utf8').includes('re-run alone'), 'the re-runs are logged to their own file');

  writeFileSync(flag, 'x');
  const still = await rerunRedsAlone({ failed: failedOf('broken.test.mjs'), lanes: [lane('broken.test.mjs')], runStep: spawnStep, logDir });
  check(still[0].outcome === 'red' && still[0].items[0].verdict === 'red-alone', 'a file red alone too keeps the lane red');
  const noRule = await rerunRedsAlone({ failed: [{ lane: 'S', code: 1, ran: 1, failedStep: 'x', logPath: laneLog('z') }], lanes: [{ name: 'S', steps: [{ cmd: 'x', args: [] }] }], runStep: spawnStep, logDir });
  check(noRule[0].outcome === 'red' && /not re-run/.test(noRule[0].note), 'a step without a re-run rule stays red and says why');
  // A red step whose spec has alsoRun targets: they run even when every red
  // file is green alone, and a red one keeps the lane red.
  const alsoLane = (alsoCode) => ({
    name: 'M',
    steps: [{
      cmd: 'x', args: ['y'],
      rerun: { ...scriptsRerun(dir), alsoRun: [{ cmd: process.execPath, args: ['-e', `process.exit(${alsoCode})`] }] },
    }],
  });
  rmSync(flag, { force: true });
  const alsoGreen = await rerunRedsAlone({ failed: [{ ...failedOf('flaky.test.mjs')[0], lane: 'M' }], lanes: [alsoLane(0)], runStep: spawnStep, logDir });
  check(alsoGreen[0].outcome === 'green-alone' && alsoGreen[0].items.length === 2 && alsoGreen[0].items[1].verdict === 'green-alone',
    'an alsoRun target is run after the red files');
  const alsoRed = await rerunRedsAlone({ failed: [{ ...failedOf('flaky.test.mjs')[0], lane: 'M' }], lanes: [alsoLane(1)], runStep: spawnStep, logDir });
  check(alsoRed[0].outcome === 'red' && alsoRed[0].items.some((i) => i.verdict === 'red-alone'),
    'a red alsoRun target keeps the lane red although every red file was green alone');
  writeFileSync(flag, 'x');
  const unreadable = await rerunRedsAlone({ failed: [{ lane: 'L', code: 1, ran: 1, failedStep: 'x', logPath: path.join(logDir, 'L-none.log') }], lanes: [lane('none')], runStep: spawnStep, logDir });
  check(unreadable[0].outcome === 'red' && /no failing file/.test(unreadable[0].note), 'red with no readable failing file stays red');

  // TL-2 item 2: the tool's own failure count must equal what the re-run
  // covers. Each log names one red file AND reports a failure no parser can
  // place; re-running the named file green must not call the step green.
  console.log('\nfailures the parser cannot name keep the step red:');
  const allGreen = async () => ({ code: 0, ms: 1 });
  const oneStep = (rerun) => [{ name: 'U', steps: [{ cmd: 'x', args: ['y'], rerun }] }];
  const unexplained = async (text, rerun) => {
    const p = path.join(logDir, `U-${checks}.log`);
    writeFileSync(p, `\n-- x y ---\n${text}`);
    return (await rerunRedsAlone({ failed: [{ lane: 'U', code: 1, ran: 1, failedStep: 'x y', logPath: p }], lanes: oneStep(rerun), runStep: allGreen, logDir }))[0];
  };
  // vitest 3.2.7, measured in a scratch project 2026-12-16: b fails an
  // assertion, a throws from a timer after its test passed.
  const vitestUnhandled = [
    ' ❯ b.test.mjs (1 test | 1 failed) 13ms',
    ' ✓ a.test.mjs (1 test) 53ms',
    ' FAIL  b.test.mjs > red',
    '⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯',
    'Vitest caught 1 unhandled error during the test run.',
    'This error originated in "a.test.mjs" test file.',
    ' Test Files  1 failed | 1 passed (2)',
    '      Tests  1 failed | 1 passed (2)',
    '     Errors  1 error',
  ].join('\n');
  const vu = await unexplained(vitestUnhandled, vitestRerun('@p'));
  check(vu.outcome === 'red' && /reports 2 failure/.test(vu.note), `vitest: an unhandled error beside a named red file keeps the step red (${vu.outcome}: ${vu.note})`);
  const vOk = await unexplained(vitestUnhandled.replace('     Errors  1 error', '').replace('Vitest caught', 'x'), vitestRerun('@p'));
  check(vOk.outcome === 'green-alone', `positive control: the same log without the error recovers (${vOk.outcome}: ${vOk.note})`);
  const vNoSummary = await unexplained(' FAIL  b.test.mjs > red\n', vitestRerun('@p'));
  check(vNoSummary.outcome === 'red' && /could not be read/.test(vNoSummary.note), 'vitest: no summary line (the run died) stays red');
  const flutterOutside = [
    '00:01 +1: /t/test/a_test.dart: fine',
    '00:02 +1 -1: /t/test/b_test.dart: red [E]',
    '00:03 +2 -2: (tearDownAll) [E]',
    '00:04 +2 -2: Some tests failed.',
  ].join('\n');
  const fo = await unexplained(flutterOutside, flutterRerun('/t'));
  check(fo.outcome === 'red' && /reports 2 failure/.test(fo.note), `flutter: a failure counted on a line with no file keeps the step red (${fo.outcome}: ${fo.note})`);
  const fNoSummary = await unexplained('00:02 +1 -1: /t/test/b_test.dart: red [E]\n', flutterRerun('/t'));
  check(fNoSummary.outcome === 'red', 'flutter: a red file but no "Some tests failed." summary (the tool died) stays red');
  const fOk = await unexplained('00:02 +1 -2: /t/test/b_test.dart: red [E]\n00:04 +2 -2: Some tests failed.\n', flutterRerun('/t'));
  check(fOk.outcome === 'green-alone', `positive control: two failures in one named file recover (${fOk.outcome}: ${fOk.note})`);
  const so = await unexplained('FAIL b.test.mjs (2ms, exit 1)\ncrash in c.test.mjs\nFAILED 1 pass / 0 skip / 2 fail — 3 release-script test file(s)\n', scriptsRerun(dir));
  check(so.outcome === 'red' && /reports 2 failure/.test(so.note), 'scripts: the runner counts 2 fails, one is named: stays red');

  const hungLane = await rerunRedsAlone({ failed: [{ ...failedOf('flaky.test.mjs')[0], timedOut: true, failedStep: 'x' }], lanes: [lane('flaky.test.mjs')], runStep: allGreen, logDir });
  check(hungLane[0].outcome === 'red' && hungLane[0].items.length === 0 && /timed out/.test(hungLane[0].note),
    'a lane stopped by its time limit is not re-run and stays red, saying why (TL-2 item 6)');

  console.log('\nthe fast gate verdict:');
  const g = { lane: 'A', outcome: 'green-alone' };
  const r = { lane: 'B', outcome: 'red' };
  check(fastVerdict([], []) === 'green', 'no red lane: green');
  check(fastVerdict([{ lane: 'A' }], [g]) === 'warning', 'every red lane green alone: a warning (exit 0, printed)');
  check(fastVerdict([{ lane: 'A' }, { lane: 'B' }], [g, r]) === 'red', 'one lane still red keeps the run red');
  check(fastVerdict([{ lane: 'A' }], []) === 'red', 'a red lane nobody re-ran is red');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\nFAIL rerun-alone: ${failures}/${checks} failed`);
  process.exit(1);
}
console.log(`\nPASS rerun-alone: ${checks}/${checks} checks`);
process.exit(0);
