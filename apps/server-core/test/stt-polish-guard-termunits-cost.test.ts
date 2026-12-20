// The cost of the term pass, counted, not timed (fourth review of f8a54b301):
// one strict check at 8,000 characters with 10 to 100 terms and many numbers
// took 3.8 s where main took 10 ms, on the event loop of a shared relay. The
// term pass forces the guard's Levenshtein table, which is quadratic; past
// TERM_UNITS_MAX_TEXT it does not run and main's verdict stands. The test
// counts the table's cells (diffWork) on the worst shape known: English, a
// declared term every sentence, a number word in every clause.
import { describe, expect, it } from 'vitest';
import { composeDictionary, DICTIONARY_PACKS } from '@flowmic/protocol';
import { checkMeaningPreserved, diffWork, type GuardOpts } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';
import { TERM_UNITS_MAX_TEXT } from '../src/stt/stt-polish-guard-termunits';
import { fastestOf } from './helpers/timing';

const NUMS = ['twenty two', 'one hundred and five', 'three', 'forty nine', 'seven', '2026', 'sixteen', 'two thousand'];
const TERMS = ['FlowMic', 'Kubernetes', 'Todoist', 'iPhone 16', 'Node 22', 'Claude Code', 'Apple Pay', 'Windows 11', 'OneDrive', 'Rockstore'];
const HEARD = ['flow mic', 'cooper net ease', 'to do ist', 'eye phone sixteen', 'note twenty two', 'cloud code', 'apple pay', 'windows eleven', 'one drive', 'rock store'];

/** Raw and polished, both at most `max` UTF-16 units, as long as the shape allows. */
function shape(max: number): [string, string] {
  let raw = '';
  let pol = '';
  for (let i = 0; ; i++) {
    const a = `we moved ${NUMS[i % 8]} builds to `;
    const b = ` and then ${NUMS[(i + 3) % 8]} people checked it. `;
    const r = raw + a + HEARD[i % 10] + b;
    const p = pol + a + TERMS[i % 10] + b;
    if (r.length > max || p.length > max) return [raw, pol];
    raw = r;
    pol = p;
  }
}
const CELL_BUDGET = 2_001 * 2_001;
const declared = Array.from({ length: 100 }, (_, t) => (t < 10 ? TERMS[t]! : `${TERMS[t % 10]} ${t}`));
function cells(raw: string, pol: string, terms: readonly string[]): number {
  const before = diffWork.cells;
  const o: GuardOpts = { strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: [...terms] };
  checkMeaningPreserved(raw, pol, o);
  return diffWork.cells - before;
}

describe('the term pass is bounded by the length of the text', () => {
  it('at the limit it runs, and its table is the one diff of the two texts', () => {
    const [raw, pol] = shape(TERM_UNITS_MAX_TEXT);
    expect(raw.length).toBeGreaterThan(TERM_UNITS_MAX_TEXT - 100);
    // Without a vocabulary this shape stops before the diff (main's path): zero cells.
    expect(cells(raw, pol, [])).toBe(0);
    // With 100 terms the pass runs (positive control) and fills one table.
    const n = cells(raw, pol, declared);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual((TERM_UNITS_MAX_TEXT + 1) ** 2);
    // The budget the limit was chosen for: a table of about 2,000 x 2,000 cells
    // (measured on dev-vm-11: the whole new work at that size stays under about
    // 100 ms). Raising the limit must fail here, not only in a timing.
    expect(n).toBeLessThanOrEqual(CELL_BUDGET);
  });

  it('past the limit nothing of the term pass runs: the work is main\'s, cell for cell', () => {
    for (const len of [TERM_UNITS_MAX_TEXT + 200, 4 * TERM_UNITS_MAX_TEXT]) {
      const [raw, pol] = shape(len);
      expect(raw.length).toBeGreaterThan(TERM_UNITS_MAX_TEXT);
      // Fails without early mainMeaning shortcut: branchMeaning ran diffChars even over TERM_UNITS_MAX_TEXT.
      expect({ len, cells: cells(raw, pol, declared) }).toEqual({ len, cells: 0 });
      expect({ len, cells: cells(raw, pol, declared) }).toEqual({ len, cells: cells(raw, pol, []) });
      const o: GuardOpts = { strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: declared };
      expect(checkMeaningPreserved(raw, pol, o)).toEqual(mainCheck(raw, pol, o));
    }
  });

  it('past the limit the verdict is main\'s: a declared term glued over a number word is read as main reads it', () => {
    const o = (terms: string[]): GuardOpts => ({ strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: terms });
    const pad = ' and the rest of the notes stayed as they were.'.repeat(Math.ceil(TERM_UNITS_MAX_TEXT / 40));
    const raw = `I have one drive${pad}`;
    const pol = `I have OneDrive${pad}`;
    expect(checkMeaningPreserved(raw, pol, o(['OneDrive'])).reason).toBe(checkMeaningPreserved(raw, pol, o([])).reason);
    expect(checkMeaningPreserved(raw, pol, o(['OneDrive'])).ok).toBe(false);
    // Under the limit the declared term is read (04 §3.3-d ⑤).
    expect(checkMeaningPreserved('I have one drive', 'I have OneDrive', o(['OneDrive'])).ok).toBe(true);
  });

  it('three cards of 100 terms x 8 aliases plus built-in packs stay under 30 ms for a 25-character sentence on a cold cache', async () => {
    const packEntries = composeDictionary(DICTIONARY_PACKS.map((p) => p.id));
    const letters = (n: number): string =>
      String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26));
    const buildCards = (prefix: string): { terms: string[]; forms: NonNullable<GuardOpts['declaredForms']>[number][] } => {
      const terms: string[] = [];
      const forms: NonNullable<GuardOpts['declaredForms']>[number][] = [];
      for (let c = 0; c < 3; c++) {
        for (let i = 0; i < 100; i++) {
          const id = c * 100 + i;
          const term = `${prefix}q${letters(id)}`;
          const aliases = Array.from({ length: 8 }, (_, a) => `${prefix}z${letters(id)}${String.fromCharCode(107 + a)}`);
          terms.push(term);
          forms.push({ term, aliases, heardAs: [] });
        }
      }
      for (const p of packEntries) {
        terms.push(p.term);
        if (p.aliases && p.aliases.length > 0) forms.push({ term: p.term, aliases: [...p.aliases], heardAs: [] });
      }
      return { terms, forms };
    };
    const acctB = buildCards('B');
    // Warm up lazy wordlists, then evict TERM_MEMO via account B; each try uses a fresh 1-char prefix so TERM_MEMO stays cold.
    checkMeaningPreserved('hello world', 'Hello world.', { strength: 'strict', language: 'en' });
    checkMeaningPreserved('use Bzabk in my line.', 'use Bqab in my line.', {
      strength: 'strict', language: 'en', appCategory: 'coding',
      declaredTerms: acctB.terms, declaredForms: acctB.forms,
    });
    const prefixes = ['A', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M'] as const;
    const min = await fastestOf(30, (tryIdx) => {
      const prefix = prefixes[tryIdx]!;
      const acct = buildCards(prefix);
      const raw = `use ${prefix}zaak in my line.`;
      const pol = `use ${prefix}qaa in my line.`;
      expect(pol.length).toBeLessThanOrEqual(25);
      const t0 = performance.now();
      const res = checkMeaningPreserved(raw, pol, {
        strength: 'strict',
        language: 'en',
        appCategory: 'coding',
        declaredTerms: acct.terms,
        declaredForms: acct.forms,
      });
      const dt = performance.now() - t0;
      expect(res).toEqual(expect.objectContaining({ ok: true }));
      return dt;
    }, prefixes.length);
    expect(min).toBeLessThan(30);
  }, 120_000);
});
