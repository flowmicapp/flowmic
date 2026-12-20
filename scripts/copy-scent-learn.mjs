// scripts/copy-scent-learn.mjs
// THE WEBSITE'S /learn ARTICLES, as copy-scent units. Data extraction only, like
// the corpus module that imports it: nothing here judges a sentence or talks to
// a model.
//
// WHY THIS EXISTS (card LEARN-A1, 2026-11-16). The /learn section keeps its
// articles as Markdown files in the web checkout,
// `src/views/learn/content/<locale>/<slug>.md`, format spec = this repo's
// docs/marketing/seo-geo/08-learn-content-format.md. The corpus read `.ts`
// catalogues and nothing else on that side, so `copy:audit` on an article round
// selected ZERO units and answered SKIP -- which reads exactly like "nothing to
// audit" and was in fact "this surface does not exist here". Same shape as the
// protocol-errors surface before 2026-09-15 (see copy-scent-corpus.mjs).
//
// ONE UNIT PER THING A READER READS AS ONE PIECE: the title, the search snippet,
// the platforms line, each "before you start" item, each body paragraph, each
// heading, each list item, each quote paragraph, each image's alt text and
// caption, each FAQ question and each FAQ answer. Not the whole file (a model
// handed an article returns an essay about the article) and not single
// sentences (a paragraph's own rhythm is half of what "reads like a machine
// wrote it" means). Same reasoning as the README blocks in the corpus.
//
// THE KEY IS `learn.<slug>.<n>`, n = 1-based position in PAGE ORDER, counted over
// every piece including the ones too short to audit, so a filter never
// renumbers anything. `--key '^learn\.<slug>\.'` selects one article.
//   ⚠️ The cost of an ordinal: inserting a paragraph renumbers every unit after
//   it, so a pin in verify/copy-scent/baseline.json on an article unit follows
//   the POSITION, not the sentence -- and isPinned() also compares the text
//   hash, so a renumbered pin stops applying rather than applying to the wrong
//   sentence. The card named this key shape; the trade is written down here.
//
// THE CONTEXT BLOCK (CLAUDE.md D-47 item 2: every sentence sent for judgement
// carries who reads it, which screen, what it means, what it follows). For an
// article all four are MECHANICAL facts of the file, not anybody's summary:
//   reader  -- someone searching for the article's own title;
//   screen  -- the /learn/<slug> page (or the search result, for the snippet);
//   role    -- which part of the page this is, and under which heading;
//   follows -- the piece rendered immediately before it on the page.
// The auditor renders it with the unit and says in the same block that it is
// not copy; units of other surfaces carry no context and render byte-for-byte
// as before (renderUnitForAudit below).
//
// LENIENT ON PURPOSE. The site's own build is the strict parser (it refuses a
// table, raw HTML, a stray indent). This one never refuses and never drops
// text: a line it does not recognise becomes a paragraph, because an audit that
// skipped a malformed draft would call the draft clean, and the draft is what
// is being audited. Inline markup is reduced to what a reader sees: `**x**` ->
// x, `` `x` `` -> x, `[text](/path)` -> text.

import path from 'node:path';

/** Where the articles live, relative to the web checkout. */
export const LEARN_CONTENT_DIR = 'src/views/learn/content';

/** A locale directory name as the site registers it (`en`, `zh-CN`, `ja`). */
export const LEARN_LOCALE_RE = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;

/** Visible text of one line of article prose. */
export function inlineText(s) {
  return String(s)
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function unquote(v) {
  const t = String(v).trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // Fall through: shown as written, never dropped.
    }
  }
  return t;
}

/**
 * The frontmatter subset of the format spec sec 2, read leniently: `key: value`,
 * `key:` + `  - item` lists, `  - k: v` object lists with `    k: v` continuations.
 * Returns the fields plus the 1-based file line where the body starts.
 */
export function splitArticle(raw) {
  const text = String(raw).replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  const lines = text.split('\n');
  if (lines[0] !== '---') return { fields: {}, body: text, bodyLine: 1 };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { fields: {}, body: text, bodyLine: 1 };
  const fields = {};
  let key = null;
  for (const line of lines.slice(1, end)) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const top = /^([A-Za-z][A-Za-z0-9]*):(?:[ \t]+(.*))?$/.exec(line);
    if (top) {
      key = top[1];
      const rest = top[2]?.trim();
      fields[key] = rest ? (rest === '[]' ? [] : unquote(rest)) : [];
      continue;
    }
    if (key === null || !Array.isArray(fields[key])) continue;
    const item = /^ {2}- (.*)$/.exec(line);
    if (item) {
      const kv = /^([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)$/.exec(item[1]);
      fields[key].push(kv ? { [kv[1]]: unquote(kv[2]) } : unquote(item[1]));
      continue;
    }
    const cont = /^ {4}([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)$/.exec(line);
    const last = fields[key][fields[key].length - 1];
    if (cont && last && typeof last === 'object') last[cont[1]] = unquote(cont[2]);
  }
  return { fields, body: lines.slice(end + 1).join('\n'), bodyLine: end + 2 };
}

/** Body blocks in document order: h2 / h3 / p / li / quote / img. */
export function bodyBlocks(body) {
  const out = [];
  let para = null;
  let list = null;
  let quote = null;
  const close = () => {
    if (para) out.push({ kind: 'p', text: para.join(' ') });
    if (quote) for (const q of quote.filter((p) => p.length)) out.push({ kind: 'quote', text: q.join(' ') });
    para = null;
    list = null;
    quote = null;
  };
  for (const raw of String(body).split('\n')) {
    const line = raw.trimEnd();
    if (line.trim() === '') {
      close();
      continue;
    }
    if (list && /^ {2,}\S/.test(line)) {
      out[out.length - 1].text += ` ${line.trim()}`;
      continue;
    }
    const h = /^(#{1,6}) (.+)$/.exec(line);
    if (h) {
      close();
      out.push({ kind: h[1].length <= 2 ? 'h2' : 'h3', text: h[2].trim() });
      continue;
    }
    const img = /^!\[(.*)\]\((\S+)\)$/.exec(line.trim());
    if (img) {
      close();
      out.push({ kind: 'img', src: img[2], text: img[1] });
      continue;
    }
    if (line.startsWith('>')) {
      if (para || list) close();
      const t = line.replace(/^> ?/, '');
      if (!quote) quote = [[]];
      if (t.trim() === '') quote.push([]);
      else quote[quote.length - 1].push(t.trim());
      continue;
    }
    const li = /^(?:[-*]|(\d+)\.) (.+)$/.exec(line);
    if (li) {
      const ordered = li[1] !== undefined;
      if (para || quote || (list && list.ordered !== ordered)) close();
      if (!list) list = { ordered, n: 0 };
      list.n += 1;
      out.push({ kind: 'li', ordered, n: list.n, text: li[2].trim() });
      continue;
    }
    if (list || quote) close();
    if (!para) para = [];
    para.push(line.trim());
  }
  close();
  return out;
}

const clip = (s, n = 220) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Every piece of one article, in page order (format spec sec 4: H1 -> platforms
 * line -> definition paragraph -> "before you start" -> body -> FAQ), each with
 * its key and its context block. The search snippet sits right after the title
 * because that is where a searcher meets it; it is NOT on the page, so it is
 * nobody's "previous sentence" on the page.
 */
export function articlePieces(raw, { slug }) {
  const { fields, body } = splitArticle(raw);
  const title = typeof fields.title === 'string' ? fields.title : slug;
  const reader = `someone searching the web for an answer to "${title}"`;
  const page = `the article page /learn/${slug}`;
  const pieces = [];
  let prev = null;
  const push = (text, role, { screen = page, onPage = true } = {}) => {
    const t = inlineText(text ?? '');
    if (!t) return;
    pieces.push({ text: t, context: { reader, screen, role, follows: prev === null ? '(nothing: this is the first thing on the page)' : `"${clip(prev)}"` } });
    if (onPage) prev = t;
  };

  push(fields.title, 'the article title: the page heading (H1), also the title shown in search results');
  const titleText = prev;
  if (typeof fields.description === 'string') {
    const keep = prev;
    prev = titleText;
    push(fields.description, 'the search-result description shown under the title; not shown on the page itself', { screen: 'a search engine results page, before the click', onPage: false });
    prev = keep;
  }
  push(fields.platformsLine, 'the one line under the title saying which platforms and versions this article applies to');

  const images = new Map((Array.isArray(fields.images) ? fields.images : []).filter((i) => i && typeof i === 'object').map((i) => [i.src, i]));
  const used = new Set();
  const pushImage = (img) => {
    const kind = img.kind === 'illustration' ? 'diagram' : 'screenshot';
    push(img.alt, `alt text of a ${kind} (read aloud by screen readers, shown if the image fails to load)`);
    push(img.caption, `caption printed under a ${kind}`);
  };

  const blocks = bodyBlocks(body);
  let placedBefore = false;
  const pushBefore = () => {
    placedBefore = true;
    for (const item of Array.isArray(fields.beforeYouStart) ? fields.beforeYouStart : []) {
      if (typeof item === 'string') push(item, 'one item of the short "Before you start" list of things the reader needs');
    }
  };
  let h2 = null;
  let afterHeading = false;
  let first = true;
  for (const b of blocks) {
    const where = h2 ? ` in the section "${clip(h2, 120)}"` : '';
    if (b.kind === 'h2') {
      push(b.text, 'a section heading, phrased as a question the reader might ask');
      h2 = b.text;
      afterHeading = true;
      continue;
    }
    if (b.kind === 'h3') {
      push(b.text, `a sub-heading${where}`);
      afterHeading = false;
      continue;
    }
    if (b.kind === 'img') {
      const img = images.get(b.src);
      if (img) {
        used.add(b.src);
        pushImage(img);
      }
      afterHeading = false;
      continue;
    }
    if (b.kind === 'p' && first) {
      push(b.text, 'the opening paragraph: its first sentence defines the topic of the article');
      // "Before you start" renders right after the definition paragraph.
      pushBefore();
    } else if (b.kind === 'p') {
      push(b.text, afterHeading ? `the answer paragraph directly under the heading "${clip(h2, 120)}"; it must make sense on its own` : `a body paragraph${where}`);
    } else if (b.kind === 'li') {
      push(b.text, `item ${b.n} of a ${b.ordered ? 'numbered' : 'bulleted'} list${where}`);
    } else if (b.kind === 'quote') {
      push(b.text, `a quoted example${where}`);
    }
    first = false;
    afterHeading = false;
  }
  // A body with no paragraph at all: the build refuses it, the list still exists.
  if (!placedBefore) pushBefore();
  // Declared but never placed: the site build refuses this, but a draft is
  // audited before it builds, and its words still exist.
  for (const [src, img] of images) if (!used.has(src)) pushImage(img);

  for (const qa of Array.isArray(fields.faq) ? fields.faq : []) {
    if (!qa || typeof qa !== 'object') continue;
    push(qa.q, 'a question in the "Common questions" block near the end of the page');
    push(qa.a, 'the answer to the question just above it, in the "Common questions" block');
  }
  return pieces.map((p, i) => ({ ...p, key: `learn.${slug}.${i + 1}` }));
}

/**
 * Every unit of every article under one web checkout. `isAuditable` is passed in
 * (it lives in the corpus module, which imports this one).
 * @returns {Promise<{units: Array, notes: string[]}>}
 */
export async function collectLearnArticles({ webRoot, locales, isAuditable, readdir, readSource }) {
  const base = path.join(webRoot, ...LEARN_CONTENT_DIR.split('/'));
  let dirs;
  try {
    dirs = await readdir(base);
  } catch {
    return { units: [], notes: [`not readable: ${base} (the /learn articles)`] };
  }
  const units = [];
  for (const locale of dirs.sort()) {
    if (!LEARN_LOCALE_RE.test(locale)) continue;
    if (locales && !locales.includes(locale)) continue;
    let names;
    try {
      names = await readdir(path.join(base, locale));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith('.md')) continue;
      const slug = name.slice(0, -3);
      const rel = `${LEARN_CONTENT_DIR}/${locale}/${name}`;
      const raw = await readSource(path.join(base, locale, name));
      for (const p of articlePieces(raw, { slug })) {
        if (!isAuditable(p.text)) continue;
        units.push({ id: `web/${rel}#${p.key}`, surface: 'site', locale, file: `web/${rel}`, key: p.key, text: p.text, context: p.context });
      }
    }
  }
  return { units, notes: [] };
}

/**
 * One unit as the auditor's batch shows it. A unit with no context renders
 * EXACTLY as it always has (`[id] (surface, locale)\ntext`), so no existing
 * surface's request changes by a byte. The context says, inside itself, that
 * it is not copy: the instruction travels with the only units that need it
 * rather than changing the system prompt every other surface shares.
 */
export function renderUnitForAudit(u) {
  const head = `[${u.id}] (${u.surface}, ${u.locale})`;
  if (!u.context) return `${head}\n${u.text}`;
  const c = u.context;
  return [
    head,
    'context (about this unit; not part of the copy, do not judge it):',
    `  who reads it : ${c.reader}`,
    `  which screen : ${c.screen}`,
    `  what it is   : ${c.role}`,
    `  comes after  : ${c.follows}`,
    'copy:',
    u.text,
  ].join('\n');
}

/**
 * Give each planted control the SAME SHAPE as the unit it sits after (or before,
 * at the head of a batch). D-47 item 2: once real units carry a context block, a
 * control without one is the only unit in the batch that looks different, and a
 * control that can be recognised is not a control. Only the presentation moves;
 * which controls exist, where they are spliced and how their verdicts are
 * scored are untouched. Mutates and returns `mixed`.
 */
export function shapeControlsLikeNeighbours(mixed, isControl) {
  for (let i = 0; i < mixed.length; i += 1) {
    if (!isControl(mixed[i])) continue;
    let near = null;
    for (let j = i - 1; j >= 0 && !near; j -= 1) if (!isControl(mixed[j])) near = mixed[j];
    for (let j = i + 1; j < mixed.length && !near; j += 1) if (!isControl(mixed[j])) near = mixed[j];
    if (!near?.context) continue;
    const before = i > 0 ? mixed[i - 1].text : null;
    mixed[i].context = {
      reader: near.context.reader,
      screen: near.context.screen,
      role: 'a body paragraph',
      follows: before === null ? '(nothing: this is the first thing on the page)' : `"${clip(before)}"`,
    };
  }
  return mixed;
}
