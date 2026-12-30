// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.3-f (the compressed `audio:chunk`, its limits, and
//     what happens after a gap or a bad piece)
//   ./opus-codec.ts (the decoder and who owns it)
//   ../../engine/stt-session.ts `pushChunk` (the ONE caller)
//
// Turns a compressed piece of speech into the PCM it stands for, at the place where a
// base64 PCM piece is decoded. Everything behind that place (byte-counted duration,
// billing, the coverage receipt, the retention ring, the voice gate, the engines) sees
// the same kind of buffer, of the same length, whichever way it travelled.
//
// `null` means "taken off the wire, went nowhere": the caller counts it as a drop, which
// the phone reads on the receipt before it deletes its own copy of the audio.

import { AUDIO_OPUS_SAMPLES_PER_PACKET } from '@flowmic/protocol';
import { log } from '../../log';
import { errorPlace } from '../../obs/no-text';
import { MAX_OPUS_PACKET_BYTES, newOpusDecoder, type OpusDecoder } from './opus-codec';

/** A few bytes can stand for a second of sound, so the size of the message no longer
 *  bounds how much audio a client can hand us. These do. PCM on a 7 Mbit/s uplink
 *  already arrives at about 20 times real time; the allowance on top covers a replay of
 *  the phone's 30 s buffer several times over. A recovery feed is paced far below this.
 *  Counted in packets handed to the decoder, because that is the work; `samples` is only
 *  what the sender says. */
const MAX_TIMES_REAL_TIME = 20;
const HEAD_START_MS = 120_000;
const PACKET_MS = 20;

/** Why a piece was not decoded; logged once per recording and reason, never shown. */
type Refusal = 'layout' | 'packet' | 'too_much' | 'no_decoder';

/** Is this one 20 ms mono frame, going by the packet's own first byte (RFC 6716 §3.1)?
 *  Checked before decoding, so the length of the output is known in advance. */
function isOne20msMonoFrame(toc: number): boolean {
  if ((toc & 0b111) !== 0) return false; // stereo, or more than one frame
  const config = toc >> 3;
  if (config < 12) return config % 4 === 1; // SILK: 10, 20, 40, 60 ms
  if (config < 16) return config % 2 === 1; // hybrid: 10, 20 ms
  return config % 4 === 3;                  // CELT: 2.5, 5, 10, 20 ms
}

/** Split `[length:2][packet]…`; null when it is not exactly `count` such packets. */
export function splitOpusPackets(body: Buffer, count: number): Buffer[] | null {
  const packets: Buffer[] = [];
  let at = 0;
  while (at < body.length) {
    if (packets.length === count || at + 2 > body.length) return null;
    const length = body.readUInt16BE(at);
    const packet = body.subarray(at + 2, at + 2 + length);
    if (length === 0 || length > MAX_OPUS_PACKET_BYTES || packet.length !== length || !isOne20msMonoFrame(packet[0]!)) return null;
    packets.push(packet);
    at += 2 + length;
  }
  return packets.length === count ? packets : null;
}

/** One `audio:chunk`'s sound as the schema hands it over: base64 PCM, or Opus. */
export type AudioPiece = string | { opus_b64: string; samples: number };

export class OpusIntake {
  private decoder: OpusDecoder | null = null;
  /** This recording gets no (further) decoder: it broke, or none could be made. */
  private without = false;
  /** The piece the decoder's memory ends at; null = its memory is not to be used. */
  private lastSeq: number | null = null;
  private firstAt: number | null = null;
  private decodedMs = 0;
  private closed = false;
  private readonly refused = new Set<Refusal>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The PCM of one piece, or null when there is none to be had. */
  toPcm(seq: number, piece: AudioPiece): Buffer | null {
    return typeof piece === 'string' ? Buffer.from(piece, 'base64') : this.decode(seq, piece);
  }

  private decode(seq: number, piece: { opus_b64: string; samples: number }): Buffer | null {
    if (this.closed) return null;
    const packets = splitOpusPackets(Buffer.from(piece.opus_b64, 'base64'), Math.ceil(piece.samples / AUDIO_OPUS_SAMPLES_PER_PACKET));
    if (packets === null) return this.refuse('layout');
    const t = this.now();
    this.firstAt ??= t;
    const ms = packets.length * PACKET_MS;
    if (this.decodedMs + ms > HEAD_START_MS + (t - this.firstAt) * MAX_TIMES_REAL_TIME) return this.refuse('too_much');
    if (this.decoder === null && !this.without) {
      this.decoder = newOpusDecoder();
      this.without = this.decoder === null;
    }
    if (this.decoder === null) return this.refuse('no_decoder');
    this.decodedMs += ms;
    try {
      if (this.lastSeq === null || seq !== this.lastSeq + 1) this.decoder.reset();
      const pcm = Buffer.allocUnsafe(packets.length * AUDIO_OPUS_SAMPLES_PER_PACKET * 2);
      let at = 0;
      for (const packet of packets) {
        const sound = this.decoder.decode(packet);
        if (sound === null) return this.refuse('packet');
        for (const sample of sound) at = pcm.writeInt16LE(sample, at);
      }
      this.lastSeq = seq;
      return pcm.subarray(0, piece.samples * 2);
    } catch (err) {
      // Not about the packet: this recording's decoder is broken. The recording goes on
      // without one; what the phone still sends compressed is counted as dropped, and it
      // sends that again as PCM (08 §3, rule 7). Other recordings have their own.
      this.decoder = null;
      this.without = true;
      log.error('the opus decoder of one recording failed', { error: errorPlace(err) });
      return this.refuse('no_decoder');
    }
  }

  /** The recording is over: let the decoder's memory go, and refuse later pieces. Calls
   *  nothing inside the decoder, so a broken one cannot keep a recording from ending. */
  close(): void {
    this.closed = true;
    this.decoder = null;
  }

  private refuse(why: Refusal): null {
    this.lastSeq = null;
    if (!this.refused.has(why)) {
      this.refused.add(why);
      log.warn('compressed audio piece not used', { why });
    }
    return null;
  }
}
