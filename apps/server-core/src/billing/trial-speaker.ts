// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3
//   ../auth/metering-principal.ts `resolvePayer` (reason 'demo')
//   ./trial-compose-gate.ts · ./trial-speech-pool.ts (the two readers)

import type { AuthContext } from '../auth/middleware';
import type { AnonymousRowReader } from '../auth/metering-principal';

export interface TrialSpeakerDeps {
  isAnonymous: AnonymousRowReader;
  /** Owner of the room the socket is bound to, or null. */
  roomOwner(pcId: string): string | null;
}

export interface TrialSpeaker {
  /** Whom the use counts on. null: swept while its phone stayed connected, so
   *  nothing is left to count on. */
  identity: string | null;
  /** The page whose room it comes from; the same as `identity` for the page itself. */
  page: string | null;
}

/**
 * null for everybody the trial limits leave alone: a signed-in speaker, and every
 * room that is not a trial room.
 *
 * A socket that has paired carries its identity as `capUserId`; one that only showed
 * a token is bound to the room's owner, which is the page's own identity. (The page's
 * own sockets are closed when its identity is swept: `afterRemoval` in
 * ../db/anon-cleanup.ts.)
 */
export function trialSpeaker(auth: AuthContext, deps: TrialSpeakerDeps): TrialSpeaker | null {
  const bound = deps.isAnonymous(auth.userId);
  if (auth.payerReason !== 'demo' && !bound) return null;
  const owner = auth.deviceId ? deps.roomOwner(auth.deviceId) : null;
  const page = owner !== null && deps.isAnonymous(owner) ? owner : bound ? auth.userId : null;
  if (auth.capUserId) return { identity: deps.isAnonymous(auth.capUserId) ? auth.capUserId : null, page };
  return { identity: page, page };
}
