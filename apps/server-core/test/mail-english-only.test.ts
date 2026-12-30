// Every mail the relay can send is really produced here and checked: subject and
// text are English and nothing else.
// Decision: docs/decisions/2026-12-29-owner-emails-english-only.md.
//
// Nothing here is a list somebody has to remember to extend:
//   · every file in src/mail is either a mailer with cases below or one of the
//     files named in NOT_A_MAILER. A new file is red until it is one of the two;
//   · every method of every mailer must have been called;
//   · every sentence written in a mailer file must have arrived in one of the
//     produced mails, so a new branch without a case is red too.
//
// NOT CHECKED: text that an operator or a payment provider puts in when the mail
// goes out (an order number, `externalReference`). The cases use neutral values.

import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { englishProblems } from '../../../verify/lint/english-only.mjs';
import type { MailMessage, MailProvider } from '../src/mail/provider';
import { makeEmailVerificationMailer } from '../src/mail/email-verification-mailer';
import { makePasswordResetMailer } from '../src/mail/password-reset-mailer';
import { makeServiceMailer } from '../src/mail/service-mailer';
import { makeSubscriptionMailer } from '../src/mail/subscription-mailer';

const DIR = join(__dirname, '../src/mail');
const TO = 'someone@example.com';
const AT = '2026-12-29T13:22:51.000Z';

type Mailer = { readonly id: string };
/** One mailer built the way src/mail/index.ts builds it, and every call that
 *  makes it write a different text. */
interface Produced { mailers: Mailer[]; cases: (() => Promise<void>)[] }

const PRODUCE: Record<string, (provider: MailProvider) => Produced> = {
  'password-reset-mailer.ts': (provider) => {
    const m = makePasswordResetMailer({ provider, resetBaseUrl: 'https://flowmic.app/reset' });
    return { mailers: [m], cases: [() => m.sendPasswordReset({ to: TO, resetToken: 'tok', expiresAt: AT })] };
  },
  'email-verification-mailer.ts': (provider) => {
    const m = makeEmailVerificationMailer({ provider, verifyBaseUrl: 'https://flowmic.app/verify' });
    const plain = makeEmailVerificationMailer({ provider });
    const base = { to: TO, code: '123456', expiresAt: AT };
    return {
      mailers: [m, plain],
      cases: [
        () => m.sendVerificationCode({ ...base, linkToken: 'u.s', linkExpiresAt: AT }),
        () => m.sendVerificationCode({ ...base, linkToken: 'u.s' }),
        () => m.sendVerificationCode(base),
        () => plain.sendVerificationCode(base),
      ],
    };
  },
  'subscription-mailer.ts': (provider) => {
    const m = makeSubscriptionMailer(provider);
    const w = { to: TO, receivedAt: AT, subscriptionId: 'sub_1' };
    const states = ['submitted', 'failed', 'none_due'] as const;
    return {
      mailers: [m],
      cases: [
        () => m.sendCancellationConfirmed({ to: TO, endsAt: AT }),
        () => m.sendCancellationConfirmed({ to: TO, endsAt: null }),
        ...states.flatMap((refundState) => ['paddle', 'creem', 'another'].flatMap((provider) => [
          () => m.sendWithdrawalAcknowledged({ ...w, provider, refundState, amountMinor: 600, currency: 'USD' }),
          () => m.sendWithdrawalAcknowledged({ ...w, provider, refundState, amountMinor: null, currency: null }),
        ])),
      ],
    };
  },
  'service-mailer.ts': (provider) => {
    const m = makeServiceMailer(provider);
    const order = { to: TO, orderId: 'ord_1' };
    const money = [{ amountMinor: 20000, currency: 'USD' }, { amountMinor: null, currency: null }];
    return {
      mailers: [m],
      cases: [
        () => m.sendSetupCompleted({ ...order, aftercareDays: 14 }),
        () => m.sendSetupCompleted({ ...order, aftercareDays: 10 }),
        ...money.flatMap((x) => [
          () => m.sendWithdrawalReceived({ ...order, ...x, receivedAt: AT }),
          () => m.sendRefundSettledByHand({ ...order, ...x, externalReference: 'ref-1' }),
        ]),
        () => m.sendRefundReleased({ ...order, reason: 'provider_declined' }),
        () => m.sendRefundReleased({ ...order, reason: 'buyer_withdrew_request' }),
      ],
    };
  },
};

/** Files of src/mail that write no mail, and what they are. */
const NOT_A_MAILER: Record<string, string> = {
  'config.ts': 'reads the environment',
  'file.ts': 'transport for tests',
  'index.ts': 'puts a transport and a mailer together',
  'provider.ts': 'the interface of a transport',
  'resend.ts': 'transport',
  'unconfigured.ts': 'refuses every call',
};

const read = (file: string): string => readFileSync(join(DIR, file), 'utf8');
const FILES = (readdirSync(DIR, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).sort();

async function produce(file: string): Promise<{ mails: MailMessage[]; uncalled: string[] }> {
  const mails: MailMessage[] = [];
  const { mailers, cases } = PRODUCE[file]!({ id: 'test', send: async (m) => { mails.push(m); } });
  const called = new Set<string>();
  const methods = new Set<string>();
  for (const m of mailers as Record<string, unknown>[]) {
    for (const [name, fn] of Object.entries(m)) {
      if (typeof fn !== 'function') continue;
      methods.add(name);
      m[name] = (...args: unknown[]) => { called.add(name); return fn.apply(m, args); };
    }
  }
  for (const c of cases) await c();
  expect(mails).toHaveLength(cases.length);
  return { mails, uncalled: [...methods].filter((n) => !called.has(n)) };
}

/** Every piece of prose in a file: strings and the fixed parts of templates that
 *  hold a letter and a space. Types and error messages are not mail. */
function prose(source: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isThrowStatement(n)) return;
    const fixed = ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n) ? n.text : '';
    if (/[\p{L}]/u.test(fixed) && /\s/.test(fixed)) out.push(fixed);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile('mailer.ts', source, ts.ScriptTarget.Latest, true));
  return out;
}

describe('every mail of the relay is English only', () => {
  it('knows every file in src/mail', () => {
    expect(FILES).toEqual([...Object.keys(PRODUCE), ...Object.keys(NOT_A_MAILER)].sort());
  });

  it('the files said to write no mail do not hand one to a transport', () => {
    // `.send(` or a subject is what a mailer has. resend.ts passes a subject on.
    for (const f of Object.keys(NOT_A_MAILER)) {
      const code = ts.transpile(read(f), { removeComments: true, target: ts.ScriptTarget.ESNext });
      expect(code, f).not.toMatch(/\.send\(|subject:(?! message\.subject)/);
    }
  });

  for (const file of Object.keys(PRODUCE)) {
    it(`${file}: every mail is produced, and is English`, async () => {
      const { mails, uncalled } = await produce(file);
      expect(uncalled, 'methods without a case').toEqual([]);
      const all = mails.map((m) => `${m.subject}\n${m.text}`).join('\n');
      expect(prose(read(file)).filter((s) => !all.includes(s)), 'sentences no case produces').toEqual([]);
      for (const m of mails) {
        expect(englishProblems(m.subject), `subject: ${m.subject}`).toEqual([]);
        expect(englishProblems(m.text), `text under: ${m.subject}`).toEqual([]);
      }
    });
  }
});
