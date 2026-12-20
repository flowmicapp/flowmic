// SPEC-REF:
//   docs/strategy/2026-07-23-relaunch-master-plan.md §4.1 (source ③: the dictionary
//     is upgraded to a "deterministic replacement + LLM reference" dual channel —
//     the deterministic-replacement leg of the dictionary channel; pipeline order
//     dictionary replacement → normalizer → scenario correction → fan-out)
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (final pipeline order:
//     dictionary → normalizer → scenario correction → fan-out)
//   @flowmic/protocol SttDictionaryEntry (term + optional aliases) / ScenarioCard.terms
//   CLAUDE.md red line: source_text is immutable — this operates on the
//     compose/correction INPUT only, never rewriting the persisted source_text row
//     (as spoken).
//
// The deterministic-replacement half of the "deterministic replacement + LLM
// reference" dual dictionary channel (§4.1 source ③). Given the user's
// preferred-terminology sources
// (scenario-card custom terms with their aliases + enabled dictionary packs), it
// maps every configured surface form (the canonical term itself AND each alias)
// back to the canonical spelling on a piece of text — BEFORE the LLM correction
// stage sees it, so the model is anchored on the exact preferred spellings.
//
// Matching rules (master-plan §4.1 + card WP-R4-4 ②):
//   • WORDED surfaces — every script that has word boundaries and case, which is
//     ASCII Latin, accented Latin, Cyrillic and Greek alike: CASE-INSENSITIVE,
//     word-boundary matched (so "api" fixes to "API" but "RAPID" is never
//     touched); the canonical is included as a surface so a case variant of the
//     term itself is normalised.
//   • BOUNDARYLESS surfaces — Han / kana / Hangul (homophone aliases like
//     飞麦克→FlowMic, i.e. a Chinese homophone spelling of "FlowMic"): the CJK
//     runs EXACT, any Latin part case-insensitive with optional spacing and a
//     Latin word boundary at a Latin end (card R2, 2026-12-16); a
//     canonical-identity surface is not a rule.
//
//   • No surface becomes a pattern: each is a path in a trie, and the only
//     regexes built from user text are one-character `iu` tests, escaped, so a
//     term can never inject regex metacharacters. Both kinds go through ONE longest-first pass
//     (card R2), which is SINGLE-scan (a replacement is never re-scanned → no
//     cascade), and nothing inside an already correctly written term is touched.
//
// 🔴 THE SPLIT USED TO BE `hasNonAscii`, AND THAT IS NOT THE SAME QUESTION.
// "Not ASCII" was read as "CJK", so accented Latin and Cyrillic were routed down
// the path built for scripts that have no spaces and no case. Measured
// (2026-08-28, dev-pc-a, against this very function):
//   · "das apiö" → "das APIö"   — the ASCII boundary class [A-Za-z0-9_] treats
//     every non-ASCII LETTER as a boundary, so the header's own promise ("api
//     fixes to API but RAPID is never touched") failed for de/fr/es/ru.
//   · dictionary "Größe" vs spoken "größe der datei" → NO match. German
//     capitalises every noun, so a German user's dictionary was case-SENSITIVE
//     while an English user's was not — the same feature, two products.
//   · dictionary "код" vs "кодировка UTF-8" → "КОДировка UTF-8". Russian is
//     inflected, so a short term bites inside longer words constantly.
// The rule is now the script's own property — does it have word boundaries and
// case — which is the question the two strategies were always answering.
// Full account: docs/archive/strategy/2026-08-28-multilingual-chain-audit.md §3 F2.
//
// Pure: no I/O, no clock. The settings-reading resolver is resolveReplacementRules
// (scenario-context.ts); the TWO live call sites are createComposeFactory
// (compose/index.ts — the LLM correction INPUT) and makeSttSessionFactory
// (engine/stt-factory.ts — the STT FINAL pipeline stage 1, 06 §5, feeding the
// stt:final fan-out that mobile/PC/history all read).

/** One preferred-terminology rule: the canonical spelling plus the surface forms
 *  (aliases / homophones) that should be rewritten to it. `canonical` is always
 *  itself a surface (Latin case-normalisation). */
export interface TermRule {
  canonical: string;
  aliases?: readonly string[];
  /** Authored biasing weight, CARRIED but NOT CONSUMED here.
   *
   *  `buildDictionaryReplacer` below reads `canonical` and `aliases` only —
   *  deterministic replacement is all-or-nothing, there is no "how strongly"
   *  knob for it — so this field is provably inert on this path.
   *
   *  It exists because `resolveReplacementRules` is now ALSO the source for the
   *  FunASR open-frame hotwords (`stt/engine-factory.ts loadHotwords`), and the
   *  curated packs carry hand-authored weights (`@flowmic/protocol`
   *  DICTIONARY_PACKS: API 25, GitHub 25, Kubernetes 20 …). Without a place to
   *  put them, every pack term would silently collapse to the default 20
   *  (`stt/hotwords.ts` HOTWORD_DEFAULT_WEIGHT) on the way to the engine — a
   *  loss no replacer test could ever see, because the replacer does not look
   *  at it. Consumers that DO care read it; this one ignores it. */
  weight?: number;
  /** Card R2 (2026-12-16): forms the speaker corrected once (`heard_as` on a
   *  scenario-card term, protocol scenario.ts). CARRIED but NOT CONSUMED here —
   *  they are hints, never a deterministic rewrite. Read by the polish
   *  prompt (compose/scenario.ts) and handed to the polish check as declared
   *  wrong forms (engine/stt-factory.ts → PolishDeps.declaredForms). */
  heardAs?: readonly string[];
}

/** A built, reusable replacer. `apply` is pure; `ruleCount` is the number of
 *  distinct surface forms wired (anti-façade / test visibility). */
export interface DictionaryReplacer {
  apply(text: string): string;
  readonly ruleCount: number;
  /** ML-2 review: the canonical spellings this replacer writes, so later
   *  grooming (final-text-en-fillers.ts) never removes a user's own term. */
  readonly canonicals?: readonly string[];
  /** Steps the last `apply` took (trie steps + end checks). For the scan-cost
   *  test only (dictionary-replace-scan.test.ts): it counts work without a
   *  clock. */
  readonly lastScanSteps?: number;
}

// Defensive ceiling on distinct surface forms. The dictionary is already capped
// at 300 entries upstream; with aliases this bounds the index even against a
// pathological config.
const MAX_SURFACES = 2000;
// Skip absurdly long surfaces (terms are ≤40 chars by schema; be generous).
const MAX_SURFACE_LEN = 128;

/** Escape every regex metacharacter so a term can never forge a pattern. */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The scripts written WITHOUT word boundaries and WITHOUT case. A surface
 *  carrying any of them can only be matched as an exact substring; everything
 *  else — ASCII Latin, accented Latin, Cyrillic, Greek — is a word and gets the
 *  word-boundary + case-insensitive treatment.
 *
 *  ⚠️ Han is listed once and covers zh AND the kanji half of ja; kana and Hangul
 *  are listed because a surface may be written entirely in either. A MIXED
 *  surface (飞麦克FlowMic) lands here too, which is right: the CJK half has no
 *  boundary to anchor to. */
const BOUNDARYLESS_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function isBoundaryless(s: string): boolean {
  return BOUNDARYLESS_SCRIPT_RE.test(s);
}

/** A word character of a script that HAS word boundaries (Latin, Cyrillic,
 *  Greek, digits, `_`) — i.e. `[\p{L}\p{N}_]` minus the boundaryless scripts.
 *  Used only at the Latin EDGE of a mixed surface: the CJK neighbour of
 *  "flowmic 烧录" is not a word boundary violation (there is no boundary in
 *  CJK text to violate), but a Latin letter glued onto the Latin edge is. */
const LATIN_WORD_CHAR =
  '(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])[\\p{L}\\p{N}_]';
/** A letter (or `_`) of a script that has word boundaries: LATIN_WORD_CHAR
 *  without the digits. Used only AFTER the Latin end of a mixed surface: main
 *  matched mixed surfaces as plain substrings, so "聊天GPT4o" became
 *  "ChatGPT4o", and a digit glued to a product name is how such names are
 *  written (GPT4o, iPhone16). A letter still blocks ("歪fifa"). Integration
 *  review finding 7. Pure Latin (worded) surfaces keep their full guard. */
const LATIN_LETTER_CHAR =
  '(?![\\p{N}\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}])[\\p{L}_]';
/** Whitespace that may or may not be there inside a mixed surface: `\s`
 *  without line breaks. Not a line break: a wrong form never spans two lines
 *  of what someone said. */
const FLEX_BLANK = '[^\\S\\r\\n]';

// ── What a surface matches (the rules above, as data) ────────────────────────
// A WORDED surface (no boundaryless script in it) matches its own characters
// in order, case-insensitively (the regex `iu` equivalence), spaces included
// as written, and is refused when a letter/digit of ANY script touches either
// end. Han counts as a letter here, as before, so "用flowmic说话" is not
// touched by a worded surface (pinned in the tests, not changed by this card).
//
// A BOUNDARYLESS surface (it carries Han / kana / Hangul) matches its
// non-blank characters in order, case-insensitively; blanks (FLEX_BLANK, any
// number) are allowed in a gap only where the surface has whitespace or where
// a CJK run meets a non-CJK run, and nowhere else. So "flowmic 烧录" matches
// "FlowMic烧录", "flowmic  烧录" and "FLOWMIC 烧录". A non-CJK run at either END
// keeps a word boundary against Latin-script letters (so "歪fi" no longer
// bites into "歪fifa"); at the right end a digit does not count (聊天GPT4o,
// LATIN_LETTER_CHAR); a CJK end has none.
//
// These are exactly the patterns card R2 compiled (`(?<![\p{L}\p{N}_])…` for
// a worded surface; escaped runs joined by `[^\S\r\n]*` with the two Latin
// edge guards for a boundaryless one). They are no longer compiled: see the
// scan below.

// ── The scan (integration review findings 1 and 1b, 2026-12-16) ──────────────
// Card R2 compiled every surface into ONE alternation; V8 tried all of them at
// every position, so 691 forms took 3.9 s on 5,000 characters. The first fix
// indexed only the literal START of each surface (up to its first optional
// space) and then ran each candidate's own regex; a list whose forms share a
// long start before a space (800 aliases "的"x34 + " " + suffix) still hung
// 800 regexes on one node: 1.6 s on 5,000 characters, 16 s on 50,000.
//
// Now nothing is a regex at scan time. Each WHOLE surface is a path in a trie
// (worded: every character; boundaryless: every non-blank character, with a
// bit per gap saying whether blanks may sit there). At each position the scan
// walks ONE path down the trie — the text decides every step, blanks in a gap
// are skipped in one step — and the ends it passes are the only candidates.
// It then takes the deepest end that passes its edge checks (deeper is always
// longer, and longer won in the old alternation), checking its gap bits
// against the gaps where the text had blanks. Work per position: one step per
// character of the longest form, plus one check per end passed; the size of
// the list does not enter, except for forms that are the same characters
// spaced differently (see `pruneDominated`).

/** `s` is one code point. */
function isOneCodePoint(s: string): boolean {
  return s.length === 1 || (s.length === 2 && s.codePointAt(0)! > 0xffff);
}

/** Pairs the case-insensitive Unicode regex (`iu`) treats as one character but
 *  `toUpperCase`/`toLowerCase` never connect (all three upper-case to several
 *  characters). Found by checking every cased code point against every other;
 *  the same check is a test (dictionary-replace-scan.test.ts), so a Node whose
 *  Unicode data differs turns it red instead of missing a match. */
const FOLD_EXTRA: ReadonlyMap<string, string> = new Map([['\u1fd3', '\u0390'], ['\u1fe3', '\u03b0'], ['\ufb05', '\ufb06']]);

/** One key per `iu` equivalence class: two characters the `iu` flag treats as
 *  equal always get the same key (K and the Kelvin sign, ſ and s, ς and σ).
 *  The reverse need not hold (ı and i share a key but do not match), so a key
 *  only narrows the search; `FoldClasses` decides with the regex itself. */
export function caseKey(ch: string): string {
  const c = FOLD_EXTRA.get(ch) ?? ch;
  const up = c.toUpperCase();
  const base = isOneCodePoint(up) ? up : c;
  const low = base.toLowerCase();
  return isOneCodePoint(low) ? low : base;
}

/** Characters that change under case mapping or case folding (Unicode
 *  properties CWCM / CWCF). */
const CASE_CHANGING_RE = /[\p{Changes_When_Casemapped}\p{Changes_When_Casefolded}]/u;

/** `ch` (one code point) is alone in its `iu` class: no case mapping and no
 *  case folding changes it. True for Han, kana, Hangul, digits, punctuation
 *  and every other caseless character, and checked against the regex class
 *  for ALL code points (dictionary-replace-scan.test.ts: no such character
 *  `iu`-matches another). Review of 0fba9e379: one RegExp per class cost
 *  140-230 ms and 17.5 MB for a list of 36,000 distinct ideographs (main 1-8 ms). */
export function isCaseless(ch: string): boolean {
  return !CASE_CHANGING_RE.test(ch);
}

/** The exact `iu` classes of the characters the surfaces use, numbered. Two
 *  characters get the same number iff a one-character `iu` regex of one
 *  matches the other — the test the old patterns applied character by
 *  character. A text character in no surface's class gets -1. A caseless
 *  character is its own class and needs no regex (by code point). */
class FoldClasses {
  private readonly byKey = new Map<string, Array<{ re: RegExp; id: number }>>();
  private readonly alone = new Map<number, number>();
  private count = 0;

  /** The class number of a surface character, registering it if new. */
  add(ch: string): number {
    if (isCaseless(ch)) {
      const cp = ch.codePointAt(0)!;
      let id = this.alone.get(cp);
      if (id === undefined) { id = this.count++; this.alone.set(cp, id); }
      return id;
    }
    const k = caseKey(ch);
    let list = this.byKey.get(k);
    if (list === undefined) { list = []; this.byKey.set(k, list); }
    for (const c of list) if (c.re.test(ch)) return c.id;
    const id = this.count++;
    list.push({ re: new RegExp(`^${escapeRegex(ch)}$`, 'iu'), id });
    return id;
  }

  /** The class number of a text character (-1: no surface uses its class).
   *  Callers cache it per code point (`charInfo` in `apply`). */
  find(ch: string): number {
    if (isCaseless(ch)) return this.alone.get(ch.codePointAt(0)!) ?? -1;
    const list = this.byKey.get(caseKey(ch));
    if (list !== undefined) for (const c of list) if (c.re.test(ch)) return c.id;
    return -1;
  }
}

/** Bound on the per-character caches (a text cannot grow them without end). */
const CHAR_CACHE_MAX = 65_536;
/** Room for one id in the packed per-character info. */
const ID_SPAN = 2 ** 19;

// Edge facts of one character, each read off the very class the old patterns
// used at that edge (so `iu` folding of e.g. U+0345 counts exactly as before).
const F_WORD = 1; //          [\p{L}\p{N}_] under `iu`: both edges of a worded surface
const F_LATIN_WORD = 2; //    LATIN_WORD_CHAR under `iu`: left edge of a mixed surface
const F_LATIN_LETTER = 4; //  LATIN_LETTER_CHAR under `iu`: right edge of a mixed surface
const F_LATIN_WORD_EXACT = 8; // LATIN_WORD_CHAR under `u`: both edges of a protected worded canonical
const F_BLANK = 16; //        FLEX_BLANK: may sit in an open gap of a mixed surface
const FACT_TESTS: ReadonlyArray<readonly [number, RegExp]> = [
  [F_WORD, new RegExp('^[\\p{L}\\p{N}_]$', 'iu')],
  [F_LATIN_WORD, new RegExp(`^${LATIN_WORD_CHAR}$`, 'iu')],
  [F_LATIN_LETTER, new RegExp(`^${LATIN_LETTER_CHAR}$`, 'iu')],
  [F_LATIN_WORD_EXACT, new RegExp(`^${LATIN_WORD_CHAR}$`, 'u')],
  [F_BLANK, new RegExp(`^${FLEX_BLANK}$`, 'u')],
];
const factCache = new Map<string, number>();
function factsOf(ch: string): number {
  let f = factCache.get(ch);
  if (f !== undefined) return f;
  f = 0;
  for (const [bit, re] of FACT_TESTS) if (re.test(ch)) f |= bit;
  if (factCache.size >= CHAR_CACHE_MAX) factCache.clear();
  factCache.set(ch, f);
  return f;
}

/** One surface form, ready to be chosen. */
interface Entry {
  canonical: string;
  /** Ordering: longer first (length without whitespace), then by spelling. */
  weight: number;
  key: string;
  /** Edge fact that must NOT hold on the character before / after (0: none). */
  left: number;
  right: number;
  /** Boundaryless only: bit g set ⇔ blanks may sit between non-blank
   *  characters g and g+1 (4 x 32 bits: a surface has ≤ 128 characters). */
  open: Uint32Array | null;
}

/** The old alternation's order: longer first, then by spelling. */
function before(a: Entry, b: Entry): boolean {
  return a.weight !== b.weight ? a.weight > b.weight : a.key < b.key;
}

/** A trie node. Its first child sits inline (`k` → `c`), a Map only from the
 *  second on: most nodes of a long form have one child, and a Map per node
 *  was most of the index's memory. When several boundaryless entries end at
 *  one node (the same characters spaced differently), `closed` answers "which
 *  of them refuse a blank in gap g" for every g at once: row g is a bit set
 *  over `ends`, `width` 32-bit words long. */
interface TrieNode {
  k: number;
  c: TrieNode | null;
  next: Map<number, TrieNode> | null;
  ends: Entry[] | null;
  closed: Uint32Array | null;
  width: number;
  /** Gaps where at least one entry refuses blanks (4 x 32 bits); a blank in
   *  any other gap refuses nobody and is not looked at. */
  anyClosed: Uint32Array | null;
}
const newNode = (): TrieNode => ({ k: -1, c: null, next: null, ends: null, closed: null, width: 0, anyClosed: null });

function childOf(node: TrieNode, t: number): TrieNode | undefined {
  if (node.k === t && node.c !== null) return node.c; // k is -1 until a first child, and -1 is also "no class" in a text
  return node.next === null ? undefined : node.next.get(t);
}

function insert(root: TrieNode, tokens: readonly number[], e: Entry): void {
  let node = root;
  for (const t of tokens) {
    let child = childOf(node, t);
    if (child === undefined) {
      child = newNode();
      if (node.c === null) { node.k = t; node.c = child; } else (node.next ??= new Map()).set(t, child);
    }
    node = child;
  }
  (node.ends ??= []).push(e);
}

/** `a` allows blanks in every gap `b` does. */
function covers(a: Uint32Array | null, b: Uint32Array | null): boolean {
  if (a === null || b === null) return a === b;
  for (let w = 0; w < 4; w += 1) if ((b[w]! & ~a[w]!) !== 0) return false;
  return true;
}

/** Sort every end list into the old order and drop each entry that an earlier
 *  one beats whenever it could match (same edges, at least the same open
 *  gaps). What remains at one node differs only in where blanks may sit — the
 *  same characters spaced differently. For those the node gets the `closed`
 *  bit sets, so choosing among them costs (gaps with blanks in the text) x
 *  (entries / 32) word operations instead of one check per entry. */
function pruneDominated(root: TrieNode): void {
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.c !== null) stack.push(node.c);
    if (node.next !== null) for (const c of node.next.values()) stack.push(c);
    if (node.ends === null) continue;
    node.ends.sort((a, b) => (before(a, b) ? -1 : before(b, a) ? 1 : 0));
    const kept: Entry[] = [];
    for (const e of node.ends) {
      if (!kept.some((k) => k.left === e.left && k.right === e.right && covers(k.open, e.open))) kept.push(e);
    }
    node.ends = kept;
    const first = kept[0]!;
    if (kept.length > 1 && first.open !== null && kept.every((e) => e.left === first.left && e.right === first.right)) {
      const width = (kept.length + 31) >> 5;
      const closed = new Uint32Array(GAP_BITS * width);
      const anyClosed = new Uint32Array(4);
      kept.forEach((e, idx) => {
        for (let g = 0; g < GAP_BITS; g += 1) {
          if ((e.open![g >> 5]! & (1 << (g & 31))) === 0) {
            closed[g * width + (idx >> 5)]! |= 1 << (idx & 31);
            anyClosed[g >> 5]! |= 1 << (g & 31);
          }
        }
      });
      node.closed = closed;
      node.width = width;
      node.anyClosed = anyClosed;
    }
  }
}

/** Gap bits per entry: a surface has at most MAX_SURFACE_LEN characters. */
const GAP_BITS = 128;

const RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|\s+|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/** A boundaryless surface as data: its non-blank characters, the gaps where
 *  blanks may sit (where the surface has whitespace, and where a CJK run meets
 *  a non-CJK run), and its two edge guards. */
function boundarylessShape(surface: string): { chars: string[]; open: Uint32Array; left: number; right: number } {
  const runs = surface.match(RUN_RE) ?? [];
  const chars: string[] = [];
  const open = new Uint32Array(4);
  const openGap = (): void => { if (chars.length > 0) { const g = chars.length - 1; open[g >> 5]! |= 1 << (g & 31); } };
  let prevKind: 'cjk' | 'space' | 'other' | null = null;
  for (const run of runs) {
    const kind: 'cjk' | 'space' | 'other' = /^\s/u.test(run) ? 'space' : isBoundaryless(run) ? 'cjk' : 'other';
    if (kind === 'space') openGap();
    else {
      if (prevKind !== null && prevKind !== 'space' && prevKind !== kind) openGap();
      for (const ch of run) chars.push(ch);
    }
    prevKind = kind;
  }
  const firstOther = runs.length > 0 && !isBoundaryless(runs[0]!);
  const lastRun = runs[runs.length - 1];
  const lastOther = lastRun !== undefined && !isBoundaryless(lastRun);
  return { chars, open, left: firstOther ? F_LATIN_WORD : 0, right: lastOther ? F_LATIN_LETTER : 0 };
}

/** Build a deterministic replacer from preferred-terminology rules. Ordering is
 *  first-write-wins on a surface collision (deterministic). An empty rule set
 *  yields an identity replacer (apply returns its input unchanged).
 *
 *  Card R2 (2026-12-16, FlowMic Solo round): ONE longest-first pass over both
 *  kinds of surface. It used to be two passes in a row (worded, then
 *  boundaryless), and that order defeated a mixed wrong form whenever its Latin
 *  half was also a term: with `FlowMic` and `FlowMic Solo = flowmic 烧录`, the
 *  first pass rewrote "flowmic" to "FlowMic" and the second pass — exact and
 *  case-sensitive — no longer saw "flowmic 烧录" (R5 research §0-3, measured).
 *
 *  And nothing inside an already correct term is touched: every canonical
 *  spelling, found as written (case-sensitively, with the same edge guards),
 *  is a protected span, and a match that cuts into a protected span or sits
 *  inside one is skipped (a match that covers one whole is allowed). */
export function buildDictionaryReplacer(rules: readonly TermRule[]): DictionaryReplacer {
  // surface(lowercased) → canonical, for worded surfaces (case-insensitive).
  const worded = new Map<string, string>();
  // surface(exact) → canonical, for boundaryless surfaces.
  const boundaryless = new Map<string, string>();
  // Boundaryless canonicals: not a rule (an identity rewrite does nothing), but
  // still a protected span, so another term's CJK alias cannot bite inside one.
  const protectedOnly = new Set<string>();
  let surfaces = 0;

  const addSurface = (raw: string, canonical: string): void => {
    if (surfaces >= MAX_SURFACES) return;
    const surface = raw.trim();
    if (surface.length === 0 || surface.length > MAX_SURFACE_LEN) return;
    if (isBoundaryless(surface)) {
      if (surface === canonical) { protectedOnly.add(surface); return; } // identity → not a rule
      if (!boundaryless.has(surface)) { boundaryless.set(surface, canonical); surfaces += 1; }
    } else {
      // 🔴 `toLowerCase`, NOT `toLocaleLowerCase`: the key written here and the
      // key read back in `apply` must agree, and a locale-sensitive fold makes
      // that agreement depend on the server process's locale (Turkish dotted-I
      // is the classic divergence). Consistency beats linguistic accuracy here
      // because a disagreement is a SILENT miss.
      // ⚠️ Known limit, pinned by a test rather than left to be discovered:
      // German ß does not fold to SS in either JS regex or `toLowerCase`, so a
      // dictionary "Größe" does not match a shouted "GRÖSSE". That is a miss (no
      // replacement), never a corruption.
      const key = surface.toLowerCase();
      if (!worded.has(key)) { worded.set(key, canonical); surfaces += 1; }
    }
  };

  for (const rule of rules) {
    const canonical = rule.canonical.trim();
    if (canonical.length === 0) continue;
    addSurface(canonical, canonical); // the canonical is itself a surface (casing)
    if (rule.aliases) for (const a of rule.aliases) addSurface(a, canonical);
    // `rule.heardAs` is deliberately NOT read: those are hints for the polish
    // model and the check, never a deterministic rewrite (card R2).
  }

  const weightOf = (s: string): number => s.replace(/\s+/gu, '').length;
  const fold = new FoldClasses();
  const wordedRoot = newNode();
  const mixedRoot = newNode();
  for (const [surface, canonical] of worded) {
    const tokens = [...surface].map((ch) => fold.add(ch));
    insert(wordedRoot, tokens, { canonical, weight: weightOf(surface), key: surface, left: F_WORD, right: F_WORD, open: null });
  }
  for (const [surface, canonical] of boundaryless) {
    const shape = boundarylessShape(surface);
    insert(mixedRoot, shape.chars.map((ch) => fold.add(ch)), { canonical, weight: weightOf(surface), key: surface, left: shape.left, right: shape.right, open: shape.open });
  }
  pruneDominated(wordedRoot);
  pruneDominated(mixedRoot);

  // Protected spans: every canonical as written — CASE-SENSITIVE, exact
  // spacing ("already correct" means spelled exactly so). The edge guard is the
  // LATIN one, not the worded one: "FlowMic Solo写" is a correctly written term
  // even though a worded REWRITE would not fire there (Han counts as a letter
  // for the worded guard, unchanged by this card).
  const canonicalSet = new Set<string>(protectedOnly);
  for (const rule of rules) { const c = rule.canonical.trim(); if (c.length > 0 && c.length <= MAX_SURFACE_LEN) canonicalSet.add(c); }
  const exactIds = new Map<number, number>();
  const exactId = (ch: string): number => { const cp = ch.codePointAt(0)!; let id = exactIds.get(cp); if (id === undefined) { id = exactIds.size; exactIds.set(cp, id); } return id; };
  const protectRoot = newNode();
  for (const c of canonicalSet) {
    const guard = isBoundaryless(c) ? 0 : F_LATIN_WORD_EXACT;
    insert(protectRoot, [...c].map(exactId), { canonical: c, weight: weightOf(c), key: c, left: guard, right: guard, open: null });
  }
  pruneDominated(protectRoot);

  const ruleCount = surfaces;
  let lastScanSteps = 0;
  // Per code point: `iu` class, exact id and edge facts, packed in one number
  // (each id < ID_SPAN: at most MAX_SURFACES x MAX_SURFACE_LEN characters).
  const charInfo = new Map<number, number>();

  return {
    ruleCount,
    canonicals: rules.map((r) => r.canonical).filter((c) => c.trim().length > 0),
    get lastScanSteps() { return lastScanSteps; },
    apply(text: string): string {
      if (ruleCount === 0 || text.length === 0) return text;
      let steps = 0;

      // The text, one slot per code point: where it starts, its `iu` class,
      // its exact id, its edge facts, and the next slot that is not a blank.
      const cap = text.length;
      const offs = new Int32Array(cap + 1);
      const foldIds = new Int32Array(cap);
      const exact = new Int32Array(cap);
      const facts = new Uint8Array(cap + 1); // facts[n] = 0: the end of the text guards nothing
      let n = 0;
      for (let i = 0; i < text.length; n += 1) {
        const cp = text.codePointAt(i)!;
        let info = charInfo.get(cp);
        if (info === undefined) {
          const ch = String.fromCodePoint(cp);
          info = ((fold.find(ch) + 1) * ID_SPAN + ((exactIds.get(cp) ?? -1) + 1)) * 32 + factsOf(ch);
          if (charInfo.size >= CHAR_CACHE_MAX) charInfo.clear();
          charInfo.set(cp, info);
        }
        offs[n] = i;
        facts[n] = info % 32;
        const ids = Math.floor(info / 32);
        exact[n] = (ids % ID_SPAN) - 1;
        foldIds[n] = Math.floor(ids / ID_SPAN) - 1;
        i += cp > 0xffff ? 2 : 1;
      }
      offs[n] = text.length;
      const nonBlank = new Int32Array(n + 1);
      nonBlank[n] = n;
      for (let j = n - 1; j >= 0; j -= 1) nonBlank[j] = (facts[j]! & F_BLANK) !== 0 ? nonBlank[j + 1]! : j;

      const edgesOk = (e: Entry, p: number, end: number): boolean =>
        (e.left === 0 || p === 0 || (facts[p - 1]! & e.left) === 0) && (e.right === 0 || (facts[end]! & e.right) === 0);

      // Ends passed by the current walk (deepest last), reused across positions.
      const endNodes: TrieNode[] = [];
      const endAt: number[] = [];
      const gaps = new Uint32Array(4 * (MAX_SURFACE_LEN + 1));
      const textGaps = new Int32Array(GAP_BITS);

      /** Walk a trie whose every character is a token (worded, protected). */
      const walkPlain = (root: TrieNode, ids: Int32Array, p: number): [Entry, number] | null => {
        endNodes.length = 0; endAt.length = 0;
        let node = root;
        for (let j = p; j < n; j += 1) {
          steps += 1;
          const child = childOf(node, ids[j]!);
          if (child === undefined) break;
          node = child;
          if (node.ends !== null) { endNodes.push(node); endAt.push(j + 1); }
        }
        for (let k = endNodes.length - 1; k >= 0; k -= 1) {
          for (const e of endNodes[k]!.ends!) { steps += 1; if (edgesOk(e, p, endAt[k]!)) return [e, endAt[k]!]; }
        }
        return null;
      };

      /** Walk the boundaryless trie: blanks in a gap are skipped in one step
       *  and remembered as one bit, checked against each end's open gaps. */
      const walkMixed = (p: number): [Entry, number] | null => {
        endNodes.length = 0; endAt.length = 0;
        let node = mixedRoot;
        let g0 = 0; let g1 = 0; let g2 = 0; let g3 = 0;
        let depth = 0;
        for (let j = p; j < n;) {
          steps += 1;
          const child = childOf(node, foldIds[j]!);
          if (child === undefined) break;
          node = child;
          depth += 1;
          j += 1;
          if (node.ends !== null) {
            const at = endNodes.length * 4;
            gaps[at] = g0; gaps[at + 1] = g1; gaps[at + 2] = g2; gaps[at + 3] = g3;
            endNodes.push(node); endAt.push(j);
          }
          const k = nonBlank[j]!;
          if (k > j) {
            const g = depth - 1;
            const bit = 1 << (g & 31);
            if (g < 32) g0 |= bit; else if (g < 64) g1 |= bit; else if (g < 96) g2 |= bit; else g3 |= bit;
            j = k;
          }
        }
        for (let k = endNodes.length - 1; k >= 0; k -= 1) {
          const at = k * 4;
          const node = endNodes[k]!;
          if (node.closed !== null) {
            // Same edges for every entry here: check them once, then find the
            // first entry open in every gap where the text had blanks.
            steps += 1;
            if (!edgesOk(node.ends![0]!, p, endAt[k]!)) continue;
            let blanksAt = 0;
            for (let w = 0; w < 4; w += 1) {
              let x = gaps[at + w]! & node.anyClosed![w]!;
              while (x !== 0) { const low = x & -x; textGaps[blanksAt++] = w * 32 + 31 - Math.clz32(low); x ^= low; }
            }
            const ends = node.ends!;
            for (let w = 0; w < node.width; w += 1) {
              const live = w === node.width - 1 && (ends.length & 31) !== 0 ? (1 << (ends.length & 31)) - 1 : -1;
              let refused = 0;
              steps += 1;
              // Stop as soon as every entry in this word is refused.
              for (let q = 0; q < blanksAt && (refused & live) !== live; q += 1) {
                refused |= node.closed[textGaps[q]! * node.width + w]!;
                steps += 1;
              }
              const free = ~refused & live;
              if (free !== 0) return [ends[w * 32 + 31 - Math.clz32(free & -free)]!, endAt[k]!];
            }
            continue;
          }
          for (const e of node.ends!) {
            steps += 1;
            const o = e.open!;
            if ((gaps[at]! & ~o[0]!) !== 0 || (gaps[at + 1]! & ~o[1]!) !== 0
              || (gaps[at + 2]! & ~o[2]!) !== 0 || (gaps[at + 3]! & ~o[3]!) !== 0) continue;
            if (edgesOk(e, p, endAt[k]!)) return [e, endAt[k]!];
          }
        }
        return null;
      };

      // Protected spans, leftmost then non-overlapping, in slots.
      const spans: Array<[number, number]> = [];
      if (protectRoot.c !== null) {
        for (let i = 0; i < n;) {
          const hit = walkPlain(protectRoot, exact, i);
          if (hit !== null) { spans.push([i, hit[1]]); i = hit[1]; } else i += 1;
        }
      }
      // A match may cover a correct term whole ("FlowMic烧录" → "FlowMic Solo"
      // covers "FlowMic"); it may not cut into one or sit inside one.
      const cutsProtected = (s: number, e: number): boolean => {
        let lo = 0;
        let hi = spans.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (spans[mid]![1] <= s) lo = mid + 1; else hi = mid; }
        for (let k = lo; k < spans.length && spans[k]![0] < e; k += 1) {
          const [ps, pe] = spans[k]!;
          if (!(s <= ps && e >= pe)) return true;
        }
        return false;
      };

      let out = '';
      let pos = 0;
      // Single scan: a replacement is never re-scanned → no cascade. A match
      // that cuts a protected span is skipped and the scan moves one position
      // on, as the old alternation did.
      for (let i = 0; i < n;) {
        // Every worded surface refuses a word character before it, so after
        // one no worded walk is needed (inside "aaaa…" only the first position).
        const a = i > 0 && (facts[i - 1]! & F_WORD) !== 0 ? null : walkPlain(wordedRoot, foldIds, i);
        const b = walkMixed(i);
        const hit = a === null ? b : b === null ? a : before(b[0], a[0]) ? b : a;
        if (hit === null || cutsProtected(i, hit[1])) { i += 1; continue; }
        out += text.slice(pos, offs[i]) + hit[0].canonical;
        pos = offs[hit[1]]!;
        i = hit[1];
      }
      lastScanSteps = steps;
      return out + text.slice(pos);
    },
  };
}
