// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.3 (change it before this file)
//   ../engine/stt-factory.ts (polish and the second pass) · ./index.ts (draft polish)
//   ../billing/trial-payer-limits.ts counts on both numbers
//
// How much the model may write for a visitor without an account in a trial room, where
// the site pays. Nobody else's request passes through here.

import type { LlmStreamer } from './llm';
import type { LlmProtocol } from '@flowmic/protocol';
import { COMPOSE_MAX_OUTPUT_TOKENS } from './orchestrator';

/** Tokens on top of the text's own length: marks that were missing, a mark that ends the
 *  answer. The largest growth in the repository's polish pairs is 14 bytes. */
export const TRIAL_OUTPUT_HEADROOM = 32;

/** One token is never less than one byte of UTF-8, so an answer as long as its text fits
 *  in every language, whatever the model's own way of cutting words into tokens is. */
export function trialOutputLimit(text: string): number {
  return Math.min(COMPOSE_MAX_OUTPUT_TOKENS, TRIAL_OUTPUT_HEADROOM + Buffer.byteLength(text, 'utf8'));
}

/** [streamerFor] with that limit on every request that has none of its own. Translate and
 *  organize bring their own: a translation may be much longer than its text. */
export function limitedForTrial(streamerFor: (protocol: LlmProtocol) => LlmStreamer): (protocol: LlmProtocol) => LlmStreamer {
  return (protocol) => (opts) =>
    streamerFor(protocol)(opts.maxTokens !== undefined ? opts : { ...opts, maxTokens: trialOutputLimit(opts.user) });
}
