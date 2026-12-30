// How much text a recogniser may give (06 §5, block of 2026-12-28). Its text is
// kept for the whole press and it may be the user's own, so one line stops at
// a tenth under what one delivery can carry, and one answer is read to 4 MiB. What was kept is
// delivered, and that something was left out is said, never swallowed.
//
// REVERSE CONTROLS (each seen red with this file, then put back):
//   - fitEngineText returns the text as it is ⇒ the line cases;
//   - raceFlushFinal keeps the answer as it is ⇒ the case of the flush that never ends;
//   - ENGINE_TEXT_MAX_CHARS set to INJECT_TEXT_MAX_CHARS ⇒ the case of the delivery;
//   - the engine is not closed when the line is full ⇒ the first case;
//   - the flush says retryable:false ⇒ the case of the closing flush;
//   - no maxPayload / no boundedAnswer in engine-factory.ts ⇒ the two answer cases.
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { INJECT_TEXT_MAX_CHARS, type SttEngineId } from '@flowmic/protocol';
import { buildDictionaryReplacer } from '../src/compose/dictionary-replace';
import { SttSessionBridge } from '../src/engine/stt-session';
import type { AudioSession } from '../src/stt/audio/session';
import { defaultEngineFactory, withUserEndpointDial } from '../src/stt/engine-factory';
import { ENGINE_ANSWER_MAX_BYTES, ENGINE_TEXT_MAX_CHARS, fitEngineText } from '../src/stt/engine-text-limit';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { makeFinalTextPipeline } from '../src/stt/final-text-pipeline';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';

class FakeEngine extends EventEmitter implements SttEngine {
  private _state: EngineState = 'closed';
  atFlush: string[] = [];
  opened = 0;
  hangs = false;
  constructor(public readonly id: SttEngineId = 'custom-openai-compatible') { super(); }
  get state(): EngineState { return this._state; }
  async open(): Promise<void> { this._state = 'open'; this.opened += 1; }
  push(): void { /* the audio does not matter here */ }
  async flush(): Promise<void> { for (const text of this.atFlush) this.final(text); if (this.hangs) await new Promise(() => undefined); }
  async close(): Promise<void> { this._state = 'closed'; }
  final(text: string): void { this.emit('final', { kind: 'final', text, confidence: 1, language: 'en', duration_ms: 1_000 }); }
  interim(text: string): void { this.emit('interim', { kind: 'interim', text, confidence: 1, language: 'en' }); }
}
const VOICE = ((): string => { const b = Buffer.alloc(6_400); for (let i = 0; i < 3_200; i++) b.writeInt16LE(Math.round(Math.sin(i / 6) * 9_000), i * 2); return b.toString('base64'); })();
const tick = (ms = 10): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
/** Different everywhere, so nothing in it reads as said twice. */
const speech = (n: number, from = 0): string => { let s = ''; for (let i = from; s.length < n; i++) s += `w${i} `; return s.slice(0, n - 1) + 'x'; };

async function recording(engine: FakeEngine): Promise<{ bridge: SttSessionBridge; of(event: string): Record<string, unknown>[] }> {
  const sent: { event: string; payload: unknown }[] = [];
  const bridge = new SttSessionBridge({
    build: (session: AudioSession) => ({ orchestrator: new SttEngineOrchestrator(session, () => engine, { engineFlushTimeoutMs: 500 }), isByok: true, gated: false }),
    emitter: { emit: (event, payload) => sent.push({ event, payload }) },
    userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => {}, levelIntervalMs: 0,
  });
  await tick();
  bridge.pushChunk(0, VOICE, 0);
  return { bridge, of: (event) => sent.filter((s) => s.event === event).map((s) => s.payload as Record<string, unknown>) };
}

describe('one line', () => {
  it('while speaking: keeps what fits, says so once, listens to that engine no more, and delivers at the release', async () => {
    const engine = new FakeEngine();
    const { bridge, of } = await recording(engine);
    const first = speech(60_000);
    engine.final(first);
    expect(of('stt:error')).toEqual([]); // positive control: well under the limit
    engine.final(speech(60_000, 1_000_000));
    engine.final('never heard');
    await tick();
    expect(of('stt:error')).toEqual([expect.objectContaining({ code: 'STT_ENGINE_TIMEOUT', retryable: false })]);
    expect(engine.state).toBe('closed');
    await tick(50);
    expect(engine.opened).toBe(1); // not dialled again
    await bridge.finish();
    const finals = of('stt:final');
    expect(finals).toHaveLength(1);
    const text = String(finals[0]!.text);
    expect(text).toHaveLength(ENGINE_TEXT_MAX_CHARS);
    expect(text.startsWith(first)).toBe(true);
    expect(text).not.toContain('never heard');
  });

  it('while speaking, in the preview: the same', async () => {
    const engine = new FakeEngine();
    const { bridge, of } = await recording(engine);
    engine.final(speech(89_000));
    engine.interim(speech(5_000, 1_000_000));
    await tick();
    expect(of('stt:error')).toEqual([expect.objectContaining({ code: 'STT_ENGINE_TIMEOUT', retryable: false })]);
    expect(of('stt:interim').every((i) => String(i.text).length <= ENGINE_TEXT_MAX_CHARS)).toBe(true);
    await bridge.finish();
    expect(String(of('stt:final')[0]!.text)).toHaveLength(ENGINE_TEXT_MAX_CHARS);
  });

  it('in the closing flush: the error does not close the line before its text arrives', async () => {
    const engine = new FakeEngine();
    engine.atFlush = [speech(90_000), speech(90_000, 1_000_000), speech(90_000, 2_000_000)];
    const { bridge, of } = await recording(engine);
    await bridge.finish();
    expect(of('stt:error')).toEqual([expect.objectContaining({ code: 'STT_ENGINE_TIMEOUT', retryable: true })]);
    expect(of('stt:final')).toHaveLength(1);
    expect(String(of('stt:final')[0]!.text)).toHaveLength(ENGINE_TEXT_MAX_CHARS);
  });

  it('in a flush that never ends: the one long answer it gave is cut to the same length', async () => {
    const engine = new FakeEngine();
    engine.atFlush = [speech(130_000)];
    engine.hangs = true; // the flush is given up, and what the engine gave is taken (flush-final.ts)
    const { bridge, of } = await recording(engine);
    await bridge.finish();
    expect(String(of('stt:final')[0]!.text)).toHaveLength(ENGINE_TEXT_MAX_CHARS);
  });

  it('a line that just fits is delivered whole, without a word about it', async () => {
    const engine = new FakeEngine();
    const text = speech(ENGINE_TEXT_MAX_CHARS);
    engine.atFlush = [text];
    const { bridge, of } = await recording(engine);
    await bridge.finish();
    expect(of('stt:error')).toEqual([]);
    expect(of('stt:final')[0]).toMatchObject({ text });
  });

  it('a full line still fits one delivery after the closing mark and a dictionary word written longer', () => {
    const full = fitEngineText(`open the k8s page ${'and read what it says '.repeat(9)}`.repeat(600)).slice(0, -1) + 'x';
    expect(full).toHaveLength(ENGINE_TEXT_MAX_CHARS);
    const tidy = makeFinalTextPipeline(buildDictionaryReplacer([{ canonical: 'Kubernetes', aliases: ['k8s'] }]))(full, { isSegment: false, language: 'en' });
    expect(tidy.length).toBeGreaterThan(full.length + 1); // positive control: both really made it longer
    expect(tidy.length).toBeLessThanOrEqual(INJECT_TEXT_MAX_CHARS);
  });

  it('never leaves half a character', () => {
    expect(fitEngineText('ab😀', 3)).toBe('ab');
    expect(fitEngineText('ab😀', 4)).toBe('ab😀');
    expect(fitEngineText('abc', 0)).toBe('');
  });
});

describe('one answer of a recogniser of the user\'s own', () => {
  const build = withUserEndpointDial(defaultEngineFactory, { role: 'local', resolveHost: async () => [{ address: '127.0.0.1', family: 4 as const }] });
  const heard = (engine: SttEngine): { finals: number[]; errors: string[] } => {
    const out = { finals: [] as number[], errors: [] as string[] };
    (engine as unknown as EventEmitter).on('final', (e: { text: string }) => out.finals.push(e.text.length)).on('error', (e: { code: string }) => out.errors.push(e.code));
    return out;
  };

  it('over HTTP: read to the limit and no further', async () => {
    let size = 1_000;
    let written = 0;
    const server = http.createServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"text":"');
        const piece = 'a'.repeat(64 * 1024);
        const more = (): void => {
          while (written < size) { written += piece.length; if (!res.write(piece)) { res.once('drain', more); return; } }
          res.end('"}');
        };
        more();
      });
    });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const run = async (): Promise<{ finals: number[]; errors: string[] }> => {
        const engine = build('custom-openai-compatible', { id: 'custom-openai-compatible', language: 'en', sample_rate: 16_000, endpoint: `http://own.invalid:${(server.address() as AddressInfo).port}/v1`, api_key: 'k' });
        const got = heard(engine);
        await engine.open?.();
        engine.push(Buffer.alloc(3_200), 0);
        await engine.flush();
        return got;
      };
      expect(await run()).toEqual({ finals: [64 * 1024], errors: [] }); // positive control
      size = ENGINE_ANSWER_MAX_BYTES * 8;
      written = 0;
      expect(await run()).toEqual({ finals: [], errors: ['STT_ENGINE_TIMEOUT'] });
      await tick(50);
      expect(written).toBeLessThan(ENGINE_ANSWER_MAX_BYTES * 4); // the rest was never taken off the wire
    } finally { server.closeAllConnections(); await new Promise<void>((r) => { server.close(() => r()); }); }
  });

  it('over WebSocket: a longer message ends the connection', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => { wss.once('listening', r); });
    try {
      let size = 1_000;
      wss.on('connection', (ws) => { ws.on('error', () => undefined); ws.on('message', () => ws.send(JSON.stringify({ mode: '2pass-offline', text: 'a'.repeat(size) }))); });
      const run = async (): Promise<{ finals: number[]; errors: string[] }> => {
        const engine = build('funasr', { id: 'funasr', language: 'en', sample_rate: 16_000, endpoint: `ws://own.invalid:${(wss.address() as AddressInfo).port}/` });
        const got = heard(engine);
        await engine.open?.();
        for (let i = 0; i < 200 && got.finals.length + got.errors.length === 0; i++) await tick(10);
        await engine.close();
        return got;
      };
      expect(await run()).toEqual({ finals: [1_000], errors: [] }); // positive control
      size = ENGINE_ANSWER_MAX_BYTES + 1;
      expect(await run()).toEqual({ finals: [], errors: ['STT_NETWORK_DROP'] });
    } finally { for (const c of wss.clients) c.terminate(); await new Promise<void>((r) => { wss.close(() => r()); }); }
  });
});
