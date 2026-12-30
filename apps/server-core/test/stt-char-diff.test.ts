// The polish check compares what was said with the model's answer character by
// character. Its table had a cell for every pair of characters; stt-char-diff.ts
// answers without the table (06 §5, block of 2026-12-28). Pinned here:
//   - the script is the very one the table gave, not only one of the same length
//     (the stretches it leaves decide the judgement);
//   - main's check with its cheap stretches judges as main's check with its own;
//   - four times the text is about four times the work, counted in words of bits.
//
// REVERSE CONTROLS (each seen red with this file, then put back):
//   - editOps asks for a deletion before a replacement ⇒ the first case;
//   - keepOps deletes before it inserts the last character ⇒ the second case;
//   - the band is the whole row from the start ⇒ the two work cases;
//   - a band too narrow is filled to its end, or OFTEN is as many as there are words ⇒ the third;
//   - justBefore counts its characters from the place asked about, spaces and all ⇒ its case;
//   - moreThan counts one too few ⇒ its case, and main's.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { diffWords, editCount, editOps, keepOps, moreThan, OP_DEL, OP_EQ, OP_INS, OP_SUB } from '../src/stt/stt-char-diff';
import { justBefore } from '../src/stt/stt-guard-look-back';
import { checkMeaningPreserved, type GuardOpts } from '../src/stt/stt-polish-guard';
import { checkMeaningPreserved as mainCheck } from '../src/stt/main-guard/stt-polish-guard';
import { MAIN_STRETCHES } from './fixtures/main-guard-stretches';

let seed = 20261228;
const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return Math.floor(seed / 65536) % n; };
const pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)]!;

/** The table `diffChars` had, with its walk back. */
function editTable(a: readonly string[], b: readonly string[]): number[] {
  const [n, m] = [a.length, b.length];
  const dp = Array.from({ length: n + 1 }, (_v, i) => Array.from({ length: m + 1 }, (_w, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! : 1 + Math.min(dp[i - 1]![j - 1]!, dp[i - 1]![j]!, dp[i]![j - 1]!);
  const ops: number[] = [];
  let [i, j] = [n, m];
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) { ops.push(OP_EQ); i--; j--; }
    else if (i > 0 && j > 0 && dp[i]![j] === dp[i - 1]![j - 1]! + 1) { ops.push(OP_SUB); i--; j--; }
    else if (i > 0 && dp[i]![j] === dp[i - 1]![j]! + 1) { ops.push(OP_DEL); i--; }
    else { ops.push(OP_INS); j--; }
  }
  return ops.reverse();
}
/** The table `hunksOf` had, with its walk forward. */
function keepTable(a: readonly string[], b: readonly string[]): number[] {
  const [n, m] = [a.length, b.length];
  const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const ops: number[] = [];
  let [i, j] = [0, 0];
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { ops.push(OP_EQ); i++; j++; }
    else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) { ops.push(OP_INS); j++; }
    else { ops.push(OP_DEL); i++; }
  }
  return ops;
}
/** Random text over a small alphabet, and the same text with a share of it changed. */
function pair(alphabet: readonly string[], len: number, changed: number): [string[], string[]] {
  const a = Array.from({ length: len }, () => pick(alphabet));
  const b = a.flatMap((c) => (rnd(100) >= changed ? [c] : pick([[], [pick(alphabet)], [c, pick(alphabet)]])));
  return [a, b];
}
const SIZES: readonly [number, number][] = [[0, 0], [1, 50], [7, 40], [40, 10], [130, 3], [300, 60], [700, 1], [1100, 20]];

describe('the same script as the table', () => {
  it('editOps, and editCount as its number of changes', () => {
    for (let r = 0; r < 96; r++) {
      const [len, changed] = SIZES[r % SIZES.length]!;
      const [a, b] = pair([...'abcdeい不 '].slice(0, 2 + rnd(6)), len, changed);
      const table = editTable(a, b);
      expect([...editOps(a, b, 0, a.length, b.length)]).toEqual(table);
      expect(editCount(a, b)).toBe(table.filter((o) => o !== OP_EQ).length);
    }
  }, 60_000);
  it('keepOps', () => {
    for (let r = 0; r < 96; r++) {
      const [len, changed] = SIZES[r % SIZES.length]!;
      const [a, b] = pair([...'abcdeい不 '].slice(0, 2 + rnd(6)), len, changed);
      expect([...keepOps(a, b, 0, a.length, b.length)]).toEqual(keepTable(a, b));
    }
  }, 60_000);
  it('from a place inside the texts', () => {
    const [a, b] = [[...'xxabcde'], [...'xxabde']];
    expect([...editOps(a, b, 2, 5, 4)]).toEqual(editTable([...'abcde'], [...'abde']));
    expect([...keepOps(a, b, 2, 5, 4)]).toEqual(keepTable([...'abcde'], [...'abde']));
  });
});

describe('justBefore', () => {
  const END = [/\d\s*$/u, /(?:^|[.!?:;。！？\n«»“"])[\s\p{Pi}\p{Ps}]*$/u, /\p{Script=Latin}+\s*$/u, /[.!?:;"„«»]$/u, /^\s*$/u];
  it('gives patterns anchored at the end what the whole text gave them', () => {
    let hits = 0;
    for (let r = 0; r < 400; r++) {
      const s = Array.from({ length: 700 }, () => pick(['a', 'b1', ' ', '. ', '“', '不', '3', ' '.repeat(rnd(130)), 'word '])).join('');
      const at = rnd(s.length);
      for (const re of END) {
        const whole = re.exec(s.slice(0, at))?.[0];
        if (whole !== undefined) hits += 1;
        expect(re.exec(justBefore(s, at))?.[0]).toBe(whole);
      }
    }
    expect(hits).toBeGreaterThan(200); // the patterns do match
  });
  it('hands over a short end of a long text', () => {
    expect(justBefore('word '.repeat(5000), 20_000).length).toBeLessThan(210);
  });
});

it('moreThan stops at the first one too many', () => {
  const seen: number[] = [];
  expect(moreThan(1, [1, 2, 3, 4], (x) => { seen.push(x); return true; })).toBe(true);
  expect(seen).toEqual([1, 2]);
  expect(moreThan(2, [1, 2], () => true)).toBe(false);
});

const LINES: Record<string, readonly string[]> = {
  en: ['so we have twenty two files and the first one is not ready ', 'please send it to Anna before 5 pm. ', 'I think comma we should ship it ', 'open quote hello end quote he said ', 'they cannot merge the branches '],
  'zh-CN': ['我们今天下午三点开会，', '不要把代码合并到主分支。', '他说这个 bug 已经修好了 ', '一共有二十二个文件，', '我觉得可以上线'],
  ko: ['내일 회의에 가지 않아요 ', '세 시에 시작합니다. ', '코드를 합치지 마세요 '], ru: ['мы не пойдём завтра на встречу, ', 'у нас двадцать два файла ', 'это работает хорошо. '],
  de: ['wir haben drei Komma fünf Punkte ', 'Sie gehen nicht nach Berlin. '], ja: ['明日は会議に行きません。', '三時に始まります、', 'コードを直した'], fr: ['nous avons vingt deux fichiers et ', "il n'est pas prêt. "],
};
/** What a model does to a line: small edits, a word out, a word in, a letter changed. */
function answer(raw: string): string {
  const words = raw.split(' ');
  const out = words.flatMap((w) => { const r = rnd(60); return r === 0 ? [] : r === 1 ? [w, pick(words)] : r === 2 ? [`${w}, `] : r === 3 ? [w.slice(1)] : r === 4 ? [w.toUpperCase()] : [w]; });
  return out.join(' ').trim();
}

describe('main judges as it did', () => {
  it('with its cheap stretches as with its own, on random lines of seven languages', async () => {
    // Main's files with main's stretches put back, bundled for this test alone.
    const src = join(__dirname, '../src/stt');
    const dir = mkdtempSync(join(tmpdir(), 'main-guard-'));
    try {
      const { resolveEsbuild } = await import(pathToFileURL(join(__dirname, '../../../verify/eval/eval-prod-bundle.mjs')).href) as { resolveEsbuild(): { entry: string } };
      const esbuild = await import(pathToFileURL(resolveEsbuild().entry).href) as { build(o: object): Promise<unknown> };
      let back = 0;
      await esbuild.build({
        entryPoints: [join(src, 'main-guard/stt-polish-guard.ts')], bundle: true, format: 'cjs', platform: 'node', outfile: join(dir, 'own.cjs'), logLevel: 'error',
        plugins: [{ name: 'main-stretches', setup(b: { onLoad(o: object, f: (a: { path: string }) => object): void }): void {
          b.onLoad({ filter: /main-guard[\\/][^\\/]+\.ts$/ }, ({ path }) => {
            const left = [...(MAIN_STRETCHES[basename(path, '.ts')] ?? [])];
            const contents = readFileSync(path, 'utf8').split('\n').filter((l) => !l.endsWith('// CHEAP import')).join('\n')
              .replace(/^\/\/ CHEAP\n[\s\S]*?^\/\/ CHEAP end\n/gmu, () => { back += 1; return left.shift()!; });
            return { contents, loader: 'ts' };
          });
        } }],
      });
      expect(back).toBe(Object.values(MAIN_STRETCHES).flat().length); // every stretch is main's own in this copy
      const own = (createRequire(__filename)(join(dir, 'own.cjs')) as { checkMeaningPreserved: typeof mainCheck }).checkMeaningPreserved;
      let accepted = 0;
      const rounds = 420;
      for (let r = 0; r < rounds; r++) {
        const language = pick(Object.keys(LINES));
        const raw = Array.from({ length: 1 + rnd(r % 20 === 0 ? 60 : 12) }, () => pick(LINES[language]!)).join('');
        const pol = answer(raw);
        const o: GuardOpts = { strength: pick(['strict', 'smooth'] as const), language, declaredTerms: pick([[], ['FlowMic', 'Anna']]), lineBreaks: false };
        const verdict = mainCheck(raw, pol, o);
        expect(verdict).toEqual(own(raw, pol, o));
        if (verdict.ok) accepted += 1;
      }
      expect(accepted).toBeGreaterThan(rounds / 10); // both judgements occur
      expect(accepted).toBeLessThan(rounds * 0.9);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

describe('a long line costs in proportion to its length', () => {
  /** A line of about `n` characters and an answer with three commas out: near the start, a third in, near the end. */
  const line = (unit: string, n: number): [string, string] => {
    const raw = Array.from({ length: Math.ceil(n / unit.length) }, (_v, i) => unit.replace('#', String.fromCharCode(97 + (i % 26)))).join('');
    const cut = (at: number): string => raw.slice(at).replace(', ', ' ');
    const [third, end] = [Math.floor(n / 3), n - 200];
    return [raw, raw.slice(0, third).replace(', ', ' ') + cut(third).slice(0, end - third) + cut(end)];
  };
  const work = (raw: string, pol: string, language: string): number => {
    const before = diffWords.count;
    checkMeaningPreserved(raw, pol, { strength: 'smooth', language, lineBreaks: false });
    return diffWords.count - before;
  };
  it.each([['en', 'the plan # is good, and we talked about it on monday, '], ['zh-CN', '我们讨论了计划#, 然后决定把代码合并, ']])('%s', (language, unit) => {
    const [small, large] = [work(...line(unit, 6_000), language), work(...line(unit, 24_000), language)];
    expect(small).toBeGreaterThan(1_000); // the counter sees the work at all
    expect(large / small).toBeLessThan(6); // the table: 16
    expect(large).toBeLessThan(24_000 * 60); // the table: 24,000 cells for every character
  });
  it('nor is a text of other characters, or one with its halves exchanged, filled three times over', () => {
    const kana = (n: number): string[] => Array.from({ length: n }, () => String.fromCharCode(0x3041 + rnd(80)));
    const [a, other] = [kana(12_000), kana(12_000)];
    const whole = (12_000 * 12_000) / 32; // the whole table, in words
    for (const b of [other, [...a.slice(6_000), ...a.slice(0, 6_000)]]) {
      for (const script of [editOps, keepOps]) {
        const before = diffWords.count;
        script(a, b, 0, a.length, b.length);
        expect((diffWords.count - before) / whole).toBeLessThan(2.2); // 1.25 to 1.97; filled to the end 2.27, bits set again for every row 4.3
      }
    }
  });
});
