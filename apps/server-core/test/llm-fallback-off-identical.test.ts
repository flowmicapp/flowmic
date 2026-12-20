// Card LLM-FALLBACK — "switch off = exactly today". Every fixture runs twice
// through the production entry points (observedPolishFinalText and
// createComposeFactory, both reading process.env as on the relay): once with no
// fallback variables at all (the build as it was), once with a FULLY configured
// fallback whose switch is not '1'. Outputs, wire signals, usage, the timing
// line, and the exact request bytes sent to the main model must be identical,
// and the fallback server must never be called.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observedPolishFinalText } from '../src/obs/terminal-polish-timing';
import { __resetPolishCacheForTest, polishWireSignal, type PolishResult } from '../src/stt/stt-polish';
import { createComposeFactory, readComposeOutput, readComposeUsage, type ComposeRun } from '../src/compose';
import { __resetLlmFallbackForTest } from '../src/compose/llm-fallback';
import { createDbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { log } from '../src/log';
import { startStandIn, type Reply, type StandIn } from './fixtures/llm-stand-in-server';

const RAW = 'lets meet at 2 no wait 3 pm tomorrow';
const GOOD = "Let's meet at 2, no wait, 3 pm tomorrow.";
const BAD = "Let's meet at 2 pm tomorrow.";
const SOURCE = 'so um we should move the call to next week because the team is busy';
const ORGANIZED = 'We should move the call to next week because the team is busy.';

const POLISH_FIXTURES: Array<[string, Reply, 'strict' | 'smooth']> = [
  ['accepted', { kind: 'ok', text: GOOD }, 'strict'],
  ['guard reject', { kind: 'ok', text: BAD }, 'strict'],
  ['smooth refused, strict retried', { kind: 'ok', text: BAD }, 'smooth'],
  ['HTTP 500', { kind: 'status', status: 500 }, 'strict'],
  ['HTTP 429', { kind: 'status', status: 429 }, 'strict'],
  ['HTTP 401', { kind: 'status', status: 401 }, 'strict'],
  ['transport error', { kind: 'destroy' }, 'strict'],
];
const COMPOSE_FIXTURES: Array<[string, Reply]> = [
  ['accepted', { kind: 'ok', text: ORGANIZED }],
  ['HTTP 502', { kind: 'status', status: 502 }],
  ['HTTP 429', { kind: 'status', status: 429 }],
  ['transport error', { kind: 'destroy' }],
];

let s: StandIn;
beforeEach(async () => {
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
  s = await startStandIn({ fb: { kind: 'ok', text: GOOD } });
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await s.close(); });

function setEnv(fallbackSwitch: 'absent' | string | undefined): void {
  vi.unstubAllEnvs();
  const managed = { FLOWMIC_MANAGED_LLM_ENABLED: '1', FLOWMIC_MANAGED_LLM_PROTOCOL: 'openai-compatible', FLOWMIC_MANAGED_LLM_ENDPOINT: s.main.endpoint, FLOWMIC_MANAGED_LLM_MODEL: s.main.model, FLOWMIC_MANAGED_LLM_API_KEY: 'EMPTY' };
  for (const [k, v] of Object.entries(managed)) vi.stubEnv(k, v);
  const fb = { FLOWMIC_LLM_FALLBACK_PROTOCOL: 'openai-compatible', FLOWMIC_LLM_FALLBACK_ENDPOINT: s.fb.endpoint, FLOWMIC_LLM_FALLBACK_MODEL: s.fb.model, FLOWMIC_LLM_FALLBACK_API_KEY: 'placeholder', FLOWMIC_LLM_FALLBACK_VENDOR_BODY: '{"reasoning_effort":"minimal"}' };
  for (const k of [...Object.keys(fb), 'FLOWMIC_LLM_FALLBACK_ENABLED']) vi.stubEnv(k, undefined);
  if (fallbackSwitch === 'absent') return;
  for (const [k, v] of Object.entries(fb)) vi.stubEnv(k, v);
  vi.stubEnv('FLOWMIC_LLM_FALLBACK_ENABLED', fallbackSwitch);
}

function stableResult(r: PolishResult): unknown {
  const { timing, firstCall, ...rest } = r; // wall-clock numbers are not outputs
  return { ...rest, wire: polishWireSignal(r), cacheHit: timing?.cacheHit, charsOut: timing?.charsOut, finishReason: timing?.finishReason,
    firstCall: firstCall ? { charsOut: firstCall.charsOut, finishReason: firstCall.finishReason } : null };
}
function stableTimingLine(): unknown {
  const line = vi.mocked(log.info).mock.calls.filter((c) => c[0] === 'stt.polish.timing').at(-1)?.[1] as Record<string, unknown> | undefined;
  if (!line) return null;
  const { elapsed_ms: _e, ttfb_ms: _t, first_elapsed_ms: _fe, first_ttfb_ms: _ft, ...rest } = line;
  return rest;
}

async function polishOnce(reply: Reply, strength: 'strict' | 'smooth'): Promise<unknown> {
  __resetPolishCacheForTest(); __resetLlmFallbackForTest();
  s.requests.length = 0;
  s.queue.main.push(reply, reply);
  vi.mocked(log.info).mockClear();
  const r = await observedPolishFinalText(RAW, { cfg: s.main, source: 'managed-default' }, { strength, budgetMs: 5000 });
  s.queue.main.length = 0;
  return { result: stableResult(r), timing: stableTimingLine(), mainRequests: s.requests.filter((q) => q.path === 'main').map((q) => q.raw), fbCalls: s.count('fb') };
}

async function composeOnce(reply: Reply): Promise<unknown> {
  __resetLlmFallbackForTest();
  s.requests.length = 0;
  s.queue.main.push(reply);
  const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('off-identical') });
  db.users.insert({ id: 'u', display_name: 'U', plan: 'free' });
  const run = createComposeFactory({ settings: db.settings, usage: { recordLlmUsage: () => {} } })({ userId: 'u', task: 'organize', sourceText: SOURCE, sourceLang: 'en' }) as ComposeRun;
  const chunks: string[] = [];
  let code: unknown = null;
  try { for await (const c of run.run({ task: 'organize', source_text: SOURCE, source_lang: 'en' })) chunks.push(c); } catch (e) { code = (e as { code?: string }).code ?? String(e); }
  s.queue.main.length = 0;
  return { chunks, code, output: readComposeOutput(run), usage: readComposeUsage(run), timing: run.timingModel(), mainRequests: s.requests.filter((q) => q.path === 'main').map((q) => q.raw), fbCalls: s.count('fb') };
}

describe('switch off = identical to the build without a fallback', () => {
  for (const sw of [undefined, '0', 'true', 'yes', ' 1']) {
    it(`polish, switch ${JSON.stringify(sw)}`, async () => {
      for (const [name, reply, strength] of POLISH_FIXTURES) {
        setEnv('absent');
        const today = await polishOnce(reply, strength);
        setEnv(sw);
        const off = await polishOnce(reply, strength);
        expect(off, name).toEqual(today);
        expect((off as { fbCalls: number }).fbCalls, name).toBe(0);
      }
    });

    it(`compose, switch ${JSON.stringify(sw)}`, async () => {
      for (const [name, reply] of COMPOSE_FIXTURES) {
        setEnv('absent');
        const today = await composeOnce(reply);
        setEnv(sw);
        const off = await composeOnce(reply);
        expect(off, name).toEqual(today);
        expect((off as { fbCalls: number }).fbCalls, name).toBe(0);
      }
    });
  }

  it('CONTROL: with the switch at 1 the same fixtures do reach the fallback (the comparison is not blind)', async () => {
    setEnv('1');
    const on = await polishOnce({ kind: 'status', status: 500 }, 'strict') as { fbCalls: number; result: { text: string } };
    expect(on.fbCalls).toBe(1);
    expect(on.result.text).toBe(GOOD);
    const c = await composeOnce({ kind: 'status', status: 502 }) as { fbCalls: number };
    expect(c.fbCalls).toBe(1);
  });
});
