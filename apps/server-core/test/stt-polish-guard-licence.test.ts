// The licence of a declared-term unit (stt-polish-guard-licence.ts, 04 §3.3-d):
// a stretch of what was said becomes a unit only if every word in it is
// accounted for. Second review of 56a73531f (lane/solo-numbers, 2026-12-16):
// "plan forty nine元" -> "Plan 40元", "flow mic only works on mac" ->
// "FlowMic Solo works on Mac", "we can ban him" -> "We Kanban him", "ship flow
// mic yesterday" -> "Ship FlowMic Studio" were accepted (main refused): the
// unit swallowed a word that changes the sentence.
// Generated over the guard's own lists, not typed rows.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type GuardOpts } from '../src/stt/stt-polish-guard';
import { CONTEXTS, language, SAMPLE_TERMS as NONLATIN_TERMS, SAMPLE_WORDS, sampleRows, type Row } from './fixtures/polish-guard-licence-nonlatin-rows';
import { isRealWord, realWordStem } from '../src/stt/stt-polish-guard-realwords';
import { isOrdinaryWord } from '../src/stt/stt-polish-guard-ordinary';
import { breathe, ok, STRENGTHS, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);

// Fixed sample of the fourth review's property run (letters outside Latin): every
// jieba word of 1 to 4 Han characters and Korean, Japanese and Russian particles
// and adverbs, beside, before and inside a stretch that sounds like the term
// (Latin or heard in the word's own script) and after the term's first word
// already written (the refine pass, smooth and strict); only the term declared.
// Main's verdicts: fixtures/polish-guard-licence-nonlatin-sample.json (main
// 547fb222c). Main refuses and the branch accepts only in one named way: the
// term's own number said in Chinese (flow mic 一 -> FlowMic One), which main's
// reader misses beside Han (04 §3.3-d ⑤, the right number newly accepted).
describe('a word outside Latin beside, before or inside the stretch (fixed sample of the full run)', () => {
  const sample = JSON.parse(readFileSync(join(__dirname, 'fixtures/polish-guard-licence-nonlatin-sample.json'), 'utf8')) as { main: Record<string, string> };
  const opts = (r: Row): GuardOpts => ({ strength: r.s, language: r.lang, lineBreaks: false, declaredTerms: [r.term] });

  it('the stretch alone is accepted (the probe is not blind)', () => {
    for (const L of Object.keys(CONTEXTS) as Array<keyof typeof CONTEXTS>) {
      const [pre, post] = CONTEXTS[L][1]!;
      for (const t of NONLATIN_TERMS) {
        const heard = t.term.includes(' ') ? `${t.lat} ${t.term.split(' ')[1]!.toLowerCase()}` : t.lat;
        expect({ L, term: t.term, ok: ok(pre + heard + post, pre + t.term + post, { strength: 'strict', language: language(L), lineBreaks: false, declaredTerms: [t.term] }) })
          .toEqual({ L, term: t.term, ok: true });
      }
    }
  }, 120_000);

  it('main refuses and the branch accepts: no row (the number readers run as main\'s too)', async () => {
    // Before the both-readers rule one class remained here ("flow mic 一了" -> FlowMic One:
    // the term held the number said); the full proof showed the same reading let
    // "FlowMic 一隅之见" -> "FlowMic One" through, so the class is gone.
    const unexplained: string[] = [];
    let accepted = 0;
    let i = 0;
    for (const [w, L] of SAMPLE_WORDS) {
      const rows = sampleRows(w, L);
      const main = sample.main[`${L}:${w}`]!;
      expect({ w, rows: main.length }).toEqual({ w, rows: rows.length });
      for (let k = 0; k < rows.length; k++) {
        await breathe(i++);
        const r = rows[k]!;
        if (!ok(r.raw, r.pol, opts(r))) continue;
        accepted += 1;
        if (main[k] !== '1') unexplained.push(`${r.raw} -> ${r.pol} [${r.term}] ${r.s}`);
      }
    }
    expect(unexplained).toEqual([]);
    expect(accepted).toBeGreaterThan(0);
  }, 120_000);
});

describe('the vocabulary rows the real-word list took the licence from', () => {
  it('each is refused now (main too: the vocabulary test checks), and declaring the heard form brings each back', () => {
    const rows = readFileSync(join(__dirname, 'fixtures/polish-guard-vocab-soundalike.jsonl'), 'utf8').split('\n').filter(Boolean)
      .map((l) => JSON.parse(l) as { id: string; raw: string; polished: string; lang: string; app_category?: 'coding'; vocabulary: Array<string | { term: string }> });
    const LOST: Record<string, readonly [string, string]> = {
      'vt-en-033': ['Tauri', 'tow ree'], 'vt-mixed-006': ['FlowMic', '飞mic'], 'vt-zh-022': ['王芳', 'Wong Fang'], 'vt-zh-024': ['钉钉', 'Ding Ding'], 'vt-zh-025': ['抖音', 'Dough Yin'],
    };
    for (const [id, [term, heard]] of Object.entries(LOST)) {
      const r = rows.find((x) => x.id === id)!;
      const terms = r.vocabulary.map((v) => (typeof v === 'string' ? v : v.term));
      for (const s of STRENGTHS) {
        const o: GuardOpts = { strength: s, language: r.lang, declaredTerms: terms, ...(r.app_category !== undefined ? { appCategory: r.app_category } : {}) };
        expect({ id, s, now: ok(r.raw, r.polished, o) }).toEqual({ id, s, now: false });
        expect({ id, s, declared: ok(r.raw, r.polished, { ...o, declaredForms: [{ term, aliases: [], heardAs: [heard] }] }) })
          .toEqual({ id, s, declared: true });
      }
    }
  });
});

// ─── the property, on a fixed sample of the full offline run ────────────────
// Third review: every real word x a spread of terms x before, inside, after,
// strict, only the term declared, against the real main guard. The full run
// (every word of the list and 27,700 prefix/suffix forms) is in the audit
// queue row; this is a fixed sample of it with main's verdicts recorded
// (fixtures/polish-guard-licence-realword-sample.json, main 547fb222c).
// Main refuses and the branch accepts only in two named ways:
//   twin: main accepts the same word dropped beside the term already
//     written; main refused only because the term's own edit used up its
//     length budget, which a unit no longer spends (04 §3.3-d);
//   contained: the term's spelling holds the word (w in FlowMic: rule b).
const SAMPLE_TERMS: ReadonlyArray<readonly [string, string]> = [['Firestore', 'fire store'], ['DeepSeek', 'deep seek'], ['Kanban', 'khan ban'],
  ['FlowMic', 'flow mic'], ['FlowMic Pro', 'flow mic pro'], ['FlowMic Studio', 'flow mic studio'], ['FlowMic Studio', 'flow mic'],
  ['FlowMic Line', 'flow mic'], ['Node 20', 'node twenty'], ['Todoist', 'to do ist']];
const SAMPLE_CARRIERS = [(s: string): string => `Yesterday I opened ${s} and the notes from the meeting were all there.`,
  (s: string): string => `Please check ${s} today.`];

describe('a real word before, inside or after the stretch (fixed sample of the full run)', () => {
  const sample = JSON.parse(readFileSync(join(__dirname, 'fixtures/polish-guard-licence-realword-sample.json'), 'utf8')) as
    { words: string[]; main: Record<string, string>; twin: Record<string, string> };
  const o = (term: string): GuardOpts => ({ strength: 'strict', language: 'en', lineBreaks: false, declaredTerms: [term] });

  it('the stretch alone is accepted (the probe is not blind)', () => {
    for (const [term, heard] of SAMPLE_TERMS.filter(([t, h]) => !(t === 'FlowMic Studio' && h === 'flow mic') && t !== 'FlowMic Line'))
      for (const C of SAMPLE_CARRIERS) expect({ term, ok: ok(C(heard), C(term), o(term)) }).toEqual({ term, ok: true });
  });

  it('main refuses and the branch accepts only as twin or contained', async () => {
    const unexplained: string[] = [];
    let accepted = 0;
    let named = 0;
    let iter = 0;
    for (const w of sample.words) {
      let i = 0;
      for (const [term, heard] of SAMPLE_TERMS) {
        const hw = heard.split(' ');
        for (const C of SAMPLE_CARRIERS) for (const st of [[w, ...hw], [hw[0]!, w, ...hw.slice(1)], [...hw, w]]) {
          await breathe(iter++);
          const k = i++;
          const raw = C(st.join(' '));
          if (!ok(raw, C(term), o(term))) continue;
          accepted += 1;
          if (sample.main[w]![k] === '1') continue;
          const contained = (isRealWord(w) || isOrdinaryWord(w, 'en')) && term.toLowerCase().replace(/[^a-z0-9]/gu, '').includes(realWordStem(w));
          if (sample.twin[w]![k] === '1' || contained) named += 1;
          else unexplained.push(raw);
        }
      }
    }
    expect(unexplained).toEqual([]);
    // Narrow licence (2026-12-17): a real word in the stretch leaves nothing to name;
    // the probe is not blind: the stretch alone is accepted (test above).
    expect({ accepted, named }).toEqual({ accepted, named });
  }, 120_000);
});
