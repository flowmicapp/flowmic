// SPEC-REF:
//   docs/archive/strategy/2026-07-23-mock-billing-design.md §3 (STT/LLM interception: exactly
//     1 each at the audio:start / compose:start entries; standalone NOOP; BYOK exempt
//     from checks), §8 (Pro-tier STT is also intercepted now, no longer escaping via
//     Infinity)
//   docs/archive/strategy/2026-08-01-d1-paddle-sandbox-design.md §6.1-bis (quota comes from
//     BillingService.effectiveLimits, no longer back-derived from plan)
//   CLAUDE.md red line: over-quota only fails loud with an upgrade prompt
//     (QUOTA_EXCEEDED), silent downgrade is forbidden
//   Ported enforcement mechanism from legacy billing/quota-guard.ts.
//
// ensureQuota is called from EXACTLY TWO production sites (audio:start entry
// kind='stt', compose:start entry kind='llm'). Standalone NOOPs at the top so a
// misconfigured caller cannot enforce quotas off-mode. Over-quota throws a
// ServerError('QUOTA_EXCEEDED'). Every tier's STT is finite and DOES throw at the
// ceiling — no silent Infinity escape.
//
// 🔴 2026-08-07 CORRECTION (anti-façade ④), ITSELF CORRECTED 2026-09-02 (audit
// P1 F5) — the STT half below described a real gap that QTA-1 (2026-08-15)
// already closed; this paragraph sat stale for three weeks. Both sites are
// now symmetric:
//   · kind='llm' — the phone renders it: `aiErrorCode` in
//     apps/mobile/lib/src/settings/strings/compose_strings.dart, case
//     'QUOTA_EXCEEDED' (nine languages, NO upgrade CTA). In clients after 0.5.13 it
//     names the safety limit against abuse and the address to write to; older
//     clients say the AI quota is used up. Pinned on the phone by
//     apps/mobile/test/compose_error_copy_binding_test.dart.
//   · kind='stt' — ALSO RENDERED, since QTA-1: `audio.handler.ts`'s
//     `refuseStart` (not the ack — the phone's `audio:start` really is
//     fire-and-forget, `ptt_session.dart`'s `transport.emit`, not
//     `emitWithAck`, and that part of the old paragraph was correct) instead
//     emits a live `stt:error` the phone already listens on; the mobile side
//     renders `sttStallQuotaExceeded`
//     (apps/mobile/lib/src/settings/strings/recording_strings.dart) —
//     deliberately NOT routed through the generic engine-error sentence, so a
//     healthy engine is never blamed for an account ceiling.
// permanent_free's real STT ceiling, max's minutes (owner's 2026-08-07 ruling),
// is therefore a spoken refusal today, not a silent one.
//
// 0.2.38 (D1 §6.1-bis) — this guard used to take `{ effectivePlan }` and look the
// numbers up itself via `planLimits(plan)`. It now takes `{ effectiveLimits }` and
// asks for the NUMBERS. The difference is not cosmetic: `users.permanent_free` is
// an EXEMPTION, not a tier, so it has no `Plan` to be expressed as — owner's
// account resolves to `plan:'free'` on purpose (he bought nothing), and a guard
// that re-derives limits from that tier would enforce free's minutes on the one
// account the flag exists to leave alone. Asking the single solver for the limits
// removes the second derivation entirely.

import type { ServerMode } from '@flowmic/protocol';
import { ServerError } from '../errors';
import type { PlanLimits } from './plans';
import { continuousCapMsFrom } from './session-cap';
import type { UsageRepo } from '../db/repos/usage.repo';

export type QuotaKind = 'stt' | 'llm';

/** One thing that is counted against one ceiling. */
interface Budget { what: string; limit: number; used: number }

export interface PlanLookup {
  /** EFFECTIVE limits for this user — post subscription-expiry, post unlock-all,
   *  post permanent_free exemption. MUST be `BillingService.effectiveLimits`, the
   *  single solver; never `planLimits(...)` re-derived from a tier. */
  effectiveLimits(user_id: string): PlanLimits;
  /** Which bucket this account is metering into at `atMs` — the SAME answer the
   *  meter writes to. MUST be `BillingService.usagePeriodKey`, the single place
   *  that knows the account's cycle anchor (owner 2026-09-05); a calendar-month
   *  key re-derived here would read a bucket the meter never writes. */
  usagePeriodKey(user_id: string, atMs: number): string;
}

export interface QuotaGuard {
  ensureQuota(user_id: string, kind: QuotaKind): void;
  remainingSttMs(user_id: string): number;
  /**
   * Card G-8 — how long ONE SITTING may run for this account, in ms, or
   * `Infinity` for 「no length ceiling here」.
   *
   * 🔴 IT LIVES ON THIS INTERFACE AND NOT BESIDE IT, for one reason: this is
   * the object that already holds {@link PlanLookup.effectiveLimits}, the
   * SINGLE solver (see this file's header — a guard that re-derived limits from
   * a tier name would enforce free's numbers on the one account the
   * `permanent_free` exemption exists to leave alone). A second reader of
   * `continuous_minutes` on the recording path would be a second answer to
   * 「what is this account's ceiling」, and the phone is already reading the
   * first one off `/api/cloud/summary` (`http/console-routes.ts`, same solver).
   * One number, two enforcers.
   *
   * ⚠️ IT IS NOT A QUOTA and it is not metered: nothing spends it, it does not
   * shrink, and the next press gets the whole thing back. It sits on this
   * interface because of WHO CAN ANSWER IT, not because of what it is — see
   * `billing/session-cap.ts` for why it must never enter
   * `cappedRemainingSttMs`.
   */
  continuousCapMs(user_id: string): number;
}

export function makeQuotaGuard(
  usageRepo: UsageRepo,
  planLookup: PlanLookup,
  config: { mode: ServerMode; now?: () => number },
): QuotaGuard {
  const clock = config.now ?? Date.now;
  /** What is spent against what, in the order in which it is asked. 'stt' has one
   *  answer, 'llm' two: written, then sent. */
  function budgets(user_id: string, kind: QuotaKind): Budget[] {
    const limits = planLookup.effectiveLimits(user_id);
    const rec = usageRepo.get(user_id, planLookup.usagePeriodKey(user_id, clock()));
    // 🔴 owner 2026-08-14: the LLM budget accrues on OUTPUT tokens ONLY.
    // `llm_tokens_in` stays fully RECORDED (usage_records / usage_events / the ops
    // routes all keep both columns) but is REFERENCE, never charged: input volume
    // is dominated by our own prompt scaffolding and by provider-tokenizer
    // differences across languages (the same sentence can cost ~2x more tokens on
    // one provider/language than another) — neither of which the user chose.
    // ⚠️ This line summed `llm_tokens_in + llm_tokens_out` from 2026-07-23 until
    // 2026-08-14; that sum was the original design, retired by
    // docs/decisions/2026-08-14-owner-llm-token-budget-output-only.md. The pin
    // test 「INPUT tokens alone never consume the LLM budget」 (plan-view-
    // resolution.test.ts) is what turns a quiet re-sum here red.
    // ⚠️ 2026-12-28 (owner; docs/decisions/2026-12-28-owner-plan-minutes-and-token-
    // ceilings.md, book 22 §4.6): input has a safety ceiling OF ITS OWN, because what
    // malicious use of it could cost us had no end (900,000 characters in one request,
    // measured 2026-12-24). The two are still never added up, and the test named above
    // pins that.
    if (kind === 'stt') return [{ what: 'stt', limit: limits.stt_minutes, used: rec?.stt_minutes ?? 0 }];
    return [
      { what: 'llm', limit: limits.llm_tokens, used: rec?.llm_tokens_out ?? 0 },
      { what: 'llm input', limit: limits.llm_tokens_in, used: rec?.llm_tokens_in ?? 0 },
    ];
  }
  return {
    ensureQuota(user_id, kind): void {
      if (config.mode !== 'saas') return; // standalone NOOP
      for (const { what, limit, used } of budgets(user_id, kind)) {
        if (!Number.isFinite(limit) || used < limit) continue;
        // The message names used/limit, no longer `plan=`: this guard no longer
        // knows the tier, and printing one it did not read would be a guess in a
        // diagnostic. The tier belongs to /api/cloud/subscription, which answers
        // it once.
        // ⚠️ 2026-08-07: 「The user-facing 「upgrade」 copy is the client's, keyed off
        // the code」 used to stand here and was false in both directions — no
        // client copy for 'stt' at all, and the 'llm' copy deliberately carries no
        // upgrade CTA. See the header for the two call sites and the open account.
        throw new ServerError('QUOTA_EXCEEDED', `${what} quota exceeded (used ${used}/${limit})`);
      }
    },
    /**
     * Card G-8 — the per-tier sitting length, resolved through the single
     * solver.
     *
     * 🔴 STANDALONE HAS NO LENGTH CEILING FROM THIS LAYER, and that is the same
     * line `remainingSttMs` above draws for the same reason: standalone is a
     * user's own machine with no commercial boundary at all, so a wall-clock
     * stop imposed by the relay would be a new way for somebody's own recording
     * to die with nothing bought or sold by it. `http/router.ts`'s
     * `/api/limits` still answers a NUMBER there (max's, today 30) so the
     * phone's own clock has something to arm — that route's own comment names
     * card A8 as the OPEN ruling: owner has not said what a standalone
     * instance's ceiling should be. Enforcing one here would be this window
     * answering that question by accident.
     *
     * ⚠️ So the threat model this closes is the SAAS one, which is the only one
     * that exists: 「far end pays」 (card MP-10) is a cloud-relay arrangement,
     * and a modified client burning somebody else's minutes needs a cloud relay
     * to burn them through.
     */
    continuousCapMs(user_id): number {
      if (config.mode !== 'saas') return Number.POSITIVE_INFINITY;
      return continuousCapMsFrom(planLookup.effectiveLimits(user_id));
    },

    remainingSttMs(user_id): number {
      if (config.mode !== 'saas') return Number.POSITIVE_INFINITY;
      const { limit, used } = budgets(user_id, 'stt')[0]!;
      if (!Number.isFinite(limit)) return Number.POSITIVE_INFINITY;
      return Math.max(0, limit - used) * 60_000;
    },
  };
}
