// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §2 (RC-4 block: the confirmed text and the
//     word-gap arm; RC-5a block: the seam floor) and §3 (RC-5b block: the merge gate;
//     RC-5c block: the merge bound read off the vendor's processed position)
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2.0-d (RC-5a
//     correction: an empty leg is judged by voice, not bytes)
//   docs/strategy/2026-09-24-cr12e-defects-root-cause.md §2, §3.1, §3.2, §5
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
// Cards RC-4 / RC-5a / RC-5b needed facts about THE LEG NOW OPEN, each born empty when a leg is
// born and dying with it. They live together here so the orchestrator resets
// them in ONE call at the one site every leg is born (`spawnEngine`), instead of
// growing more fields that each have to be remembered there (`orchestrator-core.ts`
// sits near the 800-line cap, and a per-leg field forgotten at one of the four
// birth paths is exactly how RT-2's hang-up hole happened).

import type { FinalResult, InterimResult } from './engines/base';
import type { LiveLegWords } from './segment-pause';
import { mergeOverlap, mergeOverlapWithin } from './text-merge';
import { joinAtLegSeam, joinWhereTimeCut } from './leg-seam-join';

/** card STT-FAILOVER — a replay whose seam is cut by time starts this far before the last answered point. A service
 *  that hears the word at the seam whole puts it where the other one did, and writes it if the other had not yet; one
 *  that hears its second half does neither. What it writes for this stretch and was written before is left out. */
export const SEAM_LEAD_MS = 2_000;

/** How one replay into this leg is described by `replayBufferTail`. */
export interface LegReplay {
  /** `gateUnfed` — a rollover / redial / cold-open replay of `seq > mark` only.
   *  false = a LADDER reconnect re-feeding the whole window of heard audio. */
  readonly gated: boolean;
  /** `unheardVoice` BEFORE the replay: gate-accepted audio is waiting above the mark. */
  readonly voiceOwed: boolean;
  /** Bytes this replay actually handed to the leg. */
  readonly fedBytes: number;
}

export class LegFacts {
  /** [wordlessLegOwesAll] — card NR-443: asked at every reading, because the declaration it stands for is written
   *  after construction (`orchestrator-core.ts` `segmentNotTranscribedDeclared`). See {@link answeredThroughSeq}. */
  constructor(private readonly wordlessLegOwesAll: () => boolean = () => false) {}
  private finalized = '';
  private lastWordEndMs: number | null = null;
  private vendorProcMs: number | null = null;
  private unvoicedReplayBytes = 0;
  private replayedHeard = false;
  private finalSeen = false;
  /** card RC-4 overdue — this leg's vendor-final content words, and every chunk it was
   *  handed with where that chunk ENDS in the leg's fed-audio clock (`legFedBytes`). */
  private words: { start_ms: number; end_ms: number }[] = [];
  private chunks: { seq: number; endMs: number }[] = [];
  /** card RC-5c — this leg's end-of-stream answer: the vendor's processed floor
   *  (`FinalResult.audio_proc_floor_ms`), or null when none came. */
  private finishedFloorMs: number | null = null;
  /** card RC-5c — the audio this leg re-heard that the previous leg's final had
   *  covered, in THIS leg's clock (ms from its first byte). null = not measured
   *  (no vendor position, or a ladder replay) ⇒ {@link foldFinal} keeps RC-5b's rule. */
  private overlapMs: number | null = null;
  /** card RC-5c — during a replay: per seq, how many ms at the head of that chunk
   *  the previous leg's final covered. */
  private reheard: ReadonlyMap<number, number> | null = null;
  /** card RC-5c — written when a leg closes, consumed by the next replay. It
   *  describes the leg that DIED, so {@link reset} (a leg being born) leaves it. */
  private closed: ReadonlyMap<number, number> | null = null;
  /** card RC-J — how much of this leg's head is audio the leg before it had also been handed
   *  (the gated replay's overlap, `orchestrator-replay.ts` `replayIntoLeg`); for a ladder replay,
   *  which re-feeds a window of heard audio, the whole replay. 0 = the leg's audio is all its own. */
  private seamMs = 0;

  /** card STT-FAILOVER — where the words this recording has written so far end: [ms] into chunk [seq]. Survives
   *  {@link reset}: it is a fact about the recording's audio, folded in as each leg dies. null = no word yet. */
  private written: { seq: number; ms: number } | null = null;
  /** …and a leg wrote text without saying when, so {@link written} is not the whole answer: compare as text. */
  private writtenUntimed = false;
  /** What this leg wrote, for {@link rememberWritten}: null = no final yet, so its draft stands. */
  private finalEndMs: number | 'none' | 'untimed' | null = null;
  /** The draft the relay is showing for this leg, and where its last word ends. A frame that walks the draft back to a
   *  prefix of itself does not shorten it (`text-merge.ts` `mergeCumulativeDraft`), so the earlier end stands too. */
  private draft = ''; private draftEndMs: number | null = null;
  /** This leg re-hears audio up to here (its own clock) whose words are already written; null = not measured by time. */
  private skipMs: number | null = null;
  private skipping = false;
  private leadFloor: number | null = null;

  /** A new recording. */
  resetRecording(): void { this.reset(); this.leadFloor = null; this.written = null; this.writtenUntimed = false; }

  /** card STT-FAILOVER — fold the dying leg into {@link written}. */
  private rememberWritten(): void {
    const end = this.finalEndMs ?? (this.draft === '' ? 'none' : this.draftEndMs ?? 'untimed');
    if (end === 'untimed') { this.writtenUntimed = true; return; }
    if (end === 'none' || this.chunks.length === 0) return;
    let i = this.chunks.findIndex((c) => c.endMs >= end);
    if (i < 0) i = this.chunks.length - 1;
    const here = { seq: this.chunks[i]!.seq, ms: Math.min(end, this.chunks[i]!.endMs) - (i > 0 ? this.chunks[i - 1]!.endMs : 0) };
    if (this.written === null || here.seq > this.written.seq || (here.seq === this.written.seq && here.ms > this.written.ms)) this.written = here;
  }

  /** A leg is being born — every fact below belongs to the one that died. */
  reset(): void {
    this.rememberWritten(); this.finalEndMs = null; this.draft = ''; this.draftEndMs = null; this.skipMs = null; this.skipping = false; // card STT-FAILOVER
    this.seamMs = 0; // card RC-J
    this.finalized = ''; this.lastWordEndMs = null; this.vendorProcMs = null;
    this.unvoicedReplayBytes = 0; this.replayedHeard = false; this.finalSeen = false;
    this.words = []; this.chunks = [];
    this.finishedFloorMs = null; this.overlapMs = null; this.reheard = null; // RC-5c (`closed` survives on purpose)
  }

  /** card RC-4 — record what this leg's latest interim says. A field the engine
   *  left absent CLEARS the fact rather than keeping an older answer: every
   *  Soniox frame restates all three, so absence is news, not silence. */
  noteInterim(e: InterimResult): void {
    this.finalized = typeof e.finalized_text === 'string' ? e.finalized_text : '';
    this.lastWordEndMs = typeof e.hypothesis_last_word_ms === 'number' ? e.hypothesis_last_word_ms : null;
    this.vendorProcMs = typeof e.audio_proc_ms === 'number' ? e.audio_proc_ms : null;
    if (e.text.length >= this.draft.length || !this.draft.startsWith(e.text)) { this.draft = e.text; this.draftEndMs = this.lastWordEndMs; }
    if (e.finalized_word_spans) for (const w of e.finalized_word_spans) this.words.push({ start_ms: w.start_ms, end_ms: w.end_ms });
  }

  /** card RC-J — see {@link seamMs}. */
  noteSeam(ms: number): void { this.seamMs = Math.max(this.seamMs, ms); }
  get seam(): number { return this.seamMs; }

  /** card RC-4 overdue — the leg's vendor-final content words, in arrival (= time) order. */
  get finalWords(): readonly { start_ms: number; end_ms: number }[] { return this.words; }

  /** card RC-4 overdue — one chunk handed to this leg (live or replay); [endMs] is
   *  `legFedBytes / 32` right after it, i.e. where it ends in the vendor's clock. */
  noteLegChunk(seq: number, endMs: number): void {
    const startMs = this.chunks.length > 0 ? this.chunks[this.chunks.length - 1]!.endMs : 0;
    this.chunks.push({ seq, endMs });
    // card RC-5c — a replayed chunk the previous leg's final covered (wholly or its head).
    const covered = this.reheard?.get(seq);
    if (covered !== undefined && this.overlapMs !== null) this.overlapMs = Math.max(this.overlapMs, startMs + covered);
    if (this.skipping && this.written !== null && seq <= this.written.seq) this.skipMs = seq < this.written.seq ? endMs : Math.min(endMs, startMs + this.written.ms);
  }

  /**
   * card RC-5c — this leg is closing (its flush answered, or did not). Map its
   * end-of-stream floor onto the chunks it was handed: for each chunk, how many ms
   * at its head lie before the floor — audio this leg's final can cover. [cutoffMs]
   * is the overdue arm's cut (the final only keeps tokens that started before it).
   * No floor ⇒ nothing is known and the next replay measures nothing.
   */
  closeLeg(cutoffMs: number | null): void {
    const floor = this.finishedFloorMs;
    if (floor === null) { this.closed = null; return; }
    const covered = cutoffMs === null ? floor : Math.min(floor, cutoffMs);
    const m = new Map<number, number>();
    let startMs = 0;
    for (const c of this.chunks) {
      if (covered > startMs) m.set(c.seq, Math.min(c.endMs, covered) - startMs);
      startMs = c.endMs;
    }
    this.closed = m;
  }

  /** card RC-5c — a replay into this leg is about to be fed. A GATED replay after a
   *  leg that reported its floor is measured (starting from 0); a LADDER replay
   *  re-feeds heard audio with no floor to read, so it un-measures the leg. Either
   *  way the closed leg's map is spent.
   *  card STT-FAILOVER — [byTime]: the recording has changed route, so a replay the closed leg's floor does not
   *  measure is measured by {@link written} instead. */
  beginReplay(gated: boolean, byTime = false): void {
    if (byTime && this.seamCutByTime) { this.skipping = true; this.skipMs ??= 0; }
    if (!gated) this.overlapMs = null;
    else if (this.closed !== null) { this.reheard = this.closed; if (this.overlapMs === null) this.overlapMs = 0; }
    this.closed = null;
  }

  /** card STT-FAILOVER — nothing else measures this leg's seam, and every word so far has a time. */
  get seamCutByTime(): boolean { return this.closed === null && !this.writtenUntimed; }

  /** card RC-5c — the replay is fed; later chunks are live audio nobody heard. */
  endReplay(): number | null { this.leadFloor = null; this.reheard = null; this.skipping = false; return this.skipMs; }

  /** card RC-4 overdue — the replay boundary that hands the next leg the chunk
   *  containing [legMs] and everything after it: the seq just below that chunk.
   *  null when no chunk of this leg reaches past [legMs]. */
  replayBoundaryFor(legMs: number): number | null {
    const c = this.chunks.find((x) => x.endMs > legMs);
    return c === undefined ? null : c.seq - 1;
  }

  /**
   * card RC-4 — the leg's vendor-finalised prefix, which the sentence arm reads
   * AFTER `offlineAccum`. Never the draft: a finalised token 「一旦标记为 final 就永不
   * 改变」 (the adapter's §3a), a provisional one may be revised away.
   * '' for every engine that does not declare one (all but Soniox) ⇒ the
   * sentence arm reads exactly what it read before this card.
   */
  get finalizedText(): string { return this.finalized; }

  /** card RC-4 — the live input to `SegmentPauseAccount.liveWordGap`, or null. */
  liveWords(legFedMs: number): LiveLegWords | null {
    if (this.lastWordEndMs === null || this.vendorProcMs === null) return null;
    return { legFedMs, lastWordEndMs: this.lastWordEndMs, vendorProcMs: this.vendorProcMs };
  }

  /**
   * card RC-5a — one replay into this leg. A GATED replay carries gate-accepted
   * audio only when voice was owed above the mark (`unheardVoice`, HANGUP-1's own
   * invariant: set by every path that leaves accepted audio unheard, cleared only
   * by a hand-over). Otherwise it holds only chunks the gate withheld — the
   * closed-run tail a row cut now replays, and withheld chunks from the flush
   * round trip — and those bytes are not voice. A ladder replay re-feeds heard
   * audio and counts as voice (it held the words the dead leg had been given).
   */
  noteReplay(r: LegReplay): void {
    if (r.gated && !r.voiceOwed) this.unvoicedReplayBytes += r.fedBytes;
  }

  /**
   * card RC-5b — this leg is about to be replayed audio an EARLIER leg was handed,
   * so its text may restate the bank. Called BEFORE the feed, because an engine can
   * emit a final while the replay is still being pushed (the harness' mid-session
   * finals do; FunASR's 2pass-offline can) and that final must already see it.
   * The orchestrator decides it from the same facts CR-12-D's `overlapBytes` counts
   * with: a gated replay covers seqs at or below the previous leg's high-water mark
   * (`legHeardUpToSeq > lastEngineFedSeq`); a LADDER replay always does — its
   * `overlapBytes` is FORCED to 0 (`heardUpToSeq: -1`, the pause account refuses that
   * clock), yet it re-feeds heard audio by definition. Read `overlapBytes` alone and
   * every reconnect seam would print the replayed window twice.
   */
  noteHeardReplay(): void { this.replayedHeard = true; }

  /** card RC-5a — bytes of this leg that carried gate-accepted audio. Only `> 0`
   *  is asked of it (the empty-leg rule of HANGUP-2/3). */
  voicedBytes(legFedBytes: number): number { return Math.max(0, legFedBytes - this.unvoicedReplayBytes); }

  /**
   * card RC-5b — fold one engine final into the bank. The FIRST final of a leg is
   * the only one that meets a seam (the bank ends with what earlier legs said);
   * when this leg was replayed nothing already heard, the two cannot overlap and a
   * shared suffix/prefix is the speaker repeating themselves (「没有投票。投票会在」,
   * root-cause §3.2) — joined, never trimmed. Later finals of the same leg keep
   * `mergeOverlap` exactly as before (a cumulative engine restates its own finals).
   * RC-4: a final carries everything the leg had finalised, so the prefix is spent.
   *
   * ⚠️ KNOWN LIMIT (book 06 §3 RC-5b block): a leg ROTATION's overlap equals its
   * flush round trip (chunks pushed into the old leg after its end-of-stream are
   * rewound and replayed), so a Soniox rotation with any round trip still merges
   * here. Whether the old final covered those chunks is a vendor fact this card
   * does not read.
   * ⚠️ 更正（RC-5c，2026-09-24）：the paragraph above was the whole rule until RC-5c.
   * When the previous leg reported its processed floor and this leg's final carries
   * token times, the seam is merged only within the leading tokens that STARTED
   * inside the measured overlap (the same 「started before ⇒ in that final」 rule as
   * the overdue arm's `finalTextBefore`); overlap 0 is a plain join. Without either
   * fact the RC-5b rule above is unchanged (book 06 §3 RC-5c block).
   */
  foldFinal(bank: string, text: string, e?: Pick<FinalResult, 'audio_proc_floor_ms' | 'token_spans' | 'last_word_ms' | 'head_cut_ms'>): string {
    this.finalized = '';
    this.finalEndMs = text === '' ? 'none' : typeof e?.last_word_ms === 'number' ? e.last_word_ms : 'untimed';
    this.finishedFloorMs = typeof e?.audio_proc_floor_ms === 'number' ? e.audio_proc_floor_ms : null; // RC-5c: before any return
    if (text === '') return bank; // an empty final carries no words, so it does not use up the seam
    const seam = !this.finalSeen;
    this.finalSeen = true;
    if (!seam) return mergeOverlap(bank, text);
    if (this.skipMs !== null && e?.head_cut_ms !== undefined) return joinWhereTimeCut(bank, text); // card STT-FAILOVER: what was written is already out of it
    if (!this.replayedHeard) return joinAtLegSeam(bank, text); // card SEAM-1 (was `bank + text`: "Kubernetes.And")
    const merged = this.overlapMs === null || !e?.token_spans
      ? mergeOverlap(bank, text) // RC-5c fact absent: RC-5b as before
      : mergeOverlapWithin(bank, text, charsStartedBefore(e.token_spans, this.overlapMs));
    return merged === bank + text ? joinAtLegSeam(bank, text) : merged; // card SEAM-1: only a merge that trimmed nothing is a bare join
  }

  /**
   * card SEAM-1 — how the bank meets this leg's DRAFT (the interim preview, a flush that falls back
   * to the accumulators, a dead leg's draft banked across legs). Until this leg folds its first
   * final the bank ends where an EARLIER leg ended, so the two meet across a leg seam; after it, the
   * bank ends with this leg's own text and the engine's spacing is already right.
   */
  readonly draftJoin = (bank: string, draft: string): string => (this.finalSeen ? bank + draft : (this.skipMs !== null ? joinWhereTimeCut : joinAtLegSeam)(bank, draft));

  /**
   * card RC-L (rerun-3 root cause §1.2 / §4.1) — the highest seq this leg has ANSWERED: every chunk it
   * was handed above it is audio it heard and has not yet spoken for. null ⇒ nothing to owe: the engine
   * reports no processed position ([ackedMs] absent — every engine but Soniox, whose behaviour is then
   * exactly what it was), or every chunk ends at or before the answered point.
   *
   * 「Answered」 is the SMALLER of the vendor's processed position and the end of the last word in this
   * leg's latest hypothesis. Processed alone is not enough: a word straddling that position has been
   * half heard and not emitted, and replaying from its middle hands the next leg a word with no onset,
   * which Soniox deletes (root cause §3.1). The last-word end is where the banked draft stops, so the
   * replay starts where the text does.
   *
   * card NR-443 — a leg we have NO word of, and no final from, has answered nothing, whatever its position says: the first word can be
   * half heard at that position, or the words can have come after the release, when interims are no longer read
   * (`orchestrator-core.ts` `interim`), and died with a flush that never ended. Both were lost without a trace. Only
   * for a client that is told about losses, and (card NR-448) for everybody while the stall watch acts: the sound before the position leaves the ring while we wait; else the reading above, byte for byte.
   */
  answeredThroughSeq(ackedMs: number | undefined, leadMs = 0): number | null {
    if (typeof ackedMs !== 'number' || !Number.isFinite(ackedMs)) return null;
    if (this.lastWordEndMs === null && this.draft === '' && this.finalEndMs === null && this.wordlessLegOwesAll()) return this.replayBoundaryFor(0);
    return this.replayBoundaryFor(Math.max(0, (this.lastWordEndMs === null ? ackedMs : Math.min(ackedMs, this.lastWordEndMs)) - leadMs));
  }

  /** card STT-FAILOVER — {@link answeredThroughSeq}, {@link SEAM_LEAD_MS} earlier: from there on the ring must keep the
   *  audio for the replay that would follow a change of route. A dead leg's answer stands until that replay is fed:
   *  the dial in between can take longer than the ring's own window. */
  leadFloorSeq(ackedMs: number | undefined): number | null {
    const now = this.chunks.length === 0 ? null : this.answeredThroughSeq(ackedMs, SEAM_LEAD_MS);
    if (now !== null) this.leadFloor = now;
    return this.leadFloor;
  }

  /** card RC-T — the newest seq this leg has been handed, or null for a leg handed nothing yet. */
  get lastSeq(): number | null { return this.chunks.length === 0 ? null : this.chunks[this.chunks.length - 1]!.seq; }
}

/** card RC-5c — characters of the leading tokens that started before [overlapMs];
 *  stops at the first token that did not, or that has no start time. */
function charsStartedBefore(spans: NonNullable<FinalResult['token_spans']>, overlapMs: number): number {
  let n = 0;
  for (const t of spans) {
    if (t.start_ms === null || t.start_ms >= overlapMs) break;
    n += t.text.length;
  }
  return n;
}
