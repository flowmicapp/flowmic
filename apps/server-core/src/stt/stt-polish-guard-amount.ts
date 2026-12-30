// NR-435: 额 inside a word (金额, 余额, 额度) is content, not a hesitation.
//
// The Chinese content check (stt-polish-guard-cjk-tables.ts HAN_FILLERS and
// HAN_PARTICLES) skips every 额, because recognisers write the sound "er..."
// with it. So a polish that wrote 发票金额 as 发票金, or 额度 as 度, passed.
// This check reads only that character: a 额 that stands in a listed word must
// still be in the output, or another character read "e" must be there for it
// (额梨 -> 鄂梨). A 额 in no word is a hesitation and may go, as before.
//
// It only ever refuses; it is asked after everything else accepted
// (stt-polish-guard.ts checkMeaningPreserved), and not about a polish accepted
// as a self-correction, which may drop the words it corrects.

import { TRAD_SIMP_PAIR_LIST } from './stt-polish-guard-cjk-tables';
import { isOrdinaryWord } from './stt-polish-guard-ordinary';
import { hanReadings } from './stt-polish-guard-phonetic';
import { isRealHanWord } from './stt-polish-guard-realwords';

/** Said twice in a row is one word said twice: 金额金额 -> 金额. */
const REPEATED = /(\p{Script=Han}{2,6})[，,、\s啊呃嗯]*\1/gu;
/** Traditional to simplified, one way (the lists above hold simplified words); 额 is not in the table's pairs. */
const TO_SIMPLIFIED: ReadonlyMap<string, string> = new Map(
  TRAD_SIMP_PAIR_LIST.filter((p) => [...p].length === 2).map((p) => { const [s, t] = [...p] as [string, string]; return [t, s] as const; }));
const simplified = (s: string): string => [...s].map((c) => (c === '額' ? '额' : c === '餘' ? '余' : TO_SIMPLIFIED.get(c) ?? c)).join('');

/** Amounts the word lists do not hold. */
const AMOUNTS: ReadonlySet<string> = new Set(['免赔额', '交易额', '保额', '面额']);

function inWord(s: string, i: number): boolean {
  for (let a = Math.max(0, i - 3); a <= i; a++) {
    for (let b = Math.max(i + 1, a + 2); b <= Math.min(s.length, a + 4); b++) {
      const w = s.slice(a, b);
      if (AMOUNTS.has(w) || isRealHanWord(w) || isOrdinaryWord(w)) return true;
    }
  }
  return false;
}

/** True when the output lost a 额 that stood inside a word of the input. */
export function dropsAmountCharacter(raw: string, pol: string): boolean {
  if (!/[额額]/u.test(raw)) return false;
  const r = simplified(raw).replace(REPEATED, '$1');
  const p = simplified(pol);
  const words = [...r.matchAll(/额/gu)].filter((m) => inWord(r, m.index)).length;
  const left = [...p].filter((c) => c === '额').length;
  if (left >= words) return false;
  const otherE = (s: string): number => [...s].filter((c) => c !== '额' && c !== '呃' && (hanReadings(c) ?? []).includes('e')).length;
  return left + Math.max(0, otherE(p) - otherE(r)) < words;
}
