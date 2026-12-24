// NR-392 (2026-12-23) — is this Chinese text written in the script that was asked for?
//
// Chinese to Chinese (`zh` -> `zh-TW`, `zh` -> `zh-CN`) is a change of script. A
// sentence whose characters are the same in both comes back unchanged and is
// right; `我们在办公室开会` coming back unchanged for `zh-TW` is not. Rule 6 in
// output-guard.ts (`untranslated_echo`) asks this file which of the two it is.
//
// It answers two questions, and both must be yes. Is this a Chinese sentence at
// all: no letter of a third script (kana, Hangul, Cyrillic, ...), and fewer Latin
// words than Han characters. The declared `zh` does not settle that: `Please send
// the report to 王小明 by Friday` is spoken under it too. And is it in the script
// asked for:
//
// THE MEASURE: every Han character of the text belongs to the national character
// set of the target script (GB 2312 for Simplified, Big5 for Traditional), and
// none is a form of the other script that the set happens to contain as well.
// The pair table of the polish guard alone would not do: it holds 410 common
// pairs, and about 2,000 Simplified characters of GB 2312 (们 is one) are in
// neither it nor Big5.
//
// The direction of a mistake: a character this file is unsure about answers "no",
// which leaves the echo refused, as it was before NR-392.

import { TRAD_SIMP_PAIR_LIST } from '../stt/stt-polish-guard-cjk-tables';

export type ChineseScript = 'hans' | 'hant';

/** The script a Chinese language tag names, null for any other tag. A bare `zh`
 *  is Simplified, as in `promptLanguageName` (prompt.ts). */
export function chineseScriptOf(tag: string | undefined): ChineseScript | null {
  const [base, ...rest] = (tag ?? '').trim().toLowerCase().replace(/_/g, '-').split('-');
  if (base !== 'zh') return null;
  if (rest.includes('hant')) return 'hant';
  if (rest.includes('hans') || rest.length === 0) return 'hans';
  if (rest.length > 1) return null;
  if (['tw', 'hk', 'mo'].includes(rest[0]!)) return 'hant';
  return ['cn', 'sg'].includes(rest[0]!) ? 'hans' : null;
}

const HAN_CHAR_RE = /^\p{Script=Han}$/u;

/** Every Han character in a block of a double-byte encoding. */
function repertoire(encoding: string, leads: readonly (readonly [number, number])[], trails: readonly (readonly [number, number])[]): Set<string> {
  const decoder = new TextDecoder(encoding);
  const out = new Set<string>();
  for (const [l0, l1] of leads) for (let l = l0; l <= l1; l += 1) {
    for (const [t0, t1] of trails) for (let t = t0; t <= t1; t += 1) {
      const ch = decoder.decode(Uint8Array.of(l, t));
      if (HAN_CHAR_RE.test(ch)) out.add(ch);
    }
  }
  return out;
}

/** Forms of the other script that the target's own set also contains, beside the
 *  pairs of the polish guard's table. Each has another reading that is right in
 *  the target script (朱云, 乾坤), and a sentence with that reading stays refused.
 *  Left out on purpose, so accepted: characters both scripts use every day
 *  (台 周 只 面 才 制 表 准 向 回), where the unchanged text reads normally. */
const SHARED_SIMPLIFIED = '厂党丰云仆复夸尸岭怀怜恒扑扰挂柜洒洼晒炖痒确筑篱肮苹荐蚕蜡虫涂征郁霉里干松于吨圣栖忏瓮御范';
const SHARED_TRADITIONAL = '於乾瞭菸摺';

/** 里 as a length is written the same in both scripts. */
const LI_AS_LENGTH_RE = /[公英海]里|里程/gu;

let sets: Record<ChineseScript, ReadonlySet<string>> | null | undefined;

/** Built on first use, once. Null on a runtime without these encodings. */
function characterSets(): Record<ChineseScript, ReadonlySet<string>> | null {
  if (sets !== undefined) return sets;
  try {
    const hans = repertoire('gbk', [[0xb0, 0xf7]], [[0xa1, 0xfe]]); // the GB 2312 block of GBK
    const hant = repertoire('big5', [[0xa4, 0xc6], [0xc9, 0xf9]], [[0x40, 0x7e], [0xa1, 0xfe]]); // levels 1 and 2
    for (const pair of TRAD_SIMP_PAIR_LIST) {
      const [simplified, traditional] = [...pair] as [string, string];
      hant.delete(simplified);
      hans.delete(traditional);
    }
    for (const ch of SHARED_SIMPLIFIED) hant.delete(ch);
    for (const ch of SHARED_TRADITIONAL) hans.delete(ch);
    sets = { hans, hant };
  } catch {
    sets = null;
  }
  return sets;
}

/** A letter of a script that is neither Han nor Latin. `Common` holds signs that
 *  Chinese text uses as well (the micro sign in 5 µm). */
const THIRD_SCRIPT_RE = /[^\P{L}\p{Script=Han}\p{Script=Latin}\p{Script=Common}]/u;
const ASCII_RUN_RE = /[\x21-\x7e]+/gu;
/** A link with or without its scheme, or a mail address, as one unbroken run.
 *  The two classes share no character: overlapping ones hang on a long `-----`. */
const LINK_RE = /:\/\/|@|^[^\w-]*(?:[\w-]+\.)+[\w-]+\//u;
const LATIN_WORD_RE = /\p{Script=Latin}[\p{Script=Latin}\p{M}\p{N}'’._-]*/gu;

/** A Chinese sentence, which may have some Latin words in it; a link is one word. */
function isChineseSentence(text: string): boolean {
  if (THIRD_SCRIPT_RE.test(text)) return false;
  const words = text.replace(ASCII_RUN_RE, (run) => (LINK_RE.test(run) ? ' link ' : run)).match(LATIN_WORD_RE);
  let han = 0;
  for (const ch of text) if (HAN_CHAR_RE.test(ch)) han += 1;
  return (words?.length ?? 0) < han;
}

/** True when `text` is a Chinese sentence and every Han character of it is one the
 *  script writes. */
export function isWrittenInChineseScript(text: string, script: ChineseScript): boolean {
  const own = characterSets()?.[script];
  if (own === undefined || !isChineseSentence(text)) return false;
  for (const ch of text.replace(LI_AS_LENGTH_RE, '')) {
    if (HAN_CHAR_RE.test(ch) && !own.has(ch)) return false;
  }
  return true;
}
