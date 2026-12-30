// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.3-f (the switch; what a compressed `audio:chunk`
//     may contain, and what a broken packet, a broken decoder and a missing one each mean)
//   docs/strategy/2026-12-28-audio-compression-design.md §4 (why these bytes, why our loader)
//
// The Opus decoder: libopus built to WebAssembly (./vendor/libopus-wasm.mjs), inside the
// bundle, so the desktop's bundled server needs nothing per platform.
//
// COMPILED ONCE, ONE INSTANCE PER RECORDING. An instance has a memory of its own, so a
// decoder that breaks takes nothing with it but its own recording. It costs 0.1 MB and,
// inside a relay, about 20 ms of processor time a recording (the independent reviewer,
// 2026-12-28, 400 short recordings on one machine): making it is about 3 ms, but each counts
// as 17 MB to the garbage collector, so about every third one starts a full collection.
// To be measured again before a phone that sends compressed sound is released. There is nothing to give back at
// the end: the memory goes when the last reference to the decoder does, and no call into
// an instance that may be broken stands between a recording and its end.

import { AUDIO_OPUS_SAMPLES_PER_PACKET } from '@flowmic/protocol';
import { log } from '../../log';
import { errorPlace } from '../../obs/no-text';
import { LIBOPUS_WASM } from './vendor/libopus-wasm.mjs';

/** libopus never writes a longer packet for one 20 ms frame (RFC 6716 §3.4, R2). */
export const MAX_OPUS_PACKET_BYTES = 1275 + 1;
/** opus_defines.h OPUS_INVALID_PACKET: the one answer that is about the packet. */
const INVALID_PACKET = -4;
const OK = 0;

/** The part of WebAssembly used here; neither lib ES2022 nor @types/node declares it. */
type Compiled = { readonly compiled: unique symbol };
const Wasm = (globalThis as unknown as { WebAssembly: {
  compile(bytes: Uint8Array): Promise<Compiled>;
  Instance: new (compiled: Compiled, imports: object) => { exports: unknown };
} }).WebAssembly;

/** What we use of the module's exports; the names are the ones its build gave them. */
interface LibopusExports {
  g: { readonly buffer: ArrayBuffer }; // its memory
  w: (bytes: number) => number; // malloc
  p: (sampleRate: number, channels: number, errorAt: number) => number; // opus_decoder_create
  q: (decoder: number, packet: number, length: number, pcm: number, samples: number, fec: number) => number; // opus_decode
  m: (decoder: number) => number; // reset
}

/** The decoder itself failed. `status` is libopus's answer, or a length it cannot give. */
class OpusDecoderFault extends Error {
  constructor(readonly status: number) { super('opus decoder fault'); }
}

export interface OpusDecoder {
  /** Forget what came before. Throws when the decoder is broken. */
  reset(): void;
  /** 20 ms of sound, or null when libopus calls the packet invalid. Throws when the
   *  decoder is broken; it must not be used again after that. */
  decode(packet: Uint8Array): Int16Array | null;
}

let wasm: Compiled | null = null;
let state: 'off' | 'ready' | 'unusable' = 'off';

function instantiate(compiled: Compiled): OpusDecoder {
  const stop = (): never => { throw new Error('libopus asked to stop'); };
  // What it may ask of us: a timer, more memory, exit, keep-alive, console, abort. It gets
  // none of them; one decoder with these buffers fits in the memory it starts with.
  const imports = { a: { a: stop, b: () => 0, c: stop, d: stop, e: () => 0, f: stop } };
  const lib = new Wasm.Instance(compiled, imports).exports as LibopusExports;
  const packetAt = lib.w(MAX_OPUS_PACKET_BYTES);
  const pcmAt = lib.w(AUDIO_OPUS_SAMPLES_PER_PACKET * 2);
  const errorAt = lib.w(4);
  const decoder = lib.p(16_000, 1, errorAt);
  if (packetAt === 0 || pcmAt === 0 || errorAt === 0 || decoder === 0) throw new Error('libopus has no memory for a decoder');
  return {
    reset() {
      const answer = lib.m(decoder);
      if (answer !== OK) throw new OpusDecoderFault(answer);
    },
    decode(packet) {
      if (packet.length > MAX_OPUS_PACKET_BYTES) return null;
      new Uint8Array(lib.g.buffer).set(packet, packetAt);
      const answer = lib.q(decoder, packetAt, packet.length, pcmAt, AUDIO_OPUS_SAMPLES_PER_PACKET, 0);
      if (answer === INVALID_PACKET) return null;
      if (answer !== AUDIO_OPUS_SAMPLES_PER_PACKET) throw new OpusDecoderFault(answer);
      return new Int16Array(lib.g.buffer.slice(pcmAt, pcmAt + AUDIO_OPUS_SAMPLES_PER_PACKET * 2));
    },
  };
}

function switchOff(err: unknown): void {
  state = 'unusable';
  wasm = null;
  log.error('opus decoder is switched off until this process restarts — clients are no longer told that compressed sound is understood', { error: errorPlace(err) });
}

/** The operator's switch for compressed sound, both halves of it: saying that it is read,
 *  and reading it. Off unless it is exactly `1` (04 §3.3-f). */
export const AUDIO_OPUS_ENV = 'FLOWMIC_AUDIO_OPUS_ENABLED';

/** Read the switch and, when it is on, compile the decoder and make one, to know that it
 *  can be done. Called by `startServer`; safe to call again. Never rejects: a server
 *  without a decoder is a server that does not say it can read compressed sound. */
export async function loadOpusCodec(env: NodeJS.ProcessEnv): Promise<void> {
  const set = env[AUDIO_OPUS_ENV] ?? '';
  if (set !== '1') {
    if (set !== '' && set !== '0') log.warn('a setting is neither 1 (on) nor 0 (off) and is taken as off', { env: AUDIO_OPUS_ENV });
    state = 'off';
    wasm = null;
    return;
  }
  if (state !== 'off') return;
  try {
    const compiled = await Wasm.compile(Buffer.from(LIBOPUS_WASM.hex, 'hex'));
    instantiate(compiled);
    if (state !== 'off') return; // two callers at once
    wasm = compiled;
    state = 'ready';
  } catch (err) {
    switchOff(err);
  }
}

/** Does this server take compressed pieces at all? False = treat one as a server that never
 *  heard of them does. Not the same question as the next: with the switch on and no decoder
 *  to be had, a piece is taken and counted as dropped. */
export function opusSwitchedOn(): boolean { return state !== 'off'; }

/** May this process say `audio.chunk_opus`? */
export function opusCodecReady(): boolean { return state === 'ready'; }

/** A decoder for one recording, or null when none can be made; then nobody is told
 *  `audio.chunk_opus` any more. */
export function newOpusDecoder(): OpusDecoder | null {
  if (wasm === null) return null;
  try {
    return instantiate(wasm);
  } catch (err) {
    switchOff(err);
    return null;
  }
}
