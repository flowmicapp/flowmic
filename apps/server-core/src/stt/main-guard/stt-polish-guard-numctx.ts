// VERBATIM main 547fb222c apps/server-core/src/stt/stt-polish-guard-numctx.ts (fourth review, full proof).
// Main's polish check, frozen: a line with no licensed term unit is accepted only if
// this accepts it too (stt-polish-guard.ts checkMeaningPreserved). Only import paths and
// the "CHEAP" stretches differ; test/stt-polish-guard-main-frozen.test.ts undoes them and checks the hash.
import { beforeSpaces, runStart } from '../stt-guard-look-back'; // CHEAP import
// NR-245 (GUARD-2, 2026-10-13): a number belongs to what it counts.
//
// 「三个苹果五个梨」 -> 「三个梨五个苹果」 keeps the values in order (3, 5), every
// character count and every closed-class count, so smooth accepted it: the
// open-class budget saw a handful of changed characters. What changed is
// which noun each number counts. The QP-1 numbers gate already compares the
// values as a SEQUENCE for exactly this reason (nr118-017, 「三个苹果五个梨」 ->
// 「5个苹果3个梨」); this is the other half — the values stay, the nouns move.
//
// Each number gets the word it counts (after it: skip one measure word, then
// up to two Han characters or one Latin word) and the word it follows. A swap
// is two numbers with different values whose contexts trade places between
// input and output. An edit that only rewrites a context (「三个呃苹果」 ->
// 「三个苹果」) is not a swap, so filler removal next to a number is untouched.
import { readNumbers } from './stt-polish-guard-numbers';

const MEASURE = new RegExp(`^[${'个位只条张本件台辆家次天年月周岁块元斤米'}]`, 'u');
const STOP = /[\s，。,.!?！？；;:：、¤]/u;

function afterContext(surface: string, end: number): string {
  let rest = surface.slice(end).replace(/^\s+/u, '');
  rest = rest.replace(MEASURE, '');
  const latin = /^\p{Script=Latin}+/u.exec(rest);
  if (latin) return latin[0].toLowerCase();
  let out = '';
  for (const c of rest) {
    if (!/\p{Script=Han}/u.test(c) || STOP.test(c) || /[零〇一幺二两三四五六七八九十百千万亿]/u.test(c) || out.length >= 2) break;
    out += c;
  }
  return out;
}

function beforeContext(surface: string, at: number): string {
// CHEAP
  const end = beforeSpaces(surface, at);
  const latin = runStart(surface, end, /\p{Script=Latin}/u);
  if (latin < end) return surface.slice(latin, end).toLowerCase();
// CHEAP end
  let out = '';
// CHEAP
  for (const c of [...surface.slice(Math.max(0, end - 8), end)].reverse()) { // three characters at most are looked at
// CHEAP end
    if (!/\p{Script=Han}/u.test(c) || STOP.test(c) || /[零〇一幺二两三四五六七八九十百千万亿第]/u.test(c) || out.length >= 2) break;
    out = c + out;
  }
  return out;
}

function swapped(values: readonly string[], a: readonly string[], b: readonly string[]): boolean {
// CHEAP
  // By what a number counted before and counts now, not every number against every number.
  const by = new Map<string, Set<string>>();
  const pair = (x: string, y: string): string => `${x}|${y}`;
  a.forEach((x, i) => {
    const y = b[i];
    if (!x || !y || x === y) return;
    const seen = by.get(pair(x, y));
    if (seen === undefined) by.set(pair(x, y), new Set([values[i]!])); else seen.add(values[i]!);
  });
  return a.some((x, i) => {
    const y = b[i];
    const other = x && y && x !== y ? by.get(pair(y, x)) : undefined;
    return other !== undefined && (other.size > 1 || !other.has(values[i]!));
  });
// CHEAP end
}

/** True when two numbers with different values trade the nouns they count.
 *  Only meaningful once the value sequences are equal (numberDrift false). */
export function numberSubjectSwap(raw: string, polished: string, lang?: string): boolean {
  const a = readNumbers(raw, lang);
  const b = readNumbers(polished, lang);
  if (a.spans.length !== b.spans.length || a.spans.length < 2) return false;
  const values = a.spans.map((s) => s.value);
  if (!b.spans.every((s, i) => s.value === values[i])) return false;
  const afterA = a.spans.map((s) => afterContext(a.surface, s.end));
  const afterB = b.spans.map((s) => afterContext(b.surface, s.end));
  const beforeA = a.spans.map((s) => beforeContext(a.surface, s.at));
  const beforeB = b.spans.map((s) => beforeContext(b.surface, s.at));
  return swapped(values, afterA, afterB) || swapped(values, beforeA, beforeB);
}
