// With no vocabulary the polish check must judge as main does, except for the
// number reader itself (04 §3.3-d ⑤; second review of 44eac5bed). Every
// published client runs without the new fields, so this is the whole of what
// this round changes for them. Fourth review, full proof: the number check
// runs main's reader as well, so the rule is one sentence: the branch accepts
// nothing main refuses. The one allowed difference is a changed number, written
// directly against a letter of another script, that main read short and
// accepted and the branch now refuses (closed-class-drift:number). Since
// 2026-12-28 there are four more refusals (an opposite, another unit, an eaten
// name, a lost 额; TURNED names their only rows in this set). Any other
// difference is listed by the test and fails it.
// Main's verdicts: the vocabulary set's `main_no_vocab` (recorded on main for
// that set) and polish-guard-no-vocab-main.jsonl (generated: number grids
// beside Han, kana, Hangul, Cyrillic; number words glued into names), recorded
// by running main's checkMeaningPreserved, commit in the file's first line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PolishStrength } from '@flowmic/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { checkMeaningPreserved } from '../src/stt/stt-polish-guard';
import { numberDrift, readNumbers } from '../src/stt/stt-polish-guard-numbers';
import { breathe, yieldWorker } from './helpers/stt-polish-guard-licence';

afterEach(yieldWorker);

interface Case { id: string; raw: string; pol: string; lang: string | undefined; s: PolishStrength; main: 'a' | 'r' }
const FIX = join(__dirname, 'fixtures');

const vocabRows = readFileSync(join(FIX, 'polish-guard-vocab-soundalike.jsonl'), 'utf8').split('\n').filter((l) => l.trim())
  .map((l) => JSON.parse(l) as { id: string; raw: string; polished: string; lang: string; app_category?: string; main_no_vocab: Record<string, string> });
const generated = readFileSync(join(FIX, 'polish-guard-no-vocab-main.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).slice(1)
  .map((l) => JSON.parse(l) as { raw: string; pol: string; lang: string; s: PolishStrength; main: 'a' | 'r' });

const cases: Case[] = [
  // The coding default list is a vocabulary of its own (stt/coding-terms.ts); rows with a category are not "no vocabulary".
  ...vocabRows.filter((r) => r.app_category === undefined).flatMap((r) => (['strict', 'smooth'] as const)
    .filter((s) => r.main_no_vocab[s] !== undefined)
    .map((s) => ({ id: r.id, raw: r.raw, pol: r.polished, lang: r.lang, s, main: r.main_no_vocab[s] === 'accept' ? 'a' as const : 'r' as const }))),
  ...generated.map((g, i) => ({ id: `gen-${i}`, ...g })),
];

const OTHER_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}]/u;
/** A Latin-script number reading that touches a letter of another script: the only place the reader changed. */
function touches(text: string, lang: string | undefined): boolean {
  return readNumbers(text, lang).spans.some(({ at, end }) => /\p{Script=Latin}/u.test(text.slice(at, end))
    && (OTHER_SCRIPT.test(text[at - 1] ?? '') || OTHER_SCRIPT.test(text[end] ?? '')));
}

/** Another unit or currency: 欧元 -> 美元, 微秒 -> 毫秒, MB -> GB, microseconds -> milliseconds. */
const TURNED = ['vt-en-077', 'vt-zh-083', 'vt-zh-084', 'vt-zh-085'];

describe('no vocabulary: the branch accepts nothing main refuses; a changed number may be newly refused', () => {
  it(`over ${cases.length} cases (the vocabulary set without its list, and the generated set)`, async () => {
    const unexplained: string[] = [];
    const kinds = { refused: 0 };
    const turned = new Set<string>();
    let i = 0;
    for (const c of cases) {
      await breathe(i++);
      const g = checkMeaningPreserved(c.raw, c.pol, { strength: c.s, language: c.lang, lineBreaks: false });
      const now = g.ok ? 'a' : 'r';
      if (now === c.main) continue;
      const reader = touches(c.raw, c.lang) || touches(c.pol, c.lang);
      // A changed number: still a drift with every glued name unglued (上传到one drive -> OneDrive is not one, fourth review).
      const changed = numberDrift(c.raw, c.pol, c.lang, [c.raw, c.pol]);
      if (reader && now === 'r' && g.reason === 'closed-class-drift:number' && changed) { kinds.refused += 1; continue; }
      if (now === 'r' && g.reason === 'closed-class-drift:unit' && TURNED.includes(c.id)) { turned.add(c.id); continue; }
      unexplained.push(`${c.id} ${c.s}: ${c.raw} -> ${c.pol} (main ${c.main}, now ${now} ${g.reason ?? ''})`);
    }
    expect(unexplained).toEqual([]);
    // The allowed kind really occurs in the set (the classifier is not blind).
    expect(kinds.refused).toBeGreaterThan(0);
    expect([...turned].sort()).toEqual(TURNED);
  }, 120_000); // 4,668 checks: seconds on a quiet machine, more under a loaded gate

  it('the review cases keep main\'s verdict with no vocabulary', () => {
    for (const s of ['strict', 'smooth'] as const) {
      const o = { strength: s, language: 'en', lineBreaks: false };
      expect(checkMeaningPreserved('I have one drive and one laptop', 'I have OneDrive and one laptop', o).ok).toBe(false);
      expect(checkMeaningPreserved('buy one get one free', 'Buy OneGet one free', o).ok).toBe(false);
      expect(checkMeaningPreserved('one plus two', 'OnePlus 2', o).ok).toBe(false);
      expect(checkMeaningPreserved('send it to one person', 'send it to OnePerson', o).ok).toBe(false);
      expect(checkMeaningPreserved('Upload the deck to one drive.', 'Upload the deck to OneDrive.', o).ok).toBe(false);
      // Beside another script main did not read the number word, and accepted (fourth review: 66 rows of the generated set).
      const zh = { ...o, language: 'zh-CN' };
      expect(checkMeaningPreserved('上传到one drive', '上传到OneDrive', zh).ok).toBe(true);
      expect(checkMeaningPreserved('我买了one plus手机', '我买了OnePlus手机', zh).ok).toBe(true);
    }
  });
});
