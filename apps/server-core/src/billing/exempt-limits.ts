// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.2
//   ./billing-service.ts `effectiveLimits` (the one reader)
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// Split out of billing-service.ts on 2026-12-24 only because that file stood at the
// repo's 800-line cap, as billing-service-types.ts was on 2026-09-02. The comment and
// the numbers below are VERBATIM; `export` is the one word added. Where the comment
// says 「this file」, it means this one now: it does not import `PLAN_LIMITS` either.

import type { PlanLimits } from './plans';

/**
 * D1 §6.1-bis — the "exempt limits table" a `users.permanent_free = 1` account resolves to.
 *
 * 🔴 STILL NOT A TIER, and still not reachable from `planLimits()`. `plan` stays
 * `'free'`, `source` stays `'permanent_free'`, nothing is billed and no Paddle
 * row is written — "tier free + source permanent_free + quota capped at MAX".
 * What changed on 2026-08-07 is only the NUMBERS this resolves to.
 *
 * ── 🔴 2026-08-07 — THIS DELIBERATELY REVERSES A STANDING LESSON ─────────────
 * Ruling: docs/decisions/2026-08-07-owner-permanent-free-becomes-max-and-test-
 *         accounts-reset-to-free.md ① (owner, 2026-08-07).
 *
 * These cells used to be `Number.POSITIVE_INFINITY`, and CLAUDE.md still records
 * the D1-window lesson that produced them: "`permanent_free` must never map onto
 * a sellable tier (that would leave owner blocked by his own product)". owner
 * knew that and chose the other way, because the GROUND under the old table had
 * moved while the table itself did not:
 *
 *   · before the W1 engine switch, 「unlimited」 meant unlimited use of our OWN
 *     self-hosted engines — the cost was our own CPU;
 *   · after it (Soniox + DeepSeek), the SAME TABLE, not one character changed,
 *     came to mean 「unlimited spending of a VENDOR's money」 — and nobody ever
 *     re-consented to that new meaning.
 *
 * MAX is the highest tier we have ever sold, so it is already an 「enough」 upper
 * bound: capping here costs normal use nothing, but puts a FINITE number in front
 * of runaway spend from an accident or a fault. Of the two harms — 「owner blocked
 * by his own product」 (the old lesson) and 「owner's account can burn a vendor's
 * budget with no ceiling」 (today) — owner took the finite ceiling.
 *
 * ⚠️ DO NOT 「fix」 THIS BACK TO Infinity BY CITING THE OLD LESSON. It is not an
 * oversight, it is the ruling. Changing it back is owner's call, not a window's.
 *
 * ── why the numbers are WRITTEN OUT, not `= PLAN_LIMITS.max` ────────────────
 * They are max's numbers today, and test/plan-view-resolution.test.ts asserts
 * each cell against `PLAN_LIMITS.max` so the two cannot drift unnoticed. It is
 * still a COPY, on purpose, and this file deliberately does not import
 * `PLAN_LIMITS` at all so it cannot quietly become an alias:
 *
 *   ① `planLimits()` reads the ACTIVE table, which FLOWMIC_PLAN_LIMITS overrides
 *      at boot. Sourcing the ceiling from there would let an operator re-pricing
 *      the SELLABLE max tier move owner's SPEND CEILING as an invisible side
 *      effect — one value answering two questions, and it moves the very ceiling
 *      this table exists to hold. A deployment override must not reach here.
 *   ② aliasing the defaults (`= PLAN_LIMITS.max`) has the same defect one step
 *      later: the next re-pricing of max would silently re-price the exemption.
 *      The test makes that day a RED test and a DECISION instead.
 *
 * ⇒ if that test goes red, do not just copy the new numbers across. Ask whether
 *   the exemption should follow max — that is owner's question, not this file's.
 *
 * ── the two cells that did NOT change, and why ──────────────────────────────
 * `mobiles` is Infinity because MAX ITSELF IS Infinity there (pro and max are
 * identical on `mobiles` under the "the cloud sells convenience, never sells
 * capability" red line in plans.ts).
 * It is not an exception carved out for the exemption — copying max's numbers is
 * what put it there.
 *
 * `history_days` is 365 for the reason it always was, and that reason is
 * ARITHMETIC rather than policy: db/retention.ts computes `now - days*86400e3` as
 * a cutoff, so an infinite window makes that NaN — which compares false against
 * everything and would silently DISABLE the sweep instead of extending it. 365 is
 * also exactly max's value, so this cell needed no change either way.
 *
 * ⇒ THREE of the five cells moved (stt_minutes, llm_tokens, pcs); the other two
 *   already held max's values.
 *
 * 🔴 WHAT THIS TURNED ON. Every cell but `history_days` is read behind a
 * `Number.isFinite` short-circuit (quota-guard.ts `ensureQuota`/`remainingSttMs`,
 * room/registry.ts `deviceLimit`), so ∞ meant 「never enforced」 — those branches
 * were DEAD for an exempt account and are now live: QUOTA_EXCEEDED at 3,000 STT
 * minutes/month, QUOTA_EXCEEDED at 100M LLM tokens/month, and PCS_LIMIT_EXCEEDED
 * on the 11th PC. `mobiles` (still ∞) and `history_days` stay exactly as dead as
 * they were. (Max's numbers have moved since; the ones in force are the ones below.)
 */
export const EXEMPT_LIMITS: Readonly<PlanLimits> = {
  // owner 2026-12-28: mirrors MAX's 3,000 → 3,600, and its new ceiling for what is sent
  // (docs/decisions/2026-12-28-owner-plan-minutes-and-token-ceilings.md; 2026-08-07 ① rule)
  stt_minutes: 3_600,
  // owner 2026-08-27: mirrors MAX's re-cut 100M → 15M
  // (docs/decisions/2026-08-27-owner-quota-gauge-and-token-caps.md). Still a
  // deliberate copy, not an independent number — see the comment above this
  // constant.
  // owner 2026-09-23: mirrors MAX 15M → 50M (docs/decisions/2026-09-23-owner-nr89-nr90-unshelve-price-and-token-caps.md; 2026-08-07 ① rule)
  llm_tokens: 50_000_000,
  llm_tokens_in: 900_000_000,
  pcs: 10,
  mobiles: Number.POSITIVE_INFINITY,
  history_days: 365,
  // owner 2026-08-29 — mirrors MAX's 30. Still a deliberate copy, not an alias
  // (see the comment above this constant), and the plan-view-resolution pin
  // walks PLAN_LIMIT_KEYS, so this cell cannot silently fall behind max.
  //
  // 🔴 THIS CELL IS THE WHOLE REASON `continuous_minutes` IS A LIMIT KEY. The
  // owner's own account is the `permanent_free` one: its `plan` reads 'free'
  // while its numbers come from here. A tier-name lookup would hand the person
  // who has to test a 30-minute recording a 10-minute ceiling — the D1-window
  // defect ("permanent_free must never map onto a sellable tier") in a new
  // dimension. Being a key makes the exemption automatic instead of remembered.
  continuous_minutes: 30,
};
