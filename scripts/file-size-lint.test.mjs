#!/usr/bin/env node
// Drill for verify/lint/file-size.mjs — the 800-line source cap (with a
// pinned, shrink-only "translation bloat debt" ratchet for files English-ized
// past the cap). Until this file existed it had no fixture test.
//
// `evaluateFile(relPath, lines, opts)` and `unseenPinnedEntries(seenSet)` were
// extracted from run() on 2026-09-02 (B2-A): pure functions taking a relative
// path and a line count, with no filesystem access, so this drill never has
// to write an 801-line file to disk.
//
// Exit codes follow scripts/run-script-tests.mjs: 0 PASS, 1 FAIL, 2 SKIP.

import { evaluateFile, unseenPinnedEntries, TRANSLATION_BLOAT_BASELINE, SRC_MAX, TEST_HTML_MAX } from '../verify/lint/file-size.mjs';
import fileSize from '../verify/lint/file-size.mjs';

let failures = 0;
const ok = (name, detail) => console.log(`  ok  ${name}${detail ? `  (${detail})` : ''}`);
const bad = (name, detail) => {
  failures += 1;
  console.log(`  FAIL  ${name}${detail ? `  (${detail})` : ''}`);
};
const check = (cond, name, detail) => (cond ? ok(name, detail) : bad(name, detail));

console.log(`=== §1 REVERSE CONTROL: a file at exactly the cap (${SRC_MAX}) is ok; ${SRC_MAX + 1} FAILs ===`);
{
  const atCap = evaluateFile('apps/desktop/src/lib/x.ts', SRC_MAX, {});
  check(atCap.kind === 'ok', 'exactly SRC_MAX lines is fine (cap is inclusive)', JSON.stringify(atCap));
  const overCap = evaluateFile('apps/desktop/src/lib/x.ts', SRC_MAX + 1, {});
  check(overCap.kind === 'over', 'SRC_MAX + 1 lines is over cap', JSON.stringify(overCap));
  check(overCap.message.includes(String(SRC_MAX + 1)), 'the message names the actual line count', overCap.message);
}

console.log('=== §2 negative control: a small file is fine ===');
{
  const ev = evaluateFile('apps/desktop/src/lib/small.ts', 10, {});
  check(ev.kind === 'ok', 'a 10-line file is well under cap', JSON.stringify(ev));
}

console.log(`=== §3 test files get the looser ${TEST_HTML_MAX}-line cap, not SRC_MAX ===`);
{
  const between = SRC_MAX + 50; // over SRC_MAX, under TEST_HTML_MAX
  const prod = evaluateFile('apps/desktop/src/lib/x.ts', between, {});
  check(prod.kind === 'over', `a production file at src_max+50 (${between}) is over its cap`, JSON.stringify(prod));
  const test = evaluateFile('apps/desktop/src/lib/x.test.ts', between, {});
  check(test.kind === 'ok', 'the SAME line count in a .test.ts file is fine under the looser cap', JSON.stringify(test));
}

console.log('=== §4 HTML demo files get the looser cap via the isHtml flag ===');
{
  const html = evaluateFile('docs/demo/board.html', SRC_MAX + 50, { isHtml: true });
  check(html.kind === 'ok', 'an HTML file under TEST_HTML_MAX is fine even over SRC_MAX', JSON.stringify(html));
}

// §5-§9 drive the pinned-entry rules with a FIXTURE baseline passed in, not
// with entry [0] of the real map: the real map is allowed to be empty (card
// PH-5 paid the last debt on 2026-12-16), and the rules must stay proven then.
const PINNED_PATH = 'apps/mobile/lib/src/fixture/pinned_bloat.dart';
const PINNED_LINES = SRC_MAX + 60;
const FIXTURE = new Map([[PINNED_PATH, PINNED_LINES]]);

console.log('=== §5 a pinned translation-bloat entry: at or under its pinned ceiling is ok-pinned ===');
{
  const ev = evaluateFile(PINNED_PATH, PINNED_LINES, { baseline: FIXTURE });
  check(ev.kind === 'ok-pinned', 'exactly at its pinned debt ceiling is fine', JSON.stringify(ev));
  const unpinned = evaluateFile(PINNED_PATH, PINNED_LINES, { baseline: new Map() });
  check(unpinned.kind === 'over', 'POSITIVE CONTROL: the same file with no pin is over the real cap', JSON.stringify(unpinned));
}

console.log('=== §6 REVERSE CONTROL: one line OVER a pinned ceiling is over-pin (debt may shrink, never grow) ===');
{
  const ev = evaluateFile(PINNED_PATH, PINNED_LINES + 1, { baseline: FIXTURE });
  check(ev.kind === 'over-pin', 'one line beyond the pinned ceiling is reported as growing debt', JSON.stringify(ev));
  check(ev.message?.includes('never grow'), 'the message states the ratchet direction', ev.message);
}

console.log('=== §7 REVERSE CONTROL: a pinned file back under the REAL cap is stale-pin, not silently ok ===');
{
  const ev = evaluateFile(PINNED_PATH, SRC_MAX - 5, { baseline: FIXTURE });
  check(ev.kind === 'stale-pin', 'a pinned file that shrank back under the real cap is reported, not silently accepted', JSON.stringify(ev));
  check(ev.message?.includes('delete its baseline entry'), 'the message tells the reader what to do', ev.message);
}

console.log('=== §8 unseenPinnedEntries: a baseline path never scanned (renamed/deleted) is reported (positive control) ===');
{
  const stale = unseenPinnedEntries(new Set(), FIXTURE);
  check(stale.length === 1 && stale[0].startsWith(PINNED_PATH), 'every pinned entry is reported when none were seen', JSON.stringify(stale));
}

console.log('=== §9 negative control: unseenPinnedEntries reports nothing when every pinned path was seen ===');
{
  const stale = unseenPinnedEntries(new Set([PINNED_PATH]), FIXTURE);
  check(stale.length === 0, 'no stale entries when the walk visited every pinned path', JSON.stringify(stale));
}

console.log('=== §9b an EMPTY baseline is a legal state ===');
{
  check(unseenPinnedEntries(new Set(), new Map()).length === 0, 'an empty baseline reports no stale pin');
  check(evaluateFile('apps/desktop/src/lib/x.ts', SRC_MAX, { baseline: new Map() }).kind === 'ok', 'an empty baseline leaves the real cap in force (at cap: ok)');
  check(evaluateFile('apps/desktop/src/lib/x.ts', SRC_MAX + 1, { baseline: new Map() }).kind === 'over', '...and over it: over');
  check(TRANSLATION_BLOAT_BASELINE instanceof Map, `the real baseline is a Map (${TRANSLATION_BLOAT_BASELINE.size} entr${TRANSLATION_BLOAT_BASELINE.size === 1 ? 'y' : 'ies'} today)`);
}

console.log('=== §10 the lint itself runs on the real repo and answers ===');
{
  const res = await fileSize();
  check(res.status === 'PASS', 'the real repo is within all caps', JSON.stringify(res));
  console.log(`  --  measured on this tree: ${res.status} — ${res.detail}`);
  check(res.detail.includes(`${TRANSLATION_BLOAT_BASELINE.size} pinned`), 'the PASS detail names the pinned-debt count', res.detail);
}

console.log(`\n${failures === 0 ? '✔' : '✘'} file-size drill — ${failures} assertion failure(s)`);
process.exit(failures === 0 ? 0 : 1);
