// window D1 Lane B — the three-tier quota table and its configurability (A1).
//
// Two things are under test and they fail in opposite directions:
//
//   ① the DEFAULTS are owner's table verbatim. A quota number that
//      drifts from the ruling is money: 60 vs 900 managed STT minutes is the
//      difference between 97% margin and a loss-leader.
//   ② every malformed override FAILS THE BOOT. The tempting implementation —
//      "if the JSON is bad, use the defaults" — produces the exact "configured but
//      not in effect" bug this repo names as its #1 shape: the operator sees their
//      config in the file, the server serves something else, and nothing says so.
//
// Plus the red line: pro and max must be identical on mobiles / history_days.
// That is asserted on the DEFAULTS and enforced on any RESOLVED table, so a
// config override cannot build the capability wall either.
//
// ⚠️ `pcs` LEFT the red line on 2026-08-02 (owner: FREE/PRO/MAX = 2/3/10,
// docs/decisions/2026-08-02-pc-instance-limit-2-3-10.md) and is now policed by a
// DIFFERENT machine check — finite + free ≤ pro ≤ max. Both are pinned below,
// including the direction each one fails in.

import { afterEach, describe, expect, it } from 'vitest';
import {
  PLAN_LIMITS,
  installPlanLimits,
  planLimits,
  resetPlanLimits,
  resolvePlanLimits,
} from '../src/billing/plans';

afterEach(() => {
  // A module-level table that a test installs and does not remove would leak
  // into every later test in this file.
  resetPlanLimits();
});

describe('default plan limits = the owner table', () => {
  it('free: 120 min / 1M written, 30M sent / 2 PC / 2 phone / 30 days / 10 min per session', () => {
    expect(PLAN_LIMITS.free).toEqual({
      stt_minutes: 120,
      llm_tokens: 1_000_000,
      llm_tokens_in: 30_000_000,
      pcs: 2,
      mobiles: 2,
      history_days: 30,
      // owner 2026-08-29 — the longest SINGLE continuous recording. A different
      // question from stt_minutes above (that one is the MONTHLY budget), and
      // free is where the two are closest: 10 against 120 (20 until 2026-12-28).
      continuous_minutes: 10,
    });
  });

  // 2026-08-27: 20M → 5M (docs/decisions/2026-08-27-owner-quota-gauge-and-token-caps.md).
  // 2026-09-23: 5M → 10M, 900 → 1000 min (docs/decisions/2026-09-23-owner-nr89-nr90-unshelve-price-and-token-caps.md).
  // 2026-12-28: 1000 → 1200 min (docs/decisions/2026-12-28-owner-plan-minutes-and-token-ceilings.md).
  it('pro: 1,200 min / 10M written, 300M sent / 3 PC / ∞ phone / 365 days', () => {
    expect(PLAN_LIMITS.pro).toEqual({
      stt_minutes: 1_200,
      llm_tokens: 10_000_000,
      llm_tokens_in: 300_000_000,
      pcs: 3,
      mobiles: Number.POSITIVE_INFINITY,
      history_days: 365,
      continuous_minutes: 30, // owner 2026-08-29
    });
  });

  // 2026-08-27: 100M → 15M (docs/decisions/2026-08-27-owner-quota-gauge-and-token-caps.md).
  // 2026-09-23: 15M → 50M; minutes stay 3,000 (docs/decisions/2026-09-23-owner-nr89-nr90-unshelve-price-and-token-caps.md).
  // 2026-12-28: 3,000 → 3,600 min (docs/decisions/2026-12-28-owner-plan-minutes-and-token-ceilings.md).
  it('max: 3,600 min / 50M written, 900M sent / 10 PC / ∞ phone / 365 days', () => {
    expect(PLAN_LIMITS.max).toEqual({
      stt_minutes: 3_600,
      llm_tokens: 50_000_000,
      llm_tokens_in: 900_000_000,
      pcs: 10,
      mobiles: Number.POSITIVE_INFINITY,
      history_days: 365,
      continuous_minutes: 30, // owner 2026-08-29 — same as pro, see the red line below
    });
  });

  // 🔴 D1 rule: for any plan/permission/quota change, the "name" and "the number that actually takes effect" must be asserted separately.
  // The three cases above assert the compiled-in DEFAULTS table (the "name" half:
  // what ships in the box). This one goes through planLimits() — the function every
  // enforcement site actually calls — so a re-cut that edited PLAN_LIMITS but left
  // the resolution path pointing somewhere stale would fail HERE and not there.
  it('🔴 the EFFECTIVE numbers (planLimits(), not the constant) carry the 2026-12-28 minutes', () => {
    expect(planLimits('free').stt_minutes).toBe(120);
    expect(planLimits('pro').stt_minutes).toBe(1_200);
    expect(planLimits('max').stt_minutes).toBe(3_600);
    // Reverse control: install a table that keeps every tier NAME and every other
    // cell identical while moving only the minute numbers. If this suite were
    // asserting labels rather than the enforced values, the next three lines would
    // still read 120/1200/3600 and the test would pass on a broken resolution path.
    installPlanLimits(resolvePlanLimits({
      free: { stt_minutes: 1 }, pro: { stt_minutes: 2 }, max: { stt_minutes: 3 },
    }));
    expect(planLimits('free').stt_minutes).toBe(1);
    expect(planLimits('pro').stt_minutes).toBe(2);
    expect(planLimits('max').stt_minutes).toBe(3);
    resetPlanLimits();
    expect(planLimits('pro').stt_minutes).toBe(1_200);
  });

  // 🔴 D-21 for NR-90 (owner 2026-09-23, docs/decisions/2026-09-23-owner-nr89-
  // nr90-unshelve-price-and-token-caps.md §1-3/§1-5). The `PLAN_LIMITS.*` cases
  // above are the "name" half. This is the "number that actually takes effect"
  // half for the written ceilings of NR-90 and the sent ones of 2026-12-28, read through BOTH resolution doors the
  // enforcement sites use: resolvePlanLimits() (what loadConfig installs) and
  // planLimits() (what quota-guard.ts / billing-service.ts call).
  it('🔴 the EFFECTIVE token ceilings, written 1M / 10M / 50M and sent 30M / 300M / 900M', () => {
    const resolved = resolvePlanLimits();
    expect([resolved.pro.llm_tokens, resolved.pro.llm_tokens_in]).toEqual([10_000_000, 300_000_000]);
    expect([resolved.max.llm_tokens, resolved.max.llm_tokens_in]).toEqual([50_000_000, 900_000_000]);
    expect(resolved.pro.stt_minutes).toBe(1_200);
    expect(resolved.max.stt_minutes).toBe(3_600);
    installPlanLimits(resolved);
    expect([planLimits('pro').llm_tokens, planLimits('pro').llm_tokens_in]).toEqual([10_000_000, 300_000_000]);
    expect([planLimits('max').llm_tokens, planLimits('max').llm_tokens_in]).toEqual([50_000_000, 900_000_000]);
    expect(planLimits('pro').stt_minutes).toBe(1_200);
    expect(planLimits('max').stt_minutes).toBe(3_600);
    expect([planLimits('free').llm_tokens, planLimits('free').llm_tokens_in]).toEqual([1_000_000, 30_000_000]);
    expect(planLimits('free').stt_minutes).toBe(120);
  });

  // 🔴 D1 rule again, for the number THIS card moved. The three `PLAN_LIMITS.*`
  // cases above are the "name" half — what the constant says. This is the "the number
  // that actually takes effect" half: `planLimits()` is the function room/registry.ts's
  // `deviceLimit` actually calls, so a re-cut that edited the constant and left
  // resolution stale fails HERE and not at the wall.
  it('🔴 the EFFECTIVE pcs ladder (planLimits(), not the constant) is 2/3/10', () => {
    expect(planLimits('free').pcs).toBe(2);
    expect(planLimits('pro').pcs).toBe(3);
    expect(planLimits('max').pcs).toBe(10);
    // Reverse control: install a table whose tier NAMES and every other cell are
    // untouched, moving ONLY the instance counts. A suite that asserted labels
    // instead of enforced values would still read 2/3/10 here and pass on a
    // broken resolution path.
    installPlanLimits(resolvePlanLimits({ free: { pcs: 1 }, pro: { pcs: 4 }, max: { pcs: 40 } }));
    expect(planLimits('free').pcs).toBe(1);
    expect(planLimits('pro').pcs).toBe(4);
    expect(planLimits('max').pcs).toBe(40);
    resetPlanLimits();
    expect(planLimits('max').pcs).toBe(10);
  });

  // 2026-08-29: `continuous_minutes` JOINED this line. owner priced it 10/30/30
  // — free is held back, but paying more than pro buys no additional recording
  // length. It is a convenience dimension in exactly the sense this test names,
  // and a later "max should get 60" would be a pricing ruling, not a refactor.
  it('🔴 pro and max stay identical on phones + retention + session length — the cloud sells convenience, never capability', () => {
    for (const key of ['mobiles', 'history_days', 'continuous_minutes'] as const) {
      expect(PLAN_LIMITS.max[key]).toBe(PLAN_LIMITS.pro[key]);
    }
    // Positive control: the two tiers ARE different — otherwise the assertion
    // above would also pass on a table where max was accidentally a copy of pro.
    expect(PLAN_LIMITS.max.stt_minutes).not.toBe(PLAN_LIMITS.pro.stt_minutes);
    expect(PLAN_LIMITS.max.llm_tokens).not.toBe(PLAN_LIMITS.pro.llm_tokens);
  });

  // 🔴 The narrowing itself, asserted as a FACT rather than left to the header.
  // owner 2026-08-02 ruled 2/3/10 explicitly; a later refactor that "restored
  // consistency" by making pro.pcs == max.pcs would undo a ruling silently.
  it('🔴 pcs is the ONE paid-tier difference beyond metered spend (owner 2026-08-02)', () => {
    expect(PLAN_LIMITS.pro.pcs).not.toBe(PLAN_LIMITS.max.pcs);
    // …and it is the only device/retention dimension that differs.
    expect(PLAN_LIMITS.pro.mobiles).toBe(PLAN_LIMITS.max.mobiles);
    expect(PLAN_LIMITS.pro.history_days).toBe(PLAN_LIMITS.max.history_days);
  });

  it('🔴 every tier has a FINITE pcs ceiling (an ∞ tier makes 2/3/10 unenforceable)', () => {
    for (const p of ['free', 'pro', 'max'] as const) {
      expect(Number.isFinite(PLAN_LIMITS[p].pcs)).toBe(true);
    }
  });

  it('the paid fair lines stay FINITE (no Infinity escape on metered spend)', () => {
    for (const p of ['free', 'pro', 'max'] as const) {
      expect(Number.isFinite(PLAN_LIMITS[p].stt_minutes)).toBe(true);
      expect(Number.isFinite(PLAN_LIMITS[p].llm_tokens)).toBe(true);
      expect(Number.isFinite(PLAN_LIMITS[p].llm_tokens_in)).toBe(true);
      expect(Number.isFinite(PLAN_LIMITS[p].history_days)).toBe(true);
      // 🔴 `continuous_minutes` is deliberately absent from INFINITY_ALLOWED
      // (see its doc in plans.ts). An ∞ session ceiling would not be a generous
      // tier — it would make the 128 MiB retained-audio cap the real limit,
      // reached by arithmetic nobody chose, with no number to show the user.
      expect(Number.isFinite(PLAN_LIMITS[p].continuous_minutes)).toBe(true);
    }
  });
});

describe('resolvePlanLimits — the happy paths', () => {
  it('no overrides = the defaults, but a fresh copy (callers cannot corrupt the source)', () => {
    const table = resolvePlanLimits();
    expect(table).toEqual(PLAN_LIMITS);
    table.free.stt_minutes = 9999;
    expect(PLAN_LIMITS.free.stt_minutes).toBe(120);
    expect(resolvePlanLimits().free.stt_minutes).toBe(120);
  });

  it('null and undefined both mean "nothing configured"', () => {
    expect(resolvePlanLimits(null)).toEqual(PLAN_LIMITS);
    expect(resolvePlanLimits(undefined)).toEqual(PLAN_LIMITS);
  });

  it('merges cell-by-cell — naming one number does not blank the rest of the tier', () => {
    const table = resolvePlanLimits({ free: { stt_minutes: 25 } });
    expect(table.free.stt_minutes).toBe(25);
    expect(table.free.llm_tokens).toBe(1_000_000); // untouched
    // What may be sent is the exception: it follows the minutes (see below).
    expect(table.free.pcs).toBe(2);
    expect(table.pro).toEqual(PLAN_LIMITS.pro); // untouched tier
  });

  it('"unlimited" is the JSON spelling of Infinity — for `mobiles` only now', () => {
    const table = resolvePlanLimits({ free: { mobiles: 'unlimited' } });
    expect(table.free.mobiles).toBe(Number.POSITIVE_INFINITY);
  });

  it('accepts 0 (a tier with no managed minutes is a real product decision)', () => {
    expect(resolvePlanLimits({ free: { stt_minutes: 0 } }).free.stt_minutes).toBe(0);
  });
});

// owner 2026-12-28; docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.1.
describe('the ceiling for what is sent follows the minutes, one rule for every tier; the written one does not', () => {
  const tokens = (over: unknown, plan: 'free' | 'pro' | 'max' = 'pro'): number[] => {
    const t = resolvePlanLimits(over)[plan];
    return [t.llm_tokens, t.llm_tokens_in];
  };

  it.each(['free', 'pro', 'max'] as const)('the written-out number of %s is the rule', (plan) => {
    expect(PLAN_LIMITS[plan].llm_tokens_in).toBe(PLAN_LIMITS[plan].stt_minutes * 250_000);
  });

  it.each(['free', 'pro', 'max'] as const)('🔴 all the minutes of %s, spoken in the most expensive way anybody could build, stay below both ceilings', (plan) => {
    // Sent, per minute: 242,000 with FlowMic Solo, presses of 2.5 seconds, a list of 100 words
    // with 8 misheard forms each, everything translated; an estimate from the prompts of a
    // built relay (independent review, 2026-12-28). The phone's heaviest ordinary one is 66,400.
    // Written: every word three times over (polish, second pass, translation) stays below 1,000.
    const { stt_minutes, llm_tokens, llm_tokens_in } = PLAN_LIMITS[plan];
    expect(stt_minutes * 242_000).toBeLessThan(llm_tokens_in);
    expect(stt_minutes * 1_000).toBeLessThan(llm_tokens);
  });

  it('a setting that moves the minutes alone moves what may be sent and leaves what may be written', () => {
    expect(tokens({ pro: { stt_minutes: 50 } })).toEqual([10_000_000, 12_500_000]);
    expect(tokens({ pro: { stt_minutes: 5_000 } })).toEqual([10_000_000, 1_250_000_000]);
    expect(tokens({ pro: { stt_minutes: 50 } }, 'max')).toEqual([50_000_000, 900_000_000]);
  });

  it('a number that is written wins, wherever it stands', () => {
    expect(tokens({ pro: { llm_tokens: 5 } })).toEqual([5, 300_000_000]); // a setting from before the new key
    expect(tokens({ pro: { llm_tokens_in: 7 } })).toEqual([10_000_000, 7]);
    expect(tokens({ pro: { llm_tokens: 5, llm_tokens_in: 7, stt_minutes: 50 } })).toEqual([5, 7]);
    expect(tokens({ pro: { stt_minutes: 50, llm_tokens: 5 } })).toEqual([5, 12_500_000]);
  });

  it.each(['free', 'pro', 'max'] as const)('🔴 a setting that names another cell of %s changes that cell and nothing else', (plan) => {
    const pcs = PLAN_LIMITS[plan].pcs + (plan === 'max' ? 1 : 0); // the ladder of computers has to stay one
    expect(resolvePlanLimits({ [plan]: { pcs } })).toEqual({ ...PLAN_LIMITS, [plan]: { ...PLAN_LIMITS[plan], pcs } });
    expect(resolvePlanLimits({ [plan]: { continuous_minutes: 7 } })[plan]).toEqual({ ...PLAN_LIMITS[plan], continuous_minutes: 7 });
  });

  it('a setting that names neither leaves the defaults; no minutes means nothing may be sent, unless it is written', () => {
    expect(tokens({ pro: { pcs: 4 } })).toEqual([10_000_000, 300_000_000]);
    expect(tokens({ free: { stt_minutes: 0 } }, 'free')).toEqual([1_000_000, 0]);
    expect(tokens({ free: { stt_minutes: 0, llm_tokens_in: 90 } }, 'free')).toEqual([1_000_000, 90]);
  });
});

describe('resolvePlanLimits — every malformed override FAILS THE BOOT', () => {
  const bad: Array<[string, unknown, RegExp]> = [
    ['not an object', 'free=10', /must be a JSON object/],
    ['an array', [{ free: {} }], /must be a JSON object/],
    ['unknown tier name', { enterprise: { stt_minutes: 1 } }, /unknown tier "enterprise"/],
    ['a tier name in the wrong case', { Pro: { stt_minutes: 1 } }, /unknown tier "Pro"/],
    ['a tier mapped to a scalar', { free: 10 }, /must map to an object/],
    ['unknown limit key', { free: { stt_min: 10 } }, /unknown limit "stt_min"/],
    ['a string value', { free: { stt_minutes: '10' } }, /must be a number/],
    ['a null value', { free: { stt_minutes: null } }, /must be a number/],
    ['a negative value', { free: { stt_minutes: -1 } }, /non-negative integer/],
    ['a fractional value', { free: { stt_minutes: 1.5 } }, /non-negative integer/],
    ['NaN', { free: { stt_minutes: Number.NaN } }, /non-negative integer/],
    ['Infinity on a metered dimension', { pro: { stt_minutes: Number.POSITIVE_INFINITY } }, /may not be Infinity/],
    ['"unlimited" on retention', { pro: { history_days: 'unlimited' } }, /may not be "unlimited"/],
    ['"unlimited" on tokens', { pro: { llm_tokens: 'unlimited' } }, /may not be "unlimited"/],
    ['"unlimited" on what may be sent', { pro: { llm_tokens_in: 'unlimited' } }, /pro\.llm_tokens_in may not be "unlimited"/],
    ['Infinity on what may be sent', { pro: { llm_tokens_in: Number.POSITIVE_INFINITY } }, /may not be Infinity/],
    ['a negative number of sent tokens', { free: { llm_tokens_in: -1 } }, /free\.llm_tokens_in must be a non-negative integer/],
    ['a misspelt key for what may be sent', { free: { llm_input_tokens: 5 } }, /unknown limit "llm_input_tokens" \(known: .*llm_tokens_in/],
    // 2026-08-02: `pcs` is a FINITE ladder now, so this is refused at the
    // "unlimited" door BY NAME rather than one line later by the ladder check —
    // an operator has to be told which rule they broke, not the nearest one.
    ['"unlimited" on pcs (a finite ladder since 2026-08-02)', { max: { pcs: 'unlimited' } }, /may not be "unlimited"/],
    ['Infinity on pcs', { max: { pcs: Number.POSITIVE_INFINITY } }, /may not be Infinity/],
  ];

  for (const [label, value, pattern] of bad) {
    it(`rejects ${label}`, () => {
      expect(() => resolvePlanLimits(value)).toThrow(pattern);
    });
  }

  it('names the offending tier and key in the message (an operator has to find it)', () => {
    expect(() => resolvePlanLimits({ max: { llm_tokens: 'lots' } })).toThrow(/max\.llm_tokens/);
  });

  it('🔴 refuses an override that would build a capability wall between pro and max', () => {
    expect(() => resolvePlanLimits({ max: { mobiles: 5 } })).toThrow(/capability wall/);
    expect(() => resolvePlanLimits({ pro: { history_days: 90 } })).toThrow(/capability wall/);
    // Positive control: moving BOTH paid tiers together is allowed — the rule is
    // "no wall", not "no change".
    const ok = resolvePlanLimits({ pro: { history_days: 180 }, max: { history_days: 180 } });
    expect(ok.pro.history_days).toBe(180);
    expect(ok.max.history_days).toBe(180);
  });

  // 🔴 The check that took `pcs`'s slot when it left NO_WALL_KEYS. Without it the
  // narrowing would be a hole: `{max:{pcs:5}}` used to be refused BY THE WALL and
  // nothing else was watching that cell.
  it('🔴 pcs must not shrink as tiers get more expensive (the ladder that replaced the wall)', () => {
    expect(() => resolvePlanLimits({ pro: { pcs: 99 } })).toThrow(/must not shrink/);
    expect(() => resolvePlanLimits({ free: { pcs: 5 } })).toThrow(/must not shrink/);
    expect(() => resolvePlanLimits({ max: { pcs: 1 } })).toThrow(/must not shrink/);
    // Positive control: a differently-shaped ladder is fine — the rule is
    // "never downhill", not "these exact three numbers".
    const ok = resolvePlanLimits({ free: { pcs: 1 }, pro: { pcs: 5 }, max: { pcs: 50 } });
    expect(ok.free.pcs).toBe(1);
    expect(ok.pro.pcs).toBe(5);
    expect(ok.max.pcs).toBe(50);
    // Flat is legal too (≤, not <): two tiers may carry the same count.
    expect(() => resolvePlanLimits({ pro: { pcs: 10 } })).not.toThrow();
  });

  it('names the tier in the ladder message (an operator has to find the cell)', () => {
    expect(() => resolvePlanLimits({ max: { pcs: 1 } })).toThrow(/pro\.pcs=3 but max\.pcs=1/);
  });

  it('free may differ from the paid tiers — that gap is the product', () => {
    const table = resolvePlanLimits({ free: { pcs: 1, history_days: 7 } });
    expect(table.free.pcs).toBe(1);
    expect(table.free.history_days).toBe(7);
  });
});

describe('the installed table is what planLimits() answers with', () => {
  it('defaults until something is installed', () => {
    expect(planLimits('pro').stt_minutes).toBe(1_200);
  });

  it('installPlanLimits changes every downstream reader in one move', () => {
    // This is the whole point of the seam: quota-guard / retention / registry /
    // billing-service all call planLimits(plan) with no config handle.
    installPlanLimits(resolvePlanLimits({ pro: { stt_minutes: 130 }, free: { stt_minutes: 3 } }));
    expect(planLimits('pro').stt_minutes).toBe(130);
    expect(planLimits('free').stt_minutes).toBe(3);
    expect(planLimits('max').stt_minutes).toBe(3_600); // untouched tier still resolves
  });

  it('resetPlanLimits restores the compiled-in defaults', () => {
    installPlanLimits(resolvePlanLimits({ free: { stt_minutes: 3 } }));
    resetPlanLimits();
    expect(planLimits('free').stt_minutes).toBe(120);
  });

  it('an unknown tier at runtime degrades to free rather than crashing a session', () => {
    // users.plan is a TEXT column: a hand-edited row can hold anything, and the
    // repo casts it. Whatever arrives, someone is mid-sentence — degrade, do not
    // throw. (Free is the safe direction: it under-grants, never over-grants.)
    expect(planLimits('enterprise' as never)).toEqual(PLAN_LIMITS.free);
  });
});
