// NR-383 — a payment notice whose first handling failed is handled when the
// provider sends it again, and takes effect exactly once.
//
// Every case runs for both providers (Creem is the one in use, Paddle goes
// through the same pipeline), through the wiring production uses
// (`billingWebhookDeps`), over a database FILE. The failures are real ones: a
// trigger in that file refuses the write, so what is under test is what SQLite
// really kept, not what a stand-in says it kept.
//
// A test database gets one table production does not have, `effect_log`: a
// trigger adds a line for every write of an effect. A write that was undone
// leaves no line, so the number of lines is the number of times a notice took
// effect.

import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveKey } from '../src/auth/crypto';
import { BillingService } from '../src/billing/billing-service';
import { signCreemPayload } from '../src/billing/creem/signature';
import { signPaddlePayload } from '../src/billing/paddle/signature';
import { handlePaddleWebhook, type BillingWebhookDeps, type WebhookResponse } from '../src/billing/paddle/webhook-handler';
import { billingWebhookDeps } from '../src/bootstrap-billing-deps';
import { loadConfig } from '../src/config';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { CREEM_WEBHOOK_PATH, PADDLE_WEBHOOK_PATH } from '../src/http/paddle-routes';
import { makeHttpHandler } from '../src/http/router';
import { makeResolveUserId } from '../src/http/account-auth';
import { makeAuthService } from '../src/auth/auth-service';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

const DEPLOY_SECRET = 'test-secret-32-bytes-or-more-xx-billing-resend';
const SECRET = 'whsec_TESTONLY_not_a_real_secret';
const NOW_MS = Date.parse('2026-08-01T12:00:00.000Z');
const T0 = Date.parse('2026-08-01T10:00:00.000Z');
const PRO = 'price_pro_test';
const MAX = 'price_max_test';

type Provider = 'creem' | 'paddle';
type Kind = 'subscription' | 'purchase' | 'refund';

// Real files on a disk other people use too: slow is not wrong.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let templates: string;
let dir: string;
let open: DbConnection[] = [];
/** One empty database, made once by the production code; every case starts from a
 *  copy, because creating the tables is most of the disk work of a case. */
beforeAll(() => {
  templates = mkdtempSync(join(tmpdir(), 'fm-billing-template-'));
  createDbConnection({ dbPath: join(templates, 'empty.db'), encryptionKey: deriveKey(DEPLOY_SECRET) }).close();
});
afterAll(() => rmSync(templates, { recursive: true, force: true }));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fm-billing-resend-'));
  open = [];
});
afterEach(() => {
  for (const db of open) {
    try { db.close(); } catch { /* closed by the case itself */ }
  }
  rmSync(dir, { recursive: true, force: true });
});

const config = loadConfig({
  mode: 'saas',
  secret: DEPLOY_SECRET,
  dbPath: ':memory:',
  trustedProxies: [],
  paddle: { enabled: true, webhookSecret: SECRET, toleranceSec: 5, priceTiers: { [PRO]: 'pro', [MAX]: 'max' } },
  creem: { enabled: true, webhookSecret: SECRET, productTiers: { [PRO]: 'pro', [MAX]: 'max' } },
});

interface World { db: DbConnection; deps: BillingWebhookDeps; provider: Provider; at: { ms: number } }

/** One relay on the database file [name]: its own connection, its own deps. */
function relay(provider: Provider, name = 'relay.db'): World {
  if (!existsSync(join(dir, name))) copyFileSync(join(templates, 'empty.db'), join(dir, name));
  const db = createDbConnection({ dbPath: join(dir, name), encryptionKey: deriveKey(DEPLOY_SECRET) });
  open.push(db);
  db.raw.exec('PRAGMA synchronous = OFF'); // no power failure is under test
  const at = { ms: NOW_MS };
  const now = (): number => at.ms;
  const billing = new BillingService({
    settings: db.settings, users: db.users, usage: db.usage, billing: db.billing, unlockAll: false, now,
  });
  const { paddle } = billingWebhookDeps({ config, db, billing, now });
  const deps = provider === 'creem' ? paddle?.creemWebhook : paddle?.webhook;
  if (!deps) throw new Error(`no ${provider} intake in this config`);
  return { db, deps, provider, at };
}

function world(provider: Provider): World {
  const w = relay(provider);
  w.db.users.insert({ id: 'u1', display_name: 'U1', plan: 'free' });
  w.db.raw.exec(`
    CREATE TABLE effect_log (what TEXT NOT NULL);
    CREATE TRIGGER log_sub_i AFTER INSERT ON paddle_subscriptions BEGIN INSERT INTO effect_log VALUES ('subscription'); END;
    CREATE TRIGGER log_sub_u AFTER UPDATE ON paddle_subscriptions BEGIN INSERT INTO effect_log VALUES ('subscription'); END;
    CREATE TRIGGER log_buy_i AFTER INSERT ON one_time_purchases BEGIN INSERT INTO effect_log VALUES ('purchase'); END;
    CREATE TRIGGER log_buy_u AFTER UPDATE OF state ON one_time_purchases BEGIN INSERT INTO effect_log VALUES ('refund'); END;
  `);
  return w;
}

interface SubscriptionNotice { id: string; atMs: number; price?: string; status?: string; user?: string | null }

/** The bytes the provider would send, in its own shape. */
function subscriptionBody(provider: Provider, n: SubscriptionNotice): string {
  const price = n.price ?? PRO;
  const status = n.status ?? 'active';
  const claim = n.user === null ? {} : { flowmic_user_id: n.user ?? 'u1' };
  if (provider === 'creem') {
    return JSON.stringify({
      id: n.id, eventType: 'subscription.update', created_at: n.atMs,
      object: {
        id: 'sub_1', object: 'subscription', status, customer: { id: 'cust_1' },
        product: { id: price, billing_period: 'every-month' },
        current_period_end_date: '2026-09-01T10:00:00.000Z', created_at: '2026-08-01T10:00:00.000Z',
        canceled_at: status === 'canceled' ? new Date(n.atMs).toISOString() : null, metadata: claim,
      },
    });
  }
  return JSON.stringify({
    event_id: n.id, event_type: 'subscription.updated', occurred_at: new Date(n.atMs).toISOString(), notification_id: `ntf_${n.id}`,
    data: {
      id: 'sub_1', status, customer_id: 'ctm_1', items: [{ price: { id: price } }],
      billing_cycle: { interval: 'month', frequency: 1 },
      current_billing_period: { starts_at: '2026-08-01T10:00:00.000Z', ends_at: '2026-09-01T10:00:00.000Z' },
      canceled_at: status === 'canceled' ? new Date(n.atMs).toISOString() : null, custom_data: claim,
    },
  });
}

function bodyOf(provider: Provider, kind: Kind, id: string): string {
  if (kind === 'subscription') return subscriptionBody(provider, { id, atMs: T0 });
  if (provider === 'creem') {
    return JSON.stringify(kind === 'purchase'
      ? {
          id, eventType: 'checkout.completed', created_at: T0,
          object: {
            id: 'ch_1', order: { id: 'ord_1', product: 'prod_setup', amount: 20000, currency: 'USD', status: 'paid' },
            product: { id: 'prod_setup' }, customer: { id: 'cust_1' }, metadata: { flowmic_user_id: 'u1' },
          },
        }
      : { id, eventType: 'refund.created', created_at: T0 + 1000, object: { id: 'ref_1', status: 'succeeded', order: 'ord_1' } });
  }
  return JSON.stringify(kind === 'purchase'
    ? {
        event_id: id, event_type: 'transaction.completed', occurred_at: new Date(T0).toISOString(), notification_id: `ntf_${id}`,
        data: {
          id: 'ord_1', status: 'completed', subscription_id: null, customer_id: 'ctm_1', currency_code: 'USD',
          items: [{ price: { product_id: 'pro_setup' } }], details: { totals: { grand_total: '20000' } },
          custom_data: { flowmic_user_id: 'u1' },
        },
      }
    : {
        event_id: id, event_type: 'adjustment.updated', occurred_at: new Date(T0 + 1000).toISOString(), notification_id: `ntf_${id}`,
        data: { id: 'adj_1', action: 'refund', status: 'approved', transaction_id: 'ord_1' },
      });
}

function send(w: World, body: string): WebhookResponse {
  const ts = Math.floor(w.at.ms / 1000);
  const signature = w.provider === 'creem' ? signCreemPayload(body, SECRET) : `ts=${ts};h1=${signPaddlePayload(body, ts, SECRET)}`;
  return handlePaddleWebhook(w.deps, { rawBody: body, signature });
}

const outcomeOf = (db: DbConnection, id: string): string | undefined =>
  (db.raw.prepare('SELECT outcome FROM billing_events WHERE event_id = ?').get(id) as { outcome: string } | undefined)?.outcome;
const times = (db: DbConnection, what: Kind): number =>
  Number((db.raw.prepare('SELECT COUNT(*) AS n FROM effect_log WHERE what = ?').get(what) as { n: number }).n);

/** What the notice is for, as the product reads it. */
function inEffect(db: DbConnection, kind: Kind): boolean {
  if (kind === 'subscription') return db.billing.getSubscription('sub_1')?.tier === 'pro' && db.users.findById('u1')?.plan === 'pro';
  const state = db.billing.getOneTimePurchase('ord_1')?.state;
  return kind === 'purchase' ? state === 'paid' : state === 'refunded';
}

/** Make the file refuse one write until the returned function is called. */
function refuse(db: DbConnection, on: string): () => void {
  db.raw.exec(`CREATE TRIGGER refuse_write BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END;`);
  return () => db.raw.exec('DROP TRIGGER refuse_write;');
}

/** Every place where the handling of a notice can fail once it is on record. */
const FAILURES: ReadonlyArray<{ kind: Kind; where: string; on: string }> = [
  { kind: 'subscription', where: 'the subscription row', on: 'INSERT ON paddle_subscriptions' },
  { kind: 'subscription', where: 'the plan on the account, after the subscription row', on: 'UPDATE OF plan ON users' },
  { kind: 'subscription', where: 'the verdict, after everything else', on: 'UPDATE OF outcome ON billing_events' },
  { kind: 'purchase', where: 'the purchase row', on: 'INSERT ON one_time_purchases' },
  { kind: 'purchase', where: 'the verdict, after everything else', on: 'UPDATE OF outcome ON billing_events' },
  { kind: 'refund', where: 'the refund on the purchase row', on: 'UPDATE OF state ON one_time_purchases' },
  { kind: 'refund', where: 'the verdict, after everything else', on: 'UPDATE OF outcome ON billing_events' },
];

describe.each<Provider>(['creem', 'paddle'])('%s: a notice sent again', (provider) => {
  /** A world in which a [kind] notice has something to act on. */
  function ready(kind: Kind): World {
    const w = world(provider);
    if (kind === 'refund') expect(send(w, bodyOf(provider, 'purchase', 'evt_bought')).body).toMatchObject({ outcome: 'applied' });
    return w;
  }

  it.each(FAILURES)('$kind: a failure at $where leaves nothing, and the resend takes effect once', ({ kind, on }) => {
    const w = ready(kind);
    const body = bodyOf(provider, kind, 'evt_x');

    const repair = refuse(w.db, on);
    expect(() => send(w, body)).toThrow('refused by the test');
    // Nothing of it was kept, and it is on record as not finished.
    expect(inEffect(w.db, kind)).toBe(false);
    expect(times(w.db, kind)).toBe(0);
    expect(outcomeOf(w.db, 'evt_x')).toBe('pending');
    // Still failing: still nothing, still an error to the provider.
    expect(() => send(w, body)).toThrow('refused by the test');
    repair();

    expect(send(w, body)).toEqual({ status: 200, body: { ok: true, duplicate: false, outcome: 'applied' } });
    expect(inEffect(w.db, kind)).toBe(true);
    expect(times(w.db, kind)).toBe(1);
    expect(outcomeOf(w.db, 'evt_x')).toBe('applied');

    // And from here on it is a duplicate like any other.
    expect(send(w, body)).toEqual({ status: 200, body: { ok: true, duplicate: true } });
    expect(times(w.db, kind)).toBe(1);
  });

  it.each<Kind>(['subscription', 'purchase', 'refund'])('%s: applied the first time, a resend changes nothing', (kind) => {
    const w = ready(kind);
    const body = bodyOf(provider, kind, 'evt_x');
    expect(send(w, body).body).toMatchObject({ duplicate: false, outcome: 'applied' });
    for (let i = 0; i < 3; i += 1) expect(send(w, body).body).toEqual({ ok: true, duplicate: true });
    expect(times(w.db, kind)).toBe(1);
    expect(inEffect(w.db, kind)).toBe(true);
  });

  it.each<Kind>(['subscription', 'purchase', 'refund'])('%s: a process that ends at any point leaves a file the next one can finish', (kind) => {
    const w = ready(kind);
    const body = bodyOf(provider, kind, 'evt_x');
    // The file as it is on disk at one moment, with its journal, is what the next
    // process would find if this one ended there.
    const images: string[] = [];
    const image = (): void => {
      const name = `image-${images.length}.db`;
      for (const ext of ['', '-wal']) {
        const from = join(dir, `relay.db${ext}`);
        if (existsSync(from)) copyFileSync(from, join(dir, `${name}${ext}`));
      }
      images.push(name);
    };
    const { repo, transact } = w.deps;
    const watched: BillingWebhookDeps = {
      ...w.deps,
      transact: (run) => { image(); const out = transact(run); image(); return out; },
      repo: {
        ...repo,
        upsertSubscription: (row) => { repo.upsertSubscription(row); image(); },
        recordOneTimePurchase: (row) => { const out = repo.recordOneTimePurchase(row); image(); return out; },
        confirmOneTimeRefund: (...a) => { const out = repo.confirmOneTimeRefund(...a); image(); return out; },
        finishEvent: (...a) => { repo.finishEvent(...a); image(); },
      },
    };
    send({ ...w, deps: watched }, body);
    // before the effect · after the effect · after the verdict · after the commit
    expect(images).toHaveLength(4);

    const seen = images.map((name) => {
      const next = relay(provider, name);
      const before = { outcome: outcomeOf(next.db, 'evt_x'), inEffect: inEffect(next.db, kind) };
      const answer = send(next, body).body.duplicate;
      return { ...before, answer, after: inEffect(next.db, kind), effects: times(next.db, kind) };
    });
    const unfinished = { outcome: 'pending', inEffect: false, answer: false, after: true, effects: 1 };
    const finished = { outcome: 'applied', inEffect: true, answer: true, after: true, effects: 1 };
    expect(seen).toEqual([unfinished, unfinished, unfinished, finished]);
  });

  it('two deliveries at the same moment, on two connections: one takes effect', () => {
    const w = world(provider);
    const other = relay(provider);
    const body = bodyOf(provider, 'subscription', 'evt_x');

    // The other one runs completely after this one put the notice on record and
    // before it took the write lock.
    const { transact } = w.deps;
    let inTheGap: WebhookResponse | undefined;
    const slow: BillingWebhookDeps = { ...w.deps, transact: (run) => { inTheGap = send(other, body); return transact(run); } };
    expect(send({ ...w, deps: slow }, body).body).toEqual({ ok: true, duplicate: true });
    expect(inTheGap?.body).toMatchObject({ duplicate: false, outcome: 'applied' });
    expect(times(w.db, 'subscription')).toBe(1);
  });

  it('a delivery that meets another one in the middle of its writes fails, and its resend is a duplicate', () => {
    const w = world(provider);
    const other = relay(provider);
    // It would wait for the lock first; nobody can release it while it waits here.
    other.db.raw.exec('PRAGMA busy_timeout = 0');
    const body = bodyOf(provider, 'subscription', 'evt_x');
    const { repo } = w.deps;
    let meeting = 0;
    const busy: BillingWebhookDeps = {
      ...w.deps,
      repo: {
        ...repo,
        upsertSubscription: (row) => {
          repo.upsertSubscription(row);
          meeting += 1;
          expect(() => send(other, body)).toThrow(/locked|busy/i);
        },
      },
    };
    expect(send({ ...w, deps: busy }, body).body).toMatchObject({ outcome: 'applied' });
    expect(meeting).toBe(1);
    expect(send(other, body).body).toEqual({ ok: true, duplicate: true });
    expect(times(w.db, 'subscription')).toBe(1);
  });

  it('a resend that comes after a newer notice does not overwrite it', () => {
    const w = world(provider);
    const old = subscriptionBody(provider, { id: 'evt_old', atMs: T0, price: PRO });
    const repair = refuse(w.db, 'INSERT ON paddle_subscriptions');
    expect(() => send(w, old)).toThrow();
    repair();
    expect(send(w, subscriptionBody(provider, { id: 'evt_new', atMs: T0 + 60_000, price: MAX })).body).toMatchObject({ outcome: 'applied' });

    expect(send(w, old).body).toMatchObject({ duplicate: false, outcome: 'stale' });
    expect(w.db.billing.getSubscription('sub_1')?.tier).toBe('max');
    expect(w.db.users.findById('u1')?.plan).toBe('max');
    expect(times(w.db, 'subscription')).toBe(1);
  });

  it('two notices with the same stamp count in the order they first arrived, not in the order they succeeded', () => {
    const w = world(provider);
    const active = subscriptionBody(provider, { id: 'evt_z_active', atMs: T0, status: 'active' });
    const canceled = subscriptionBody(provider, { id: 'evt_a_canceled', atMs: T0, status: 'canceled' });
    const repair = refuse(w.db, 'INSERT ON paddle_subscriptions');
    expect(() => send(w, active)).toThrow();
    repair();
    // The same millisecond on our clock too: only the order of the rows tells.
    expect(send(w, canceled).body).toMatchObject({ outcome: 'applied' });
    w.at.ms += 3_600_000;
    expect(send(w, active).body).toMatchObject({ duplicate: false, outcome: 'stale' });
    expect(w.db.billing.getSubscription('sub_1')?.status).toBe('canceled');

    // The other way round it is applied: the later arrival is the resend itself.
    const v = relay(provider, 'second.db');
    v.db.users.insert({ id: 'u1', display_name: 'U1', plan: 'free' });
    expect(send(v, active).body).toMatchObject({ outcome: 'applied' });
    const mend = refuse(v.db, 'UPDATE ON paddle_subscriptions');
    expect(() => send(v, canceled)).toThrow();
    mend();
    expect(send(v, canceled).body).toMatchObject({ duplicate: false, outcome: 'applied' });
    expect(v.db.billing.getSubscription('sub_1')?.status).toBe('canceled');
  });

  it('and our own clock may step back in between', () => {
    const w = world(provider);
    expect(send(w, subscriptionBody(provider, { id: 'evt_active', atMs: T0, status: 'active' })).body).toMatchObject({ outcome: 'applied' });
    w.at.ms -= 2_000;
    expect(send(w, subscriptionBody(provider, { id: 'evt_canceled', atMs: T0, status: 'canceled' })).body).toMatchObject({ outcome: 'applied' });
    expect(w.db.billing.getSubscription('sub_1')?.status).toBe('canceled');
  });

  it('a verdict is written once: a second one fails and takes what was written with it back', () => {
    const w = world(provider);
    send(w, bodyOf(provider, 'subscription', 'evt_x'));
    expect(() => w.db.transact(() => {
      w.db.users.setPlan('u1', 'max');
      w.db.billing.finishEvent('evt_x', { outcome: 'stale' });
    })).toThrow(/no unfinished claim/);
    expect(outcomeOf(w.db, 'evt_x')).toBe('applied');
    expect(w.db.users.findById('u1')?.plan).toBe('pro');
  });

  it('a row an earlier build left half done, effect written and verdict missing, is finished without a second purchase', () => {
    const w = world(provider);
    const body = bodyOf(provider, 'purchase', 'evt_x');
    send(w, body);
    w.db.raw.exec("UPDATE billing_events SET outcome = 'pending', detail = NULL, user_id = NULL WHERE event_id = 'evt_x'");
    expect(send(w, body).body).toMatchObject({ duplicate: false, outcome: 'applied' });
    expect(times(w.db, 'purchase')).toBe(1);
    expect(outcomeOf(w.db, 'evt_x')).toBe('applied');
  });

  it('a notice we could not attribute stays a duplicate when it is sent again', () => {
    // Handled, with a verdict that asks for a person: not a failure.
    const w = world(provider);
    const body = subscriptionBody(provider, { id: 'evt_x', atMs: T0, user: null });
    expect(send(w, body).body).toMatchObject({ outcome: 'unmapped' });
    expect(send(w, body).body).toEqual({ ok: true, duplicate: true });
  });

  it('a replica refuses the notice before it is read, and records nothing', async () => {
    const w = world(provider);
    const post = async (writerUrl: string | null): Promise<number> => {
      const handler = makeHttpHandler({
        config,
        billing: new BillingService({ settings: w.db.settings, users: w.db.users, usage: w.db.usage, billing: w.db.billing, unlockAll: false }),
        version: 'test',
        resolveUserId: makeResolveUserId({
          mode: 'saas', standaloneUserId: 'default',
          account: makeAuthService({ users: w.db.users, jwtSecret: Buffer.from(DEPLOY_SECRET, 'utf8') }),
        }),
        ...(writerUrl === null ? {} : { nodes: { writerUrl } as never }),
        paddle: provider === 'creem' ? { creemWebhook: w.deps } : { webhook: w.deps },
      });
      const body = bodyOf(provider, 'subscription', 'evt_x');
      const ts = Math.floor(NOW_MS / 1000);
      const req = Object.assign(Readable.from([Buffer.from(body, 'utf8')]), {
        method: 'POST',
        url: provider === 'creem' ? CREEM_WEBHOOK_PATH : PADDLE_WEBHOOK_PATH,
        headers: { [w.deps.adapter.signatureHeader]: provider === 'creem' ? signCreemPayload(body, SECRET) : `ts=${ts};h1=${signPaddlePayload(body, ts, SECRET)}` },
        socket: { remoteAddress: '203.0.113.9' },
      });
      return await new Promise<number>((resolve) => {
        let status = 0;
        const res = {
          headersSent: false, setHeader: () => undefined,
          writeHead: (s: number) => { status = s; return res; },
          end: () => { resolve(status); return res; },
        };
        handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      });
    };
    expect(await post('https://writer.example')).toBe(421);
    expect(outcomeOf(w.db, 'evt_x')).toBeUndefined();
    // Control: the same bytes on the writer are taken.
    expect(await post(null)).toBe(200);
    expect(outcomeOf(w.db, 'evt_x')).toBe('applied');
  });
});

describe('the transaction itself', () => {
  it('holds the write lock from its first line, before anything is written', () => {
    const { db } = world('creem');
    const other = relay('creem').db;
    other.raw.exec('PRAGMA busy_timeout = 0');
    const write = (): unknown => other.raw.exec("UPDATE users SET display_name = 'other' WHERE id = 'u1'");
    db.transact(() => { expect(write).toThrow(/locked|busy/i); });
    write(); // control: the same write goes through afterwards
    expect(db.users.findById('u1')?.display_name).toBe('other');
  });

  it('refuses a body that returns a promise, by type and when it runs, and keeps nothing of it', async () => {
    const { db } = world('creem');
    const work = async (): Promise<void> => {
      db.users.setPlan('u1', 'max');
      await Promise.resolve();
      throw new Error('later');
    };
    // @ts-expect-error a body that returns a promise is not accepted
    expect(() => db.transact(work)).toThrow(/must be synchronous/);
    expect(db.users.findById('u1')?.plan).toBe('free');
    // Nothing is left open: a second BEGIN would throw. (`isTransaction` does not exist in the Node of production.)
    db.raw.exec('BEGIN'); db.raw.exec('ROLLBACK');
    await new Promise((r) => setImmediate(r)); // its late failure reaches nobody
  });
});

describe('a commit that fails', () => {
  it('leaves no transaction open: nothing written later joins it', () => {
    const w = world('creem');
    const { db } = w;
    // A constraint checked only at COMMIT is the one failure of COMMIT itself that
    // can be provoked at will; SQLite then leaves the transaction open.
    expect(() => db.transact(() => {
      db.raw.exec('PRAGMA defer_foreign_keys = ON');
      db.raw.exec("INSERT INTO user_settings (user_id, key, value, updated_at) VALUES ('nobody', 'k', 'v', 'now')");
    })).toThrow(/FOREIGN KEY/);
    // The next notice opens a transaction of its own, and another connection sees it.
    expect(send(w, bodyOf('creem', 'subscription', 'evt_x')).body).toMatchObject({ outcome: 'applied' });
    expect(outcomeOf(relay('creem').db, 'evt_x')).toBe('applied');
  });
});
