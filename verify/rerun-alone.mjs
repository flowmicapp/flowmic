// verify/rerun-alone.mjs — after all lanes of a parallel gate have ended, re-run
// each red test FILE once, by itself, and report "red under load, green alone"
// in its own block.
//
// Why: six lanes share one machine (and on the dev VM, other sessions share it
// too); a test that races a wall clock goes red under that load and green
// alone, and every such red used to cost a human a rerun plus the minutes to
// decide it was load (triage-E TIME row 1). The gate now asks that question
// itself, once, and prints both answers. What the answer is WORTH differs by
// gate and is decided by the caller: the fast gate counts "green alone" as a
// warning, the release gate still counts it as a failure (no receipt).
//
// How a red file is found is declared per step in the lane table
// (verify/run-delivery-fast.mjs, `rerun:`), not guessed from the command:
//   vitest  — ` FAIL  <file> > …` lines; re-run `pnpm --filter <pkg> exec vitest run <file>`;
//   flutter — the compact reporter's lines that end in `[E]`; re-run
//             `flutter test --timeout 90s <file>` in apps/mobile;
//   alsoRun — targets a spec runs on every re-run of its step, whatever the
//             log says (a step of several commands stops at its first red);
//   scripts — `FAIL <file> (` lines from scripts/run-script-tests.mjs; re-run `node scripts/<file>`;
//   step    — no per-file output (golden, a single-script step): re-run the step;
//   (none)  — never re-run (static checks, builds): a red there is not load.
// A step recovers only when the tool's own failure count (vitest's failed
// files plus its unhandled errors, flutter's closing `-N`, the scripts
// runner's `N fail`) equals what the named files account for: a failure the
// parser cannot name is never re-run, so it may not be called load.
// When a red step recovers alone, the steps of that lane that never ran
// (a lane stops at its first red) are run too, alone; a lane counts as
// "green alone" only if every one of them ends green.

import path from 'node:path';
import { readFileSync, createWriteStream } from 'node:fs';

const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

/** The sum of every `re` capture in `text`, or null when `re` never matches
 *  (the tool did not get as far as printing its summary). */
function sumOf(text, re) {
  const all = [...text.matchAll(re)];
  return all.length === 0 ? null : all.reduce((n, m) => n + Number(m[1]), 0);
}

export const vitestRerun = (pkg) => ({
  kind: 'vitest',
  // vitest's own count: failed files plus errors it could not pin on a test
  // (` Test Files  1 failed | 1 passed (2)` / `     Errors  1 error`, measured
  // on vitest 3.2.7). An unhandled error names no FAIL line, so a re-run of
  // the files that do must not settle the step.
  account: (log) => {
    const text = stripAnsi(log);
    const files = sumOf(text, /^\s*Test Files\s+(\d+) failed/gm);
    return {
      reported: !/^\s*Test Files\s/m.test(text) ? null : (files ?? 0) + (sumOf(text, /^\s*Errors\s+(\d+) errors?\b/gm) ?? 0),
      covered: vitestRerun(pkg).files(log).length,
    };
  },
  // Two shapes: ` FAIL  <file> > <test>` for a failed test, and
  // ` FAIL  <file> [ <file> ]` for a file that failed to load (an import-time
  // throw). Missing the second would re-run only the other red files and could
  // call a lane with a deterministically broken file "green alone".
  files: (log) => uniq([...stripAnsi(log).matchAll(/^\s*FAIL\s+(\S+\.(?:test|spec)\.[cm]?[jt]sx?)\s+(?:>|\[)/gm)].map((m) => m[1])),
  command: (file) => ({ cmd: 'pnpm', args: ['--filter', pkg, 'exec', 'vitest', 'run', file] }),
});

/** Reads the compact reporter: the file of every failed test, how many failed
 *  tests that names, and the count on its closing `Some tests failed.` line
 *  (null when there is none: the tool died or never got that far).
 *
 *  Only a line that ends in `[E]` names the test that failed. Every other line
 *  shows the OLDEST test still running (test_core 0.6.17, runner/reporter/
 *  compact.dart `_onStateChange` and the one-second redraw), and flutter runs
 *  several files at once: when a test fails, the count `-N` usually goes up
 *  first beside the name of a file that is fine. Until 2026-12-28 that file was
 *  taken for the red one, re-run and called "green alone".
 *
 *  A test that fails twice prints two `[E]` lines and counts once. Two tests of
 *  one name in one file, a name with a line break, and `did not complete [E]`
 *  make the numbers differ, and then the step stays red (rerunRedsAlone).
 *  The reporter rewrites one line with `\r`, so the text is split on both. */
function flutterParse(log) {
  const files = [];
  const tests = new Set();
  let reported = null;
  for (const line of stripAnsi(log).split(/[\r\n]+/)) {
    const m = /^\d\d+:\d\d \+\d+(?: ~\d+)? -(\d+): (.*?)\s*$/.exec(line);
    if (!m) continue;
    if (m[2] === 'Some tests failed.') reported = Number(m[1]);
    const red = /^(?:\[[^\]]*\] )?(?:loading )?(\S+?_test\.dart)(?:: .*)? \[E\]$/.exec(m[2]);
    if (!red) continue;
    files.push(red[1]);
    tests.add(m[2]);
  }
  return { files: uniq(files), covered: tests.size, reported };
}

/** Files with a failed test, from the compact reporter. */
export function flutterRedFiles(log) {
  return flutterParse(log).files;
}

/** `alsoRun`: commands the step runs after its first one (the Makefile's
 *  define runs). The step stops at its first red, so whether they ran cannot be
 *  read from the log; they are re-run every time. A red file is re-run plain,
 *  the way the first command ran it. */
export const flutterRerun = (mobileDir, { alsoRun = [] } = {}) => ({
  kind: 'flutter',
  files: flutterRedFiles,
  account: (log) => {
    const { covered, reported } = flutterParse(log);
    return { reported, covered };
  },
  command: (file) => ({
    cmd: 'flutter',
    args: ['test', '--timeout', '90s', file],
    cwd: mobileDir,
  }),
  alsoRun,
});

export const scriptsRerun = (scriptsDir) => ({
  kind: 'scripts',
  files: (log) => uniq([...stripAnsi(log).matchAll(/^FAIL (\S+\.test\.mjs) \(/gm)].map((m) => m[1])),
  // The runner's closing line: `FAILED 111 pass / 3 skip / 1 fail — …`.
  account: (log) => ({
    reported: sumOf(stripAnsi(log), /^(?:OK|FAILED) \d+ pass \/ \d+ skip \/ (\d+) fail/gm),
    covered: scriptsRerun(scriptsDir).files(log).length,
  }),
  command: (file) => ({ cmd: process.execPath, args: [path.join(scriptsDir, file)] }),
  // Only exit 0 recovers. Exit 2 is a SKIP (nothing verified), and the runner
  // itself reports `FAIL <file> (…, exit 2 but no "SKIP: <reason>" line …)`;
  // counting 2 as green would turn that red into "green alone".
  okCodes: [0],
});

export const stepRerun = { kind: 'step' };

function uniq(a) {
  return [...new Set(a)];
}

/** The part of a lane log written by its LAST step (runLanes writes a
 *  `-- <label> ---` header before each one). */
export function lastStepText(logText, label) {
  const at = logText.lastIndexOf(`\n-- ${label} -`);
  return at < 0 ? logText : logText.slice(at);
}

/**
 * @param {Array} failed  runLanes results with code !== 0
 * @param {Array} lanes   the lane table that was run
 * @param {Function} runStep  (step, { logStream, label }) => Promise<{ code, ms }>
 * @returns {Promise<Array<{ lane, outcome: 'green-alone'|'red', items: Array<{ what, verdict, ms }>, note }>>}
 */
export async function rerunRedsAlone({ failed, lanes, runStep, logDir, readLog = (p) => readFileSync(p, 'utf8') }) {
  const report = [];
  for (const r of failed) {
    const lane = lanes.find((l) => l.name === r.lane);
    const items = [];
    const logStream = createWriteStream(path.join(logDir, `${r.lane}.alone.log`));
    let outcome = 'green-alone';
    let note = '';
    let log = '';
    try {
      log = readLog(r.logPath);
    } catch { /* no log: nothing to parse */ }
    if (r.timedOut) {
      // A hang names no failing file, and re-running it alone would cost the
      // lane's whole limit again.
      await new Promise((res) => logStream.end(res));
      report.push({ lane: r.lane, outcome: 'red', items: [], note: `timed out at the lane's limit in \`${r.failedStep}\`: a hang is not re-run`, logPath: logStream.path });
      continue;
    }
    let stepIndex = Math.max(0, (r.ran ?? 1) - 1);
    let stepText = lastStepText(log, r.failedStep ?? '');
    for (; lane && stepIndex < lane.steps.length; stepIndex += 1) {
      const step = lane.steps[stepIndex];
      const label = `${step.cmd} ${step.args.join(' ')}`;
      const firstTry = stepText != null;
      let text = stepText;
      if (!firstTry) {
        // A step the lane never reached: run it now, alone (own log, so its
        // red files can be read); if it goes red, it gets the same one re-run.
        const stepLog = path.join(logDir, `${r.lane}.alone.step${stepIndex}.log`);
        const own = createWriteStream(stepLog);
        logStream.write(`\n-- ${label} (not reached in the lane; run alone, log ${stepLog}) --\n`);
        const ran = await runStep(step, { logStream: own, label });
        await new Promise((res) => own.end(res));
        items.push({ what: label, verdict: ran.code === 0 ? 'green' : 'red', ms: ran.ms });
        if (ran.code === 0) continue;
        text = readTail(stepLog);
      }
      const rr = step.rerun;
      if (!rr) {
        outcome = 'red';
        note = `\`${label}\` is not re-run (a static check or build: load does not turn it red)`;
        break;
      }
      const targets = rr.kind === 'step'
        ? [{ what: label, run: step }]
        : rr.files(text).map((f) => ({ what: f, run: { ...rr.command(f), env: step.env } }));
      if (targets.length === 0) {
        outcome = 'red';
        note = `\`${label}\` went red but no failing file could be read from its output`;
        break;
      }
      if (rr.kind !== 'step') {
        // Recover only when the tool's own failure count is exactly what the
        // named files account for; anything else failed somewhere unnamed.
        const { reported = null, covered = 0 } = rr.account ? rr.account(text) : {};
        if (reported == null || reported !== covered) {
          outcome = 'red';
          note = reported == null
            ? `\`${label}\`: the tool's own failure count could not be read from its output, so the files named there may not be all that failed`
            : `\`${label}\`: the tool reports ${reported} failure(s), the files named in its output account for ${covered}; the rest cannot be re-run by name`;
          break;
        }
      }
      for (const a of rr.alsoRun ?? []) {
        targets.push({ what: `${a.cmd} ${a.args.join(' ')}`, run: { ...a, env: step.env } });
      }
      let allGreen = true;
      for (const t of targets) {
        const tLabel = `${t.run.cmd} ${t.run.args.join(' ')}`;
        logStream.write(`\n-- re-run alone: ${tLabel} --\n`);
        const res = await runStep(t.run, { logStream, label: tLabel });
        const ok = (rr.okCodes ?? [0]).includes(res.code);
        items.push({ what: t.what, verdict: ok ? 'green-alone' : 'red-alone', ms: res.ms });
        if (!ok) allGreen = false;
      }
      if (!allGreen) {
        outcome = 'red';
        break;
      }
      stepText = null; // the next step was never reached in the lane
    }
    await new Promise((res) => logStream.end(res));
    report.push({ lane: r.lane, outcome, items, note, logPath: logStream.path });
  }
  return report;
}

function readTail(p) {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** The separate block both gates print. */
export function formatRerunReport(report, { rel = (p) => p } = {}) {
  if (report.length === 0) return '';
  const lines = ['', '  RE-RUN ALONE (each red file once, by itself, after every lane had ended):'];
  for (const r of report) {
    lines.push(`  ${r.lane}: ${r.outcome === 'green-alone' ? 'red under load, green alone' : 'still red'}   log: ${rel(r.logPath)}`);
    for (const it of r.items) {
      const v = { 'green-alone': 'red in the lane, green alone', 'red-alone': 'RED ALONE TOO', green: 'not reached in the lane, green alone', red: 'not reached in the lane, RED alone' }[it.verdict];
      lines.push(`      ${v.padEnd(36)} ${it.what}`);
    }
    if (r.note) lines.push(`      ${r.note}`);
  }
  return `${lines.join('\n')}\n`;
}
