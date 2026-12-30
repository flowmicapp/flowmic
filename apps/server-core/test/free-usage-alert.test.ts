// The line for the people who run the relay when the free accounts together have used
// 5,000 speech minutes in a calendar month, and the one when they have sent 100,000,000
// tokens to the model. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { startServer, type BootstrapHandle } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { FREE_USAGE_ALERT_INTERVAL_MS } from '../src/billing/free-usage-alert';
import type { UsageEventInput } from '../src/db/repos/usage-events.repo';
import type { PaddleSubRow } from '../src/db/repos/billing.repo';
import { logged } from './helpers/trial-room-rig';

const MINUTE = 60_000;
const TRIAL_PAYER = 'u-website';
const PRO: Omit<PaddleSubRow, 'user_id' | 'last_occurred_at' | 'created_at' | 'updated_at'> = {
  subscription_id: 'sub-1', provider: 'paddle', customer_id: 'c', status: 'active', tier: 'pro',
  price_id: 'p', cycle: 'monthly', current_period_end: '2027-02-10T00:00:00.000Z', canceled_at: null, scheduled_change_action: null,
  scheduled_change_at: null, next_billed_at: null, contract_concluded_at: null, last_event_id: 'e',
};
let relay: BootstrapHandle | null = null;
let now = 0;
let hourly: (() => void)[] = [];
let lines: string[] = [];

afterEach(async () => { await relay?.close(); relay = null; vi.restoreAllMocks(); });

/** A real relay whose hourly timer the test holds. */
async function start(over: { mode?: 'saas' | 'standalone'; usageEventsEnabled?: boolean } = {}): Promise<BootstrapHandle> {
  hourly = [];
  lines = logged();
  relay = await startServer(loadConfig({
    mode: 'saas', secret: 'free-usage-alert-secret-32-bytes', port: 0, dbPath: ':memory:', trustedProxies: [],
    usageEventsEnabled: true, demoPayerUserId: TRIAL_PAYER, ...over,
  }), {
    now: () => now,
    setIntervalFn: (fn, ms) => { if (ms === FREE_USAGE_ALERT_INTERVAL_MS) hourly.push(fn); return fn; },
    clearIntervalFn: (fn) => { hourly = hourly.filter((f) => f !== fn); },
  });
  return relay;
}
const at = (iso: string): void => { now = Date.parse(iso); };
const tick = (): void => { for (const fn of hourly) fn(); };
const account = (id: string): void => { if (!relay!.db.users.findById(id)) relay!.db.users.insert({ id, plan: 'free' }); };
function spoke(user_id: string, minutes: number, more: Partial<UsageEventInput> = {}): void {
  account(user_id);
  relay!.db.usageEvents.append({ user_id, occurred_at: now, kind: 'stt', stt_ms: minutes * MINUTE, is_byok: false, outcome: 'ok', ...more });
}
function sent(user_id: string, tokens_in: number, more: Partial<UsageEventInput> = {}): void {
  account(user_id);
  relay!.db.usageEvents.append({ user_id, occurred_at: now, kind: 'llm', tokens_in, tokens_out: 10, is_byok: false, outcome: 'ok', ...more });
}
/** What the line says, without the words. */
const said = (line: 'reached' | 'sent' = 'reached'): Record<string, unknown>[] => lines
  .filter((l) => l.includes(`WARN free accounts together ${line}`))
  .map((l) => JSON.parse(l.slice(l.indexOf('{'))) as Record<string, unknown>);

describe('all free accounts together', () => {
  it('one line at 5,000 minutes and none below; once a month; the next month starts from nothing', async () => {
    at('2027-01-01T00:00:00.000Z');
    await start();
    expect(hourly).toHaveLength(1);
    spoke('u-a', 3_000); spoke('u-b', 1_999); spoke(TRIAL_PAYER, 0.5);
    tick();
    expect(said()).toEqual([]);
    at('2027-01-31T23:00:00.000Z');
    spoke(TRIAL_PAYER, 0.5);
    tick();
    expect(said()).toEqual([{ month: '2027-01', alert_at: 5_000, minutes: 5_000, accounts: 3, website_trial_minutes: 1 }]);
    spoke('u-a', 900);
    tick(); tick();
    expect(said()).toHaveLength(1);

    at('2027-02-01T00:00:00.000Z');
    spoke('u-a', 4_999);
    tick();
    expect(said()).toHaveLength(1);
    spoke('u-b', 1);
    tick();
    expect(said()[1]).toMatchObject({ month: '2027-02', minutes: 5_000, accounts: 2 });
    // Counts only: nobody can be told from the line.
    expect(lines.filter((l) => l.includes('free accounts together') && /u-a|u-b|u-website/.test(l))).toEqual([]);
  });

  it('what is not free speech at our cost is not in it', async () => {
    at('2027-01-10T00:00:00.000Z');
    const { db } = await start();
    spoke('u-paid', 6_000);
    const iso = new Date(now).toISOString();
    db.billing.upsertSubscription({ ...PRO, user_id: 'u-paid', last_occurred_at: iso, created_at: iso, updated_at: iso });
    spoke('u-a', 6_000, { is_byok: true });
    spoke('u-a', 6_000, { outcome: 'quota_refused' });
    spoke('u-a', 6_000, { kind: 'llm' });
    spoke('u-a', 6_000, { occurred_at: Date.parse('2026-12-31T23:59:59.999Z') });
    tick();
    expect(said()).toEqual([]);
    // An account that never has to pay is one of the free ones.
    account('u-exempt');
    db.users.setPermanentFree('u-exempt', true);
    spoke('u-exempt', 5_000);
    tick();
    expect(said()).toEqual([{ month: '2027-01', alert_at: 5_000, minutes: 5_000, accounts: 1, website_trial_minutes: 0 }]);
  });

  it('🔴 one line at 100,000,000 tokens sent and none below; once a month; the next month starts from nothing', async () => {
    at('2027-01-05T00:00:00.000Z');
    await start();
    sent('u-a', 60_000_000); sent('u-b', 39_000_000); sent(TRIAL_PAYER, 999_999);
    tick();
    expect(said('sent')).toEqual([]);
    sent(TRIAL_PAYER, 1);
    tick(); tick();
    expect(said('sent')).toEqual([{ month: '2027-01', alert_at: 100_000_000, tokens_sent: 100_000_000, accounts: 3, website_trial_tokens_sent: 1_000_000 }]);
    expect(said()).toEqual([]); // and it is not the line about the minutes
    at('2027-02-01T00:00:00.000Z');
    sent('u-a', 99_999_999);
    tick();
    expect(said('sent')).toHaveLength(1);
    sent('u-b', 1);
    tick();
    expect(said('sent')[1]).toMatchObject({ month: '2027-02', tokens_sent: 100_000_000, accounts: 2, website_trial_tokens_sent: 0 });
    expect(lines.filter((l) => l.includes('free accounts together') && /u-a|u-b|u-website/.test(l))).toEqual([]);
  });

  it('the two lines do not wait for each other, whichever comes first, and each counts its own accounts', async () => {
    at('2027-01-05T00:00:00.000Z');
    await start();
    spoke('u-a', 5_000);
    tick();
    expect([said().length, said('sent').length]).toEqual([1, 0]);
    sent('u-b', 100_000_000);
    tick();
    expect([said().length, said('sent').length]).toEqual([1, 1]);
    expect(said()[0]).toMatchObject({ accounts: 1 });
    expect(said('sent')[0]).toMatchObject({ accounts: 1 });
    at('2027-02-05T00:00:00.000Z');
    sent('u-b', 100_000_000);
    tick();
    spoke('u-a', 5_000);
    tick(); tick();
    expect([said().length, said('sent').length]).toEqual([2, 2]);
  });

  it('tokens that are not a free account\'s at our cost are not in it', async () => {
    at('2027-01-10T00:00:00.000Z');
    const { db } = await start();
    const iso = new Date(now).toISOString();
    account('u-paid');
    db.billing.upsertSubscription({ ...PRO, user_id: 'u-paid', last_occurred_at: iso, created_at: iso, updated_at: iso });
    sent('u-paid', 100_000_000);
    sent('u-a', 100_000_000, { is_byok: true });
    sent('u-a', 100_000_000, { outcome: 'quota_refused' });
    sent('u-a', 100_000_000, { kind: 'stt' });
    sent('u-a', 100_000_000, { occurred_at: Date.parse('2026-12-31T23:59:59.999Z') });
    sent('u-a', 99_999_999, { tokens_out: 5_000_000 }); // what was written is not added to it
    tick();
    expect(said('sent')).toEqual([]);
    sent('u-a', 1);
    tick();
    expect(said('sent')).toHaveLength(1);
  });

  it('refuses nobody', async () => {
    at('2027-01-10T00:00:00.000Z');
    const { billing, db } = await start();
    spoke('u-a', 9_000);
    tick();
    expect(said()).toHaveLength(1);
    expect(billing.getQuota('u-a').stt.used_min).toBe(0); // it reads the events and writes nothing
    expect(db.users.findById('u-a')).toMatchObject({ plan: 'free' });
  });
});

describe('where it cannot or need not be added up', () => {
  it('an error of the database is one line in the log and not the end of the relay', async () => {
    at('2027-01-10T00:00:00.000Z');
    const { db } = await start();
    spoke('u-a', 6_000);
    const broken = vi.spyOn(db.usageEvents, 'managedUseByAccount').mockImplementation(() => { throw new Error('database is locked'); });
    expect(tick).not.toThrow();
    expect(lines.filter((l) => l.includes('ERROR free usage'))).toHaveLength(1);
    broken.mockRestore();
    tick();
    expect(said()).toHaveLength(1); // nothing was lost by it
  });

  it('a relay that keeps no per-event usage says so when it starts; one on a person\'s own computer does nothing', async () => {
    at('2027-01-10T00:00:00.000Z');
    await start({ usageEventsEnabled: false });
    expect(hourly).toEqual([]);
    expect(lines.filter((l) => l.includes('free usage: not added up'))).toHaveLength(1);
    await relay!.close();
    vi.restoreAllMocks();
    await start({ mode: 'standalone' });
    expect(hourly).toEqual([]);
    expect(lines.filter((l) => l.includes('free usage'))).toEqual([]);
  });

  it('its timer ends with the relay', async () => {
    at('2027-01-10T00:00:00.000Z');
    await start();
    expect(hourly).toHaveLength(1);
    await relay!.close();
    relay = null;
    expect(hourly).toEqual([]);
  });
});
