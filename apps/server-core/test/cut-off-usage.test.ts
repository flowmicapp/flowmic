// A model call that is cut off before the provider reports what it used is estimated, so
// that it counts towards the two token ceilings (owner 2026-12-28).
// docs/rebuild/22-METERING-AND-BILLING-BASELINE.md §4.6.
//
// The model is a real HTTP server on this machine: whether a request had reached it is
// something only a real connection can show.

import { createServer, type Server, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationOf, type LlmConfig, type LlmProtocol } from '@flowmic/protocol';
import { streamerFor, type LlmEvent } from '../src/compose';
import { cancelledQuestionUsage, cutOffUsage, estimateTokens, NotNeededError } from '../src/compose/llm/cut-off-usage';
import { inferDescriptor } from '../src/compose/scenario-infer-call';
import { log } from '../src/log';
import { markUserSupplied } from '../src/net/endpoint-dial';
import { polishFinalText } from '../src/stt/stt-polish';
import { polishTaskPromptFor } from '../src/stt/stt-polish-prompt-variants';
import { refineFinalText } from '../src/stt/stt-refine-llm';

const SYSTEM = 'You translate what was said. '.repeat(20);
const SAID = '我们下周二下午三点开会，请大家提前十分钟到。';
const SENT = estimateTokens(SYSTEM) + estimateTokens(SAID);

vi.setConfig({ testTimeout: 20_000 });

let server: Server;
let base: string;
let answer: (res: ServerResponse) => void;
let requests: number;
beforeEach(async () => {
  requests = 0;
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { requests += 1; answer(res); });
    res.on('error', () => {});
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  vi.spyOn(log, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((r) => { server.close(r); });
});

const cfg = (protocol: LlmProtocol = 'openai-compatible', endpoint = base): LlmConfig =>
  ({ protocol, endpoint, model: 'm', api_key: 'EMPTY' });
const frame = (o: unknown): string => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`;
const words = (protocol: LlmProtocol, text: string): string => frame(protocol === 'anthropic'
  ? { type: 'content_block_delta', delta: { type: 'text_delta', text } }
  : { choices: [{ delta: { content: text } }] });
const FIGURES = frame({ choices: [], usage: { prompt_tokens: 7_000, completion_tokens: 900 } });

/** Our time limit, reached when the test says so: at a moment on the connection and not after so
 *  many milliseconds, which a busy machine can spend before the request is even sent. */
let limit: AbortController;
/** Everything one call says. */
async function call(c: LlmConfig, reachLimitAt?: 'the first words'): Promise<LlmEvent[]> {
  limit = new AbortController();
  const events: LlmEvent[] = [];
  for await (const e of streamerFor(c.protocol)({ cfg: c, system: SYSTEM, user: SAID, signal: limit.signal })) {
    events.push(e);
    if (reachLimitAt !== undefined && e.kind === 'delta') limit.abort();
  }
  return events;
}
const usageOf = (events: LlmEvent[]): unknown => {
  const last = events.at(-1)!;
  expect(events.filter((e) => e.kind !== 'delta')).toEqual([last]);
  expect(last.kind).toBe('error');
  return last.kind === 'error' ? last.usage : undefined;
};
const estimates = (): unknown[] => vi.mocked(log.warn).mock.calls.filter(([m]) => m.startsWith('llm usage ESTIMATED')).map(([, f]) => f);

describe.each(['openai-compatible', 'anthropic'] as const)('%s: a call that is cut off without figures', (protocol) => {
  it('our time limit, while the provider had not answered yet: what was sent', async () => {
    answer = () => { limit.abort(); };
    expect(usageOf(await call(cfg(protocol)))).toEqual({ tokens_in: SENT, tokens_out: 0 });
    expect(requests).toBe(1);
  });
  it('our time limit, in the middle of the answer: and what had arrived', async () => {
    answer = (res) => { res.write(words(protocol, 'We will meet next Tuesday at three')); };
    expect(usageOf(await call(cfg(protocol), 'the first words'))).toEqual({ tokens_in: SENT, tokens_out: 6 });
  });
  it('the connection breaks in the middle of the answer', async () => {
    answer = (res) => { res.write(words(protocol, 'We will meet next Tuesday at three'), () => { setTimeout(() => res.destroy(), 200); }); };
    expect(usageOf(await call(cfg(protocol)))).toEqual({ tokens_in: SENT, tokens_out: 6 });
  });
  it('the connection breaks before the answer', async () => {
    answer = (res) => { res.destroy(); };
    expect(usageOf(await call(cfg(protocol)))).toEqual({ tokens_in: SENT, tokens_out: 0 });
  });
  it('the answer stops without having ended', async () => {
    answer = (res) => { res.end(words(protocol, 'We will meet next Tuesday at three')); };
    expect(usageOf(await call(cfg(protocol)))).toEqual({ tokens_in: SENT, tokens_out: 6 });
    expect(estimates()).toEqual([{ tokens_in: SENT, tokens_out: 6 }]); // counts, and no word of the text
  });

  it('nothing for a request that never reached the provider', async () => {
    const closed = await new Promise<number>((r) => {
      const s = createTcpServer().listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); });
    });
    expect(usageOf(await call(cfg(protocol, `http://127.0.0.1:${closed}/v1`)))).toBeUndefined();
    // The time limit while still connecting: it accepts, and never answers the TLS greeting.
    const open: Socket[] = [];
    const mute = createTcpServer((s) => { open.push(s); s.on('error', () => {}); limit.abort(); });
    await new Promise<void>((r) => { mute.listen(0, '127.0.0.1', r); });
    expect(usageOf(await call(cfg(protocol, `https://127.0.0.1:${(mute.address() as AddressInfo).port}/v1`)))).toBeUndefined();
    expect(open).toHaveLength(1);
    open.forEach((s) => s.destroy()); mute.close();
    expect(estimates()).toEqual([]);
  });
  it('nothing when the provider refuses, and nothing with the user\'s own key', async () => {
    answer = (res) => { res.writeHead(500).end(); };
    expect(usageOf(await call(cfg(protocol)))).toBeUndefined();
    answer = (res) => { res.end(words(protocol, 'We will meet')); };
    expect(usageOf(await call(markUserSupplied(cfg(protocol))))).toBeUndefined();
    answer = () => { limit.abort(); };
    expect(usageOf(await call(markUserSupplied(cfg(protocol))))).toBeUndefined();
    expect(requests).toBe(3);
    expect(estimates()).toEqual([]);
  });
});

describe('figures the provider did give', () => {
  it('are used as they are, even when the call is cut off after them', async () => {
    answer = (res) => { res.end(words('openai-compatible', 'We will meet') + FIGURES); };
    expect(usageOf(await call(cfg()))).toEqual({ tokens_in: 7_000, tokens_out: 900 });
    expect(estimates()).toEqual([]);
  });
  it('and arrive after the estimate: they are not added', async () => {
    let sendLate = (): void => {};
    answer = (res) => {
      res.write(words('openai-compatible', 'We will meet next Tuesday at three'));
      sendLate = () => { res.write(FIGURES + frame('[DONE]')); };
    };
    const events = await call(cfg(), 'the first words');
    sendLate(); await new Promise((r) => { setTimeout(r, 100); });
    expect(usageOf(events)).toEqual({ tokens_in: SENT, tokens_out: 6 });
    expect(estimates()).toHaveLength(1);
  });
  it('anthropic reports what was sent first: only what was written is estimated, and never below its first count', async () => {
    const start = frame({ type: 'message_start', message: { usage: { input_tokens: 321, output_tokens: 2 } } });
    answer = (res) => { res.end(start + words('anthropic', 'We will meet next Tuesday at three')); };
    expect(usageOf(await call(cfg('anthropic')))).toEqual({ tokens_in: 321, tokens_out: 6 });
    answer = (res) => { res.end(start + words('anthropic', 'We')); };
    expect(usageOf(await call(cfg('anthropic')))).toEqual({ tokens_in: 321, tokens_out: 2 });
  });
});

describe('each call is counted, and counted once', () => {
  const HEARD = 'We meet in Berlin on Tuesday at three in the afternoon, please be there early.';
  const ok = (text: string): string => words('openai-compatible', text) + frame({ choices: [{ finish_reason: 'stop' }] }) + FIGURES + frame('[DONE]');

  it('polish: the first answer is refused by our check, and the second attempt breaks off', async () => {
    answer = (res) => {
      if (requests === 1) res.end(ok('We meet 57 times in Paris.'));
      else res.end(words('openai-compatible', 'We meet in Berlin on Tuesday'));
    };
    const r = await polishFinalText(HEARD, cfg(), { strength: 'smooth', budgetMs: 20_000 });
    expect([requests, r.text]).toEqual([2, HEARD]);
    const [second] = estimates() as Array<{ tokens_in: number; tokens_out: number }>;
    expect(estimates()).toHaveLength(1);
    expect(second!.tokens_in).toBeGreaterThan(estimateTokens(HEARD));
    expect(r.usage).toEqual({ tokensIn: 7_000 + second!.tokens_in, tokensOut: 900 + 5 });
  });
  it('the second pass', async () => {
    answer = (res) => { res.write(words('openai-compatible', 'We meet in Berlin on Tuesday')); };
    const r = await refineFinalText(HEARD, cfg(), { budgetMs: 2_000 });
    const [only] = estimates() as Array<{ tokens_in: number; tokens_out: number }>;
    expect(estimates()).toHaveLength(1);
    expect(r).toMatchObject({ text: null, usage: { tokensIn: only!.tokens_in, tokensOut: 5 } });
  });
  it('the guess about the program', async () => {
    answer = () => {};
    const r = await inferDescriptor({ processName: 'code' }, {
      cfg: cfg(), streamer: streamerFor('openai-compatible'), timeoutMs: 2_000,
      consent: { granted: true, grantedFor: destinationOf(cfg()) },
    });
    expect(r).toMatchObject({ kind: 'error', usage: { tokensOut: 0 } });
    expect((r as { usage: { tokensIn: number } }).usage.tokensIn).toBeGreaterThan(50);
  });
});

describe('the rule', () => {
  // Sentences of scripts/eval/speech-quality, and the figures deepseek-v4-flash reported for them.
  const RECORDED: Array<[string, number]> = [
    ["I don't think it's ready, and we can't ship it until it is.", 18],
    ["They are saying we'll need another week, but I'd rather not wait.", 16],
    ["It's fine. You've done this before and it won't break.", 15],
    ['其实我觉得这个方案整体上还是可以的，但是有一些细节我们还需要再讨论一下。比如说时间安排，还有人员分配，这些都要再看一看。然后下周一之前给我一个反馈就行。', 40],
    ['这个 PR 我已经 review 过了，你 merge 一下就行。', 14],
    ['明天的 meeting 改到下午 2 点半，记得带上 slides。', 15],
    ['前端用 Next.js 加 Tailwind，后端用 Supabase。', 14],
    ['Wir treffen uns um 3, nein, um 4 Uhr im Büro.', 19],
    ['Nos vemos a las 3, ¿no? Mejor a las 5.', 18],
    ['Euh, je pense que, euh, on devrait reporter la démo à la semaine prochaine.', 23],
    ['Отправь файл Павлу, нет, то есть Петру, до обеда.', 20],
    ['その長い顎には70本以上の鋭い歯が並び、口蓋には別の歯列があり、つまりここを通ったら逃げ道はないということになります。', 39],
    ['자료는 김 대리님께, 아니, 이 대리님께 보내 주세요.', 21],
  ];
  it.each(RECORDED)('%s: no more than was reported, and not nothing', (text, reported) => {
    expect(estimateTokens(text)).toBeLessThanOrEqual(reported);
    expect(estimateTokens(text)).toBeGreaterThan(reported * 0.35);
  });
  it('nothing for nothing', () => {
    expect(cutOffUsage({ system: '', user: '' }, '')).toEqual({ tokens_in: 0, tokens_out: 0 });
  });
});

describe('a question we took back because the other one of the pair was used (LONG-WAIT)', () => {
  it('counts as much as the one that was used', () => {
    expect(cancelledQuestionUsage({ system: SYSTEM, user: SAID }, 'We', { tokens_in: 600, tokens_out: 20 })).toEqual({ tokens_in: 600, tokens_out: 20 });
  });
  it('the strict instruction is the shorter one in every form, so that is never less than was sent', () => {
    for (const model of [null, 'gemini-3-flash-lite']) for (const lines of [false, true]) for (const card of ['', 'They are a nurse. Terms: FlowMic.']) {
      expect(polishTaskPromptFor(model, 'strict', card, lines).length).toBeLessThan(polishTaskPromptFor(model, 'smooth', card, lines).length);
    }
  });
  it('Chinese: one token a character, more than any provider was seen to report', () => {
    expect(cancelledQuestionUsage({ system: '', user: '我们三点开会 ok' }, '', undefined)).toEqual({ tokens_in: 6 + 2, tokens_out: 0 });
    expect(cancelledQuestionUsage({ system: '', user: '我们' }, '我们三点', { tokens_in: 9, tokens_out: 1 })).toEqual({ tokens_in: 9, tokens_out: 2 });
  });
  it('is no fault, so the log has no warning about it', async () => {
    answer = () => { limit.abort(new NotNeededError()); };
    expect(usageOf(await call(cfg()))).toEqual({ tokens_in: SENT, tokens_out: 0 });
    expect(estimates()).toEqual([]);
  });
});
