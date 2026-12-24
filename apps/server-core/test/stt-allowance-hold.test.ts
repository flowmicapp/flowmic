// The seconds a recording holds until it is charged (engine/stt-session-allowance.ts).
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3 and §12.

import { describe, expect, it } from 'vitest';
import type { AudioSession } from '../src/stt/audio/session';
import { deriveKey } from '../src/auth/crypto';
import { IntegratorSessionCaps } from '../src/billing/integrator-session-caps';
import { createDbConnection } from '../src/db/connection';
import { SttAllowancePool } from '../src/billing/stt-allowance-pool';
import { reserveSessionAllowance } from '../src/engine/stt-session-allowance';

const PLAN_CAP = 600_000;

/** One account that pays, visitors with 120 seconds each, and what has been charged. */
function world(payerMs = 1_200_000) {
  const pool = new SttAllowancePool();
  const used: Record<string, number> = {};
  const left = (who: string, all: number) => (): number => Math.max(0, all - (used[who] ?? 0));
  const open = (visitor?: string) => {
    let budget = Number.NaN;
    let refresh = (): number => Number.NaN;
    const allowance = reserveSessionAllowance(pool, {
      userId: 'payer', roomId: 'room', payerMs: left('payer', payerMs), keyMs: () => undefined, planCapMs: PLAN_CAP,
      ...(visitor === undefined ? {} : { trial: { id: visitor, ms: left(visitor, 120_000) } }),
    });
    allowance.install({
      setQuotaBudgetMs: (ms: number) => { budget = ms; }, setSessionCapMs: () => {},
      setQuotaRefresher: (f: () => number) => { refresh = f; }, on: () => {},
    } as unknown as AudioSession);
    const charge = (ms: number): void => {
      for (const who of ['payer', ...(visitor === undefined ? [] : [visitor])]) used[who] = (used[who] ?? 0) + ms;
    };
    return { allowance, budget, refresh: () => refresh(), charge };
  };
  return { open, used, held: (): number => payerMs - (used['payer'] ?? 0) - pool.available('payer', left('payer', payerMs)()) };
}

describe('a website visitor who has let go', () => {
  it('may use at once what he did not say', () => {
    const w = world();
    const first = w.open('ann');
    expect(first.budget).toBe(120_000);
    first.allowance.noteStopped(2_000);
    const second = w.open('ann');
    expect(second.budget).toBe(118_000);
    first.allowance.settle(2_000, first.charge);
    expect(second.refresh()).toBe(118_000);
    second.allowance.settle(500_000, second.charge);
    expect(w.used).toEqual({ payer: 120_000, ann: 120_000 });
    expect(w.held()).toBe(0);
  });

  it('keeps the time his last text needs, though the seconds are already in the next press', () => {
    const w = world();
    const first = w.open('ann');
    first.allowance.noteStopped(2_000);
    w.open('ann');
    expect(first.refresh()).toBe(120_000);
  });

  it('takes nothing from another visitor, and both together hold no more than the account has', () => {
    const w = world(200_000);
    expect([w.open('ann').budget, w.open('ben').budget, w.open('eve').budget]).toEqual([120_000, 80_000, 0]);
  });
});

it('an ordinary account holds everything until the charge is written, as before', () => {
  const w = world(300_000);
  const first = w.open();
  expect(first.budget).toBe(300_000);
  first.allowance.noteStopped(2_000);
  expect(w.open().budget).toBe(0);
  first.allowance.settle(2_000, first.charge);
  expect(w.open().budget).toBe(298_000);
});

describe('when the database refuses', () => {
  const refuse = (): never => { throw new Error('refused'); };

  it('a charge that cannot be written gives the hold back once, and the caller hears of it', () => {
    const w = world(300_000);
    const first = w.open();
    expect(() => first.allowance.settle(2_000, refuse)).toThrow('refused');
    const second = w.open();
    expect(second.budget).toBe(300_000);
    expect(w.open().budget).toBe(0);
  });

  /** An embedding page's caps, with one place taken out of its twenty. */
  function embedded() {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('hold-test-secret') });
    db.users.insert({ id: 'host', display_name: 'Host', plan: 'max' });
    db.integratorKeys.insert({ id: 'key', user_id: 'host', publishable_key: 'fmpk_key', origins: ['https://example.com'],
      quota_minutes: null, label: 'key', created_at: Date.now() });
    db.pcs.insert({ id: 'room', user_id: 'host', device_name: 'r', device_token: 'r', room_uuid: 'r', short_code: '', room_kind: 'integrator' });
    const caps = new IntegratorSessionCaps(db.raw, 'salt');
    caps.bindRoom('room', 'key', '2001:db8::1');
    const open = (payerMs: () => number) => reserveSessionAllowance(new SttAllowancePool(), {
      userId: 'host', roomId: 'room', keyId: 'key', payerMs, keyMs: () => undefined, planCapMs: PLAN_CAP, visitors: caps,
    });
    /** How many more recordings of this key may start now. */
    const places = (): number => { let n = 0; while (caps.admission('key').allowed) { caps.take('room', 'key'); n += 1; } return n; };
    return { db, open, places };
  }

  it('an embedded recording that cannot be charged or written back does not keep its place', () => {
    const { db, open, places } = embedded();
    const allowance = open(() => 600_000);
    db.raw.exec("CREATE TRIGGER no BEFORE UPDATE ON integrator_visitor_days BEGIN SELECT RAISE(ABORT, 'day refused'); END");
    expect(() => allowance.settle(2_000, refuse)).toThrow(/^refused$/);
    db.raw.exec('DROP TRIGGER no');
    expect(places()).toBe(20);
  });

  it('an embedded recording whose remainder cannot be read takes no place', () => {
    const { open, places } = embedded();
    expect(() => open(refuse)).toThrow('refused');
    expect(places()).toBe(20);
  });
});
