// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (LONG-WAIT, two; the table there is this file, row by row)
//   docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6 (how a cancelled question is counted)
//
// Ask the smooth and the strict question together, and still judge them in today's
// order: smooth first, strict only when smooth was refused. What is saved is the wait
// for a whole second question; what is spent is a strict answer that is mostly not
// needed. Called by stt-polish.ts `polishFinalText` when `PolishDeps.bothAtOnce` is set.

import { cancelledQuestionUsage, NotNeededError } from '../compose/llm/cut-off-usage';
import { LlmCircuitBreaker, type FallbackCause, type LlmLeg } from '../compose/llm-fallback';
import type { AttemptTelemetry, BothFacts, PolishDeps, PolishResult } from './stt-polish-types';

/** What one question of a pair says about itself while it runs. `polishAttempt` writes it. */
export interface QuestionNote {
  /** The model it goes to. Set before the request leaves. */
  leg?: { leg: LlmLeg; cause?: FallbackCause };
  /** The request moved to the backup model. */
  onMove?: () => void;
  sent?: { system: string; user: string };
  received: string;
  /** The stream has ended with an answer; nothing has been checked yet. */
  answered?: { at: number; usage?: { tokensIn: number; tokensOut: number } };
  /** Awaited before the answer is checked. False: nobody needs it any more. */
  wanted?: Promise<boolean>;
}

export type Ask = (a: {
  deps: PolishDeps; strength: 'smooth' | 'strict'; budgetMs: number; t: AttemptTelemetry;
  pinned?: { leg: LlmLeg; cause?: FallbackCause }; note?: QuestionNote;
}) => Promise<PolishResult>;

type Usage = PolishResult['usage'];
const add = (a: Usage, b: Usage): Usage => (!a ? b : !b ? a : { tokensIn: a.tokensIn + b.tokensIn, tokensOut: a.tokensOut + b.tokensOut });
export const refusedByUs = (r: PolishResult): boolean => r.skipReason === 'guard_reject' || r.skipReason === 'empty_output';

/** `t` of the answer that was judged last, as the one-question path leaves it behind. */
export async function askBothAtOnce(p: {
  deps: PolishDeps; budgetMs: number; startedAt: number; floorMs: number; t: AttemptTelemetry; ask: Ask;
}): Promise<PolishResult & { both: BothFacts }> {
  const { deps, budgetMs, startedAt, ask } = p;
  const since = (at: number): number => at - startedAt;
  const blank = (): AttemptTelemetry => ({ ttfbMs: null, charsOut: 0, finishReason: 'none' });

  // The strict question: its own cancel, which also follows the caller's.
  const cancelStrict = new AbortController();
  const drop = (): void => { want(false); cancelStrict.abort(new NotNeededError()); };
  let want: (v: boolean) => void = () => {};
  const strictNote: QuestionNote = { received: '', wanted: new Promise<boolean>((r) => { want = r; }) };
  const strictT = blank();
  let ended: PolishResult | undefined; // it is over, whether it was judged or failed
  let dropped = false;
  let strict: Promise<PolishResult> | undefined;
  const dropNow = (): void => { if (!dropped && ended === undefined && strictNote.answered === undefined) dropped = true; drop(); };

  const smoothNote: QuestionNote = { received: '', onMove: dropNow };
  const smoothT = blank();
  deps.signal?.addEventListener('abort', dropNow, { once: true });
  try {
    // Up to its first wait `ask` runs at once: the smooth request is on its way, and its
    // model is known, before the strict one is made.
    const smoothRun = ask({ deps, strength: 'smooth', budgetMs, t: smoothT, note: smoothNote });
    if (smoothNote.leg !== undefined) {
      // Its fate says nothing to the circuit breaker: one press would count twice.
      const route = deps.llmRoute ? { llmRoute: { ...deps.llmRoute, breaker: new LlmCircuitBreaker() } } : {};
      strict = ask({ deps: { ...deps, ...route, signal: cancelStrict.signal }, strength: 'strict', budgetMs, t: strictT, pinned: smoothNote.leg, note: strictNote })
        .then((r) => { ended = r; return r; });
    }
    const first = await smoothRun;
    const smoothMs = since(Date.now());
    const facts = (won: BothFacts['won'], strictMs: number | null): { both: BothFacts } => ({ both: { smoothMs, strictMs, won, strictCancelled: dropped } });
    const strictMs = (): number | null => (strictNote.answered !== undefined ? since(strictNote.answered.at) : null);
    /** What the strict question cost when its answer was not used. */
    const unused = (): Usage => {
      if (strictNote.answered !== undefined) return strictNote.answered.usage;
      // Failed by itself: its own figures, or none. Ended by the limit, like the smooth one: counted like one we took back.
      if (!dropped && (ended?.usage === undefined || ended.skipReason !== 'timeout')) return ended?.usage;
      const u = strictNote.sent === undefined ? undefined : cancelledQuestionUsage(strictNote.sent, strictNote.received,
        first.usage ? { tokens_in: first.usage.tokensIn, tokens_out: first.usage.tokensOut } : undefined);
      return u && { tokensIn: u.tokens_in, tokensOut: u.tokens_out };
    };
    const withUsage = (r: PolishResult, u: Usage): PolishResult => (u ? { ...r, usage: u } : r);

    if (first.reason === undefined || !refusedByUs(first)) {
      dropNow();
      Object.assign(p.t, smoothT);
      const applied = first.reason === undefined ? { appliedStrength: 'smooth' as const } : {};
      return { ...withUsage(first, add(first.usage, unused())), ...applied, ...facts(first.reason === undefined ? 'smooth' : 'none', strictMs()) };
    }

    // Smooth was refused. The strict answer is on its way or here, unless it failed first
    // or the request moved to the backup model: then the strict question is asked now, as
    // it is without this file.
    const firstCall = { elapsedMs: smoothMs, ttfbMs: smoothT.ttfbMs, charsOut: smoothT.charsOut, finishReason: smoothT.finishReason };
    let second: PolishResult;
    let secondMs: number | null;
    let spent = first.usage;
    if (strict !== undefined && !dropped && ended === undefined) {
      want(true);
      second = await strict;
      secondMs = strictMs() ?? since(Date.now());
      Object.assign(p.t, strictT);
    } else {
      spent = add(spent, unused());
      const remainingMs = budgetMs - smoothMs;
      if (remainingMs < p.floorMs) {
        Object.assign(p.t, smoothT);
        return { ...withUsage(first, spent), firstReject: first.reason, ...facts('none', null) };
      }
      const again = Date.now();
      const pinned = first.route ? { leg: (first.route.fallback ? 'fallback' : 'main') as LlmLeg, ...(first.route.cause ? { cause: first.route.cause } : {}) } : undefined;
      second = await ask({ deps, strength: 'strict', budgetMs: remainingMs, t: p.t, ...(pinned ? { pinned } : {}) });
      secondMs = Date.now() - again;
    }
    const usage = add(spent, second.usage);
    if (second.reason === undefined) {
      return { ...withUsage(second, usage), appliedStrength: 'strict', firstReject: first.reason, firstCall, ...facts('strict', secondMs) };
    }
    return { ...withUsage(first, usage), firstReject: first.reason, firstCall, ...facts('none', secondMs) };
  } finally {
    deps.signal?.removeEventListener('abort', dropNow);
    want(false);
  }
}
