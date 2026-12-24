// SPEC-REF:
//   ../schema-trial.ts TRIAL_COMPOSE_CALLS_SQL (the table and why it exists)
//   ../../billing/trial-compose-gate.ts (the one consumer)

import type { DatabaseSync } from 'node:sqlite';

export interface TrialComposeCallsRepo {
  /** Every call this identity ever made. */
  callsBy(trialUserId: string): number;
  /** Every call sent from this page's room, whoever sent it. */
  callsFrom(pageUserId: string): number;
  /** Calls of all identities on `day` ('YYYY-MM-DD', UTC). */
  callsOn(day: string): number;
  /** The part of `callsOn` made by identities that never passed the human check. */
  uncheckedCallsOn(day: string): number;
  /** Count one call. */
  add(trialUserId: string, pageUserId: string, day: string): void;
  /** When speech of this identity was last counted, in ms since the epoch, or
   *  null when it never was. Read off `usage_records`, the one meter. A call to
   *  the model that is metered on the same row moves this time as well. */
  lastCountedAt(trialUserId: string): number | null;
}

export function makeTrialComposeCallsRepo(db: DatabaseSync): TrialComposeCallsRepo {
  const byIdentity = db.prepare('SELECT COALESCE(SUM(calls),0) AS n FROM trial_compose_calls WHERE trial_user_id=?');
  const byPage = db.prepare('SELECT COALESCE(SUM(calls),0) AS n FROM trial_compose_calls WHERE page_user_id=?');
  const byDay = db.prepare('SELECT COALESCE(SUM(calls),0) AS n FROM trial_compose_calls WHERE day=?');
  const uncheckedByDay = db.prepare(
    `SELECT COALESCE(SUM(c.calls),0) AS n FROM trial_compose_calls c
       JOIN trial_unchecked u ON u.anon_user_id = c.trial_user_id WHERE c.day=?`,
  );
  const bump = db.prepare(
    `INSERT INTO trial_compose_calls (trial_user_id, page_user_id, day, calls) VALUES (?,?,?,1)
     ON CONFLICT(trial_user_id, page_user_id, day) DO UPDATE SET calls = calls + 1`,
  );
  // Rows of an identity that is gone have one reader left, the total of their day.
  const dropFinished = db.prepare(
    `DELETE FROM trial_compose_calls WHERE day < ? AND trial_user_id NOT IN (SELECT id FROM users)
        AND page_user_id NOT IN (SELECT id FROM users)`,
  );
  const last = db.prepare('SELECT MAX(updated_at) AS at FROM usage_records WHERE user_id=? AND stt_minutes > 0');
  const n = (row: unknown): number => Number((row as { n?: unknown } | undefined)?.n ?? 0);
  return {
    callsBy: (trialUserId) => n(byIdentity.get(trialUserId)),
    callsFrom: (pageUserId) => n(byPage.get(pageUserId)),
    callsOn: (day) => n(byDay.get(day)),
    uncheckedCallsOn: (day) => n(uncheckedByDay.get(day)),
    add(trialUserId, pageUserId, day): void {
      if (n(byDay.get(day)) === 0) dropFinished.run(day);
      bump.run(trialUserId, pageUserId, day);
    },
    lastCountedAt(trialUserId): number | null {
      const at = (last.get(trialUserId) as { at?: unknown } | undefined)?.at;
      const ms = typeof at === 'string' ? Date.parse(at) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    },
  };
}
