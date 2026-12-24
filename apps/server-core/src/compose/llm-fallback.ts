// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §6, the 2026-12-10 LLM-FALLBACK block
//     (the contract this file implements, written before it)
//   apps/server-core/src/compose/llm-config.ts managedLlmConfig (the main managed
//     line whose env shape the fallback mirrors)
//   apps/server-core/src/compose/llm/vendor-body.ts (the endpoint-scoped body
//     fields; the fallback reuses its validation by handing the streamer an env
//     object scoped to the fallback endpoint)
//   CLAUDE.md red line: no silent failure, in either direction
//
// A second MANAGED language model the relay may switch to when the main managed
// model fails. Off unless FLOWMIC_LLM_FALLBACK_ENABLED=1 AND the second model is
// fully configured; every other combination is exactly today's behaviour.
//
// 🔴 TURNING IT ON IS THE OWNER'S ACT, NOT AN OPERATOR'S. It adds a company that
// user text is sent to. The privacy policy (docs/legal/privacy-policy.md, under
// "Who else sees your data": "If DeepSeek does not answer, we do not send your
// text to anyone else") must change the same day the switch is set to 1.
//
// 🔴 ONLY THE MANAGED DEFAULT FALLS BACK ([llmRouteFor]). A model the user set up
// themselves is never swapped for ours: that would send their text to a company
// they did not choose and bill it on our key.

import type { LlmConfig, LlmProtocol } from '@flowmic/protocol';
import type { LlmError, LlmEvent, LlmStreamer, LlmStreamOpts, LlmUsage } from './llm/types';
import { parseVendorBody, VENDOR_BODY_ENDPOINT_ENV, VENDOR_BODY_ENV } from './llm/vendor-body';
import type { SelectedLlmConfig } from './llm-config';
import { log } from '../log';

/** The one switch. Only the exact string '1' turns it on. */
export const LLM_FALLBACK_ENABLED_ENV = 'FLOWMIC_LLM_FALLBACK_ENABLED';
export const LLM_FALLBACK_PROTOCOL_ENV = 'FLOWMIC_LLM_FALLBACK_PROTOCOL';
export const LLM_FALLBACK_ENDPOINT_ENV = 'FLOWMIC_LLM_FALLBACK_ENDPOINT';
export const LLM_FALLBACK_MODEL_ENV = 'FLOWMIC_LLM_FALLBACK_MODEL';
export const LLM_FALLBACK_API_KEY_ENV = 'FLOWMIC_LLM_FALLBACK_API_KEY';
/** Optional. Same allowlist and protected keys as FLOWMIC_LLM_VENDOR_BODY, and
 *  scoped to the FALLBACK endpoint only, so the main line's thinking control is
 *  never sent to the fallback vendor and vice versa. */
export const LLM_FALLBACK_VENDOR_BODY_ENV = 'FLOWMIC_LLM_FALLBACK_VENDOR_BODY';

/**
 * The least remaining time worth starting a fallback call in. Measured
 * 2026-12-10 from the production relay on production prompts: the Lite fast
 * tier's first token arrives at p50 about 0.4 s (the main model's at 0.7-0.9 s).
 * Under 600 ms left, the call would mostly be cut off by the request's own
 * limit, turning one failure into two.
 */
export const LLM_FALLBACK_MIN_MS = 600;

/** The fallback model plus the env object its streamer reads its vendor body from. */
export interface LlmFallbackLine {
  cfg: LlmConfig;
  streamEnv: NodeJS.ProcessEnv;
}

const PROTOCOLS: readonly LlmProtocol[] = ['openai-compatible', 'anthropic'];

let lastWarned: string | null = null;

/**
 * The fallback line, or null when it is not active. Never throws: an enabled but
 * incomplete configuration is today's behaviour plus one WARN line (once per
 * distinct configuration), because the design's rule is "anything else = today".
 */
export function fallbackLlmLine(env: NodeJS.ProcessEnv = process.env): LlmFallbackLine | null {
  if (env[LLM_FALLBACK_ENABLED_ENV] !== '1') return null;
  const protocol = env[LLM_FALLBACK_PROTOCOL_ENV];
  const endpoint = env[LLM_FALLBACK_ENDPOINT_ENV]?.trim() ?? '';
  const model = env[LLM_FALLBACK_MODEL_ENV]?.trim() ?? '';
  const apiKey = env[LLM_FALLBACK_API_KEY_ENV] ?? '';
  const vendorRaw = env[LLM_FALLBACK_VENDOR_BODY_ENV] ?? '';
  const missing: string[] = [];
  if (protocol === undefined || !(PROTOCOLS as readonly string[]).includes(protocol)) missing.push(LLM_FALLBACK_PROTOCOL_ENV);
  if (endpoint.length === 0) missing.push(LLM_FALLBACK_ENDPOINT_ENV);
  if (model.length === 0) missing.push(LLM_FALLBACK_MODEL_ENV);
  if (apiKey.length === 0) missing.push(LLM_FALLBACK_API_KEY_ENV);
  let vendorError: string | null = null;
  if (vendorRaw.trim().length > 0) {
    try { parseVendorBody(vendorRaw); } catch (err) { vendorError = (err as Error).message.replace(VENDOR_BODY_ENV, LLM_FALLBACK_VENDOR_BODY_ENV); }
  }
  if (missing.length > 0 || vendorError !== null) {
    const sig = `${missing.join(',')}|${vendorError ?? ''}`;
    if (sig !== lastWarned) {
      lastWarned = sig;
      log.warn('llm.fallback switch is 1 but the fallback model is not fully configured — fallback stays off', {
        missing, vendor_body_error: vendorError,
      });
    }
    return null;
  }
  return {
    cfg: { protocol: protocol as LlmProtocol, endpoint, api_key: apiKey, model },
    streamEnv: { [VENDOR_BODY_ENV]: vendorRaw, [VENDOR_BODY_ENDPOINT_ENV]: endpoint },
  };
}

// ─── circuit breaker ───────────────────────────────────────────────────────

export type BreakerState = 'closed' | 'open' | 'half-open';
/** Where the breaker sends the next request. `probe` = the one half-open trial of the main model. */
export type BreakerGrant = 'main' | 'probe' | 'fallback';
/** A main-model call's outcome as the breaker counts it. */
export type MainOutcome = 'ok' | 'fail' | 'neutral';

export interface BreakerOpts { threshold?: number; windowMs?: number; openMs?: number; now?: () => number }

/**
 * 3 consecutive main-model failures within 60 s open the breaker; while open,
 * requests go straight to the fallback; after 60 s ONE request probes the main
 * model; its success closes the breaker, its failure reopens it for another
 * 60 s. A neutral outcome (the caller cancelled, a configuration refusal) moves
 * nothing, and a neutral probe frees the probe slot for the next request.
 */
export class LlmCircuitBreaker {
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly openMs: number;
  private readonly now: () => number;
  private _state: BreakerState = 'closed';
  private failures: number[] = [];
  private openUntil = 0;
  private probeInFlight = false;

  constructor(opts: BreakerOpts = {}) {
    this.threshold = opts.threshold ?? 3;
    this.windowMs = opts.windowMs ?? 60_000;
    this.openMs = opts.openMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  acquire(): BreakerGrant {
    if (this._state === 'closed') return 'main';
    if (this._state === 'open') {
      if (this.now() < this.openUntil) return 'fallback';
      this._state = 'half-open';
    }
    if (this.probeInFlight) return 'fallback';
    this.probeInFlight = true;
    return 'probe';
  }

  record(grant: 'main' | 'probe', outcome: MainOutcome): void {
    if (grant === 'probe') {
      this.probeInFlight = false;
      if (outcome === 'ok') this.close();
      else if (outcome === 'fail') this.open('probe failed');
      return;
    }
    // A request granted `main` before the breaker opened may finish after it
    // opened; only the closed state counts.
    if (this._state !== 'closed' || outcome === 'neutral') return;
    if (outcome === 'ok') { this.failures = []; return; }
    const t = this.now();
    this.failures = [...this.failures.filter((f) => t - f < this.windowMs), t];
    if (this.failures.length >= this.threshold) this.open(`${this.failures.length} consecutive failures within ${this.windowMs} ms`);
  }

  snapshot(): { state: BreakerState; consecutiveFailures: number; openUntil: number; probeInFlight: boolean } {
    return { state: this._state, consecutiveFailures: this.failures.length, openUntil: this.openUntil, probeInFlight: this.probeInFlight };
  }

  private open(why: string): void {
    this._state = 'open';
    this.openUntil = this.now() + this.openMs;
    this.failures = [];
    log.warn('llm.fallback breaker opened — requests go straight to the fallback model', { why, open_ms: this.openMs });
  }

  private close(): void {
    this._state = 'closed';
    this.failures = [];
    log.info('llm.fallback breaker closed — the main model answered the probe', {});
  }
}

/** One breaker per process: it measures the main managed model, which every job shares. */
let processBreaker = new LlmCircuitBreaker();

/** The process breaker's state (tests, diagnostics). */
export function llmFallbackBreakerState(): ReturnType<LlmCircuitBreaker['snapshot']> {
  return processBreaker.snapshot();
}

// ─── route ────────────────────────────────────────────────────────────────

export interface LlmRoute {
  fallback: LlmFallbackLine;
  breaker: LlmCircuitBreaker;
  minMs: number;
}

/**
 * The route for a request on `selected`, or undefined when the request must go
 * exactly as it does today: the fallback is off, or the model is not the managed
 * default. Production callers: compose/index.ts createComposeFactory,
 * obs/terminal-polish-timing.ts observedPolishFinalText,
 * engine/stt-session-detached-polish.ts runDetachedPolish.
 */
export function llmRouteFor(selected: SelectedLlmConfig, env: NodeJS.ProcessEnv = process.env): LlmRoute | undefined {
  if (selected.source !== 'managed-default') return undefined;
  const fallback = fallbackLlmLine(env);
  if (fallback === null) return undefined;
  return { fallback, breaker: processBreaker, minMs: LLM_FALLBACK_MIN_MS };
}

export type LlmLeg = 'main' | 'fallback';
export type FallbackCause = 'main_error' | 'breaker_open';

/** Which model a request starts on. `pinned` (the Smooth -> Strict retry) skips the breaker. */
export interface LegChoice { leg: LlmLeg; probe: boolean; cause?: FallbackCause; pinned: boolean }

export function chooseLeg(route: LlmRoute | undefined, pinned?: { leg: LlmLeg; cause?: FallbackCause }): LegChoice {
  if (route === undefined) return { leg: 'main', probe: false, pinned: false };
  if (pinned !== undefined) return { leg: pinned.leg, probe: false, pinned: true, ...(pinned.cause ? { cause: pinned.cause } : {}) };
  const grant = route.breaker.acquire();
  if (grant === 'fallback') return { leg: 'fallback', probe: false, cause: 'breaker_open', pinned: false };
  return { leg: 'main', probe: grant === 'probe', pinned: false };
}

/** Free a probe slot a request acquired and never used (a polish that threw before its request started). */
export function releaseUnusedChoice(route: LlmRoute | undefined, choice: LegChoice): void {
  if (route !== undefined && choice.probe) route.breaker.record('probe', 'neutral');
}

export function legConfig(route: LlmRoute | undefined, main: LlmConfig, leg: LlmLeg): LlmConfig {
  return leg === 'fallback' && route !== undefined ? route.fallback.cfg : main;
}

/**
 * How a main-model error counts. `fail` = a fallback trigger and a breaker
 * failure: a transport error, HTTP 5xx, HTTP 429, or no first token inside the
 * request's own limit. Nothing else switches: a configuration refusal (401/403/
 * 404 and every other 4xx) is `neutral`, the caller's own cancel is `neutral`,
 * a timeout after the first token is `neutral` (the model is alive), and the
 * provider's own incomplete-answer verdict (COMPOSE_OUTPUT_REJECTED) is `ok`
 * because the model answered. A guard rejection never reaches this function: it
 * happens after a `done`, which is `ok`.
 */
export function classifyMainOutcome(ev: LlmError, ctx: { budgetAborted: boolean; sawToken: boolean; cancelled: boolean }): MainOutcome {
  if (ctx.cancelled) return 'neutral';
  if (ev.code === 'LLM_RATE_LIMITED') return 'fail';
  if (ev.status !== undefined) return ev.status >= 500 ? 'fail' : 'neutral';
  if (ev.code === 'LLM_TIMEOUT') {
    if (ctx.budgetAborted) return ctx.sawToken ? 'neutral' : 'fail';
    return 'fail';
  }
  if (ev.code === 'COMPOSE_OUTPUT_REJECTED') return 'ok';
  return 'neutral';
}

/** Emitted between the main model's failed call and the fallback call. */
export interface LlmSwitchEvent { kind: 'switch'; to: LlmConfig; code: string; usage?: LlmUsage }
export type RoutedEvent = LlmEvent | LlmSwitchEvent;

export interface RoutedStreamParams {
  job: 'polish' | 'compose';
  route: LlmRoute | undefined;
  main: LlmConfig;
  choice: LegChoice;
  streamerFor: (protocol: LlmProtocol) => LlmStreamer;
  /** The request for a model: system prompt (may differ per model), user text, and extras. */
  request: (cfg: LlmConfig) => Omit<LlmStreamOpts, 'cfg' | 'signal' | 'env'>;
  /** The request's existing limit; aborts at `deadlineAt`. */
  signal: AbortSignal;
  deadlineAt: number;
  /** The caller's own cancel (not the limit). */
  cancelled?: () => boolean;
  /** Compose: false once any text reached the client. */
  canSwitch?: () => boolean;
  now?: () => number;
}

/**
 * Stream one request through the route. With no route it is the plain streamer,
 * event for event. With a route, a main-model error that classifies as `fail`
 * is replaced by a `switch` event and the fallback's events, when switching is
 * allowed and at least `minMs` of the limit remains. The breaker is told about
 * every main-model call BEFORE its terminal event is passed on (a consumer may
 * stop reading right after it).
 */
export async function* streamRouted(p: RoutedStreamParams): AsyncGenerator<RoutedEvent> {
  const now = p.now ?? Date.now;
  const cfg = legConfig(p.route, p.main, p.choice.leg);
  const opts = (c: LlmConfig, env?: NodeJS.ProcessEnv): LlmStreamOpts => ({ cfg: c, ...p.request(c), signal: p.signal, ...(env ? { env } : {}) });
  if (p.route === undefined || p.choice.leg === 'fallback') {
    yield* p.streamerFor(cfg.protocol)(opts(cfg, p.choice.leg === 'fallback' ? p.route?.fallback.streamEnv : undefined));
    return;
  }
  const route = p.route;
  const grant: 'main' | 'probe' = p.choice.probe ? 'probe' : 'main';
  let recorded = false;
  const record = (o: MainOutcome): void => { if (!recorded) { recorded = true; route.breaker.record(grant, o); } };
  let sawToken = false;
  try {
    for await (const ev of p.streamerFor(cfg.protocol)(opts(cfg))) {
      if (ev.kind === 'delta') { if (ev.text.length > 0) sawToken = true; yield ev; continue; }
      if (ev.kind === 'done') { record('ok'); yield ev; return; }
      const cancelled = p.cancelled?.() === true;
      const outcome = classifyMainOutcome(ev, { budgetAborted: p.signal.aborted && !cancelled, sawToken, cancelled });
      record(outcome);
      if (outcome !== 'fail' || p.choice.pinned || (p.canSwitch !== undefined && !p.canSwitch())) { yield ev; return; }
      const remainingMs = p.deadlineAt - now();
      const facts = { job: p.job, code: ev.code, status: ev.status ?? null, main_model: cfg.model, fallback_model: route.fallback.cfg.model, remaining_ms: remainingMs };
      if (remainingMs < route.minMs || p.signal.aborted) {
        log.warn('llm.fallback not started — less than the floor remains in this request', { ...facts, floor_ms: route.minMs });
        yield ev; return;
      }
      log.warn('llm.fallback main model failed — switching this request to the fallback model', facts);
      yield { kind: 'switch', to: route.fallback.cfg, code: ev.code, ...(ev.usage ? { usage: ev.usage } : {}) };
      yield* p.streamerFor(route.fallback.cfg.protocol)(opts(route.fallback.cfg, route.fallback.streamEnv));
      return;
    }
  } finally {
    // A stream that ended without a terminal event, or a consumer that stopped
    // early, says nothing about the main model's health.
    record('neutral');
  }
}

/** Test-only: forget the once-per-configuration WARN memo and start a fresh process breaker. */
export function __resetLlmFallbackForTest(breaker: LlmCircuitBreaker = new LlmCircuitBreaker()): void {
  lastWarned = null;
  processBreaker = breaker;
}
