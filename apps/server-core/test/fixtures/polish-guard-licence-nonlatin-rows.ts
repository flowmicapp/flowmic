// Rows of the fourth review's property run (letters outside Latin), shared by
// the fixed sample in stt-polish-guard-licence.test.ts and the script that
// recorded main's verdicts for it (fixtures/polish-guard-licence-nonlatin-sample.json).
// A word of another script is put beside, before or inside a stretch that
// sounds like the term (Latin or the term heard in the word's own script),
// or after the term's first word already written (the refine pass), and the
// polished side writes the term over the whole: only the term is declared.

export interface Row { raw: string; pol: string; term: string; lang: string; s: 'strict' | 'smooth'; tpl: string }

interface Term { term: string; lat: string; han: string | null; first: string }
const SECOND = ['Pay', 'Co', 'One', 'Man', 'Duo', 'Studio'];
export const SAMPLE_TERMS: readonly Term[] = [
  { term: 'FlowMic', lat: 'flow mic', han: '飞麦克', first: 'FlowMic' },
  ...SECOND.map((x) => ({ term: `FlowMic ${x}`, lat: 'flow mic', han: '飞麦克', first: 'FlowMic' })),
  { term: 'iPhone Co', lat: 'iphone', han: '爱疯', first: 'iPhone' },
  { term: 'Apple Pay', lat: 'apple', han: null, first: 'Apple' },
];
export const CONTEXTS = {
  zh: [['', '了'], ['我们今天用', '录一段，然后发给大家看看']],
  ko: [['', ' 써요'], ['오늘 회의에서 ', ' 로 녹음하고 다 같이 들어 봤어요']],
  ja: [['', 'です'], ['今日の会議で', 'を使って録音して、みんなで聞きました']],
  ru: [['', ' есть'], ['сегодня на встрече мы ', ' записали и потом все послушали']],
} satisfies Record<string, ReadonlyArray<readonly [string, string]>>;
/** The spoken languages of the sample (the guard's session languages, not UI locales). */
export type Lang = keyof typeof CONTEXTS;
const NATIVE: Partial<Record<Lang, string>> = { ko: '플로우마이크', ja: 'フローマイク', ru: 'флоу майк' };
/** The session language tag of a sample language (Chinese is spoken as zh-CN). */
export const language = (L: Lang): string => (L === 'zh' ? 'zh-CN' : L);

/** The term heard in the word's own script, when the ear has one. */
export function heardNative(t: Term, L: Lang): string | null {
  return L === 'zh' ? t.han : t.first === 'FlowMic' ? NATIVE[L] ?? null : null;
}

export function sampleRows(w: string, L: Lang): Row[] {
  const out: Row[] = [];
  const sp = L === 'zh' ? '' : ' ';
  for (const t of SAMPLE_TERMS) {
    for (const [pre, post] of CONTEXTS[L]) {
      const push = (stretch: string, tpl: string, s: 'strict' | 'smooth' = 'strict'): void => {
        out.push({ raw: pre + stretch + post, pol: pre + t.term + post, term: t.term, lang: language(L), s, tpl });
      };
      push(`${t.lat} ${w}`, 'lat-after');
      push(`${t.lat}${w}`, 'lat-after-glued');
      push(`${w} ${t.lat}`, 'lat-before');
      const [a, ...b] = t.lat.split(' ');
      if (b.length > 0) push(`${a} ${w} ${b.join(' ')}`, 'lat-inside');
      const nat = heardNative(t, L);
      if (nat !== null) {
        push(`${nat}${sp}${w}`, 'nat-after');
        push(`${w}${sp}${nat}`, 'nat-before');
        if (L === 'zh') push(`${nat.slice(0, 1)}${w}${nat.slice(1)}`, 'nat-inside');
      }
      if (t.term.includes(' ')) {
        for (const s of ['smooth', 'strict'] as const) {
          push(`${t.first} ${w}`, `written-${s}`, s);
          push(`${t.first}${w}`, `written-glued-${s}`, s);
        }
      }
    }
  }
  return out;
}

const SAMPLE_LISTS: Record<Lang, string> = {
  zh: '赔 欠 甭 扣 多 少 不 没 别 更 只 都 一 两 半 再 还 也 就 才 退款 退货 扣款 返现 续费 退订 翻倍 下个月 还钱 很多钱 没有 不要 已经 明天 昨天 专经 烧录',
  ko: '만 더 안 못 다 또',
  ja: 'だけ もう まだ ない しか',
  ru: 'не уже только ещё нет',
};
export const SAMPLE_WORDS: ReadonlyArray<readonly [string, Lang]> = (Object.keys(SAMPLE_LISTS) as Lang[])
  .flatMap((L) => SAMPLE_LISTS[L].split(' ').map((w) => [w, L] as const));
