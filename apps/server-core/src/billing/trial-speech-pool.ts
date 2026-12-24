// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3 (change it before this file)
//   ../socket/handlers/audio.handler.ts (`start`) · ../socket/handlers/mobile.handler.ts (`spent`)
//   ../http/web-anon-routes.ts gate ⑥ (the same number, when an identity is made)
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// The site's daily ceiling for speech without an account, asked each time somebody
// is about to use some of it and not only when his identity is made.

import type { AuthContext } from '../auth/middleware';
import type { TrialLedger } from './trial-ledger';
import { trialSpeaker, type TrialSpeakerDeps } from './trial-speaker';

/** How many recordings of one identity may run at the same moment, the ones still
 *  waiting for their text included. It bounds the connections to the speech engine one
 *  person can hold open, not his seconds: those are held apart for him
 *  (./stt-allowance-pool.ts). Twelve lets somebody press every second while each text
 *  takes eleven; the slowest ordinary ending is 3 s for the engine's last words
 *  (`engine_flush_timeout_ms`) and 6 s for the polish (`POLISH_BUDGET_MAX_MS`). */
export const TRIAL_LIVE_RECORDINGS = 12;

/** How often one identity may press, over its whole life. Presses of one second with
 *  one word each and no pause make 120 of the 120 seconds; as many again for presses
 *  in which nothing was said. Three to five seconds a sentence, which is usual, make
 *  24 to 40. */
export const TRIAL_PRESSES = 240;

/** A recording whose end never reached `release` stops counting this long after its
 *  allowance would have ended it. */
const FORGET_AFTER_MS = 60_000;

export interface TrialSpeechRefusal {
  rule: 'identity' | 'global_daily' | 'unchecked_daily' | 'unchecked_cycle' | 'live_recordings' | 'around' | 'presses';
  count: number;
  limit: number;
}

export interface TrialSpeechPool<F = never> {
  /** Is today's ceiling reached for [identity]? Reads only. An identity nobody
   *  passed the human check for has two more, much lower. */
  spent(identity: string | null): TrialSpeechRefusal | null;
  /** null for a speaker the trial limits leave alone. Otherwise a refusal, or the
   *  call that ends this recording's place among the live ones; the press has then
   *  been counted. Throws when the database does. */
  start(auth: AuthContext, frame: F): { refusal: TrialSpeechRefusal } | { refusal: null; release(): void } | null;
}

export function makeTrialSpeechPool<F>(deps: TrialSpeakerDeps & {
  trials: Pick<TrialLedger, 'msUsedToday' | 'msUncheckedToday' | 'isUnchecked' | 'pressesOf' | 'addPress'>;
  dailyMinutes: number;
  /** For all identities together that passed no human check. */
  uncheckedDailyMinutes: number;
  /** The same identities' share of the paying account's cycle. */
  uncheckedCycle(nowMs: number): { usedMs: number; limitMs: number };
  /** The quota guard's own answer to 「how much of the 120 seconds is left」. */
  remainingSttMs(userId: string): number;
  /** Characters of the instructions and the visitor's own word list, by the ruler
   *  translate is held against (compose/index.ts `composeInputSize`): every sentence
   *  said takes the list to the model for polishing. */
  around(userId: string, frame: F): number;
  maxAround: number;
  pressesPerIdentity: number;
  /** On a replica the table is overwritten by the next copy of the writer's
   *  database, so presses are not counted there. */
  isReplica: boolean;
  now?: () => number;
}): TrialSpeechPool<F> {
  const clock = deps.now ?? Date.now;
  /** In memory on purpose: a recording does not outlive the process either. */
  const live = new Set<{ identity: string; until: number; unchecked: boolean; ms: number }>();

  function spent(identity: string | null, reservedMs = 0): TrialSpeechRefusal | null {
    const now = clock();
    const count = deps.trials.msUsedToday(now);
    const limit = deps.dailyMinutes * 60_000;
    if (count >= limit) return { rule: 'global_daily', count, limit };
    if (identity === null || !deps.trials.isUnchecked(identity)) return null;
    const own = deps.trials.msUncheckedToday(now) + reservedMs;
    const ownLimit = deps.uncheckedDailyMinutes * 60_000;
    if (own >= ownLimit) return { rule: 'unchecked_daily', count: own, limit: ownLimit };
    const cycle = deps.uncheckedCycle(now);
    const ofCycle = cycle.usedMs + reservedMs;
    return ofCycle >= cycle.limitMs ? { rule: 'unchecked_cycle', count: ofCycle, limit: cycle.limitMs } : null;
  }

  return {
    spent: (identity) => spent(identity),
    start(auth, frame) {
      const speaker = trialSpeaker(auth, deps);
      if (speaker === null) return null;
      // His identity was removed while his phone stayed connected (../db/anon-cleanup.ts):
      // what he says could be counted on nobody and would have no end. Translate refuses
      // him by the same name; when he opens the page again he gets a new identity.
      const { identity } = speaker;
      if (identity === null) return { refusal: { rule: 'identity', count: 0, limit: 0 } };
      const now = clock();
      let running = 0;
      const reserved = new Map<string, number>();
      for (const r of live) {
        if (r.until <= now) { live.delete(r); continue; }
        if (r.identity === identity) running += 1;
        else if (r.unchecked) reserved.set(r.identity, Math.max(reserved.get(r.identity) ?? 0, r.ms));
      }
      // What is being said right now is in no table yet, so the low ceilings count
      // everybody else who is speaking with all he may still use: once each, because
      // all of one person's recordings come out of the same 120 seconds. His own are
      // left out for the same reason; the ceilings can be passed by one person's 120.
      const reservedMs = [...reserved.values()].reduce((sum, ms) => sum + ms, 0);
      const refusal = spent(identity, reservedMs);
      if (refusal !== null) return { refusal };
      if (running >= TRIAL_LIVE_RECORDINGS) {
        return { refusal: { rule: 'live_recordings', count: running, limit: TRIAL_LIVE_RECORDINGS } };
      }
      const around = deps.around(auth.userId, frame);
      if (around > deps.maxAround) return { refusal: { rule: 'around', count: around, limit: deps.maxAround } };
      if (!deps.isReplica) {
        const presses = deps.trials.pressesOf(identity);
        if (presses >= deps.pressesPerIdentity) {
          return { refusal: { rule: 'presses', count: presses, limit: deps.pressesPerIdentity } };
        }
        deps.trials.addPress(identity);
      }
      const ms = deps.remainingSttMs(identity);
      const place = { identity, until: now + ms + FORGET_AFTER_MS, unchecked: deps.trials.isUnchecked(identity), ms };
      live.add(place);
      return { refusal: null, release: () => { live.delete(place); } };
    },
  };
}
