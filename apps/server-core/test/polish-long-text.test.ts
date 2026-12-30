// How long a line can be polished (06 §5, block of 2026-12-28).
//
// What a person can say in one press is polished as ever; far past that the
// line is delivered as it was said, the model is not asked, the reason is one
// the published apps know, and the log has one line about it with numbers only.
// And while the longest press is being checked, the words of somebody else who
// is speaking at the same moment still arrive.
//
// REVERSE CONTROLS (each seen red with this file, then put back):
//   - no length limit in polishFinalText / refineFinalText ⇒ the two "past the limit" cases;
//   - no cut while the answer is read ⇒ the two "answer" cases;
//   - the latch told about a line that was never sent ⇒ its case;
//   - the check of f2509e4e4 (the full table) ⇒ the last case (at 13,000
//     characters the other speaker waited 6 s, at 27,000 the process ran out of memory).
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmConfig, LlmProtocol } from '@flowmic/protocol';
import type { LlmEvent, LlmStreamer } from '../src/compose/llm';
import { SttSessionBridge } from '../src/engine/stt-session';
import { log } from '../src/log';
import type { AudioSession } from '../src/stt/audio/session';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { __resetLlmRejectLatchForTest, isLlmConfigRejected } from '../src/stt/llm-reject-latch';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import { POLISH_ANSWER_MAX_CHARS, POLISH_MAX_CHARS } from '../src/stt/polish-limits';
import { polishFinalText, polishWireSignal } from '../src/stt/stt-polish';
import { refineFinalText } from '../src/stt/stt-refine-llm';

const CFG: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'test-model' };
const SECRET = 'violet';
/** Speech of exactly `n` characters. */
const speech = (n: number, unit = `we said that the ${SECRET} plan is good and we talk about it on monday `): string =>
  `${unit.repeat(Math.ceil(n / unit.length)).slice(0, n - 1)}x`;

/** A model that answers with `answer(what it was asked)`, in pieces, and counts them. */
function model(answer: (user: string) => string): { asked: number; pieces: number; streamerFor: (p: LlmProtocol) => LlmStreamer } {
  const m = {
    asked: 0, pieces: 0,
    streamerFor: (_p: LlmProtocol): LlmStreamer => async function* (o): AsyncGenerator<LlmEvent> {
      m.asked += 1;
      const full = answer(o.user);
      for (let i = 0; i < full.length; i += 1_000) { m.pieces += 1; yield { kind: 'delta', text: full.slice(i, i + 1_000) }; }
      yield { kind: 'done', full, usage: { tokens_in: 1, tokens_out: 1 } };
    },
  };
  return m;
}

let lines: { msg: string; fields: unknown }[];
beforeEach(() => {
  __resetLlmRejectLatchForTest();
  lines = [];
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation((msg: string, fields?: unknown) => { lines.push({ msg, fields }); });
});
afterEach(() => { vi.restoreAllMocks(); });
const numbersOnly = (): void => { expect(lines.length).toBeGreaterThan(0); expect(JSON.stringify(lines)).not.toContain(SECRET); };

describe('past the limit', () => {
  it('polish: the words are delivered, the model is not asked, one line of numbers', async () => {
    const m = model((u) => u);
    const text = speech(POLISH_MAX_CHARS + 1);
    const r = await polishFinalText(text, CFG, { streamerFor: m.streamerFor, language: 'en', strength: 'smooth' });
    expect(r.text).toBe(text);
    expect(m.asked).toBe(0);
    expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
    expect(r.usage).toBeUndefined();
    expect(lines).toEqual([{ msg: 'stt.polish line too long to polish — pure two-stage text kept', fields: { wire: 'guard_reject', chars: POLISH_MAX_CHARS + 1, max: POLISH_MAX_CHARS } }]);
    // Positive control: one character less is asked, checked and polished.
    const at = speech(POLISH_MAX_CHARS);
    const ok = await polishFinalText(at, CFG, { streamerFor: model((u) => u.replace('and we', ', and we')).streamerFor, language: 'en', strength: 'smooth', budgetMs: 60_000 });
    expect(polishWireSignal(ok)).toEqual({ polish: 'applied' });
    expect(ok.text).toBe(at.replace('and we', ', and we'));
  }, 60_000);

  it('refine: nothing is delivered over the text that stands, and the model is not asked', async () => {
    const m = model((u) => u.replace('good', 'fine'));
    expect(await refineFinalText(speech(POLISH_MAX_CHARS + 1), CFG, { streamerFor: m.streamerFor, language: 'en' })).toEqual({ text: null, reason: 'too-long' });
    expect(m.asked).toBe(0);
    numbersOnly();
    await refineFinalText(speech(5_000), CFG, { streamerFor: m.streamerFor, language: 'en' }); // positive control
    expect(m.asked).toBe(1);
  });
});

describe('an answer that does not end', () => {
  it.each(['polish', 'refine'] as const)('%s: is read no further than the limit, and refused', async (what) => {
    const m = model(() => speech(POLISH_ANSWER_MAX_CHARS * 4));
    const said = speech(300);
    if (what === 'polish') {
      const r = await polishFinalText(said, CFG, { streamerFor: m.streamerFor, language: 'en', strength: 'strict' });
      expect(r.text).toBe(said);
      expect(polishWireSignal(r)).toEqual({ polish: 'skipped', polish_reason: 'guard_reject' });
    } else {
      expect(await refineFinalText(said, CFG, { streamerFor: m.streamerFor, language: 'en' })).toEqual({ text: null, reason: 'answer-too-long' });
    }
    expect(m.pieces).toBe(POLISH_ANSWER_MAX_CHARS / 1_000 + 1); // of 240
    numbersOnly();
  });
});

// ── through the bridge ──────────────────────────────────────────────────────
class FakeEngine extends EventEmitter implements SttEngine {
  readonly id = 'custom-openai-compatible' as const;
  private _state: EngineState = 'closed';
  constructor(private readonly text: string) { super(); }
  get state(): EngineState { return this._state; }
  async open(): Promise<void> { this._state = 'open'; }
  push(): void { /* the audio does not matter here */ }
  async flush(): Promise<void> { if (this.text) this.emit('final', { kind: 'final', text: this.text, confidence: 1, language: 'en', duration_ms: 1_000 }); }
  async close(): Promise<void> { this._state = 'closed'; }
}
const VOICE = ((): string => { const b = Buffer.alloc(6_400); for (let i = 0; i < 3_200; i++) b.writeInt16LE(Math.round(Math.sin(i / 6) * 9_000), i * 2); return b.toString('base64'); })();
const tick = (ms = 5): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

function recording(engine: FakeEngine, streamerFor: (p: LlmProtocol) => LlmStreamer): { bridge: SttSessionBridge; sent: { event: string; payload: unknown; at: number }[] } {
  const sent: { event: string; payload: unknown; at: number }[] = [];
  const bridge = new SttSessionBridge({
    build: (session: AudioSession) => ({ orchestrator: new SttEngineOrchestrator(session, () => engine, { engineFlushTimeoutMs: 2_000 }), isByok: false, gated: false }),
    emitter: { emit: (event, payload) => sent.push({ event, payload, at: performance.now() }) },
    userId: 'u', mode: 'realtime', sourceLang: 'en', onComplete: () => {},
    polish: { llm: { cfg: CFG, source: 'user' }, deps: { streamerFor, strength: 'smooth', language: 'en', budgetMs: 60_000 } },
    levelIntervalMs: 0,
  });
  return { bridge, sent };
}
async function press(text: string, m: ReturnType<typeof model>): Promise<Record<string, unknown>> {
  const { bridge, sent } = recording(new FakeEngine(text), m.streamerFor);
  await tick();
  bridge.pushChunk(0, VOICE, 0);
  await bridge.finish();
  return sent.find((s) => s.event === 'stt:final')!.payload as Record<string, unknown>;
}

describe('through the session', () => {
  it('a line past the limit reaches the app whole, and says nothing about the model', async () => {
    const refused = { asked: 0, pieces: 0, streamerFor: (_p: LlmProtocol): LlmStreamer => async function* (): AsyncGenerator<LlmEvent> { yield { kind: 'error', code: 'LLM_AUTH_FAIL', message: 'x' }; } };
    await press('hello there', refused);
    expect(isLlmConfigRejected('u', CFG)).toBe(true);
    const m = model((u) => u);
    const text = speech(POLISH_MAX_CHARS + 500);
    expect(await press(text, m)).toMatchObject({ text, polish: 'skipped', polish_reason: 'guard_reject' });
    expect(m.asked).toBe(0);
    expect(isLlmConfigRejected('u', CFG)).toBe(true); // the provider was not asked, so the key is still the refused one
    await press('hello there', m); // positive control: an answer clears it
    expect(isLlmConfigRejected('u', CFG)).toBe(false);
  });

  it('the longest press is polished, and another speaker is not held up meanwhile', async () => {
    const other = new FakeEngine('');
    const two = recording(other, model((u) => u).streamerFor);
    await tick();
    two.bridge.pushChunk(0, VOICE, 0);
    let words = 0;
    const speaking = setInterval(() => { words += 1; other.emit('interim', { kind: 'interim', text: 'word '.repeat(words), confidence: 1, language: 'en', segment_idx: 0 }); }, 10);
    await tick(50);
    const said = speech(27_000); // 30 minutes of fast English
    const from = performance.now();
    const final = await press(said, model((u) => u.replaceAll(' and we talk', ', and we talk')));
    const until = performance.now();
    await tick(50);
    clearInterval(speaking);
    await two.bridge.finish();
    expect(final).toMatchObject({ polish: 'applied', text: said.replaceAll(' and we talk', ', and we talk') });
    const heard = two.sent.filter((s) => s.event === 'stt:interim').map((s) => s.at);
    const during = heard.filter((t) => t >= from - 50 && t <= until + 60);
    expect(during.length).toBeGreaterThan(2); // the other speaker's words were on their way the whole time
    const longest = Math.max(...during.slice(1).map((t, i) => t - during[i]!));
    expect(longest).toBeLessThan(8_000); // about 0.3 s on an idle machine, 1.3 s on a very busy one
  }, 60_000);
});
