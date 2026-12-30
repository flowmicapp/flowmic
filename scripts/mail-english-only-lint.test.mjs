#!/usr/bin/env node
// Drill for verify/lint/mail-english-only.mjs and the checker behind it,
// verify/lint/english-only.mjs.
//
// Sentences in other languages come from our own catalogues (i18n/mobile), so
// they are what a translated mail of ours would sound like, and there are
// hundreds of them. The fixture is a copy of the real src/mail with one thing
// changed at a time. Names of mail services are put together from pieces, or
// this file would be a finding itself.
//
// Exit codes follow scripts/run-script-tests.mjs: 0 PASS, 1 FAIL, 2 SKIP.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { englishProblems } from '../verify/lint/english-only.mjs';
import mailEnglishOnly from '../verify/lint/mail-english-only.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAIL = 'apps/server-core/src/mail';
let failures = 0;
const check = (cond, name, detail = '') => {
  if (!cond) failures += 1;
  console.log(`  ${cond ? 'ok' : 'FAIL'}  ${name}${cond || !detail ? '' : `  (${detail})`}`);
};

const strings = (o) => (typeof o === 'string' ? [o] : o && typeof o === 'object' ? Object.values(o).flatMap(strings) : []);
/** Sentences of a catalogue without their variables. */
const catalogue = (lang) => strings(JSON.parse(readFileSync(join(ROOT, `i18n/mobile/${lang}.json`), 'utf8')))
  .map((s) => s.replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\$\{[^}]*\}|\$\w+/g, '5').replace(/^'|'$/g, ''));
const bareLetters = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replace(/\u00df/g, 'ss').replace(/[^\x20-\x7e\n]/g, ' ');
const long = (list) => list.filter((s) => (bareLetters(s).match(/[A-Za-z]{2,}/g) ?? []).length >= 12);

console.log('=== the checker, on our own catalogues ===');
const NOT_LATIN = /[\u0400-\u04ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/;
const others = readdirSync(join(ROOT, 'i18n/mobile')).map((f) => f.replace(/\.json$/, ''))
  .filter((l) => l !== 'en' && JSON.parse(readFileSync(join(ROOT, `i18n/mobile/${l}.json`), 'utf8')).locale === l);
check(others.length >= 8, `${others.length} other languages found in i18n/mobile`);
for (const lang of others) {
  const own = catalogue(lang).filter((s) => NOT_LATIN.test(s));
  if (own.length > 0) {
    const passed = own.filter((s) => englishProblems(s).length === 0);
    check(own.length > 500 && passed.length === 0, `${lang}: all ${own.length} texts refused`, passed.slice(0, 3).join(' / '));
    continue;
  }
  const all = long(catalogue(lang));
  const passed = all.filter((s) => englishProblems(bareLetters(s)).length === 0);
  // Without accents only the words are left to tell; 99 in 100 have to be enough.
  check(all.length > 200 && passed.length <= all.length / 100, `${lang}: ${all.length - passed.length} of ${all.length} longer texts refused with every accent taken off`, passed.slice(0, 3).join(' / '));
}
{
  const all = catalogue('en').filter((s) => /^[\x20-\x7e]+$/.test(s) && !/^[\w.]+$/.test(s));
  const refused = all.filter((s) => englishProblems(s).length > 0);
  check(all.length > 700 && refused.length <= all.length / 100, `en: ${all.length - refused.length} of ${all.length} texts pass`, refused.slice(0, 5).join(' / '));
}

console.log('=== the checker, one sentence in an English mail ===');
const ENGLISH = 'We have lowered the price of new subscriptions. If you already pay, your rate stays the same.\n\nYou do not need to do anything.\n\nFlowMic';
check(englishProblems(ENGLISH).length === 0, 'the English mail passes', englishProblems(ENGLISH).join(' / '));
for (const [name, line] of [
  ['German', 'Der Preis ist jetzt 6 Dollar im Monat.'],
  ['French', 'Le prix est maintenant de 6 dollars par mois.'],
  ['Spanish', 'El precio es ahora de 6 dolares al mes.'],
  ['Italian', 'Il prezzo dei nuovi abbonamenti scende da oggi.'],
  ['Portuguese', 'O preco das novas assinaturas baixou hoje.'],
  ['Dutch', 'De prijs van nieuwe abonnementen is lager.'],
  ['a wrapped German line', 'Sie muessen dafuer\nnichts tun.'],
  ['a German greeting', 'Vielen Dank'],
]) {
  check(englishProblems(`${ENGLISH}\n\n${line}`).length > 0, `${name} at the end is refused`);
  check(englishProblems(ENGLISH.replace('\n\nFlowMic', ` ${line}\n\nFlowMic`)).length > 0, `${name} inside a paragraph is refused`);
}

console.log('=== the lint, on a copy of src/mail ===');
const T = mkdtempSync(join(tmpdir(), 'mail-english-'));
const at = (p) => join(T, p);
const read = (p) => readFileSync(at(p), 'utf8');
const put = (p, s) => { mkdirSync(dirname(at(p)), { recursive: true }); writeFileSync(at(p), s); };
try {
  for (const p of [MAIL, 'apps/server-core/test/mail-config.test.ts', 'apps/server-core/test/mail-file-provider.test.ts',
    'apps/server-core/test/mail-resend-error-cap.test.ts', 'verify/lint/mail-english-only.mjs']) cpSync(join(ROOT, p), at(p), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: T });
  const base = await mailEnglishOnly(T);
  check(base.status === 'PASS', 'the unchanged copy passes', base.detail);

  /** One change, one expected finding, then the change is taken back. */
  const red = async (name, p, change, want) => {
    let before = null;
    try { before = read(p); } catch { /* a new file */ }
    const after = change(before ?? '');
    check(after !== before, `${name}: the change was really made`);
    put(p, after);
    const r = await mailEnglishOnly(T);
    check(r.status === 'FAIL' && want.test(r.detail), `${name} is refused`, r.detail);
    if (before === null) rmSync(at(p)); else put(p, before);
  };
  const swap = (a, b) => (s) => s.replace(a, () => b);
  const mailer = `${MAIL}/password-reset-mailer.ts`;
  const zh = catalogue('zh-CN').find((s) => /[\u4e00-\u9fff]{6}/.test(s)).replace(/['\n]/g, '');
  await red('a Chinese sentence in a mailer', mailer, swap('Open this link to choose a new password:', zh), /password-reset-mailer\.ts:\d+ it has letters/);
  await red('the same, written as \\u codes', mailer, swap('Open this link to choose a new password:', [...zh].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')), /it has letters/);
  await red('a German sentence without accents', mailer, swap('Open this link to choose a new password:', 'Bitte waehle hier ein neues Passwort:'), /closest: German/);
  await red('a German sentence over two lines of the array', mailer, swap("'Open this link to choose a new password:',", "'Hier kannst du',\n      'das Passwort neu setzen.',"), /closest: German/);
  await red('a language parameter', mailer, swap('resetToken: string;', 'resetToken: string;\n  locale: string;'), /knows a language \("locale"\)/);
  await red('a read of the account language', `${MAIL}/subscription-mailer.ts`, swap('to: input.to,', "to: input.to, tag: user['preferredLanguage'],"), /knows a language/);
  await red('a mail service called from a route', 'apps/server-core/src/http/new-route.ts', () => `await fetch('https://api.${'resend'}.com/emails', { method: 'POST' });\n`, /new-route\.ts:1 sends mail by itself/);
  await red('a transport taken by a route', 'apps/server-core/src/http/new-route.ts', () => `import { ${'createResend'}MailProvider } from '../mail/resend';\n`, /new-route\.ts:1 sends mail by itself/);
  await red('a Python script with its own mail', 'scripts/tell.py', () => `import ${'smtp'}lib\n`, /tell\.py:1 sends mail by itself/);
  await red('a mail package', 'apps/server-core/package.json', () => `{ "dependencies": { "${'node'}mailer": "^6" } }\n`, /package\.json:1 sends mail by itself/);
  await red('a mail command in a shell script', 'scripts/tell.sh', () => `echo hi | ${'mail'} -s "hi" someone\n`, /tell\.sh:1 sends mail by itself/);
  await red('an allowed place that sends nothing any more', `${MAIL}/file.ts`, () => 'export {};\n', /blind, not clean.*mail\/file\.ts/);

  // One sample per way of sending: the quick `git grep` before the patterns must
  // let every one of them through.
  const ways = [
    ['a.mjs', `import { ${'Res'}end } from '${'re'}send';`], ['b.ts', `const h = '${'smtp'}://mail.example.com';`], ['c.ps1', `${'Send-Mail'}Message -To x`],
    ['d.py', `import ${'send'}grid`], ['e.mjs', `'https://api.${'mail'}gun.net/v3'`], ['f.mjs', `'https://api.${'postmark'}app.com/email'`],
    ['g.ts', `import x from '@aws-sdk/${'client'}-ses';`], ['h.ts', `'https://${'gmail'}.googleapis.com/upload'`], ['i.sh', `/usr/sbin/${'send'}mail -t`],
    ['j.sh', `${'swa'}ks --to x`], ['k.yml', `run: ${'ms'}mtp x`], ['sub/Cargo.toml', `${'let'}tre = "0.11"`], ['sub/pubspec.yaml', `  ${'mail'}er: ^6.0.0`],
    ['l.ts', `const p = ${'createFile'}MailProvider(dir);`], ['m.py', `os.environ["${'SMTP'}_HOST"]`],
  ];
  for (const [f, line] of ways) put(`scripts/ways/${f}`, `${line}\n`);
  const all = await mailEnglishOnly(T);
  for (const [f] of ways) check(all.detail.includes(`scripts/ways/${f}:1 sends mail by itself`), `found: ${f}`);
  rmSync(at('scripts/ways'), { recursive: true });

  put('apps/server-core/src/http/talks.ts', `// https://api.${'resend'}.com is only named in this comment\nexport const x = 1;\n`);
  const talk = await mailEnglishOnly(T);
  check(talk.status === 'PASS', 'a comment that names the service is no sender', talk.detail);

  rmSync(at(MAIL), { recursive: true });
  const blind = await mailEnglishOnly(T);
  check(blind.status === 'FAIL' && /blind, not clean/.test(blind.detail), 'no src/mail at all: blind, not clean', blind.detail);
} finally {
  rmSync(T, { recursive: true, force: true });
}

console.log('=== the suite runs it ===');
const suite = readFileSync(join(ROOT, 'verify/lint/run-all.mjs'), 'utf8');
check(/^import mailEnglishOnly from '\.\/mail-english-only\.mjs';/m.test(suite) && /\{ name: 'mail-english-only', run: mailEnglishOnly \}/.test(suite), 'imported and in the table');

console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures}`);
process.exit(failures === 0 ? 0 : 1);
