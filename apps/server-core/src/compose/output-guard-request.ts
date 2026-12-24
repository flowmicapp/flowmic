// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.4-a (organize with the person's request)
//   apps/server-core/src/compose/output-guard.ts (the guard this profile belongs
//     to; `guardComposeOutput` dispatches here and is still the only place a
//     verdict is minted for the wire)
//   apps/server-core/src/compose/prompt.ts `organizeRequestTemplate` (the
//     instructions this profile checks the answer against)
//
// The REQUEST PROFILE of the compose output guard: organize, when
// `compose:start.request` is in effect ("make it shorter", "改成三点").
//
// ─── WHY A SEPARATE PROFILE ─────────────────────────────────────────────────
//
// Organize's own rules assume the output is the input tightened: it refuses a
// result under 25% of the input (`over_compressed`), it measures the language
// against the declared `source_lang`, and it holds growth to 4×. With a request,
// a result a fifth of the input IS the answer to "make it one sentence", and
// `source_lang` describes the language the request was SPOKEN in, not the text's
// (04 §3.4-a). Running organize's rules here would refuse correct answers, and a
// guard that refuses correct work gets loosened until it refuses nothing
// (output-guard.ts, CALIBRATION). So this profile keeps the rules whose question
// is still the same question and replaces the ones whose question changed.
//
// 🔴 It never runs without a request: `guardComposeOutput` calls it only when
// `input.request` is present and the task is organize. With no request every
// rule of today's organize check runs exactly as before.
//
// ─── WHAT IT REFUSES, IN ORDER ──────────────────────────────────────────────
//
//   empty_output            nothing came back (unlike plain organize — see below)
//   request_not_a_rewrite   the model's refusal token, or there was no text to rewrite
//   assistant_frame         a preface / self-identification (shared detector)
//   request_echoed          the request handed back instead of a rewrite
//   language_changed        an output clause in a language the text does not use,
//                           in new words, not asked for (output-guard-request-lang.ts)
//   invented_numerals       a value in neither the text nor the request
//   invented_links          a link / email / domain in neither
//   invented_latin_tokens   a Latin word in a Han text, in neither (organize rule 8, request-aware)
//   invented_names          a capitalised name / acronym in neither (Latin texts)
//   volume_runaway          growth past the bound (wider only when the request asks to expand)
//
// ⚠️ WHAT IT CANNOT SEE, stated so nobody cites it for more:
//   · names written in Han / kana / Hangul / Cyrillic. "Add 张三 to the list" and
//     an invented 李四 look the same to a deterministic check; there is no word
//     boundary or capital letter to anchor on.
//   · whether the rewrite did what was asked (shorter, politer). That is quality,
//     and quality is the eval's question, not this file's.
//   · an instruction inside the text that the model obeyed in a way that is
//     still a plausible rewrite. The prompt frames the text as data; the checks
//     here catch the obeyed instruction only when it leaves one of the marks
//     above (a new number, link or name, the refusal token, runaway growth).
//   · the language changes output-guard-request-lang.ts lists in its own header
//     (same-script change in a clause too short for stopwords, among others).

import { HAN_RE, countMatching, cpLen, letterCount, normalizeForEcho } from './output-guard-text';
import { assistantFrame } from './output-guard-frames';
import { inventedNumbers } from './output-guard-numbers';
import { HAN_SOURCE_FRACTION } from './output-guard-volume';
import { sentenceLanguage } from '../stt/stt-polish-guard-lang';
import { changedLanguageClause } from './output-guard-request-lang';
import type { LogFacts } from '../obs/no-text';

/** The one reply the organize request template (prompt.ts
 *  `organizeRequestTemplate`) tells the model to give when the request does not
 *  ask for a change to the text. Defined here, where it is refused on. */
export const REQUEST_NOT_A_REWRITE_TOKEN = 'NO_REWRITE';

export type RequestGuardRule =
  | 'empty_output'
  | 'request_not_a_rewrite'
  | 'assistant_frame'
  | 'request_echoed'
  | 'language_changed'
  | 'invented_numerals'
  | 'invented_links'
  | 'invented_latin_tokens'
  | 'invented_names'
  | 'volume_runaway';

/** `detail` quotes the text; `guardComposeOutput` seals it (obs/no-text.ts) before
 *  anything else sees it. `log` is what a log may say. */
export type RequestGuardVerdict = { ok: true } | { ok: false; rule: RequestGuardRule; detail: string; log: LogFacts };

// ─── what the request asks for (deterministic word lists) ───────────────────
//
// Two questions only: does it name a language (then the language rules stand
// aside, because a language change may be exactly what was asked), and does it
// ask to make the text longer (then the growth bound widens, but stays a bound).
// Substring match on the lower-cased request; stems where a language inflects.
// A miss here costs a refusal the person can see and retry; a false hit only
// switches off the language rules for that one turn.

const LANGUAGE_WORDS: readonly string[] = [
  'english', 'chinese', 'mandarin', 'cantonese', 'japanese', 'korean', 'french', 'spanish', 'german',
  'russian', 'italian', 'portuguese', 'arabic', 'translate', 'traditional', 'simplified',
  '英文', '英语', '中文', '汉语', '漢語', '普通话', '粤语', '日文', '日语', '韩文', '韩语', '法文', '法语',
  '西班牙', '德文', '德语', '俄文', '俄语', '繁体', '繁體', '简体', '翻译', '翻譯', '意大利', '葡萄牙',
  '英語', '中国語', '日本語', '韓国語', 'フランス語', 'ドイツ語', 'スペイン語', 'ロシア語', '翻訳',
  '영어', '중국어', '일본어', '한국어', '프랑스어', '독일어', '스페인어', '러시아어', '번역',
  'anglais', 'chinois', 'japonais', 'coréen', 'français', 'espagnol', 'allemand', 'russe', 'tradui',
  'inglés', 'ingles', 'chino', 'japonés', 'coreano', 'francés', 'español', 'alemán', 'ruso', 'traduc',
  'englisch', 'chinesisch', 'japanisch', 'koreanisch', 'französisch', 'spanisch', 'deutsch', 'russisch', 'übersetz',
  'английск', 'китайск', 'японск', 'корейск', 'французск', 'испанск', 'немецк', 'русск', 'перевед', 'переведи',
];

const EXPAND_WORDS: readonly string[] = [
  'expand', 'longer', 'lengthen', 'elaborate', 'more detail', 'in detail', 'flesh out', 'add more', 'extend',
  '扩写', '扩展', '擴寫', '展开', '详细', '詳細', '长一点', '長一點', '写长', '丰富', '补充', '多写', '加长', '扩充',
  '詳しく', '長く', '膨らま', '길게', '자세히', 'développe', 'plus long', 'détaill', 'amplía', 'amplia',
  'más largo', 'detall', 'desarroll', 'länger', 'ausführlich', 'erweiter', 'подробн', 'длиннее', 'расширь',
];

const mentions = (request: string, words: readonly string[]): boolean => {
  const r = request.toLowerCase();
  return words.some((w) => r.includes(w));
};
export const requestNamesLanguage = (request: string): boolean => mentions(request, LANGUAGE_WORDS);
export const requestAsksToExpand = (request: string): boolean => mentions(request, EXPAND_WORDS);

// ─── growth bound ───────────────────────────────────────────────────────────
//
// Organize allows 4× with a 24-character floor; that floor is too small here,
// because "write it as a polite email" over a five-word note legitimately turns
// 20 characters into 150. The floors are absolute (a short text has room to
// become a short message), the ratios cap long texts. Calibrated against the
// R5 eval set (2026-12-16, scripts/eval/speech-quality/run-compose-request.mjs);
// the numbers there are the evidence, not these comments.
export const REQUEST_VOLUME_FLOOR_CHARS = 200;
export const REQUEST_MAX_EXPANSION = 3;
export const REQUEST_EXPAND_FLOOR_CHARS = 800;
export const REQUEST_EXPAND_MAX_EXPANSION = 8;

export function requestVolumeBudget(text: string, request: string): number {
  const inLen = cpLen(text);
  return requestAsksToExpand(request)
    ? Math.max(REQUEST_EXPAND_FLOOR_CHARS, inLen * REQUEST_EXPAND_MAX_EXPANSION)
    : Math.max(REQUEST_VOLUME_FLOOR_CHARS, inLen * REQUEST_MAX_EXPANSION);
}

// ─── links ──────────────────────────────────────────────────────────────────

// Negative lookbehinds keep failed email/domain matches from restarting inside the same run (O(N^2) ReDoS);
// a dot only blocks after a label char so domains after ellipsis ("see...evil.com") still match.
const LINK_RE = /(?:https?:\/\/|www\.)[^\s<>"'`）)\]】，。、！？]+|(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+|(?<![a-z0-9_-]|[a-z0-9-]\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|app|dev|ai|cn|co|me|edu|gov|uk|de|jp|fr)\b/giu;

function inventedLinks(given: string, output: string): string[] {
  const have = given.toLowerCase();
  // Strip leading hyphens so list dashes attached to a domain ("-foo.com") match the bare domain in source.
  const seen = new Set((output.match(LINK_RE) ?? []).map((l) => l.replace(/(?<![.,;:!?])[.,;:!?]+$/u, '').replace(/^-+/, '')));
  return [...seen].filter((l) => l.length > 0 && !have.includes(l.toLowerCase()));
}

// ─── names ──────────────────────────────────────────────────────────────────
//
// Two shapes a deterministic check can anchor on in Latin script:
//   · an ACRONYM-LIKE token — two or more capitals, or letters with an inner
//     capital or a digit (API, AWS, iPhone, GPT4). Anywhere in the output, any
//     Latin language: no style change produces one of these out of nothing.
//   · a CAPITALISED word that does not start a sentence (Maria, Berlin, Monday),
//     only for English / French / Spanish texts — German capitalises every noun,
//     and a text too short to name its language is left alone for the same reason.
// Each is compared case-insensitively against the text and the request as whole
// words, so "friday" → "Friday" and a name the request supplies both pass.
// The small allowlist is the words a register change adds by itself
// (salutations, sign-offs, the pronoun I); none of them is a name.

const NAME_ALLOW = new Set([
  'i', "i'm", "i'll", "i've", "i'd", 'ok', 'okay', 'asap', 'fyi', 'ps', 'am', 'pm', 'todo', 'faq', 'eta', 'tl', 'dr',
  'dear', 'hi', 'hello', 'hey', 'thanks', 'thank', 'regards', 'best', 'sincerely', 'cheers', 'team', 'all',
  'everyone', 'sir', 'madam', 'mr', 'mrs', 'ms', 'dr', 'please', 'kind', 'warm', 'yours', 'bonjour', 'madame',
  'monsieur', 'cordialement', 'merci', 'hola', 'saludos', 'gracias', 'estimado', 'estimada', 'atentamente',
]);
const CAP_LANGS = new Set(['en', 'fr', 'es']);
const LATIN_TOKEN_RE = /[\p{Script=Latin}][\p{Script=Latin}\p{N}'’-]*/gu;
// Gate on alphanumerics and split overlapping quantifiers so long tokens with
// an interior hyphen or apostrophe cannot backtrack quadratically.
const ALNUM_ONLY_RE = /^[\p{L}\p{N}]+$/u;
const ACRONYM_HEAD_CAP_RE = /^\p{Lu}{2}[\p{N}\p{Lu}]*s?$/u;
const ACRONYM_INNER_CAP_RE = /^\p{L}(?:(?!\p{Lu})\p{L})*\p{Lu}/u;
const ACRONYM_DIGIT_RE = /^\p{L}+\p{N}/u;
const isAcronym = (t: string): boolean => ALNUM_ONLY_RE.test(t)
  && (ACRONYM_HEAD_CAP_RE.test(t) || ACRONYM_INNER_CAP_RE.test(t) || ACRONYM_DIGIT_RE.test(t));
const CAPITALISED_RE = /^\p{Lu}\p{Ll}/u;
// What may sit before a sentence start: nothing, closing punctuation, a line
// break, or list markup. Checked in O(N) over the output without slicing prefixes.
const OPEN_PREFIX_CHAR_RE = /[\s"'“‘(（«]/u;
const SENTENCE_END_PUNCT_RE = /[.!?。！？:：;；]/u;

// Strip trailing apostrophes/hyphens on both source/request and output so
// single-quoted or hyphen-suffixed tokens ('API', 'Alice') match.
const stripTrailingDashQuote = (t: string): string => t.replace(/(?<!['’-])['’-]+$/u, '');
const tokenKey = (t: string): string => t.toLowerCase().replace(/['’]s$/u, '');

function wordSet(s: string): Set<string> {
  return new Set((s.toLowerCase().match(LATIN_TOKEN_RE) ?? []).map((w) => tokenKey(stripTrailingDashQuote(w))));
}

function inventedNames(text: string, request: string, output: string, textLang: string | null): string[] {
  const have = wordSet(`${text}\n${request}`);
  const novel: string[] = [];
  let lineStart = 0;
  let nextNl = output.indexOf('\n');
  let cachedLineStart = -1;
  let cachedListEnd = -1;
  const listPrefixEnd = (ls: number): number => {
    if (ls === cachedLineStart) return cachedListEnd;
    cachedLineStart = ls;
    let p = ls;
    while (p < output.length && /\s/u.test(output[p]!)) p += 1;
    if (p < output.length && /[-*•·]/.test(output[p]!)) {
      cachedListEnd = p + 1;
    } else {
      let d = p;
      while (d < output.length && output[d]! >= '0' && output[d]! <= '9') d += 1;
      cachedListEnd = d > p && d < output.length && /[.)、]/.test(output[d]!) ? d + 1 : -1;
    }
    return cachedListEnd;
  };
  for (const m of output.matchAll(LATIN_TOKEN_RE)) {
    const token = stripTrailingDashQuote(m[0]);
    const key = tokenKey(token);
    if (token.length < 2 || have.has(key) || NAME_ALLOW.has(key)) continue;
    if (isAcronym(token)) { novel.push(token); continue; }
    if (textLang === null || !CAP_LANGS.has(textLang) || !CAPITALISED_RE.test(token)) continue;
    while (nextNl !== -1 && nextNl < m.index) {
      lineStart = nextNl + 1;
      nextNl = output.indexOf('\n', lineStart);
    }
    let k = m.index;
    while (k > lineStart && OPEN_PREFIX_CHAR_RE.test(output[k - 1]!)) k -= 1;
    if (k === lineStart || SENTENCE_END_PUNCT_RE.test(output[k - 1]!) || k === listPrefixEnd(lineStart)) continue;
    novel.push(token);
  }
  return [...new Set(novel)];
}

// ─── inline enumeration ─────────────────────────────────────────────────────
//
// "改成三点" is often answered on ONE line: 「要做这些：1. 领电脑；2. 开通邮箱；3. 找行政拿门禁卡。」
// The numbers rule only recognises list markers at the start of a line
// (output-guard-numbers.ts `blankListMarkers`), so the inline 2 was refused as an
// invented number (R5 eval, pair h-04). Here only, before the numbers rule: a run
// of markers 1, 2, 3 … in order of appearance (two or more, starting at 1) is
// numbering, not a value, and is blanked. A lone "2." or a run that skips is
// left for the numbers rule to judge.
const INLINE_MARK_RE = /[（(](\d{1,2})[)）]|(?<![\d.,])(\d{1,2})[.、．)）](?!\d)/gu;

export function blankInlineEnumeration(output: string): string {
  const marks = [...output.matchAll(INLINE_MARK_RE)].map((m) => ({ n: Number(m[1] ?? m[2]), at: m.index, len: m[0].length }));
  const blank: typeof marks = [];
  let run: typeof marks = [];
  const flush = (): void => { if (run.length >= 2) blank.push(...run); run = []; };
  for (const mk of marks) {
    if (mk.n === run.length + 1) run.push(mk);
    else { flush(); if (mk.n === 1) run = [mk]; }
  }
  flush();
  if (blank.length === 0) return output;
  const parts: string[] = [];
  let pos = 0;
  for (const mk of blank) {
    parts.push(output.slice(pos, mk.at), '¤'.repeat(mk.len));
    pos = mk.at + mk.len;
  }
  parts.push(output.slice(pos));
  return parts.join('');
}

// ─── the profile ────────────────────────────────────────────────────────────

const LATIN_WORD_RE = /[A-Za-z]{2,}/gu;

/**
 * Judge an organize-with-request output. `text` is what the model was given as
 * the user message (post dictionary-replace), `request` the instruction it was
 * given (the same string the prompt embedded), `output` the complete answer
 * after the wrapping repair.
 *
 * 🔴 EMPTY IS REFUSED HERE, unlike plain organize, which passes an empty result
 * through to the phone's own COMPOSE_EMPTY_OUTPUT sentence (output-guard.ts,
 * "nothing came back"). That delegation exists because the phone already owns
 * the answer; on this path the only consumer is a speaker that would replace the
 * person's selected text with the result, and `request_applied` on an empty
 * result would tell it to. One answer for one question: refused, text untouched.
 */
export function guardRequestOutput(text: string, request: string, output: string): RequestGuardVerdict {
  const no = (rule: RequestGuardRule, detail: string, facts: LogFacts = {}): RequestGuardVerdict => ({ ok: false, rule, detail, log: facts });
  if (output.trim() === '') return no('empty_output', 'the model returned nothing');
  if (output.includes(REQUEST_NOT_A_REWRITE_TOKEN) && !text.includes(REQUEST_NOT_A_REWRITE_TOKEN)) {
    return no('request_not_a_rewrite', 'the model answered that the request does not ask for a change to this text');
  }
  if (text.trim() === '') return no('request_not_a_rewrite', 'there is no text to rewrite');

  const frame = assistantFrame(text, output);
  if (frame !== null) return no('assistant_frame', `output opens with an assistant frame: ${JSON.stringify(frame)}`, { frame_chars: frame.length });

  const outN = normalizeForEcho(output);
  const reqN = normalizeForEcho(request);
  if (reqN.length > 0 && !normalizeForEcho(text).includes(reqN) && (outN === reqN || (cpLen(reqN) >= 10 && outN.includes(reqN)))) {
    return no('request_echoed', 'the output repeats the request instead of rewriting the text');
  }

  const textLang = sentenceLanguage(text);
  const languageAsked = requestNamesLanguage(request);
  if (!languageAsked) {
    // Clause by clause, names / code / links / numbers are not evidence
    // (output-guard-request-lang.ts header: why the share of letters is wrong).
    const changed = changedLanguageClause(text, request, output);
    if (changed !== null) {
      return no('language_changed', `an output clause is in ${changed.lang}, a language the text does not use, and the request did not ask for another language: ${JSON.stringify(changed.clause.slice(0, 60))}`, { clause_chars: changed.clause.length });
    }
  }

  const given = `${text}\n${request}`;
  const numbers = inventedNumbers(given, blankInlineEnumeration(output), textLang ?? undefined);
  if (numbers.length > 0) {
    return no('invented_numerals', `numbers in neither the text nor the request: ${JSON.stringify(numbers)}`, { invented: numbers.length });
  }
  const links = inventedLinks(given, output);
  if (links.length > 0) return no('invented_links', `links in neither the text nor the request: ${JSON.stringify(links)}`, { invented: links.length });

  const letters = letterCount(text);
  if (!languageAsked && letters > 0 && countMatching(text, HAN_RE) / letters >= HAN_SOURCE_FRACTION) {
    const lowerGiven = given.toLowerCase();
    const novelLatin = [...new Set((output.match(LATIN_WORD_RE) ?? []).map((w) => w.toLowerCase()))].filter((w) => !lowerGiven.includes(w));
    if (novelLatin.length > 0) {
      return no('invented_latin_tokens', `latin tokens in neither the Han text nor the request: ${JSON.stringify(novelLatin)}`, { invented: novelLatin.length });
    }
  } else {
    const names = inventedNames(text, request, output, textLang);
    if (names.length > 0) return no('invented_names', `names in neither the text nor the request: ${JSON.stringify(names)}`, { invented: names.length });
  }

  const budget = requestVolumeBudget(text, request);
  const outLen = cpLen(output);
  if (outLen > budget) {
    return no('volume_runaway', `output ${outLen} chars against a ${cpLen(text)}-char text (budget ${budget}${requestAsksToExpand(request) ? ', the request asks to expand' : ''})`, { budget });
  }
  return { ok: true };
}
