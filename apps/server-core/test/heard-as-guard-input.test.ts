// Card R2 (2026-12-16) — polishFinalText hands PolishDeps.declaredForms to the
// polish check (GuardOpts.declaredForms), on both the fresh and the cached
// path; without it the check's options are what they were. What the check does
// with the list is card R1's; this file pins only that the list arrives.
//
// REVERSE CONTROL (run with `npx vitest run test/heard-as-guard-input.test.ts`):
// drop the `...(deps.declaredForms …)` spread from either checkMeaningPreserved
// call in src/stt/stt-polish.ts ⇒ red.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig } from '@flowmic/protocol';
import type { LlmEvent } from '../src/compose/llm';

const seen = vi.hoisted(() => ({ opts: [] as Array<Record<string, unknown>> }));
vi.mock('../src/stt/stt-polish-guard', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/stt-polish-guard')>();
  return {
    ...real,
    checkMeaningPreserved: (raw: string, pol: string, opts?: Record<string, unknown>) => {
      seen.opts.push(opts ?? {});
      return real.checkMeaningPreserved(raw, pol, opts as never);
    },
  };
});

import { __resetPolishCacheForTest, polishFinalText } from '../src/stt/stt-polish';

const CFG: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'test-model' };
const streamerFor = () => async function* (): AsyncGenerator<LlmEvent> {
  yield { kind: 'done', full: '用Creem收款。', usage: { tokens_in: 10, tokens_out: 5 } } as LlmEvent;
};
const FORMS = [{ term: 'Creem', aliases: [], heardAs: ['cream'] }];

describe('declared wrong forms reach the polish check', () => {
  beforeEach(() => { __resetPolishCacheForTest(); seen.opts.length = 0; });

  it('fresh call, then the cached call, both carry declaredForms', async () => {
    await polishFinalText('用cream收款', CFG, { streamerFor, protectedTerms: ['Creem'], declaredForms: FORMS });
    await polishFinalText('用cream收款', CFG, { streamerFor, protectedTerms: ['Creem'], declaredForms: FORMS });
    expect(seen.opts.length).toBe(2);
    for (const o of seen.opts) expect(o.declaredForms).toEqual(FORMS);
  });

  it('without declaredForms the check options carry no such key', async () => {
    await polishFinalText('用cream收款', CFG, { streamerFor, protectedTerms: ['Creem'] });
    expect(seen.opts.length).toBe(1);
    expect('declaredForms' in seen.opts[0]!).toBe(false);
  });
});
