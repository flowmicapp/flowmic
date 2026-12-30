// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6 (calls that are cut off; change it before this file)
//   docs/decisions/2026-12-28-owner-plan-minutes-and-token-ceilings.md
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// What a model call used when it was cut off before the provider could say.
//
// Our time limit ends a call, or its stream breaks, and the usage figures, which a
// provider sends last, never arrive. Such calls counted nothing, and the longest texts
// are the ones that end like that, so the ceiling for what an account may send could be
// walked around with them. The estimate is there for the two ceilings only. It is never
// a price and never a charge: we do not bill by the token.

import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';
import { log } from '../../log';
import type { LlmUsage } from './types';

/** Characters to a token. Low on purpose. Against 1,588 calls whose figures the provider
 *  reported (public corpora and our own recordings, 2026-12-26, deepseek-v4-flash):
 *  sent, 12% to 15% under, never over; written, in total 23% under for Chinese, 20% for
 *  English, 34% for the two mixed, 26% to 43% for the other languages, and over in about
 *  4% of single calls, all of a few words. test/cut-off-usage.test.ts holds a sample. */
const CHARS_PER_TOKEN = 5;
const CJK_CHARS_PER_TOKEN = 2;
/** Han, kana, hangul and their full-width punctuation. */
const CJK = /[\u2e80-\u30ff\u3130-\u318f\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

export function estimateTokens(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  return Math.floor((text.length - cjk) / CHARS_PER_TOKEN + cjk / CJK_CHARS_PER_TOKEN);
}

/** The usage of a call that was cut off: every figure the provider gave as it gave it,
 *  and an estimate for the rest. `reported.tokens_out` may be an early count, so what
 *  had arrived by then can only raise it. */
export function cutOffUsage(
  request: { system: string; user: string; signal?: AbortSignal },
  received: string,
  reported: Partial<LlmUsage> = {},
): LlmUsage {
  const usage: LlmUsage = {
    tokens_in: reported.tokens_in ?? estimateTokens(request.system) + estimateTokens(request.user),
    tokens_out: Math.max(reported.tokens_out ?? 0, estimateTokens(received)),
  };
  // A question we took back ourselves is no fault, and is counted by the rule below.
  if (request.signal?.reason instanceof NotNeededError) return usage;
  log.warn('llm usage ESTIMATED — the call was cut off before the provider reported it', { ...usage });
  return usage;
}

/** Why a question of ours was taken back: the other one of the pair was used. */
export class NotNeededError extends Error {
  constructor() { super('the other question was used'); }
}

/**
 * What a question counts that WE took back (book 22 §4.6, "取消的那一问"). It was asked
 * beside another one about the same text, with the shorter instruction of the two, so it
 * counts as much as that one: as if it, too, had been answered to the end. Cautious on
 * purpose, the opposite of the estimate above: asking twice must never make the ceilings
 * see less. The floor matters when the other question has no figures of its own either.
 */
export function cancelledQuestionUsage(request: { system: string; user: string }, received: string, used: LlmUsage | undefined): LlmUsage {
  const cjk = request.user.match(CJK)?.length ?? 0;
  const floor = Math.ceil(estimateTokens(request.system) * 1.25) + cjk + Math.ceil((request.user.length - cjk) / 2);
  return {
    tokens_in: Math.max(used?.tokens_in ?? 0, floor),
    tokens_out: Math.max(used?.tokens_out ?? 0, estimateTokens(received)),
  };
}

// ── did the request reach the provider? ──────────────────────────────────────
// `fetch` rejects in the same way whether the time limit struck while we were still
// connecting or while the provider was working. Node's own HTTP client says which: it
// publishes `bodySent` once the request has been written to a connection that is up.
// The request is tied to our call by the async context in which it was created.

interface Sent { reached: boolean }
const currentCall = new AsyncLocalStorage<Sent>();
const callOf = new WeakMap<object, Sent>();

subscribe('undici:request:create', (message) => {
  const call = currentCall.getStore();
  if (call) callOf.set((message as { request: object }).request, call);
});
subscribe('undici:request:bodySent', (message) => {
  const call = callOf.get((message as { request: object }).request);
  if (call) call.reached = true;
});

/** `send()`, and whether the request had reached the other side when it ended. */
export function trackSent<T>(send: () => Promise<T>): { response: Promise<T>; reached: () => boolean } {
  const call: Sent = { reached: false };
  return { response: currentCall.run(call, send), reached: () => call.reached };
}
