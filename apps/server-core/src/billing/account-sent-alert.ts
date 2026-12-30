// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6 (change it before this file)
//   docs/decisions/2026-12-28-owner-plan-minutes-and-token-ceilings.md
//
// One WARN line for the people who run the relay when a single account has sent more
// tokens to our model in its cycle than 15,000 for every minute of its plan. Ordinary use
// is 2,000 a minute, and the ceiling that refuses is 250,000 (./plans.ts), so the line comes
// long before it: somebody looks at the account and decides. It refuses nobody.
//
// Asked where usage is written down and not on a timer: the total only grows, so it passes
// the number once in a cycle, whenever the relay was restarted, and nothing has to be
// remembered. A replica forwards what was used and does not write it, so the line is always
// the writer's (../node/node-runtime.ts hands this to both trackers that write).

import type { UsageRecord } from '../db/repos/usage.repo';
import { log } from '../log';
import { errorPlace } from '../obs/no-text';
import type { PlanLimits } from './plans';

export const SENT_ALERT_PER_MINUTE = 15_000;

/** [record] is the row of the cycle after [added] tokens were counted in it. Never throws:
 *  a line for us must not be able to undo a charge. */
export type NoteTokensSent = (userId: string, record: UsageRecord, added: number) => void;

export function makeAccountSentAlert(
  limitsOf: (userId: string) => Pick<PlanLimits, 'stt_minutes' | 'llm_tokens_in'>,
): NoteTokensSent {
  return (userId, record, added) => {
    try {
      const limits = limitsOf(userId);
      const alertAt = limits.stt_minutes * SENT_ALERT_PER_MINUTE;
      const sent = record.llm_tokens_in;
      if (sent <= alertAt || sent - added > alertAt) return;
      log.warn('an account sent more tokens to the model in its cycle than we asked to be told about', {
        user_id: userId, cycle: record.month, alert_at: alertAt, tokens_sent: sent, ceiling: limits.llm_tokens_in,
      });
    } catch (err) {
      log.error('tokens sent by one account: could not be compared', { error: errorPlace(err) });
    }
  };
}
