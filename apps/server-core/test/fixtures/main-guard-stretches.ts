// The stretches of main 547fb222c's polish check whose cost grew with the square of
// the text, byte for byte. `src/stt/main-guard/` has each replaced between a pair of
// "// CHEAP" lines (stt-char-diff.ts, stt-guard-look-back.ts);
// stt-polish-guard-main-frozen.test.ts puts them back, in this order, before it
// compares the files with main.

export const MAIN_STRETCHES: Record<string, readonly string[]> = {
  'stt-polish-guard': [
    String.raw`  const n = A.length;
  const m = B.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i]![0] = i;
  for (let j = 0; j <= m; j++) dp[0]![j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (A[i - 1] === B[j - 1]) dp[i]![j] = dp[i - 1]![j - 1]!;
      else dp[i]![j] = 1 + Math.min(dp[i - 1]![j - 1]!, dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }

  type Op = { op: 'eq' | 'sub' | 'del' | 'ins'; a?: string; b?: string };
  const ops: Op[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && A[i - 1] === B[j - 1] && dp[i]![j] === dp[i - 1]![j - 1]) {
      ops.push({ op: 'eq', a: A[i - 1], b: B[j - 1] }); i -= 1; j -= 1;
    } else if (i > 0 && j > 0 && dp[i]![j] === dp[i - 1]![j - 1]! + 1) {
      ops.push({ op: 'sub', a: A[i - 1], b: B[j - 1] }); i -= 1; j -= 1;
    } else if (i > 0 && dp[i]![j] === dp[i - 1]![j]! + 1) {
      ops.push({ op: 'del', a: A[i - 1] }); i -= 1;
    } else {
      ops.push({ op: 'ins', b: B[j - 1] }); j -= 1;
    }
  }
  ops.reverse();
`,
    String.raw`  return { distance: dp[n]![m]!, hunks };
`,
    String.raw`  const termsUsed = new Set<number>();
`,
    String.raw`    const span = spans.findIndex(([s, e]) => start >= s && start + h.polText.length <= e);
`,
    String.raw`    openClassDelta += openClassTokenDelta(
      stripClosedClassAndPunct(h.rawText),
      stripClosedClassAndPunct(h.polText),
    );
`,
  ],
  'stt-polish-guard-cjk': [
    String.raw`  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[pre + i] === b[pre + j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const out: Hunk[] = [];
  let cur: Hunk | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[pre + i] === b[pre + j]) {
      if (cur) { out.push(cur); cur = null; }
      i += 1; j += 1;
    } else {
      cur ??= { rs: pre + i, re: pre + i, ps: pre + j, pe: pre + j };
      if (j < m && (i >= n || dp[i * w + j + 1]! >= dp[(i + 1) * w + j]!)) { j += 1; cur.pe = pre + j; }
      else { i += 1; cur.re = pre + i; }
    }
  }
`,
    String.raw`  const out: Occ[] = [];
`,
    String.raw`    const prev = [...out].reverse().find((o) => o.surface === surface);
    if (!(prev && stutter(chars, prev, start))) out.push({ cls: hit.cls, start, end, surface });
`,
    String.raw`  let joined: Map<TermClass, number> | null = null;
`,
    String.raw`    const respelled = po.filter((o) => o.cls === cls
      && hunks.some((h) => h.re > h.rs && h.ps < o.end && o.start < h.pe)).length;
`,
    String.raw`function editDistance<T>(a: readonly T[], b: readonly T[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}
`,
    String.raw`  let out = s;
  for (const [at, end] of spans) out = out.slice(0, at) + ' '.repeat(Math.max(0, end - at)) + out.slice(end);
  return out;
`,
    String.raw`  let out = s;
  for (const w of wordNumbers(s, lang)) out = out.slice(0, w.at) + ' '.repeat(w.end - w.at) + out.slice(w.end);
  return out;
`,
    String.raw`  const missing = rawStems.filter((st) => !polFlat.includes(st));
`,
    String.raw`  const unexcused = missing.filter((st) => !fresh.some((u) => {
    const x = jamo(st);
    const y = jamo(u);
    return editDistance(x, y) <= Math.ceil(0.4 * Math.max(x.length, y.length));
  }));
  return unexcused.length > newLatinWords(raw, polished);
`,
    String.raw`  const unexcused = missing.filter((st) => !joinedPol.includes(st) || occurrencesOf(joinedPol, st) < occurrencesOf(a.join(''), st))
    .filter((st) => !fresh.some((u) => {
      const longest = Math.max(st.length, u.length);
      return u[0] === st[0] && editDistance([...st], [...u]) <= Math.max(1, Math.floor(longest / 3));
    }));
  return unexcused.length > newLatinWords(raw, polished) ? 'cyrillic-content' : null;
`,
  ],
  'stt-polish-guard-content': [
    String.raw`    const sentenceStart = /(?:^|[.!?:;。！？\n«»“"])[\s\p{Pi}\p{Ps}]*$/u.test(blanked.slice(0, m.index));
`,
    String.raw`  let prev = Array.from({ length: B.length + 1 }, (_, j) => j);
`,
    String.raw`function sameWordFamily(a: string, b: string): boolean {
  const longest = Math.max([...a].length, [...b].length);
  if (editDistance(a, b) <= Math.max(1, Math.floor(longest / 3))) return true;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  return p >= 4 && p >= 0.6 * Math.min(a.length, b.length);
}

`,
    String.raw`  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i]!.text === b[j]!.text ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: Hunk[] = [];
  const rawHunk = new Map<number, Hunk>();
  let cur: Hunk | null = null;
  let i = 0;
  let j = 0;
  const open = (): Hunk => { cur ??= { raw: [], pol: [] }; return cur; };
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.text === b[j]!.text) {
      if (cur) { out.push(cur); cur = null; }
      i += 1; j += 1;
    } else if (j < m && (i >= n || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      open().pol.push(j); j += 1;
    } else {
      const h = open(); h.raw.push(i); rawHunk.set(i, h); i += 1;
    }
  }
`,
    String.raw``,
    String.raw``,
    String.raw`    for (const [other, k] of rb) {
      if (other === form || stem(other) !== stem(form) || (ra.get(other) ?? 0) >= k) continue;
      // The new form agrees with the determiner just before it: a grammar fix.
      const at = b.findIndex((t) => t.text === other);
`,
    String.raw`  let raw = rawIn;
  for (const [at, end] of excused) raw = raw.slice(0, at) + ' '.repeat(end - at) + raw.slice(end);
`,
    String.raw`  const numberWord = (w: string): boolean => lang !== undefined && NUMBER_WORD_LANGS.has(lang)
    && (isLatinNumberWord(w) || (lang === 'de' && w === 'halb') || isLemmaWord(w, lang));
`,
    String.raw`  for (const [i, h] of rawHunk) {
    const w = a[i]!.text;
    if (!a[i]!.latin || !isContent(w) || !deficit.has(stem(w)) || numberWord(w)) continue;
    const polWords = h.pol.map((j) => b[j]!.text);
    const rawWords = h.raw.map((k) => a[k]!.text);
    const at = h.raw.indexOf(i);
    // R1: a near spelling that flips polarity is not a correction (import ->
    // export, include -> exclude, hire -> fire, legal -> illegal).
    const corrected = polWords.some((u) => /^\p{Script=Latin}/u.test(u) && sameWordFamily(stem(w), stem(u))
      && !polarPair(w, u));
    const joined = (at + 1 < rawWords.length && polWords.includes(w + rawWords[at + 1]))
      || (at > 0 && polWords.includes(rawWords[at - 1] + w))
      || polWords.some((u, k) => k + 1 < polWords.length && u + polWords[k + 1] === w);
    const polText = polWords.join(' ');
    const rawLetters = rawWords.join('').length;
    // The term must look like what it replaced (cube control -> kubectl,
    // lock store -> Rockstore): a coding term is not a licence to swap
    // "billing" for "Docker". 0.4, not 0.6 (review round): at 0.6, 34 of 35
    // real words passed for a term (cloud -> Claude, angle -> Angular).
    const rawSpelling = rawWords.filter((x) => /^\p{Script=Latin}/u.test(x)).join('');
    const byTerm = introduced.some((t) => {
      const spelling = t.replace(/[^\p{L}\p{N}]/gu, '');
      return (polText.includes(t) || polWords.join('').includes(spelling))
        && rawLetters <= 3 * t.length + 3
        && editDistance(rawSpelling, spelling) <= Math.ceil(0.4 * Math.max(rawSpelling.length, spelling.length));
    });
    // A misheard Han word transcribed as one Latin word (Jung -> 用): the
    // output replaced it with a few Han characters in the same place.
    const polHan = h.pol.filter((j) => /^\p{Script=Han}$/u.test(b[j]!.text)).length;
    const rawContent = h.raw.filter((k) => a[k]!.latin && isContent(a[k]!.text)).length;
    const crossScript = rawContent === 1 && polHan > 0 && polHan <= 3;
    const symbol = writtenAsSymbol(w, raw, polished);
    // R1: a misheard word replaced in place by one that sounds the same in the
    // session language (pool -> pull, Looks -> Logs, Dupin -> du pain). Only
    // when it is the stretch's one content word; the guards that keep
    // antonyms, names, numbers and negations out are in the module.
    const soundAlike = rawContent === 1 && contentSoundAlike(
      a[i]!,
      h.pol.filter((j) => b[j]!.latin).map((j) => b[j]!),
      lang,
      stem,
      (x) => isContent(x) && !numberWord(x) && !isLatinNumberWord(x),
    );
`,
  ],
  'stt-polish-guard-dictation': [
    String.raw`const wordSeq = (s: string): string => (s.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');
`,
    String.raw`  for (const [i, o] of list.entries()) {
    if (roles.get(o.h) !== 'open') continue;
    const closeKind: SymClass = o.h.kind === 'quote' ? 'quote' : 'paren_close';
    const c = list.slice(i + 1).find((x) => roles.get(x.h) === 'close' && x.h.kind === closeKind);
    if (!c || (o.h.added !== true && c.h.added !== true)) continue;
    const openRe = OPEN_SYMBOL[o.h.kind]!;
    const closeRe = CLOSE_SYMBOL[closeKind]!;
    let oi = -1;
    for (let k = o.spanAt; k < o.spanEnd; k += 1) if (openRe.test(polished[k]!)) { oi = k; break; }
    let ci = -1;
    for (let k = c.spanEnd - 1; k >= c.spanAt; k -= 1) if (closeRe.test(polished[k]!)) { ci = k; break; }
    if (oi < 0 || ci <= oi) continue;
    // The words between the commands, with any other converted command inside
    // cut out, are the words between the symbols.
    let inner = raw.slice(o.h.end, c.h.at);
    for (const x of list) {
      if (x.h.at >= o.h.end && x.h.end <= c.h.at) inner = inner.slice(0, x.h.at - o.h.end) + ' '.repeat(x.h.end - x.h.at) + inner.slice(x.h.end - o.h.end);
    }
    if (wordSeq(inner) !== wordSeq(polished.slice(oi + 1, ci))) continue;
    out.add(o.h);
    out.add(c.h);
  }
`,
    String.raw`/** A quotation is open, and not yet closed, before here (NR-262 R6): opening
 *  marks and opening quote commands, less closing ones; a straight " toggles. */
function quoteOpened(before: string, earlier: readonly Hit[]): boolean {
  let open = (before.match(/[“„«「『]/gu)?.length ?? 0) - (before.match(/[”»」』]/gu)?.length ?? 0);
  if ((before.match(/"/gu)?.length ?? 0) % 2 === 1) open += 1;
  for (const h of earlier) {
    if (h.kind !== 'quote' || h.use !== 'command') continue;
    if (OPENING_QUOTE.has(h.surface)) open += 1;
    else if (CLOSING_QUOTE.has(h.surface)) open -= 1;
  }
  return open > 0;
}
`,
    String.raw`  const numsByLang = new Map<string, ReturnType<typeof wordNumbers>>();
`,
    String.raw`    if (nums === undefined) { nums = wordNumbers(text, lang); numsByLang.set(lang, nums); }
    const side = dir < 0 ? text.slice(0, i).trimEnd() : text.slice(i).trimStart();
    if (dir < 0 ? /\d$/u.test(side) : /^\d/u.test(side)) return true;
`,
    String.raw`    return nums.some((n) => (dir < 0 ? n.end === pos : n.at === pos));
`,
    String.raw`  for (const x of text.matchAll(m.bare)) {
`,
    String.raw`    const before = text.slice(0, at);
    const nounMarked = CONTENT_BEFORE[lang]?.test(before) === true;
`,
    String.raw`    else if (lang === 'en' && kind === 'quote' && CLOSING_QUOTE.has(surface) && !quoteOpened(before, out)) { use = 'content'; demoted = true; }
`,
    String.raw`  return out.map((h, i) => {
    if (h.numeric !== true || h.use !== 'command') return h;
    const lead = text.slice(0, h.at).trimEnd();
    const clauseStart = lead.length === 0 || /[.!?;:\n]$/u.test(lead);
    const stop = text.slice(h.end).search(/[.!?\n]/u);
    const sentenceEnd = stop < 0 ? text.length : h.end + stop;
    const listFollows = out.slice(i + 1).some((o) => o.use === 'command' && o.numeric !== true && o.at < sentenceEnd);
    return clauseStart || listFollows ? h : { ...h, use: 'content' as const };
  });
`,
    String.raw`  let shift = 0;
  for (const h of hunks) {
    if (h.rawStart > r) break;
`,
    String.raw`  const excused: [number, number][] = [];
`,
    String.raw`    const where = polished.slice(from, to);
    const marked = count(SYM[h.kind], where) > 0
`,
    String.raw`      || (h.lang === language && COMMA_DECIMAL.has(language) && count(SYM.comma, where) + count(SYM.period, where) > 0)
      || ph.some((p) => p.use === 'number' && p.at >= from && p.end <= to);
`,
    String.raw`    const span = polished.slice(spanAt, spanEnd);
    const kept = hits(span, language);
`,
    String.raw`    const halo = raw.slice(g.at, g.end);
    for (const k of POSITION_CLASSES) if (count(SYM[k], withoutWords(halo, g)) > 0) allowed.add(k);
`,
    String.raw`    if (kept.some((h) => h.use !== 'number' && !said.has(h.surface))) return refuse('dictation');
`,
    String.raw`      const converted = cmds.length - Math.min(cmds.length, kept.filter((h) => h.surface === surface).length);
`,
    String.raw`    for (const [kind, converted] of convertedByKind) if (count(SYM[kind], span) < converted) return refuse('dictation');
`,
    String.raw`      const final = [...span.matchAll(SYM.period)].every((x) => /^[\s\p{P}]*$/u.test(polished.slice(spanAt + x.index + x[0].length)));
      if (final) allowed.add('period');
    }
    for (const k of POSITION_CLASSES) if (!allowed.has(k) && count(SYM[k], span) > 0) return refuse('dictation');
`,
    String.raw`    const span = polished.slice(spanAt, toPol(end, hunks, true));
    if (!hits(span, language).some((k) => k.surface === h.surface)) continue; // its loss is the content check's
`,
    String.raw`    if ([...span.matchAll(SYM.period)].every((x) => /^[\s\p{P}]*$/u.test(polished.slice(spanAt + x.index + x[0].length)))) allowed.add('period');
    for (const k of POSITION_CLASSES) if (!allowed.has(k) && count(SYM[k], span) > 0) return refuse('dictation');
`,
    String.raw`  let out = halo;
  for (const h of [...g.cmds].reverse()) out = out.slice(0, h.at - g.at) + ' '.repeat(h.end - h.at) + out.slice(h.end - g.at);
  return out;
`,
    String.raw`  let out = text;
  for (const h of hits(text, language)) {
    if (h.use === 'command' && (english || h.lang !== 'en')) out = out.slice(0, h.at) + ' '.repeat(h.end - h.at) + out.slice(h.end);
  }
  return out;
`,
  ],
  'stt-polish-guard-names': [
    String.raw`const SENTENCE_START = /(?:^|[.!?:;。！？\n«»“"])[\s\p{Pi}\p{Ps}]*$/u;
`,
    String.raw`    const text = m[0].replace(/[-'’]+$/u, '');
`,
    String.raw`    const counted = /\d\s*$/u.test(s.slice(0, m.index)) || NUMBER_WORDS.has(prev) || isLatinNumberWord(prev);
`,
    String.raw`      mid: !SENTENCE_START.test(s.slice(0, m.index)),
`,
    String.raw`  const a = words(raw).filter((w) => !excused.some(([at, end]) => w.at < end && at < w.end));
`,
  ],
  'stt-polish-guard-numbers': [
    String.raw`    const before = s.slice(0, at);
`,
    String.raw`    const before = whole.slice(0, offset);
`,
    String.raw`    let v = 0n;
    for (const d of ds) { if (d === undefined) return null; v = v * 10n + d; }
    return v;
`,
    String.raw`    else if ([...right].length === 1 && HAN_DIGIT[right] !== undefined && HAN_DIGIT[right] !== 0n) rv = HAN_DIGIT[right]! * (value / 10n); // 三万二
`,
    String.raw`  for (const w of wordNumbers(s, lang)) {
    const mark = numberMark(surface, w.at, w.end);
    w.values.forEach((v, k) => add(w.at + k / 100, w.end, v.toString(), false, k === 0 ? mark : ''));
    s = s.slice(0, w.at) + ' '.repeat(w.end - w.at) + s.slice(w.end);
  }
`,
  ],
  'stt-polish-guard-numctx': [
    String.raw`  const head = surface.slice(0, at).replace(/\s+$/u, '');
  const latin = /\p{Script=Latin}+$/u.exec(head);
  if (latin) return latin[0].toLowerCase();
`,
    String.raw`  for (const c of [...head].reverse()) {
`,
    String.raw`  for (let i = 0; i < a.length; i++) {
    for (let j = i + 1; j < a.length; j++) {
      if (values[i] === values[j] || !a[i] || !a[j] || a[i] === a[j]) continue;
      if (a[i] === b[j] && a[j] === b[i]) return true;
    }
  }
  return false;
`,
  ],
  'stt-polish-guard-structure': [
    String.raw`  const parts = foldYo(text).split(/[,;:.!?…、，。；：！？\n]+/u);
`,
    String.raw`    if (before) out.push(...p.split(new RegExp(` + '`' + String.raw`(?<![\\p{L}])(?=(?:` + '${' + String.raw`before})(?![\\p{L}])` + '${' + String.raw`elided})` + '`' + String.raw`, 'iu')));
`,
    String.raw`  return clauses(text, lang).map((c) => ({ neg: negations(c, lang), words: content(c, lang) }));
`,
    String.raw`function negationLeft(from: readonly Clause[], to: readonly Clause[]): boolean {
  for (const c of from) {
    if (c.neg === 0 || c.words.size === 0) continue;
    let best = 0;
    let bestNeg = -1;
    for (const d of to) {
      let shared = 0;
      for (const w of c.words) if (d.words.has(w)) shared += 1;
      if (shared > best || (shared === best && shared > 0 && d.neg > bestNeg)) { best = shared; bestNeg = d.neg; }
    }
    if (best > 0 && bestNeg < c.neg) return true;
  }
  return false;
}

`,
    String.raw`  ru: [/(?<![\p{L}])(?:ты|тебя|тебе|тобой|тобою|тво[йяеи]\p{L}*)(?![\p{L}])|\p{L}{2,}(?:ешь|ишь)(?![\p{L}])/giu,
    /(?<![\p{L}])(?:вы|вас|вам|вами|ваш\p{L}*|можете|хотите|сможете|будете|знаете|скажите|подскажите|посмотрите|пришлите|напишите|перезвоните|дайте)(?![\p{L}])|\p{L}{2,}(?:ьте|йте)(?![\p{L}])/giu],
`,
    String.raw`      const before = text.slice(0, m.index).trimEnd();
      if (before.length === 0 || /[.!?:;"„«»]$/u.test(before)) continue;
`,
    String.raw`  const cmd = new RegExp(lang === 'ja'
    ? ` + '`' + String.raw`\\s*(?:` + '${' + String.raw`sentenceEndCommandSource('ja')!})\\s*(?=[\\s。、.!?！？]|$)` + '`' + String.raw`
    : ` + '`' + String.raw`\\s*(?:` + '${' + String.raw`sentenceEndCommandSource('ko')!})(?![\\p{L}])` + '`' + String.raw`, 'gu');
  for (const s of text.replace(cmd, '。').split(/(?<=[.!?。！？\n])/u).map((x) => x.replace(/[\p{P}\s]+$/u, '').trim())) {
`,
  ],
  'stt-polish-guard-closed-words': [
    String.raw`  { word: 'second', re: new RegExp(` + '`' + String.raw`(?<!(?:^|[^\\p{L}])(?:a|one|per|each|[0-9]+)\\s+)` + '${' + String.raw`wholeWord('second')}` + '`' + String.raw`, 'giu') },
`,
  ],
  'stt-polish-guard-numwords': [
    String.raw`function koEojeol(word: string, next: string): bigint | null {
`,
    String.raw`  const tens = Object.keys(KO_NATIVE_TENS).sort((a, b) => b.length - a.length).find((t) => rest.startsWith(t));
`,
    String.raw`  const ones = Object.keys(KO_NATIVE_ONES).sort((a, b) => b.length - a.length).find((o) => rest.startsWith(o));
`,
  ],
};
