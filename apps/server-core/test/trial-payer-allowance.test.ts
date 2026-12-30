// The account that pays for the website trial can pay for every day the site's own
// daily ceiling allows. docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3.
//
// Two halves. A month of visitors on a clock of its own, through the production
// ledger, guard, pools and meter on one database (only sockets and sound are left
// out). And the relay as it starts, for the wiring and for what the account is told.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import type { PaddleSubRow } from '../src/db/repos/billing.repo';
import { deriveKey } from '../src/auth/crypto';
import { BillingService } from '../src/billing/billing-service';
import { makeQuotaGuard, type QuotaGuard } from '../src/billing/quota-guard';
import { planLimits, PLAN_LIMITS } from '../src/billing/plans';
import { SttAllowancePool } from '../src/billing/stt-allowance-pool';
import { makeTrialLedger } from '../src/billing/trial-ledger';
import { makeUsageTracker, type UsageTracker } from '../src/billing/usage-tracker';
import { trialLimits, trialPayer, type TrialLimits } from '../src/bootstrap-web-room-deps';
import { COMPOSE_MAX_OUTPUT_TOKENS } from '../src/compose/orchestrator';
import { reserveSessionAllowance } from '../src/engine/stt-session-allowance';
import { startServer } from '../src/bootstrap';
import { loadConfig } from '../src/config';
import { anonDialsFromEnv } from '../src/http/web-anon-routes';
import { DEMO_PAYER, compose, finishSpeech, logged, startSpeech, startTrialRig, type TrialRig } from './helpers/trial-room-rig';

const DAY = 86_400_000;
const MINUTE = 60_000;
const TWO_MINUTES = 120_000;
/** December: a cycle that begins on its first day has 31 days, the longest there is. */
const FIRST = Date.parse('2026-12-01T00:00:00.000Z');
const PAYER = 'u-pays';
/** Both production relays are set to this. */
const DAILY = { FLOWMIC_WEB_ANON_ENABLED: '1', FLOWMIC_WEB_ANON_DAILY_MINUTES: '200' };

let db: DbConnection | undefined;
let rig: TrialRig | undefined;
afterEach(async () => { db?.close(); db = undefined; await rig?.close(); rig = undefined; vi.restoreAllMocks(); });

const speaker = (visitor: string): never =>
  ({ kind: 'mobile', userId: PAYER, deviceId: visitor, payerReason: 'demo', capUserId: visitor }) as never;

interface Month {
  billing: BillingService;
  guard: QuotaGuard;
  limits: TrialLimits;
  tracker: UsageTracker;
  at(ms: number): void;
  visitor(): string;
  /** The button goes down. A refusal's rule, or the call that lets go after [ms] of sound and says what was charged. */
  press(visitor: string): string | ((ms: number) => number);
}

function month(env: NodeJS.ProcessEnv = DAILY, payer: string | null = PAYER): Month {
  let now = FIRST;
  const clock = (): number => now;
  const d = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('trial-payer-allowance-32-bytes-x'), now: clock });
  db = d;
  d.users.insert({ id: PAYER, plan: 'free' });
  d.raw.prepare('UPDATE users SET created_at=? WHERE id=?').run(new Date(FIRST).toISOString(), PAYER);
  const trials = makeTrialLedger({ rows: d.trials, users: d.users });
  const raised = trialPayer({ mode: 'saas', demoPayerUserId: payer }, d.users, env);
  const billing = new BillingService({
    settings: d.settings, users: d.users, usage: d.usage, billing: d.billing, trials, unlockAll: false, now: clock,
    ...(raised ? { trialPayer: raised } : {}),
  });
  const guard = makeQuotaGuard(d.usage, billing, { mode: 'saas', now: clock });
  const tracker = makeUsageTracker(d.usage, {
    mode: 'saas', now: clock, periodKeyFor: (u, at) => billing.usagePeriodKey(u, at), operations: d.usageEffects,
  });
  const limits = trialLimits({
    db: d, trials, quotaGuard: guard, // Every visitor in a page of his own.
    registry: { findPc: (id) => ({ user_id: id }) }, isReplica: false, now: clock, env,
    uncheckedCycle: () => ({ usedMs: 0, limitMs: 0 }),
  });
  const pool = new SttAllowancePool();
  let n = 0;
  return {
    billing, guard, limits, tracker,
    at(ms) { now = ms; },
    visitor() {
      n += 1;
      const uid = `wb-${String(n).padStart(16, '0')}`;
      return trials.claim({
        deviceUid: uid, ipBucket: `net-${n}`, nowMs: now, tokenTtlMs: DAY, newId: () => `v-${n}`, newToken: () => `t-${n}`,
      }).userId;
    },
    press(visitor) {
      const place = limits.speech.start(speaker(visitor), {} as never)!;
      if (place.refusal !== null) return place.refusal.rule;
      guard.ensureQuota(PAYER, 'stt');
      guard.ensureQuota(visitor, 'stt');
      const held = reserveSessionAllowance(pool, {
        userId: PAYER, roomId: visitor, payerMs: () => guard.remainingSttMs(PAYER), keyMs: () => undefined,
        planCapMs: guard.continuousCapMs(PAYER), trial: { id: visitor, ms: () => guard.remainingSttMs(visitor) },
      });
      return (ms) => {
        let charged = 0;
        held.settle(ms, (billed) => {
          charged = Math.round(billed);
          tracker.recordSttUsage(PAYER, { is_byok: false }, charged, { transcript: 0, delivered: 0 }, { payer_reason: 'demo', cap_user_id: visitor });
        });
        place.release();
        return charged;
      };
    },
  };
}

function subscription(user_id: string, until: string): PaddleSubRow {
  const at = new Date(FIRST).toISOString();
  return {
    subscription_id: `sub-${user_id}`, user_id, provider: 'paddle', customer_id: 'c', status: 'active', tier: 'max',
    price_id: 'p', cycle: 'monthly', current_period_end: until, canceled_at: null, scheduled_change_action: null,
    scheduled_change_at: null, next_billed_at: null, contract_concluded_at: null, last_event_id: 'e',
    last_occurred_at: at, created_at: at, updated_at: at,
  };
}

const speak = (m: Month): number | string => {
  const said = m.press(m.visitor());
  return typeof said === 'string' ? said : said(TWO_MINUTES);
};
/** Everybody's button goes down before anybody lets go. */
const speakAtOnce = (m: Month, n: number): (number | string)[] =>
  Array.from({ length: n }, () => m.press(m.visitor())).map((p) => (typeof p === 'string' ? p : p(TWO_MINUTES)));
const spentMinutes = (m: Month): number => Math.round(m.billing.getQuota(PAYER).stt.used_min);

describe('a full cycle of 31 days', () => {
  it('a hundred different visitors a day each get their two minutes, on every day of it', () => {
    const m = month();
    expect(m.billing.usagePeriod(PAYER)).toMatchObject({ start: '2026-12-01', end: '2027-01-01' });
    for (let day = 0; day < 31; day++) {
      const got = Array.from({ length: 100 }, (_, i) => { m.at(FIRST + day * DAY + i * 10 * MINUTE); return speak(m); });
      expect([day, new Set(got)]).toEqual([day, new Set([TWO_MINUTES])]);
      expect([day, speak(m)]).toEqual([day, 'global_daily']); // the 101st, and only the daily ceiling stops him
    }
    expect(spentMinutes(m)).toBe(31 * 200);
  }, 60_000);

  it('also when a hundred people are speaking at the moment the ceiling is reached, every day', () => {
    const m = month();
    for (let day = 0; day < 31; day++) {
      m.at(FIRST + day * DAY);
      expect([day, new Set(speakAtOnce(m, 99))]).toEqual([day, new Set([TWO_MINUTES])]);
      expect([day, new Set(speakAtOnce(m, 100))]).toEqual([day, new Set([TWO_MINUTES])]);
      expect([day, speak(m)]).toEqual([day, 'global_daily']);
    }
    expect(spentMinutes(m)).toBe(31 * 398);
  }, 60_000);

  it('the account can still be asked for text after every day has written all it can', () => {
    const m = month();
    for (let day = 0; day < 31; day++) {
      m.at(FIRST + day * DAY);
      expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
      m.tracker.recordLlmUsage(PAYER, { is_byok: false }, 0, 1_500 * COMPOSE_MAX_OUTPUT_TOKENS - 1, {});
      m.tracker.recordLlmUsage(PAYER, { is_byok: false }, 0, 400 * 18_600, {});
    }
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
  });
});

describe('one day', () => {
  it('ends for the first visitor after 200 minutes and begins again at midnight UTC', () => {
    const m = month();
    m.at(FIRST + 23 * 60 * MINUTE);
    speakAtOnce(m, 100);
    expect(speak(m)).toBe('global_daily');
    m.at(FIRST + DAY - 1);
    expect(speak(m)).toBe('global_daily');
    m.at(FIRST + DAY);
    expect(speak(m)).toBe(TWO_MINUTES);
  });

  it('the calls to the model end at their own count, long before the account does', () => {
    const m = month();
    const visitors = Array.from({ length: 51 }, () => m.visitor());
    const ask = (i: number): string => {
      m.guard.ensureQuota(PAYER, 'llm');
      const refusal = m.limits.compose.admit(speaker(visitors[i]!), { task: 'translate', source_text: 'hello', target_lang: 'en' } as never)!.refusal;
      if (refusal === null) m.tracker.recordLlmUsage(PAYER, { is_byok: false }, 0, COMPOSE_MAX_OUTPUT_TOKENS, {});
      return refusal?.rule ?? 'ok';
    };
    expect(new Set(Array.from({ length: 1_500 }, (_, i) => ask(i % 50)))).toEqual(new Set(['ok']));
    expect(ask(50)).toBe('per_day');
    expect(m.billing.getQuota(PAYER).llm.used).toBeGreaterThan(PLAN_LIMITS.max.llm_tokens / 5);
  }, 30_000);
});

describe('who it is', () => {
  /** [minutes, tokens written, tokens sent] the account is held to. */
  const held = (b: BillingService, user: string): [number, number, number] => {
    const l = b.effectiveLimits(user);
    return [l.stt_minutes, l.llm_tokens, l.llm_tokens_in];
  };
  const RAISED = [12_400, 611_568_000, 1_240_000_000];

  it('the account named by the setting, and nobody else; the plan table stays as it is', () => {
    const { billing } = month();
    const max = new Date(FIRST + 20 * DAY).toISOString();
    db!.users.insert({ id: 'u-free', plan: 'free' });
    db!.users.insert({ id: 'u-max', plan: 'free' });
    db!.billing.upsertSubscription(subscription('u-max', max));
    expect(held(billing, PAYER)).toEqual(RAISED);
    expect(held(billing, 'u-free')).toEqual([120, 1_000_000, 30_000_000]);
    expect(held(billing, 'u-max')).toEqual([3_600, 50_000_000, 900_000_000]);
    expect([planLimits('free').stt_minutes, planLimits('free').llm_tokens, planLimits('free').llm_tokens_in]).toEqual([120, 1_000_000, 30_000_000]);
  });

  it('only minutes and tokens; the other four cells and the name of the plan are those of its plan', () => {
    const { billing } = month();
    const { stt_minutes, llm_tokens, llm_tokens_in, ...rest } = billing.effectiveLimits(PAYER);
    const { stt_minutes: _m, llm_tokens: _t, llm_tokens_in: _s, ...free } = planLimits('free');
    expect([stt_minutes, llm_tokens, llm_tokens_in]).toEqual(RAISED);
    expect(rest).toEqual(free);
    expect(billing.getPlan(PAYER)).toMatchObject({ plan: 'free', source: 'none', quota_exempt: false });
  });

  it.each([['absent', null], ['empty', ''], ['blank', '  ']])('nobody when the setting is %s', (_name, payer) => {
    const { billing } = month(DAILY, payer);
    expect(held(billing, PAYER)).toEqual([120, 1_000_000, 30_000_000]);
  });

  it('100 visitors with two minutes each, every day of the longest cycle, in the heaviest ordinary use: about a third of its ceiling', () => {
    const m = month();
    const minutes = 100 * 2;
    for (let day = 0; day < 31; day++) {
      m.at(FIRST + day * DAY);
      expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
      m.tracker.recordLlmUsage(PAYER, { is_byok: false }, minutes * 70_000, minutes * 230, {});
    }
    const sent = m.billing.getQuota(PAYER).llm.used_in;
    expect(sent).toBe(434_000_000);
    expect(sent).toBeGreaterThan(PLAN_LIMITS.pro.llm_tokens_in); // free's own number, or pro's, would not have been enough
    expect(sent * 2.8).toBeLessThan(m.billing.effectiveLimits(PAYER).llm_tokens_in);
  });

  it('🔴 its ceiling is 100,000 for every minute it has and not what the plans have, and a cycle with more than that sent is over', () => {
    const m = month();
    const { stt_minutes, llm_tokens_in } = m.billing.effectiveLimits(PAYER);
    expect(llm_tokens_in).toBe(stt_minutes * 100_000);
    expect(planLimits('free').llm_tokens_in).toBe(planLimits('free').stt_minutes * 250_000);
    m.tracker.recordLlmUsage(PAYER, { is_byok: false }, 1_239_999_999, 0, {});
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
    m.tracker.recordLlmUsage(PAYER, { is_byok: false }, 2, 0, {});
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).toThrow('llm input quota exceeded (used 1240000001/1240000000)');
    m.at(FIRST + 31 * DAY);
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
  });

  it('somebody who abuses it: 38 visitors who each send all that fits are enough, 37 are not', () => {
    const m = month();
    // 240 presses with every polish asked twice and a second pass each half of the time, 12,000
    // characters around each sentence and our own instructions; then 30 full translations.
    const each = 600 * (4 * 12_000 + 4_000) + 2 * 9_000 + 30 * 4 * (3_000 + 12_000);
    expect(each).toBe(33_018_000);
    for (let i = 0; i < 37; i++) m.tracker.recordLlmUsage(PAYER, { is_byok: false }, each, 0, {});
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).not.toThrow();
    m.tracker.recordLlmUsage(PAYER, { is_byok: false }, each, 0, {});
    expect(() => m.guard.ensureQuota(PAYER, 'llm')).toThrow(/^llm input quota exceeded/);
  });

  it('with the exemption mark and without it; a higher answer it has already is not lowered', () => {
    const { billing } = month();
    db!.users.setPermanentFree(PAYER, true);
    expect(held(billing, PAYER)).toEqual(RAISED);
    expect(billing.effectiveLimits(PAYER)).toMatchObject({ pcs: 10, history_days: 365, continuous_minutes: 30 });
    db!.users.setPermanentFree(PAYER, false);
    expect(held(billing, PAYER)).toEqual(RAISED);

    db!.close();
    const small = month({ ...DAILY, FLOWMIC_WEB_ANON_DAILY_MINUTES: '2', FLOWMIC_WEB_ANON_COMPOSE_PER_DAY: '1' });
    expect(held(small.billing, PAYER)).toEqual([31 * 4, 31 * (4 * 18_600 + 8_192), 30_000_000]);
    db!.users.setPermanentFree(PAYER, true);
    expect(held(small.billing, PAYER)).toEqual([3_600, 50_000_000, 900_000_000]);
  });

  it('visitors without a ticket meet their own six minutes a day before their half of the cycle', () => {
    const { billing } = month();
    const theirs = anonDialsFromEnv({ ...DAILY, FLOWMIC_WEB_ANON_UNCHECKED_ENABLED: '1' }).unchecked;
    const half = (billing.effectiveLimits(PAYER).stt_minutes * theirs.cyclePercent) / 100;
    expect([31 * (theirs.dailyMinutes + 2), half]).toEqual([248, 6_200]);
  });

  it('it follows the daily ceiling, which is the only setting', () => {
    const { billing } = month({ ...DAILY, FLOWMIC_WEB_ANON_DAILY_MINUTES: '300' });
    expect(held(billing, PAYER).filter((_n, i) => i !== 1)).toEqual([18_600, 1_860_000_000]);
  });
});

describe('a daily total that cannot be meant', () => {
  const totals = (minutes?: string, calls?: string): (number | string)[] => {
    const d = anonDialsFromEnv({
      ...(minutes !== undefined ? { FLOWMIC_WEB_ANON_DAILY_MINUTES: minutes } : {}),
      ...(calls !== undefined ? { FLOWMIC_WEB_ANON_COMPOSE_PER_DAY: calls } : {}),
    });
    return [d.dailyMinutes, d.composePerDay, ...d.unusable];
  };

  it.each(['2oo', '200m', '', ' ', '-1', 'NaN', 'Infinity', '1e307', '2001'])('minutes written as "%s" are the 200 that were decided', (raw) => {
    expect(totals(raw)).toEqual([200, 1_500, 'FLOWMIC_WEB_ANON_DAILY_MINUTES']);
  });

  it.each(['many', '', '-1', '1e307', '15001'])('calls written as "%s" are the 1,500 that were decided', (raw) => {
    expect(totals(undefined, raw)).toEqual([200, 1_500, 'FLOWMIC_WEB_ANON_COMPOSE_PER_DAY']);
  });

  it('nothing written is what was decided; a number that can be meant is taken, nought included', () => {
    expect(totals()).toEqual([200, 1_500]);
    expect(totals('0', '0')).toEqual([0, 0]);
    expect(totals('2000', '15000')).toEqual([2_000, 15_000]);
  });
});

describe('the relay as it starts', () => {
  const said = (lines: string[], what: string): string[] => lines.filter((l) => l.includes('WARN') && l.includes(what));

  it('starts with settings that cannot be meant, says so once and without the value, and says when the account is missing', async () => {
    const lines = logged();
    rig = await startTrialRig({ env: { ...DAILY, FLOWMIC_WEB_ANON_DAILY_MINUTES: '987654', FLOWMIC_WEB_ANON_COMPOSE_PER_DAY: 'x-rays' } });
    expect(rig.handle.billing.effectiveLimits(DEMO_PAYER)).toMatchObject({ stt_minutes: 12_400, llm_tokens: 611_568_000, llm_tokens_in: 1_240_000_000 });
    const [totals, ...again] = said(lines, 'daily total');
    expect(totals).toContain('FLOWMIC_WEB_ANON_DAILY_MINUTES');
    expect(totals).toContain('FLOWMIC_WEB_ANON_COMPOSE_PER_DAY');
    expect(again).toEqual([]);
    expect(lines.filter((l) => /987654|x-rays/.test(l))).toEqual([]);
    const [missing, ...more] = said(lines, 'does not exist'); // the rig makes the account after the start
    expect(missing).toBeDefined();
    expect(missing).not.toContain(DEMO_PAYER);
    expect(more).toEqual([]);
  });

  it('says neither when the totals can be meant and the account is there, nor when the database cannot answer', () => {
    month();
    const lines = logged();
    const config = { mode: 'saas', demoPayerUserId: PAYER } as const;
    expect(trialPayer(config, db!.users, DAILY)).toBeDefined();
    expect(trialPayer(config, { findById: () => { throw new Error('busy'); } }, DAILY)).toBeDefined();
    expect(lines.filter((l) => l.includes('held to no less than this'))).not.toEqual([]);
    expect(lines.filter((l) => l.includes('WARN'))).toEqual([]);
  });

  const PHONE = 'wb-00000000000000a1';

  it('goes on after the minutes and the tokens of its plan, and tells the account the number it is held to', async () => {
    rig = await startTrialRig({ env: DAILY });
    const { db: d, billing } = rig.handle;
    d.usage.increment(DEMO_PAYER, billing.usagePeriodKey(DEMO_PAYER), { stt_minutes: 3_700, llm_tokens_in: 370_000_000, llm_tokens_out: 51_000_000 });
    expect((await rig.post('/api/web/anon', { turnstile: 'ok', device_uid: 'wb-00000000000000f1' })).body.pool).toBe('ok');
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    expect((await startSpeech(socket)).ok).toBe(true);
    expect((await compose(socket, { source_text: 'hello' })).kind).toBe('done');

    d.raw.prepare('UPDATE users SET email_verified_at=? WHERE id=?').run(Date.now(), DEMO_PAYER);
    const res = await fetch(`${rig.url}/api/cloud/summary`, { headers: { authorization: `Bearer ${rig.jwtFor(DEMO_PAYER)}` } });
    expect(await res.json()).toMatchObject({
      plan: { plan: 'free', source: 'none' },
      quota: { stt: { limit_min: 12_400 }, llm: { limit: billing.effectiveLimits(DEMO_PAYER).llm_tokens } },
      devices: { pc_limit: 2, mobile_limit: 2 }, continuous_minutes: 10,
    });
  });

  it('when its ceiling for what is sent is reached, a visitor still gets his words, unpolished and marked so; translate is refused', async () => {
    rig = await startTrialRig({ env: DAILY });
    const { db: d, billing } = rig.handle;
    d.usage.increment(DEMO_PAYER, billing.usagePeriodKey(DEMO_PAYER), { llm_tokens_in: 1_240_000_000 });
    const { socket } = await rig.pairPhone(await rig.openRoom(), PHONE);
    const final = new Promise<Record<string, unknown>>((seen) => { socket.once('stt:final', seen); });
    expect((await startSpeech(socket)).ok).toBe(true);
    await finishSpeech(socket, 1_500);
    expect(await final).toMatchObject({ text: 'we meet this afternoon.', polish: 'skipped', polish_reason: 'llm_error' });
    expect(await compose(socket, { source_text: 'hello' })).toMatchObject({ kind: 'error', frame: { code: 'QUOTA_EXCEEDED' } });
    expect(rig.modelCalls).toEqual([]);
  }, 30_000);

  it('several visitors at the same moment, when the plan would have one second left', async () => {
    rig = await startTrialRig({ env: DAILY });
    const { db: d, billing } = rig.handle;
    d.usage.increment(DEMO_PAYER, billing.usagePeriodKey(DEMO_PAYER), { stt_minutes: 120 - 1 / 60 });
    const phones = [];
    for (const n of [1, 2, 3, 4]) phones.push((await rig.pairPhone(await rig.openRoom(`wb-00000000000000f${n}`), `wb-00000000000000a${n}`)).socket);
    const budgets = phones.map((s) => new Promise<Record<string, unknown>>((seen) => { s.once('billing:budget', seen); }));
    expect((await Promise.all(phones.map((s) => startSpeech(s)))).map((a) => a.ok)).toEqual([true, true, true, true]);
    expect((await Promise.all(budgets)).map((b) => b.remaining_ms)).toEqual([TWO_MINUTES, TWO_MINUTES, TWO_MINUTES, TWO_MINUTES]);
  });

  it('a blank setting raises nobody', async () => {
    rig = await startTrialRig({ env: DAILY, payer: ' ' });
    expect(rig.handle.billing.effectiveLimits(DEMO_PAYER)).toEqual(planLimits('free'));
  });

  it('nor does a relay on a person\'s own computer', async () => {
    const own = await startServer(loadConfig({ mode: 'standalone', port: 0, dbPath: ':memory:', demoPayerUserId: DEMO_PAYER }));
    try {
      own.db.users.insert({ id: DEMO_PAYER, plan: 'free' });
      expect(own.billing.effectiveLimits(DEMO_PAYER)).toEqual(planLimits('free'));
    } finally { await own.close(); }
  });
});
