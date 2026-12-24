// SPEC-REF:
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6 (the limits and who
//     they are for; change that section before this file)
//   ./index.ts `createComposeFactory` (the one caller)
//   ../billing/trial-compose-gate.ts (the smaller limits of a visitor without an
//     account; it has already answered when this one is asked)
//   *** HUMAN-AUDIT SENSITIVE (billing) ***
//
// How much one call may send to the model FlowMic pays for. The token limit of a
// plan counts only what comes OUT of the model, so without this file what goes in
// is bounded by the socket frame alone.

import type { ErrorCode } from '@flowmic/protocol';
import { charsUpTo } from '../billing/trial-compose-gate';
import { ServerError } from '../errors';
import { log } from '../log';

/** Defaults of the dials; docs/rebuild/22 §4.6 holds the reasons. */
export const COMPOSE_MAX_CHARS = 100_000;
/** Instructions, word list, scenario and request together. */
export const COMPOSE_MAX_AROUND = 50_000;

/** A dial below this is a slip (100 for 100,000), not a wish: it would refuse everybody. */
const SMALLEST_DIAL = 10_000;

export interface ComposeInputCap { maxChars: number; maxAround: number }

/** null on a person's own relay: whoever runs it pays for its model himself. */
export function composeInputCapFor(mode: 'standalone' | 'saas', env: NodeJS.ProcessEnv = process.env): ComposeInputCap | null {
  if (mode !== 'saas') return null;
  // An empty or malformed value, and one below SMALLEST_DIAL, mean the default: a slip in a settings
  // file must neither lift the limit nor refuse everybody.
  const num = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= SMALLEST_DIAL ? n : fallback;
  };
  return {
    maxChars: num(env.FLOWMIC_COMPOSE_MAX_CHARS, COMPOSE_MAX_CHARS),
    maxAround: num(env.FLOWMIC_COMPOSE_MAX_AROUND, COMPOSE_MAX_AROUND),
  };
}

/**
 * Returns, or throws the refusal; the handler turns it into the person's answer.
 *
 * No registered code says "too long". LLM_TIMEOUT is what a text the vendor will
 * not take, or cannot finish in the budget, is answered with today
 * (./llm/openai-compatible.ts, ./orchestrator.ts). A list that is too large is a
 * setting that is not valid, and has a code of its own.
 */
export function assertComposeInput(cap: ComposeInputCap, sourceText: string, size: () => { text: number; around: number }): void {
  const refuse = (rule: 'length' | 'replaced_length' | 'around', count: number, limit: number, code: ErrorCode): never => {
    log.warn('compose input refused', { rule, count, limit });
    throw new ServerError(code, `input limit: ${rule}`);
  };
  // Before the word list is applied, so that a frame of megabytes costs nothing.
  const given = charsUpTo(sourceText, cap.maxChars);
  if (given > cap.maxChars) refuse('length', given, cap.maxChars, 'LLM_TIMEOUT');
  const { text, around } = size();
  if (text > cap.maxChars) refuse('replaced_length', text, cap.maxChars, 'LLM_TIMEOUT');
  if (around > cap.maxAround) refuse('around', around, cap.maxAround, 'SETTINGS_SCHEMA_INVALID');
}
