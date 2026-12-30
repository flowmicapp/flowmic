#!/usr/bin/env node
// scripts/eval/speech-quality/compare-models.mjs — two vendor models over the
// same audio, side by side. Pure local computation: no network, no cost.
//
//   node scripts/eval/speech-quality/compare-models.mjs --names v5,v6 \
//     --stt-a en-v5-1.jsonl,en-v5-2.jsonl,ml-v5-1.jsonl --stt-b en-v6-1.jsonl,... \
//     [--polish-a pol-v5.jsonl,...] [--polish-b pol-v6.jsonl,...] [--out report.md]
//
// Every file is an output of run-stt.mjs / run-polish.mjs; repeats of one
// corpus are averaged per item, so an item is one vote however often it ran.
//
// What a row counts, and what it cannot see:
//   · error rate: the scorers' own edit distance (scoring.mjs for en/zh/mixed,
//     ml-scoring.mjs for the rest) after writing money the same way on both
//     sides ("$15" = "15 dollars"), because a changed written form is reported
//     by its own rows. Blind to casing and punctuation.
//   · value kept: every number group present in some accepted form.
//   · compact form: the written form most people would type (corpus `compact`,
//     corpus-formats.json only), as a case-sensitive substring.
//   · worse / better: items whose mean error count differs; `p` is a two-sided
//     sign test over those items. A large p means "not decided", not "equal".

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HERE, parseArgs, percentile, readJsonl } from './lib.mjs';
import * as base from './scoring.mjs';
import * as ml from './ml-scoring.mjs';

const args = parseArgs();
const [nameA, nameB] = String(args.names ?? 'a,b').split(',');
const files = (v) => (typeof v === 'string' ? v.split(',').filter(Boolean).flatMap((f) => readJsonl(resolve(f)).filter((r) => r.id && !r.variant)) : []);
// corpus-long.json comes last on purpose: it reuses the ids en-long-01..04 and zh-long-01
// of corpus.json, and the audio under those names is the later recording.
const items = new Map(['corpus.json', 'corpus-ml.json', 'corpus-en-audit.json', 'corpus-formats.json', 'corpus-long.json']
  .flatMap((f) => JSON.parse(readFileSync(join(HERE, f), 'utf8')).items).map((it) => [it.id, it]));
const isBase = (it) => ['en', 'zh', 'mixed'].includes(it.lang);

const money = (s) => String(s ?? '')
  .replace(/([$€£])\s?(\d[\d.,]*\d|\d)(\s(?:thousand|million|billion))?/gu, (_, c, n, w) => `${n}${w ?? ''} ${{ $: 'dollars', '€': 'euros', '£': 'pounds' }[c]}`);
function check(it, text) {
  const neutral = { ...it, reference: money(it.reference), numbers: it.numbers?.map((g) => g.map(money)) };
  const m = isBase(it) ? base : ml;
  const c = m.checks(neutral, money(text));
  const raw = m.checks(it, String(text ?? ''));
  return { edits: c.edits, refLen: c.refLen, numN: raw.numN ?? 0, numHit: raw.numHit ?? 0,
    compN: it.compact?.length ?? 0, compHit: (it.compact ?? []).filter((x) => String(text ?? '').includes(x)).length,
    termN: raw.termN, termHit: raw.termHit };
}

const GROUPS = [
  ['English', (it) => it.lang === 'en' && !it.tags.includes('formats')],
  ['Chinese', (it) => it.lang === 'zh' && !it.tags.includes('formats')],
  ['Mixed zh/en', (it) => it.lang === 'mixed' && !it.tags.includes('formats')],
  ...['fr', 'es', 'de', 'ja', 'ko', 'ru'].map((l) => [l, (it) => it.lang === l]),
  ['real voices (FLEURS, 6 languages)', (it) => it.tags.includes('fleurs')],
  ['tag: numbers (all languages)', (it) => it.tags.includes('numbers')],
  ['tag: jargon / names (all languages)', (it) => it.tags.includes('jargon') || it.tags.includes('names')],
  ['long presses (68-91 s)', (it) => it.tags.includes('long')],
  ['tag: self-correction (all languages)', (it) => it.tags.includes('self_correction')],
  ...['price', 'date', 'version', 'code', 'address', 'measure', 'hyphen'].map((t) => [`formats: ${t}`, (it) => it.tags.includes('formats') && it.tags.includes(t)]),
  ['dictated punctuation (all languages)', (it) => !!it.spoken_punct],
  ['ALL', () => true],
];

/** id -> mean of each count over the repeats. */
function perItem(rows, key) {
  const m = new Map();
  for (const r of rows) {
    const it = items.get(r.id);
    if (!it) continue;
    const c = check(it, r[key]);
    const e = m.get(r.id) ?? { n: 0, texts: [] };
    for (const [k, v] of Object.entries(c)) e[k] = (e[k] ?? 0) + v;
    e.n++; e.texts.push(r[key] ?? '');
    m.set(r.id, e);
  }
  for (const e of m.values()) for (const k of Object.keys(e)) if (k !== 'n' && k !== 'texts') e[k] /= e.n;
  return m;
}
function signP(w, b) {
  const n = w + b;
  if (n === 0) return 1;
  let c = 1, sum = 0;
  for (let i = 0; i <= Math.min(w, b); i++) { sum += c; c = (c * (n - i)) / (i + 1); }
  return Math.min(1, (2 * sum) / 2 ** n);
}
const md = [];
const line = (s = '') => md.push(s);
const table = (h, rows) => { line(`| ${h.join(' | ')} |`); line(`|${h.map(() => '---').join('|')}|`); for (const r of rows) line(`| ${r.join(' | ')} |`); line(); };
const share = (h, n) => (n ? `${((100 * h) / n).toFixed(1)}% (${+h.toFixed(1)}/${+n.toFixed(1)})` : '-');
const cell = (s) => String(s).replace(/\|/g, '/').replace(/\n/g, ' ⏎ ');

function compare(title, A, B) {
  line(`## ${title}`); line();
  const a = perItem(A.rows, A.key), b = perItem(B.rows, B.key);
  const ids = [...a.keys()].filter((id) => b.has(id));
  const rows = [];
  for (const [g, f] of GROUPS) {
    const sel = ids.filter((id) => f(items.get(id)));
    if (!sel.length) continue;
    const sum = (m, k) => sel.reduce((x, id) => x + m.get(id)[k], 0);
    const worse = sel.filter((id) => b.get(id).edits > a.get(id).edits).length, better = sel.filter((id) => b.get(id).edits < a.get(id).edits).length;
    rows.push([g, sel.length, share(sum(a, 'edits'), sum(a, 'refLen')), share(sum(b, 'edits'), sum(b, 'refLen')), `${worse} / ${better}`, signP(worse, better).toFixed(2),
      share(sum(a, 'numHit'), sum(a, 'numN')), share(sum(b, 'numHit'), sum(b, 'numN')), share(sum(a, 'compHit'), sum(a, 'compN')), share(sum(b, 'compHit'), sum(b, 'compN')),
      share(sum(a, 'termHit'), sum(a, 'termN')), share(sum(b, 'termHit'), sum(b, 'termN'))]);
  }
  table(['group', 'items', `errors ${nameA}`, `errors ${nameB}`, `${nameB} worse / better`, 'p', `value kept ${nameA}`, `value kept ${nameB}`, `compact form ${nameA}`, `compact form ${nameB}`, `terms exact ${nameA}`, `terms exact ${nameB}`], rows);
  const diff = ids.map((id) => ({ id, d: b.get(id).edits - a.get(id).edits, v: a.get(id).numHit - b.get(id).numHit, c: a.get(id).compHit - b.get(id).compHit })).filter((x) => x.d !== 0 || x.v !== 0 || x.c !== 0).sort((x, y) => y.d - x.d);
  line(`### Items that differ (positive = ${nameB} has more errors)`); line();
  table(['id', 'errors', 'value lost', 'compact lost', 'reference', nameA, nameB], diff.map((x) => [x.id, x.d.toFixed(1), x.v, x.c, cell(items.get(x.id).reference), ...[a, b].map((m) => cell([...new Set(m.get(x.id).texts)].join(' ‖ ')))]));
}

const sttA = files(args['stt-a']), sttB = files(args['stt-b']);
const polA = files(args['polish-a']).filter((r) => r.source !== 'ref'), polB = files(args['polish-b']).filter((r) => r.source !== 'ref');
line(`# ${nameA} vs ${nameB}`); line();
if (sttA.length && sttB.length) {
  compare('Recognition (after the final-text pipeline, before polish)', { rows: sttA, key: 'pipeline_text' }, { rows: sttB, key: 'pipeline_text' });
  line('### Timing (ms)'); line();
  table(['model', 'runs', 'first word p50', 'p90', 'release to final p50', 'p90', 'max', 'errors'], [[nameA, sttA], [nameB, sttB]].map(([n, rs]) => {
    const p = (k, q) => Math.round(percentile(rs.map((r) => r[k]), q) ?? -1);
    return [n, rs.length, p('ttft_ms', 50), p('ttft_ms', 90), p('release_to_final_ms', 50), p('release_to_final_ms', 90), p('release_to_final_ms', 100), rs.filter((r) => r.error).length];
  }));
}
for (const s of ['strict', 'smooth']) {
  const A = polA.filter((r) => r.strength === s), B = polB.filter((r) => r.strength === s);
  if (!A.length || !B.length) continue;
  compare(`Delivered text, polish ${s}`, { rows: A, key: 'output' }, { rows: B, key: 'output' });
  line(`### Polish outcome, ${s}`); line();
  const rows = [];
  for (const [g, f] of GROUPS) {
    const pick = (rs) => rs.filter((r) => items.get(r.id) && f(items.get(r.id)));
    const a = pick(A), b = pick(B);
    if (!a.length) continue;
    const rej = (rs) => share(rs.filter((r) => r.outcome === 'guard_reject').length, rs.length);
    const oth = (rs) => rs.filter((r) => !['guard_reject', 'applied', 'applied_unchanged'].includes(r.outcome)).length;
    rows.push([g, rej(a), rej(b), oth(a), oth(b)]);
  }
  table(['group', `rejected ${nameA}`, `rejected ${nameB}`, `timeout or error ${nameA}`, `timeout or error ${nameB}`], rows);
  for (const [n, rs] of [[nameA, A], [nameB, B]]) {
    line(`### Rejected, ${s}, ${n}`); line();
    table(['id', 'check', 'input (delivered as is)', 'model proposal'], rs.filter((r) => r.outcome === 'guard_reject').map((r) => [r.id, r.reason, cell(r.input), cell(r.candidate)]));
  }
}
const text = md.join('\n');
if (args.out) { writeFileSync(resolve(args.out), text); console.log(`[compare-models] wrote ${args.out}`); } else console.log(text);
