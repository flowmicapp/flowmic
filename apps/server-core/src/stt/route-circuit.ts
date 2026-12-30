// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (STT-FAILOVER: between recordings)
//
// Which routes are OUT right now, for every recording in this process, so that people
// do not each wait for the same timeout.
//
// ONE RULE TAKES A ROUTE OUT: a recording really failed on it AND our own probe, sent
// right then, failed too. A recording whose own words, terms or network broke a leg
// therefore cannot take the route away from anybody else: the probe carries none of
// them. A route comes back only when a probe passes, after a wait that doubles each
// time it goes out again, so it cannot flap faster than the wait.
//
// Nothing runs on a timer: probes start from a failure or from somebody speaking.

import { log } from '../log';
import type { LivenessVerdict } from './pool-health';

export const COOLDOWN_MIN_MS = 30_000;
export const COOLDOWN_MAX_MS = 600_000;
/** Healthy for this long ⇒ the next outage starts again from {@link COOLDOWN_MIN_MS}. */
export const COOLDOWN_FORGET_MS = 600_000;
/** After a probe passed, how long failures on that route are taken as the recordings' own. */
export const REPROBE_GAP_MS = 5_000;
/** A probe opens (5 s), waits for an answer (`failover-config.ts`) and closes; one still out after this never comes back. */
export const PROBE_LIMIT_MS = 20_000;

/** Not a fact about the route: no audio reached it, or the leg was not open. */
const NOT_THE_ROUTE: ReadonlySet<string> = new Set(['STT_NO_ENGINE_REACHED', 'STT_ENGINE_NOT_OPEN']);
/** A refusal of ONE language (Soniox answers `zh-TW` with it, pool-health.ts B2-G): the others keep the route. */
const LANGUAGE_ONLY = 'STT_CONFIG_MISSING';
const WHOLE_ROUTE = '*';

interface Circuit { out: boolean; until: number; level: number; backSince: number; probedAt: number; probing: boolean }

export interface RouteCircuitDeps {
  /** One real connection that has to be ANSWERED, not only opened. Must not reject for a dead route. */
  probe: (routeId: string, language: string) => Promise<LivenessVerdict>;
  now?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export class RouteCircuit {
  private readonly circuits = new Map<string, Circuit>();
  private readonly now: () => number;
  constructor(private readonly deps: RouteCircuitDeps) { this.now = deps.now ?? Date.now; }

  /** Is this route left out for [language]? Synchronous, as `selectRoute` asks on the way to a recording;
   *  a route whose wait is over is probed in the background and stays out until that passes. */
  isOut(routeId: string, language: string): boolean {
    let out = false;
    for (const scope of [WHOLE_ROUTE, language]) {
      const c = this.circuits.get(`${routeId}::${scope}`);
      if (!c?.out) continue;
      out = true;
      if (this.now() >= c.until) this.probe(c, routeId, scope, language);
    }
    return out;
  }

  /** A recording's leg failed on this route. */
  noteFailure(routeId: string, language: string, code: string): void {
    if (NOT_THE_ROUTE.has(code)) return;
    const scope = code === LANGUAGE_ONLY ? language : WHOLE_ROUTE;
    const c = this.circuit(routeId, scope);
    if (c.out || this.now() - c.probedAt < REPROBE_GAP_MS) return;
    this.probe(c, routeId, scope, language);
  }

  private circuit(routeId: string, scope: string): Circuit {
    const key = `${routeId}::${scope}`;
    let c = this.circuits.get(key);
    if (!c) { c = { out: false, until: 0, level: 0, backSince: this.now(), probedAt: -Infinity, probing: false }; this.circuits.set(key, c); }
    return c;
  }

  private probe(c: Circuit, routeId: string, scope: string, language: string): void {
    if (c.probing) return;
    c.probing = true;
    void this.limited(routeId, language).then((v) => {
      c.probedAt = this.now();
      if (!v.ok && v.code === LANGUAGE_ONLY && scope === WHOLE_ROUTE) this.takeOut(this.circuit(routeId, language), routeId, language, v);
      else if (!v.ok) this.takeOut(c, routeId, scope, v);
      else if (c.out) {
        c.out = false; c.backSince = this.now();
        log.info('stt.failover route is back', { route_id: routeId, language: scope, probe_ms: v.elapsed_ms });
      } else log.info('stt.failover route passed its probe: the failure was that recording\'s own', { route_id: routeId, language: scope, probe_ms: v.elapsed_ms });
    }, () => { /* a probe that itself threw says nothing about the route */ })
      .finally(() => { c.probing = false; });
  }

  /** The probe, or after {@link PROBE_LIMIT_MS} its failure: a connection that cannot even be closed is not an answer. */
  private limited(routeId: string, language: string): Promise<LivenessVerdict> {
    const set = this.deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    const clear = this.deps.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    let timer: unknown;
    const limit = new Promise<LivenessVerdict>((resolve) => {
      timer = set(() => resolve({ ok: false, code: 'STT_ENGINE_TIMEOUT', message: `the probe did not return within ${PROBE_LIMIT_MS} ms`, fatal: false, elapsed_ms: PROBE_LIMIT_MS }), PROBE_LIMIT_MS);
      (timer as { unref?: () => void } | null)?.unref?.();
    });
    return Promise.race([this.deps.probe(routeId, language), limit]).finally(() => { clear(timer); });
  }

  private takeOut(c: Circuit, routeId: string, scope: string, v: LivenessVerdict): void {
    if (!c.out && this.now() - c.backSince >= COOLDOWN_FORGET_MS) c.level = 0;
    const waitMs = Math.min(COOLDOWN_MAX_MS, COOLDOWN_MIN_MS * 2 ** c.level);
    c.level = Math.min(c.level + 1, 10);
    c.out = true; c.until = this.now() + waitMs;
    log.error('stt.failover route is OUT: a recording failed on it and so did our probe', {
      route_id: routeId, language: scope, code: v.code, probe_ms: v.elapsed_ms, next_probe_in_ms: waitMs,
    });
  }
}
