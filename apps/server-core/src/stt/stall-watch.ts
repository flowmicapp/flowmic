// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.3 (card NR-448: the connection is open and the service has stopped answering)
//
// The switch, the one clock and the numbers of the stall watch. Nothing here acts on a recording: what is done when a
// limit is reached is `orchestrator-stall.ts`. `observe` and `on` read the SAME clock, so what `observe` writes down is
// what `on` would have judged.

import { log } from '../log';

export const STALL_WATCH_ENV = 'FLOWMIC_STT_STALL_WATCH';
/** null = off. */
export type StallWatchMode = 'observe' | 'on';

/** While recording: the service's position has stood still this long. One and a half times the longest healthy stop seen (3.85 s). */
export const RECORDING_STALL_MS = 6_000;
/** The same at the end of a leg (the release, a row cut, a silence hang-up). Healthy: at most 2.15 s, once 11.1 s. */
export const FLUSH_STALL_MS = 4_000;
/** How often a flush looks at the position. */
export const FLUSH_POLL_MS = 250;
/** … for the connection dialled after the release (or under way then): nothing comes after it, so a slow first answer is given more time. */
export const LAST_FLUSH_STALL_MS = 6_000;
/** … and at least this much sound was handed over and not answered. Healthy: at most 1.6 s. */
export const STALL_OWED_MS = 2_000;
/** What one received chunk (200 ms) may add to the clock. The relay held up, or a hole in the phone's network, says nothing about the service. */
export const CHUNK_STEP_MAX_MS = 400;
/** Every second of progress takes four off the clock: a service that creeps at under a quarter of real time is still standing still. */
const PROGRESS_PAYS = 4;
/** From here on a standstill that had reached its limit is over: the service came back by itself. */
const MOVED_AGAIN_MS = 1_000;
/** A press of a client that is not told about losses keeps its sound for 180 s instead of 27 s after we ended a silent
 *  connection (`replay-debt.ts`): up to 5.9 MB. This many recordings of the whole process at a time, 118 MB; the next ones
 *  keep 27 s, and what they lose is said ({@link StallWatch.lostAfterStop}). */
export const LONG_HOLD_MAX = 20;
let longHolds = 0;
/** `quiet_owed_max_ms` looks at standstills from here on. */
const QUIET_LOOK_MS = 3_000;

/**
 * Read once, when the session factory is built (`engine/stt-factory.ts`). Unlike the other switches a value nobody
 * knows does NOT abort the start (owner of the round, 2026-12-30): it is off, and says so.
 */
export function bootStallWatch(env: NodeJS.ProcessEnv = process.env): StallWatchMode | null {
  const raw = (env[STALL_WATCH_ENV] ?? '').trim();
  if (raw === '' || raw === 'off') return null;
  if (raw === 'observe' || raw === 'on') { log.info('stt.stall watch switch', { [STALL_WATCH_ENV]: raw }); return raw; }
  log.warn(`${STALL_WATCH_ENV} has a value nobody knows and counts as off; use off, observe or on`, {});
  return null;
}

/** How long the position of ONE leg has stood still. A new leg starts it from zero. */
class StallClock {
  private leg: unknown = null;
  atMs = 0;
  stillMs = 0;
  restart(leg: unknown, answeredMs: number): void { this.leg = leg; this.atMs = answeredMs; this.stillMs = 0; }
  add(leg: unknown, answeredMs: number, stepMs: number): number {
    if (leg !== this.leg) { this.restart(leg, answeredMs); return 0; }
    this.stillMs = Math.max(0, this.stillMs + stepMs - PROGRESS_PAYS * Math.max(0, answeredMs - this.atMs));
    this.atMs = answeredMs;
    return this.stillMs;
  }
}

type Place = 'recording' | 'cut' | 'release';

/** One per recording, whenever the watch or a second route is on. */
export class StallWatch {
  private readonly clock = new StallClock();
  private lastChunkMs: number | null = null;
  /** The standstill of the flush now running, or of the last one. */
  flushStillMs = 0;
  /** Legs born when the recording ended (`spawnGeneration`); a later one was dialled for the release. null = still recording. */
  releasedAtLeg: number | null = null;
  private releaseMs: number | null = null;
  /** The leg this watch ended last, until a later one has caught up: what it never answered is still owed, and a client
   *  that is not told about losses would otherwise get the rest of the text without a word (`stallUnsaid`). */
  private endedLeg: unknown = null;
  private holds = false;
  /** Sound was dropped while {@link owesAfterStop}: no connection will ever hear it. */
  lostAfterStop = false;
  /** Standstills that reached their limit and are not over: the leg, and where its position stood. Only `observe` sees them end. */
  private readonly waiting = new Map<Place, { leg: unknown; atMs: number }>();
  /** … and the places where one never ended: a later one that did must not hide it. */
  private readonly never = new Set<Place>();
  /** The connection that was given sound and has not answered any of it yet, and for how long. */
  private fresh: { leg: unknown; ms: number } | null = null;
  private answeredLeg: unknown = null;
  private sawPosition = false; private said = false; private over = false; private closingFlush = false;
  private readonly n = { still_ms: 0, owed_ms: 0, quiet_still_ms: 0, quiet_owed_ms: 0, quiet_owed_max_ms: 0, cut_still_ms: 0,
    release_wait_ms: null as number | null, release_still_ms: null as number | null, would_stop_recording: false, would_stop_cut: false, would_stop_release: false,
    recording_moved_again: null as boolean | null, cut_moved_again: null as boolean | null, release_moved_again: null as boolean | null,
    first_answer_ms: null as number | null, no_first_answer_ms: null as number | null, stops: 0 };

  /** [mode] null = only a second route asks; nothing is written then. */
  constructor(readonly mode: StallWatchMode | null) {}

  /** Real time since the last received chunk, as far as one chunk may speak for it. Called for EVERY chunk. */
  chunkStep(nowMs: number): number {
    const step = this.lastChunkMs === null ? 0 : Math.min(CHUNK_STEP_MAX_MS, Math.max(0, nowMs - this.lastChunkMs));
    this.lastChunkMs = nowMs;
    return step;
  }

  /** The leg cannot have answered yet. */
  notYet(leg: unknown): void { this.clock.restart(leg, 0); }

  /**
   * One received chunk while [leg] is open and nothing is closing it.
   * Returns whether that is [limitMs] with enough unanswered (null = only written down).
   * [handedOver] false = the gate keeps this chunk from the service. With little unanswered the service then has
   * nothing to do, so its standing still says nothing and does not count; otherwise the first slow answer after a
   * pause for thought would find the clock already full.
   */
  recording(leg: unknown, answeredMs: number, owedMs: number, stepMs: number, handedOver: boolean, limitMs: number | null): boolean {
    this.sawPosition = true; const owes = owedMs >= STALL_OWED_MS; this.sawMove(leg, answeredMs);
    if (answeredMs > 0 && leg !== this.endedLeg && !owes) { this.endedLeg = null; this.letGo(); }
    const countedMs = handedOver || owes ? stepMs : 0; this.firstAnswer(leg, answeredMs, owedMs > 0 || answeredMs > 0, countedMs);
    const still = this.clock.add(leg, answeredMs, countedMs);
    const n = this.n;
    if (owes) { if (still > n.still_ms) { n.still_ms = still; n.owed_ms = owedMs; } if (still >= RECORDING_STALL_MS) this.reached('recording', leg, answeredMs); } else {
      if (still > n.quiet_still_ms) { n.quiet_still_ms = still; n.quiet_owed_ms = owedMs; }
      if (still >= QUIET_LOOK_MS) n.quiet_owed_max_ms = Math.max(n.quiet_owed_max_ms, owedMs);
    }
    return owes && limitMs !== null && still >= limitMs;
  }

  /** A flush of [leg] starts. A standstill from before it counts only when it was one: with too little unanswered it may have been a pause. */
  flushBegins(leg: unknown, answeredMs: number, owedMs: number, closing: boolean): void {
    this.sawPosition = true; this.closingFlush = closing; this.firstAnswer(leg, answeredMs, owedMs > 0 || answeredMs > 0, 0);
    const carried = owedMs >= STALL_OWED_MS ? this.clock.add(leg, answeredMs, 0) : 0;
    this.clock.restart(leg, answeredMs); this.clock.stillMs = carried;
    this.flushStillMs = carried; this.noteFlush(leg, answeredMs);
  }
  flushTick(leg: unknown, answeredMs: number, stepMs: number): number {
    this.sawMove(leg, answeredMs); this.firstAnswer(leg, answeredMs, false, stepMs); this.flushStillMs = this.clock.add(leg, answeredMs, stepMs); this.noteFlush(leg, answeredMs);
    return this.flushStillMs;
  }
  private noteFlush(leg: unknown, answeredMs: number): void {
    const n = this.n;
    if (this.closingFlush) n.release_still_ms = Math.max(n.release_still_ms ?? 0, this.flushStillMs);
    else n.cut_still_ms = Math.max(n.cut_still_ms, this.flushStillMs);
    if (this.flushStillMs >= FLUSH_STALL_MS) this.reached(this.closingFlush ? 'release' : 'cut', leg, answeredMs);
  }
  /** A flush was given up after [capMs], and in that time the service stood still: by our limit, or by a cap that came first
   *  (3 s and what is unanswered). */
  stoodStill(capMs: number): boolean { return this.flushStillMs >= Math.min(FLUSH_STALL_MS, capMs) - 2 * FLUSH_POLL_MS; }
  /** The flush of [leg] is over; [answered] = by its last words, however long they took. A cut or a hang-up that ran into its
   *  cap while the service stood still has ended that connection as surely as our limit does. */
  flushEnds(leg: unknown, answered: boolean, cappedAtMs: number | null): void {
    if (answered) { this.sawMove(leg, Number.POSITIVE_INFINITY); this.firstAnswer(leg, Number.POSITIVE_INFINITY, false, 0); }
    else if (cappedAtMs !== null && !this.closingFlush && this.endedLeg !== leg && this.stoodStill(cappedAtMs)) { this.reached('cut', leg, this.clock.atMs); if (this.mode === 'on') this.noteStop(leg); } // the one place a cut is booked as our stop
  }
  /** The closing flush ended without an answer and without the service having moved. */
  noteReleaseStall(): void { this.n.would_stop_release = true; this.never.add('release'); }
  private reached(where: Place, leg: unknown, atMs: number): void {
    this.n[`would_stop_${where}`] = true; const w = this.waiting.get(where); if (w?.leg === leg) return;
    if (w) this.never.add(where);
    this.waiting.set(where, { leg, atMs });
  }
  private sawMove(leg: unknown, answeredMs: number): void {
    for (const [where, w] of this.waiting) if (w.leg === leg && answeredMs - w.atMs >= MOVED_AGAIN_MS) this.waiting.delete(where);
  }
  /** How long a connection takes for its first answer: from the first sound it was given, on the same clock as the
   *  standstill (a pause and a hole in the network do not count). [given] = it has been given sound. */
  private firstAnswer(leg: unknown, answeredMs: number, given: boolean, stepMs: number): void {
    if (leg === this.answeredLeg) return;
    if (this.fresh?.leg !== leg) { this.noFirstAnswer(); if (!given) return; this.fresh = { leg, ms: 0 }; }
    this.fresh!.ms += stepMs; if (!(answeredMs > 0)) return;
    this.n.first_answer_ms = Math.max(this.n.first_answer_ms ?? 0, this.fresh!.ms); this.answeredLeg = leg; this.fresh = null;
  }
  private noFirstAnswer(): void { if (this.fresh) this.n.no_first_answer_ms = Math.max(this.n.no_first_answer_ms ?? 0, this.fresh.ms); this.fresh = null; }
  /** The watch really ended a wait; [leg] = the one given up while the recording goes on. */
  noteStop(leg: unknown = null): void { this.n.stops += 1; if (leg !== null) this.endedLeg = leg; }
  get owesAfterStop(): boolean { return this.mode === 'on' && this.endedLeg !== null; }
  /** May this recording keep its sound for 180 s? Asked on every chunk, and only for a client that is not told about losses. */
  holdLonger(): boolean {
    if (this.over || !this.owesAfterStop) return false;
    if (!this.holds && longHolds < LONG_HOLD_MAX) { longHolds += 1; this.holds = true; }
    return this.holds;
  }
  private letGo(): void { if (this.holds) { longHolds -= 1; this.holds = false; } }
  /** A replay found that sound nobody answered has been dropped. */
  noteDropped(): void { if (this.owesAfterStop) this.lostAfterStop = true; }

  /** The recording ended. [byPerson] false = we ended it (minutes, length): nobody waits at a button. */
  released(nowMs: number, legsBorn: number, byPerson: boolean): void { this.releasedAtLeg = legsBorn; if (byPerson) this.releaseMs = nowMs; }
  closed(nowMs: number): void { if (this.releaseMs !== null) this.n.release_wait_ms = nowMs - this.releaseMs; }

  /** The recording is closed. */
  end(): void { this.over = true; this.letGo(); this.sayOnce(); }
  /** One line per recording, numbers and yes/no only: no text, no account, no device, no recording id, no language. */
  private sayOnce(): void {
    if (this.said || this.mode === null || !this.sawPosition) return;
    this.said = true;
    this.noFirstAnswer(); const n = this.n; if (this.releaseMs === null) n.release_still_ms = null;
    for (const where of ['recording', 'cut', 'release'] as const) if (n[`would_stop_${where}`]) n[`${where}_moved_again`] = !this.never.has(where) && !this.waiting.has(where);
    log.info('stt.stall summary', Object.fromEntries(Object.entries(n).map(([k, v]) => [k, typeof v === 'number' ? Math.round(v) : v])));
  }
}
