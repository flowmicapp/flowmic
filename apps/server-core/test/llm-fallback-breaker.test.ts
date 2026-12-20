// Card LLM-FALLBACK — the pieces without a model: the switch and config reader,
// the trigger classifier, and the circuit breaker (fake clock).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LLM_FALLBACK_MIN_MS,
  LlmCircuitBreaker,
  __resetLlmFallbackForTest,
  chooseLeg,
  classifyMainOutcome,
  fallbackLlmLine,
  llmRouteFor,
} from '../src/compose/llm-fallback';
import type { LlmError } from '../src/compose/llm/types';
import { log } from '../src/log';

const FULL = {
  FLOWMIC_LLM_FALLBACK_ENABLED: '1',
  FLOWMIC_LLM_FALLBACK_PROTOCOL: 'openai-compatible',
  FLOWMIC_LLM_FALLBACK_ENDPOINT: 'http://fallback.invalid/v1',
  FLOWMIC_LLM_FALLBACK_MODEL: 'gemini-3.5-flash-lite',
  FLOWMIC_LLM_FALLBACK_API_KEY: 'placeholder',
};
const managed = { cfg: { protocol: 'openai-compatible' as const, endpoint: 'http://main.invalid/v1', api_key: 'k', model: 'deepseek-v4-flash' }, source: 'managed-default' as const };

beforeEach(() => {
  __resetLlmFallbackForTest();
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('switch and configuration', () => {
  it('active only with the switch at exactly 1 and every field set', () => {
    expect(fallbackLlmLine(FULL)?.cfg).toEqual({ protocol: 'openai-compatible', endpoint: 'http://fallback.invalid/v1', api_key: 'placeholder', model: 'gemini-3.5-flash-lite' });
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_ENABLED: '0' })).toBeNull();
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_ENABLED: 'true' })).toBeNull();
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_ENABLED: undefined })).toBeNull();
    for (const k of ['FLOWMIC_LLM_FALLBACK_PROTOCOL', 'FLOWMIC_LLM_FALLBACK_ENDPOINT', 'FLOWMIC_LLM_FALLBACK_MODEL', 'FLOWMIC_LLM_FALLBACK_API_KEY']) {
      expect(fallbackLlmLine({ ...FULL, [k]: '' })).toBeNull();
    }
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_PROTOCOL: 'grpc' })).toBeNull();
  });

  it('enabled but incomplete: one WARN per configuration, never a throw', () => {
    const env = { ...FULL, FLOWMIC_LLM_FALLBACK_MODEL: '' };
    fallbackLlmLine(env); fallbackLlmLine(env);
    expect(vi.mocked(log.warn).mock.calls.filter((c) => String(c[0]).includes('not fully configured'))).toHaveLength(1);
  });

  it('the vendor body is validated like the main one and scoped to the fallback endpoint', () => {
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_VENDOR_BODY: '{"model":"x"}' })).toBeNull();
    expect(fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_VENDOR_BODY: 'not json' })).toBeNull();
    const line = fallbackLlmLine({ ...FULL, FLOWMIC_LLM_FALLBACK_VENDOR_BODY: '{"reasoning_effort":"minimal"}' });
    expect(line?.streamEnv).toEqual({ FLOWMIC_LLM_VENDOR_BODY: '{"reasoning_effort":"minimal"}', FLOWMIC_LLM_VENDOR_BODY_ENDPOINT: 'http://fallback.invalid/v1' });
  });

  it('only the managed default gets a route', () => {
    expect(llmRouteFor(managed, FULL)).toBeDefined();
    expect(llmRouteFor({ ...managed, source: 'user' }, FULL)).toBeUndefined();
    expect(llmRouteFor({ ...managed, source: 'seed' }, FULL)).toBeUndefined();
    expect(llmRouteFor(managed, {})).toBeUndefined();
    expect(llmRouteFor(managed, FULL)?.minMs).toBe(LLM_FALLBACK_MIN_MS);
    expect(LLM_FALLBACK_MIN_MS).toBe(600);
  });
});

describe('trigger classifier', () => {
  const err = (code: string, status?: number): LlmError => ({ kind: 'error', code, message: 'x', ...(status !== undefined ? { status } : {}) });
  const base = { budgetAborted: false, sawToken: false, cancelled: false };
  it('switches on transport errors, 5xx, 429 and no first token in time', () => {
    expect(classifyMainOutcome(err('LLM_TIMEOUT'), base)).toBe('fail'); // transport / stream read
    expect(classifyMainOutcome(err('LLM_TIMEOUT', 500), base)).toBe('fail');
    expect(classifyMainOutcome(err('LLM_TIMEOUT', 503), base)).toBe('fail');
    expect(classifyMainOutcome(err('LLM_RATE_LIMITED', 429), base)).toBe('fail');
    expect(classifyMainOutcome(err('LLM_TIMEOUT'), { ...base, budgetAborted: true })).toBe('fail');
  });
  it('does not switch on configuration refusals, other 4xx, the caller\'s cancel, a late timeout, or the provider\'s own verdict', () => {
    expect(classifyMainOutcome(err('LLM_AUTH_FAIL', 401), base)).toBe('neutral');
    expect(classifyMainOutcome(err('LLM_AUTH_FAIL', 403), base)).toBe('neutral');
    expect(classifyMainOutcome(err('LLM_INVALID_MODEL', 404), base)).toBe('neutral');
    expect(classifyMainOutcome(err('LLM_TIMEOUT', 400), base)).toBe('neutral');
    expect(classifyMainOutcome(err('LLM_INVALID_MODEL'), base)).toBe('neutral'); // bad vendor body
    expect(classifyMainOutcome(err('LLM_TIMEOUT'), { ...base, cancelled: true })).toBe('neutral');
    expect(classifyMainOutcome(err('LLM_TIMEOUT'), { ...base, budgetAborted: true, sawToken: true })).toBe('neutral');
    expect(classifyMainOutcome(err('COMPOSE_OUTPUT_REJECTED'), base)).toBe('ok');
  });
});

describe('circuit breaker', () => {
  function clocked(): { b: LlmCircuitBreaker; t: { now: number } } {
    const t = { now: 1_000_000 };
    return { b: new LlmCircuitBreaker({ now: () => t.now }), t };
  }

  it('opens after 3 consecutive failures within 60 s, sends traffic to the fallback, probes once, closes on success', () => {
    const { b, t } = clocked();
    for (let i = 0; i < 2; i++) { expect(b.acquire()).toBe('main'); b.record('main', 'fail'); t.now += 1000; }
    expect(b.snapshot().state).toBe('closed');
    b.acquire(); b.record('main', 'fail');
    expect(b.snapshot().state).toBe('open');
    expect(vi.mocked(log.warn).mock.calls.some((c) => String(c[0]).includes('breaker opened'))).toBe(true);
    t.now += 59_999;
    expect(b.acquire()).toBe('fallback');
    t.now += 1;
    expect(b.acquire()).toBe('probe');
    expect(b.acquire()).toBe('fallback'); // only one probe at a time
    expect(b.snapshot()).toMatchObject({ state: 'half-open', probeInFlight: true });
    b.record('probe', 'ok');
    expect(b.snapshot().state).toBe('closed');
    expect(vi.mocked(log.info).mock.calls.some((c) => String(c[0]).includes('breaker closed'))).toBe(true);
    expect(b.acquire()).toBe('main');
  });

  it('a failed probe reopens for another 60 s; a neutral probe frees the slot', () => {
    const { b, t } = clocked();
    for (let i = 0; i < 3; i++) { b.acquire(); b.record('main', 'fail'); }
    t.now += 60_000;
    expect(b.acquire()).toBe('probe');
    b.record('probe', 'neutral');
    expect(b.acquire()).toBe('probe');
    b.record('probe', 'fail');
    expect(b.snapshot().state).toBe('open');
    t.now += 59_000;
    expect(b.acquire()).toBe('fallback');
  });

  it('failures spread over more than 60 s, or broken by a success, do not open it', () => {
    const { b, t } = clocked();
    b.record('main', 'fail'); t.now += 31_000; b.record('main', 'fail'); t.now += 31_000; b.record('main', 'fail');
    expect(b.snapshot().state).toBe('closed');
    const c = clocked();
    c.b.record('main', 'fail'); c.b.record('main', 'fail'); c.b.record('main', 'ok'); c.b.record('main', 'fail');
    expect(c.b.snapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 1 });
    c.b.record('main', 'neutral');
    expect(c.b.snapshot().consecutiveFailures).toBe(1);
  });

  it('chooseLeg: no route is always main; a pinned leg skips the breaker', () => {
    expect(chooseLeg(undefined)).toEqual({ leg: 'main', probe: false, pinned: false });
    const { b } = clocked();
    for (let i = 0; i < 3; i++) b.record('main', 'fail');
    const route = { fallback: { cfg: managed.cfg, streamEnv: {} }, breaker: b, minMs: 600 };
    expect(chooseLeg(route)).toMatchObject({ leg: 'fallback', cause: 'breaker_open' });
    expect(chooseLeg(route, { leg: 'main' })).toEqual({ leg: 'main', probe: false, pinned: true });
  });
});
