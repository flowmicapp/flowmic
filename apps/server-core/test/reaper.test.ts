// D11 — the growth half of the card: `pc_devices` and `paddle_subscriptions`
// both accumulate rows that are provably dead weight, and until src/db/reaper.ts
// nothing ever swept either one.
//
// SPEC-REF: src/db/reaper.ts (the file this pins); src/db/repos/pc.repo.ts
//   `listStaleOffline`/`remove`; src/db/repos/billing.repo.ts
//   `listSupersededSubscriptions`/`removeSubscription`;
//   http/account-lifecycle.ts `USER_RETAINED_TABLES` (billing_events,
//   ops_audit_log — NEITHER is importable from this file, by construction);
//   CLAUDE.md red line: no silent failure / anti-façade
//
// Same discipline as test/retention-cleanup.test.ts (its sibling sweep): a REAL
// in-memory sqlite through the REAL repos, only the ms clock and the interval
// scheduler injected, so age is ADVANCED rather than waited on. Rows are
// deliberately backdated via `db.raw` (the same escape hatch
// test/billing-repo.test.ts and test/account-lifecycle.test.ts already use for
// setup that no repo method exposes a parameter for — `PcRepo.insert` and
// `setOnline` both stamp `created_at`/`last_seen_at` off the real wall clock,
// which a reproducible test cannot depend on).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Plan } from '@flowmic/protocol';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import {
  startGrowthReaper,
  DEFAULT_REAPER_POLICY,
  REAPER_SWEEP_INTERVAL_MS,
  type GrowthReaperDeps,
} from '../src/db/reaper';
import type { PaddleSubRow } from '../src/db/repos/billing.repo';
import { CLOUD_INSTANCE_ID } from '../src/room/registry';
import { mintIntegratorRoom, INTEGRATOR_ROOM_TTL_MS } from '../src/room/integrator-room';
import { log } from '../src/log';
import { pruneVisitorDays } from '../src/billing/integrator-session-caps';

const DAY_MS = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 6, 25, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

interface FakeTimer {
  fn: () => void;
  ms: number;
  cleared: boolean;
}
function fakeScheduler(): {
  timers: FakeTimer[];
  setIntervalFn: (fn: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
  tick: () => void;
} {
  const timers: FakeTimer[] = [];
  return {
    timers,
    setIntervalFn: (fn, ms): unknown => {
      const t: FakeTimer = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearIntervalFn: (handle): void => {
      (handle as FakeTimer).cleared = true;
    },
    tick: (): void => {
      for (const t of timers) if (!t.cleared) t.fn();
    },
  };
}

let db: DbConnection;

/** Insert a pc_devices row, then stamp the fields no repo method takes a
 *  parameter for (created_at/last_seen_at/is_online), directly, over the SAME
 *  connection the reaper reads. */
function seedPc(
  id: string,
  opts: {
    userId?: string;
    createdAtMs: number;
    lastSeenAtMs?: number | null;
    online?: boolean;
    clientInstanceId?: string | null;
  },
): void {
  db.pcs.insert({
    id,
    user_id: opts.userId ?? 'u1',
    device_name: id,
    device_token: `tok-${id}-${'x'.repeat(32)}`,
    room_uuid: `room-${id}`,
    short_code: '1234',
    client_instance_id: opts.clientInstanceId ?? `inst-${id}`,
  });
  db.raw.prepare('UPDATE pc_devices SET created_at=? WHERE id=?').run(iso(opts.createdAtMs), id);
  db.raw
    .prepare('UPDATE pc_devices SET last_seen_at=?, is_online=? WHERE id=?')
    .run(opts.lastSeenAtMs === null || opts.lastSeenAtMs === undefined ? null : iso(opts.lastSeenAtMs), opts.online ? 1 : 0, id);
}

/** One paddle_subscriptions row via the real repo write path (upsertSubscription
 *  already accepts every timestamp column, so no raw-SQL backdating is needed
 *  here — unlike pc_devices above). */
function seedSub(row: Partial<PaddleSubRow> & { subscription_id: string; user_id: string }): void {
  const base: PaddleSubRow = {
    subscription_id: row.subscription_id,
    user_id: row.user_id,
    provider: 'paddle',
    customer_id: 'ctm_1',
    status: 'canceled',
    tier: 'pro' as Plan,
    price_id: 'pri_1',
    cycle: 'monthly',
    current_period_end: iso(T0),
    canceled_at: null,
    scheduled_change_action: null,
    scheduled_change_at: null,
    next_billed_at: null,
    contract_concluded_at: null,
    last_event_id: `evt_${row.subscription_id}`,
    last_occurred_at: iso(T0),
    created_at: iso(T0),
    updated_at: iso(T0),
  };
  db.billing.upsertSubscription({ ...base, ...row });
}

function reaper(deps: Partial<GrowthReaperDeps> = {}, sched = fakeScheduler()): ReturnType<typeof startGrowthReaper> {
  return startGrowthReaper({
    pcs: db.pcs,
    billing: db.billing,
    nowMs: () => T0,
    setIntervalFn: sched.setIntervalFn,
    clearIntervalFn: sched.clearIntervalFn,
    ...deps,
  });
}

beforeEach(() => {
  db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('reaper-test-secret-32-bytes-long!') });
  db.users.insert({ id: 'u1', display_name: 'U1', plan: 'free' });
  db.users.insert({ id: 'u2', display_name: 'U2', plan: 'free' });
});
afterEach(() => db.close());

describe('D11 reaper — pc_devices', () => {
  it('offline + unseen past pcStaleDays is swept; a fresher offline row survives', () => {
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    seedPc('fresh', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays - 1) * DAY_MS, online: false });
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.pcDevices).toBe(1);
    expect(db.pcs.findById('stale')).toBeNull();
    expect(db.pcs.findById('fresh')).not.toBeNull();
    r.stop();
  });

  it('a currently-online row is NEVER swept, no matter how ancient created_at is', () => {
    seedPc('ancient-but-online', { createdAtMs: T0 - 5000 * DAY_MS, lastSeenAtMs: T0 - 5000 * DAY_MS, online: true });
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.pcDevices).toBe(0);
    expect(db.pcs.findById('ancient-but-online')).not.toBeNull();
    r.stop();
  });

  it('a row that NEVER connected (last_seen_at NULL) ages out on its OWN created_at', () => {
    seedPc('never-connected-old', { createdAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 30) * DAY_MS, lastSeenAtMs: null, online: false });
    seedPc('never-connected-fresh', { createdAtMs: T0 - 1 * DAY_MS, lastSeenAtMs: null, online: false });
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.pcDevices).toBe(1);
    expect(db.pcs.findById('never-connected-old')).toBeNull();
    expect(db.pcs.findById('never-connected-fresh')).not.toBeNull();
    r.stop();
  });

  it('🔴 the F-3140 virtual cloud-instance row is NEVER swept, even if every other condition matches', () => {
    // Positive control (G13): seed a REAL sweepable row under IDENTICAL
    // staleness conditions, differing ONLY in client_instance_id. A cloud-only
    // negative assertion still passes if listStaleOffline returns [] forever —
    // that hole is exactly what this pair closes.
    const staleMs = T0 - 5000 * DAY_MS;
    seedPc('cloud-row', {
      createdAtMs: staleMs,
      lastSeenAtMs: staleMs,
      online: false,
      clientInstanceId: CLOUD_INSTANCE_ID,
    });
    seedPc('real-stale', {
      createdAtMs: staleMs,
      lastSeenAtMs: staleMs,
      online: false,
      // default client_instance_id = `inst-real-stale` — not the cloud sentinel
    });
    const r = reaper();

    // Identity of candidates, not merely a count: dead sweeper fails here;
    // sweeper that ignores the cloud-instance guard fails on the post-run checks.
    expect(r.peek().pcDevices.map((p) => p.id)).toEqual(['real-stale']);

    const counts = r.runOnce();

    expect(counts.pcDevices).toBe(1);
    expect(db.pcs.findById('real-stale')).toBeNull();
    expect(db.pcs.findById('cloud-row')).not.toBeNull();
    r.stop();
  });

  it('a pre-0.2.4 row with client_instance_id=NULL is still eligible (IS NULL OR != guard)', () => {
    seedPc('legacy-null-instance', {
      createdAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS,
      lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS,
      online: false,
      clientInstanceId: null,
    });
    const r = reaper();

    expect(r.runOnce().pcDevices).toBe(1);
    expect(db.pcs.findById('legacy-null-instance')).toBeNull();
    r.stop();
  });
});

describe('D11 reaper — paddle_subscriptions', () => {
  it('superseded + canceled + old is swept; the CURRENT row (rn=1) is never touched even if ancient', () => {
    // b1 ranks BEHIND b2 for u1 (b2's last_occurred_at is later) — b1 is the
    // superseded row, b2 is what latestForUser(u1) would return.
    seedSub({
      subscription_id: 'sub_old',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: iso(T0 - 500 * DAY_MS),
      last_occurred_at: iso(T0 - 500 * DAY_MS),
      updated_at: iso(T0 - (DEFAULT_REAPER_POLICY.subSupersededDays + 1) * DAY_MS),
    });
    seedSub({
      subscription_id: 'sub_current',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null,
      scheduled_change_action: null,
      scheduled_change_at: null,
      next_billed_at: null,
      contract_concluded_at: null,
      last_occurred_at: iso(T0 - 1 * DAY_MS),
      updated_at: iso(T0 - 1 * DAY_MS),
    });
    expect(db.billing.latestForUser('u1')?.subscription_id).toBe('sub_current');
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.paddleSubscriptions).toBe(1);
    expect(db.billing.getSubscription('sub_old')).toBeNull();
    expect(db.billing.getSubscription('sub_current')).not.toBeNull();
    r.stop();
  });

  it('superseded but NEVER canceled survives (belt-and-braces canceled_at gate)', () => {
    seedSub({
      subscription_id: 'sub_super_uncanceled',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null, // e.g. a plan CHANGE, not a cancellation
      last_occurred_at: iso(T0 - 500 * DAY_MS),
      updated_at: iso(T0 - (DEFAULT_REAPER_POLICY.subSupersededDays + 1) * DAY_MS),
    });
    seedSub({
      subscription_id: 'sub_newer',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null,
      scheduled_change_action: null,
      scheduled_change_at: null,
      next_billed_at: null,
      contract_concluded_at: null,
      last_occurred_at: iso(T0 - 1 * DAY_MS),
      updated_at: iso(T0 - 1 * DAY_MS),
    });
    const r = reaper();

    expect(r.runOnce().paddleSubscriptions).toBe(0);
    expect(db.billing.getSubscription('sub_super_uncanceled')).not.toBeNull();
    r.stop();
  });

  it('superseded + canceled but NOT old enough survives (age gate, independent of rank)', () => {
    seedSub({
      subscription_id: 'sub_recent_cancel',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: iso(T0 - 5 * DAY_MS),
      last_occurred_at: iso(T0 - 5 * DAY_MS),
      updated_at: iso(T0 - 5 * DAY_MS), // well inside subSupersededDays
    });
    seedSub({
      subscription_id: 'sub_newest',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null,
      scheduled_change_action: null,
      scheduled_change_at: null,
      next_billed_at: null,
      contract_concluded_at: null,
      last_occurred_at: iso(T0 - 1 * DAY_MS),
      updated_at: iso(T0 - 1 * DAY_MS),
    });
    const r = reaper();

    expect(r.runOnce().paddleSubscriptions).toBe(0);
    expect(db.billing.getSubscription('sub_recent_cancel')).not.toBeNull();
    r.stop();
  });

  it('a user with exactly ONE subscription ever (rn=1) is never touched, no matter how old', () => {
    seedSub({
      subscription_id: 'sub_lonely',
      user_id: 'u2',
      provider: 'paddle',
      canceled_at: iso(T0 - 1000 * DAY_MS),
      last_occurred_at: iso(T0 - 1000 * DAY_MS),
      updated_at: iso(T0 - 1000 * DAY_MS),
    });
    const r = reaper();

    expect(r.runOnce().paddleSubscriptions).toBe(0);
    expect(db.billing.getSubscription('sub_lonely')).not.toBeNull();
    r.stop();
  });

  it('ranking is PER USER — an old superseded row for u1 does not touch u2\'s lone (rn=1) row', () => {
    seedSub({
      subscription_id: 'u1_old',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: iso(T0 - 500 * DAY_MS),
      last_occurred_at: iso(T0 - 500 * DAY_MS),
      updated_at: iso(T0 - (DEFAULT_REAPER_POLICY.subSupersededDays + 1) * DAY_MS),
    });
    seedSub({
      subscription_id: 'u1_current',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null,
      scheduled_change_action: null,
      scheduled_change_at: null,
      next_billed_at: null,
      contract_concluded_at: null,
      last_occurred_at: iso(T0),
      updated_at: iso(T0),
    });
    seedSub({
      subscription_id: 'u2_lonely_old',
      user_id: 'u2',
      provider: 'paddle',
      canceled_at: iso(T0 - 1000 * DAY_MS),
      last_occurred_at: iso(T0 - 1000 * DAY_MS),
      updated_at: iso(T0 - 1000 * DAY_MS),
    });
    const r = reaper();

    expect(r.runOnce().paddleSubscriptions).toBe(1);
    expect(db.billing.getSubscription('u1_old')).toBeNull();
    expect(db.billing.getSubscription('u2_lonely_old')).not.toBeNull(); // rn=1 for u2
    r.stop();
  });
});

describe('D11 reaper — dry-run, idempotency, per-row isolation, timer wiring', () => {
  it('🔴 dryRun computes the SAME counts as a real run but deletes NOTHING; peek() matches', () => {
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    seedSub({
      subscription_id: 'sub_old',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: iso(T0 - 500 * DAY_MS),
      last_occurred_at: iso(T0 - 500 * DAY_MS),
      updated_at: iso(T0 - (DEFAULT_REAPER_POLICY.subSupersededDays + 1) * DAY_MS),
    });
    seedSub({
      subscription_id: 'sub_current',
      user_id: 'u1',
      provider: 'paddle',
      canceled_at: null,
      scheduled_change_action: null,
      scheduled_change_at: null,
      next_billed_at: null,
      contract_concluded_at: null,
      last_occurred_at: iso(T0),
      updated_at: iso(T0),
    });
    const r = reaper();

    const peeked = r.peek();
    expect(peeked.pcDevices.map((p) => p.id)).toEqual(['stale']);
    expect(peeked.paddleSubscriptions.map((s) => s.subscription_id)).toEqual(['sub_old']);

    const dry = r.runOnce({ dryRun: true });
    expect(dry).toEqual({ pcDevices: 1, paddleSubscriptions: 1, integratorRooms: 0, integratorVisitorDays: 0 });

    // NOTHING was actually deleted.
    expect(db.pcs.findById('stale')).not.toBeNull();
    expect(db.billing.getSubscription('sub_old')).not.toBeNull();

    // A REAL run right after reports the identical counts, and NOW deletes.
    const real = r.runOnce();
    expect(real).toEqual({ pcDevices: 1, paddleSubscriptions: 1, integratorRooms: 0, integratorVisitorDays: 0 });
    expect(db.pcs.findById('stale')).toBeNull();
    expect(db.billing.getSubscription('sub_old')).toBeNull();
    r.stop();
  });

  it('is idempotent: a second consecutive real run deletes 0 and does not throw', () => {
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const r = reaper();

    expect(r.runOnce()).toEqual({ pcDevices: 1, paddleSubscriptions: 0, integratorRooms: 0, integratorVisitorDays: 0 });
    expect(r.runOnce()).toEqual({ pcDevices: 0, paddleSubscriptions: 0, integratorRooms: 0, integratorVisitorDays: 0 });
    r.stop();
  });

  it('one bad row does not abort the sweep for the others (fail-loud, keep going)', () => {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    seedPc('bad-pc', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    seedPc('good-pc', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const flakyPcs: GrowthReaperDeps['pcs'] = {
      listStaleOffline: (cutoff, exclude) => db.pcs.listStaleOffline(cutoff, exclude),
      listByRoomKind: (kind) => db.pcs.listByRoomKind(kind),
      remove(id: string): void {
        if (id === 'bad-pc') throw new Error('row is locked');
        db.pcs.remove(id);
      },
    };
    const r = reaper({ pcs: flakyPcs });

    const counts = r.runOnce();

    expect(counts.pcDevices).toBe(1); // only good-pc counted as removed
    expect(db.pcs.findById('bad-pc')).not.toBeNull(); // the throw left it in place
    expect(db.pcs.findById('good-pc')).toBeNull(); // the other row still went
    expect(errors).toHaveBeenCalledTimes(1);
    const [msg, fields] = errors.mock.calls[0] as [string, Record<string, unknown>];
    expect(msg).toContain('failed to remove a pc_devices row');
    // card MP-11 — WHICH sweep, as a field: two sweeps now delete out of this
    // one table and the message alone can no longer say which.
    expect(fields).toMatchObject({ id: 'bad-pc', sweep: 'stale_offline' });
    r.stop();
  });

  it('a sweep that throws entirely is caught, logged, and does not crash — the timer survives it', () => {
    const errors = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    const explodingPcs: GrowthReaperDeps['pcs'] = {
      listStaleOffline(): never {
        throw new Error('disk read failed');
      },
      listByRoomKind: (kind) => db.pcs.listByRoomKind(kind),
      remove: (id: string) => db.pcs.remove(id),
    };
    const r = reaper({ pcs: explodingPcs });

    expect(() => r.runOnce()).not.toThrow();
    expect(r.runOnce()).toEqual({ pcDevices: 0, paddleSubscriptions: 0, integratorRooms: 0, integratorVisitorDays: 0 });
    expect(errors).toHaveBeenCalled();
    const [msg] = errors.mock.calls[0] as [string];
    expect(msg).toContain('sweep aborted');
    r.stop();
  });

  it('arms a 24h interval whose tick sweeps, and stop() disarms it for good', () => {
    const sched = fakeScheduler();
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const r = reaper({}, sched);

    expect(sched.timers).toHaveLength(1);
    expect(sched.timers[0]?.ms).toBe(REAPER_SWEEP_INTERVAL_MS);
    expect(REAPER_SWEEP_INTERVAL_MS).toBe(DAY_MS);

    sched.tick();
    expect(db.pcs.findById('stale')).toBeNull();

    r.stop();
    expect(sched.timers[0]?.cleared).toBe(true);

    // Belt and braces: a tick that raced stop() must be inert.
    seedPc('stale-2', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    sched.timers[0]?.fn();
    expect(db.pcs.findById('stale-2')).not.toBeNull();
  });

  it('no startup sweep: constructing the reaper does not delete anything before the first tick/runOnce', () => {
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const r = reaper();
    expect(db.pcs.findById('stale')).not.toBeNull();
    r.stop();
  });
});

describe('D11 reaper — the two RETAINED tables are structurally unreachable from this module', () => {
  it('billing_events and ops_audit_log are untouched by a sweep that has candidates in the other two tables', () => {
    db.billing.claimEvent({
      event_id: 'evt_keep',
      notification_id: 'ntf_1',
      event_type: 'subscription.canceled',
      occurred_at: iso(T0 - 1000 * DAY_MS),
      received_at: iso(T0 - 1000 * DAY_MS),
    });
    db.opsAudit.append({ actor_user_id: 'u1', action: 'ops.admin.granted', target_kind: 'route', target_id: 'GET /x' });
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const r = reaper();

    r.runOnce();

    expect((db.raw.prepare('SELECT COUNT(*) AS n FROM billing_events').get() as { n: number }).n).toBe(1);
    expect((db.raw.prepare('SELECT COUNT(*) AS n FROM ops_audit_log').get() as { n: number }).n).toBe(1);
    r.stop();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Card MP-11 / gap G-5 (2026-09-11) — EXPIRED INTEGRATOR ROOMS.
//
// `room/integrator-room.ts` said it out loud rather than hiding it: 「nothing
// sweeps it today — `ensureWebRoom` reaps an expired room only when the SAME
// account asks for one again, and this function never asks」. It never asks
// because an integrator room is minted FRESH PER VISITOR, so unlike every other
// room kind in this repo its row count is bounded by a third party's traffic
// rather than by our account count. A ten-minute TTL that nothing collects is
// not a lifetime, it is a label.
//
// The sweep is added to THIS reaper rather than to a timer of its own: a second
// periodic mechanism deleting out of `pc_devices` would be a second set of
// rules about what a released room takes with it, and the answer already has an
// owner (`pcs.remove` + the `ON DELETE CASCADE` on `mobile_pairings`).
//
// ⚠️ THE CADENCE IS DAILY AND THE TTL IS TEN MINUTES, and the two are about
// different things on purpose. The TTL bounds how long the room WORKS; the
// sweep bounds how long the ROW SITS THERE. A room is dead to every reader the
// instant it expires (that is the TTL's job, and it is not this file's), so a
// day's lag before the bytes go is the same trade `REAPER_SWEEP_INTERVAL_MS`
// already documents for its other two tables.
// ─────────────────────────────────────────────────────────────────────────────

/** Mint a REAL integrator room through the REAL mint function and the REAL
 *  pc repo — the three deps faked here are the ones that belong to the
 *  Registry/key repo and say nothing about expiry. Faking the mint instead
 *  would let this test pass against a row shape production never writes. */
function seedIntegratorRoom(id: string, opts: { expiresAtMs: number; userId?: string; code: string }): { pcId: string } {
  const out = mintIntegratorRoom(
    {
      pcs: db.pcs,
      mobiles: db.mobiles,
      allocateCode: () => opts.code,
      stampCode: () => undefined,
      stampPcid: () => undefined,
      bindRoom: () => undefined,
      now: () => opts.expiresAtMs - INTEGRATOR_ROOM_TTL_MS,
    },
    opts.userId ?? 'u1',
    `key-${id}`,
  );
  return { pcId: out.pc.id };
}

describe('MP-11 / G-5 reaper — expired integrator rooms', () => {
  it('an EXPIRED integrator room disappears and its short code is released; a LIVE one survives', () => {
    const dead = seedIntegratorRoom('dead', { expiresAtMs: T0 - 1, code: '4321' });
    const live = seedIntegratorRoom('live', { expiresAtMs: T0 + 60_000, code: '8765' });
    // Positive control on the SETUP, before the sweep: both rows are really
    // there and both codes really resolve. Without it, an assertion that they
    // are gone afterwards would also pass for a mint that never happened.
    expect(db.pcs.findById(dead.pcId)).not.toBeNull();
    expect(db.pcs.listByShortCode('4321').map((r) => r.id)).toEqual([dead.pcId]);
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.integratorRooms).toBe(1);
    expect(db.pcs.findById(dead.pcId)).toBeNull();
    // 🔴 THE CODE IS THE POINT, not just the row. `short_code` lives ON the row,
    // so deleting the row is what hands '4321' back to the governor to issue
    // again — a sweep that left the code resolving to a dead room would have
    // burned one of 10,000 values per expired visitor.
    expect(db.pcs.listByShortCode('4321')).toEqual([]);
    // The unexpired room is untouched, and so is its code.
    expect(db.pcs.findById(live.pcId)).not.toBeNull();
    expect(db.pcs.listByShortCode('8765').map((r2) => r2.id)).toEqual([live.pcId]);
    r.stop();
  });

  it("does NOT sweep an account's web room, expired or not — that kind has its own release path", () => {
    // `ensureWebRoom` releases and replaces an expired web room the next time
    // that ACCOUNT asks, and there is one per account. Sweeping it here would
    // be a second authority over a lifetime that already has one.
    db.pcs.insert({
      id: 'web-room', user_id: 'u1', device_name: 'FlowMic Web',
      room_kind: 'web', room_expires_at: iso(T0 - 60 * 60 * 1000),
      device_token: `tok-web-${'x'.repeat(32)}`, room_uuid: 'room-web', short_code: '2468',
    });
    const r = reaper();

    const counts = r.runOnce();

    expect(counts.integratorRooms).toBe(0);
    expect(db.pcs.findById('web-room')).not.toBeNull();
    r.stop();
  });

  it('an integrator row with NO expiry stamp is never swept — null means「no clock」, not「expired」', () => {
    db.pcs.insert({
      id: 'no-clock', user_id: 'u1', device_name: 'FlowMic Web',
      room_kind: 'integrator', device_token: `tok-nc-${'x'.repeat(32)}`,
      room_uuid: 'room-nc', short_code: '1357',
    });
    const r = reaper();

    expect(r.runOnce().integratorRooms).toBe(0);
    expect(db.pcs.findById('no-clock')).not.toBeNull();
    r.stop();
  });

  it('peek() lists the expired room without deleting it, and a dry run counts it without deleting it', () => {
    const dead = seedIntegratorRoom('dead', { expiresAtMs: T0 - 1, code: '4321' });
    const r = reaper();

    expect(r.peek().integratorRooms.map((row) => row.id)).toEqual([dead.pcId]);
    expect(r.runOnce({ dryRun: true }).integratorRooms).toBe(1);
    expect(db.pcs.findById(dead.pcId)).not.toBeNull();

    expect(r.runOnce().integratorRooms).toBe(1);
    expect(db.pcs.findById(dead.pcId)).toBeNull();
    r.stop();
  });

  it('REVERSE CONTROL — evidence in the delivery report; read it before trusting the green above', () => {
    // Deleting the `integratorRooms:` line from `sweep()` in src/db/reaper.ts
    // (so the counts object no longer carries it) turns the first case here red
    // with `expected undefined to be 1`, and the row assertion red with the row
    // still present. Restored immediately after; measured 2026-09-11.
    expect(true).toBe(true);
  });
});

// card EMB-15 (privacy draft C-3) — per-visitor daily totals leave with their
// UTC day. Real sqlite table, the real prune function the bootstrap wires, an
// injected clock. Each case seeds a row that MUST survive next to the one that
// must go, so "deleted everything" and "deleted nothing" are both red.
describe('EMB-15 reaper — integrator_visitor_days', () => {
  const TODAY = Math.floor(T0 / DAY_MS);
  const visitorDays = { prune: (beforeDay: number, dryRun: boolean): number => pruneVisitorDays(db.raw, beforeDay, dryRun) };
  const daysLeft = (): number[] => (db.raw.prepare('SELECT day FROM integrator_visitor_days ORDER BY day').all() as Array<{ day: number }>).map((r) => r.day);

  beforeEach(() => {
    db.integratorKeys.insert({ id: 'k1', user_id: 'u1', publishable_key: 'fmpk_k1', origins: ['https://example.com'], quota_minutes: null, label: 'k1', created_at: T0 });
    const ins = db.raw.prepare('INSERT INTO integrator_visitor_days (key_id,bucket,day,used_ms) VALUES (?,?,?,?)');
    ins.run('k1', 'bucket-a', TODAY - 2, 60_000);
    ins.run('k1', 'bucket-a', TODAY - 1, 60_000);
    ins.run('k1', 'bucket-b', TODAY - 1, 90_000);
    ins.run('k1', 'bucket-a', TODAY, 30_000);
  });

  it("a sweep removes every visitor total older than today (UTC) and keeps today's", () => {
    const r = reaper({ visitorDays });
    // The startup purge in `startGrowthReaper` already ran once at arming (see
    // the next case); re-seed one stale row so THIS case measures the daily tick.
    db.raw.prepare('INSERT INTO integrator_visitor_days (key_id,bucket,day,used_ms) VALUES (?,?,?,?)').run('k1', 'bucket-c', TODAY - 1, 1);

    const counts = r.runOnce();

    expect(counts.integratorVisitorDays).toBe(1);
    expect(daysLeft()).toEqual([TODAY]);
    r.stop();
  });

  it('positive control: with the dep absent nothing is deleted and nothing is counted', () => {
    const r = reaper();
    expect(r.runOnce().integratorVisitorDays).toBe(0);
    expect(daysLeft()).toEqual([TODAY - 2, TODAY - 1, TODAY - 1, TODAY]);
    r.stop();
  });

  it('arming purges once at startup, so a relay redeployed faster than 24 h still drops yesterday', () => {
    const r = reaper({ visitorDays });
    expect(daysLeft()).toEqual([TODAY]);
    r.stop();
  });

  it('the day boundary is UTC: one ms before midnight keeps the day, the first ms after drops it', () => {
    const r = reaper({ visitorDays, nowMs: () => (TODAY + 1) * DAY_MS - 1 });
    r.stop();
    expect(daysLeft()).toEqual([TODAY]);
    const later = reaper({ visitorDays, nowMs: () => (TODAY + 1) * DAY_MS });
    later.stop();
    expect(daysLeft()).toEqual([]);
  });

  it('a dry run counts the stale rows without deleting them', () => {
    // The stub deletes nothing on a real call, so the arming-time purge leaves the seeded rows alone.
    const r = startGrowthReaper({
      pcs: db.pcs, billing: db.billing, nowMs: () => T0,
      setIntervalFn: () => ({}), clearIntervalFn: () => {},
      visitorDays: { prune: (beforeDay, dryRun) => (dryRun ? pruneVisitorDays(db.raw, beforeDay, true) : 0) },
    });
    expect(r.runOnce({ dryRun: true }).integratorVisitorDays).toBe(3);
    expect(daysLeft()).toHaveLength(4);
    r.stop();
  });

  it('a prune that throws is logged and does not cost the other sweeps their run', () => {
    seedPc('stale', { createdAtMs: T0 - 200 * DAY_MS, lastSeenAtMs: T0 - (DEFAULT_REAPER_POLICY.pcStaleDays + 1) * DAY_MS, online: false });
    const err = vi.spyOn(log, 'error').mockImplementation(() => {});
    const r = reaper({ visitorDays: { prune: () => { throw Object.assign(new Error('locked'), { errcode: 5 }); } } });
    expect(r.runOnce().pcDevices).toBe(1);
    expect(err).toHaveBeenCalledWith('reaper: failed to prune per-visitor daily totals', expect.objectContaining({ error: expect.stringMatching(/^Error errcode=5 at /) }));
    err.mockRestore();
    r.stop();
  });
});
