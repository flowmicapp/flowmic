#!/usr/bin/env node
// Drill: the /learn articles reach the copy-scent corpus, one unit per piece a
// reader reads, keyed `learn.<slug>.<n>` in page order, each with its context.
//
// THE DEFECT (card LEARN-A1, 2026-11-16): the corpus read `.ts` catalogues only,
// so `copy:audit --key '^learn\.'` on an article round selected ZERO units and
// answered SKIP -- indistinguishable from "nothing to audit". This drill builds a
// throwaway web checkout with one article and one chrome catalogue and asks the
// real collector what it sees.
//
// REVERSE CONTROLS (each made red by itself, then restored; the card's report
// carries the commands, all `node scripts/copy-scent-learn.test.mjs`):
//   - scripts/copy-scent-corpus.mjs: drop the collectLearnArticles call in
//     collectWeb -> "the article reaches the corpus" goes red.
//   - scripts/copy-scent-learn.mjs: key by `slug` read from the frontmatter
//     instead of the file name -> "the key's slug is the FILE name" goes red.
//
// Offline; exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { collectUnits } from './copy-scent-corpus.mjs';
import { articlePieces, bodyBlocks, renderUnitForAudit, shapeControlsLikeNeighbours } from './copy-scent-learn.mjs';

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures += 1;
    console.error(`  x ${label}\n      expected: ${JSON.stringify(expected)}\n      actual:   ${JSON.stringify(actual)}`);
  } else {
    console.log(`  . ${label}`);
  }
}

// The frontmatter says `slug: frontmatter-slug` on purpose: the site build
// refuses a mismatch, but a draft is audited BEFORE it builds, and `--key` is
// typed from the file name somebody is editing.
const ARTICLE = [
  '---',
  'slug: frontmatter-slug',
  'group: work',
  'title: How to dictate an email from your phone',
  'description: "Speak on your phone: the words land in your email draft."',
  'dateModified: 2026-11-16',
  'platformsLine: Android and iPhone with Windows, Mac or Linux.',
  'wave: W1',
  'beforeYouStart:',
  '  - FlowMic on your phone.',
  '  - FlowMic on your computer.',
  'faq:',
  '  - q: Does it work offline?',
  '    a: It needs both devices on one network.',
  'related:',
  '  - other-article',
  'images:',
  '  - src: /learn/shot.webp',
  '    alt: The phone screen while recording.',
  '    width: 10',
  '    height: 10',
  '    caption: Hold the button and speak.',
  '    kind: screenshot',
  '---',
  'Dictating an email means speaking it and reading it back as **text** on [your computer](/download).',
  '',
  '## How do I start dictating?',
  '',
  'Open your draft, then hold the button',
  'on your phone and speak.',
  '',
  '- First item with `code`.',
  '- Second item that wraps',
  '  onto a second line.',
  '',
  '![](/learn/shot.webp)',
  '',
  '### A smaller heading',
  '',
  '> A quoted example.',
  '',
  '1. Step one here.',
  '2. Step two here.',
  '',
].join('\r\n'); // CRLF: the Windows checkout of the site repo is CRLF in the working tree.

const CHROME = `import type { LearnChrome } from './types';\n\nexport const LEARN_CHROME_EN: LearnChrome = {\n  faqHeading: 'Common questions',\n  groups: {\n    work: 'Writing and everyday work',\n  },\n};\n`;

console.log('\nsegmentation, in page order:');
const pieces = articlePieces(ARTICLE, { slug: 'dictate-email' });
check('every piece a reader reads, in page order, inline markup reduced to what is seen', pieces.map((p) => p.text), [
  'How to dictate an email from your phone',
  'Speak on your phone: the words land in your email draft.',
  'Android and iPhone with Windows, Mac or Linux.',
  'Dictating an email means speaking it and reading it back as text on your computer.',
  'FlowMic on your phone.',
  'FlowMic on your computer.',
  'How do I start dictating?',
  'Open your draft, then hold the button on your phone and speak.',
  'First item with code.',
  'Second item that wraps onto a second line.',
  'The phone screen while recording.',
  'Hold the button and speak.',
  'A smaller heading',
  'A quoted example.',
  'Step one here.',
  'Step two here.',
  'Does it work offline?',
  'It needs both devices on one network.',
]);
check('keys are learn.<slug>.<n>, 1-based, contiguous', pieces.map((p) => p.key), pieces.map((_, i) => `learn.dictate-email.${i + 1}`));
const byText = (t) => pieces.find((p) => p.text === t).context;
check('every piece carries all four context fields', pieces.every((p) => ['reader', 'screen', 'role', 'follows'].every((k) => typeof p.context[k] === 'string' && p.context[k].length > 0)), true);
check('reader = someone searching for the title', byText('A quoted example.').reader, 'someone searching the web for an answer to "How to dictate an email from your phone"');
check('screen = the /learn/<slug> page', byText('A quoted example.').screen, 'the article page /learn/dictate-email');
check('the description is placed on the search results page, after the title', [byText('Speak on your phone: the words land in your email draft.').screen, byText('Speak on your phone: the words land in your email draft.').follows], ['a search engine results page, before the click', '"How to dictate an email from your phone"']);
check('the description is nobody\'s predecessor on the page', byText('Android and iPhone with Windows, Mac or Linux.').follows, '"How to dictate an email from your phone"');
check('the title is first on the page', byText('How to dictate an email from your phone').follows, '(nothing: this is the first thing on the page)');
check('"before you start" follows the definition paragraph', byText('FlowMic on your phone.').follows, '"Dictating an email means speaking it and reading it back as text on your computer."');
check('the paragraph under a ## is its answer paragraph', byText('Open your draft, then hold the button on your phone and speak.').role, 'the answer paragraph directly under the heading "How do I start dictating?"; it must make sense on its own');
check('list items say which list and which section', byText('Second item that wraps onto a second line.').role, 'item 2 of a bulleted list in the section "How do I start dictating?"');
check('a numbered list restarts its count', byText('Step one here.').role, 'item 1 of a numbered list in the section "How do I start dictating?"');
check('alt and caption sit where the image is placed', [byText('The phone screen while recording.').follows, byText('Hold the button and speak.').follows], ['"Second item that wraps onto a second line."', '"The phone screen while recording."']);
check('a FAQ answer follows its question', byText('It needs both devices on one network.').follows, '"Does it work offline?"');
check('(control) the body blocks of an empty body are none', bodyBlocks(''), []);

console.log('\nthe collector, over a throwaway web checkout:');
const dir = await mkdtemp(path.join(os.tmpdir(), 'copy-scent-learn-'));
try {
  await mkdir(path.join(dir, 'src', 'views', 'learn', 'content', 'en'), { recursive: true });
  await mkdir(path.join(dir, 'src', 'views', 'learn', 'copy'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'views', 'learn', 'content', 'en', 'dictate-email.md'), ARTICLE, 'utf8');
  await writeFile(path.join(dir, 'src', 'views', 'learn', 'content', 'en', 'notes.txt'), 'not an article', 'utf8');
  await writeFile(path.join(dir, 'src', 'views', 'learn', 'copy', 'en.ts'), CHROME, 'utf8');
  await writeFile(path.join(dir, 'src', 'views', 'learn', 'copy', 'types.ts'), "export const x = { a: 'Not a locale file' };\n", 'utf8');

  const { units } = await collectUnits({ surfaces: ['site'], webRoot: dir });
  const learn = units.filter((u) => u.key.startsWith('learn.'));
  const articles = learn.filter((u) => u.file.endsWith('.md'));
  check('the article reaches the corpus, every piece', articles.length, pieces.length);
  check('the key\'s slug is the FILE name, not the frontmatter slug', articles[0]?.key, 'learn.dictate-email.1');
  check('id and file use the web/ path shape that --changed compares against', [articles[0]?.id, articles[0]?.file], ['web/src/views/learn/content/en/dictate-email.md#learn.dictate-email.1', 'web/src/views/learn/content/en/dictate-email.md']);
  check('surface site, locale from the directory', [articles[0]?.surface, articles[0]?.locale], ['site', 'en']);
  check('the units carry the context block', typeof articles[3]?.context?.role, 'string');
  check('the chrome catalogue joins the learn. key family', learn.filter((u) => u.file.endsWith('.ts')).map((u) => u.key), ['learn._chrome.faqHeading', 'learn._chrome.groups.work']);
  check('(control) a .txt beside the articles is not an article', units.some((u) => u.file.endsWith('.txt')), false);
  check('(control) --locale filters articles too', (await collectUnits({ surfaces: ['site'], webRoot: dir, locales: ['de'] })).units.filter((u) => u.file.endsWith('.md')).length, 0);
  check('(control) the console surface does not pick up articles', (await collectUnits({ surfaces: ['console'], webRoot: dir })).units.some((u) => u.file.endsWith('.md')), false);
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log('\nwhat the auditor is shown:');
const plain = { id: 'i18n/mobile/en#strings.x', surface: 'app', locale: 'en', text: 'Recording stopped.' };
check('a unit without context renders exactly as before', renderUnitForAudit(plain), '[i18n/mobile/en#strings.x] (app, en)\nRecording stopped.');
const rendered = renderUnitForAudit({ id: 'web/a.md#learn.a.1', surface: 'site', locale: 'en', text: 'Body.', context: { reader: 'R', screen: 'S', role: 'W', follows: 'F' } });
check('a unit with context says the context is not copy, then gives the copy last', rendered.split('\n'), ['[web/a.md#learn.a.1] (site, en)', 'context (about this unit; not part of the copy, do not judge it):', '  who reads it : R', '  which screen : S', '  what it is   : W', '  comes after  : F', 'copy:', 'Body.']);

console.log('\nplanted controls take the shape of their neighbours:');
const ctl = () => ({ id: 'ctl', surface: 'site', locale: 'en', text: 'Planted.', __control: {} });
const isCtl = (u) => Boolean(u.__control);
const withCtx = { id: 'u1', text: 'Previous paragraph.', context: { reader: 'R', screen: 'S', role: 'W', follows: 'F' } };
const shaped = shapeControlsLikeNeighbours([withCtx, ctl()], isCtl);
check('a control after a context unit gets a context of the same shape', shaped[1].context, { reader: 'R', screen: 'S', role: 'a body paragraph', follows: '"Previous paragraph."' });
check('a control at the head of a batch borrows from the unit after it', shapeControlsLikeNeighbours([ctl(), withCtx], isCtl)[0].context?.follows, '(nothing: this is the first thing on the page)');
check('(control) a control among plain units stays plain', shapeControlsLikeNeighbours([plain, ctl()], isCtl)[1].context, undefined);

if (failures) {
  console.error(`\nFAIL copy-scent-learn: ${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nPASS copy-scent-learn');
