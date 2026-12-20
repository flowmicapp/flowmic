// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.4-a (the request profile: "a language
//     change the request did not ask for", judged clause by clause)
//   apps/server-core/src/compose/output-guard-request.ts (the only caller)
//
// "Did the language of the person's sentences change?" for the REQUEST profile of
// the compose output guard.
//
// ─── WHY NOT THE SHARE OF LETTERS (the defect this file replaces) ───────────
//
// The first version compared `dominantScript(text)` with `dominantScript(output)`,
// which counts LETTERS. One "Kubernetes" weighs as much as ten Han characters,
// so "我们下周把Vercel上的服务迁移到Kubernetes，然后通知大家。" (17 Han, 16 Latin)
// is Han by a hair, and its correct shortening "下周把Vercel服务迁到Kubernetes并通知
// 大家。" (12 Han, 16 Latin) is Latin: refused as language_changed. Every shorter
// rewrite of mixed Chinese moves that share the same way, and mixed text is what
// most people select. A share of script answers "how much of the page is Latin",
// not "did the sentence change language".
//
// ─── WHAT IT DOES INSTEAD ───────────────────────────────────────────────────
//
//   1. Not evidence of a language, removed first: URLs, e-mail addresses, code in
//      backticks, numbers with their units.
//   2. Both sides are cut into CLAUSES (sentence ends, commas, semicolons, colons,
//      line breaks), so "这个功能下周上线, but the docs are not ready" is a Chinese
//      clause and an English one, as the person wrote it.
//   3. A clause that contains Han, kana, Hangul or Cyrillic is in that language,
//      whatever Latin words sit inside it: Latin words inside a Chinese clause are
//      names, product words and terms, not English.
//      A clause written only in Latin letters is a Latin language (English,
//      French, German, Spanish when the stopwords say so, "some Latin language"
//      otherwise) — but on the TEXT side only if it has two words that are not
//      name-shaped: a clause that is only "Alice, Bob" says nothing.
//   4. An output clause counts as a CHANGE only if its language is not one the
//      text used AND its words are new: at least three Latin words that are in
//      neither the text nor the request and are not name-shaped, or at least two
//      Han / kana / Hangul characters in neither. A copied name, a kept English
//      clause, an English product name in a Japanese sentence are never new
//      language.
//   Japanese written in kanji only reads as Chinese by script ("確認済。要修正。"),
//   so a kanji-only clause is accepted for a Japanese text unless BOTH hold: the
//   whole output lost every kana the text had, and the clause carries a word
//   only Chinese grammar uses (还, 这, 们, 吗 … `ZH_ONLY_CHAR_RE`). That pair is
//   a Chinese translation of Japanese; either alone is a terse Japanese note.
//   On the text side a kanji-only clause of a text with kana ("来週、") is Japanese.
//
// ⚠️ What it cannot see (the known_miss rows of
// test/fixtures/compose-request-language-table.json pin the first two): a
// half-Chinese half-English text rewritten wholly in English (English is a
// language the text used); Japanese turned into kanji-only Chinese with no
// Chinese grammar word; a change between two languages it cannot tell apart in a
// clause too short for stopwords ("some Latin language" is compatible with every
// Latin language); a translated clause of fewer than three new words.

import { sentenceLanguage } from '../stt/stt-polish-guard-lang';

const NON_EVIDENCE_RES: readonly RegExp[] = [
  /`[^`]*`/gu,
  /(?:https?:\/\/|www\.)\S+/giu,
  // Negative lookbehinds keep failed email/domain matches from restarting inside the same run (O(N^2) ReDoS);
  // a dot only blocks after a label char so domains after ellipsis ("see...evil.com") still strip.
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu,
  /(?<![a-z0-9_-]|[a-z0-9-]\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|app|dev|ai|cn|co|me|edu|gov|uk|de|jp|fr)\b/giu,
  // numbers, with a unit or a percent sign directly after
  /[\p{N}]+(?:[.,:][\p{N}]+)*\s?(?:%|[A-Za-zµ]{1,3}\b)?/gu,
];

function stripNonEvidence(s: string): string {
  let out = s;
  for (const re of NON_EVIDENCE_RES) out = out.replace(re, ' ');
  return out;
}

const CLAUSE_SPLIT_RE = /[。！？!?；;：:，,、\n]+|\.(?=\s|$)/u;
const HAN_RE = /\p{Script=Han}/gu;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
const HANGUL_RE = /\p{Script=Hangul}/gu;
const CYRILLIC_RE = /\p{Script=Cyrillic}/gu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const LATIN_WORD_RE = /\p{Script=Latin}[\p{Script=Latin}'’-]*/gu;
const CYRILLIC_WORD_RE = /\p{Script=Cyrillic}+/gu;
// Function words of Chinese grammar that Japanese does not write (simplified
// forms and sentence particles). 的 is left out: Japanese uses it (具体的).
const ZH_ONLY_CHAR_RE = /[们这还把给没吗呢吧么个些说让从对]/u;
// Name-shaped: a capital anywhere after the first letter (iPhone, GitHub), all
// capitals (API), letters mixed with digits, or a capitalised word.
const NAME_SHAPE_RE = /^(?:\p{Lu}.*|\p{L}+\p{Lu}.*|.*\p{N}.*)$/u;

type ClauseLang = 'zh' | 'ja' | 'ko' | 'ru' | 'en' | 'fr' | 'de' | 'es' | 'latin';

const count = (s: string, re: RegExp): number => s.match(re)?.length ?? 0;

/** The clause's language by script, or the Latin-language reading for an all-Latin clause. */
function clauseLanguage(clause: string): ClauseLang | null {
  if (count(clause, KANA_RE) > 0) return 'ja';
  if (count(clause, HANGUL_RE) > 0) return 'ko';
  if (count(clause, HAN_RE) > 0) return 'zh';
  if (count(clause, CYRILLIC_RE) > 0) return 'ru';
  if (count(clause, LATIN_WORD_RE) === 0) return null;
  const l = sentenceLanguage(clause);
  return l === 'en' || l === 'fr' || l === 'de' || l === 'es' ? l : 'latin';
}

const isLatinLang = (l: ClauseLang): boolean => l === 'en' || l === 'fr' || l === 'de' || l === 'es' || l === 'latin';

function clauses(s: string): string[] {
  return stripNonEvidence(s).split(CLAUSE_SPLIT_RE).map((c) => c.trim()).filter((c) => c !== '');
}

const plainWords = (clause: string): string[] => (clause.match(LATIN_WORD_RE) ?? []).filter((w) => !NAME_SHAPE_RE.test(w));

/** The languages the text's own clauses are written in. */
function textLanguages(text: string): Set<ClauseLang> {
  const out = new Set<ClauseLang>();
  // "来週、" is a kanji-only clause of a Japanese sentence, not a Chinese one.
  const hasKana = count(text, KANA_RE) > 0;
  for (const c of clauses(text)) {
    let l = clauseLanguage(c);
    if (l === null) continue;
    if (l === 'zh' && hasKana && !ZH_ONLY_CHAR_RE.test(c)) l = 'ja';
    // A Latin clause made only of names ("Alice, Bob") is no evidence of a language.
    if (isLatinLang(l) && plainWords(c).length < 2) continue;
    out.add(l);
  }
  // An undetermined Latin clause in a text whose other Latin clauses ARE
  // determined is that language too (too short for stopwords), not a licence for
  // every Latin language.
  if (out.has('latin') && [...out].some((u) => u !== 'latin' && isLatinLang(u))) out.delete('latin');
  return out;
}

function compatible(l: ClauseLang, used: Set<ClauseLang>, kanjiOnlyIsJa: boolean): boolean {
  if (used.has(l)) return true;
  if (isLatinLang(l)) return [...used].some((u) => isLatinLang(u) && (u === 'latin' || l === 'latin'));
  if (l === 'zh' && used.has('ja') && kanjiOnlyIsJa) return true;
  return false;
}

/**
 * The first output clause that is in a language the text did not use and is
 * written in new words, as `{lang, clause}`; null when the language held.
 * `given` is the text and the request together (copied words are never new).
 */
export function changedLanguageClause(text: string, request: string, output: string): { lang: ClauseLang; clause: string } | null {
  const used = textLanguages(text);
  if (used.size === 0) return null;
  const given = `${text}\n${request}`;
  const givenWords = new Set((given.toLowerCase().match(LATIN_WORD_RE) ?? []).map((w) => w.replace(/['’]s$/u, '')));
  const givenCyr = new Set(given.toLowerCase().match(CYRILLIC_WORD_RE) ?? []);
  const givenChars = new Set(given.match(CJK_CHAR_RE) ?? []);
  // Kanji-only clauses are Japanese for a Japanese text, unless the output lost
  // every kana the text had AND the clause has Chinese grammar in it.
  const outputLostKana = count(output, KANA_RE) === 0 && count(text, KANA_RE) > 0;
  for (const c of clauses(output)) {
    const l = clauseLanguage(c);
    if (l === null || compatible(l, used, !(outputLostKana && ZH_ONLY_CHAR_RE.test(c)))) continue;
    let fresh: number;
    if (isLatinLang(l)) {
      fresh = plainWords(c).filter((w) => !givenWords.has(w.toLowerCase().replace(/['’]s$/u, ''))).length;
      if (fresh < 3) continue;
    } else if (l === 'ru') {
      fresh = (c.toLowerCase().match(CYRILLIC_WORD_RE) ?? []).filter((w) => !givenCyr.has(w)).length;
      if (fresh < 3) continue;
    } else {
      fresh = (c.match(CJK_CHAR_RE) ?? []).filter((ch) => !givenChars.has(ch)).length;
      if (fresh < 2) continue;
    }
    return { lang: l, clause: c };
  }
  return null;
}
