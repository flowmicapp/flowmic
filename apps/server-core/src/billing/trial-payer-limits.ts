// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3 (change it before this file)
//   docs/decisions/2026-12-24-owner-trial-100-visitors-a-day.md
//   ./billing-service.ts `effectiveLimits` (the one reader) · ../bootstrap-web-room-deps.ts
//   `trialPayer` (the one author, from the FLOWMIC_WEB_ANON_* dials)
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// What the account that pays for the website trial needs in one cycle, so that for people
// who try it in earnest the site's own daily ceilings are the ones that end a day and the
// account never runs out first. Worked out from those ceilings: a number of its own could
// disagree with them. What may be SENT is the exception for people who do not: it is a
// ceiling against abuse, and abuse can reach it.

import { TRIAL_OUTPUT_HEADROOM } from '../compose/trial-output-limit';
import type { PlanLimits } from './plans';

/** The longest cycle (./usage-period.ts: from one monthly anniversary to the next). */
const CYCLE_DAYS = 31;

/** A day ends above its ceiling: whoever is speaking when it is reached finishes, with
 *  at most the 120 s that are his. Twice the ceiling holds for as many people speaking at
 *  that moment as the ceiling has two-minute shares (100 at 200 minutes), on every day. */
const DAY_WITH_OVERSHOOT = 2;

/** Text of a minute of speech, 50 bytes a second: more than the fastest ordinary speech
 *  in any of our languages. */
const BYTES_PER_MINUTE = 3_000;
/** Pieces of text in a minute of speech, 240 presses in 120 s being what one visitor gets. */
const PIECES_PER_MINUTE = 120;
/** The most the model may write for a minute of speech (../compose/trial-output-limit.ts):
 *  every piece twice (polish and its second attempt), and the second pass, which only
 *  text of a second and more gets. */
const CALLS_PER_MINUTE = 2 * PIECES_PER_MINUTE + 60;
const TOKENS_PER_SPOKEN_MINUTE = 3 * BYTES_PER_MINUTE + CALLS_PER_MINUTE * TRIAL_OUTPUT_HEADROOM;

/** Sent, for every minute. Lower than the plans' (./plans.ts): no Solo and no misheard forms here,
 *  so the heaviest ordinary use is a third of it, and no account is more open to abuse. */
const TRIAL_TOKENS_IN_PER_MINUTE = 100_000;

export interface TrialPayer {
  /** `users.id` of the account. */
  userId: string;
  /** It gets no less than this, whatever its plan says. */
  atLeast: Pick<PlanLimits, 'stt_minutes' | 'llm_tokens' | 'llm_tokens_in'>;
}

export function trialPayerNeeds(day: {
  /** The site's ceiling for speech without an account. */
  minutes: number;
  /** The site's ceiling for translate, organize and polishing a draft, and what one of them can write. */
  composeCalls: number;
  tokensPerCompose: number;
}): TrialPayer['atLeast'] {
  const minutes = day.minutes * DAY_WITH_OVERSHOOT;
  return {
    stt_minutes: CYCLE_DAYS * minutes,
    llm_tokens: CYCLE_DAYS * (minutes * TOKENS_PER_SPOKEN_MINUTE + day.composeCalls * day.tokensPerCompose),
    llm_tokens_in: CYCLE_DAYS * minutes * TRIAL_TOKENS_IN_PER_MINUTE,
  };
}

/** [limits] as they are for everybody else; for the paying account the three metered
 *  cells raised, never lowered. */
export function raisedForTrialPayer(limits: PlanLimits, userId: string, payer: TrialPayer | null | undefined): PlanLimits {
  if (!payer || payer.userId !== userId) return limits;
  return {
    ...limits,
    stt_minutes: Math.max(limits.stt_minutes, payer.atLeast.stt_minutes),
    llm_tokens: Math.max(limits.llm_tokens, payer.atLeast.llm_tokens),
    llm_tokens_in: Math.max(limits.llm_tokens_in, payer.atLeast.llm_tokens_in),
  };
}
