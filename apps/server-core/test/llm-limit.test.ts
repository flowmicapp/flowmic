// The limit of a model call ends the call, whatever the connection does (NR-467).
// docs/rebuild/06-STT-ENGINE-LAYER.md §5, LONG-WAIT, one.
//
// The stand-in for `fetch` here takes the abort signal and ignores it, which is what
// Node 22.11.0 was measured doing to answers that were already arriving. The second
// half uses a real HTTP server, to see that connections are given up and kept.

import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig, LlmProtocol } from '@flowmic/protocol';
import { deriveKey } from '../src/auth/crypto';
import { createComposeFactory, streamerFor, type LlmEvent } from '../src/compose';
import { headWithinLimit, withinLimit } from '../src/compose/llm/limit';
import { createDbConnection } from '../src/db/connection';
import { log } from '../src/log';
import { polishFinalText } from '../src/stt/stt-polish';
import { refineFinalText } from '../src/stt/stt-refine-llm';

const PROTOCOLS = ['openai-compatible', 'anthropic'] as const;
const LIMIT = 60;
/** Far more than the limit, far less than a hang. */
const ENDS = 5_000;
vi.setConfig({ testTimeout: 20_000 });

const cfg = (protocol: LlmProtocol = 'openai-compatible', endpoint = 'http://127.0.0.1:9/v1'): LlmConfig =>
  ({ protocol, endpoint, model: 'm', api_key: 'EMPTY' });
const words = (protocol: LlmProtocol, text: string): string => `data: ${JSON.stringify(protocol === 'anthropic'
  ? { type: 'content_block_delta', delta: { type: 'text_delta', text } }
  : { choices: [{ delta: { content: text } }] })}\n\n`;

/** A signal that counts who is still listening. */
function counted(): { ctrl: AbortController; listening: () => number } {
  const ctrl = new AbortController();
  const on = new Set<unknown>();
  const { addEventListener: add, removeEventListener: remove } = ctrl.signal;
  ctrl.signal.addEventListener = function (this: AbortSignal, ...a: Parameters<typeof add>) { on.add(a[1]); return add.apply(this, a); } as typeof add;
  ctrl.signal.removeEventListener = function (this: AbortSignal, ...a: Parameters<typeof remove>) { on.delete(a[1]); return remove.apply(this, a); } as typeof remove;
  return { ctrl, listening: () => on.size };
}

let given: number; // answers whose body was given up
let loose: unknown[];
const onLoose = (e: unknown): void => { loose.push(e); };
beforeEach(() => {
  given = 0; loose = [];
  process.on('unhandledRejection', onLoose);
  vi.spyOn(log, 'warn').mockImplementation(() => {});
});
afterEach(() => { process.off('unhandledRejection', onLoose); vi.restoreAllMocks(); });

const stalls = (first: string): Response => new Response(new ReadableStream<Uint8Array>({
  start(c) { if (first !== '') c.enqueue(new TextEncoder().encode(first)); },
  cancel() { given += 1; },
}), { status: 200 });
const deaf = (r: () => Promise<Response>): typeof globalThis.fetch => (() => r()) as typeof globalThis.fetch;

async function run(protocol: LlmProtocol, fetch: typeof globalThis.fetch, signal: AbortSignal): Promise<LlmEvent[]> {
  const events: LlmEvent[] = [];
  for await (const e of streamerFor(protocol)({ cfg: cfg(protocol), system: 's', user: 'u', signal, fetch })) events.push(e);
  return events;
}
const ends = <T>(p: Promise<T>): Promise<T | 'never ended'> => Promise.race([p, new Promise<'never ended'>((r) => { setTimeout(() => r('never ended'), ENDS).unref(); })]);

describe.each(PROTOCOLS)('%s, on a connection that ignores the abort', (protocol) => {
  it('ends at the limit in the middle of the answer, and gives the answer up', async () => {
    const { ctrl, listening } = counted();
    setTimeout(() => ctrl.abort(), LIMIT);
    const events = await ends(run(protocol, deaf(() => Promise.resolve(stalls(words(protocol, 'half of')))), ctrl.signal));
    expect(events).toMatchObject([{ kind: 'delta', text: 'half of' }, { kind: 'error', code: 'LLM_TIMEOUT' }]);
    expect([given, listening(), loose]).toEqual([1, 0, []]);
  });
  it('ends at the limit while the head is awaited, and closes a head that comes later', async () => {
    const { ctrl, listening } = counted();
    let arrive = (_: Response): void => {};
    setTimeout(() => ctrl.abort(), LIMIT);
    const events = await ends(run(protocol, deaf(() => new Promise((r) => { arrive = r; })), ctrl.signal));
    expect(events).toMatchObject([{ kind: 'error', code: 'LLM_TIMEOUT' }]);
    arrive(stalls(''));
    await new Promise((r) => { setTimeout(r, 20); });
    expect([given, listening(), loose]).toEqual([1, 0, []]);
  });
  it('a head that fails after the limit is nobody\'s unhandled rejection', async () => {
    const ctrl = new AbortController();
    let fail = (_: Error): void => {};
    setTimeout(() => ctrl.abort(), LIMIT);
    await ends(run(protocol, deaf(() => new Promise((_, r) => { fail = r; })), ctrl.signal));
    fail(new Error('late'));
    await new Promise((r) => { setTimeout(r, 20); });
    expect(loose).toEqual([]);
  });
  it('an answer that ended in the ordinary way is left alone: its connection serves the next call', async () => {
    const end = protocol === 'anthropic' ? 'data: {"type":"message_stop"}\n\n' : 'data: [DONE]\n\n';
    const events = await run(protocol, deaf(() => Promise.resolve(stalls(words(protocol, 'ok') + end))), new AbortController().signal);
    expect(events.at(-1)).toMatchObject({ kind: 'done', full: 'ok' });
    expect(given).toBe(0);
  });
  it('100 calls on one signal that outlives them leave no listener on it', async () => {
    const { ctrl, listening } = counted();
    const whole = protocol === 'anthropic' ? `${words(protocol, 'ok')}data: {"type":"message_stop"}\n\n` : `${words(protocol, 'ok')}data: [DONE]\n\n`;
    for (let i = 0; i < 100; i += 1) {
      const events = await run(protocol, deaf(() => Promise.resolve(new Response(whole))), ctrl.signal);
      expect(events.at(-1)).toMatchObject({ kind: 'done', full: 'ok' });
    }
    expect([listening(), loose]).toEqual([0, []]);
  });
});

describe('what the person gets stays what it was', () => {
  const fetch = deaf(() => Promise.resolve(stalls(words('openai-compatible', '我们三点'))));
  it('polish: the words as spoken, with the usual mark', async () => {
    const r = await ends(polishFinalText('我们三点开会，请准时。', cfg(), { fetch, budgetMs: LIMIT }));
    expect(r).toMatchObject({ text: '我们三点开会，请准时。', applied: false, skipReason: 'timeout' });
  });
  it('the second pass: nothing to put in its place', async () => {
    expect(await ends(refineFinalText('我们三点开会，请准时。', cfg(), { fetch, budgetMs: LIMIT }))).toMatchObject({ text: null });
  });
  it.each([['translate', 'en-US'], ['organize', undefined]] as const)('%s: the usual error, and never the original words', async (task, target) => {
    const db = createDbConnection({ dbPath: ':memory:', encryptionKey: deriveKey('limit-test-secret-key') });
    db.users.insert({ id: 'u1', display_name: 'U', plan: 'free' });
    db.settings.write('u1', 'llm.config', { protocol: 'openai-compatible', endpoint: 'http://lan/v1', api_key: 'EMPTY', model: 'm' });
    const factory = createComposeFactory({ settings: db.settings, usage: { recordLlmUsage: () => {} }, fetch, budgetMs: LIMIT });
    const run = factory({ userId: 'u1', task, sourceText: '我们三点开会，请准时。', sourceLang: 'zh', ...(target ? { targetLang: target } : {}) });
    let got = '';
    const all = (async (): Promise<string> => {
      for await (const d of run.run({ task, source_text: '我们三点开会，请准时。', source_lang: 'zh', ...(target ? { target_lang: target } : {}) } as Parameters<typeof run.run>[0])) got += d;
      return 'finished';
    })().catch((e: unknown) => (e as { code?: string }).code);
    expect(await ends(all)).toBe('LLM_TIMEOUT');
    expect(got).not.toContain('请准时');
  });
});

describe('withinLimit', () => {
  it('passes the value and the error on, and does not start at all after the limit', async () => {
    const { ctrl, listening } = counted();
    expect(await withinLimit(Promise.resolve(7), ctrl.signal)).toBe(7);
    await expect(withinLimit(Promise.reject(new Error('own')), ctrl.signal)).rejects.toThrow('own');
    expect(listening()).toBe(0);
    ctrl.abort();
    await expect(withinLimit(new Promise(() => {}), ctrl.signal)).rejects.toThrow();
    expect(listening()).toBe(0);
    expect(await withinLimit(Promise.resolve(8), undefined)).toBe(8);
  });
  it('an answer in time is not closed', async () => {
    await headWithinLimit(Promise.resolve(stalls('')), new AbortController().signal);
    expect(given).toBe(0);
  });
});

describe('real connections', () => {
  let server: Server; let base: string; let answer: (res: ServerResponse) => void; let opened: number; let used: Set<Socket>;
  beforeEach(async () => {
    opened = 0; used = new Set();
    server = createServer((req, res) => { used.add(req.socket); req.resume(); req.on('end', () => answer(res)); res.on('error', () => {}); });
    server.on('connection', () => { opened += 1; });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterEach(async () => { server.closeAllConnections(); await new Promise((r) => { server.close(r); }); });
  const call = async (signal: AbortSignal): Promise<LlmEvent> => {
    let last: LlmEvent | undefined;
    for await (const e of streamerFor('openai-compatible')({ cfg: cfg('openai-compatible', base), system: 's', user: 'u', signal })) last = e;
    return last!;
  };
  it('60 answers cut off at the limit: none of the 60 connections is left open', async () => {
    answer = (res) => { res.write(words('openai-compatible', 'half')); };
    const out = await Promise.all(Array.from({ length: 60 }, () => call(AbortSignal.timeout(1_500))));
    expect(out.filter((e) => e.kind === 'error' && e.code === 'LLM_TIMEOUT')).toHaveLength(60);
    await vi.waitFor(() => expect([used.size, [...used].filter((s) => !s.destroyed).length]).toEqual([60, 0]), { timeout: 5_000 });
    expect(loose).toEqual([]);
  });
  it('answers that ended in the ordinary way leave their connection to the next call', async () => {
    answer = (res) => { res.end(`${words('openai-compatible', 'ok')}data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`); };
    for (let i = 0; i < 10; i += 1) expect(await call(new AbortController().signal)).toMatchObject({ kind: 'done' });
    expect(opened).toBeLessThan(4); // Node keeps two: we stop reading at [DONE], a moment before the answer's own end
  });
});
