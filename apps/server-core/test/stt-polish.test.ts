// WP-R4-6 — the opt-in LLM polish layer (engine face). This file carries the
// legacy F-3073 adversarial guard vectors + polishFinalText budget/cache/fallback
// vectors VERBATIM (ported from legacy stt-polish.test.ts), PLUS the two new-line
// contract points:
//   • the honest WIRE MAPPING (lead clarification 2026-07-24): a REASON ⇒
//     skipped + normalized 4-value reason; NO reason (incl. cache hit / LLM echo
//     identical to input) ⇒ applied, regardless of the legacy `applied` diff bit;
//   • the 4 normalized skip reasons (timeout / llm_error / empty_output /
//     guard_reject) driven through a fake streamer.
// Assertions reference only the spec-exposed contract: checkMeaningPreserved's
// accept/reject verdict, polishFinalText's {text, applied, reason, skipReason}
// shape, and polishWireSignal's {polish, polish_reason?} shape.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig, LlmProtocol } from '@flowmic/protocol';

const guardMock = vi.hoisted(() => ({ throwNext: false }));
vi.mock('../src/stt/stt-polish-guard', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/stt/stt-polish-guard')>();
  return {
    ...real,
    checkMeaningPreserved: (...args: Parameters<typeof real.checkMeaningPreserved>) => {
      if (guardMock.throwNext) {
        guardMock.throwNext = false;
        throw new Error('guard boom');
      }
      return real.checkMeaningPreserved(...args);
    },
  };
});
import {
  checkMeaningPreserved,
  polishFinalText,
  polishWireSignal,
  polishWireSignalFor,
  polishBudgetMs,
  POLISH_BUDGET_MS,
  POLISH_BUDGET_MAX_MS,
  __resetPolishCacheForTest,
  __promptDigestCountForTest,
} from '../src/stt/stt-polish';
import type { LlmEvent, LlmStreamer } from '../src/compose/llm';

const CFG: LlmConfig = {
  protocol: 'openai-compatible',
  endpoint: 'http://test.invalid/v1',
  api_key: 'EMPTY',
  model: 'test-model',
};

beforeEach(() => __resetPolishCacheForTest());

// ─── ported §3.3 adversarial matrix — MUST-REJECT ─────────────────────
describe('checkMeaningPreserved — MUST-REJECT (ported F-3073 vectors)', () => {
  it('T-R1 negation removed (我不去 -> 我去) rejects', () => {
    expect(checkMeaningPreserved('我不去', '我去').ok).toBe(false);
  });
  it('T-R2 negation added (我去 -> 我不去) rejects', () => {
    expect(checkMeaningPreserved('我去', '我不去').ok).toBe(false);
  });
  it('T-R3 quantifier flip (大家都同意 -> 大家只同意) rejects', () => {
    expect(checkMeaningPreserved('大家都同意', '大家只同意').ok).toBe(false);
  });
  it('T-R4 modal flip (你可以走 -> 你必须走) rejects', () => {
    expect(checkMeaningPreserved('你可以走', '你必须走').ok).toBe(false);
  });
  it('T-R5 quantifier flip (all -> some) rejects', () => {
    expect(checkMeaningPreserved('all users passed', 'some users passed').ok).toBe(false);
  });
  it('T-R6 negation removed (it is not good -> it is good) rejects', () => {
    expect(checkMeaningPreserved('it is not good', 'it is good').ok).toBe(false);
  });
  it('T-R7 numeral change (他有三个 -> 他有五个) rejects', () => {
    expect(checkMeaningPreserved('他有三个', '他有五个').ok).toBe(false);
  });
  it('open-class multiset delta (他很高兴 -> 她真开心) rejects (single diff hunk, GAP-2)', () => {
    expect(checkMeaningPreserved('他很高兴', '她真开心').ok).toBe(false);
  });
  it('a wholesale unrelated rewrite is rejected by the cardinality bound', () => {
    expect(checkMeaningPreserved('今天天气很好我们去公园散步吧', '关于季度营收的会议纪要如下所示内容').ok).toBe(false);
  });
});

// ─── ported §3.3 adversarial matrix — MUST-ACCEPT ─────────────────────
describe('checkMeaningPreserved — MUST-ACCEPT (ported F-3073 vectors)', () => {
  it('T-A1 open-class homophone fix (打开飞麦克 -> 打开FlowMic) accepts', () => {
    const r = checkMeaningPreserved('打开飞麦克', '打开FlowMic');
    expect(r.ok, r.reason).toBe(true);
  });
  it('T-A2 punctuation-only (你好世界 -> 你好，世界。) accepts', () => {
    const r = checkMeaningPreserved('你好世界', '你好，世界。');
    expect(r.ok, r.reason).toBe(true);
  });
  it('T-A3 identical input/output is idempotent-accept', () => {
    const r = checkMeaningPreserved('这是一个测试', '这是一个测试');
    expect(r.ok, r.reason).toBe(true);
  });
});

// ─── fake streamer helper (yields fixed LLM events) ───────────────────
function fakeStreamerFor(events: LlmEvent[]): (protocol: LlmProtocol) => LlmStreamer {
  return (_protocol) => async function* (): AsyncGenerator<LlmEvent> {
    for (const e of events) yield e;
  };
}

// ─── ported polishFinalText — budget / cache / fallback (fetch-injected) ─
function fakeFetchOnce(body: string): typeof fetch {
  return (async () => new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: body } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )) as unknown as typeof fetch;
}
function fakeFetchHttpError(status: number): typeof fetch {
  return (async () => new Response('err', { status })) as unknown as typeof fetch;
}
function fakeFetchHang(): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  })) as unknown as typeof fetch;
}

describe('polishFinalText — ported budget / cache / fallback vectors', () => {
  it('applies a guard-accepted correction (applied=true)', async () => {
    const r = await polishFinalText('打开飞麦克', CFG, { fetch: fakeFetchOnce('打开FlowMic') });
    expect(r.applied).toBe(true);
    expect(r.text).toBe('打开FlowMic');
  });

  it('falls back to raw text on guard rejection (closed-class drift)', async () => {
    const r = await polishFinalText('我不去', CFG, { fetch: fakeFetchOnce('我去') });
    expect(r.applied).toBe(false);
    expect(r.text).toBe('我不去');
    expect(typeof r.reason).toBe('string');
    expect((r.reason as string).length).toBeGreaterThan(0);
  });

  it('rejects an output that drifts a protected dictionary term (lead ruling: polish never undoes the deterministic leg)', async () => {
    // live-chain evidence shape: dict leg produced `formatFlowMic`; the live vLLM "fixed" it
    // to `FormatFlow Mic` — small enough for the ported guard's calibration, but
    // it undoes the user's explicit canonical term ⇒ guard_reject.
    const r = await polishFinalText(
      '欢迎使用formatFlowMic语音输入。',
      CFG,
      { fetch: fakeFetchOnce('欢迎使用 FormatFlow Mic 语音输入。'), protectedTerms: ['FlowMic'] },
    );
    expect(r.applied).toBe(false);
    expect(r.text).toBe('欢迎使用formatFlowMic语音输入。');
    expect(r.reason).toBe('dict-term-drift:FlowMic');
    expect(r.skipReason).toBe('guard_reject');
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
  });

  it('an INTRODUCED protected term is the correction, not drift (owner ruling 2026-08-24)', async () => {
    // 🔴 THIS TEST ASSERTED THE OPPOSITE UNTIL 2026-08-24, and its reasoning was
    // sound for the world it was written in. Verbatim, so the change is legible:
    //
    //     「Input has 1 `FlowMic`, output has 2 (the LLM "canonicalized" an extra
    //      spot on its own): occurrence-count drift ⇒ reject. Only the
    //      deterministic leg may introduce canonical terms.」
    //
    // That last sentence was true because the model was never TOLD the user's
    // vocabulary — the deterministic replacer ran first and had already put the
    // canonical form into the input, so an introduction could only be the model
    // inventing something. Card A4 (owner ruling 2026-08-24) hands the model the
    // scenario card, precisely so it can repair a mis-hearing the replacer
    // cannot: a bare CJK term with no alias has nothing to map FROM.
    //
    // With the old rule those two changes cancel exactly: every successful use
    // of the vocabulary we just supplied became `guard_reject`, and the user got
    // the mis-heard text back. Measured shape of that on the production line is
    // in test/polish-guard-declared-terms.test.ts.
    //
    // ⚠️ The UNDO direction is unchanged and is asserted in the test above: a
    // model that DROPS a declared term is still refused. That is what the check
    // was written to catch and it still catches it.
    const r = await polishFinalText(
      '打开飞麦克然后用FlowMic',
      CFG,
      { fetch: fakeFetchOnce('打开FlowMic然后用FlowMic'), protectedTerms: ['FlowMic'] },
    );
    expect(r.skipReason).toBeUndefined();
    expect(r.text).toBe('打开FlowMic然后用FlowMic');
  });

  it('accepts an output that keeps every protected term intact (punctuation-only fix)', async () => {
    const ok = await polishFinalText(
      '你好FlowMic世界',
      CFG,
      { fetch: fakeFetchOnce('你好，FlowMic世界。'), protectedTerms: ['FlowMic'] },
    );
    expect(ok.applied).toBe(true);
    expect(ok.text).toBe('你好，FlowMic世界。');
    expect(polishWireSignal(ok)).toEqual({ polish: 'applied' });
  });

  it('a cache hit is re-checked against THIS session\'s protected terms (cache key excludes them)', async () => {
    // Session 1 (no dictionary): output accepted and cached.
    const first = await polishFinalText('打开飞麦克', CFG, { fetch: fakeFetchOnce('打开FlowMic') });
    expect(first.applied).toBe(true);
    // Session 2 (dict protects 飞麦克 → its removal must reject) hits the cache:
    // the cached output drifts the protected term ⇒ honest guard_reject, pure
    // text delivered, no silent reuse.
    const second = await polishFinalText('打开飞麦克', CFG, { fetch: fakeFetchOnce('打开FlowMic'), protectedTerms: ['飞麦克'] });
    expect(second.applied).toBe(false);
    expect(second.reason).toBe('dict-term-drift:飞麦克');
    expect(second.skipReason).toBe('guard_reject');
    expect(second.text).toBe('打开飞麦克');
  });

  it('falls back to raw text on LLM HTTP error', async () => {
    const r = await polishFinalText('你好世界', CFG, { fetch: fakeFetchHttpError(500) });
    expect(r.applied).toBe(false);
    expect(r.text).toBe('你好世界');
    expect(r.reason).toBeTruthy();
  });

  it('falls back to raw text on budget timeout (worst case == today)', async () => {
    const r = await polishFinalText('你好世界', CFG, { fetch: fakeFetchHang(), budgetMs: 20 });
    expect(r.applied).toBe(false);
    expect(r.text).toBe('你好世界');
  });

  it('is idempotent via the content-hash cache (no second fetch call)', async () => {
    let calls = 0;
    const countingFetch: typeof fetch = (async (...args: Parameters<typeof fetch>) => {
      calls += 1;
      return fakeFetchOnce('打开FlowMic')(...args);
    }) as unknown as typeof fetch;
    const first = await polishFinalText('打开飞麦克', CFG, { fetch: countingFetch });
    const second = await polishFinalText('打开飞麦克', CFG, { fetch: countingFetch });
    expect(first.text).toBe(second.text);
    expect(calls).toBe(1);
  });

  it('skips empty input without calling the LLM', async () => {
    const r = await polishFinalText('   ', CFG, { fetch: fakeFetchHang() });
    expect(r.applied).toBe(false);
    expect(r.reason).toBe('empty-input');
  });
});

// ─── NEW: the honest wire mapping (lead clarification) ──────────────────
describe('polishWireSignal — reason presence drives applied vs skipped', () => {
  it('NO reason ⇒ applied (even when the legacy applied bit is false: LLM echoed input)', () => {
    // The success path returns applied=false when cleaned===input, but polish DID
    // run and succeed → the wire must read 'applied' (no "skipped" badge).
    expect(polishWireSignal({ text: 'x', applied: false })).toEqual({ polish: 'applied' });
    expect(polishWireSignal({ text: 'y', applied: true })).toEqual({ polish: 'applied' });
  });
  it('a reason ⇒ skipped + the normalized 4-value reason', () => {
    expect(polishWireSignal({ text: 'x', applied: false, reason: 'closed-class-drift:不', skipReason: 'guard_reject' }))
      .toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
    expect(polishWireSignal({ text: 'x', applied: false, reason: 'empty-input', skipReason: 'empty_output' }))
      .toEqual({ polish: 'skipped', polish_reason: 'empty_output' });
  });
});

describe('polishFinalText — wire-reason normalization via a fake streamer', () => {
  it("LLM echoes input identical ⇒ applied (no reason, applied bit false)", async () => {
    const r = await polishFinalText('大家好。', CFG, { streamerFor: fakeStreamerFor([{ kind: 'done', full: '大家好。' }]) });
    expect(r.reason).toBeUndefined();
    expect(r.applied).toBe(false);
    expect(polishWireSignal(r)).toEqual({ polish: 'applied' });
  });

  it("guard-accepted change ⇒ applied", async () => {
    const r = await polishFinalText('打开飞麦克', CFG, { streamerFor: fakeStreamerFor([{ kind: 'done', full: '打开FlowMic' }]) });
    expect(polishWireSignal(r)).toEqual({ polish: 'applied' });
    expect(r.text).toBe('打开FlowMic');
  });

  it("LLM_TIMEOUT error ⇒ skipped('timeout')", async () => {
    const r = await polishFinalText('你好世界', CFG, { streamerFor: fakeStreamerFor([{ kind: 'error', code: 'LLM_TIMEOUT', message: 'x' }]) });
    expect(r.skipReason).toBe('timeout');
    expect(r.text).toBe('你好世界');
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'timeout' });
  });

  it("a non-timeout transport error ⇒ skipped('llm_error')", async () => {
    // NR-130: this used LLM_AUTH_FAIL, which is now `model_rejected` (below).
    const r = await polishFinalText('你好世界', CFG, { streamerFor: fakeStreamerFor([{ kind: 'error', code: 'LLM_RATE_LIMITED', message: 'x' }]) });
    expect(r.skipReason).toBe('llm_error');
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'llm_error' });
  });

  // NR-130 — one value, one question: a CONFIG refusal (bad key, unknown model)
  // is `model_rejected`; anything waiting can fix keeps its old reason.
  it.each([
    ['LLM_AUTH_FAIL', 'model_rejected'],
    ['LLM_INVALID_MODEL', 'model_rejected'],
    ['LLM_TIMEOUT', 'timeout'],
    ['LLM_RATE_LIMITED', 'llm_error'],
    ['LLM_OVERLOADED', 'llm_error'],
    ['SOMETHING_NEW', 'llm_error'],
  ])('NR-130: streamer error %s ⇒ skipped(%s)', async (code, reason) => {
    const r = await polishFinalText('你好世界', CFG, { streamerFor: fakeStreamerFor([{ kind: 'error', code, message: 'x' } as LlmEvent]) });
    expect(r.text).toBe('你好世界');
    expect(r.skipReason).toBe(reason);
    expect(polishWireSignalFor(r, 'user')).toEqual({ polish: 'skipped', polish_reason: reason });
  });

  it('NR-130: a refused MANAGED key reaches the phone as llm_error (the user has nothing to check)', async () => {
    const r = await polishFinalText('你好世界', CFG, { streamerFor: fakeStreamerFor([{ kind: 'error', code: 'LLM_AUTH_FAIL', message: 'x' }]) });
    expect(r.skipReason).toBe('model_rejected'); // forensic outcome keeps the raw reason
    expect(polishWireSignalFor(r, 'managed-default')).toEqual({ polish: 'skipped', polish_reason: 'llm_error' });
    // Positive control: the same result from a config the user or the seeder owns.
    expect(polishWireSignalFor(r, 'user')).toEqual({ polish: 'skipped', polish_reason: 'model_rejected' });
    expect(polishWireSignalFor(r, 'seed')).toEqual({ polish: 'skipped', polish_reason: 'model_rejected' });
  });

  it("empty LLM output ⇒ skipped('empty_output')", async () => {
    const r = await polishFinalText('你好世界', CFG, { streamerFor: fakeStreamerFor([{ kind: 'done', full: '   ' }]) });
    expect(r.skipReason).toBe('empty_output');
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'empty_output' });
  });

  it("a guard rejection ⇒ skipped('guard_reject') and delivers the raw text", async () => {
    const r = await polishFinalText('我不去', CFG, { streamerFor: fakeStreamerFor([{ kind: 'done', full: '我去' }]) });
    expect(r.skipReason).toBe('guard_reject');
    expect(r.text).toBe('我不去');
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
  });
});

// ─── the latency budget scales with the job ──────────────────────────────
//
// Why these exist: the budget was a FLAT 800 ms, and everything stayed green —
// every test above passes a `budgetMs` explicitly or uses a streamer that
// answers instantly, so not one of them could see that real long dictations
// could never fit. The evidence came from owner's server.log, not from CI
// (4–12 s of audio polished; 24–61 s always LLM_TIMEOUT). These assertions are
// what turn that into something the suite can defend.
describe('polish latency budget scales with input length', () => {
  it('short input keeps the 06 §5 floor exactly', () => {
    expect(polishBudgetMs(1)).toBeGreaterThanOrEqual(POLISH_BUDGET_MS);
    // Degenerate input must degrade to the floor, never to 0 or NaN.
    expect(polishBudgetMs(0)).toBe(POLISH_BUDGET_MS);
    expect(polishBudgetMs(-5)).toBe(POLISH_BUDGET_MS);
    expect(polishBudgetMs(Number.NaN)).toBe(POLISH_BUDGET_MS);
  });

  it('a longer input gets a strictly larger budget', () => {
    // The one property the flat constant could not have: monotonicity.
    expect(polishBudgetMs(200)).toBeGreaterThan(polishBudgetMs(20));
    expect(polishBudgetMs(20)).toBeGreaterThan(polishBudgetMs(1));
  });

  it('the owner-observed failing lengths now fit, and the cap still bounds them', () => {
    // The four utterances that timed out on 2026-07-28 were 126/154/223/255
    // chars. Each must now get materially more than the old flat 800 ms.
    for (const chars of [126, 154, 223, 255]) {
      expect(polishBudgetMs(chars)).toBeGreaterThan(2_000);
    }
    // …but a runaway input can never buy unbounded time: a stalled model has to
    // fail loud rather than hold the utterance forever.
    expect(polishBudgetMs(100_000)).toBe(POLISH_BUDGET_MAX_MS);
  });

  it('polishFinalText USES the scaled budget (not the flat floor)', async () => {
    // The anti-façade half: a pure function nobody wired up would satisfy every
    // assertion above and change nothing in production. This drives the real
    // entry point and fails if `polishFinalText` ever goes back to a constant.
    vi.useFakeTimers();
    try {
      const long = '字'.repeat(200); // budget = min(2000 + 200*20, 6000) = 6000 ms (cap)
      let aborted = false;
      const streamer: LlmStreamer = async function* (opts) {
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener('abort', () => {
            aborted = true;
            resolve();
          });
        });
        yield { kind: 'error', code: 'LLM_TIMEOUT', message: 'aborted' } as LlmEvent;
      };
      const pending = polishFinalText(long, CFG, { streamerFor: () => streamer });

      await vi.advanceTimersByTimeAsync(2_500);
      expect(aborted, 'a flat 2000ms floor would already have aborted here').toBe(false);

      await vi.advanceTimersByTimeAsync(3_600);
      expect(aborted, 'the capped 6000ms budget must eventually fire').toBe(true);

      const r = await pending;
      expect(r.skipReason).toBe('timeout');
      expect(r.text).toBe(long); // delivery is never blocked
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cached guard fallback and exception usage accounting', () => {
  it('if the cached guard throws, falls through to the LLM as a cache miss', async () => {
    let calls = 0;
    const streamerFor = (_p: LlmProtocol): LlmStreamer => async function* () {
      calls += 1;
      yield { kind: 'done', full: '我们去会议室开会。', usage: { tokens_in: 10, tokens_out: 6 } };
    };
    const first = await polishFinalText('我们去会议室开会', CFG, { streamerFor });
    expect(first.applied).toBe(true);
    expect(calls).toBe(1);

    guardMock.throwNext = true;
    const second = await polishFinalText('我们去会议室开会', CFG, { streamerFor });
    expect(guardMock.throwNext).toBe(false);
    expect(calls).toBe(2);
    expect(second.applied).toBe(true);
    expect(second.usage).toEqual({ tokensIn: 10, tokensOut: 6 });
  });

  it('outer exception handler preserves already-spent usage for metering', async () => {
    const streamerFor = (_p: LlmProtocol): LlmStreamer => async function* () {
      yield { kind: 'done', full: '我们去会议室开会。', usage: { tokens_in: 15, tokens_out: 9 } };
    };
    guardMock.throwNext = true;
    const res = await polishFinalText('我们去会议室开会', CFG, { streamerFor });
    expect(guardMock.throwNext).toBe(false);
    expect(res.applied).toBe(false);
    expect(res.reason).toBe('exception');
    expect(res.skipReason).toBe('llm_error');
    expect(res.usage).toEqual({ tokensIn: 15, tokensOut: 9 });
  });
});

describe('polish cache isolation and bounded promptDigests', () => {
  it('isolates cache entries by answering endpoint (BYOK output cannot leak to managed route)', async () => {
    let calls = 0;
    const streamerFor = (cfg: { endpoint: string }) => {
      const answer = cfg.endpoint.includes('byok') ? 'See you tomorrow!' : 'See you tomorrow.';
      const streamer: LlmStreamer = async function* () {
        calls += 1;
        yield { kind: 'done', full: answer, usage: { tokens_in: 10, tokens_out: 4 } };
      };
      return streamer;
    };
    const byok: LlmConfig = { ...CFG, endpoint: 'https://byok.example/v1' };
    const managed: LlmConfig = { ...CFG, endpoint: 'https://managed.example/v1' };

    const a = await polishFinalText('See you tomorrow', byok, { streamerFor: () => streamerFor(byok) });
    expect(a.text).toBe('See you tomorrow!');
    const b = await polishFinalText('See you tomorrow', managed, { streamerFor: () => streamerFor(managed) });
    expect(b.text).toBe('See you tomorrow.');
    expect(b.timing?.cacheHit).toBe(false);
    expect(b.usage).toEqual({ tokensIn: 10, tokensOut: 4 });
    expect(calls).toBe(2);
  });

  it('partitions cache when declaredForms are present without altering sessions with none', async () => {
    let calls = 0;
    const streamerFor = (): LlmStreamer => async function* () {
      calls += 1;
      yield { kind: 'done', full: '今天用FlowMic录音', usage: { tokens_in: 8, tokens_out: 5 } };
    };
    // Session with declaredForms gets cached under its declared-forms partition.
    const a = await polishFinalText('今天用飞麦录音', CFG, {
      streamerFor,
      protectedTerms: ['FlowMic'],
      scenarioBlock: 'Preferred: FlowMic',
      declaredForms: [{ term: 'FlowMic', aliases: ['飞麦'], heardAs: [] }],
    });
    expect(a.applied).toBe(true);
    // Session without declaredForms must miss A's entry and call the LLM cleanly.
    const b = await polishFinalText('今天用飞麦录音', CFG, {
      streamerFor,
      protectedTerms: ['FlowMic'],
      scenarioBlock: 'Preferred: FlowMic',
    });
    expect(calls).toBe(2);
    expect(b.skipReason).toBe('guard_reject');
    // Positive control: a second session with NO declaredForms (even empty []) hits B's key? B wasn't cached because guard rejected.
    // Repeat with an accepted response for C1 (undefined) and C2 (empty []): same key, single LLM call.
    let okCalls = 0;
    const okStreamer = (): LlmStreamer => async function* () {
      okCalls += 1;
      yield { kind: 'done', full: '你好世界。', usage: { tokens_in: 6, tokens_out: 3 } };
    };
    const c1 = await polishFinalText('你好世界', CFG, { streamerFor: okStreamer });
    const c2 = await polishFinalText('你好世界', CFG, { streamerFor: okStreamer, declaredForms: [] });
    expect(c1.applied).toBe(true);
    expect(c2.timing?.cacheHit).toBe(true);
    expect(okCalls).toBe(1);
  });

  it('caps promptDigests map size so distinct scenario prompts do not leak memory', async () => {
    const streamerFor = (): LlmStreamer => async function* () {
      yield { kind: 'done', full: 'Hello.', usage: { tokens_in: 5, tokens_out: 2 } };
    };
    for (let i = 0; i < 260; i++) {
      await polishFinalText('Hello', CFG, { streamerFor, scenarioBlock: `term-${i}` });
    }
    expect(__promptDigestCountForTest()).toBeLessThanOrEqual(200);
  });

  it('declaredFormsTag ignores malformed declaredForms entries (null entry, null aliases, null heardAs) without throwing', async () => {
    let calls = 0;
    const streamerFor = (): LlmStreamer => async function* () {
      calls += 1;
      yield { kind: 'done', full: 'Hello world.', usage: { tokens_in: 5, tokens_out: 3 } };
    };
    const res = await polishFinalText('Hello world', CFG, {
      streamerFor,
      declaredForms: [
        null as never,
        { term: 'Bar', aliases: null as never, heardAs: null as never },
        { term: 'Baz', aliases: [null as never, 'qux'], heardAs: undefined as never },
      ],
    });
    expect(res.applied).toBe(true);
    expect(res.text).toBe('Hello world.');
    expect(res.reason).toBeUndefined();
    const cached = await polishFinalText('Hello world', CFG, {
      streamerFor,
      declaredForms: [{ term: 'Baz', aliases: ['qux'], heardAs: [] }],
    });
    expect(cached.timing?.cacheHit).toBe(true);
    expect(calls).toBe(1);
  });
});
