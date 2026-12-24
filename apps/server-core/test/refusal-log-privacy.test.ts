// A refused result is still the person's text. When a translate / organize /
// request / polish / refine answer is refused, the log may say WHICH rule fired
// and how long things were, never a piece of what was said or generated
// (docs/legal/privacy-policy.md: "we retain neither the input nor the output").
//
// WHY A SECOND FILE beside nr118-telemetry-privacy.test.ts: that one replaces
// `log.*` and checks the fields of the known telemetry lines. This one replaces
// nothing of ours: it reads the BYTES that leave the process (the log file and
// stderr / stdout, which `console.*` uses too), so a line nobody thought of
// counts as well.
//
// The wire is the other half: the person's own app still receives exactly the
// sentence it always received (`compose:error.message` = `<rule>: <detail>`).
//
// REVERSE CONTROL (`npx vitest run test/refusal-log-privacy.test.ts`): log
// `verdict.detail` again in compose/orchestrator.ts, or the raw reasons in
// engine/stt-session-speculation.ts, or `err.message` in stt/stt-refine-llm.ts;
// return the message itself from `engineMessageForLog` (NR-369); put `err.message`
// or `err.stack` back into error-handling.ts (NR-370).

import { EventEmitter } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sink = await vi.hoisted(async () => {
  // The system's own directory: a Windows machine has no /tmp, the logger then
  // gives up on its file, and every check below would read stderr only.
  const { tmpdir } = await import('node:os');
  const path = `${tmpdir()}/flowmic-refusal-log-${process.pid}-${Date.now()}.log`;
  process.env.FLOWMIC_LOG_PATH = path; // read once by src/log.ts, at import
  return { path };
});

import type { Socket } from 'socket.io';
import type { LlmConfig, SttEngineId } from '@flowmic/protocol';
import { createComposeRun } from '../src/compose/orchestrator';
import { log } from '../src/log';
import { WireOnlyText } from '../src/obs/no-text';
import type { LlmEvent } from '../src/compose/llm';
import { registerComposeHandlers } from '../src/socket/handlers/compose.handler';
import { SttSessionBridge } from '../src/engine/stt-session';
import { makeSttEmitter } from '../src/engine/stt-factory';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { withUserEndpointDial } from '../src/stt/engine-factory';
import type { EngineFactory } from '../src/stt/engine-router';
import type { AudioSession } from '../src/stt/audio/session';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { refineFinalText } from '../src/stt/stt-refine-llm';
import type { PolishDeps } from '../src/stt/stt-polish';
import { installProcessGuards, wrapSocketHandlers } from '../src/error-handling';

const WORD = 'Zorblattquux';
const STEM = 'zorblatt'; // V8 quotes only the first ten characters of a bad JSON text
const NUMBER = '90817264';
const cfg: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'test-model' };

let std = '';
beforeEach(() => {
  std = '';
  for (const s of [process.stderr, process.stdout]) {
    vi.spyOn(s, 'write').mockImplementation((chunk: unknown) => { std += String(chunk); return true; });
  }
  // vitest wraps `console`; send it where the product's console would go.
  for (const k of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { std += `${a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')}\n`; });
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { rmSync(sink.path, { force: true }); });

/** Everything written since the last call, from every sink. */
let fileRead = 0;
async function written(): Promise<string> {
  await new Promise((r) => setTimeout(r, 5)); // the guard's own line is written on a later turn
  let file = '';
  try { file = readFileSync(sink.path, 'utf8'); } catch { /* nothing yet */ }
  const fresh = file.slice(fileRead); fileRead = file.length;
  const all = `${fresh}\n${std}`; std = '';
  return all;
}
const clean = (text: string): void => {
  const hits = text.split('\n').filter((l) => l.toLowerCase().includes(STEM) || l.includes(NUMBER));
  expect(hits).toEqual([]);
};

const answer = (full: string) => () => async function* (): AsyncGenerator<LlmEvent> {
  yield { kind: 'done', full, usage: { tokens_in: 9, tokens_out: 9 } } as LlmEvent;
};

interface Turn { errors: { code: string; message: string }[]; done: unknown[]; acks: unknown[]; usage: unknown[] }
async function compose(payload: Record<string, unknown>, full: string): Promise<Turn> {
  const out: Turn = { errors: [], done: [], acks: [], usage: [] };
  const handlers = new Map<string, (p: unknown, a: unknown) => unknown>();
  const socket = {
    data: { auth: { userId: 'u' } }, on: (e: string, fn: (p: unknown, a: unknown) => unknown) => handlers.set(e, fn),
    emit: (e: string, p: { code: string; message: string }) => { if (e === 'compose:error') out.errors.push(p); if (e === 'compose:done') out.done.push(p); return true; },
  } as unknown as Socket;
  registerComposeHandlers(socket, {
    io: {} as never, guard: { ensureQuota: () => {} } as never,
    usageTracker: { recordLlmUsage: (...a: unknown[]) => { out.usage.push(a); } } as never, store: {} as never,
    composeFactory: () => createComposeRun(cfg, 'sys', false, { streamerFor: answer(full) as never, ...(payload.request !== undefined ? { request: payload.request as string } : {}) }),
  });
  await handlers.get('compose:start')!(payload, (a: unknown) => out.acks.push(a));
  return out;
}

describe('the capture sees what the product writes', () => {
  it('control: a marker given to the real logger and to console is found in the file and on stderr', async () => {
    log.warn('probe', { word: WORD });
    console.error(`probe ${NUMBER}`);
    expect(std, 'stderr').toContain(WORD);
    expect(readFileSync(sink.path, 'utf8'), 'the log file').toContain(WORD);
    const text = await written();
    expect(text.split(WORD).length - 1).toBe(2); // the file and stderr
    expect(text).toContain(NUMBER);
  });
});

describe('the sealed explanation', () => {
  it('has one way out: every way a logger could print it gives a fixed word', () => {
    const d = new WireOnlyText('invented: zorblatt');
    const printed = [`${d}`, String(d), JSON.stringify({ d }), inspect({ d }, { showHidden: true, depth: 9 })].join('\n');
    expect(printed).not.toContain('zorblatt');
    expect(d.forWire()).toBe('invented: zorblatt');
  });
});

describe('a refused compose result: the rule in the log, the words only on the wire', () => {
  const LONG_DE = `Die ${WORD} Abteilung hat gestern beschlossen dass wir die Rechnung nicht bezahlen`;
  it.each([
    ['translate', 'target_script_absent', { task: 'translate', source_text: `Please tell ${WORD} we are late today`, source_lang: 'en', target_lang: 'zh-CN' }, `Please tell ${WORD} we are running late today`, false],
    ['translate', 'assistant_frame', { task: 'translate', source_text: `请告诉 ${WORD} 我们今天迟到了`, source_lang: 'zh-CN', target_lang: 'en' }, `Sure, here is the translation: Please tell ${WORD} we are late.`, false],
    ['organize', 'invented_numerals', { task: 'organize', source_text: `we owe ${WORD} some money`, source_lang: 'en' }, `We owe ${WORD} ${NUMBER} euros.`, true],
    ['organize', 'invented_latin_tokens', { task: 'organize', source_text: '嗯我们那个下周要把发票发给客户', source_lang: 'zh-CN' }, `我们下周要把发票发给${WORD}。`, true],
    ['organize', 'cjk_latin_glued', { task: 'organize', source_text: `请 用 ${WORD} 通知 大家 开会`, source_lang: 'zh-CN' }, `请用${WORD}通知大家开会。`, true],
    ['request', 'invented_numerals', { task: 'organize', request: 'make it formal', source_text: `we owe ${WORD} some money`, source_lang: 'en' }, `We owe ${WORD} the sum of ${NUMBER} euros.`, true],
    ['request', 'invented_links', { task: 'organize', request: 'make it formal', source_text: 'please look at the page and tell me', source_lang: 'en' }, `Please look at https://${WORD}.example/page and tell me.`, true],
    ['request', 'invented_names', { task: 'organize', request: 'make it formal', source_text: 'please send the invoice to the client today', source_lang: 'en' }, `Please send the invoice to ${WORD} today.`, true],
    ['request', 'language_changed', { task: 'organize', request: 'make it formal', source_text: `the ${WORD} department decided yesterday that we do not pay the invoice`, source_lang: 'en' }, `${LONG_DE}.`, true],
  ] as const)('%s / %s', async (_kind, rule, payload, full, wordsOnWire) => {
    const turn = await compose(payload, full);
    expect(turn.done).toEqual([]);
    expect(turn.errors.map((e) => [e.code, e.message.split(':')[0]])).toEqual([['COMPOSE_OUTPUT_REJECTED', rule]]);
    // What the app receives has not moved: these rules still name the piece they refused.
    if (wordsOnWire) expect(turn.errors[0]!.message.toLowerCase()).toMatch(new RegExp(`${WORD.toLowerCase()}|${NUMBER}`));
    expect(turn.acks).toEqual([{ error: 'COMPOSE_OUTPUT_REJECTED', message: rule }]);
    const text = await written();
    expect(text).toContain('compose output rejected');
    expect(text).toContain(rule);
    clean(text);
    clean(JSON.stringify(turn.usage));
  });
});

class FakeEngine extends EventEmitter implements SttEngine {
  private _state: EngineState = 'closed';
  finalOnFlush = '';
  readonly id: SttEngineId = 'custom-openai-compatible';
  get state(): EngineState { return this._state; }
  async open(): Promise<void> { this._state = 'open'; }
  push(): void { /* audio is not the subject */ }
  async flush(): Promise<void> { this.emit('final', { kind: 'final', text: this.finalOnFlush, confidence: 1, language: 'en', duration_ms: 1000 }); }
  async close(): Promise<void> { this._state = 'closed'; }
}
const PCM = ((): string => {
  const b = Buffer.alloc(9600);
  for (let i = 0; i < 4800; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 6)), i * 2);
  return b.toString('base64');
})();

async function press(said: string, deps: PolishDeps, speculative = false, committed?: string): Promise<Record<string, unknown>[]> {
  const eng = new FakeEngine(); eng.finalOnFlush = said;
  const finals: Record<string, unknown>[] = [];
  let orch: SttEngineOrchestrator | null = null;
  const bridge = new SttSessionBridge({
    build: (session: AudioSession) => { orch = new SttEngineOrchestrator(session, () => eng, { engineFlushTimeoutMs: 200 }); return { orchestrator: orch, isByok: false, gated: false }; },
    emitter: { emit: (e: string, p: unknown) => { if (e === 'stt:final') finals.push(p as Record<string, unknown>); } },
    userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => undefined,
    polish: { llm: { cfg, source: 'user' as const }, deps }, levelIntervalMs: 0,
    ...(speculative ? { polishSpeculative: true } : {}),
  });
  await new Promise((r) => setTimeout(r, 5));
  bridge.pushChunk(0, PCM, 0);
  if (committed !== undefined) {
    orch!.emit('interim', { text: said, confidence: 1, language: 'en', segment_idx: 0, stable_text: committed });
    await new Promise((r) => setTimeout(r, 30));
  }
  await bridge.finish();
  bridge.dispose();
  return finals;
}

describe('a refused or failed correction', () => {
  it('polish: a dropped dictionary term, a changed number, an answer that is something else', async () => {
    const said = `please send ${WORD} the invoice for ${NUMBER} today`;
    for (const full of ['Please send the invoice for 90817264 today.', `Please send ${WORD} the invoice for 5 today.`, `${WORD} is a fine name for a cat, tell me more about it and about everything else.`]) {
      const finals = await press(said, { protectedTerms: [WORD], streamerFor: answer(full) as never });
      expect(finals.map((f) => [f.polish, f.polish_reason, f.text])).toEqual([['skipped', 'guard_reject', said]]);
      const text = await written();
      expect(text).toContain('stt.polish.guard');
      clean(text);
    }
  });

  it('polish while speaking: the assembly line names families, not the raw reasons', async () => {
    const first = 'so the first thing we need to do is look at the numbers for the third quarter.';
    const said = `${first} and after that we send it to ${WORD}`;
    const finals = await press(said, {
      protectedTerms: [WORD],
      streamerFor: (() => async function* (o: { user: string }) {
        yield { kind: 'done', full: o.user.includes(WORD) ? 'And after that we send it.' : first, usage: { tokens_in: 9, tokens_out: 9 } };
      }) as never,
    }, true, `${first} and`);
    expect(finals.map((f) => [f.polish, f.text])).toEqual([['skipped', said]]);
    const text = await written();
    expect(text).toContain('a span failed'); // the line this case is about was written
    clean(text);
  });

  it('second pass: refused, and an exception whose own message quotes the text', async () => {
    const said = `please send ${WORD} the invoice for ${NUMBER} today and tell me when it is done`;
    const refused = await refineFinalText(said, cfg, { protectedTerms: [WORD], streamerFor: answer('please send the invoice today and tell me when it is done') as never });
    expect(refused.text).toBeNull();
    const threw = await refineFinalText(said, cfg, { streamerFor: (() => async function* () { JSON.parse(`${WORD} is what I said`); }) as never });
    expect(threw.text).toBeNull();
    const text = await written();
    expect(text).toContain('stt.refine exception');
    clean(text);
  });

  it('a recognition service that answers plain text instead of JSON: the parser\'s message quotes it', async () => {
    const sent: unknown[] = [];
    const emitter = makeSttEmitter({ resolveSocket: () => ({ emit: (_e: string, p: unknown) => { sent.push(p); return true; } }) as never, store: { getPc: () => undefined } as never, roomUuid: null, delivery: 'none' });
    let message = '';
    try { JSON.parse(`${WORD} is what I said`); } catch (err) { message = (err as Error).message; }
    expect(message.toLowerCase()).toContain(STEM); // V8 does quote the input
    emitter.emit('stt:error', { code: 'STT_ENGINE_TIMEOUT', message, retryable: true });
    expect(sent).toEqual([{ code: 'STT_ENGINE_TIMEOUT', message, retryable: true }]); // the frame is untouched
    const text = await written();
    expect(text).toContain('stt.error emitted');
    clean(text);
  });
});

// ── NR-369 — the recognition service's OWN sentence ─────────────────────────
//
// A provider may quote what it was given: a vocabulary term it does not like, or
// a piece of the speech. The log keeps the provider's code and the sentences we
// know word for word; every other sentence is counted, not copied.
describe('an error sentence of the recognition service', () => {
  const emitError = (message: unknown): unknown[] => {
    const sent: unknown[] = [];
    makeSttEmitter({ resolveSocket: () => ({ emit: (_e: string, p: unknown) => { sent.push(p); return true; } }) as never, store: { getPc: () => undefined } as never, roomUuid: null, delivery: 'none' })
      .emit('stt:error', { code: 'STT_CONFIG_MISSING', message, retryable: false });
    return sent;
  };

  it.each([
    ['a quoted term behind a known code', `[invalid_request] Invalid context term "${WORD}" near "${NUMBER}"`, '[invalid_request]'],
    ['a known sentence with something behind it', `[invalid_request] No audio received. Last words: ${WORD}`, '[invalid_request]'],
    ['a code that is itself the word', `[${STEM}] bad ${NUMBER}`, '[unlisted type]'],
    ['no code at all', `the term ${WORD} is not allowed`, 'STT_CONFIG_MISSING'],
    ['a network sentence with a name in it', `connect ECONNREFUSED ${WORD}.example:443`, 'connect ECONNREFUSED'],
    ['our own sentence around the provider\'s', `The recording ended with captured voice that no engine received (the closing dial failed: ${WORD} is wrong)`, 'no engine received'],
    ['two lines', `Unexpected server response: 401\n${WORD}`, 'STT_CONFIG_MISSING'],
  ])('%s: the frame carries it, the log does not', async (_name, message, kept) => {
    expect(emitError(message)).toEqual([{ code: 'STT_CONFIG_MISSING', message, retryable: false }]); // byte for byte
    const text = await written();
    expect(text).toContain('stt.error emitted');
    expect(text).toContain(kept);
    clean(text);
  });

  it.each([
    '[invalid_request] No audio received.',
    '[organization_balance_exhausted] Organization balance exhausted. Please either add funds manually or enable autopay.',
    'Unexpected server response: 503',
    'Soniox ws closed unexpectedly',
    'whisper http 502',
    'STT engine failed during flush',
    'Engine reconnect exhausted',
    'engine spawn timeout after 8000ms',
    'STT engine returned no text: 4096 bytes of audio were pushed and flush() did not finish within its cap',
  ])('control: a known sentence stays readable: %s', async (message) => {
    emitError(message);
    expect(await written()).toContain(message);
  });

  // NR-15's sentences about a user's own engine address: taken from the code that
  // writes them, so a reworded reason turns this red instead of vanishing from the log.
  const ownEngine = async (endpoint: string, resolveHost: (h: string) => Promise<Array<{ address: string; family: 4 | 6 }>>): Promise<string> => {
    const inner = Object.assign(new EventEmitter(), { id: 'funasr', state: 'idle', open: async () => undefined, push() { /* */ }, flush: async () => undefined, close: async () => undefined });
    const engine = withUserEndpointDial((() => inner) as unknown as EngineFactory, { role: 'relay', resolveHost })('funasr' as SttEngineId, { endpoint } as never);
    return engine.open!().then(() => 'opened', (e: Error) => e.message);
  };
  const at = (address: string) => async (): Promise<Array<{ address: string; family: 4 | 6 }>> => [{ address, family: 4 }];
  it.each([
    ['not a URL', 'nonsense', at('8.8.8.8')],
    ['a wrong scheme', `ftp://${WORD}.example`, at('8.8.8.8')],
    ['this machine', 'ws://localhost:9', at('8.8.8.8')],
    ['a name that leads to this machine', `ws://${WORD}.example`, at('127.0.0.1')],
    ['a private address', `ws://${WORD}.example`, at('192.168.1.5')],
    ['no address', `ws://${WORD}.example`, async () => []],
  ])('a refused own engine says why: %s', async (_name, endpoint, resolveHost) => {
    const message = await ownEngine(endpoint, resolveHost);
    expect(message).toMatch(/^own STT engine endpoint (?:refused|could not be resolved): /);
    emitError(message);
    const text = await written();
    expect(text).toContain(message);
    clean(text);
  });
  it('an address that is not found, or a reason that names a host: the kind stays, the name does not', async () => {
    emitError(await ownEngine(`ws://${WORD}.example`, async (h) => { throw new Error(`getaddrinfo ENOTFOUND ${h}`); }));
    emitError(`own STT engine endpoint refused: endpoint refused: endpoint redirects (HTTP 302) to https://${WORD}.example/v1, another host; save the address the engine is really at`);
    const text = await written();
    expect(text).toContain('own STT engine endpoint could not be resolved: getaddrinfo ENOTFOUND"');
    expect(text).toContain('own STT engine endpoint refused:"');
    clean(text);
  });

  it('the refusal that is never shown (stt.no-voice) goes through the same door', async () => {
    let orch: SttEngineOrchestrator | null = null;
    const bridge = new SttSessionBridge({
      build: (session: AudioSession) => { orch = new SttEngineOrchestrator(session, () => new FakeEngine(), { engineFlushTimeoutMs: 200 }); return { orchestrator: orch, isByok: false, gated: false }; },
      emitter: { emit: () => undefined }, userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => undefined, levelIntervalMs: 0,
    });
    orch!.emit('error-suppressed', { code: 'STT_NO_ENGINE_REACHED', message: `[invalid_request] No audio after ${WORD}`, retryable: false });
    const text = await written();
    bridge.dispose();
    expect(text).toContain('stt.no-voice');
    expect(text).toContain('[invalid_request]');
    clean(text);
  });
});

// ── NR-370 — an exception that carries somebody's words ─────────────────────
describe('an exception on its way to the log', () => {
  it('a socket handler that throws the text: the event, the kind and the place are logged', async () => {
    const socket = Object.assign(new EventEmitter(), { id: 'sock-1' });
    wrapSocketHandlers(socket as never);
    socket.on(`probe:${process.pid}`, () => { throw new TypeError(`cannot read ${WORD} (${NUMBER})\n    at ${WORD} (fake.js:1:1)`); });
    socket.emit(`probe:${process.pid}`);
    const text = await written();
    expect(text).toContain('socket handler failed');
    expect(text).toMatch(/TypeError at .*refusal-log-privacy\.test\.ts/);
    clean(text);
  });

  it('the process guards: the exception, a second one while closing, and a close that fails', async () => {
    const handlers = new Map<string, (arg: unknown) => void>();
    let exited = 0;
    const off = installProcessGuards({
      close: () => { handlers.get('unhandledRejection')!(new Error(`while closing ${WORD}`)); return Promise.reject(new Error(`close failed on ${NUMBER}`)); },
      proc: { on: (e, fn) => handlers.set(e, fn), removeListener: () => undefined },
      exit: () => { exited += 1; },
    });
    handlers.get('uncaughtException')!(new Error(`could not store ${WORD}`));
    const text = await written();
    off();
    expect(exited).toBe(1);
    for (const line of ['fatal: uncaughtException', 'another fatal while shutting down', 'graceful close itself failed']) expect(text).toContain(line);
    expect(text).toMatch(/Error at .*refusal-log-privacy\.test\.ts/);
    clean(text);
  });

  it('a thrown string is not an exception either: its type only', async () => {
    const socket = Object.assign(new EventEmitter(), { id: 'sock-2' });
    wrapSocketHandlers(socket as never);
    socket.on(`probe:string:${process.pid}`, () => { throw `${WORD} ${NUMBER}`; }); // eslint-disable-line no-throw-literal
    socket.emit(`probe:string:${process.pid}`);
    const text = await written();
    expect(text).toContain('thrown string');
    clean(text);
  });

  it('an engine that throws while it is fed and closed', async () => {
    class Quoting extends FakeEngine {
      override push(): void { throw new Error(`cannot take ${WORD}`); }
      override async close(): Promise<void> { throw new Error(`cannot close ${NUMBER}`); }
    }
    let orch: SttEngineOrchestrator | null = null;
    const bridge = new SttSessionBridge({
      build: (session: AudioSession) => { orch = new SttEngineOrchestrator(session, () => new Quoting(), { engineFlushTimeoutMs: 200 }); return { orchestrator: orch, isByok: false, gated: false }; },
      emitter: { emit: () => undefined }, userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => undefined, levelIntervalMs: 0,
    });
    await new Promise((r) => setTimeout(r, 5));
    bridge.pushChunk(0, PCM, 0);
    await bridge.finish();
    bridge.dispose();
    const text = await written();
    expect(text).toContain('closeEngine engine.close error');
    clean(text);
  });
});
