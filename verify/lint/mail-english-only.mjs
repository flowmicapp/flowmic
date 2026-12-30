// verify/lint/mail-english-only.mjs
//
// Every mail is written in English and in no other language
// (docs/decisions/2026-12-29-owner-emails-english-only.md). Three questions:
//
//   1. Is there another language in a string of apps/server-core/src/mail?
//   2. Does anything there take a language, or read the account's locale? A
//      mailer that knows the language is the first half of a translated mail.
//   3. Does any other tracked file send mail by itself? A mail written outside
//      src/mail is seen by neither question 1 nor by
//      apps/server-core/test/mail-english-only.test.ts, which produces every
//      mail and reads the finished text.
//
// Comments are not mail: they are taken out first, and old ones may stay in the
// language they were written in.
//
// WHAT IT CANNOT SEE: a mail service it has no name for (PATTERNS), a service
// address put together from pieces, a language handed over under a neutral name
// ("variant"), and programs that are in no repository. `mailto:` links are left
// alone: there a person writes.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { refuseDirectRun } from '../../scripts/module-entrypoint-guard.mjs';
import { ROOT, lineOf, readText, stripJsComments } from './_util.mjs';
import { englishProblems, foreignCharacters } from './english-only.mjs';

refuseDirectRun(import.meta.url, 'pnpm verify:lint');

const MAIL_DIR = 'apps/server-core/src/mail/';

/** Names that mean "which language". `languages`, `userLocale`, `i18nKey` too. */
const LANGUAGE_NAME = /\b\w*(?:locale|language|i18n|l10n|translat|localiz)\w*|\b(?:lang|toLang|userLang)\b/gi;

/** How code hands a mail to a mail service. */
const PATTERNS = [
  { re: /\bresend\.com\b|from ['"]resend['"]|require\(['"]resend['"]\)|"resend"\s*:/i, what: 'the mail service Resend' },
  { re: /\bcreate(?:Resend|File)MailProvider\b/, what: 'a mail transport of src/mail' },
  { re: /\bnodemailer\b/i, what: 'nodemailer' },
  { re: /\bsmtplib\b|\bsmtps?:\/\/|\bSMTPS?_(?:HOST|URL|SERVER)\b|\bSend-MailMessage\b|\bSmtpClient\b/i, what: 'SMTP' },
  { re: /\bsendgrid\b|\bmailgun\b|\bpostmarkapp\b|\bmandrill(?:app)?\b|\bmailchannels\b|\bsparkpost\b|\bmailjet\b|\bbrevo\b/i, what: 'another mail service' },
  { re: /@aws-sdk\/client-ses|\bemail\.[a-z0-9-]+\.amazonaws\.com|\bgmail\.googleapis\.com\b/i, what: 'another mail service' },
  { re: /\/sendmail\b|\bsendmail\s+-|\bmsmtp\b|\bswaks\b|\bmailx\b|(?:^|[|;&]\s*)mail\s+-s\b/m, what: 'a mail command' },
  { re: /^\s*lettre\s*=/m, what: 'a mail library', only: /Cargo\.toml$/ },
  { re: /^\s*mailer\s*:/m, what: 'a mail library', only: /pubspec\.yaml$/ },
];
/** Cheap first look with `git grep`; PATTERNS decide. Has to hold a part of every pattern. */
const HINT = 'resend|createFileMailProvider|nodemailer|smtp|SmtpClient|Send-MailMessage|sendgrid|mailgun|postmarkapp|mandrill|mailchannels|sparkpost|mailjet|brevo|client-ses|amazonaws|gmail\\.googleapis|sendmail|swaks|mailx|mail +-s|lettre|mailer:';

/** The only files that may. Each has to exist and to match, or the entry goes. */
const ALLOWED = new Map([
  ['apps/server-core/src/mail/config.ts', 'the address of the mail service'],
  ['apps/server-core/src/mail/index.ts', 'chooses the transport'],
  ['apps/server-core/src/mail/resend.ts', 'the transport'],
  ['apps/server-core/src/mail/file.ts', 'the transport for tests'],
  ['apps/server-core/test/mail-config.test.ts', 'tests the address'],
  ['apps/server-core/test/mail-file-provider.test.ts', 'tests the transport for tests'],
  ['apps/server-core/test/mail-resend-error-cap.test.ts', 'tests the transport against a pretended answer'],
  ['verify/lint/mail-english-only.mjs', 'this list'],
]);

const CODE = /\.(?:[cm]?[jt]sx?|vue|py|sh|ps1|bat|cmd|rs|dart|kt|kts|java|swift|toml|ya?ml)$|(?:^|\/)(?:package\.json|Makefile|Dockerfile)$/;
const SCRIPT = /\.(?:[cm]?[jt]sx?|vue)$/;

const plain = (literal) => literal
  .replace(/\$\{[^}]*\}/g, ' ')
  .replace(/\\u\{?([0-9a-f]{4,6})\}?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');

/** The texts in comment-free code. Strings that stand next to each other (`+`, or
 *  the lines of an array) are one text, because a sentence runs across them. */
function texts(code) {
  const out = [];
  let end = -1;
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)) {
    const text = plain(m[1] ?? m[2] ?? m[3]);
    const between = end < 0 ? null : /^\s*([+,])\s*$/.exec(code.slice(end, m.index));
    if (between) out.at(-1).text += (between[1] === ',' ? '\n' : '') + text;
    else out.push({ at: m.index, text });
    end = m.index + m[0].length;
  }
  return out;
}

const git = (root, ...args) => {
  try {
    return execFileSync('git', args, { cwd: root, maxBuffer: 64 << 20 }).toString('utf8').split('\0').filter(Boolean);
  } catch (e) {
    if (e.status === 1 && args[0] === 'grep') return []; // nothing found
    throw e;
  }
};

/** `root` is a parameter for the drill only. */
export default async function mailEnglishOnly(root = ROOT) {
  const files = [...new Set([
    ...git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', MAIL_DIR),
    ...git(root, 'grep', '-lzIiE', '--untracked', '-e', HINT),
  ])].filter((f) => CODE.test(f));
  const hits = [];
  const seen = new Set();
  let mailFiles = 0;
  let prose = 0;

  await Promise.all(files.map(async (rel) => {
    const raw = await readText(path.join(root, rel));
    if (raw === null) return;
    const inMail = rel.startsWith(MAIL_DIR);
    const code = SCRIPT.test(rel) ? stripJsComments(raw) : raw;

    for (const { re, what, only } of PATTERNS) {
      const m = only && !only.test(rel) ? null : re.exec(code);
      if (!m) continue;
      seen.add(rel);
      if (!ALLOWED.has(rel)) hits.push(`${rel}:${lineOf(code, m.index)} sends mail by itself (${what}); a mail goes through a mailer in ${MAIL_DIR}`);
    }
    if (!inMail) return;

    mailFiles += 1;
    for (const m of code.matchAll(LANGUAGE_NAME)) {
      hits.push(`${rel}:${lineOf(code, m.index)} knows a language ("${m[0]}"); a mail has one language, English`);
    }
    for (const { at, text } of texts(code)) {
      if (/[A-Za-z] /.test(text)) prose += 1;
      for (const p of englishProblems(text)) hits.push(`${rel}:${lineOf(code, at)} ${p}`);
    }
    // Whatever `texts` did not reach is still code of a mailer.
    const odd = foreignCharacters(code);
    if (odd.length > 0) hits.push(`${rel} has letters or marks outside its comments that English does not use: ${odd.slice(0, 5).join(' ')}`);
  }));

  // Controls: a scan that does not see what is certainly there is blind, not clean.
  const missing = [...ALLOWED.keys()].filter((f) => !seen.has(f));
  if (mailFiles === 0 || prose < 20 || missing.length > 0) {
    return {
      status: 'FAIL',
      detail: `the scan is blind, not clean: ${mailFiles} file(s) and ${prose} sentence(s) in ${MAIL_DIR}` +
        (missing.length > 0 ? `; named as allowed but not there, or not sending mail any more: ${missing.join(', ')}` : ''),
    };
  }
  if (hits.length > 0) {
    return { status: 'FAIL', detail: `${hits.length} finding(s); every mail is English only, see docs/decisions/2026-12-29-owner-emails-english-only.md:\n  ${hits.sort().join('\n  ')}` };
  }
  return { status: 'PASS', detail: `${mailFiles} mail file(s), ${prose} sentence(s), all English; no other file sends mail` };
}
