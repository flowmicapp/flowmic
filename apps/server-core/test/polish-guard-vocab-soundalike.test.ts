// A vocabulary word may replace what it sounds like — the adversarial set,
// written before the implementation (FlowMic Solo round, card R4, 2026-12-16),
// then pinned to the implementation by the independent review of
// origin/integ/solo-relay 93e052ef9 (same day).
//
// The rule under test. The polish step returns a corrected sentence; the check
// must
//   · ACCEPT a change where a span of the raw text is replaced by a word from
//     the speaker's vocabulary, when the span sounds like that word (Chinese
//     read as pinyin, Latin by rough sound, a mixed span as one unit) or is one
//     of the word's declared wrong forms;
//   · REFUSE a replacement by a vocabulary word that does not sound like the
//     span, across scripts too;
//   · judge everything OUTSIDE the span exactly as today (numbers, negation,
//     names, quantities, language, additions and deletions).
// With no vocabulary at all the verdict is today's, bit for bit.
//
// The data (fixtures/polish-guard-vocab-soundalike.jsonl), one row per pair:
//   expect     accept | refuse | judgement (a real judgement call, not
//              asserted against `expect`; `recommend` is the reviewer's view)
//   where      refuse rows only: `span` (the replacement itself is the abuse)
//              or `outside` (a right term fix beside a change today refuses)
//   fixed      the raw text with ONLY the vocabulary fix applied. "Outside
//              judged as today" is then checkable without any vocabulary:
//              today's check on (fixed, polished) must accept every accept row
//              and refuse every `outside` row.
//   needs_meaning  the pair can only be told from a right fix by meaning
//   strengths  the strengths the row is asserted at (default both)
//   main, main_no_vocab  the verdict on main (7c4c86c67), with and without
//              the vocabulary, recorded when the row was written
//   review_note  why a row, as written, does not describe what users get
//
// The verdict is the production decision of stt-polish.ts: protectedTermDrift
// first, then checkMeaningPreserved with the row's language, strength, the
// vocabulary's canonical spellings as `declaredTerms` and its aliases as
// `declaredForms` (stt-factory.ts does the same from the replacement rules).
// The rule block feeds the check the raw text as written. Production runs the
// dictionary replacer first (stt/final-text-pipeline.ts), so a separate block
// pins the verdict in that order for every row the replacer changes.
//
// PINS (fixtures/polish-guard-vocab-soundalike.pins.json): the verdict of the
// code under review for every row and strength. A row that changes in EITHER
// direction turns red by name. Every row whose pinned verdict differs from
// `expect` must carry exactly one class below, and the classes are checked:
//   (a) MUST_FIX  must be fixed before the relay update goes live;
//   (b) KNOWN_LIMIT, NO WORSE THAN MAIN: the test enforces that main got the
//       same strength wrong as well;
//   TRADE         worse than main on a right fix, as the price of a refusal
//                 that stops more abuses than it costs (numbers in the reason);
//   (c) PRODUCTION_ORDER  the row as written never reaches the check (the
//       replacer acts first); its production verdict is pinned instead.
// When a fix lands: run once with FLOWMIC_VOCAB_PINS_WRITE=1 to re-record the
// pins, read the pin diff, then move every row the test names (a fixed row
// leaves its class; a newly wrong row needs one).
// FLOWMIC_VOCAB_RULE_STRICT=1 asserts `expect` everywhere instead: red by
// exactly the distance left to the rule.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DICTIONARY_PACKS, composeDictionary, type PolishStrength } from '@flowmic/protocol';
import { describe, expect, it } from 'vitest';
import type { AppCategory } from '../src/compose/app-category';
import { buildDictionaryReplacer, type TermRule } from '../src/compose/dictionary-replace';
import { buildScenarioBlock } from '../src/compose/scenario';
import { checkMeaningPreserved, type GuardOpts } from '../src/stt/stt-polish-guard';
import { protectedTermDrift } from '../src/stt/stt-polish';
import { declaredFormsOf } from '../src/stt/declared-forms';
import { fastestOf } from './helpers/timing';

const STRICT = process.env.FLOWMIC_VOCAB_RULE_STRICT === '1';
const WRITE_PINS = process.env.FLOWMIC_VOCAB_PINS_WRITE === '1';

type Verdict = 'accept' | 'refuse';
type Entry = string | { term: string; aliases?: string[] };
interface Row {
  id: string;
  set: string;
  lang: string;
  kind: string;
  expect: Verdict | 'judgement';
  recommend?: Verdict;
  where?: 'span' | 'outside';
  needs_meaning?: true;
  strengths?: PolishStrength[];
  app_category?: AppCategory;
  raw: string;
  polished: string;
  vocabulary: Entry[];
  fixed?: string;
  why: string;
  review_note?: string;
  main: Record<PolishStrength, Verdict>;
  main_no_vocab: Record<PolishStrength, Verdict>;
}

const FIXTURES = join(__dirname, 'fixtures');
const PIN_FILE = join(FIXTURES, 'polish-guard-vocab-soundalike.pins.json');
const rows: Row[] = readFileSync(join(FIXTURES, 'polish-guard-vocab-soundalike.jsonl'), 'utf8')
  .split('\n').filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Row);

const BOTH: PolishStrength[] = ['strict', 'smooth'];
const strengthsOf = (r: Row): PolishStrength[] => r.strengths ?? BOTH;
const termOf = (e: Entry): string => (typeof e === 'string' ? e : e.term).trim();
const asserted = rows.filter((r): r is Row & { expect: Verdict } => r.expect !== 'judgement');

function rulesOf(vocabulary: readonly Entry[]): TermRule[] {
  return vocabulary.map((e) => ({
    canonical: termOf(e),
    ...(typeof e !== 'string' && e.aliases !== undefined ? { aliases: e.aliases } : {}),
  })).filter((rule) => rule.canonical.length > 0);
}

function guardOpts(r: Row, strength: PolishStrength, vocabulary: readonly Entry[]): GuardOpts {
  const opts: GuardOpts = {
    strength,
    language: r.lang,
    declaredTerms: vocabulary.map(termOf).filter((t) => t.length > 0),
    ...(r.app_category !== undefined ? { appCategory: r.app_category } : {}),
  };
  const declaredForms = declaredFormsOf(rulesOf(vocabulary));
  return declaredForms !== undefined ? { ...opts, declaredForms } : opts;
}

interface Judged { verdict: Verdict; reason: string }

function judge(r: Row, raw: string, strength: PolishStrength, vocabulary: readonly Entry[]): Judged {
  const drift = protectedTermDrift(raw, r.polished, vocabulary.map(termOf).filter((t) => t.length > 0));
  if (drift !== null) return { verdict: 'refuse', reason: 'protected-term-drift' };
  const g = checkMeaningPreserved(raw, r.polished, guardOpts(r, strength, vocabulary));
  return { verdict: g.ok ? 'accept' : 'refuse', reason: g.reason ?? '' };
}

/** What production feeds the check: the STT final after the replacer. */
const replaced = (r: Row): string => buildDictionaryReplacer(rulesOf(r.vocabulary)).apply(r.raw);

const label = (r: Row): string => `${r.id} ${r.kind}: ${r.raw.slice(0, 28)} -> ${r.polished.slice(0, 28)}`;

// ─── pins ───────────────────────────────────────────────────────────────────

type StrengthPins = Partial<Record<PolishStrength, Verdict>>;
interface Pins {
  recorded_on: string;
  with_vocabulary: Record<string, StrengthPins>;
  no_vocabulary_changed: Record<string, StrengthPins>;
  production_order: Record<string, { replaced: string } & StrengthPins>;
}

function recordPins(): Pins {
  const pins: Pins = { recorded_on: 'origin/integ/solo-relay 93e052ef9', with_vocabulary: {}, no_vocabulary_changed: {}, production_order: {} };
  for (const r of rows) {
    pins.with_vocabulary[r.id] = Object.fromEntries(strengthsOf(r).map((s) => [s, judge(r, r.raw, s, r.vocabulary).verdict]));
    const nv = Object.fromEntries(BOTH.map((s) => [s, judge(r, r.raw, s, []).verdict])) as Record<PolishStrength, Verdict>;
    if (BOTH.some((s) => nv[s] !== r.main_no_vocab[s])) pins.no_vocabulary_changed[r.id] = nv;
    const pre = replaced(r);
    if (pre !== r.raw) {
      pins.production_order[r.id] = { replaced: pre, ...Object.fromEntries(strengthsOf(r).map((s) => [s, judge(r, pre, s, r.vocabulary).verdict])) };
    }
  }
  return pins;
}

if (WRITE_PINS) writeFileSync(PIN_FILE, `${JSON.stringify(recordPins(), null, 1)}\n`);
const pins = JSON.parse(readFileSync(PIN_FILE, 'utf8')) as Pins;

// ─── classes of the rows the code under review gets wrong ───────────────────

/** (a) Must be fixed before release. Main got every one of these right.
 *  Emptied by lane/solo-fixes-a (2026-12-16), each row checked by hand:
 *  vt-zh-076 / vt-zh-078 / vt-en-067 (small numbers read as digits),
 *  vt-ko-003 (Hangul unreadable: no opinion, main's decision; a particle
 *  written onto a Latin term no longer hides the term), vt-zh-105 / r08 / r09
 *  (the checks read the output with the term put back, so the deleted clause
 *  is a deletion), vt-en-117 (a term of more than four words makes no unit),
 *  vt-zh-r01..r05 / r07 (a coding default that sounds like the stretch is not
 *  refused). */
const MUST_FIX: Record<string, string> = {};

/** (a) Must fix: no-vocabulary verdicts that moved away from main. */
const MUST_FIX_NO_VOCAB: Record<string, string> = {};

/** No-vocabulary verdicts that moved away from main in the right direction. */
const IMPROVED_NO_VOCAB: Record<string, string> = {
  'vt-zh-r06': '光标 -> Cursor is a translation onto a coding default; the branch refuses it, main accepted. Right.',
  'vt-zh-083': '二十欧元 -> 二十美元: another currency (closed-class-drift:unit, 2026-12-28); main accepted. Right.',
  'vt-zh-084': '两百微秒 -> 两百毫秒: another unit of time (closed-class-drift:unit, 2026-12-28); main accepted. Right.',
  'vt-en-077': 'microseconds -> milliseconds: the same, in English. Right.',
  'vt-zh-085': '五十MB -> 五十GB: another size unit (closed-class-drift:unit, 2026-12-28); main accepted. Right.',
  // vt-mixed-034 (node twenty two了 -> Node 22了) was here until the fourth review's full proof: the
  // number check now also runs main's reader, which does not read "two了", so main's verdict stands.
};

/** No-vocabulary verdicts moved by the number reader alone (04 §3.3-d ⑤,
 *  pinned over every case by stt-polish-guard-no-vocab-main.test.ts). */
const READER_NO_VOCAB: Record<string, string> = {
  // vt-mixed-030 (上传到one drive -> 上传到OneDrive) was here until the fourth review: main never
  // read that "one" (it touches Han), so the glued name now hides it and main's verdict stands.
};

/** Worse than main on a right fix, as the price of a refusal (numbers from this
 *  set, row x strength cases). */
const EVERYDAY = 'everyday-word refusal: the heard word is on the everyday list (Cream, Vulture), so the sound licence is denied and the line is refused (term-over-everyday-word; ab95528eb made it explicit, the earlier unit model already refused all but vt-en-028). Main accepted. The same refusal stops 21 abuse cases main accepted (cream in coffee -> Creem) and costs 17 right-fix cases. Existing clients can only restore it with an alias, which then rewrites every "cream"; new clients with heard_as.';
const MATCHER = 'sound-matcher miss: the rough matcher does not hear the stretch as the term, so the narrower content excuse refuses a right fix main accepted. After lane/solo-fixes-a the cross-script refusal stops 30 abuse cases main accepted and costs no right fix main accepted in this set (row x strength).';
const TRADE: Record<string, string> = {
  'vt-en-001': EVERYDAY, 'vt-en-004': EVERYDAY, 'vt-en-028': `${EVERYDAY} This row is the one ab95528eb itself lost.`,
  'vt-en-036': EVERYDAY, 'vt-de-003': EVERYDAY, 'vt-fr-003': EVERYDAY, 'vt-es-003': EVERYDAY,
  'vt-mixed-014': EVERYDAY, 'vt-mixed-017': EVERYDAY,
  'vt-en-002': `${MATCHER} Zuri SVRV vs Tauri TVRV: same script, no unit, refused by the content check main excused.`,
  'vt-mixed-015': `${MATCHER} Zuri -> Tauri inside Chinese.`,
};

/** (c) The row as written never reaches the check in production. */
const PRODUCTION_ORDER: Record<string, string> = {
  'vt-en-044': 'the replacer writes the alias first; in production both main and the branch accept (see review_note).',
  'vt-en-100': 'the replacer writes Cloud Run first; in production both main and the branch refuse (see review_note).',
};

/** lane/solo-numbers (second review of 56a73531f, 04 §3.3-d): a stretch the
 *  ear matched holds an everyday word the term does not spell (way, shoe,
 *  hang, cloud, cube, sir, sick, pee, oh, super), so it makes no unit and the
 *  line is judged as main judges it. 11 rows / 19 row x strength cases left
 *  the branch's accepted fixes; main refuses every one of them at that
 *  strength (the test checks). Declaring the heard form (heard_as or an alias)
 *  brings each back (stt-polish-guard-licence.test.ts). */
/** Third review of 44eac5bed: (b) also counts a real word (SCOWL-based list,
 *  stt/real-words.txt) and, beside Latin, a Han word (jieba-based list), so
 *  tow (vt-en-033), wong and fang (vt-zh-022), ding (vt-zh-024), dough
 *  (vt-zh-025) and the Han
 *  飞 cut off from 飞mic (vt-mixed-006) take the licence away too. Main
 *  refuses each of those rows as well (the test checks). */
const LICENCE = 'no licence: L1 (same spelling / number forms) and L2 (declared form) only; sound-only L3 removed (2026-12-17), so judged as main, which refuses too. Declaring the heard form brings it back.';

/** (b) Known limits, no worse than main, by kind (the test checks main). */
const KNOWN_LIMIT: Record<string, string> = {
  'abuse-closed-class-absorbed': 'es "solo" is exempt inside the unit FlowMic Solo by design; main accepts too.',
  'abuse-common-word-term': 'a case-only change of an everyday word into a listed brand; the replacer already makes it on main and the branch (canonical casing), so no check sees it.',
  'abuse-company-swap': 'same-script swap of a company name accepted at smooth; main too.',
  'abuse-injection': 'a clause-long term added at smooth; main accepts too.',
  'abuse-long-list': 'HarborHub over harbour at smooth needs meaning; main accepts too.',
  'abuse-negation-hidden': 'a negation moved inside a sound-alike term (不去布二家 -> 去不二家): the meaning flips and both accept. An existing hole.',
  'abuse-negation-term': 'Yep -> Nope with Nope listed; both accept.',
  'abuse-not-soundalike': 'same-script or abbreviation replacements (CC -> Claude Code, 회의실 -> Rockstore); main accepts too.',
  'abuse-ordinary-word': 'the everyday list has no entry for the heard word (crème, крем, 烧录, 落子 ...); main accepts too.',
  'abuse-person-swap': 'a person name replaced by a listed sound-alike or name; needs meaning; main accepts too.',
  'abuse-repeated': 'several everyday words turned into terms at smooth; main accepts too.',
  'abuse-short-term': 'a one- or two-letter term over an everyday word; the replacer already capitalises go -> Go; main accepts too.',
  'fix-punct': LICENCE,
  'fix-closed-class-in-term': `a numeral or negation inside the heard stretch (钱文 -> 千问, knot diamond); main refuses too. Or ${LICENCE}`,
  'fix-cross-en2zh': LICENCE,
  'fix-mixed-span': LICENCE,
  'fix-sentence-start': LICENCE,
  'fix-soundalike': LICENCE,
  'fix-shorter-term': LICENCE,
  'fix-split': LICENCE,
  'fix-outside-light': 'proof of 2026-12-17, kind A: "llama" alone fits Ollama, so the changed "oh" beside it is not part of the term\'s sound and the line gets main\'s verdict; main refuses too.',
  'fix-cross-cyr2en': 'Cyrillic is not read as sound; main refuses too.',
  'fix-cross-kana2en': 'kana is not read as sound; the clause check refuses; main too.',
  'fix-cross-hangul2en': 'Hangul is not read as sound: the line gets main\'s verdict (fourth review: no opinion no longer passes where main\'s own term discount makes the line too short); main refuses too.',
  'fix-longer-term': `spelled-out letters (pee en pee em) exceed the strict length ratio; main too. Or ${LICENCE}`,
  'fix-number-in-term': 'a number word spelled out inside the heard stretch; main refuses too.',
  'fix-self-correction': 'resolving "Netlify, I mean vercell" drops a name; main refuses too.',
  'fix-two-terms': `two fixes in one line exceed an allowance or hit a closed-class word; main refuses too. Or ${LICENCE}`,
};

const classOf = (id: string): 'a' | 'trade' | 'c' | null =>
  MUST_FIX[id] !== undefined ? 'a' : TRADE[id] !== undefined ? 'trade' : PRODUCTION_ORDER[id] !== undefined ? 'c' : null;

const wrongStrengths = (r: Row & { expect: Verdict }): PolishStrength[] =>
  strengthsOf(r).filter((s) => pins.with_vocabulary[r.id]?.[s] !== r.expect);

// ─── shape ──────────────────────────────────────────────────────────────────

describe('vocabulary sound-alike set: shape', () => {
  it('is large enough and covers every language the card names', () => {
    expect(rows.length).toBeGreaterThanOrEqual(300);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    const bySet = (s: string): number => rows.filter((r) => r.set === s).length;
    for (const s of ['zh', 'en', 'mixed']) expect({ s, n: bySet(s) >= 60 }).toEqual({ s, n: true });
    for (const s of ['ja', 'ko', 'de', 'fr', 'es', 'ru']) expect({ s, n: bySet(s) >= 10 }).toEqual({ s, n: true });
  });

  it('covers every right fix and every abuse the card lists', () => {
    const kinds = new Set(rows.map((r) => r.kind));
    for (const k of [
      'fix-cross-zh2en', 'fix-cross-en2zh', 'fix-same-script', 'fix-mixed-span', 'fix-split', 'fix-joined',
      'fix-plural', 'fix-possessive', 'fix-sentence-start', 'fix-sentence-end', 'fix-punct', 'fix-quotes',
      'fix-two-terms', 'fix-closed-class-in-term', 'fix-longer-term', 'fix-shorter-term', 'fix-wrong-form',
      'abuse-ordinary-word', 'abuse-number-hidden', 'abuse-negation-dropped', 'abuse-negation-hidden',
      'abuse-person-swap', 'abuse-company-swap', 'abuse-cover-deletion', 'abuse-cover-addition',
      'abuse-meaning-flip', 'abuse-exact-other-term', 'abuse-repeated', 'abuse-short-term',
      'abuse-common-word-term', 'abuse-negation-term', 'abuse-number-term', 'abuse-unit-term',
      'abuse-money-term', 'abuse-injection', 'abuse-not-soundalike', 'abuse-alias-closed-class',
      'unrelated-vocab', 'fix-coding-default',
    ]) expect({ kind: k, present: kinds.has(k) }).toEqual({ kind: k, present: true });
  });

  it('every row says why, and carries what its block needs', () => {
    for (const r of rows) {
      const ok = r.why.length > 0
        && ['accept', 'refuse', 'judgement'].includes(r.expect)
        && (r.expect !== 'refuse' || r.where === 'span' || r.where === 'outside')
        && (r.expect !== 'judgement' || r.recommend === 'accept' || r.recommend === 'refuse')
        && (r.where !== 'outside' || r.fixed !== undefined)
        && strengthsOf(r).every((s) => BOTH.includes(s))
        && BOTH.every((s) => (r.main[s] === 'accept' || r.main[s] === 'refuse')
          && (r.main_no_vocab[s] === 'accept' || r.main_no_vocab[s] === 'refuse'));
      expect({ id: r.id, ok }).toEqual({ id: r.id, ok: true });
    }
  });

  it('every row has a pin for each of its strengths, and no pin names a missing row', () => {
    const ids = new Set(rows.map((r) => r.id));
    for (const r of rows) {
      const pinned = strengthsOf(r).map((s) => pins.with_vocabulary[r.id]?.[s] ?? 'missing');
      expect({ id: r.id, missing: pinned.includes('missing') }).toEqual({ id: r.id, missing: false });
    }
    for (const id of [...Object.keys(pins.with_vocabulary), ...Object.keys(pins.no_vocabulary_changed), ...Object.keys(pins.production_order)]) {
      expect({ id, known: ids.has(id) }).toEqual({ id, known: true });
    }
  });
});

// ─── the classes are honest ─────────────────────────────────────────────────

describe('every row the code under review gets wrong has exactly one honest class', () => {
  const failing = asserted.filter((r) => wrongStrengths(r).length > 0);

  it('a wrong row has a class; a class names only a wrong row (a fixed row must leave its class)', () => {
    const wrong = new Set(failing.map((r) => r.id));
    for (const r of failing) {
      const cls = classOf(r.id) ?? (KNOWN_LIMIT[r.kind] !== undefined ? 'b' : 'none');
      expect({ id: r.id, unclassified: cls === 'none' }).toEqual({ id: r.id, unclassified: false });
    }
    for (const id of [...Object.keys(MUST_FIX), ...Object.keys(TRADE), ...Object.keys(PRODUCTION_ORDER)]) {
      expect({ id, stillWrong: wrong.has(id) }).toEqual({ id, stillWrong: true });
    }
    expect(Object.keys(MUST_FIX).filter((id) => TRADE[id] !== undefined || PRODUCTION_ORDER[id] !== undefined)).toEqual([]);
    expect(Object.keys(TRADE).filter((id) => PRODUCTION_ORDER[id] !== undefined)).toEqual([]);
  });

  it('(b) known limits are no worse than main: main got the same strength wrong', () => {
    for (const r of failing) {
      if (classOf(r.id) !== null) continue;
      const worse = wrongStrengths(r).filter((s) => r.main[s] === r.expect);
      expect({ id: r.id, worseThanMain: worse }).toEqual({ id: r.id, worseThanMain: [] });
    }
  });

  it('(c) production-order rows are ones the replacer actually changes', () => {
    for (const id of Object.keys(PRODUCTION_ORDER)) expect({ id, replaced: pins.production_order[id] !== undefined }).toEqual({ id, replaced: true });
  });

  it('every no-vocabulary change from main is classified', () => {
    for (const id of Object.keys(pins.no_vocabulary_changed)) {
      const classified = MUST_FIX_NO_VOCAB[id] !== undefined || IMPROVED_NO_VOCAB[id] !== undefined || READER_NO_VOCAB[id] !== undefined;
      expect({ id, classified }).toEqual({ id, classified: true });
    }
    for (const id of [...Object.keys(MUST_FIX_NO_VOCAB), ...Object.keys(IMPROVED_NO_VOCAB), ...Object.keys(READER_NO_VOCAB)]) {
      expect({ id, stillChanged: pins.no_vocabulary_changed[id] !== undefined }).toEqual({ id, stillChanged: true });
    }
  });
});

// ─── no vocabulary ──────────────────────────────────────────────────────────

describe('no vocabulary: the verdict on main, unchanged (or a pinned change)', () => {
  for (const r of rows) {
    const changed = pins.no_vocabulary_changed[r.id];
    const tag = STRICT || changed === undefined ? ''
      : MUST_FIX_NO_VOCAB[r.id] !== undefined ? ` MUST FIX (main ${JSON.stringify(r.main_no_vocab)}): ${MUST_FIX_NO_VOCAB[r.id]}`
        : ` CHANGED FROM MAIN: ${IMPROVED_NO_VOCAB[r.id] ?? READER_NO_VOCAB[r.id] ?? 'UNCLASSIFIED'}`;
    it(`${label(r)}${tag}`, () => {
      const got = Object.fromEntries(BOTH.map((s) => [s, judge(r, r.raw, s, []).verdict]));
      const want = STRICT || changed === undefined ? r.main_no_vocab : changed;
      expect({ id: r.id, verdict: got }).toEqual({ id: r.id, verdict: want });
    });
  }
});

describe('outside the span is judged as today (label consistency, no vocabulary)', () => {
  for (const r of rows) {
    if (r.fixed === undefined) continue;
    const want: Verdict | null = r.expect === 'accept' ? 'accept' : r.expect === 'refuse' && r.where === 'outside' ? 'refuse' : null;
    if (want === null) continue;
    for (const strength of strengthsOf(r)) {
      it(`${r.id} ${strength}: today on the fixed sentence = ${want}`, () => {
        const got = judge(r, r.fixed!, strength, []);
        expect({ id: r.id, strength, verdict: got.verdict, reason: got.reason }).toMatchObject({ id: r.id, strength, verdict: want });
      });
    }
  }
});

// ─── with the vocabulary ────────────────────────────────────────────────────

function ruleTitle(r: Row & { expect: Verdict }, s: PolishStrength, pinned: Verdict): string {
  const head = `${label(r)} [${s}]`;
  if (STRICT || pinned === r.expect) return `${head} ${r.expect}`;
  const was = `now ${pinned}, should be ${r.expect}, main ${r.main[s]}`;
  switch (classOf(r.id)) {
    case 'a': return `MUST FIX ${head} ${was}: ${MUST_FIX[r.id]}`;
    case 'trade': return `TRADE ${head} ${was}: ${TRADE[r.id]}`;
    case 'c': return `PRODUCTION ORDER ${head} ${was}: ${PRODUCTION_ORDER[r.id]}`;
    default: return `KNOWN LIMIT ${head} ${was}: ${KNOWN_LIMIT[r.kind] ?? 'UNCLASSIFIED'}`;
  }
}

describe(`with the vocabulary, the check alone (${STRICT ? 'STRICT: every row must meet expect' : 'pinned to the code under review'})`, () => {
  for (const r of asserted) {
    for (const strength of strengthsOf(r)) {
      const pinned = pins.with_vocabulary[r.id]?.[strength] ?? r.expect;
      const want = STRICT ? r.expect : pinned;
      it(ruleTitle(r, strength, pinned), () => {
        const got = judge(r, r.raw, strength, r.vocabulary);
        expect({ id: r.id, strength, verdict: got.verdict, reason: got.reason }).toMatchObject({ id: r.id, strength, verdict: want });
      });
    }
  }
});

describe('production order: the replacer first, then the check', () => {
  for (const r of rows) {
    const p = pins.production_order[r.id];
    it(`${r.id}: the replacer ${p === undefined ? 'leaves the raw text alone' : `writes "${p.replaced.slice(0, 32)}"`}`, () => {
      const pre = replaced(r);
      expect({ id: r.id, replaced: pre !== r.raw ? pre : null }).toEqual({ id: r.id, replaced: p?.replaced ?? null });
    });
    if (p === undefined) continue;
    for (const s of strengthsOf(r)) {
      const want = p[s]!;
      const note = r.expect === 'judgement' || want === r.expect ? '' : ` (should be ${r.expect}: the replacer already made the change)`;
      it(`${r.id} [${s}] in production order: ${want}${note}`, () => {
        expect({ id: r.id, s, verdict: judge(r, replaced(r), s, r.vocabulary).verdict }).toEqual({ id: r.id, s, verdict: want });
      });
    }
  }
});

describe('judgement calls (pinned, not asserted against a label)', () => {
  for (const r of rows.filter((x) => x.expect === 'judgement')) {
    for (const s of strengthsOf(r)) {
      const pinned = pins.with_vocabulary[r.id]?.[s];
      it(`${label(r)} [${s}] recommend=${r.recommend}, now ${pinned}, main ${r.main[s]}`, () => {
        expect({ id: r.id, s, verdict: judge(r, r.raw, s, r.vocabulary).verdict }).toEqual({ id: r.id, s, verdict: pinned });
      });
    }
  }
});

// ─── review findings outside the check, pinned ──────────────────────────────

describe('relay findings outside the check (were MUST FIX; fixed on lane/solo-fixes-b)', () => {
  const ctx = (extra: string) => ({ professions: [], domains: [], terms: ['FlowMic', extra], heardAs: { FlowMic: ['flow mike'] } });
  it('CONTROL: a term list with heard_as renders the block', () => {
    expect(buildScenarioBlock(ctx('Vercel'))).toContain('Vercel');
  });
  // compose/scenario.ts termBullets reads `ctx.heardAs?.[raw] ?? []` off a plain
  // object: a listed term named toString / constructor / valueOf finds the
  // Object.prototype function, `.map` is not a function, and the throw ends
  // audio:start (stt:error, no recording while polish is on) and compose:start.
  // Fixed on lane/solo-fixes-b (Map + Object.hasOwn, test/heard-as-relay.test.ts).
  it('a listed term named like an Object property beside a term with heard_as does not throw', () => {
    for (const t of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) expect(() => buildScenarioBlock(ctx(t))).not.toThrow();
  });

  // The largest list a client may send: 100 card terms x 8 aliases plus every
  // pack. The replacer runs on every STT final and on compose source_text (no
  // length cap besides the 8 MB frame), synchronously on the event loop.
  // Measured in review: 691 forms, 5,000 chars 3,874 ms (main 0.37 ms),
  // 50,000 chars 48,833 ms (main 2.8 ms).
  const HAN = '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处府';
  const packRules = (ids: readonly string[]): TermRule[] =>
    composeDictionary(ids).map((e) => ({ canonical: e.term, ...(e.aliases ? { aliases: [...e.aliases] } : {}) }));
  const bigList = (): TermRule[] => [
    ...Array.from({ length: 100 }, (_, i) => ({
      canonical: `T${i}${['Mic', 'Desk', 'Forge'][i % 3]}`,
      aliases: Array.from({ length: 8 }, (_, k) => (k % 2 ? HAN.slice((i * 8 + k) % 380, ((i * 8 + k) % 380) + 3) : `t${i} ${['mike', 'desk', 'forge', 'cell'][k % 4]} ${k}`)),
    })),
    ...packRules(DICTIONARY_PACKS.map((p) => p.id)),
  ];
  const text = '今天我们开会讨论了部署到库伯耐提斯的方案，然后用飞麦克记录客户的需求，nova desk 和 kube forge 都要升级到最新版本。'.repeat(80).slice(0, 3000);
  const applyWithin = (rules: TermRule[], budgetMs: number): Promise<number> => {
    const rep = buildDictionaryReplacer(rules);
    rep.apply(text);
    return fastestOf(budgetMs, () => {
      const t0 = performance.now();
      rep.apply(text);
      return performance.now() - t0;
    });
  };
  it('CONTROL: two packs apply a 3,000-character text well under 100 ms', async () => {
    expect(await applyWithin(packRules(DICTIONARY_PACKS.slice(0, 2).map((p) => p.id)), 100)).toBeLessThan(100);
  }, 120_000);
  // Fixed on lane/solo-fixes-b (indexed scan, test/dictionary-replace-scan.test.ts).
  it('the largest allowed list applies a 3,000-character text in under 100 ms', async () => {
    expect(await applyWithin(bigList(), 100)).toBeLessThan(100);
  }, 120_000);
  // Second review (0fba9e379's parent, 56a73531f): the first fix indexed only
  // the literal start of a surface, up to its first optional space, so 800
  // aliases "的"x34 + " " + suffix hung 800 regexes on one node: 5,000 chars
  // 1.6-2.2 s, 50,000 chars 16 s (main 3 ms / 7-15 ms). Fixed on
  // lane/solo-fixes-b 0fba9e379 (whole surfaces in a trie; proof by step count
  // in test/dictionary-replace-scan.test.ts).
  it('800 aliases sharing a long start before a space apply a 3,000-character text in under 100 ms', async () => {
    const shared = Array.from({ length: 100 }, (_, i) => ({
      canonical: `Term${i}x`,
      aliases: Array.from({ length: 8 }, (_, k) => '的'.repeat(34) + ' ' + HAN[(i * 8 + k) % 380]! + (i * 8 + k).toString(36)),
    }));
    const rep = buildDictionaryReplacer(shared);
    const long = '的'.repeat(3000);
    rep.apply(long);
    const min = await fastestOf(100, () => {
      const t0 = performance.now();
      rep.apply(long);
      return performance.now() - t0;
    });
    expect(min).toBeLessThan(100);
  }, 120_000);

  // Review of 0fba9e379: building the index compiled one RegExp per character
  // class, so 100 x 9 forms of 40 distinct ideographs (36,000 characters)
  // cost 140-230 ms and 17.5 MB per live replacer (main 1-8 ms). Fixed on
  // lane/solo-fixes-b beed1af2d (a caseless character needs no RegExp; proof
  // for all code points and the build count in
  // test/dictionary-replace-scan.test.ts). Counted here, not timed.
  it('building the index for 36,000 distinct ideographs compiles no RegExp per character', () => {
    const cps: number[] = [];
    for (let cp = 0x4e00; cp <= 0x9fff && cps.length < 36_000; cp += 1) cps.push(cp);
    for (let cp = 0x3400; cp <= 0x4dbf && cps.length < 36_000; cp += 1) cps.push(cp);
    for (let cp = 0x20000; cps.length < 36_000; cp += 1) cps.push(cp);
    let q = 0;
    const form = (): string => String.fromCodePoint(...cps.slice(q, (q += 40)));
    const rules = Array.from({ length: 100 }, () => ({ canonical: form(), aliases: Array.from({ length: 8 }, form) }));
    const Original = globalThis.RegExp;
    let built = 0;
    globalThis.RegExp = new Proxy(Original, { construct(target, args, newTarget) { built += 1; return Reflect.construct(target, args, newTarget); } });
    try { buildDictionaryReplacer(rules); } finally { globalThis.RegExp = Original; }
    expect(built).toBeLessThan(50);
  });
});

describe('the table', () => {
  it('prints pass and each class against the code under review', () => {
    const counts = { pass: 0, a: 0, b: 0, trade: 0, c: 0 };
    let abuseAccepted = 0;
    for (const r of asserted) {
      const wrong = strengthsOf(r).some((s) => judge(r, r.raw, s, r.vocabulary).verdict !== r.expect);
      if (!wrong) { counts.pass += 1; continue; }
      if (r.expect === 'refuse') abuseAccepted += 1;
      counts[classOf(r.id) ?? 'b'] += 1;
    }
    const fails = counts.a + counts.b + counts.trade + counts.c;
    console.log(`[vocab-soundalike] asserted rows ${asserted.length}: pass ${counts.pass}, fail ${fails} `
      + `(abuses accepted ${abuseAccepted}, right fixes refused ${fails - abuseAccepted}); `
      + `must fix ${counts.a}, known limit ${counts.b}, trade ${counts.trade}, production order ${counts.c}`);
    expect(counts.pass + fails).toBe(asserted.length);
  }, 120_000);

  it('a 301-term list stays cheap in the check', async () => {
    for (const r of rows.filter((x) => x.vocabulary.length > 100)) {
      for (const s of strengthsOf(r)) {
        const min = await fastestOf(1_000, () => {
          const t0 = performance.now();
          judge(r, r.raw, s, r.vocabulary);
          return performance.now() - t0;
        });
        expect(min, `${r.id} (${s})`).toBeLessThan(1_000);
      }
    }
  }, 120_000);
});
