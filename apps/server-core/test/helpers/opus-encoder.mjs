// What a phone does to its sound before it sends it compressed (docs/rebuild/
// 04-PROTOCOL-SPEC.md §3.3-f), for tests: the encoder of the same libopus build whose
// decoder the relay carries. Plain JavaScript because golden G36 and the desktop's bundle
// check (apps/desktop/scripts/check-staged-opus.mjs) use it too.

import { LIBOPUS_WASM } from '../../src/stt/audio/vendor/libopus-wasm.mjs';

const PACKET = 320; // samples in 20 ms at 16 kHz
const MAX_BYTES = 1276;
const VOIP = 2048;
const SET = { bitrate: 4002, vbr: 4006, complexity: 4010, constrained: 4020, signal: 4024 };
const VOICE = 3001;
let compiled;

/** @returns {(pcm: Int16Array) => Uint8Array} one 20 ms packet for each 320 samples */
export function newOpusEncoder(bitrate = 48_000) {
  compiled ??= new WebAssembly.Module(Buffer.from(LIBOPUS_WASM.hex, 'hex'));
  const none = () => 0;
  const lib = new WebAssembly.Instance(compiled, { a: { a: none, b: none, c: none, d: none, e: none, f: () => { throw new Error('abort'); } } }).exports;
  const pcmAt = lib.w(PACKET * 2);
  const outAt = lib.w(MAX_BYTES);
  const encoder = lib.A(16_000, 1, VOIP, lib.w(4));
  for (const [what, value] of [[SET.bitrate, bitrate], [SET.vbr, 1], [SET.constrained, 1], [SET.signal, VOICE], [SET.complexity, 5]]) {
    if (lib.i(encoder, what, value) !== 0) throw new Error(`the encoder refused setting ${what}`);
  }
  return (pcm) => {
    if (pcm.length !== PACKET) throw new Error('a packet is 320 samples');
    new Int16Array(lib.g.buffer).set(pcm, pcmAt >> 1);
    const bytes = lib.B(encoder, pcmAt, PACKET, outAt, MAX_BYTES);
    if (bytes <= 0) throw new Error(`the encoder answered ${bytes}`);
    return new Uint8Array(lib.g.buffer.slice(outAt, outAt + bytes));
  };
}

/** Packets as they travel: each with its length in front, the whole in base64. */
export function packOpus(packets) {
  return Buffer.concat(packets.map((p) => Buffer.concat([Buffer.from([p.length >> 8, p.length & 255]), p]))).toString('base64');
}

/** The pieces a phone would send for [pcm]; the last packet is filled up with silence. */
export function opusPieces(encode, pcm, samplesPerPiece = 3_200) {
  const pieces = [];
  for (let at = 0; at < pcm.length; at += samplesPerPiece) {
    const part = pcm.subarray(at, at + samplesPerPiece);
    const packets = [];
    for (let k = 0; k < part.length; k += PACKET) {
      const frame = new Int16Array(PACKET);
      frame.set(part.subarray(k, k + PACKET));
      packets.push(encode(frame));
    }
    pieces.push({ opus_b64: packOpus(packets), samples: part.length });
  }
  return pieces;
}
