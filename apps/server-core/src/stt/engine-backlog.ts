// SPEC-REF:
//   docs/rebuild/04-PROTOCOL-SPEC.md `stt:interim` row (card RC-2, additive `acked_audio_ms`)
//   docs/rebuild/06-STT-ENGINE-LAYER.md §3 (card RC-2, network flush cap scales with backlog)
//   docs/strategy/2026-09-24-cr12e-defects-root-cause.md §1.5 / §1.6 / §5 RC-2
//
// Card RC-2 — the two facts the relay needs to say how far behind the vendor is,
// in one place, so the flush cap and the wire field read the same numbers.
//
// BACKLOG. Audio this leg was handed minus what the vendor reports processed
// (`SttEngine.ackedAudioMs`), both in the leg's own fed-audio clock. Null when
// the engine reports nothing: an unknown backlog is not a zero backlog, and the
// callers keep their pre-RC-2 behaviour on null.
//
// RECEIVED END. The end of the latest audio this recording has received, in the
// SENDER's clock (`audio:chunk.ts_ms` plus the chunk's own length). The phone's
// recovery feed stamps chunks with ms from the start of the range it is
// re-sending (`ptt_backfill.dart` `feedBackfillBlock`), so this is directly
// comparable with what it has sent.
//
// THE WIRE FIELD is `received end - backlog`. The phone subtracts it from its
// own sent end and gets exactly: audio still in transit or unread on this relay,
// plus the vendor's backlog. That is the quantity a paced feed must bound, and
// the reason it is a single position and not a backlog: a backlog alone cannot
// see the socket queue between the phone and us, which on CR-12-E held most of
// a 428 s recording within 4.3 s.
//
// ⚠️ It is NOT a promise about individual chunks. Silence the VAD gate withheld
// was never sent to the vendor and costs it nothing, so it counts as settled.

import { PCM_BYTES_PER_MS } from './tuning-env';

/** Unprocessed audio on the current leg, in ms; null = the engine reports no processed position. */
export function engineBacklogMs(engine: { readonly ackedAudioMs?: number } | null, legFedBytes: number): number | null {
  const acked = engine?.ackedAudioMs;
  if (typeof acked !== 'number' || !Number.isFinite(acked)) return null;
  return Math.max(0, legFedBytes / PCM_BYTES_PER_MS - acked);
}

/** The end of the latest audio received for one recording, in the sender's clock.
 *  One per orchestrator, which is one per `audio:start`, so it never needs a reset. */
export class ReceivedAudioEnd {
  private endMs: number | null = null;

  /** One chunk this recording took in (called for 'fed' intake only). */
  note(tsMs: number, bytes: number): void {
    if (!Number.isFinite(tsMs)) return;
    const end = tsMs + bytes / PCM_BYTES_PER_MS;
    if (this.endMs === null || end > this.endMs) this.endMs = end;
  }

  /** `{ acked_audio_ms }` for an `stt:interim`, or `{}` when either half is unknown. */
  wireField(backlogMs: number | null): { acked_audio_ms?: number } {
    if (this.endMs === null || backlogMs === null) return {};
    return { acked_audio_ms: Math.max(0, Math.round(this.endMs - backlogMs)) };
  }
}

/**
 * card RC-U (CR-12-E rerun-3 root cause §5, MAIN ruling 7) — the backlog above which two cut mechanisms
 * pause: the word-gap arm (its inputs, the hypothesis' last word and the processed position, are not to
 * be trusted while the vendor catches up — §5.1-3, a 600 ms pause read as ≥3 s) and the TIMED leg
 * rotation (break-before-make: every rotation re-feeds the next leg what the old one spent flushing, so a
 * backlog is MOVED from leg to leg instead of drained — §5.1, measured flush 18.6 → 14.0 → 29.6 s and the
 * next replay ≈ the previous flush each time). The gate's silence hang-up, the sentence and pause arms,
 * the overdue arm, the vendor-session ceiling (N1-B4) and the NR-60 decode budget are untouched.
 * 5 s is the card's number: the replay window, i.e. the audio a rotation re-feeds on a healthy leg.
 * ⚠️ 更正（NR-474，2026-12-29）: the word-gap arm no longer reads this number, see {@link VendorCatchUp}; the rotation does.
 */
export const BACKLOG_HOLDS_CUT_ARMS_MS = 5_000;

/** card RC-U — [backlogMs] from {@link engineBacklogMs}; null (the engine reports nothing) never holds. */
export function backlogHoldsCutArms(backlogMs: number | null): boolean {
  return backlogMs !== null && backlogMs > BACKLOG_HOLDS_CUT_ARMS_MS;
}

/**
 * card NR-474 — the word-gap arm asks for more than RC-U's 5 s. It fires on a pause the vendor has worked through
 * and cuts at the LIVE edge, so whatever the vendor has not answered yet lies between the pause and the cut. In step
 * that is nothing much; while it works through a replay (a connection was replaced) or a burst (the uplink stalled and
 * let go) it is seconds of speech: the cut fell inside a word, each connection got part of it and neither wrote it,
 * and nobody was told. So the arm is held from {@link CATCH_UP_STARTS_MS} behind until {@link CATCH_UP_ENDS_MS}
 * and the next word.
 *
 * In step the vendor is at most ~1.7 s behind: we lead it by 0.2–0.5 s and its frames come at most 1.2 s apart
 * (MEASURED 2026-09-24, book 06 §2 RC-4 block), so a recording in which nothing went wrong never starts this.
 * Two numbers and not one: at a single 2 s the arm is free again with up to 2 s of speech still unanswered.
 * A vendor that never gets back in step leaves the row to the gate's pause, the hang-up and the overdue arm (90 / 120 s).
 */
export const CATCH_UP_STARTS_MS = 2_000;
export const CATCH_UP_ENDS_MS = 1_000;

/** The same word when its end moves by no more than this: a word that is not final yet is still being placed. */
const SAME_WORD_MS = 500;

/** card NR-474 — asked once per chunk; one per orchestrator. An unknown backlog never holds. */
export class VendorCatchUp {
  private behind = false;
  /** The last word when it was back in step. The pause after THAT word is not cut on: somebody may be speaking again
   *  in what is still unanswered, and it began before there was a live edge to measure it against. */
  private wordThen: number | null = null;

  /** [lastWordEndMs]: `hypothesis_last_word_ms` of the live leg, null when it has none. */
  holdsWordGap(backlogMs: number | null, lastWordEndMs: number | null): boolean {
    const was = this.behind;
    this.behind = backlogMs !== null && backlogMs > (was ? CATCH_UP_ENDS_MS : CATCH_UP_STARTS_MS);
    if (was || this.behind) this.wordThen = lastWordEndMs ?? this.wordThen;
    else if (lastWordEndMs !== null && this.wordThen !== null && Math.abs(lastWordEndMs - this.wordThen) > SAME_WORD_MS) this.wordThen = null;
    return this.behind || this.wordThen !== null;
  }
}
