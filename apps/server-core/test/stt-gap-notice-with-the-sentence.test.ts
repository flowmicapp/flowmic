// Card NR-478 (relay half) — a notice that part of a press was not transcribed leaves TOGETHER with the sentence.
//
// SPEC-REF: docs/rebuild/15-TRANSCRIPTION-FINALS.md (block 2026-12-29, NR-478), docs/rebuild/04-PROTOCOL-SPEC.md `stt:error` row.
//
// Published phones (0.3.95 to 0.5.13) open the button at a terminal `stt:error`. It used to leave at the release and the
// sentence after its polish, 1.5 to 3.9 s later: a press in between, and the first sentence never reached the computer.
//
// Real bridge and orchestrator; the engine and the model are doubles. Asserted on every frame the client is sent, with
// the frames counted BEFORE the model answers, so "held" is seen and not inferred from the order alone.

import { describe, expect, it } from 'vitest';
import { CLIENT_CAPABILITY_STT_SEGMENT_NOT_TRANSCRIBED as CAP, type LlmConfig } from '@flowmic/protocol';
import type { AudioSession } from '../src/stt/audio/session';
import type { LlmEvent } from '../src/compose/llm';
import { SttEngineError } from '../src/stt/engines/base';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { DEFAULT_ENGINE_IDLE_HANGUP_MS } from '../src/stt/orchestrator-types';
import { declaresSegmentNotTranscribed } from '../src/stt/owed-voice-verdict';
import { SttSessionBridge } from '../src/engine/stt-session';
import { CHUNK_MS, EN, FakeClock, T0, TranscribingEngine, drain, frame } from './fixtures/stt-outage-harness';

const CFG: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'm' };
const SILENCE_CHUNKS = Math.floor(DEFAULT_ENGINE_IDLE_HANGUP_MS / CHUNK_MS) + 1;
interface Frame { event: string; payload: Record<string, unknown> }
type Fault = 'closing dial refused' | 'closing flush refused' | 'closing flush refused, nothing heard';

const hungUp = { done: Promise.resolve(), now: (): void => undefined };

class Leg extends TranscribingEngine {
  constructor(private readonly n: number, clock: FakeClock, private readonly fault: Fault) { super(EN, clock, { finalEveryN: fault === 'closing flush refused' ? 5 : 0 }); }
  override async open(): Promise<void> { if (this.n >= 1) throw new Error('connect refused'); return super.open(); }
  override push(chunk: Buffer, ts: number): void { if (this.fault !== 'closing flush refused, nothing heard') super.push(chunk, ts); }
  override async flush(): Promise<void> {
    if (this.fault === 'closing dial refused') return super.flush();
    this.emit('error', new SttEngineError('STT_ENGINE_AUTH_FAIL', 'balance used up', false));
  }
  /** Hangs up only when told to, so a notice that waits for the end of the session is seen waiting. */
  override async close(): Promise<void> { if (this.fault === 'closing flush refused, nothing heard') await hungUp.done; return super.close(); }
}

interface Over { fault?: Fault; caps?: readonly string[]; polish?: 'answers' | 'never' | 'off'; budgetMs?: number; continuous?: boolean; recovery?: boolean; rowFirst?: boolean }

/** One press up to the moment the relay has closed the recording and the model holds the last sentence. */
async function press(o: Over = {}) {
  const clock = new FakeClock(T0); const frames: Frame[] = []; const completed: unknown[] = [];
  const fault = o.fault ?? 'closing dial refused';
  let voiced = true; let legs = 0; let orch!: SttEngineOrchestrator; let answer!: () => void;
  const asked = new Promise<void>((r) => { answer = r; });
  const polish = o.polish ?? 'answers';
  const bridge = new SttSessionBridge({
    build: (session: AudioSession) => {
      orch = new SttEngineOrchestrator(session, () => new Leg(legs++, clock, fault), {
        now: clock.nowFn, setTimeoutFn: clock.setTimeout, clearTimeoutFn: clock.clearTimeout, softSegmentMs: 600_000,
        shouldFeedEngine: (): boolean => voiced, idleHangupMs: DEFAULT_ENGINE_IDLE_HANGUP_MS, ...(o.continuous ? { continuous: true } : {}),
      });
      orch.segmentNotTranscribedDeclared = declaresSegmentNotTranscribed(o.caps ?? [CAP]);
      return { orchestrator: orch, isByok: false, gated: false };
    },
    emitter: { emit: (event, payload) => { frames.push({ event, payload: payload as Record<string, unknown> }); } },
    userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: (...a) => { completed.push(a); }, levelIntervalMs: 0,
    ...(o.continuous ? { continuous: true as const } : {}), ...(o.recovery ? { recoveryLeg: true as const } : {}),
    ...(polish === 'off' ? {} : { polish: { llm: { cfg: CFG, source: 'user' as const }, deps: {
      budgetMs: o.budgetMs ?? 60_000,
      streamerFor: () => async function* (opts: { user: string; signal?: AbortSignal }): AsyncGenerator<LlmEvent> {
        if (polish === 'never') await new Promise<void>((r) => { opts.signal?.addEventListener('abort', () => r()); });
        else await asked;
        yield opts.signal?.aborted === true ? { kind: 'error', code: 'LLM_TIMEOUT', message: 'x' } : { kind: 'done', full: opts.user };
      },
    } } }),
  });
  await drain();
  let seq = 0;
  const pump = async (n: number): Promise<void> => { for (let i = 0; i < n; i++) { bridge.pushChunk(seq, frame(seq).toString('base64'), clock.now); seq += 1; await clock.advance(CHUNK_MS); } };
  await pump(12);
  if (o.rowFirst) orch.emit('final', { text: 'an earlier row of the same press', confidence: 1, language: 'en', segment_idx: 0, is_segment: true, duration_ms: 31_000 });
  if (fault === 'closing dial refused') { voiced = false; await pump(SILENCE_CHUNKS); voiced = true; await pump(2); } // the leg hung up, the redial is refused: voice is owed
  const done = bridge.finish(); await drain(); await clock.advance(20_000); await new Promise((r) => setTimeout(r, 20));
  return { bridge, frames, done, answer, completed, said: () => wire(frames) };
}
const wire = (fs: Frame[]): string[] => fs.filter((f) => f.event === 'stt:error' || f.event === 'stt:final')
  .map((f) => f.event === 'stt:error' ? `error ${String(f.payload.code)}` : f.payload.is_segment === true ? 'row' : f.payload.text === '' ? 'nothing said' : 'sentence');
const GAP = 'error STT_SEGMENT_NOT_TRANSCRIBED'; const AUTH = 'error STT_ENGINE_AUTH_FAIL';

describe('NR-478 — the gap notice leaves directly before the sentence', () => {
  it.each([
    ['part of the press reached no engine', {}, GAP],
    ['the closing flush was refused for good, words already heard', { fault: 'closing flush refused' }, AUTH],
    ['a long recording', { continuous: true }, GAP],
    ['a recording sent again', { recovery: true }, GAP],
  ] as const)('🔴 %s: silent while the model works, then both at once', async (_name, over, code) => {
    const p = await press(over);
    expect(p.said()).toEqual([]); // the button stays closed
    p.answer(); await p.done;
    expect(p.said()).toEqual([code, 'sentence']);
    expect(p.frames.indexOf(p.frames.find((f) => f.event === 'stt:final')!) - p.frames.findIndex((f) => f.event === 'stt:error')).toBe(1); // nothing between them
    expect(JSON.stringify(p.frames)).not.toContain('sentence_follows'); // internal
    p.bridge.dispose();
    expect(p.said()).toEqual([code, 'sentence']); // once
  });

  it('🔴 a row still with the model goes first, then the notice, then the sentence', async () => {
    const p = await press({ rowFirst: true });
    expect(p.said()).toEqual([]);
    p.answer(); await p.done; p.bridge.dispose();
    expect(p.said()).toEqual(['row', GAP, 'sentence']);
  });

  it('🔴 the model runs into its limit: both leave at the limit, the sentence as heard', async () => {
    const p = await press({ polish: 'never', budgetMs: 80 });
    expect(p.said()).toEqual([]);
    await p.done; p.bridge.dispose();
    expect(p.said()).toEqual([GAP, 'sentence']);
    expect(p.frames.find((f) => f.event === 'stt:final')!.payload).toMatchObject({ polish: 'skipped', polish_reason: 'timeout' });
  });

  it('🔴 torn down while the model works (cancelled, or the 20 s watchdog): the notice is still sent, once, and no sentence', async () => {
    const p = await press({ polish: 'never' });
    expect(p.said()).toEqual([]);
    p.bridge.dispose(); p.bridge.dispose();
    expect(p.said()).toEqual([GAP]);
    expect(p.completed).toHaveLength(1);
  });
});

describe('NR-478 — what goes out at once, as before', () => {
  it('🔴 no words at all: the notice at the release, not when the connection has closed', async () => {
    hungUp.done = new Promise((r) => { hungUp.now = r; });
    const p = await press({ fault: 'closing flush refused, nothing heard' });
    expect(p.said()).toEqual([AUTH]);
    hungUp.now(); await p.done; p.bridge.dispose();
    expect(p.said().filter((x) => x === AUTH)).toHaveLength(1);
  });

  it('polish off: the same two frames, at the release', async () => {
    const p = await press({ polish: 'off' });
    expect(p.said()).toEqual([GAP, 'sentence']);
    await p.done; p.bridge.dispose();
    expect(p.said()).toEqual([GAP, 'sentence']);
  });

  it('🔴 a client that did not declare the code (FlowMic Solo, phones up to 0.3.94): the refusal at the release, the sentence later', async () => {
    const p = await press({ fault: 'closing flush refused', caps: [] });
    expect(p.said()).toEqual([AUTH]);
    p.answer(); await p.done; p.bridge.dispose();
    expect(p.said()).toEqual([AUTH, 'sentence']);
  });
});
