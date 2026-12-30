// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3 (the limits; change
//     that section before this file)
//   ../socket/handlers/compose.handler.ts (the one caller)
//   ./trial-speaker.ts (who a trial visitor is)
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// What a visitor without an account may ask the language model for. The room on
// the website is paid for by FlowMic's own demo account, and the account's token
// limit counts only what comes OUT of the model, so without this file nothing
// bounds what goes in or how often.

import type { TrialLimit } from '@flowmic/protocol';
import type { AuthContext } from '../auth/middleware';
import type { TrialComposeCallsRepo } from '../db/repos/trial-compose-calls.repo';
import { utcDay } from '../site/sanitize';
import { trialSpeaker, type TrialSpeaker, type TrialSpeakerDeps } from './trial-speaker';

/** Defaults of the dials; docs/rebuild/22 §4.3 holds the reasons. */
export const TRIAL_COMPOSE_MAX_CHARS = 3_000;
/** Instructions, word list, request and context together. */
export const TRIAL_COMPOSE_MAX_AROUND = 12_000;
export const TRIAL_COMPOSE_PER_IDENTITY = 30;
export const TRIAL_COMPOSE_PER_PAGE = 30;
export const TRIAL_COMPOSE_PER_DAY = 1_500;

/** A language the prompt does not know is written into it as it came
 *  (compose/prompt.ts `promptLanguageName`), so its length has to be bounded too. */
export const TRIAL_LANG_MAX_CHARS = 64;

/** How long after the last counted speech a finished trial may still send. The
 *  visitor's last second belongs to a sentence whose translation is asked for
 *  after that second has been counted. */
export const TRIAL_LAST_SENTENCE_MS = 120_000;

export interface TrialComposeDials { composeMaxChars: number; composeMaxAround: number; composePerIdentity: number; composePerPage: number; composePerDay: number; composeUncheckedPerDay: number }

export type TrialComposeRule = 'length' | 'language' | 'replica' | 'identity' | 'time_used' | 'per_identity' | 'per_page' | 'per_day' | 'unchecked_per_day' | 'replaced_length' | 'around';

/** What the visitor is told about each rule (docs/rebuild/22 §4.3, table at the end of
 *  this limit; wire field docs/rebuild/04 §3.4-b). null = no field, so the client shows
 *  the sentence it has for the bare code: none of the three would be true there. */
export const TRIAL_LIMIT_OF: Readonly<Record<TrialComposeRule, TrialLimit | null>> = {
  length: 'text_too_long',
  replaced_length: 'text_too_long',
  per_identity: 'visitor_spent',
  per_page: 'visitor_spent',
  time_used: 'visitor_spent',
  per_day: 'day_spent',
  unchecked_per_day: 'day_spent',
  around: null,
  language: null,
  replica: null,
  identity: null,
};

export interface TrialComposeRefusal {
  rule: TrialComposeRule;
  /** What was measured and what it was held against. */
  count: number;
  limit: number;
}

export interface TrialComposeRequest {
  source_text: string;
  source_lang?: string | undefined;
  target_lang?: string | undefined;
}

export interface TrialComposeGate<R extends TrialComposeRequest> {
  /**
   * null for everybody who is not a visitor without an account in a trial room;
   * nothing is written for them.
   *
   * For such a visitor `refusal: null` means go on, and that the call HAS BEEN
   * COUNTED. It is counted before the model is asked, so that calls sent at the
   * same moment cannot all see the same free place and so that a call the vendor
   * charged for and then failed is not free.
   *
   * Throws when the database does. The caller answers, and asks no model.
   */
  admit(auth: AuthContext, req: R): { refusal: TrialComposeRefusal | null } | null;
}

export function makeTrialComposeGate<R extends TrialComposeRequest>(deps: TrialSpeakerDeps & {
  calls: TrialComposeCallsRepo;
  dials: TrialComposeDials;
  /** Has nobody passed the human check for this identity? */
  isUnchecked(identity: string): boolean;
  /** The quota guard's own answer to 「how much of the 120 seconds is left」. */
  remainingSttMs(userId: string): number;
  /** On a replica the table is overwritten by the next copy of the writer's
   *  database, so a count kept there would not hold. */
  isReplica: boolean;
  /** What the model would really be sent: the words after the visitor's own word
   *  list replaced them, and everything around them (compose/index.ts `composeInputSize`). */
  inputSize(userId: string, req: R): { text: number; around: number };
  now?: () => number;
}): TrialComposeGate<R> {
  function refusalOf(auth: AuthContext, on: TrialSpeaker, req: R): TrialComposeRefusal | null {
    const { composeMaxChars, composeMaxAround, composePerIdentity, composePerPage, composePerDay, composeUncheckedPerDay } = deps.dials;

    const chars = charsUpTo(req.source_text, composeMaxChars);
    if (chars > composeMaxChars) return { rule: 'length', count: chars, limit: composeMaxChars };
    const lang = Math.max(req.source_lang?.length ?? 0, req.target_lang?.length ?? 0);
    if (lang > TRIAL_LANG_MAX_CHARS) return { rule: 'language', count: lang, limit: TRIAL_LANG_MAX_CHARS };
    if (deps.isReplica) return { rule: 'replica', count: 0, limit: 0 };

    const { identity, page } = on;
    if (identity === null || page === null) return { rule: 'identity', count: 0, limit: 0 };
    const now = (deps.now ?? Date.now)();
    if (deps.remainingSttMs(identity) <= 0) {
      const last = deps.calls.lastCountedAt(identity);
      if (last === null || now - last > TRIAL_LAST_SENTENCE_MS) {
        return { rule: 'time_used', count: last === null ? -1 : now - last, limit: TRIAL_LAST_SENTENCE_MS };
      }
    }
    const own = deps.calls.callsBy(identity);
    if (own >= composePerIdentity) return { rule: 'per_identity', count: own, limit: composePerIdentity };
    // A new browser id makes a new identity in the same room, so the room counts too.
    const room = deps.calls.callsFrom(page);
    if (room >= composePerPage) return { rule: 'per_page', count: room, limit: composePerPage };
    const day = utcDay(now);
    const all = deps.calls.callsOn(day);
    if (all >= composePerDay) return { rule: 'per_day', count: all, limit: composePerDay };
    if (deps.isUnchecked(identity)) {
      const unchecked = deps.calls.uncheckedCallsOn(day);
      if (unchecked >= composeUncheckedPerDay) {
        return { rule: 'unchecked_per_day', count: unchecked, limit: composeUncheckedPerDay };
      }
    }

    const size = deps.inputSize(auth.userId, req);
    if (size.text > composeMaxChars) return { rule: 'replaced_length', count: size.text, limit: composeMaxChars };
    if (size.around > composeMaxAround) return { rule: 'around', count: size.around, limit: composeMaxAround };

    deps.calls.add(identity, page, day);
    return null;
  }

  return {
    admit(auth, req) {
      const on = trialSpeaker(auth, deps);
      return on === null ? null : { refusal: refusalOf(auth, on, req) };
    },
  };
}

/** Characters rather than UTF-16 units, without walking a frame of megabytes:
 *  a character is at most two units, so a longer string is over in any case. */
export function charsUpTo(text: string, max: number): number {
  if (text.length <= max || text.length > max * 2) return text.length;
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}
