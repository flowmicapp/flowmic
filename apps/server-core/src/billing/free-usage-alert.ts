// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §6 (change it before this file)
//   docs/decisions/2026-12-28-owner-price-minutes-and-local-recognition-order.md (Why)
//
// One WARN line for the people who run the relay when the free accounts together have used
// 5,000 minutes of our recognition in a calendar month, and one when they have sent
// 100,000,000 tokens to our model. They refuse nobody and nothing reads them back. There is
// no path that carries an alert to a person (docs/rebuild/10-OPS-DEPLOY.md §7.2), so whoever
// wants to know has to look in the log. A single account that sends far more than ordinary
// use has its own line: ./account-sent-alert.ts.

import type { UsageEventsRepo } from '../db/repos/usage-events.repo';
import { log } from '../log';
import { errorPlace } from '../obs/no-text';

export const FREE_MINUTES_ALERT_AT = 5_000;
export const FREE_TOKENS_SENT_ALERT_AT = 100_000_000;
export const FREE_USAGE_ALERT_INTERVAL_MS = 60 * 60 * 1000;

export interface FreeUsageAlert {
  runOnce(): void;
  stop(): void;
}

export function startFreeUsageAlert(deps: {
  events: Pick<UsageEventsRepo, 'managedUseByAccount'>;
  /** Nobody pays for this account now: its plan reads free (permanent_free included). */
  isFree: (userId: string) => boolean;
  /** The account that pays for the website trial; it is one of the free ones, and its
   *  share is named because it moves with the visitors and not with the accounts. */
  trialPayerUserId: string | null;
  nowMs?: () => number;
  setIntervalFn: (fn: () => void, ms: number) => unknown;
  clearIntervalFn: (handle: unknown) => void;
}): FreeUsageAlert {
  const now = deps.nowMs ?? Date.now;
  // In memory on purpose: a relay that restarts later in the month says it once more,
  // which is better than a month in which a restart swallowed it.
  // One each: having said the one must not keep the other from being said.
  let minutesSaidFor: string | null = null;
  let tokensSaidFor: string | null = null;

  function runOnce(): void {
    try {
      const at = new Date(now());
      const month = at.toISOString().slice(0, 7);
      if (minutesSaidFor === month && tokensSaidFor === month) return;
      const [y, m] = [at.getUTCFullYear(), at.getUTCMonth()];
      const free = deps.events.managedUseByAccount(Date.UTC(y, m, 1), Date.UTC(y, m + 1, 1))
        .filter((r) => deps.isFree(r.user_id));
      const website = free.filter((r) => r.user_id === deps.trialPayerUserId);

      const minutes = (rows: typeof free): number => Math.floor(rows.reduce((sum, r) => sum + r.stt_ms, 0) / 60_000);
      if (minutesSaidFor !== month && minutes(free) >= FREE_MINUTES_ALERT_AT) {
        log.warn('free accounts together reached the monthly number of speech minutes we asked to be told about', {
          month, alert_at: FREE_MINUTES_ALERT_AT, minutes: minutes(free),
          accounts: free.filter((r) => r.stt_ms > 0).length, website_trial_minutes: minutes(website),
        });
        minutesSaidFor = month;
      }

      const sent = (rows: typeof free): number => rows.reduce((sum, r) => sum + r.tokens_in, 0);
      if (tokensSaidFor !== month && sent(free) >= FREE_TOKENS_SENT_ALERT_AT) {
        log.warn('free accounts together sent the monthly number of tokens to the model we asked to be told about', {
          month, alert_at: FREE_TOKENS_SENT_ALERT_AT, tokens_sent: sent(free),
          accounts: free.filter((r) => r.tokens_in > 0).length, website_trial_tokens_sent: sent(website),
        });
        tokensSaidFor = month;
      }
    } catch (err) {
      // On a timer: an error that nobody catches here would end the relay.
      log.error('free usage: could not be added up', { error: errorPlace(err) });
    }
  }

  const handle = deps.setIntervalFn(runOnce, FREE_USAGE_ALERT_INTERVAL_MS);
  return { runOnce, stop: () => deps.clearIntervalFn(handle) };
}
