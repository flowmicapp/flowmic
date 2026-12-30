// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (STT-FAILOVER: within one recording)
//
// Which route each leg of ONE recording is born on, and whether this recording has
// already used its one change of route. `orchestrator-failover.ts` decides WHEN;
// this class knows WHICH, and is the only place that does. Built by
// `engine-factory.ts makeSttOrchestratorFactory` for a recording on the managed
// default while the switch is on; a user's own key never gets one.

import { log } from '../log';
import { SttEngineError } from './engines/base';
import type { Routing } from './engine-router';
import type { PickedRoute, PoolFailover } from './pool-routing';

/** One dial while there is a second route: the slowest open measured on the managed service is 1.94 s (pool-health.ts). */
export const FAILOVER_OPEN_MS = 3_000;

/** Where in the recording the first route was given up. */
export type FailoverPhase = 'open' | 'recording' | 'segment_flush' | 'release';

export class RecordingFailover {
  /** The route the current (or last) leg was born on. */
  private current: string | null = null;
  /** The second route, from the change until a leg on it fails: legs are then chosen in the ordinary way again. */
  private pinned: PickedRoute | null = null;
  private used = false;
  private firstReason: string | null = null;

  constructor(private readonly pool: PoolFailover, private readonly language: string) {}

  get stallMs(): number { return this.pool.stallMs; }
  /** This recording has changed route: audio one route answered must not be handed to the other. */
  get switched(): boolean { return this.used; }

  /** The `managedDefault` of this recording's legs (`selectRoutingWithSource`). */
  readonly routeForLeg = (language: string): Routing | null => {
    const r = this.pinned ?? this.pool.pick(language);
    this.current = r?.id ?? null;
    return r?.routing ?? null;
  };

  /** Is there somewhere to go, and is the one change still unspent? */
  available(): boolean {
    return !this.used && this.current !== null && this.pool.other(this.language, this.current) !== null;
  }

  /** The cap on one dial: short while there is another route to try, or when this dial IS the other route. */
  dialCapMs(usualMs: number): number {
    return this.pinned !== null || this.available() ? Math.min(usualMs, FAILOVER_OPEN_MS) : usualMs;
  }

  /** A leg failed. Tells every other recording's selection, through the circuit; says nothing about this one. */
  noteFailure(err: unknown): void {
    if (this.current !== null) this.pool.circuit.noteFailure(this.current, this.language, codeOf(err));
  }

  /** Spend the change: the next leg is born on the other route. false = nothing to change to, nothing spent. */
  switchRoute(err: Error, phase: FailoverPhase): boolean {
    const to = this.used || this.current === null ? null : this.pool.other(this.language, this.current);
    if (to === null) return false;
    this.used = true; this.pinned = to; this.firstReason = codeOf(err);
    log.error('stt.failover changing route', { from_route_id: this.current, to_route_id: to.id, reason: codeOf(err), phase, language: this.language });
    return true;
  }

  noteServed(phase: FailoverPhase, replayedMs: number, tookMs: number): void {
    log.info('stt.failover second route is serving', { route_id: this.current, phase, replayed_ms: Math.round(replayedMs), took_ms: Math.round(tookMs) });
  }

  /**
   * A leg failed after the change: the legs that follow are chosen in the ordinary way
   * again, by the ladder. A permanent refusal by the SECOND route is not allowed to end
   * the recording by itself: it says nothing about the first, which the next rung may
   * be born on. Asked again without a second route in place, it is returned as it is.
   */
  secondFailed(err: Error): Error {
    if (this.pinned === null) return err;
    this.pinned = null;
    log.warn('stt.failover the second route failed too', { route_id: this.current, reason: codeOf(err), first_reason: this.firstReason });
    return err instanceof SttEngineError && err.retryable === false ? new SttEngineError(err.code, err.message, true) : err;
  }
}

function codeOf(err: unknown): string {
  return err instanceof SttEngineError ? err.code : 'STT_NETWORK_DROP';
}
