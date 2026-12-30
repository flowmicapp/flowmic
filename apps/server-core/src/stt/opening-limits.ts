// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑧ (LANG-MATCH)
//
// How long the cold open of a recording may take. For an engine that dials a
// server that is one number. For the offline engine it is two: checking the
// model's files and loading the model, each with its own limit, because how fast
// a disk is read says nothing about whether the load behind it hangs.
//
// Each of the two adds up over the whole open. An open that goes on to the next
// model (06 §3.1 ②) checks and loads more than once, and starting over each time
// would leave the wait without an end.

import { SttEngineError, type OpenPhase } from './engines/base';
import { isLocalModelEngine, LOCAL_MODEL_CHECK_TIMEOUT_MS } from './orchestrator-types';
import { SpawnTimeoutError } from './spawn-timeout';

export interface OpeningTimers {
  readonly now: () => number;
  readonly _setTimeout: (fn: () => void, ms: number) => unknown;
  readonly _clearTimeout: (handle: unknown) => void;
}

export class OpeningLimits {
  private phase: OpenPhase = 'load';
  private since: number;
  private readonly used: Record<OpenPhase, number> = { check: 0, load: 0 };
  private readonly limit: Record<OpenPhase, number>;
  private timer: unknown = null;
  private onLimit: ((phase: OpenPhase, ms: number) => void) | null = null;
  private answered = false;

  /** `loadMs` is asked by {@link race}, not here: with a second recognition route
   *  the limit is shorter, and which route this is is known only once the open has
   *  begun (`RecordingFailover.dialCapMs`). */
  constructor(private readonly timers: OpeningTimers, private readonly loadMs: () => number, checkMs = LOCAL_MODEL_CHECK_TIMEOUT_MS) {
    this.limit = { check: checkMs, load: Infinity };
    this.since = timers.now();
  }

  /** The open has succeeded or failed: nothing more is said about it. */
  get isOver(): boolean { return this.answered; }

  /** The engine turned to checking, or to loading. */
  readonly enter = (phase: OpenPhase): void => {
    if (this.answered || phase === this.phase) return;
    this.used[this.phase] += this.elapsed();
    this.phase = phase;
    this.since = this.timers.now();
    this.arm();
  };

  /** `open`, or the failure of whichever limit runs out first. `engineId` is
   *  read only then: the engine is made inside `open`. */
  race(open: Promise<void>, engineId: () => string | undefined): Promise<void> {
    this.limit.load = this.loadMs();
    return new Promise<void>((resolve, reject) => {
      const answer = (say: () => void): void => {
        this.answered = true;
        this.disarm();
        say();
      };
      this.onLimit = (phase, ms) => answer(() => reject(limitError(phase, ms, engineId() ?? '')));
      this.arm();
      open.then(() => answer(resolve), (e) => answer(() => reject(e)));
    });
  }

  /** Never negative: a computer clock can be set back. */
  private elapsed(): number { return Math.max(0, this.timers.now() - this.since); }

  private disarm(): void {
    if (this.timer !== null) this.timers._clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    this.disarm();
    const { phase, onLimit } = this;
    if (onLimit === null) return; // [race] does it
    this.timer = this.timers._setTimeout(
      () => onLimit(phase, this.limit[phase]), Math.max(0, this.limit[phase] - this.used[phase] - this.elapsed()));
  }
}

/** A model on this computer has no connection that could have dropped, and that
 *  is what a plain timeout is told as (cold-open-verdict.ts). */
function limitError(phase: OpenPhase, ms: number, engineId: string): Error {
  if (!isLocalModelEngine(engineId)) return new SpawnTimeoutError(ms);
  const what = phase === 'check' ? 'the model files were still being checked' : 'the model was still loading';
  return new SttEngineError('STT_ENGINE_TIMEOUT', `sherpa-local: ${what} after ${ms}ms`, false);
}
