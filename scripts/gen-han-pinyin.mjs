#!/usr/bin/env node
// Generates the Han -> toneless pinyin table used by the polish check's
// phonetic match (apps/server-core/src/stt/stt-polish-guard-phonetic.ts).
//
//   node scripts/gen-han-pinyin.mjs <path to Unihan.zip or Unihan_Readings.txt>
//
// The source is the Unicode Han Database (Unihan), published by Unicode, Inc.
// under the Unicode License v3 (attribution in NOTICE, section 7; license text
// vendored at scripts/vendor/unicode-LICENSE-v3.txt). Download:
//   https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip
// The generator never fetches anything itself: a build step that needs the
// network to reproduce a committed file is a defect on an offline box.
//
// Output (both written, both committed):
//   apps/server-core/src/stt/han-pinyin.txt
//       THE data file. Plain UTF-8 text so a Rust program can embed it with
//       include_str! and parse it in a few lines. Format, documented in the
//       file's own header:
//         lines starting with '#' are comments;
//         every other line is  <syllable> TAB <primary chars> TAB <other chars>
//       <syllable> is toneless pinyin in lowercase ASCII, with u-umlaut
//       written 'v' (lv, nv, lve). A character's PRIMARY reading is the
//       first kMandarin value; its OTHER readings are any further kMandarin
//       value plus every kHanyuPinlu reading (readings attested in the
//       frequency corpus, e.g. zhong/chong). Each character is primary on
//       exactly one line. Lines sorted by syllable, characters by code point.
//   apps/server-core/src/stt/stt-polish-guard-pinyin-data.ts
//       The same bytes as a TypeScript string, plus their SHA-256, so the
//       relay needs no file I/O and no bundler loader. The checksum test
//       (apps/server-core/test/stt-polish-guard-phonetic-data.test.ts) pins
//       that the two copies are identical and that neither was hand-edited.
//
// Coverage: every character in CJK Unified Ideographs (U+4E00-U+9FFF),
// Extension A (U+3400-U+4DBF) and the Compatibility Ideographs block that has
// a kMandarin reading. Supplementary-plane extensions (B onwards) are left out:
// speech engines do not write them, and a character absent from the table
// makes the phonetic match answer "no" (fail closed), never "yes".

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TXT_OUT = join(ROOT, 'apps/server-core/src/stt/han-pinyin.txt');
const TS_OUT = join(ROOT, 'apps/server-core/src/stt/stt-polish-guard-pinyin-data.ts');

const src = process.argv[2];
if (!src) {
  console.error('usage: node scripts/gen-han-pinyin.mjs <Unihan.zip | Unihan_Readings.txt>');
  console.error('download: https://www.unicode.org/Public/UCD/latest/ucd/Unihan.zip');
  process.exit(2);
}

const srcBytes = readFileSync(src);
const srcSha = createHash('sha256').update(srcBytes).digest('hex');
const readings = src.endsWith('.zip')
  ? execFileSync('unzip', ['-p', src, 'Unihan_Readings.txt'], { maxBuffer: 1 << 28 }).toString('utf8')
  : srcBytes.toString('utf8');

const version = /^# Unicode Version (\S+)/mu.exec(readings)?.[1];
const date = /^# Date: (.+?) GMT/mu.exec(readings)?.[1];
if (!version) throw new Error('gen-han-pinyin: no "# Unicode Version" line in the source; is this Unihan_Readings.txt?');

const inScope = (cp) => (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0xf900 && cp <= 0xfaff);

/** Toneless lowercase pinyin; u-umlaut -> v; anything else non-ASCII is a defect. */
function toneless(s) {
  const out = s.normalize('NFD').toLowerCase().replace(/ü/gu, 'v').replace(/\p{M}/gu, '');
  if (!/^[a-z]+$/u.test(out)) throw new Error(`gen-han-pinyin: unexpected reading "${s}" -> "${out}"`);
  return out;
}

const mandarin = new Map();
const pinlu = new Map();
for (const line of readings.split('\n')) {
  const m = /^U\+([0-9A-F]+)\t(kMandarin|kHanyuPinlu)\t(.+)$/u.exec(line);
  if (!m) continue;
  const cp = parseInt(m[1], 16);
  if (!inScope(cp)) continue;
  const values = m[3].trim().split(/\s+/u);
  if (m[2] === 'kMandarin') mandarin.set(cp, values.map(toneless));
  else pinlu.set(cp, values.map((v) => toneless(v.replace(/\(\d+\)$/u, ''))));
}

const primary = new Map(); // syllable -> code points
const other = new Map();
const add = (map, syl, cp) => { if (!map.has(syl)) map.set(syl, []); map.get(syl).push(cp); };
for (const [cp, values] of mandarin) {
  const first = values[0];
  add(primary, first, cp);
  const rest = new Set([...values.slice(1), ...(pinlu.get(cp) ?? [])]);
  rest.delete(first);
  for (const syl of rest) add(other, syl, cp);
}

const syllables = [...new Set([...primary.keys(), ...other.keys()])].sort();
const chars = (cps) => (cps ?? []).sort((a, b) => a - b).map((cp) => String.fromCodePoint(cp)).join('');
const header = [
  '# FlowMic Han to toneless pinyin table. GENERATED by scripts/gen-han-pinyin.mjs; do not edit by hand.',
  `# Source: Unicode Han Database (Unihan) ${version}${date ? `, ${date} GMT` : ''}, fields kMandarin and kHanyuPinlu;`,
  `# Unihan source file sha256 ${srcSha} (${basename(src)}).`,
  '# Copyright Unicode, Inc. Unicode License v3 (https://www.unicode.org/license.txt); see NOTICE section 7.',
  '# Format: UTF-8, LF line ends. Lines starting with # are comments. Every other line is',
  '#   <syllable> TAB <characters whose primary reading this is> TAB <characters with this as another reading>',
  '# Syllables are toneless lowercase ASCII pinyin, u-umlaut written v. Each character is primary on exactly one line.',
  `# ${mandarin.size} characters (CJK Unified Ideographs, Extension A, Compatibility Ideographs), ${syllables.length} syllables.`,
];
const body = syllables.map((s) => `${s}\t${chars(primary.get(s))}\t${chars(other.get(s))}`);
const text = `${[...header, ...body].join('\n')}\n`;
const sha = createHash('sha256').update(text, 'utf8').digest('hex');

writeFileSync(TXT_OUT, text);
writeFileSync(TS_OUT, [
  '// GENERATED by scripts/gen-han-pinyin.mjs from Unihan; do not edit by hand.',
  '// The same bytes as han-pinyin.txt (format and source in that file\'s header).',
  '// Pinned by test/stt-polish-guard-phonetic-data.test.ts.',
  '',
  `export const HAN_PINYIN_SHA256 = '${sha}';`,
  '',
  `export const HAN_PINYIN_TABLE = ${JSON.stringify(text)};`,
  '',
].join('\n'));
console.log(`gen-han-pinyin: ${mandarin.size} characters, ${syllables.length} syllables, ${Buffer.byteLength(text)} bytes, sha256 ${sha}`);
