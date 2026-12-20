// Card LLM-FALLBACK — organize / translate through createComposeFactory against a
// local stand-in for both model servers. The managed default comes from the env,
// exactly as on the relay, so the factory's own `llmRouteFor` wiring is exercised.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDbConnection, type DbConnection } from '../src/db/connection';
import { deriveKey } from '../src/auth/crypto';
import { createComposeFactory, readComposeOutput, readComposeUsage, type ComposeRun } from '../src/compose';
import { __resetLlmFallbackForTest, llmFallbackBreakerState } from '../src/compose/llm-fallback';
import { log } from '../src/log';
import { startStandIn, type StandIn } from './fixtures/llm-stand-in-server';

const U = 'fallback-compose-user';
const SOURCE = 'so um we should move the call to next week because the team is busy';
const ORGANIZED = 'We should move the call to next week because the team is busy.';

let s: StandIn;
let db: DbConnection;

function envFor(st: StandIn, enabled: string | undefined): Record<string, string | undefined> {
  return {
    FLOWMIC_MANAGED_LLM_ENABLED: '1',
    FLOWMIC_MANAGED_LLM_PROTOCOL: 'openai-compatible',
    FLOWMIC_MANAGED_LLM_ENDPOINT: st.main.endpoint,
    FLOWMIC_MANAGED_LLM_MODEL: st.main.model,
    FLOWMIC_MANAGED_LLM_API_KEY: 'EMPTY',
    FLOWMIC_LLM_FALLBACK_ENABLED: enabled,
    FLOWMIC_LLM_FALLBACK_PROTOCOL: 'openai-compatible',
    FLOWMIC_LLM_FALLBACK_ENDPOINT: st.fb.endpoint,
    FLOWMIC_LLM_FALLBACK_MODEL: st.fb.model,
    FLOWMIC_LLM_FALLBACK_API_KEY: 'placeholder',
  };
}

async function organize(): Promise<{ run: ComposeRun; chunks: string[]; error: unknown }> {
  const factory = createComposeFactory({ settings: db.settings, usage: { recordLlmUsage: () => {} } });
  const run = factory({ userId: U, task: 'organize', sourceText: SOURCE, sourceLang: 'en' }) as ComposeRun;
  const chunks: string[] = [];
  let error: unknown = null;
  try { for await (const c of run.run({ task: 'organize', source_text: SOURCE, source_lang: 'en' })) chunks.push(c); } catch (e) { error = e; }
  return { run, chunks, error };
}

beforeEach(async () => {
  __resetLlmFallbackForTest();
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
  s = await startStandIn({ fb: { kind: 'ok', text: ORGANIZED, usage: { in: 30, out: 12 } } });
  db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('fallback-compose') });
  db.users.insert({ id: U, display_name: 'F', plan: 'free' });
  for (const [k, v] of Object.entries(envFor(s, '1'))) vi.stubEnv(k, v);
});
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await s.close(); });

describe('compose fallback', () => {
  it('main 5xx before any text: the fallback answers, with the same prompt and the same guard', async () => {
    s.queue.main.push({ kind: 'status', status: 502 });
    const { run, chunks, error } = await organize();
    expect(error).toBeNull();
    expect(chunks.join('')).toBe(ORGANIZED);
    expect(readComposeOutput(run)).toBe(ORGANIZED);
    const [mainReq, fbReq] = s.requests;
    expect(fbReq?.body['messages']).toEqual(mainReq?.body['messages']); // organize keeps today's prompt for both
    expect(fbReq?.body['model']).toBe('gemini-3.5-flash-lite');
    expect(run.timingModel()).toEqual({ llm_source: 'managed', model: 'gemini-3.5-flash-lite', llm_fallback: true, llm_fallback_cause: 'main_error' });
    expect(readComposeUsage(run)).toMatchObject({ tokensIn: 30, tokensOut: 12, isByok: false });
  });

  it('main fails after text already reached the client: no switch, today\'s error', async () => {
    s.queue.main.push({ kind: 'ok', text: 'We should', firstTokenThenDestroy: true });
    const { chunks, error } = await organize();
    expect(chunks).toEqual(['We should']);
    expect((error as { code?: string })?.code).toBe('LLM_TIMEOUT');
    expect(s.count('fb')).toBe(0);
    expect(llmFallbackBreakerState().consecutiveFailures).toBe(1); // still counted against the main model
  });

  it('a guard rejection of the main model\'s output does not switch', async () => {
    s.queue.main.push({ kind: 'ok', text: '我们应该把电话会议改到下周，因为团队很忙。' }); // English in, Chinese out: refused
    const { error, run } = await organize();
    expect(error).not.toBeNull();
    expect(s.count('fb')).toBe(0);
    expect(run.timingModel()).toEqual({ llm_source: 'managed', model: 'deepseek-v4-flash', llm_fallback: false });
  });

  it('both fail: today\'s compose error, nothing delivered', async () => {
    s.queue.main.push({ kind: 'status', status: 500 });
    s.queue.fb.push({ kind: 'status', status: 429 });
    const { chunks, error, run } = await organize();
    expect(chunks).toEqual([]);
    expect((error as { code?: string })?.code).toBe('LLM_RATE_LIMITED');
    expect(readComposeOutput(run)).toBeNull();
  });

  it('a user-configured model never falls back to ours', async () => {
    db.settings.write(U, 'llm.config', { protocol: 'openai-compatible', endpoint: s.main.endpoint, model: 'users-own', api_key: 'EMPTY' });
    s.queue.main.push({ kind: 'status', status: 500 });
    const { error } = await organize();
    expect((error as { code?: string })?.code).toBe('LLM_TIMEOUT');
    expect(s.count('fb')).toBe(0);
  });
});
