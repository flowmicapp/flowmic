// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md §3.3 (`audio:chunk`), §3.3-f (the compressed form),
//     §3.3-a (c) / (c′) (how the two ends agree that it may be used)
//   docs/strategy/2026-12-28-audio-compression-design.md (why, and what was measured)
//
// One 200 ms piece of speech, in one of two spellings. The PCM spelling is the only
// one any published client sends and is unchanged; the Opus spelling is additive.

import { z } from 'zod';
import { NonEmpty } from './protocol-primitives';

/** The one name for "compressed `audio:chunk`", in both directions: a client that can
 *  send it says so in `client_caps`, and only such a client is told in the ack's
 *  `capabilities` that this server reads it. A client that hears nothing sends PCM. */
export const CAPABILITY_AUDIO_CHUNK_OPUS = 'audio.chunk_opus';

/** 16 kHz mono, one packet = 20 ms = 320 samples. */
export const AUDIO_OPUS_SAMPLES_PER_PACKET = 320;
/** The most audio one compressed chunk may stand for: 1 s. Normal is 3200 (200 ms). */
export const AUDIO_OPUS_MAX_SAMPLES = 16_000;
/** The longest `opus_b64`: 32,000 bytes, what one second of PCM weighs. Speech at the
 *  rate the design picks is about a sixth of that; the cap only bounds what a hostile
 *  sender can make the server look at. */
export const AUDIO_OPUS_MAX_B64_CHARS = 42_668;

const AudioChunkPcmSchema = z.object({ seq: z.number().int().nonnegative(), data_b64: NonEmpty, ts_ms: z.number().int() });
const AudioChunkOpusSchema = z.object({
  seq: z.number().int().nonnegative(),
  ts_ms: z.number().int(),
  /** Base64 of the packets, each behind its length as two bytes, high byte first. */
  opus_b64: NonEmpty.max(AUDIO_OPUS_MAX_B64_CHARS),
  /** Samples this chunk stands for; the decoded audio is cut to exactly this many. */
  samples: z.number().int().min(1).max(AUDIO_OPUS_MAX_SAMPLES),
});

/** PCM FIRST, on purpose: a frame that carries a valid `data_b64` is read exactly as it
 *  was before the second arm existed, whatever else is in it. A server without the
 *  second arm refuses a compressed frame whole (no `data_b64`) instead of feeding
 *  compressed bytes to a recogniser as if they were sound. */
export const AudioChunkSchema = z.union([AudioChunkPcmSchema, AudioChunkOpusSchema]);
export type AudioChunkOpus = z.infer<typeof AudioChunkOpusSchema>;
