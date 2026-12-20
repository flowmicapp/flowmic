// Rule 7 of the compose output guard (organize only): invented numbers.
//
// 800-line cap: the 「rule 7: numerals available from the source」 section of
// output-guard.ts moved here VERBATIM (CJK_DIGIT … availableNumbers and
// DIGIT_RUN_RE, comments included), byte-for-byte with no edit; only the call
// site in `guardComposeOutput` changed, to `inventedNumbers` below.
//
// ORG-NUM-GUARD (2026-12-10). What the rule is for: catching a changed VALUE
// (340 -> 304, a dropped or invented figure). What it used to also reject,
// measured on the production prompts and models (bakeoff rows of 2026-12-10,
// fixtures in test/fixtures/organize-number-notation-2026-12-10.json): the SAME
// value written in another notation —
//   · English number words as digits ("three hundred and forty" -> 340);
//   · a grouped number read as two ("一万四千" -> "14,000" was 14 and 000);
//   · a clock time ("凌晨两点" -> "2:00" had an unexplained 00);
//   · list numbering the model adds when it organizes into points (1. 2. 3.).
// Every model, the production one included, was blocked on the same English
// item. The user sees 「AI 生成的内容不符合要求，已自动拦截并保留原文。」
// (COMPOSE_OUTPUT_REJECTED in packages/protocol/src/error-codes.ts).
//
// THE SHAPE OF THE FIX — monotone, on purpose. Each digit-bearing token of the
// output is accepted if EITHER the pre-2026-12-10 test accepts every digit run
// in it (`availableNumbers` + verbatim substring, unchanged) OR the token's
// VALUE, read in its own notation, is a value the source states. So no output
// the old rule accepted can be rejected now, and the only new acceptances are
// value equalities. The one thing removed from consideration entirely is a
// line-leading enumerator in a consistent 1, 2, 3 … sequence (`listMarkers`).
//
// Reused, not re-written: the realtime polish guard's number reader
// (stt/stt-polish-guard-numbers.ts `readNumbers` — Arabic digits with grouping
// and 万/k scales, Chinese numerals incl. 两千五 / 二零二六, English cardinal
// words, the fr/es/de/ru/ko words and formats of stt-polish-guard-numwords.ts)
// reads the SOURCE; `localNumberSurface` from that same family reads a decimal-
// comma language's output token; `parseHanNumber` reads a Chinese clock hour.
// What this file adds on top is only what that reader does not do because the
// realtime polish never needed it: English ordinals, "half" and "point five",
// spoken years, clock times, dates with a month name, and list numbering.
//
// Kept rejected on purpose (pinned by test/compose-guard-number-notation.test.ts):
//   · "a couple of thousand" / "a few hundred" -> any digit: the source does not
//     state a value, so no digit can be proven equal to it;
//   · a 12-hour time written as 24-hour (两点 -> 14:00, or 02:00) unless the
//     source names the period (下午 / pm / in the afternoon …);
//   · a lone "1." with no "2." after it, and a broken sequence (1. 2. 4.):
//     those numbers stay content.

import { parseHanNumber, readNumbers } from '../stt/stt-polish-guard-numbers';
import { localNumberSurface } from '../stt/stt-polish-guard-numwords';
import { baseLanguage } from '../stt/stt-polish-guard-lang';

// ─── rule 7: numerals available from the source ─────────────────────────────

const CJK_DIGIT: Readonly<Record<string, number>> = {
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
  '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
};
const CJK_UNIT: Readonly<Record<string, number>> = { '十': 10, '百': 100, '千': 1000 };
const CJK_BIG: Readonly<Record<string, number>> = { '万': 10000, '亿': 100000000 };
const CJK_NUM_RE = /[零〇一二两三四五六七八九十百千万亿]+/gu;

/**
 * Value of one run of Chinese numerals, or null if the run is not a number
 * (「万一」 "just in case" and 「十分」 "extremely" and similar are ordinary
 * words that happen to be spelled with numeral characters — returning null for
 * anything malformed keeps them from minting phantom "available" numbers).
 */
function cjkNumeralValue(run: string): number | null {
  let total = 0;
  let section = 0;
  let digit = 0;
  let sawAny = false;
  for (const ch of run) {
    if (ch in CJK_DIGIT) {
      digit = CJK_DIGIT[ch] as number;
      sawAny = true;
    } else if (ch in CJK_UNIT) {
      const unit = CJK_UNIT[ch] as number;
      // 十五 (shí wǔ) = 15: a bare 十 (ten) leads with an implicit one.
      section += (digit === 0 ? 1 : digit) * unit;
      digit = 0;
      sawAny = true;
    } else if (ch in CJK_BIG) {
      const big = CJK_BIG[ch] as number;
      section += digit;
      total += section * big;
      section = 0;
      digit = 0;
      sawAny = true;
    } else {
      return null;
    }
  }
  if (!sawAny) return null;
  return total + section + digit;
}

/**
 * Every number the output is ALLOWED to contain, given the source.
 *
 * 🔴 The CJK-numeral trap, handled explicitly. 「三」 ("three") legitimately
 * becomes "3" when speech is tightened into writing, and a rule that fired on
 * that would be switched off within a week — which is strictly worse than not having the rule,
 * because it takes the invented-fact detector with it. So the source's Chinese
 * numerals are converted and counted as available, and only digits that are
 * neither in the source verbatim nor derivable from it are treated as invented.
 */
function availableNumbers(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(CJK_NUM_RE)) {
    const run = m[0];
    // The run as ONE number: 「二十五」 (twenty-five) → 25.
    const v = cjkNumeralValue(run);
    if (v !== null) out.add(String(v));
    // …and every numeral inside it on its own. A run is not necessarily a single
    // number: 「一二三」 is an enumeration ("one, two, three") that tightens to
    // "1 2 3", and reading it only as the integer 3 would flag "1" and "2" as
    // invented — the exact CJK-numeral false reject this rule must not commit.
    // Being generous here is the safe direction: a missed invented digit costs a
    // report line, a false reject costs the user their sentence.
    for (const ch of run) {
      if (ch in CJK_DIGIT) out.add(String(CJK_DIGIT[ch] as number));
      else if (ch in CJK_UNIT) out.add(String(CJK_UNIT[ch] as number));
      else if (ch in CJK_BIG) out.add(String(CJK_BIG[ch] as number));
    }
  }
  return out;
}

const DIGIT_RUN_RE = /\d+/gu;

// ─── ORG-NUM-GUARD: values the source states ────────────────────────────────

/** Canonical decimal string: "0.50" -> "0.5", "14.0" -> "14", "007" -> "7". */
function canon(intPart: string, frac = ''): string | null {
  if (!/^\d+$/u.test(intPart) || !/^\d*$/u.test(frac)) return null;
  const i = BigInt(intPart).toString();
  let end = frac.length;
  while (end > 0 && frac[end - 1] === '0') end -= 1;
  const f = frac.slice(0, end);
  return f === '' ? i : `${i}.${f}`;
}

/** value × scale, exactly, as a canonical string. */
function scaled(value: string, scale: bigint): string | null {
  const [i = '', f = ''] = value.split('.');
  const denom = 10n ** BigInt(f.length);
  const n = BigInt(i + f) * scale;
  return n % denom === 0n ? (n / denom).toString() : canon((n / denom).toString(), (n % denom).toString().padStart(f.length, '0'));
}

const EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const EN_TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const EN_SCALE_WORDS = ['hundred', 'thousand', 'million', 'billion'];
const EN_NUMBER_WORD = new Set([...EN_ONES, ...EN_TENS, ...EN_SCALE_WORDS]);

// Ordinals -> cardinals, so `readNumbers` reads them ("twenty-first" -> 21,
// "the tenth of December" -> 10). "second" is also a unit of time ("wait a
// second"): it is an ordinal only after a tens word, after "the", or before "of".
const EN_ORDINAL: Readonly<Record<string, string>> = {
  first: 'one', third: 'three', fourth: 'four', fifth: 'five', sixth: 'six', seventh: 'seven', eighth: 'eight',
  ninth: 'nine', tenth: 'ten', eleventh: 'eleven', twelfth: 'twelve', thirteenth: 'thirteen', fourteenth: 'fourteen',
  fifteenth: 'fifteen', sixteenth: 'sixteen', seventeenth: 'seventeen', eighteenth: 'eighteen', nineteenth: 'nineteen',
  twentieth: 'twenty', thirtieth: 'thirty', fortieth: 'forty', fiftieth: 'fifty', sixtieth: 'sixty',
  seventieth: 'seventy', eightieth: 'eighty', ninetieth: 'ninety', hundredth: 'hundred', thousandth: 'thousand',
};
const EN_ORDINAL_RE = new RegExp(`(?<![\\p{L}])(${Object.keys(EN_ORDINAL).join('|')})(?![\\p{L}])`, 'giu');
const EN_SECOND_RE = new RegExp(`(?<=(?:${EN_TENS.join('|')})[\\s-]|(?<![\\p{L}])the\\s)second(?![\\p{L}])|(?<![\\p{L}])second(?=\\s+of(?![\\p{L}]))`, 'giu');

/** A scale word ("hundred", "thousand" …) states a value only after a number
 *  ("three hundred"), or after "a" / "an" ("a hundred"). "a few hundred",
 *  "a couple of thousand", "several million" do not: the word is masked so
 *  `readNumbers` cannot read it as 1 × 100 / 1 × 1000. */
function maskUnstatedScales(s: string): string {
  return s.replace(/(?<![\p{L}])(hundred|thousand|million|billion)(?![\p{L}])/giu, (m, _w: string, at: number) => {
    // Anchored left of [.,]* so long non-space runs cannot restart quadratically.
    const prev = /(?:^|[^\p{L}\d.,])[.,]*([\p{L}\d][\p{L}\d.,]*)[\s-]+$/u.exec(s.slice(Math.max(0, at - 24), at))?.[1]?.toLowerCase();
    const stated = prev !== undefined && (/^\d/u.test(prev) || prev === 'a' || prev === 'an' || EN_NUMBER_WORD.has(prev));
    return stated ? m : '_'.repeat(m.length);
  });
}

const DIGIT_WORD: Readonly<Record<string, string>> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const POINT_RE = new RegExp(`^\\s+point((?:\\s+(?:${Object.keys(DIGIT_WORD).join('|')}))+)(?![\\p{L}])`, 'iu');

/**
 * Every value the source states, as canonical strings: what `readNumbers`
 * reads (percent signs dropped; the rule never distinguished 5 from 5%), plus
 * English ordinals, "half" (0.5, and N and a half), "N point D…" decimals,
 * Arabic decimals as one value, and spoken years ("twenty twenty-six" -> 2026).
 */
function statedValues(source: string, lang: string | undefined): Set<string> {
  // Fourth review, full proof: a value is stated only if main's reader reads it
  // too (a number word glued to Han: "twenty two了" is 22 for one reader, 20 for
  // main's). Organize and translate may refuse more than main, never accept more.
  const main = statedUnder(source, lang, true);
  return new Set([...statedUnder(source, lang, false)].filter((v) => main.has(v)));
}

function statedUnder(source: string, lang: string | undefined, mainReader: boolean): Set<string> {
  const out = new Set<string>();
  const text = maskUnstatedScales(
    source.replace(EN_SECOND_RE, 'two').replace(EN_ORDINAL_RE, (w: string) => EN_ORDINAL[w.toLowerCase()] ?? w),
  );
  const reading = readNumbers(text, lang, mainReader);
  for (const v of reading.values) {
    const m = /^(\d+)%?$/u.exec(v);
    if (m) out.add(canon(m[1]!)!);
  }
  const s = reading.surface;
  const runs = new Map<string, { at: number; end: number; values: string[] }>();
  for (const sp of reading.spans) {
    if (!/^\d+$/u.test(sp.value)) continue;
    const key = `${sp.at}:${sp.end}`;
    const run = runs.get(key) ?? { at: sp.at, end: sp.end, values: [] };
    run.values.push(sp.value);
    runs.set(key, run);
  }
  for (const { at, end, values } of runs.values()) {
    const last = values[values.length - 1]!;
    const after = s.slice(end, end + 48);
    if (/^\s+and\s+a\s+half(?![\p{L}])/iu.test(after)) out.add(canon(last, '5')!);
    const point = POINT_RE.exec(after);
    if (point) out.add(canon(last, point[1]!.trim().split(/\s+/u).map((w) => DIGIT_WORD[w.toLowerCase()]).join(''))!);
    // Spoken years: "nineteen ninety-nine", "twenty twenty-six" read as two
    // values. Words only — "12.15" is also two spans and is not a year.
    const [a, b] = values.map(Number);
    const spoken = /^[\p{L}\s-]+$/u.test(s.slice(at, end));
    if (spoken && values.length === 2 && a! >= 10 && a! <= 99 && b! >= 10 && b! <= 99) out.add(String(a! * 100 + b!));
  }
  if (/(?<![\p{L}])half(?![\p{L}])/iu.test(s)) out.add('0.5');
  // Match the whole digit/comma run with an optional decimal tail so long digit runs never restart O(N^2).
  for (const m of localNumberSurface(source, lang).matchAll(/(\d[\d,]*)(?:\.(\d+))?/gu)) {
    if (m[2] === undefined) continue;
    const v = canon(m[1]!.replace(/,/gu, ''), m[2]);
    if (v !== null) out.add(v);
  }
  return out;
}

// ─── clock times ────────────────────────────────────────────────────────────

type Period = 'am' | 'pm' | null;

/** What the source proves about clock times. `clock12`: "h:mm" as said on a
 *  12-hour clock (1-12); `clock24`: "H:mm" only where the source proves it
 *  (a named period, or an hour that can only be 24-hour). */
interface Clock { clock12: Set<string>; clock24: Set<string> }

function addTime(c: Clock, h: number, m: number, period: Period): void {
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 24 || m < 0 || m > 59) return;
  const mm = String(m).padStart(2, '0');
  if (h === 0 || h >= 13) { c.clock24.add(`${h % 24}:${mm}`); return; }
  c.clock12.add(`${h}:${mm}`);
  if (period === 'am') c.clock24.add(`${h === 12 ? 0 : h}:${mm}`);
  if (period === 'pm') c.clock24.add(`${h === 12 ? 12 : h + 12}:${mm}`);
}

const HAN_NUM = '[零〇一二两三四五六七八九十]{1,3}';
const ZH_PERIODS: Readonly<Record<string, Period>> = {
  凌晨: 'am', 清晨: 'am', 早晨: 'am', 早上: 'am', 上午: 'am', 午前: 'am', 明早: 'am',
  下午: 'pm', 傍晚: 'pm', 晚上: 'pm', 今晚: 'pm', 明晚: 'pm', 昨晚: 'pm', 午後: 'pm',
  中午: null, 夜里: null, 半夜: null,
};
const ZH_TIME_RE = new RegExp(
  `(?:(${Object.keys(ZH_PERIODS).join('|')})\\s*)?(?<![零〇一二两三四五六七八九十百千万\\d])(${HAN_NUM}|\\d{1,2})\\s*[点點时時]`
  + `(?:\\s*(半|一刻|三刻|整|钟|鐘|(${HAN_NUM}|\\d{1,2})\\s*(分)?))?`,
  'gu',
);
// A Chinese "N点" with no period is a time only in a time context: 三点意见 is
// "three points", 有一点 is "a little".
const ZH_TIME_BEFORE = /(?:今天|明天|后天|昨天|前天|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|[号日]|到|在|于|约|从|至|改到|改成|推到|定在|提前到|每天)\s*$/u;
const ZH_TIME_AFTER = /^(?:开会|开始|出发|见|前|后|之前|之后|左右|准时|到|集合|上班|下班|起床|睡觉|截止)/u;

function hanOrDigits(s: string): number | null {
  if (/^\d+$/u.test(s)) return Number(s);
  const v = parseHanNumber(s);
  return v === null ? null : Number(v);
}

function chineseTimes(source: string, c: Clock): void {
  for (const m of source.matchAll(ZH_TIME_RE)) {
    const [whole, periodWord, hourText, tail, minuteText, fen] = m;
    const h = hanOrDigits(hourText!);
    if (h === null) continue;
    let minute = 0;
    if (tail === '半') minute = 30;
    else if (tail === '一刻') minute = 15;
    else if (tail === '三刻') minute = 45;
    else if (minuteText !== undefined) {
      const v = hanOrDigits(minuteText);
      if (v === null) continue;
      // 一点五 is 1.5, not 1:05: a bare minute needs 分, two digits, or a 零.
      if (fen === undefined && v < 10 && !/^[零〇0]/u.test(minuteText)) continue;
      minute = v;
    }
    let period: Period = periodWord !== undefined ? ZH_PERIODS[periodWord] ?? null : null;
    if (periodWord === '中午' && h >= 1 && h <= 3) period = 'pm';
    if (periodWord === undefined && tail === undefined) {
      const before = source.slice(0, m.index);
      const after = source.slice(m.index + whole.length);
      if (!ZH_TIME_BEFORE.test(before) && !ZH_TIME_AFTER.test(after)) continue;
    }
    addTime(c, h, minute, period);
  }
}

const EN_HOUR = `(\\d{1,2}|${EN_ONES.slice(1, 13).join('|')})`;
const EN_MINUTE = `(\\d{2}|oh[\\s-]+(?:${EN_ONES.slice(1, 10).join('|')})|(?:${EN_TENS.slice(0, 4).join('|')})(?:[\\s-]+(?:${EN_ONES.slice(1, 10).join('|')}))?|${EN_ONES.slice(10, 20).join('|')})`;
const EN_PERIOD_AFTER = /^\s*(?:([ap])\.?\s?m(?![\p{L}])\.?|in\s+the\s+(morning|afternoon|evening)|(at\s+night|tonight))/iu;

function enValue(word: string): number | null {
  const w = word.toLowerCase().replace(/^oh[\s-]+/u, '');
  if (/^\d+$/u.test(w)) return Number(w);
  const vs = readNumbers(w).values;
  return vs.length === 1 && /^\d+$/u.test(vs[0]!) ? Number(vs[0]) : null;
}

function periodAfter(after: string): { period: Period; hit: boolean } {
  const p = EN_PERIOD_AFTER.exec(after);
  if (!p) return { period: null, hit: false };
  if (p[1]) return { period: p[1].toLowerCase() === 'a' ? 'am' : 'pm', hit: true };
  if (p[2]) return { period: p[2].toLowerCase() === 'morning' ? 'am' : 'pm', hit: true };
  return { period: 'pm', hit: true };
}

const EN_CLOCK_RE = new RegExp(`(?<![\\p{L}\\d])${EN_HOUR}(?:(?::|\\s+)${EN_MINUTE})?(?=\\s*(?:o['’]?clock|[ap]\\.?\\s?m(?![\\p{L}])|in\\s+the\\s+(?:morning|afternoon|evening)|at\\s+night|tonight))`, 'giu');
const EN_AT_RE = new RegExp(`(?<![\\p{L}])at\\s+${EN_HOUR}(?:(?::|\\s+)${EN_MINUTE})?(?![\\p{L}\\d])`, 'giu');
const EN_AT_END = /^\s*(?:$|[.,;:!?)]|(?:today|tomorrow|tonight|then|and|or|on|sharp)(?![\p{L}]))/iu;
const EN_PAST_RE = new RegExp(`(?<![\\p{L}])(half|quarter)\\s+(past|to)\\s+${EN_HOUR}(?![\\p{L}\\d])`, 'giu');

function englishTimes(source: string, c: Clock): void {
  const add = (hourText: string, minuteText: string | undefined, after: string): void => {
    const h = enValue(hourText);
    const m = minuteText === undefined ? 0 : enValue(minuteText);
    if (h !== null && m !== null) addTime(c, h, m, periodAfter(after).period);
  };
  for (const m of source.matchAll(EN_CLOCK_RE)) add(m[1]!, m[2], source.slice(m.index + m[0].length));
  for (const m of source.matchAll(EN_AT_RE)) {
    const after = source.slice(m.index + m[0].length);
    if (EN_AT_END.test(after) || periodAfter(after).hit) add(m[1]!, m[2], after);
  }
  for (const m of source.matchAll(EN_PAST_RE)) {
    const h = enValue(m[3]!);
    if (h === null) continue;
    const { period } = periodAfter(source.slice(m.index + m[0].length));
    const minute = m[1]!.toLowerCase() === 'half' ? 30 : m[2]!.toLowerCase() === 'past' ? 15 : 45;
    const hour = m[2]!.toLowerCase() === 'to' ? (h === 1 ? 12 : h - 1) : h;
    if (m[1]!.toLowerCase() === 'half' && m[2]!.toLowerCase() === 'to') continue;
    addTime(c, hour, minute, period);
  }
  if (/(?<![\p{L}])noon(?![\p{L}])/iu.test(source)) addTime(c, 12, 0, 'pm');
  if (/(?<![\p{L}])midnight(?![\p{L}])/iu.test(source)) addTime(c, 12, 0, 'am');
}

function sourceClock(source: string): Clock {
  const c: Clock = { clock12: new Set(), clock24: new Set() };
  chineseTimes(source, c);
  englishTimes(source, c);
  // Digits already written as a clock in the source.
  for (const m of source.matchAll(/(?<![\d:])(\d{1,2})[:：](\d{2})(?![\d:])/gu)) {
    const { period } = periodAfter(source.slice(m.index + m[0].length));
    const h = Number(m[1]);
    if (m[1]!.length === 2 && h < 10) c.clock24.add(`${h}:${m[2]}`);
    else addTime(c, h, Number(m[2]), period);
  }
  return c;
}

/** Is the output's clock time one the source proves? A suffix (pm), a leading
 *  zero (02:00) or an hour of 0 / 13+ claims a 24-hour reading; a plain 1-12
 *  hour claims only the 12-hour one the source said. */
function timeProven(c: Clock, hText: string, mm: string, suffix: string | undefined): boolean {
  const h = Number(hText);
  if (suffix !== undefined) {
    if (h < 1 || h > 12) return false;
    const h24 = suffix.toLowerCase() === 'a' ? h % 12 : (h % 12) + 12;
    return c.clock24.has(`${h24}:${mm}`);
  }
  if ((hText.length === 2 && h < 10) || h === 0 || h >= 13) return c.clock24.has(`${h % 24}:${mm}`);
  return c.clock12.has(`${h}:${mm}`);
}

// ─── dates with a month name ────────────────────────────────────────────────

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_RE = /(?<![\p{L}])(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![\p{L}])/giu;

/** Month numbers the source names by word ("December" -> 12). Consulted ONLY for
 *  the month slot of a digit date, never for a free-standing number. */
function namedMonths(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(MONTH_RE)) {
    const word = m[1]!.toLowerCase();
    // "may" is also a verb: a month only next to a number or a day word.
    if (word === 'may' && !/^\s+\d|^\s+(?:the\s+)?\p{L}+(?:th|st|nd|rd)(?![\p{L}])/iu.test(source.slice(m.index + m[0].length))
      && !/(?:\d|th|of)\s+$/iu.test(source.slice(Math.max(0, m.index - 24), m.index))) continue;
    out.add(String(MONTHS.indexOf(word.slice(0, 3)) + 1));
  }
  return out;
}

// ─── list numbering ─────────────────────────────────────────────────────────

// Apply [ \t]* only after [*_]{1,2}, never after #{1,6}[ \t]+, to avoid quadratic space backtracking.
const LIST_MARKER_RE = /^([ \t]*(?:#{1,6}[ \t]+|[*_]{1,2}[ \t]*)?)(?:[(（](\d{1,2})[)）]|(\d{1,2})(?:[.)、．）](?!\d)))/u;

/**
 * The output with list numbering blanked: line-leading markers (1. 2) (3) 4、)
 * that run 1, 2, 3 … in order. A run must start at 1 and have at least two
 * items; a marker that breaks the sequence, and a lone "1.", stay content.
 * Markers without digits (①, 一、) never reached this rule.
 */
function blankListMarkers(text: string): string {
  const lines = text.split('\n');
  const marks = lines.map((line) => {
    const m = LIST_MARKER_RE.exec(line);
    return m ? { n: Number(m[2] ?? m[3]), start: m[1]!.length, end: m[0].length } : null;
  });
  const strip = new Set<number>();
  let run: number[] = [];
  const close = (): void => { if (run.length >= 2) run.forEach((i) => strip.add(i)); run = []; };
  marks.forEach((mk, i) => {
    if (mk === null) return;
    const prev = run.length > 0 ? marks[run[run.length - 1]!]!.n : 0;
    if (run.length > 0 && mk.n === prev + 1) { run.push(i); return; }
    close();
    if (mk.n === 1) run.push(i);
  });
  close();
  return lines.map((line, i) => {
    const mk = marks[i];
    return mk && strip.has(i) ? line.slice(0, mk.start) + '¤'.repeat(mk.end - mk.start) + line.slice(mk.end) : line;
  }).join('\n');
}

// ─── the rule ───────────────────────────────────────────────────────────────

const DECIMAL_COMMA_DOT_GROUP = new Set(['de', 'es']);
const DECIMAL_COMMA_SPACE_GROUP = new Set(['fr', 'ru']);

function numberTokenRe(lang: string | undefined): RegExp {
  const sp = '[ \\u00a0\\u202f]';
  if (lang !== undefined && DECIMAL_COMMA_DOT_GROUP.has(lang)) return new RegExp(`\\d{1,3}(?:(?:\\.|${sp})\\d{3}(?!\\d))+(?:,\\d+)?|\\d+(?:,\\d+)?`, 'gu');
  if (lang !== undefined && DECIMAL_COMMA_SPACE_GROUP.has(lang)) return new RegExp(`\\d{1,3}(?:${sp}\\d{3}(?!\\d))+(?:,\\d+)?|\\d+(?:,\\d+)?`, 'gu');
  return new RegExp(`\\d{1,3}(?:(?:,|${sp})\\d{3}(?!\\d))+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?`, 'gu');
}

/** Value of a number token as written, in the session language's format. */
function tokenValue(token: string, lang: string | undefined): string | null {
  const english = localNumberSurface(token, lang).replace(/[,   ]/gu, '');
  const m = /^(\d+)(?:\.(\d+))?$/u.exec(english);
  return m ? canon(m[1]!, m[2]) : null;
}

const SCALE_AFTER_RE = /^\s*(?:(万|萬|亿|億|千|百)|([kK])(?![\p{L}])|(thousand|million|billion)(?![\p{L}]))/u;
const SCALE: Readonly<Record<string, bigint>> = {
  万: 10000n, 萬: 10000n, 亿: 100000000n, 億: 100000000n, 千: 1000n, 百: 100n, k: 1000n,
  thousand: 1000n, million: 1000000n, billion: 1000000000n,
};

const TIME_TOKEN_RE = /(?<![\d:：.])(\d{1,2})[:：](\d{2})(?![\d:：])(?:\s*([AaPp])\.?\s?[Mm](?![\p{L}])\.?)?/gu;
const DATE_YMD_RE = /(?<![\d.])(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?![\d])/gu;
const DATE_MD_RE = /(?<![\d./])(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?![\d/])/gu;

/**
 * Rule 7. The output's numbers that the source does not support, as written
 * (empty ⇒ the rule passes). See this file's header for the two tests a token
 * may pass and why the result can only ever be more permissive than the old rule.
 */
export function inventedNumbers(source: string, output: string, sourceLang: string | undefined): string[] {
  const lang = baseLanguage(sourceLang);
  const legacy = availableNumbers(source);
  const legacyOk = (written: string): boolean =>
    (written.match(DIGIT_RUN_RE) ?? []).every((d) => source.includes(d) || legacy.has(d));
  const values = statedValues(source, lang);
  const months = namedMonths(source);
  const clock = sourceClock(source);
  const inYearSlot = (y: string): boolean => values.has(canon(y)!) || (y.length === 2 && (values.has(`20${y}`) || values.has(`19${y}`)));

  const novel: string[] = [];
  const check = (written: string, proven: boolean): void => { if (!proven && !legacyOk(written)) novel.push(written); };
  const blank = (m: string): string => '¤'.repeat(m.length);

  let s = blankListMarkers(output);
  s = s.replace(TIME_TOKEN_RE, (m: string, h: string, mm: string, suffix: string | undefined) => {
    check(m.trim(), timeProven(clock, h, mm, suffix));
    return blank(m);
  });
  s = s.replace(DATE_YMD_RE, (m: string, y: string, mo: string, d: string) => {
    const monthOk = values.has(canon(mo)!) || months.has(canon(mo)!);
    check(m, inYearSlot(y) && monthOk && values.has(canon(d)!));
    return blank(m);
  });
  s = s.replace(DATE_MD_RE, (m: string, a: string, b: string, y: string | undefined) => {
    const month = (x: string): boolean => values.has(canon(x)!) || months.has(canon(x)!);
    const day = (x: string): boolean => values.has(canon(x)!);
    check(m, (y === undefined || inYearSlot(y)) && ((month(a) && day(b)) || (day(a) && month(b))));
    return blank(m);
  });
  for (const m of s.matchAll(numberTokenRe(lang))) {
    const v = tokenValue(m[0], lang);
    const sc = SCALE_AFTER_RE.exec(s.slice(m.index + m[0].length));
    const scale = sc ? SCALE[(sc[1] ?? sc[2] ?? sc[3])!.toLowerCase()] : undefined;
    const proven = v !== null && (values.has(v) || (scale !== undefined && values.has(scaled(v, scale) ?? '')));
    check(m[0], proven);
  }
  return [...new Set(novel)];
}
