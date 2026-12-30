// Card LLM-FALLBACK — realtime polish against a local stand-in for both model
// servers (real streamer, real HTTP, no paid API). Each trigger switches, each
// non-trigger does not, the time floor holds, the breaker routes, the retry
// stays on the answering model, and a double failure ends exactly as today.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmCircuitBreaker, __resetLlmFallbackForTest, type LlmRoute } from '../src/compose/llm-fallback';
import { POLISH_SYSTEM_PROMPT, polishFinalText, polishWireSignal } from '../src/stt/stt-polish';
import { observedPolishFinalText } from '../src/obs/terminal-polish-timing';
import { log } from '../src/log';
import { startStandIn, type StandIn } from './fixtures/llm-stand-in-server';

const RAW = 'lets meet at 2 no wait 3 pm tomorrow';
const GOOD = "Let's meet at 2, no wait, 3 pm tomorrow."; // passes the strict guard
const BAD = "Let's meet at 2 pm tomorrow.";               // drops the repair: guard rejects

let s: StandIn;
let breaker: LlmCircuitBreaker;
function route(minMs = 600): LlmRoute {
  return { fallback: { cfg: s.fb, streamEnv: { FLOWMIC_LLM_VENDOR_BODY: '', FLOWMIC_LLM_VENDOR_BODY_ENDPOINT: s.fb.endpoint } }, breaker, minMs };
}
const warned = (needle: string): boolean => vi.mocked(log.warn).mock.calls.some((c) => String(c[0]).includes(needle));

beforeEach(async () => {
  __resetLlmFallbackForTest();
  breaker = new LlmCircuitBreaker();
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
  s = await startStandIn({ fb: { kind: 'ok', text: GOOD } });
});
afterEach(async () => { vi.restoreAllMocks(); await s.close(); });

describe('switch triggers (each answered by the fallback)', () => {
  const cases: Array<[string, Parameters<StandIn['queue']['main']['push']>[0]]> = [
    ['HTTP 500', { kind: 'status', status: 500 }],
    ['HTTP 503', { kind: 'status', status: 503 }],
    ['HTTP 429', { kind: 'status', status: 429 }],
    ['transport error (socket destroyed)', { kind: 'destroy' }],
  ];
  for (const [name, reply] of cases) {
    it(name, async () => {
      s.queue.main.push(reply);
      const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
      expect(s.count('main')).toBe(1);
      expect(s.count('fb')).toBe(1);
      expect(r.text).toBe(GOOD);
      expect(polishWireSignal(r)).toEqual({ polish: 'applied' });
      expect(r.route).toEqual({ model: 'gemini-3.5-flash-lite', fallback: true, cause: 'main_error' });
      // The fallback's own figures; the call that broke off had reached the main model, so
      // what was sent to it is estimated and added (book 22 §4.6). A refusal counts nothing.
      const { tokensIn, tokensOut } = r.usage!;
      expect([tokensIn > 10, tokensOut]).toEqual([reply.kind === 'destroy', 5]);
      if (reply.kind !== 'destroy') expect(tokensIn).toBe(10);
      expect(warned('switching this request to the fallback model')).toBe(true);
    });
  }

  it('no first token inside the limit: the limit is spent, so no fallback call, but the breaker counts it', async () => {
    s.queue.main.push({ kind: 'hang' });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 400 });
    expect(s.count('fb')).toBe(0);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'timeout' });
    expect(r.text).toBe(RAW);
    expect(breaker.snapshot().consecutiveFailures).toBe(1);
  });
});

describe('non-triggers (the fallback is never called)', () => {
  it('a guard rejection of the main model\'s output keeps today\'s handling', async () => {
    s.queue.main.push({ kind: 'ok', text: BAD });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    expect(s.count('fb')).toBe(0);
    expect(r.text).toBe(RAW);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
    expect(r.route).toEqual({ model: 'deepseek-v4-flash', fallback: false });
    expect(breaker.snapshot().consecutiveFailures).toBe(0); // the model answered
  });

  for (const status of [400, 401, 403, 404]) {
    it(`HTTP ${status}`, async () => {
      s.queue.main.push({ kind: 'status', status });
      const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
      expect(s.count('fb')).toBe(0);
      expect(r.text).toBe(RAW);
      expect(r.reason).toBeDefined();
    });
  }

  it('the caller\'s own cancel', async () => {
    s.queue.main.push({ kind: 'hang' });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 100);
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000, signal: ctrl.signal });
    expect(s.count('fb')).toBe(0);
    expect(r.reason).toBe('cancelled');
    expect(breaker.snapshot().consecutiveFailures).toBe(0);
  });
});

describe('time floor', () => {
  it('less than the floor left after the main failure: not started, today\'s failure', async () => {
    s.queue.main.push({ kind: 'status', status: 500, delayMs: 700 });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 1000 });
    expect(s.count('fb')).toBe(0);
    expect(r.text).toBe(RAW);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'timeout' });
    expect(warned('less than the floor remains')).toBe(true);
  });

  it('the fallback gets only the remaining time: a slow fallback is cut at the original limit', async () => {
    s.queue.main.push({ kind: 'status', status: 500, delayMs: 200 });
    s.queue.fb.push({ kind: 'ok', text: GOOD, delayMs: 3000 });
    const t0 = Date.now();
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 1200 });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(s.count('fb')).toBe(1);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'timeout' });
    expect(r.route).toMatchObject({ fallback: true });
  });
});

describe('both fail', () => {
  it('exactly today\'s skipped outcome, never unpolished text called polished', async () => {
    s.queue.main.push({ kind: 'status', status: 502 });
    s.queue.fb.push({ kind: 'status', status: 503 });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    expect(r.text).toBe(RAW);
    expect(r.applied).toBe(false);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'timeout' });
  });

  it('the fallback\'s output goes through the same guard', async () => {
    s.queue.main.push({ kind: 'status', status: 500 });
    s.queue.fb.push({ kind: 'ok', text: BAD });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    expect(r.text).toBe(RAW);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
  });
});

describe('breaker through polish', () => {
  it('3 failures open it; then requests go straight to the fallback; a probe success closes it', async () => {
    let now = 1_000_000;
    breaker = new LlmCircuitBreaker({ now: () => now });
    for (let i = 0; i < 3; i++) {
      s.queue.main.push({ kind: 'status', status: 500 });
      await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    }
    expect(breaker.snapshot().state).toBe('open');
    const before = s.count('main');
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    expect(s.count('main')).toBe(before);
    expect(r.route).toEqual({ model: 'gemini-3.5-flash-lite', fallback: true, cause: 'breaker_open' });
    // The Lite family gets its own prompt, by the registry.
    const fbSystem = ((s.requests.at(-1)?.body['messages'] as Array<{ content: string }>)[0] as { content: string }).content;
    expect(fbSystem).toMatch(/^You correct a speech-to-text transcript\. The user message is the transcript\./);
    now += 60_000;
    s.queue.main.push({ kind: 'ok', text: GOOD });
    const probe = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 5000 });
    expect(probe.route).toEqual({ model: 'deepseek-v4-flash', fallback: false });
    expect(breaker.snapshot().state).toBe('closed');
    const mainSystem = ((s.requests.at(-1)?.body['messages'] as Array<{ content: string }>)[0] as { content: string }).content;
    expect(mainSystem).toBe(POLISH_SYSTEM_PROMPT);
  });
});

describe('Smooth -> Strict retry stays on the model that answered', () => {
  it('fallback answered smooth (refused): the strict retry also goes to the fallback', async () => {
    s.queue.main.push({ kind: 'status', status: 500 });
    s.queue.fb.push({ kind: 'ok', text: BAD }, { kind: 'ok', text: GOOD });
    const r = await polishFinalText(RAW, s.main, { llmRoute: route(), budgetMs: 6000, strength: 'smooth' });
    expect(s.count('main')).toBe(1);
    expect(s.count('fb')).toBe(2);
    expect(r).toMatchObject({ text: GOOD, appliedStrength: 'strict', route: { fallback: true, cause: 'main_error' } });
  });
});

describe('records', () => {
  it('stt.polish.timing names the model that answered and says it was a fallback', async () => {
    const env = { FLOWMIC_LLM_FALLBACK_ENABLED: '1', FLOWMIC_LLM_FALLBACK_PROTOCOL: 'openai-compatible', FLOWMIC_LLM_FALLBACK_ENDPOINT: s.fb.endpoint, FLOWMIC_LLM_FALLBACK_MODEL: s.fb.model, FLOWMIC_LLM_FALLBACK_API_KEY: 'placeholder' };
    vi.stubEnv('FLOWMIC_LLM_FALLBACK_ENABLED', env.FLOWMIC_LLM_FALLBACK_ENABLED);
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    try {
      s.queue.main.push({ kind: 'status', status: 500 });
      await observedPolishFinalText(RAW, { cfg: s.main, source: 'managed-default' }, { budgetMs: 5000 });
      const line = vi.mocked(log.info).mock.calls.find((c) => c[0] === 'stt.polish.timing')?.[1] as Record<string, unknown>;
      expect(line).toMatchObject({ llm_source: 'managed', model: 'gemini-3.5-flash-lite', llm_fallback: true, llm_fallback_cause: 'main_error', outcome: 'applied' });
    } finally { vi.unstubAllEnvs(); }
  });
});
