// When the Opus decoder itself fails (04 SPEC §3.3-f, "解码器坏了"): the damage stays inside
// the one recording, which still ends, is charged for what was heard and gives its engine
// back; and nothing of a decoder outlives its recording.
//
// SPEC-REF: src/stt/audio/opus-codec.ts, src/stt/audio/opus-intake.ts,
//           src/engine/stt-session.ts `dispose` and `finish`
//
// The independent review of 2026-12-28 found both halves missing while every test was
// green: with one instance for the whole process, giving a damaged decoder back threw out
// of the end of a recording and ended the relay, and libopus's other error codes were
// taken for bad packets.
//
// REVERSE CONTROLS (2026-12-28, each seen red, then put back):
//   - a fault of the library treated as a bad packet          → "an answer that is not about the packet" is red
//   - every libopus error called a bad packet                 → the same one is red
//   - `close()` calls opus_decoder_destroy in the instance    → "damage that nobody noticed" is red
//   - `close()` keeps the decoder                             → "goes with its recording" is red
//   - the session does not close its intake                   → "goes with its recording" is red
//   - one instance for all recordings                         → "the others do not notice" is red
//   - a failed attempt to make one is not remembered          → "none can be made" is red

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadOpusCodec, newOpusDecoder, opusCodecReady } from '../src/stt/audio/opus-codec';
import { OpusIntake } from '../src/stt/audio/opus-intake';
import { LIBOPUS_WASM } from '../src/stt/audio/vendor/libopus-wasm.mjs';
import { SttSessionBridge } from '../src/engine/stt-session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { AudioSession } from '../src/stt/audio/session';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import { newOpusEncoder, opusPieces } from './helpers/opus-encoder.mjs';

const PIECE = 3_200;
const INVALID_PACKET = -4;
const INTERNAL_ERROR = -3;

type Exports = { g: { buffer: ArrayBuffer }; r: (decoder: number) => void; q: (...a: number[]) => number; m: (d: number) => number };
const Wasm = (globalThis as unknown as { WebAssembly: { Instance: new (m: object, i: object) => { exports: Exports } } }).WebAssembly;
const RealInstance = Wasm.Instance;
/** Every instance made while watching, and a chance to put something in its place. */
function watchInstances(change: (e: Exports) => Exports = (e) => e): Exports[] {
  const made: Exports[] = [];
  Wasm.Instance = function Watched(m: object, i: object) {
    const exports = change(new RealInstance(m, i).exports);
    made.push(exports);
    return { exports };
  } as unknown as typeof RealInstance;
  return made;
}
afterEach(() => { Wasm.Instance = RealInstance; });

const tone = (samples: number): Int16Array => Int16Array.from({ length: samples }, (_, i) => Math.round(8_000 * Math.sin(i / 6) * (0.6 + 0.4 * Math.sin(i / 900))));
let P: { opus_b64: string; samples: number }[];
let RAW: string;
beforeAll(async () => {
  await loadOpusCodec({ FLOWMIC_AUDIO_OPUS_ENABLED: '1' });
  P = opusPieces(newOpusEncoder(), tone(PIECE * 10));
  RAW = Buffer.from(tone(PIECE).buffer).toString('base64');
});

class HearingEngine extends EventEmitter implements SttEngine {
  readonly id = 'custom-openai-compatible' as const;
  state: EngineState = 'closed';
  heardMs = 0;
  closed = false;
  async open(): Promise<void> { this.state = 'open'; }
  push(b: Buffer): void { this.heardMs += b.length / 32; }
  async flush(): Promise<void> { this.emit('final', { kind: 'final', text: 'words', confidence: 1, language: 'en', duration_ms: 1 }); }
  async close(): Promise<void> { this.state = 'closed'; this.closed = true; }
}
async function recording() {
  const engine = new HearingEngine();
  const billed: number[] = [];
  const frames: { event: string; payload: Record<string, unknown> }[] = [];
  const bridge = new SttSessionBridge({
    build: (session: AudioSession) => ({ orchestrator: new SttEngineOrchestrator(session, () => engine, { engineFlushTimeoutMs: 200 }), isByok: false, gated: false }),
    emitter: { emit: (event, payload) => { frames.push({ event, payload: payload as Record<string, unknown> }); } },
    userId: 'u', mode: 'realtime', sourceLang: 'en',
    onComplete: (ms: number) => { billed.push(ms); },
  });
  await new Promise((r) => setTimeout(r, 5));
  const say = (from: number, to: number, piece?: string): void => { for (let s = from; s < to; s += 1) bridge.pushChunk(s, piece ?? P[s]!, s * 200); };
  const receipt = (): unknown[] => { const f = frames.find((x) => x.event === 'stt:final')!.payload; return [f.fed_frames, f.drops]; };
  return { bridge, engine, billed, say, receipt };
}

/** What stray writes could leave behind, from the first thing a decoder keeps (below that
 *  are the module's own tables and its stack) to the end of its memory. With either of
 *  these, giving the memory back inside the instance would trap; checked below.
 *  NOT COVERED, and not coverable here: some damage makes libopus loop for ever (zeroes over
 *  most of its state do; so did 20 changed bytes in 2 of 40 tries), and a loop inside the library
 *  holds the whole process, whoever owns the instance. Only a thread of its own would
 *  contain that. No packet is known to cause any damage at all. */
const KEPT_FROM = 1_110_240;
const DAMAGE: Record<string, (memory: Uint8Array) => void> = {
  'one value everywhere': (m) => { m.fill(0x7e, KEPT_FROM); },
  'noise': (m) => { let s = 6; for (let i = KEPT_FROM; i < m.length; i += 1) { s = (s * 1_103_515_245 + 12_345) % 2_147_483_648; m[i] = s >> 8; } },
};

describe('a decoder whose memory is damaged', () => {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    it(`${name}: the recording ends all the same, charged for what was heard, and the others do not notice`, async () => {
      const made = watchInstances();
      const [ends, gone, other] = [await recording(), await recording(), await recording()];
      for (const r of [ends, gone, other]) r.say(0, 5);
      expect(made).toHaveLength(3); // one each
      damage(new Uint8Array(made[0]!.g.buffer));
      damage(new Uint8Array(made[1]!.g.buffer));

      for (const r of [ends, gone, other]) r.say(5, 7);
      expect(other.engine.heardMs).toBe(1_400);
      expect([ends.engine.heardMs, gone.engine.heardMs]).toEqual([1_000, 1_000]);
      ends.say(7, 8, RAW); // the same recording still takes PCM

      gone.bridge.dispose(); // the phone went away
      await ends.bridge.finish(); // the finger came off
      ends.bridge.dispose();
      await other.bridge.finish();
      other.bridge.dispose();
      await new Promise((r) => setTimeout(r, 20));
      expect([gone.billed, ends.billed, other.billed]).toEqual([[1_000], [1_200], [1_400]]);
      expect([gone.engine.closed, ends.engine.closed, other.engine.closed]).toEqual([true, true, true]);
      expect([ends.receipt(), other.receipt()]).toEqual([[6, 2], [7, 0]]);

      // The next recording gets a new decoder, and clients are still told.
      const next = await recording();
      next.say(0, 5);
      expect(next.engine.heardMs).toBe(1_000);
      expect(opusCodecReady()).toBe(true);
      next.bridge.dispose();
    });
  }
});

describe('damage that nobody noticed before the end', () => {
  for (const [name, damage] of Object.entries(DAMAGE)) {
    it(`${name}: let go or cut off, the recording ends and is charged`, async () => {
      let decoder = 0;
      const made = watchInstances((e) => ({ ...e, m: (d) => { decoder = d; return e.m(d); } }));
      const [ends, gone] = [await recording(), await recording()];
      ends.say(0, 5);
      gone.say(0, 5);
      for (const e of made) damage(new Uint8Array(e.g.buffer));
      gone.bridge.dispose();
      await ends.bridge.finish();
      ends.bridge.dispose();
      await new Promise((r) => setTimeout(r, 20));
      expect([gone.billed, ends.billed, gone.engine.closed, ends.engine.closed]).toEqual([[1_000], [1_000], true, true]);
      expect(ends.receipt()).toEqual([5, 0]);
      expect(() => made[0]!.r(decoder)).toThrow(); // positive control: the damage is of the kind that matters
    });
  }
});

describe('what libopus answers', () => {
  /** An intake whose decoder answers the [at]-th packet with [answer]. */
  function answering(answer: number, at: number): OpusIntake {
    let n = 0;
    watchInstances((e) => ({ ...e, q: (...a: number[]) => { n += 1; return n === at ? answer : e.q(...a); } }));
    return new OpusIntake();
  }
  const heard = (intake: OpusIntake): boolean[] => P.slice(0, 5).map((p, seq) => intake.toPcm(seq, p) !== null);

  it('"invalid packet" costs that piece and no other', () => {
    expect(heard(answering(INVALID_PACKET, 15))).toEqual([true, false, true, true, true]);
  });

  it('an answer that is not about the packet: this recording decodes no more, although the library works again', () => {
    expect(heard(answering(INTERNAL_ERROR, 15))).toEqual([true, false, false, false, false]);
    expect(heard(answering(160, 15))).toEqual([true, false, false, false, false]); // half a packet of sound
    Wasm.Instance = RealInstance;
    expect(heard(new OpusIntake())).toEqual([true, true, true, true, true]);
    expect(opusCodecReady()).toBe(true);
  });

  it('a reset that fails is the decoder failing', () => {
    watchInstances((e) => ({ ...e, m: () => INTERNAL_ERROR }));
    expect(heard(new OpusIntake())).toEqual([false, false, false, false, false]);
  });
});

describe('the memory of a decoder', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  /** How many of [refs] can still be reached, after giving the collector its chances. */
  async function reachable(refs: WeakRef<object>[]): Promise<number> {
    for (let i = 0; i < 20 && refs.some((r) => r.deref() !== undefined); i += 1) { await new Promise((r) => setTimeout(r, 5)); gc(); }
    return refs.filter((r) => r.deref() !== undefined).length;
  }

  it('goes with its recording, even while the recording itself is still referred to', async () => {
    const refs: WeakRef<object>[] = [];
    Wasm.Instance = function Watched(m: object, i: object) {
      const made = new RealInstance(m, i);
      refs.push(new WeakRef(made.exports.g));
      return made;
    } as unknown as typeof RealInstance;
    const finished = await recording();
    const running = await recording();
    finished.say(0, 3);
    running.say(0, 3);
    finished.bridge.dispose();
    expect(refs).toHaveLength(2);
    expect(await reachable([refs[0]!])).toBe(0);
    expect(await reachable([refs[1]!])).toBe(1); // positive control: the other one is in use
    running.say(3, 4);
    expect([finished.engine.heardMs, running.engine.heardMs]).toEqual([600, 800]);
    running.bridge.dispose();
    expect(await reachable(refs)).toBe(0);
  }, 30_000);
});

describe('the bytes in the tree', () => {
  it('are the ones that were read and tested, and say where they came from', () => {
    const bytes = Buffer.from(LIBOPUS_WASM.hex, 'hex');
    expect(bytes.length).toBe(LIBOPUS_WASM.bytes);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(LIBOPUS_WASM.sha256);
    // Written down a second time, so that bytes and note cannot be changed together unseen.
    expect(LIBOPUS_WASM.sha256).toBe('6598556c6fb523e7059400c679337af2a958318528b324680e9311337ec2bd29');
    expect([LIBOPUS_WASM.package, LIBOPUS_WASM.source]).toEqual(['libopus-wasm@0.5.2', 'https://registry.npmjs.org/libopus-wasm/-/libopus-wasm-0.5.2.tgz']);
  });
});

describe('no decoder', () => {
  it('none can be made: the piece is a drop, and clients are no longer told', async () => { // last: it stays off in this process
    expect(newOpusDecoder()).not.toBeNull();
    Wasm.Instance = function Refuses() { throw new RangeError('out of memory'); } as unknown as typeof RealInstance;
    const r = await recording();
    r.say(0, 2);
    r.say(2, 3, RAW);
    expect(opusCodecReady()).toBe(false);
    Wasm.Instance = RealInstance;
    r.say(3, 4); // and it is not tried again for every piece
    await r.bridge.finish();
    r.bridge.dispose();
    expect([r.billed, r.receipt()]).toEqual([[200], [1, 3]]);
  });
});
