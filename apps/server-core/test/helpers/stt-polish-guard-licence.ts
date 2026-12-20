// Shared helpers for the split stt-polish-guard-licence test suite.
import { checkMeaningPreserved, type GuardOpts } from '../../src/stt/stt-polish-guard';

export const STRENGTHS = ['strict', 'smooth'] as const;
export const ok = (raw: string, pol: string, o: GuardOpts): boolean => checkMeaningPreserved(raw, pol, o).ok;

/** Yield to the Node event loop every `every` iterations so vitest worker RPC stays responsive. */
export function breathe(i: number, every = 200): Promise<void> {
  return i > 0 && i % every === 0 ? new Promise((r) => setImmediate(r)) : Promise.resolve();
}

export const yieldWorker = (): Promise<void> => new Promise((r) => setImmediate(r));

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
export const say = (n: number): string => (n === 2.5 ? 'two point five' : n === 2026 ? 'two thousand twenty six' : n < 20 ? ONES[n]!
  : n < 100 ? TENS[Math.floor(n / 10)]! + (n % 10 ? ` ${ONES[n % 10]}` : '')
    : `${ONES[Math.floor(n / 100)]} hundred${n % 100 ? ` and ${say(n % 100)}` : ''}`);

export const NS = [...Array(21).keys(), 21, 22, 29, 30, 40, 49, 99, 100, 105, 119, 120, 2.5, 2026];
// The character after the number (Han, space, comma, end, kana, Hangul), each with one term word.
export const NEXT: ReadonlyArray<readonly [string, string, string]> = [['了', 'node', 'Node'], [' 了', 'plan', 'Plan'],
  ['，然后', 'iphone', 'iPhone'], ['', 'node', 'Node'], ['です', 'plan', 'Plan'], ['개', 'iphone', 'iPhone']];
export const CATEGORIES = [undefined, 'coding'] as const;
export const numberOpts = (term: string, strength: 'strict' | 'smooth', cat: 'coding' | undefined): GuardOpts =>
  ({ strength, language: 'zh-CN', lineBreaks: false, declaredTerms: [term], ...(cat ? { appCategory: cat } : {}) });
