// Card POLISH-NO-STORE (2026-12-22) — the published privacy policy says of the
// language-model step "we retain neither the input nor the output"
// (docs/legal/privacy-policy.md). This file holds the relay to that sentence.
//
// HOW IT LOOKS. Asking a module "do you still have it?" only answers for the
// stores somebody thought of, so the check reads the PROCESS: a V8 heap snapshot
// (which collects garbage first) searched for the dictated words. The real
// bridge and orchestrator run; only the engine and the LLM streamer are doubled.
//
// THE PROBE CAN GO BLIND, so every snapshot carries a control sentence that IS
// held and must be found. Sentences are assembled at run time from words, so
// neither this file's source text nor its needles put them on the heap, and all
// locals that saw them live in a function that has returned by then.
//
// REVERSE CONTROL (run with `npx vitest run test/polish-retains-nothing.test.ts`):
// the process-wide `polishCache` this card removed turns the first two cases red;
// a sound-key / word-form memo that outlives its synchronous run, or a store keyed
// by the system prompt, turns the last two red.

import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeHeapSnapshot } from 'node:v8';
import { describe, expect, it } from 'vitest';
import type { LlmConfig, SttEngineId } from '@flowmic/protocol';
import { SttSessionBridge } from '../src/engine/stt-session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { AudioSession } from '../src/stt/audio/session';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import type { LlmEvent } from '../src/compose/llm';
import type { PolishDeps } from '../src/stt/stt-polish';

class FakeEngine extends EventEmitter implements SttEngine {
  private _state: EngineState = 'closed';
  finalOnFlush: string | null = null;
  readonly id: SttEngineId = 'custom-openai-compatible';
  get state(): EngineState { return this._state; }
  async open(): Promise<void> { this._state = 'open'; }
  push(): void { /* audio is not the subject */ }
  async flush(): Promise<void> { if (this.finalOnFlush !== null) this.emit('final', { kind: 'final', text: this.finalOnFlush, confidence: 1, language: 'en', duration_ms: 1000 }); }
  async close(): Promise<void> { this._state = 'closed'; }
}

const CFG: LlmConfig = { protocol: 'openai-compatible', endpoint: 'http://test.invalid/v1', api_key: 'EMPTY', model: 'test-model' };
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const PCM = ((): string => {
  const b = Buffer.alloc(9600);
  for (let i = 0; i < 4800; i++) b.writeInt16LE(Math.round(9000 * Math.sin(i / 6)), i * 2);
  return b.toString('base64');
})();

type End = 'stop' | 'torn down while the model answers' | 'model error';
interface Spoken { calls: number; delivered: string[] }

/** One account, one press, one sentence, one way of ending. */
async function press(userId: string, raw: string, answer: string, end: End = 'stop', deps: PolishDeps = {}): Promise<Spoken> {
  const eng = new FakeEngine();
  eng.finalOnFlush = raw;
  const out: Spoken = { calls: 0, delivered: [] };
  let bridge: SttSessionBridge;
  const streamerFor = () => async function* (): AsyncGenerator<LlmEvent> {
    out.calls += 1;
    if (end === 'torn down while the model answers') bridge.dispose();
    await tick();
    if (end === 'model error') yield { kind: 'error', code: 'LLM_TIMEOUT', message: 'down' } as LlmEvent;
    else yield { kind: 'done', full: answer, usage: { tokens_in: 9, tokens_out: 9 } } as LlmEvent;
  };
  bridge = new SttSessionBridge({
    build: (session: AudioSession) => ({ orchestrator: new SttEngineOrchestrator(session, () => eng, { engineFlushTimeoutMs: 200 }), isByok: false, gated: false }),
    emitter: { emit: (event: string, payload: unknown) => { if (event === 'stt:final') out.delivered.push((payload as { text: string }).text); } },
    userId, mode: 'realtime', sourceLang: 'en', onComplete: () => undefined,
    polish: { llm: { cfg: CFG, source: 'user' as const }, deps: { ...deps, streamerFor } },
    levelIntervalMs: 0,
  });
  await tick();
  bridge.pushChunk(0, PCM, 0);
  await bridge.finish();
  bridge.dispose();
  return out;
}

/** How often each needle occurs in the live heap. Needles arrive as word lists
 *  and are joined only AFTER the snapshot was taken. */
async function heapCount(needles: readonly (readonly string[])[], join = ' '): Promise<number[]> {
  await tick(20);
  /./u.exec('x'); // V8 keeps the subject of the last regexp match; replace it
  // Through a file: on the Node of the production relays (22.11.0) the stream of `getHeapSnapshot()` never ends.
  const dir = mkdtempSync(path.join(tmpdir(), 'flowmic-heap-'));
  let all: Buffer;
  try { all = readFileSync(writeHeapSnapshot(path.join(dir, 'now.heapsnapshot'))); } finally { rmSync(dir, { recursive: true, force: true }); }
  return needles.map((words) => {
    const needle = Buffer.from(words.join(join));
    let n = 0;
    for (let at = all.indexOf(needle); at !== -1; at = all.indexOf(needle, at + 1)) n += 1;
    return n;
  });
}

const held: string[] = []; // the positive control lives here
const sentence = (words: readonly string[]): string => `the ${words.join(' ')} parade starts near the harbor tomorrow`;
const polished = (raw: string): string => `${raw.charAt(0).toUpperCase()}${raw.slice(1)}.`;

describe('the relay keeps no dictated text once the session is over', () => {
  it('nothing in the process holds the sentence after a stop, a teardown or a model error', { timeout: 120_000 }, async () => {
    const said: Record<End, readonly string[]> = {
      stop: ['zanzibar', 'pelican'],
      'torn down while the model answers': ['marzipan', 'otter'],
      'model error': ['xylophone', 'walrus'],
    };
    const control = ['velvet', 'armadillo'];
    held.push(sentence(control));
    await (async (): Promise<void> => {
      for (const end of Object.keys(said) as End[]) {
        const raw = sentence(said[end]);
        const r = await press('account-a', raw, polished(raw), end);
        expect(r.calls, end).toBe(1); // the text really reached the polish step
        expect(r.delivered.length, end).toBe(end === 'torn down while the model answers' ? 0 : 1);
      }
    })();
    const [found, ...rest] = await heapCount([control, ...Object.values(said)]);
    expect(found, 'control: the snapshot search can see a held sentence').toBeGreaterThan(0);
    expect(Object.fromEntries(Object.keys(said).map((k, i) => [k, rest[i]]))).toEqual({
      stop: 0, 'torn down while the model answers': 0, 'model error': 0,
    });
  });

  it('two accounts dictating the same sentence each cause their own model call', async () => {
    const raw = sentence(['quibble', 'heron']);
    const a = await press('account-a', raw, polished(raw));
    const b = await press('account-b', raw, polished(raw));
    expect([a.calls, b.calls]).toEqual([1, 1]);
    expect(b.delivered).toEqual(a.delivered);
    expect(a.delivered).toEqual([polished(raw)]);
  });

  it('nor the stretch of speech a dictionary term was heard as', { timeout: 120_000 }, async () => {
    // Said in mixed case, so what is looked for is the speaker's surface and not
    // the declared form; the memos of the meaning check are keyed by it.
    const surface = ['Kwee', 'LONN'];
    const control = ['Velvet', 'ARMADILLO'];
    held.push(control.join(' '));
    const r = await (async (): Promise<Spoken> => {
      const forms = [{ term: 'Quillon', aliases: [], heardAs: [surface.join(' ').toLowerCase()] }];
      const raw = `please deploy it on ${surface.join(' ')} before noon`;
      return press('account-a', raw, 'Please deploy it on Quillon before noon.', 'stop', { protectedTerms: ['Quillon'], declaredForms: forms });
    })();
    expect(r.delivered).toEqual(['Please deploy it on Quillon before noon.']); // the licence path ran
    const [found, kept] = await heapCount([control, surface]);
    expect(found).toBeGreaterThan(0);
    expect(kept).toBe(0);
  });

  it('nor the word list that came with the session', { timeout: 120_000 }, async () => {
    // Two places a word list reaches: the system prompt (the scenario card) and
    // the meaning check (a term is compared by sound and asked about its number).
    const card = ['Brimble', 'wickett'];
    const term = ['Tar', 'quinade'];
    const control = ['Velour', 'pangolin'];
    held.push(control.join(''));
    const r = await (async (): Promise<Spoken> => {
      const word = term.join('');
      const forms = [{ term: word, aliases: [], heardAs: ['tar keen aid'] }];
      return press('account-a', 'please send tar keen aid to the printer', `Please send ${word} to the printer.`, 'stop', {
        protectedTerms: [word], declaredForms: forms, scenarioBlock: `The user works with ${card.join('')}.`,
      });
    })();
    expect(r.calls).toBe(1);
    expect(r.delivered[0]).toMatch(/quinade to the printer\.$/); // accepted, so the check read the term
    r.delivered.length = 0;
    const [found, inCard, asTerm] = await heapCount([control, card, term], '');
    expect(found).toBeGreaterThan(0);
    expect({ inCard, asTerm }).toEqual({ inCard: 0, asTerm: 0 });
  });
});
