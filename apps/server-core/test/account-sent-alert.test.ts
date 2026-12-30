// The line for the people who run the relay when one account has sent more than 15,000
// tokens to our model for every minute of its plan in its cycle.
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveKey } from '../src/auth/crypto';
import { makeAccountSentAlert } from '../src/billing/account-sent-alert';
import { BillingService } from '../src/billing/billing-service';
import { makeUsageTracker, type UsageTracker } from '../src/billing/usage-tracker';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { trialPayer } from '../src/bootstrap-web-room-deps';
import { loadConfig } from '../src/config';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import type { PaddleSubRow } from '../src/db/repos/billing.repo';
import { wireNodeRuntime } from '../src/node/node-runtime';
import { compose, logged, rpc, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const FIRST = Date.parse('2027-01-01T00:00:00.000Z');
const DAY = 86_400_000;
const OURS = { is_byok: false };
const LONG = 60_000;

let dir = '';
let db: DbConnection | undefined;
let relay: BootstrapHandle | undefined;
let rig: TrialRig | undefined;
let lines: string[] = [];
let now = FIRST;

afterEach(async () => {
  db?.close(); db = undefined;
  await relay?.close(); relay = undefined;
  await rig?.close(); rig = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
  vi.unstubAllEnvs(); vi.restoreAllMocks();
});

const WORDS = 'an account sent more tokens to the model in its cycle';
/** What the line says, without its words. */
const said = (): Record<string, unknown>[] => lines
  .filter((l) => l.includes(`WARN ${WORDS}`))
  .map((l) => JSON.parse(l.slice(l.indexOf('{'))) as Record<string, unknown>);

/** The production meter and billing on one database file; called again it is a relay that restarted. */
function meter(env?: Record<string, string>): { tracker: UsageTracker; billing: BillingService; d: DbConnection } {
  db?.close();
  if (!dir) { dir = mkdtempSync(join(tmpdir(), 'sent-alert-')); now = FIRST; }
  lines = logged();
  const d = createDbConnection({ dbPath: join(dir, 'a.db'), encryptionKey: deriveKey('account-sent-alert-secret-32-bytes'), now: () => now });
  db = d;
  const payer = env ? trialPayer({ mode: 'saas', demoPayerUserId: 'u-pays' }, d.users, env) : undefined;
  const billing = new BillingService({
    settings: d.settings, users: d.users, usage: d.usage, billing: d.billing, unlockAll: false, now: () => now,
    ...(payer ? { trialPayer: payer } : {}),
  });
  const tracker = makeUsageTracker(d.usage, {
    mode: 'saas', now: () => now, periodKeyFor: (u, at) => billing.usagePeriodKey(u, at), operations: d.usageEffects,
    noteTokensSent: makeAccountSentAlert((u) => billing.effectiveLimits(u)),
  });
  return { tracker, billing, d };
}
function account(id: string, tier?: 'pro' | 'max'): void {
  db!.users.insert({ id, plan: 'free', email: `${id}@somebody.example` });
  db!.raw.prepare('UPDATE users SET created_at=? WHERE id=?').run(new Date(FIRST).toISOString(), id);
  if (tier) buy(id, tier);
}
function buy(user_id: string, tier: 'pro' | 'max'): void {
  const at = new Date(FIRST).toISOString();
  const row: PaddleSubRow = {
    user_id, subscription_id: `s-${user_id}`, provider: 'paddle', customer_id: 'c', status: 'active', tier, price_id: 'p', cycle: 'monthly',
    current_period_end: new Date(FIRST + 31 * DAY).toISOString(), canceled_at: null, scheduled_change_action: null, scheduled_change_at: null,
    next_billed_at: null, contract_concluded_at: null, last_event_id: 'e', last_occurred_at: at, created_at: at, updated_at: at,
  };
  db!.billing.upsertSubscription(row);
}

describe('one account, one cycle', () => {
  it.each([
    ['free', undefined, 1_800_000, 30_000_000],
    ['pro', 'pro', 18_000_000, 300_000_000],
    ['max', 'max', 54_000_000, 900_000_000],
  ] as const)('%s: nothing at its number, and one line for the first token above it', (_what, tier, alert_at, ceiling) => {
    const { tracker } = meter();
    account('u-1', tier);
    tracker.recordLlmUsage('u-1', OURS, alert_at - 10, 5, {});
    tracker.recordLlmUsage('u-1', OURS, 10, 5, {});
    expect(said()).toEqual([]);
    tracker.recordLlmUsage('u-1', OURS, 1, 5, {});
    expect(said()).toEqual([{ user_id: 'u-1', cycle: expect.stringMatching(/^2027-01-/), alert_at, tokens_sent: alert_at + 1, ceiling }]);
    tracker.recordLlmUsage('u-1', OURS, alert_at, 5, {});
    expect(said()).toHaveLength(1);
  });

  it('a marked account has max\'s number; a call that jumps far over it gives the line too', () => {
    const { tracker, d } = meter();
    account('u-1');
    d.users.setPermanentFree('u-1', true);
    tracker.recordLlmUsage('u-1', OURS, 54_000_000, 0, {});
    expect(said()).toEqual([]);
    tracker.recordLlmUsage('u-1', OURS, 900_000, 0, {});
    expect(said()).toMatchObject([{ alert_at: 54_000_000, tokens_sent: 54_900_000, ceiling: 900_000_000 }]);
  });

  it('🔴 not again after a restart in the same cycle; again in the next one', () => {
    meter();
    account('u-1');
    meter().tracker.recordLlmUsage('u-1', OURS, 1_800_001, 0, {});
    expect(said()).toHaveLength(1);
    meter().tracker.recordLlmUsage('u-1', OURS, 500_000, 0, {});
    expect(said()).toEqual([]);
    now = FIRST + 32 * DAY;
    const { tracker } = meter();
    tracker.recordLlmUsage('u-1', OURS, 1_800_000, 0, {});
    expect(said()).toEqual([]);
    tracker.recordLlmUsage('u-1', OURS, 1, 0, {});
    expect(said()).toMatchObject([{ cycle: expect.stringMatching(/^2027-02-/), tokens_sent: 1_800_001 }]);
  });

  it('only what we pay for and only what was sent; each account for itself; numbers and the id, nothing else', () => {
    const { tracker } = meter();
    account('u-1'); account('u-2');
    tracker.recordLlmUsage('u-1', { is_byok: true }, 9_000_000, 0, {});
    tracker.recordLlmUsage('u-1', OURS, 1_000_000, 1_700_000, {});
    tracker.recordLlmUsage('u-2', OURS, 1_000_000, 0, {});
    expect(said()).toEqual([]);
    tracker.recordLlmUsage('u-2', OURS, 1_000_000, 0, {});
    expect(said().map((l) => l.user_id)).toEqual(['u-2']);
    expect(Object.keys(said()[0]!).sort()).toEqual(['alert_at', 'ceiling', 'cycle', 'tokens_sent', 'user_id']);
    expect(lines.filter((l) => l.includes('somebody.example'))).toEqual([]);
  });

  it('a larger plan in the middle of the cycle: a second line, for the larger number', () => {
    const { tracker } = meter();
    account('u-1');
    tracker.recordLlmUsage('u-1', OURS, 2_000_000, 0, {});
    buy('u-1', 'pro');
    tracker.recordLlmUsage('u-1', OURS, 15_000_000, 0, {});
    const cycles = said();
    tracker.recordLlmUsage('u-1', OURS, 18_000_001, 0, {});
    expect(cycles.map((l) => l.alert_at)).toEqual([1_800_000]);
    expect(said().map((l) => l.alert_at)).toEqual([1_800_000, 18_000_000]);
  });

  it('the account that pays for the website trial: 15,000 for each of its raised minutes', () => {
    const env = { FLOWMIC_WEB_ANON_ENABLED: '1', FLOWMIC_WEB_ANON_DAILY_MINUTES: '200' };
    const { tracker, billing } = meter(env);
    account('u-pays');
    expect(billing.effectiveLimits('u-pays').stt_minutes).toBe(12_400);
    tracker.recordLlmUsage('u-pays', OURS, 186_000_000, 0, {});
    expect(said()).toEqual([]);
    tracker.recordLlmUsage('u-pays', OURS, 1, 0, {});
    expect(said()).toMatchObject([{ user_id: 'u-pays', alert_at: 186_000_000 }]);
  });

  it('an error while comparing is one line and no more: the tokens are counted', () => {
    meter();
    account('u-1');
    const tracker = makeUsageTracker(db!.usage, {
      mode: 'saas', now: () => now, periodKeyFor: () => '2027-01-01', operations: db!.usageEffects,
      noteTokensSent: makeAccountSentAlert(() => { throw new Error('what somebody said'); }),
    });
    expect(() => tracker.recordLlmUsage('u-1', OURS, 2_000_000, 7, {})).not.toThrow();
    expect(db!.usage.get('u-1', '2027-01-01')).toMatchObject({ llm_tokens_in: 2_000_000, llm_tokens_out: 7 });
    expect(lines.filter((l) => l.includes('ERROR tokens sent by one account'))).toHaveLength(1);
    expect(lines.filter((l) => l.includes('what somebody said'))).toEqual([]);
  });
});

describe('the relay', () => {
  it('says it for the call that goes over, and that call is answered', async () => {
    rig = await startTrialRig({});
    const { db: d, billing } = rig.handle;
    d.users.insert({ id: 'u-own', plan: 'free' });
    const pc = await rig.connect({ jwt: rig.jwtFor('u-own') });
    const reg = await rpc(pc, 'pc:register', { device_name: 'Desk', client_instance_id: 'inst-ordinary0123' });
    const phone = await rig.connect({});
    await rpc(phone, 'mobile:pair', { short_code: reg.short_code, pcid: reg.pcid, mobile_name: 'Phone' });
    d.usage.increment('u-own', billing.usagePeriodKey('u-own'), { llm_tokens_in: 1_800_000 - 50 });
    lines = logged();
    expect((await compose(phone, { source_text: 'we meet this afternoon.' })).kind).toBe('done');
    expect(said()).toEqual([]);
    expect((await compose(phone, { source_text: 'we meet this afternoon.' })).kind).toBe('done');
    expect(said()).toMatchObject([{ user_id: 'u-own', tokens_sent: 1_800_050 }]);
  }, LONG);

  it('🔴 what the second server forwards is written by the first, and the line is the first one\'s; once, also when it is sent twice', async () => {
    vi.stubEnv('FLOWMIC_NODE_ID', 'srvny');
    vi.stubEnv('FLOWMIC_NODE_ROLE', 'writer');
    vi.stubEnv('FLOWMIC_NODE_SHARED_SECRET', 'account-sent-alert-node-32-bytes');
    relay = await startServer(loadConfig({ mode: 'saas', secret: 'account-sent-alert-secret-32-byte', port: 0, dbPath: ':memory:', trustedProxies: [] }));
    relay.db.users.insert({ id: 'u-far', plan: 'free' });
    lines = logged();
    const forward = async (id: string, tokens_in: number): Promise<void> => {
      const res = await fetch(`http://127.0.0.1:${relay!.port}/api/node/forward`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-flowmic-node-secret': 'account-sent-alert-node-32-bytes', 'x-flowmic-node-id': 'srvjp' },
        body: JSON.stringify({ records: [{ id, kind: 'usage.llm', at: Date.now(), body: { kind: 'usage.llm', user_id: 'u-far', engine: OURS, tokens_in, tokens_out: 3 } }] }),
      });
      expect(res.status).toBe(200);
    };
    await forward('f-1', 1_800_000);
    expect(said()).toEqual([]);
    await forward('f-2', 1);
    await forward('f-2', 1);
    expect(said()).toMatchObject([{ user_id: 'u-far', tokens_sent: 1_800_001 }]);
  }, LONG);

  it('the second server itself writes nothing down and says nothing', () => {
    dir = mkdtempSync(join(tmpdir(), 'sent-alert-'));
    vi.stubEnv('FLOWMIC_NODE_ID', 'srvjp');
    vi.stubEnv('FLOWMIC_NODE_ROLE', 'replica');
    vi.stubEnv('FLOWMIC_NODE_WRITER_URL', 'https://writer.example');
    vi.stubEnv('FLOWMIC_NODE_SHARED_SECRET', 'account-sent-alert-node-32-bytes');
    vi.stubEnv('FLOWMIC_NODE_OUTBOX_PATH', join(dir, 'owed.jsonl'));
    db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('account-sent-alert-secret-32-bytes') });
    const noteTokensSent = vi.fn();
    const { usageTracker } = wireNodeRuntime({
      db, config: loadConfig({ mode: 'saas', secret: 'account-sent-alert-secret-32-byte', port: 0, dbPath: ':memory:', trustedProxies: [] }),
      log: { info: () => {}, warn: () => {}, error: () => {} }, periodKeyFor: () => '2027-01-01', noteTokensSent,
    });
    usageTracker.recordLlmUsage('u-far', OURS, 9_000_000, 0, {});
    expect(noteTokensSent).not.toHaveBeenCalled();
  });
});
