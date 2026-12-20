// Card LLM-FALLBACK — the per-model realtime-polish prompt registry.
// The two fixtures are the `lite-v1` texts the 2026-12-10 bakeoff measured
// (round 2, prompts-2/lite-v1-{strict,smooth}.txt, header line dropped), so
// the product sends the prompt that was measured, not a retelling of it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLISH_PROMPT_FAMILIES, polishPromptVariantFor, polishTaskPromptFor } from '../src/stt/stt-polish-prompt-variants';
import { polishSystemPromptWithScenario } from '../src/stt/stt-polish-prompts';
import { LlmCircuitBreaker } from '../src/compose/llm-fallback';
import { __resetPolishCacheForTest, polishFinalText } from '../src/stt/stt-polish';
import { log } from '../src/log';

const fixture = (n: string): string => readFileSync(join(__dirname, 'fixtures', n), 'utf8').replace(/\r\n/g, '\n').trimEnd();

beforeEach(() => { for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('registry', () => {
  it('the Lite family gets lite-v1; everything else, and no model, gets today\'s prompt', () => {
    expect(polishPromptVariantFor('gemini-3.5-flash-lite')).toEqual({ family: 'gemini-flash-lite', variant: 'lite-v1' });
    expect(polishPromptVariantFor('models/gemini-3.5-flash-lite')).toMatchObject({ variant: 'lite-v1' });
    expect(polishPromptVariantFor('gemini-3.5-flash-lite-preview-09')).toMatchObject({ variant: 'lite-v1' });
    for (const m of ['deepseek-v4-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'qwen3.5-4b', 'gpt-lite', 'gemini-3.5-flash-literal']) {
      expect(polishPromptVariantFor(m)).toEqual({ family: null, variant: 'production' });
    }
    expect(polishPromptVariantFor(null)).toEqual({ family: null, variant: 'production' });
    expect(POLISH_PROMPT_FAMILIES.length).toBe(1);
  });

  it('lite-v1 is byte for byte the measured bakeoff prompt', () => {
    expect(polishTaskPromptFor('gemini-3.5-flash-lite', 'strict', '', false)).toBe(fixture('polish-prompt-lite-v1-strict.txt'));
    expect(polishTaskPromptFor('gemini-3.5-flash-lite', 'smooth', '', false)).toBe(fixture('polish-prompt-lite-v1-smooth.txt'));
  });

  it('production models and the off path get exactly today\'s prompt, scenario and line-break variants included', () => {
    for (const strength of ['strict', 'smooth'] as const) {
      for (const lb of [false, true]) {
        for (const block of ['', 'BACKGROUND CONTEXT: x']) {
          const today = polishSystemPromptWithScenario(strength, block, lb);
          expect(polishTaskPromptFor(null, strength, block, lb)).toBe(today);
          expect(polishTaskPromptFor('deepseek-v4-flash', strength, block, lb)).toBe(today);
          const lite = polishTaskPromptFor('gemini-3.5-flash-lite', strength, block, lb);
          expect(lite).not.toBe(today);
          if (block) expect(lite.startsWith(`${block}\n\n`)).toBe(true);
        }
      }
    }
    // The line-break rule reaches the variant (rule 1a is lifted, not copied).
    expect(polishTaskPromptFor('gemini-3.5-flash-lite', 'strict', '', true)).toMatch(/dictates punctuation or layout/);
  });
});

describe('the cache key separates the prompt variants', () => {
  it('an output cached for one model is not served to the other', async () => {
    __resetPolishCacheForTest();
    const main = { protocol: 'openai-compatible' as const, endpoint: 'http://main.invalid/v1', api_key: 'EMPTY', model: 'deepseek-v4-flash' };
    const fb = { ...main, endpoint: 'http://fb.invalid/v1', model: 'gemini-3.5-flash-lite' };
    const systems: string[] = [];
    const streamerFor = () => async function* (o: { system: string }) {
      systems.push(o.system);
      yield { kind: 'done' as const, full: "Let's meet at 2, no wait, 3 pm tomorrow.", finish_reason: 'stop' as const };
    };
    const raw = 'lets meet at 2 no wait 3 pm tomorrow';
    let now = 0;
    const breaker = new LlmCircuitBreaker({ now: () => now });
    const route = { fallback: { cfg: fb, streamEnv: {} }, breaker, minMs: 600 };
    await polishFinalText(raw, main, { llmRoute: route, streamerFor: streamerFor as never });
    for (let i = 0; i < 3; i++) breaker.record('main', 'fail');
    const viaFb = await polishFinalText(raw, main, { llmRoute: route, streamerFor: streamerFor as never });
    expect(viaFb.timing?.cacheHit).toBe(false); // same text, other model + prompt: a miss
    expect(systems).toHaveLength(2);
    expect(systems[0]).not.toBe(systems[1]);
    const again = await polishFinalText(raw, main, { llmRoute: route, streamerFor: streamerFor as never });
    expect(again.timing?.cacheHit).toBe(true);
    expect(again.route).toMatchObject({ fallback: true });
    now += 60_000;
    // A cache hit while a probe is granted frees the probe slot.
    const hitMain = await polishFinalText(raw, main, { llmRoute: route, streamerFor: streamerFor as never });
    expect(hitMain.timing?.cacheHit).toBe(true);
    expect(breaker.snapshot().probeInFlight).toBe(false);
  });
});
