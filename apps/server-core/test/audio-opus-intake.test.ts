// Compressed `audio:chunk` (04 SPEC §3.3-f): what the relay makes of a piece, on its own
// and inside a recording.
//
// SPEC-REF: src/stt/audio/opus-intake.ts, src/stt/audio/opus-codec.ts,
//           src/engine/stt-session.ts `pushChunk`
//
// The recording half drives the real SttSessionBridge and reads what its engine was
// handed and what the phone was sent, because "the engine gets PCM and the clock does not
// notice" is a statement about those two places, not about the decoder.
//
// REVERSE CONTROLS (2026-12-28, each seen red, then put back):
//   - no decoder reset after a gap                    → "a gap" is red
//   - `noteBridgeDrop` left out for a null piece      → "a bad piece is counted" is red
//   - the 20 ms check of the first byte left out      → "not one 20 ms mono frame" is red
//   - the audio allowance left out                    → "too much" is red
//   - the allowance counts `samples`, not packets     → "counts what was handed to the decoder" is red
//   - compressed pieces go round the voice gate       → "with the gate" is red
//   - `subarray(0, samples * 2)` left out             → "cut to `samples`" is red
//   - `closed` never set                              → "once the recording is over" is red

import { EventEmitter } from 'node:events';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadOpusCodec, opusCodecReady } from '../src/stt/audio/opus-codec';
import { OpusIntake, splitOpusPackets } from '../src/stt/audio/opus-intake';
import { SttSessionBridge } from '../src/engine/stt-session';
import { SttEngineOrchestrator } from '../src/stt/orchestrator-core';
import type { AudioSession } from '../src/stt/audio/session';
import type { EngineState, SttEngine } from '../src/stt/engines/base';
import type { VadGate } from '../src/stt/vad-gate';
import { newOpusEncoder, opusPieces, packOpus } from './helpers/opus-encoder.mjs';

const PIECE = 3_200; // samples in 200 ms

beforeAll(async () => { await loadOpusCodec({ FLOWMIC_AUDIO_OPUS_ENABLED: '1' }); });

/** Something with the shape of a voice: a gliding tone with overtones, loud and soft. */
function voice(samples: number, from = 0): Int16Array {
  const out = new Int16Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const t = (from + i) / 16_000;
    const f = 420 + 10 * Math.sin(2 * Math.PI * 0.7 * t);
    const loud = 0.35 + 0.25 * Math.sin(2 * Math.PI * 3 * t);
    out[i] = Math.round(12_000 * loud * (Math.sin(2 * Math.PI * f * t) + 0.5 * Math.sin(4 * Math.PI * f * t) + 0.25 * Math.sin(10 * Math.PI * f * t)));
  }
  return out;
}
const i16 = (b: Buffer): Int16Array => { const o = new Int16Array(b.length / 2); for (let i = 0; i < o.length; i += 1) o[i] = b.readInt16LE(i * 2); return o; };
/** How alike two sounds are (1 = the same shape), allowing for the codec's 6.5 ms delay. */
function alike(a: Int16Array, b: Int16Array): number {
  let best = 0;
  for (let lag = 60; lag <= 140; lag += 1) {
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i + lag < b.length && i < a.length; i += 1) { ab += a[i]! * b[i + lag]!; aa += a[i]! ** 2; bb += b[i + lag]! ** 2; }
    best = Math.max(best, ab / Math.sqrt(aa * bb || 1));
  }
  return best;
}

describe('one compressed piece', () => {
  it('comes back as PCM of the same length that sounds the same', async () => {
    expect(opusCodecReady()).toBe(true);
    const said = voice(PIECE * 10);
    const intake = new OpusIntake();
    const heard = Buffer.concat(opusPieces(newOpusEncoder(24_000), said).map((p, seq) => intake.toPcm(seq, p)!));
    expect(heard.length).toBe(said.length * 2);
    expect(alike(said, i16(heard))).toBeGreaterThan(0.95);
    // the measure can tell: another sound does not pass it
    expect(alike(voice(PIECE * 10, 77_777), i16(heard))).toBeLessThan(0.8);
  });

  it('is cut to `samples`: the filling of the last packet is not counted as speech', async () => {
    const pieces = opusPieces(newOpusEncoder(24_000), voice(PIECE + 1_001));
    const intake = new OpusIntake();
    expect(pieces.map((p, seq) => intake.toPcm(seq, p)!.length)).toEqual([PIECE * 2, 1_001 * 2]);
  });

  it('PCM pieces pass through untouched, byte for byte', () => {
    const pcm = Buffer.from(voice(PIECE).buffer);
    expect(new OpusIntake().toPcm(0, pcm.toString('base64'))!.equals(pcm)).toBe(true);
  });

  it('a gap: the piece after it is decoded as a fresh start, the same whatever came before', async () => {
    const p = opusPieces(newOpusEncoder(24_000), voice(PIECE * 6));
    const fresh = new OpusIntake().toPcm(4, p[4]!)!;
    const afterGap = new OpusIntake();
    for (const seq of [0, 1, 2]) afterGap.toPcm(seq, p[seq]!);
    expect(afterGap.toPcm(4, p[4]!)!.equals(fresh)).toBe(true);
    // a PCM piece in between has taken a number, so it is a gap too
    const mixed = new OpusIntake();
    for (const seq of [0, 1, 2]) mixed.toPcm(seq, p[seq]!);
    mixed.toPcm(3, Buffer.alloc(PIECE * 2).toString('base64'));
    expect(mixed.toPcm(4, p[4]!)!.equals(fresh)).toBe(true);
    // positive control: without a gap the decoder does remember
    const running = new OpusIntake();
    for (const seq of [0, 1, 2, 3]) running.toPcm(seq, p[seq]!);
    expect(running.toPcm(4, p[4]!)!.equals(fresh)).toBe(false);
  });

  it('refuses what is not what it says it is', async () => {
    const good = opusPieces(newOpusEncoder(24_000), voice(PIECE))[0]!;
    const body = Buffer.from(good.opus_b64, 'base64');
    const intake = new OpusIntake();
    const no = (opus_b64: string, samples: number) => expect(intake.toPcm(0, { opus_b64, samples })).toBeNull();
    no(good.opus_b64, PIECE + 1); // one packet short
    no(good.opus_b64, PIECE - 320); // one packet too many
    no(body.subarray(0, body.length - 1).toString('base64'), PIECE); // cut off
    no(Buffer.from([0, 0]).toString('base64'), 320); // an empty packet
    no(Buffer.from([255, 255, 1]).toString('base64'), 320); // a length with nothing behind it
    no('!!!!', 320); // not base64 at all
    expect(intake.toPcm(0, good)).not.toBeNull();
  });

  it('refuses a packet that is not one 20 ms mono frame, before decoding it', () => {
    const one = (toc: number) => splitOpusPackets(Buffer.from([0, 3, toc, 1, 2]), 1);
    expect(one((9 << 3) | 0)).not.toBeNull(); // SILK wideband, 20 ms
    expect(one((23 << 3) | 0)).not.toBeNull(); // CELT wideband, 20 ms
    expect(one((11 << 3) | 0)).toBeNull(); // 60 ms
    expect(one((8 << 3) | 0)).toBeNull(); // 10 ms
    expect(one((9 << 3) | 4)).toBeNull(); // stereo
    expect(one((9 << 3) | 3)).toBeNull(); // many frames in one packet
  });

  it('refuses too much: a few bytes cannot be made to stand for hours', async () => {
    // One second a piece, the longest there is, sent without waiting.
    const encode = newOpusEncoder();
    const second = { opus_b64: packOpus(Array.from({ length: 50 }, () => encode(new Int16Array(320)))), samples: 16_000 };
    let t = 1_000;
    const intake = new OpusIntake(() => t);
    let taken = 0;
    for (let seq = 0; seq < 400; seq += 1) if (intake.toPcm(seq, second) !== null) taken += 1;
    expect(taken).toBe(120);
    // time passes, and the allowance with it: 20 s of sound for every second
    t += 1_000;
    for (let seq = 400; seq < 500; seq += 1) if (intake.toPcm(seq, second) !== null) taken += 1;
    expect(taken).toBe(140);
  });

  it('is refused once the recording is over', async () => {
    const good = opusPieces(newOpusEncoder(24_000), voice(PIECE))[0]!;
    const intake = new OpusIntake();
    expect(intake.toPcm(0, good)).not.toBeNull();
    intake.close(); intake.close();
    expect(intake.toPcm(1, good)).toBeNull();
  });

  it('counts what was handed to the decoder, not what the piece says it is', async () => {
    // One sample a piece, and still a whole packet of work: 120 s are 6,000 packets.
    const one = { ...opusPieces(newOpusEncoder(), new Int16Array(320))[0]!, samples: 1 };
    const intake = new OpusIntake(() => 0);
    let taken = 0;
    for (let seq = 0; seq < 6_500; seq += 1) if (intake.toPcm(seq, one) !== null) taken += 1;
    expect(taken).toBe(6_000);
  });

  it('ten thousand damaged pieces are decoded: always the promised length, and the decoder is as good as new after them', () => {
    const p = opusPieces(newOpusEncoder(24_000), voice(PIECE * 5));
    const undamaged = new OpusIntake().toPcm(0, p[0]!)!;
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    // The lengths and the first byte of each packet stay as they are, so that every piece
    // gets past the layout check and into the decoder.
    const damage = (piece: { opus_b64: string }): string => {
      const body = Buffer.from(piece.opus_b64, 'base64');
      const inside: number[] = [];
      for (let at = 0; at < body.length;) { const n = body.readUInt16BE(at); for (let k = 1; k < n; k += 1) inside.push(at + 2 + k); at += 2 + n; }
      for (let k = rnd(6) + 1; k > 0; k -= 1) body[inside[rnd(inside.length)]!]! ^= 1 + rnd(255);
      return body.toString('base64');
    };
    let ms = 0;
    const intake = new OpusIntake(() => ms); // one decoder takes all of it
    let decoded = 0;
    for (let n = 0; n < 10_000; n += 1, ms += 200) {
      const out = intake.toPcm(n, { opus_b64: damage(p[rnd(5)]!), samples: PIECE });
      if (out !== null && out.length === PIECE * 2) decoded += 1;
    }
    expect(decoded).toBe(10_000);
    // Positive control, and the point: after a gap it gives exactly what a new one gives.
    expect(intake.toPcm(20_000, p[0]!)!.equals(undamaged)).toBe(true);
    expect(intake.toPcm(20_001, p[0]!)!.equals(undamaged)).toBe(false); // and it does remember what it just heard
  }, 60_000);
});

class HearingEngine extends EventEmitter implements SttEngine {
  readonly id = 'custom-openai-compatible' as const;
  state: EngineState = 'closed';
  readonly heard: Buffer[] = [];
  async open(): Promise<void> { this.state = 'open'; }
  push(b: Buffer): void { this.heard.push(Buffer.from(b)); }
  async flush(): Promise<void> { this.emit('final', { kind: 'final', text: 'words', confidence: 1, language: 'en', duration_ms: 1 }); }
  async close(): Promise<void> { this.state = 'closed'; }
}

describe('a recording of compressed pieces', () => {
  async function record(pieces: (string | { opus_b64: string; samples: number })[], gated = false) {
    const engine = new HearingEngine();
    const frames: { event: string; payload: Record<string, unknown> }[] = [];
    const billed: number[] = [];
    const bridge = new SttSessionBridge({
      // As engine-factory.ts wires it: an engine that is paid for by connection time hears
      // only what the voice gate lets through.
      build: (session: AudioSession, _l: string, _u: string, vad?: VadGate) => ({
        orchestrator: new SttEngineOrchestrator(session, () => engine, { engineFlushTimeoutMs: 200, ...(gated ? { shouldFeedEngine: () => vad!.admitChunk } : {}) }),
        isByok: false, gated,
      }),
      emitter: { emit: (event, payload) => { frames.push({ event, payload: payload as Record<string, unknown> }); } },
      userId: 'u', mode: 'realtime', sourceLang: 'en', levelIntervalMs: 0,
      onComplete: (ms: number) => { billed.push(ms); },
    });
    await new Promise((r) => setTimeout(r, 5));
    pieces.forEach((p, seq) => bridge.pushChunk(seq, p, seq * 200));
    await bridge.finish();
    bridge.dispose();
    const final = frames.find((f) => f.event === 'stt:final')!.payload;
    return { heard: Buffer.concat(engine.heard), billed, final };
  }

  const rawPieces = (said: Int16Array): string[] => {
    const out: string[] = [];
    for (let at = 0; at < said.length; at += PIECE) out.push(Buffer.from(said.slice(at, at + PIECE).buffer).toString('base64'));
    return out;
  };
  /** The id is random, the other is the test's own clock. */
  const same = (f: Record<string, unknown>) => ({ ...f, utterance_id: '', duration_ms: 0 });

  it('without the gate: the engine gets PCM, and duration, bill and receipt are those of the uncompressed recording', async () => {
    const said = voice(PIECE * 9 + 800);
    const a = await record(rawPieces(said));
    const b = await record(opusPieces(newOpusEncoder(24_000), said));
    expect(a.heard.length).toBe(said.length * 2); // the uncompressed run is the measure
    expect(b.heard.length).toBe(a.heard.length);
    expect(alike(said, i16(b.heard))).toBeGreaterThan(0.95);
    expect(b.billed).toEqual(a.billed);
    expect(b.billed).toEqual([said.length / 16]);
    expect(same(b.final)).toEqual(same(a.final));
  });

  it('with the gate: charged for the decoded sound that the gate let through, which is not what the raw sound costs', async () => {
    // Speech, four seconds of faint noise that comes and goes a little, speech: the noise
    // is where the gate's decision hangs on a decibel or two.
    const said = new Int16Array(PIECE * 40);
    said.set(voice(PIECE * 10), 0);
    said.set(voice(PIECE * 10), PIECE * 30);
    let seed = 3;
    for (let i = PIECE * 10; i < PIECE * 30; i += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      const swell = 1 + 0.25 * Math.sin(i / 2_000);
      said[i] = Math.round(((seed / 2_147_483_648) * 2 - 1) * 260 * swell);
    }
    const pieces = opusPieces(newOpusEncoder(), said);
    const raw = await record(rawPieces(said), true);
    const compressed = await record(pieces, true);
    const intake = new OpusIntake();
    const decoded = await record(pieces.map((p, seq) => intake.toPcm(seq, p)!.toString('base64')), true);
    const whole = said.length / 16;
    // The gate did hold something back: these are not the numbers without it.
    expect(raw.billed[0]!).toBeLessThan(whole);
    expect(compressed.heard.length).toBeLessThan(said.length * 2);
    // Compressed costs exactly what its own decoded sound costs when it is sent raw …
    expect(compressed.heard.equals(decoded.heard)).toBe(true);
    expect(compressed.billed).toEqual(decoded.billed);
    expect(same(compressed.final)).toEqual(same(decoded.final));
    // … and never more than the engine was handed …
    expect(compressed.billed[0]!).toBeLessThanOrEqual(compressed.heard.length / 32);
    // … which is not the figure of the uncompressed recording. 04 §3.3-f says so; if this
    // ever becomes equal, that paragraph is out of date.
    expect(compressed.billed[0]!).toBeLessThan(raw.billed[0]!);
  });

  it('a bad piece is counted: the phone reads it on the receipt and keeps its copy', async () => {
    const good = opusPieces(newOpusEncoder(24_000), voice(PIECE * 4));
    const whole = await record(good);
    expect([whole.final.fed_frames, whole.final.drops]).toEqual([4, 0]);
    const damaged = await record([good[0]!, good[1]!, { opus_b64: 'AAAA', samples: PIECE }, good[3]!]);
    expect([damaged.final.fed_frames, damaged.final.drops]).toEqual([3, 1]);
    expect(damaged.billed).toEqual([600]);
  });
});
