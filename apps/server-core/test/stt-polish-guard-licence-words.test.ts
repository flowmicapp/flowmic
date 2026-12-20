// Split from stt-polish-guard-licence.test.ts: listed/everyday/real/non-Latin words and L1/L2/L3 rules.
import { afterEach, describe, expect, it } from 'vitest';
import { checkMeaningPreserved, diffChars, type GuardOpts } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';
import { declaredTermUnits } from '../src/stt/stt-polish-guard-termunits';
import { CLOSED_CLASS_ADDED, CLOSED_CLASS_CATEGORIES } from '../src/stt/stt-polish-guard-terms';
import { COUNTED_WORDS } from '../src/stt/stt-polish-guard-closed-words';
import { l1LicenceOk, l2LicenceOk } from '../src/stt/stt-polish-guard-licence';
import { breathe, ok, say, STRENGTHS, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);

// ─── every listed meaning-bearing word, in every language the guard lists ───

const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
function langOf(w: string): string {
  if (KANA.test(w)) return 'ja';
  if (/\p{Script=Han}/u.test(w)) return 'zh';
  if (/\p{Script=Hangul}/u.test(w)) return 'ko';
  if (/\p{Script=Cyrillic}/u.test(w)) return 'ru';
  return (['fr', 'es', 'de'] as const).find((l) => Object.values(CLOSED_CLASS_ADDED[l]).some((xs) => (xs as readonly string[]).includes(w))) ?? 'en';
}
const LISTED = [...new Set([...CLOSED_CLASS_CATEGORIES.negation, ...CLOSED_CLASS_CATEGORIES.quantifier,
  ...CLOSED_CLASS_CATEGORIES.modal, ...COUNTED_WORDS])].filter((w) => w !== "n't");
const TERM = 'FlowMic Studio';
/** [raw, the stretch around the sound-alike part] with W inside, after and before it. */
function frames(w: string): Array<[string, string]> {
  if (/\p{Script=Han}/u.test(w) || KANA.test(w)) {
    return [[`今天用飞麦克${w}录一段`, `飞麦克${w}`], [`今天用飞${w}麦克录一段`, `飞${w}麦克`], [`今天用${w}飞麦克录一段`, `${w}飞麦克`]];
  }
  return [[`ok flow mic ${w} works`, `flow mic ${w}`], [`ok flow ${w} mic works`, `flow ${w} mic`], [`ok ${w} flow mic works`, `${w} flow mic`]];
}
const polOf = (raw: string): string => (raw.startsWith('今天') ? `今天用${TERM}录一段` : `Ok ${TERM} works`);

describe('a listed word inside or beside a sound-alike stretch, dropped by the polish', () => {
  it(`is never accepted (${LISTED.length} words, three places, strict and smooth)`, async () => {
    const accepted: string[] = [];
    let i = 0;
    for (const w of LISTED) for (const [raw] of frames(w)) for (const s of STRENGTHS) {
      await breathe(i++);
      if (ok(raw, polOf(raw), { strength: s, language: langOf(w), lineBreaks: false, declaredTerms: [TERM] })) accepted.push(`${s} ${raw}`);
    }
    expect(accepted).toEqual([]);
  }, 120_000);

  it('swapped for a word of another class, is never accepted', async () => {
    const accepted: string[] = [];
    let i = 0;
    for (const w of LISTED.filter((x) => !/\p{Script=Han}/u.test(x) && !KANA.test(x))) for (const [raw] of frames(w)) for (const s of STRENGTHS) {
      await breathe(i++);
      const other = CLOSED_CLASS_CATEGORIES.negation.includes(w as never) ? 'all' : 'never';
      if (ok(raw, `Ok ${TERM} ${other} works`, { strength: s, language: langOf(w), lineBreaks: false, declaredTerms: [TERM] })) accepted.push(`${s} ${raw}`);
    }
    expect(accepted).toEqual([]);
  }, 120_000);

  it('(a) twin: the term itself contains the word (es "solo" in FlowMic Solo)', async () => {
    for (const s of STRENGTHS) {
      expect(ok('uso flow mic solo cada día', 'Uso FlowMic Solo cada día', { strength: s, language: 'es', lineBreaks: false, declaredTerms: ['FlowMic Solo'] })).toBe(true);
    }
    // Generated: "flow mic W works" -> "FlowMic W works" with the term "FlowMic W".
    // 56a73531f accepted 270 of these 294 cases, the same 270 as now (measured).
    let n = 0;
    let i = 0;
    for (const w of LISTED.filter((x) => !/\p{Script=Han}/u.test(x) && !KANA.test(x) && !COUNTED_WORDS.includes(x))) for (const s of STRENGTHS) {
      await breathe(i++);
      if (ok(`ok flow mic ${w} works`, `Ok FlowMic ${w} works`, { strength: s, language: langOf(w), lineBreaks: false, declaredTerms: [`FlowMic ${w}`] })) n += 1;
    }
    expect(n).toBeGreaterThanOrEqual(270);
  }, 120_000);

  it('(d) twin: the whole stretch is a declared heard-as form, judged as before the licence', () => {
    // Before the licence a declared stretch blanked its quantifiers and modals;
    // negations and numbers were counted on the whole text. Unchanged.
    const accepted: string[] = [];
    for (const w of LISTED.filter((x) => (CLOSED_CLASS_CATEGORIES.quantifier as readonly string[]).includes(x) && !(CLOSED_CLASS_CATEGORIES.negation as readonly string[]).includes(x))) {
      const [raw, stretch] = frames(w)[0]!;
      const o: GuardOpts = { strength: 'smooth', language: langOf(w), lineBreaks: false, declaredTerms: [TERM], declaredForms: [{ term: TERM, aliases: [], heardAs: [stretch] }] };
      if (ok(raw, polOf(raw), o)) accepted.push(w);
    }
    expect(accepted.length).toBeGreaterThan(20);
    for (const s of STRENGTHS) {
      const can: GuardOpts = { strength: s, language: 'en', lineBreaks: false, declaredTerms: ['Kanban'] };
      expect(ok('put it on the can ban board', 'Put it on the Kanban board', can)).toBe(false);
      expect(ok('put it on the can ban board', 'Put it on the Kanban board', { ...can, declaredForms: [{ term: 'Kanban', aliases: [], heardAs: ['can ban'] }] })).toBe(true);
    }
  }, 120_000);
});

// ─── everyday words: in the term's spelling, or the stretch is not a unit ────

const EVERYDAY = ['yesterday', 'before', 'later', 'more', 'off', 'now', 'just', 'him', 'them', 'buy', 'ship', 'today', 'after',
  'up', 'down', 'out', 'again', 'still', 'soon', 'here', 'very', 'week', 'new', 'old', 'big', 'fast', 'maybe'];
const TERMS: ReadonlyArray<readonly [string, string]> = [['FlowMic', 'flow mic'], ['FlowMic Pro', 'flow mic pro'],
  ['FlowMic Max', 'flow mic max'], ['FlowMic Hub', 'flow mic hub'], ['FlowMic Lite', 'flow mic lite'], ['FlowMic Studio', 'flow mic studio'],
  ['Kanban', 'can ban'], ['Allbirds', 'all birds'], ['Morfeus', 'more fees'], ['DeepSeek', 'deep seek'], ['Node 20', 'node twenty'], ['Supabase', 'supa base']];

describe('an everyday word before, inside or after the stretch, dropped by the polish', () => {
  it('is never accepted at strict', async () => {
    const accepted: string[] = [];
    let i = 0;
    for (const [term, heard] of TERMS) for (const w of EVERYDAY) {
      const hw = heard.split(' ');
      for (const stretch of [[w, ...hw], [hw[0], w, ...hw.slice(1)], [...hw, w]]) {
        await breathe(i++);
        const raw = `please ${stretch.join(' ')} works on mac`;
        if (ok(raw, `Please ${term} works on Mac`, { strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: [term] })) accepted.push(raw);
      }
    }
    expect(accepted).toEqual([]);
  }, 120_000);

  it('the review cases, strict', () => {
    const o = (t: string): GuardOpts => ({ strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: [t] });
    for (const [raw, pol, term] of [
      ['flow mic only works on mac', 'FlowMic Solo works on Mac', 'FlowMic Solo'],
      ['flow mic only supports english', 'FlowMic Solo supports English', 'FlowMic Solo'],
      ['flow mic just works on mac', 'FlowMic Solo works on Mac', 'FlowMic Solo'],
      ['we can ban him from the board', 'We Kanban him from the board', 'Kanban'],
      ['ship flow mic yesterday', 'Ship FlowMic Studio', 'FlowMic Studio'],
      ['flow mic before launch', 'FlowMic Pro launch', 'FlowMic Pro'],
      ['buy it now and ship it', 'Byte now and ship it', 'Byte'],
      ['switch flow mic off now', 'Switch FlowMic Hub now', 'FlowMic Hub'],
      ['flow mic later this week', 'FlowMic Lite this week', 'FlowMic Lite'],
      ['flow mic more features', 'FlowMic Max features', 'FlowMic Max'],
      ['more fees apply', 'Morfeus apply', 'Morfeus'],
    ] as const) expect({ raw, ok: ok(raw, pol, o(term)) }).toEqual({ raw, ok: false });
    // The shorter stretch: "flow mic" is a unit for FlowMic, "yesterday" stays outside and is kept.
    expect(ok('ship flow mic yesterday', 'Ship FlowMic yesterday', o('FlowMic'))).toBe(true);
    // Main accepts this; with no licence the sentence is judged as main judges it.
    expect(ok('we play fort night every day', 'We play Fortnite every day', o('Fortnite'))).toBe(true);
  });
});

// ─── third review of 44eac5bed: a real word is not "not a word" ─────────────

describe('a real word or a Han word beside Latin, folded into the stretch', () => {
  const o = (t: string, language = 'en'): GuardOpts => ({ strength: 'strict', language, lineBreaks: false, declaredTerms: [t] });

  it('the review cases are refused at strict', () => {
    const cases: Array<readonly [string, string, string, string]> = [
      ["add it to today's list", 'Add it to Todoist list', 'Todoist', 'en'],
      ["ship flow mic yesterday's build", 'Ship FlowMic Studio build', 'FlowMic Studio', 'en'],
      ...['refunded', 'upcoming', 'yesterdays', 'tomorrows', 'prepaid', 'postpaid', 'preorder', 'reopened', 'offline'].flatMap(
        (w) => [[`flow mic ${w} mode`, 'FlowMic Line mode', 'FlowMic Line', 'en'], [`${w} flow mic mode`, 'FlowMic Pro mode', 'FlowMic Pro', 'en'],
          [`flow mic ${w} mode`, 'FlowMic Studio mode', 'FlowMic Studio', 'en']] as const),
      ['flow mic 多收一点', 'FlowMic Duo收一点', 'FlowMic Duo', 'zh-CN'],
      ['flow mic 下线了', 'FlowMic Shine了', 'FlowMic Shine', 'zh-CN'],
      ['飞麦克unshipped的订单', 'FlowMic Shipped的订单', 'FlowMic Shipped', 'zh-CN'],
    ];
    for (const [raw, pol, term, lang] of cases) expect({ raw, pol, ok: ok(raw, pol, o(term, lang)) }).toEqual({ raw, pol, ok: false });
  });

  it('a word the stretch edge cuts is read whole (property run: the diff cut opening\'s after its "o")', () => {
    const C = (s: string): string => `Yesterday I opened ${s} and the notes from the meeting were all there.`;
    for (const w of ["opening's", "speed's", "opener's"]) expect({ w, ok: ok(C(`to ${w} do ist`), C('Todoist'), o('Todoist')) }).toEqual({ w, ok: false });
    expect(ok(C('to do ist'), C('Todoist'), o('Todoist'))).toBe(true);
  });

  it('a transliterated name or a non-word keeps its licence; beside Latin only a declared form licenses Han', () => {
    // Fourth review (04 §3.3-d ①): a Latin term never accounts for a Han character, word or not.
    expect(ok('用克劳德 code改一下', '用Claude Code改一下', o('Claude Code', 'zh-CN'))).toBe(false);
    expect(ok('用克劳德 code改一下', '用Claude Code改一下', { ...o('Claude Code', 'zh-CN'), declaredForms: [{ term: 'Claude Code', aliases: [], heardAs: ['克劳德 code'] }] })).toBe(true);
    expect(ok('今天用飞麦克录一段', '今天用FlowMic录一段', o('FlowMic', 'zh-CN'))).toBe(true);
    expect(ok('ship flow mic yesterday', 'Ship FlowMic yesterday', o('FlowMic'))).toBe(true);
  });
});

describe('fourth review (f8a54b301): letters outside Latin', () => {
  const o = (t: string, language: string): GuardOpts => ({ strength: 'strict', language, lineBreaks: false, declaredTerms: [t] });
  const Z_CN = 'zh-CN';
  it('beside Latin a Han word or character gives no licence; Hangul under a two-word term gets main\'s verdict', () => {
    const Z = 'zh-CN';
    const cases: Array<readonly [string, string, string, string]> = [
      ['apple 赔了很多钱', 'Apple Pay了很多钱', 'Apple Pay', Z], ['google 赔了很多钱', 'Google Pay了很多钱', 'Google Pay', Z],
      ['flow mic 欠了我们两千', 'FlowMic Chan了我们两千', 'FlowMic Chan', Z], ['flow mic 甭发了', 'FlowMic Bang发了', 'FlowMic Bang', Z],
      ['把 iphone 扣了吧', '把 iPhone Co了吧', 'iPhone Co', Z],
      ...['退款', '退货', '扣款', '返现', '续费', '退订', '翻倍', '下个月', '还钱'].map((w) => [`flow mic ${w}了`, 'FlowMic Pro了', 'FlowMic Pro', Z] as const),
      ['플로우마이크만 써요', 'FlowMic Man 써요', 'FlowMic Man', 'ko'], ['플로우마이크 더 주세요', 'FlowMic Duo 주세요', 'FlowMic Duo', 'ko'],
    ];
    // Main refuses every one (measured against main 547fb222c, strict, only the term declared).
    for (const [raw, pol, term, lang] of cases) expect({ raw, ok: ok(raw, pol, o(term, lang)) }).toEqual({ raw, ok: false });
    // Declaring the heard form brings it back.
    expect(ok('플로우마이크만 써요', 'FlowMic Man 써요', { ...o('FlowMic Man', 'ko'), declaredForms: [{ term: 'FlowMic Man', aliases: [], heardAs: ['플로우마이크만'] }] })).toBe(true);
    expect(ok('apple 赔了很多钱', 'Apple Pay了很多钱', { ...o('Apple Pay', Z), declaredForms: [{ term: 'Apple Pay', aliases: [], heardAs: ['apple 赔'] }] })).toBe(true);
  });

  it('a Han stretch heard as part of a two-word term with a word left over is judged as main (main accepts this one)', () => {
    const raw = '飞麦克赔了很多钱';
    const pol = 'FlowMic Pay了很多钱';
    const hunks: Array<{ rawStart: number; rawEnd: number; polStart: number; polEnd: number }> = [];
    diffChars(raw, pol, (h, rawStart, polStart) => { hunks.push({ rawStart, rawEnd: rawStart + h.rawText.length, polStart, polEnd: polStart + h.polText.length }); });
    expect(declaredTermUnits(raw, pol, ['FlowMic Pay'], ['FlowMic Pay'], undefined, hunks, Z_CN).noOpinion).toBe(true);
    // A stretch heard whole keeps its licence; so does a rest that says the term's own number.
    expect(ok('今天用飞麦克录一段', '今天用FlowMic录一段', o('FlowMic', Z_CN))).toBe(true);
    expect(ok('我刚换了爱疯十六', '我刚换了iPhone 16', o('iPhone 16', Z_CN))).toBe(true);
  });

  it('a unit never ends inside a counted word (full proof: 飞麦克也许 -> FlowMic, unit 飞麦克也 hid 也许)', () => {
    // Main refuses both with closed-class-drift:也许.
    for (const raw of ['飞麦克也许了', '我们今天用飞麦克也许录一段，然后发给大家看看']) {
      expect({ raw, ok: ok(raw, raw.replace('飞麦克也许', 'FlowMic'), o('FlowMic', Z_CN)) }).toEqual({ raw, ok: false });
    }
    expect(ok('我们今天用飞麦克录一段', '我们今天用FlowMic录一段', o('FlowMic', Z_CN))).toBe(true);
  });
});

describe('fr, es, de words beside a sound-alike stretch (no list: every word counts)', () => {
  const C: Record<string, (s: string) => string> = {
    fr: (s) => `Hier j'ai ouvert ${s} et les notes de la réunion étaient là.`,
    es: (s) => `Ayer abrí ${s} y las notas de la reunión estaban ahí.`,
    de: (s) => `Gestern habe ich ${s} geöffnet und die Notizen waren alle da.`,
  };
  const W: Record<string, string[]> = { fr: ['nouveau', 'fermé', 'remboursé', 'demain'], es: ['nuevo', 'cerrado', 'siempre', 'mañana'], de: ['neue', 'bestellt', 'immer', 'gestern'] };
  const o = (term: string, language: string): GuardOpts => ({ strength: 'strict', language, lineBreaks: false, declaredTerms: [term] });
  it('the stretch alone is accepted, the word folded in is not (main refuses each too, measured)', () => {
    for (const lang of Object.keys(C)) {
      const c = C[lang]!;
      expect({ lang, ok: ok(c('flow mic pro'), c('FlowMic Pro'), o('FlowMic Pro', lang)) }).toEqual({ lang, ok: true });
      for (const w of W[lang]!) {
        expect({ lang, w, ok: ok(c(`flow ${w} mic pro`), c('FlowMic Pro'), o('FlowMic Pro', lang)) }).toEqual({ lang, w, ok: false });
      }
    }
  });
});

describe('L3 removed (2026-12-17) and numbered/symbol L1/L2 licence rules', () => {
  it('L3 sound-only examples are refused at both strict and smooth, while existing refusals stay intact', () => {
    const l3Cases: readonly [string, string, string, string][] = [
      ['please ask Wei flomik', 'please ask FlowMic', 'FlowMic', 'en'],
      ['Wei, flomik', 'FlowMic', 'FlowMic', 'en'],
      ['删除所有菲格马', '删除所Figma', 'Figma', 'zh-CN'],
      ['你如果用菲格马也许行', '你如果用Figma许行', 'Figma', 'zh-CN'],
      ['请你湖北酷伯奈提斯吧', '请你Kubernetes吧', 'Kubernetes', 'zh-CN'],
    ];
    for (const [raw, pol, term, language] of l3Cases) {
      for (const strength of STRENGTHS) {
        expect({ raw, strength, ok: ok(raw, pol, { strength, language, lineBreaks: false, declaredTerms: [term] }) })
          .toEqual({ raw, strength, ok: false });
      }
    }
    expect(checkMeaningPreserved('cream', 'Creem', { strength: 'strict', language: 'en', declaredTerms: ['Creem'] }).reason)
      .toBe('closed-class-drift:term-over-everyday-word');
    expect(checkMeaningPreserved('光标在这里', 'Cursor在这里', { strength: 'strict', language: 'zh-CN', declaredTerms: ['Cursor'] }).reason)
      .toBe('closed-class-drift:term-not-sound-alike');
    expect(checkMeaningPreserved('the real engine', 'the Unreal engine', { strength: 'strict', language: 'en', declaredTerms: ['Unreal'] }).ok)
      .toBe(false);
  });

  it('numbered and symbol edge cases get no L1/L2 licence and fall back to main (multi-number, sign, decimal, symbol, percent)', () => {
    const cases: readonly [string, string, string, string, string[]?][] = [
      ['windows 3.5', 'Windows 35', 'Windows 35', 'en', ['windows 3.5']],
      ['windows two three', 'Windows 23', 'Windows 23', 'en'],
      ['windows 1.05', 'Windows 15', 'Windows 15', 'en'],
      ['level -5', 'Level 5', 'Level 5', 'en'],
      ['windows 10/0', 'Windows 100', 'Windows 100', 'en'],
      ['Node 2, 2', 'Node 22', 'Node 22', 'en'],
      ['python 3、12', 'Python 312', 'Python 312', 'zh-CN'],
      ['Level >15', 'Level 15', 'Level 15', 'en'],
      ['iOS $twenty six', 'iOS 26', 'iOS 26', 'en'],
      ['Claude forty five%', 'Claude 45', 'Claude 45', 'en'],
      ['Python 312°', 'Python 312', 'Python 312', 'en'],
      ['score −5', 'Score 5', 'Score 5', 'en'],
      ['Windows 10.00', 'Windows 100', 'Windows 100', 'en'],
      ['rust 1-95', 'Rust 195', 'Rust 195', 'en'],
      ['is Level >15', 'is Level 15', 'Level 15', 'en'],
      ['use Python three hundred twelve°', 'use Python 312', 'Python 312', 'en'],
      ['use -flow mic', 'use FlowMic', 'FlowMic', 'en', ['flow mic']],
      ['use flow mic%', 'use FlowMic', 'FlowMic', 'en'],
      ['open flow mic 5 now', 'open FlowMic now', 'FlowMic', 'en'],
    ];
    for (const [raw, pol, term, language, aliases] of cases) {
      const hunks: { rawStart: number; rawEnd: number; polStart: number; polEnd: number }[] = [];
      diffChars(raw, pol, (h, r0, p0) => hunks.push({ rawStart: r0, rawEnd: r0 + h.rawText.length, polStart: p0, polEnd: p0 + h.polText.length }));
      const forms = aliases ? [{ term, aliases, heardAs: [] }] : undefined;
      expect({ raw, units: declaredTermUnits(raw, pol, [term], [term], forms, hunks, language).units })
        .toEqual({ raw, units: [] });
      for (const strength of STRENGTHS) {
        const opts: GuardOpts = { strength, language, lineBreaks: false, declaredTerms: [term], ...(forms ? { declaredForms: forms } : {}) };
        const got = checkMeaningPreserved(raw, pol, opts);
        const old = mainCheck(raw, pol, opts);
        // R3: "Python three hundred twelve°" holds no L1 licence (extra °), so no legacy term allowance (refused as edit-distance-exceeded rather than length-ratio-exceeded).
        expect({ raw, strength, ok: got.ok }).toEqual({ raw, strength, ok: old.ok });
        if (raw !== 'use Python three hundred twelve°') {
          expect({ raw, strength, reason: got.reason }).toEqual({ raw, strength, reason: old.reason });
        }
        if (raw !== 'Level >15' && raw !== 'Python 312°') {
          expect({ raw, strength, ok: got.ok }).toEqual({ raw, strength, ok: false });
        }
      }
    }
  });

  it('valid L1, L2 alias, and cross-script main accepts stay accepted', () => {
    const good: readonly [string, string, string, string, GuardOpts['declaredForms']?][] = [
      ['open windows eleven now', 'open Windows 11 now', 'Windows 11', 'en'],
      ['open claude forty five now', 'open Claude 45 now', 'Claude 45', 'en'],
      ['all birds', 'Allbirds', 'Allbirds', 'en'],
      ['用磁库查一下', '用词库查一下', '词库', 'zh-CN', [{ term: '词库', aliases: ['磁库'], heardAs: [] }]],
      ['我用飞麦克写代码', '我用FlowMic写代码', 'FlowMic', 'zh-CN'],
    ];
    for (const [raw, pol, term, language, declaredForms] of good) {
      for (const strength of STRENGTHS) {
        expect({ raw, strength, ok: ok(raw, pol, { strength, language, lineBreaks: false, declaredTerms: [term], ...(declaredForms ? { declaredForms } : {}) }) })
          .toEqual({ raw, strength, ok: true });
      }
    }
  });

  it('differential: spoken numbers 1..120 in declared names across 8 languages accept every pair the frozen check accepts', async () => {
    const sayDe = (n: number): string => {
      const u = ['null', 'eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf', 'zwölf', 'dreizehn', 'vierzehn', 'fünfzehn', 'sechzehn', 'siebzehn', 'achtzehn', 'neunzehn'];
      const t = ['', '', 'zwanzig', 'dreißig', 'vierzig', 'fünfzig', 'sechzig', 'siebzig', 'achtzig', 'neunzig'];
      if (n < 20) return u[n]!;
      if (n < 100) { const r = n % 10; return r === 0 ? t[Math.floor(n / 10)]! : `${r === 1 ? 'ein' : u[r]!}und${t[Math.floor(n / 10)]!}`; }
      return `einhundert${n % 100 ? sayDe(n % 100) : ''}`;
    };
    const sayFr = (n: number): string => {
      const u = ['zéro', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze', 'quinze', 'seize', 'dix-sept', 'dix-huit', 'dix-neuf'];
      const t = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'];
      if (n < 20) return u[n]!;
      if (n < 70) { const d = Math.floor(n / 10), r = n % 10; return r === 0 ? t[d]! : r === 1 ? `${t[d]} et un` : `${t[d]}-${u[r]}`; }
      if (n < 80) { const r = n - 60; return r === 11 ? 'soixante et onze' : `soixante-${u[r]}`; }
      if (n < 100) return n === 80 ? 'quatre-vingts' : `quatre-vingt-${u[n - 80]}`;
      return n === 100 ? 'cent' : `cent ${sayFr(n - 100)}`;
    };
    const sayEs = (n: number): string => {
      const u = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho', 'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco', 'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve'];
      const t = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa'];
      if (n < 30) return u[n]!;
      if (n < 100) { const d = Math.floor(n / 10), r = n % 10; return r === 0 ? t[d]! : `${t[d]} y ${u[r]}`; }
      return n === 100 ? 'cien' : `ciento ${sayEs(n - 100)}`;
    };
    const sayRu = (n: number): string => {
      const u = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
      const t = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
      if (n < 20) return u[n]!;
      if (n < 100) { const d = Math.floor(n / 10), r = n % 10; return r === 0 ? t[d]! : `${t[d]} ${u[r]}`; }
      return n === 100 ? 'сто' : `сто ${sayRu(n - 100)}`;
    };
    const sayHan = (n: number): string => {
      const d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
      if (n < 10) return d[n]!;
      if (n === 10) return '十';
      if (n < 20) return `十${d[n - 10]!}`;
      if (n < 100) { const t = Math.floor(n / 10), r = n % 10; return `${d[t]!}十${r ? d[r]! : ''}`; }
      if (n === 100) return '一百';
      const r = n % 100;
      if (r < 10) return `一百零${d[r]!}`;
      if (r < 20) return `一百一十${r > 10 ? d[r - 10]! : ''}`;
      return `一百${sayHan(r)}`;
    };
    const sayKo = (n: number): string => {
      const d = ['', '일', '이', '삼', '사', '오', '육', '칠', '팔', '구'];
      if (n < 10) return d[n]!;
      if (n < 100) { const t = Math.floor(n / 10), r = n % 10; return `${t === 1 ? '' : d[t]!}십${d[r]!}`; }
      return `백${n % 100 ? sayKo(n % 100) : ''}`;
    };
    const langs: Array<[string, (n: number) => string, (w: string) => string, (n: number) => string, (n: number) => string]> = [
      ['de', sayDe, (w) => `projekt ${w} geht`, (n) => `Projekt ${n} geht`, (n) => `Projekt ${n}`],
      ['fr', sayFr, (w) => `projet ${w} va`, (n) => `Projet ${n} va`, (n) => `Projet ${n}`],
      ['es', sayEs, (w) => `proyecto ${w} va`, (n) => `Proyecto ${n} va`, (n) => `Proyecto ${n}`],
      ['ru', sayRu, (w) => `проект ${w} идет`, (n) => `Проект ${n} идет`, (n) => `Проект ${n}`],
      ['en', say, (w) => `we use project ${w} in our daily build today`, (n) => `we use Project ${n} in our daily build today`, (n) => `Project ${n}`],
      ['zh', sayHan, (w) => `我们今天用项目${w}测试一下吧`, (n) => `我们今天用项目 ${n} 测试一下吧`, (n) => `项目 ${n}`],
      ['ja', sayHan, (w) => `今日はプロジェクト${w}を確認します`, (n) => `今日はプロジェクト ${n} を確認します`, (n) => `プロジェクト ${n}`],
      ['ko', sayKo, (w) => `오늘 프로젝트 ${w} 테스트합니다`, (n) => `오늘 프로젝트 ${n} 테스트합니다`, (n) => `프로젝트 ${n}`],
    ];
    expect(ok('projekt zweiundzwanzig geht', 'Projekt 22 geht', { strength: 'strict', language: 'de', lineBreaks: false, declaredTerms: ['Projekt 22'] })).toBe(true);
    expect(ok('projet quatre-vingt-dix-neuf va', 'Projet 99 va', { strength: 'strict', language: 'fr', lineBreaks: false, declaredTerms: ['Projet 99'] })).toBe(true);
    expect(ok('проект двадцать пять идет', 'Проект 25 идет', { strength: 'strict', language: 'ru', lineBreaks: false, declaredTerms: ['Проект 25'] })).toBe(true);
    const refused: string[] = [];
    let i = 0;
    for (const [lang, sayN, mkRaw, mkPol, mkTerm] of langs) {
      for (let n = 1; n <= 120; n++) {
        const raw = mkRaw(sayN(n));
        const pol = mkPol(n);
        const term = mkTerm(n);
        for (const strength of STRENGTHS) {
          await breathe(i++);
          const opts: GuardOpts = { strength, language: lang, lineBreaks: false, declaredTerms: [term] };
          const old = mainCheck(raw, pol, opts);
          if (!old.ok) continue;
          const got = checkMeaningPreserved(raw, pol, opts);
          if (!got.ok) refused.push(`${lang} ${strength} ${n}: ${raw} -> ${pol} (${got.reason})`);
        }
      }
    }
    expect(refused).toEqual([]);
  }, 120_000);

  it('numbers in L1 and L2 enforce exact numeric atoms, leading zeros, fraction digits, scale, and percent', () => {
    const l1Bad: readonly [string, string, string][] = [
      ['claude 3 point 5k', 'Claude 3.5000', 'en'],
      ['claude 3 point five million', 'Claude 3.5000000', 'en'],
      ['claude 003 point 5', 'Claude 3.5', 'en'],
      ['克劳德003点5', '克劳德3.5', 'zh-CN'],
      ['ver 007 virgule 5', 'Ver 7,5', 'fr'],
    ];
    for (const [heard, term, lang] of l1Bad) {
      expect({ heard, term, l1: l1LicenceOk(heard, term, lang) }).toEqual({ heard, term, l1: false });
    }
    expect(checkMeaningPreserved('今天用克劳德003点5试一下', '今天用克劳德3.5试一下', {
      strength: 'strict', language: 'zh-CN', lineBreaks: false, declaredTerms: ['克劳德3.5'],
    }).ok).toBe(false);

    const l2Bad: readonly [string, string, string, string, string][] = [
      ['foo 7.05%', 'Bar 7.5%', 'foo 7.05%', 'en', 'Use foo 7.05% now'],
      ['foo three point five', 'Bar 3.05', 'foo three point five', 'en', 'Use foo three point five now'],
      ['foo three five', 'Bar 3.5', 'foo three five', 'en', 'Use foo three five now'],
      ['甲百分之七点零五', '乙7.5%', '甲百分之七点零五', 'zh-CN', '今天用甲百分之七点零五测试'],
      ['foo 007.5%', 'Bar 7.5%', 'foo 007.5%', 'en', 'Use foo 007.5% now'],
      ['foo 007k', 'Bar 7k', 'foo 007k', 'en', 'Use foo 007k now'],
    ];
    for (const [heard, term, form, lang, rawSentence] of l2Bad) {
      expect({ heard, term, l2: l2LicenceOk(heard, [form], term, lang) }).toEqual({ heard, term, l2: false });
      const polSentence = rawSentence.replace(heard, term);
      expect({ rawSentence, ok: ok(rawSentence, polSentence, {
        strength: 'strict', language: lang, lineBreaks: false, declaredTerms: [term],
        declaredForms: [{ term, aliases: [form], heardAs: [] }],
      }) }).toEqual({ rawSentence, ok: false });
    }

    expect(ok('Use claude three point five today.', 'Use Claude 3.5 today.', {
      strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: ['Claude 3.5'],
    })).toBe(true);
    expect(ok('Use gpt four o today.', 'Use GPT-4o today.', {
      strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: ['GPT-4o'],
      declaredForms: [{ term: 'GPT-4o', aliases: [], heardAs: ['gpt four o'] }],
    })).toBe(true);
    expect(ok('Use es six today.', 'Use ES6 today.', {
      strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: ['ES6'],
    })).toBe(true);
    expect(ok('今天用甲百分之七点零五测试', '今天用乙7.05%测试', {
      strength: 'strict', language: 'zh-CN', lineBreaks: false, declaredTerms: ['乙7.05%'],
      declaredForms: [{ term: '乙7.05%', aliases: ['甲百分之七点零五'], heardAs: [] }],
    })).toBe(true);
  });
});
