// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑧ (LANG-MATCH)
//
// While a model on this computer writes a recording down, nothing leaves it
// until the whole text is there, and after a long wait for the model that can
// be a minute. The phone gives a recording up after 15 s without any frame
// (apps/mobile state_machine.dart `processingTimeout`), says that no transcript
// came back, and the text arrives later: whoever says it again has it twice.
//
// So the relay repeats the engine's `ready` meanwhile. It is true, every client
// already reads it as "still at it", and it is not `loading`, which the
// computer would show as "Loading model…".

import { localFlushCapMs } from './flush-final';
import type { EngineStatusPayload } from './engine-session';
import { isLocalModelEngine, type EngineSubscriber } from './orchestrator-types';
import { WHISPER_MAX_DECODE_AUDIO_MS } from './sherpa/loader-config';

export const DECODE_BEAT_MS = 5_000;

/** Longer than this without a finished piece is a decode that is not coming
 *  back: then the beat stops and the phone's own clock decides. It is the time
 *  `flush-final.ts` allows the longest piece there is. */
export const DECODE_STALL_MS = localFlushCapMs(WHISPER_MAX_DECODE_AUDIO_MS);

/** `still`: said before, nothing recovered (`stt-session.ts` reads it). */
export type StillReady = EngineStatusPayload & { still: true };

/** Starts the beat for one flush of [engine]; the return value ends it. */
export function beatWhileDecoding(engine: EngineSubscriber | null, say: (p: StillReady) => void): () => void {
  if (engine === null || !isLocalModelEngine(engine.id)) return () => {};
  let pieces = engine.piecesDecoded;
  let quietFor = 0;
  const timer = setInterval(() => {
    quietFor = engine.piecesDecoded === pieces ? quietFor + DECODE_BEAT_MS : 0;
    pieces = engine.piecesDecoded;
    if (quietFor > DECODE_STALL_MS) { clearInterval(timer); return; }
    say({ provider: engine.id, status: 'ready', still: true });
  }, DECODE_BEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
