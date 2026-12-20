#!/usr/bin/env node
// Generates the everyday-word list behind apps/server-core/src/stt/stt-polish-guard-ordinary.ts
// (`isOrdinaryWord`): "is this form a word people say every day, in Chinese or
// English?"
//
//   node scripts/gen-everyday-words.mjs <jieba dict.txt> <SCOWL final/ directory>
//
// Sources (never fetched by this script: a build step that needs the network to
// reproduce a committed file is a defect on an offline box):
//   · Chinese: jieba 0.42.1 `jieba/dict.txt` (word, frequency, tag per line),
//     MIT License, Copyright (c) 2013 Sun Junyi; https://github.com/fxsjy/jieba
//     (the pip package ships the file). NOTICE section 8; licence text vendored
//     at scripts/vendor/jieba-LICENSE-mit.txt.
//   · English: SCOWL 2020.12.07 size 10 and 20 lists (english-words, the
//     american and british spelling lists, english-contractions), Copyright
//     Kevin Atkinson, permissive licence; http://wordlist.aspell.net/
//     (scowl-2020.12.07.tar.gz). NOTICE section 9; the whole Copyright file is
//     vendored at scripts/vendor/scowl-Copyright.txt.
//
// What is kept:
//   · zh multi-character words: of the ZH_TOP most frequent all-Han entries in
//     dict.txt, those with two or more characters, most frequent first;
//   · zh single characters: the ZH_SINGLES most frequent one-character entries
//     (a character counts as an everyday WORD only when it is one this often);
//   · zh additions: everyday words the 2013 jieba frequencies do not hold at
//     all, added by hand with the measurement that showed each one (below);
//   · en: every lowercase ASCII word (contractions included) in the SCOWL
//     size 10 and 20 lists named above, sorted;
//   · en additions: everyday words outside size 20, added by hand with the
//     measurement that showed each one (below).
// Why these sizes (measured 2026-12-16, card R3; numbers in the R3 report):
// with 20,000 / 1,000 the polish_when sound check keeps 54% of clean Chinese
// lines skippable against a 70-term vocabulary; 1,500 singles made 奥 an
// everyday word and lost 奥利门 -> Ollama. The jieba ranking comes from older
// news text, so modern words (麦克风, 光标) rank low: a known gap.
//
// Output (both written, both committed):
//   apps/server-core/src/stt/everyday-words.txt — THE data file, plain UTF-8
//     (format in its header), so another language can embed it as is;
//   apps/server-core/src/stt/everyday-words-data.ts — the same bytes as a
//     TypeScript string plus their SHA-256, pinned by
//     apps/server-core/test/stt-polish-guard-ordinary-list.test.ts.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TXT_OUT = join(ROOT, 'apps/server-core/src/stt/everyday-words.txt');
const TS_OUT = join(ROOT, 'apps/server-core/src/stt/everyday-words-data.ts');
const ZH_TOP = 20000;
const ZH_SINGLES = 1000;
/** Hand additions: [word, why]. Keep each one tied to a measurement. */
const ZH_ADDITIONS = [
  ['黄桃', 'R2 2026-12-16: a learned heard_as form for 黄条 that is an everyday word (8 of 38 trap sentences changed); absent from jieba dict.txt'],
];
const EN_ADDITIONS = [
  ['vulture', 'R1 2026-12-16: the model wrote Vultr over "The vulture circled over the desert." (R2 trap x27); SCOWL size 35, outside 10/20'],
  // A phrase counts only when it is listed whole: a run of everyday words is
  // also what a mishearing looks like ("lock store" for Rockstore, "cube
  // control" for kubectl, both repairs R1's tests keep).
  ['middle way', 'R2 2026-12-16: an English idiom; the model wrote middleware over "the middle way between the two plans" (trap x33)'],
];
const SCOWL_FILES = ['english-words.10', 'english-words.20', 'english-contractions.10', 'american-words.10', 'american-words.20', 'british-words.10', 'british-words.20'];

const [dictPath, scowlDir] = process.argv.slice(2);
if (!dictPath || !scowlDir) {
  console.error('usage: node scripts/gen-everyday-words.mjs <jieba dict.txt> <SCOWL final/ directory>');
  process.exit(2);
}
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

const dictBytes = readFileSync(dictPath);
const entries = [];
for (const line of dictBytes.toString('utf8').split('\n')) {
  const [word, freq] = line.trim().split(' ');
  if (word && /^\p{Script=Han}+$/u.test(word) && Number.isFinite(Number(freq))) entries.push([word, Number(freq)]);
}
if (entries.length < 300000) throw new Error(`gen-everyday-words: only ${entries.length} Han entries; is this jieba dict.txt?`);
// Most frequent first; ties keep the dictionary's order (stable sort).
entries.sort((a, b) => b[1] - a[1]);
const zhWords = entries.slice(0, ZH_TOP).filter(([w]) => [...w].length >= 2).map(([w]) => w);
const zhSingles = entries.filter(([w]) => [...w].length === 1).slice(0, ZH_SINGLES).map(([w]) => w);
const known = new Set(zhWords);
for (const [w] of ZH_ADDITIONS) if (known.has(w)) throw new Error(`gen-everyday-words: addition ${w} is already in the list; drop it`);

const en = new Set();
const scowlShas = [];
for (const f of SCOWL_FILES) {
  const bytes = readFileSync(join(scowlDir, f));
  scowlShas.push(`${f} ${sha256(bytes).slice(0, 16)}`);
  for (const w of bytes.toString('latin1').split('\n')) if (/^[a-z]+(?:'[a-z]+)?$/u.test(w.trim())) en.add(w.trim());
}
const enWords = [...en].sort();
for (const [w] of EN_ADDITIONS) if (en.has(w)) throw new Error(`gen-everyday-words: addition ${w} is already in the list; drop it`);

const header = [
  '# FlowMic everyday-word list (Chinese and English). GENERATED by scripts/gen-everyday-words.mjs; do not edit by hand.',
  `# zh source: jieba 0.42.1 dict.txt, sha256 ${sha256(dictBytes)}; MIT License, Copyright (c) 2013 Sun Junyi; see NOTICE section 8.`,
  `# en source: SCOWL 2020.12.07 size 10 and 20 (${scowlShas.join(', ')}); Copyright Kevin Atkinson; see NOTICE section 9.`,
  '# Format: UTF-8, LF line ends. Lines starting with # are comments. Every other line is one word, in five sections in this order:',
  `#   [zh-words]     ${zhWords.length} words of 2+ Han characters: the ones among the ${ZH_TOP} most frequent Han entries of dict.txt, most frequent first;`,
  `#   [zh-singles]   the ${ZH_SINGLES} most frequent one-character entries, most frequent first;`,
  `#   [zh-additions] ${ZH_ADDITIONS.length} everyday word(s) dict.txt lacks, added by FlowMic (reason on the comment line above each);`,
  `#   [en-words]     ${enWords.length} lowercase ASCII words of the SCOWL lists named above, sorted;`,
  `#   [en-additions] ${EN_ADDITIONS.length} everyday word(s) outside those lists, added by FlowMic (reason on the comment line above each).`,
];
const body = [
  '[zh-words]', ...zhWords,
  '[zh-singles]', ...zhSingles,
  '[zh-additions]', ...ZH_ADDITIONS.flatMap(([w, why]) => [`# ${why}`, w]),
  '[en-words]', ...enWords,
  '[en-additions]', ...EN_ADDITIONS.flatMap(([w, why]) => [`# ${why}`, w]),
];
const text = `${[...header, ...body].join('\n')}\n`;
const sha = sha256(Buffer.from(text, 'utf8'));
writeFileSync(TXT_OUT, text);
writeFileSync(TS_OUT, [
  '// GENERATED by scripts/gen-everyday-words.mjs from jieba and SCOWL; do not edit by hand.',
  '// The same bytes as everyday-words.txt (format and sources in that file\'s header).',
  '// Pinned by test/stt-polish-guard-ordinary-list.test.ts.',
  '',
  `export const EVERYDAY_WORDS_SHA256 = '${sha}';`,
  '',
  `export const EVERYDAY_WORDS_TABLE = ${JSON.stringify(text)};`,
  '',
].join('\n'));
console.log(`gen-everyday-words: zh ${zhWords.length} words + ${zhSingles.length} singles + ${ZH_ADDITIONS.length} additions, en ${enWords.length} + ${EN_ADDITIONS.length} additions; ${Buffer.byteLength(text)} bytes, sha256 ${sha}`);
