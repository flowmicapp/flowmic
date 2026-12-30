// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.1 (STT-FAILOVER: within one recording)
//   docs/rebuild/15-DELIVERY-CHANNELS-STATES-AND-FAILURES.md §2 (the 「换了第二条线路」 row)
//
// One recording, two routes: when a leg fails, open one leg on the other route at once
// and hand it what the failed one never answered. Every entry point starts with
// 「is there a RecordingFailover」, and there is none unless the operator turned the
// switch on, so without it each of them is a no-op at its call site.
//
// NO POSITION IS KEPT HERE. What the failed leg answered is `leg-facts.ts`
// `answeredThroughSeq` (written by `noteLegUnanswered`), and it is handed over by the
// GATED replay of `orchestrator-replay.ts`. The ladder's own replay re-feeds the whole
// 5 s window and relies on the text repeating itself, which two engines do not do.

import type { SttEngine } from './engines/base';
import { SttEngineError } from './engines/base';
import type { EngineSubscriber } from './orchestrator-types';
import { SupersededLegError, type EngineSessionReconnectLadder, type SpawnAttempt } from './engine-session';
import type { FlushOutcome } from './flush-final';
import { networkFlushRefusalError } from './flush-final';
import { FAILOVER_OPEN_MS, type RecordingFailover, type FailoverPhase } from './recording-failover';
import type { SegmentPauseAccount } from './segment-pause';
import { raceSpawnTimeout } from './spawn-timeout';
import { recordClosingDialFailure } from './owed-voice-verdict';
import { SttConfigMissingError } from './engine-router';
import { PCM_BYTES_PER_MS } from './tuning-env';
import { errorPlace } from '../obs/no-text';
import { log } from '../log';

/** The second route's closing flush. With the stall wait (4 s) and the dial (3 s) it ends inside the phone's 15 s. */
const RELEASE_FLUSH_MS = 5_000;

/** What this family needs off the orchestrator (the structural pattern of `RolloverHost` / `TerminalHost`). */
export interface FailoverHost {
  readonly failover: RecordingFailover | undefined;
  readonly failoverState: FailoverState;
  engine: EngineSubscriber | null;
  readonly engineOpening: boolean;
  terminated: boolean;
  terminalizing: boolean;
  flushing: boolean;
  flushErrored: boolean;
  engineErrorEmitted: boolean;
  readonly rolloverWork: Promise<void> | null;
  readonly idle: { readonly isBusy: boolean; clear(): void };
  readonly ladder: EngineSessionReconnectLadder;
  readonly pauseAccount: SegmentPauseAccount;
  readonly session: { replayTail(windowMs: number, fedThroughSeq?: number): { seq: number }[] };
  readonly replayWindowMs: number;
  lastEngineFedSeq: number;
  engineFedBytes: number;
  legFedBytes: number;
  unansweredFloorSeq: number | null;
  readonly unheardVoice: boolean;
  readonly segmentNotTranscribedDeclared: boolean;
  readonly terminalErrorSpoken: boolean;
  closingDialError: Error | null;
  readonly lastFlushCapMs: number;
  spawnEngine(coldOpen?: boolean, attempt?: SpawnAttempt): Promise<void>;
  closeEngine(leg?: unknown): Promise<void>;
  replayBufferTail(gateUnfed?: boolean, whileClosing?: boolean): number;
  noteLegUnanswered(leg: EngineSubscriber): void;
  flushFinal(askEngine?: boolean, withholdOnTimeout?: boolean, capMs?: number): Promise<FlushOutcome>;
  handleFlushError(err: Error, mayHold?: boolean): void;
  now(): number;
  emit(event: string, payload: unknown): boolean;
  readonly _setTimeout: (fn: () => void, ms: number) => unknown;
  readonly _clearTimeout: (handle: unknown) => void;
}

/** The few facts a change of route needs that nothing else in the orchestrator keeps. */
export class FailoverState {
  /** The dial of the second route, while it is in flight. The terminal paths await it; the ring holds its audio meanwhile. */
  work: Promise<void> | null = null;
  /** A flush-phase error not yet said, because the second route may still answer. */
  heldFlushError: Error | null = null;
  /** The closing flush is being repeated on the second route, or (NR-448, `orchestrator-stall.ts` `redialAtRelease`) on
   *  one more connection to the only one: nothing it throws is said by itself. */
  releasing = false;
  /** Everything up to this seq was answered by the first route. */
  floorSeq: number | null = null;
  /** The leg that failed last had audio and reports no processed position: what it answered is unknown. */
  lastLegUnknown = false;
  /** The first route's error, until the second has ANSWERED audio: if it never does, this is the one the person is told.
   *  [held] = it broke a flush in the middle and would have been said there. */
  first: { err: Error; held: boolean } | null = null;
}

/** Has [leg] answered any of the audio it was handed? null = it reports no position, so opening is all there is to go by. */
export function legAnswered(leg: unknown): boolean | null {
  const at = (leg as SttEngine | null | undefined)?.ackedAudioMs;
  return typeof at === 'number' ? at > 0 : null;
}

/** Does this leg say how far it got? A leg handed nothing owes nothing, whatever it reports. */
function noteFailedLeg(host: FailoverHost, leg: unknown): void {
  const e = leg as SttEngine | null | undefined;
  if (host.legFedBytes > 0 && e != null && typeof e.ackedAudioMs !== 'number') host.failoverState.lastLegUnknown = true; // until a replay pays it
}

/** The first route wrote everything up to here; read at the change, before any replay moves the mark. */
function markFloor(host: FailoverHost): void {
  host.failoverState.floorSeq = Math.min(host.lastEngineFedSeq, host.unansweredFloorSeq ?? host.lastEngineFedSeq);
}

/** Open ONE leg on the other route. false = it did not open (or there was none), and nothing of it is left. */
async function openOther(host: FailoverHost, err: Error, phase: FailoverPhase): Promise<boolean> {
  const f = host.failover;
  if (!f?.switchRoute(err, phase)) return false;
  if (phase !== 'release') host.failoverState.first = { err, held: false };
  const attempt: SpawnAttempt = { leg: null };
  try {
    await raceSpawnTimeout(host.spawnEngine(false, attempt), FAILOVER_OPEN_MS, host._setTimeout, host._clearTimeout);
  } catch (second) {
    if (attempt.leg !== null) await host.closeEngine(attempt.leg);
    host.failoverState.first = null; // the caller goes on with it
    if (!(second instanceof SupersededLegError)) { f.noteFailure(second); f.secondFailed(second as Error); }
    return false;
  }
  if (host.terminated) { await host.closeEngine(); return false; }
  return true;
}

/** Hand the new leg what the failed one never answered. */
function handOver(host: FailoverHost, failedLegHadAudio: boolean, whileClosing: boolean): number {
  host.engineFedBytes = 0; // a fresh leg; the ladder's rung keeps the old count, a gated replay may not
  const bytes = replayUnanswered(host, whileClosing);
  // The failed leg's audio ran in a clock nobody closed (no final), so this row's pause cannot be computed.
  if (failedLegHadAudio) host.pauseAccount.noteLegReplay(null);
  return bytes / PCM_BYTES_PER_MS;
}

/** A gated replay from the last answered point. A leg that reported no position leaves the window as the only bound,
 *  and never further back than what the first route had answered. */
function replayUnanswered(host: FailoverHost, whileClosing: boolean): number {
  const s = host.failoverState;
  const firstTime = s.floorSeq === null;
  if (s.lastLegUnknown) {
    const first = host.session.replayTail(host.replayWindowMs, host.lastEngineFedSeq)[0];
    const from = Math.max(s.floorSeq ?? -1, first === undefined ? host.lastEngineFedSeq : first.seq - 1);
    host.unansweredFloorSeq = Math.min(host.unansweredFloorSeq ?? from, from);
    s.lastLegUnknown = false;
  }
  if (firstTime) markFloor(host);
  return host.replayBufferTail(true, whileClosing);
}

/** The ladder's replay (its rung, and the closing rung of `orchestrator-terminal.ts`): unchanged until this recording
 *  has changed route; after that the 5 s window may hold words the first route already wrote. */
export function replayForReconnect(host: FailoverHost, whileClosing = false): number {
  if (host.failover?.switched !== true) return host.replayBufferTail(false, whileClosing);
  host.engineFedBytes = 0;
  return replayUnanswered(host, whileClosing);
}

/** `start()`'s catch: the first route would not open. true = a leg on the second is open and `start` goes on as usual. */
export async function failOverColdOpen(host: FailoverHost, err: unknown): Promise<boolean> {
  if (!host.failover || err instanceof SupersededLegError || err instanceof SttConfigMissingError) return false;
  host.failover.noteFailure(err);
  const sinceMs = host.now();
  const open = openOther(host, err as Error, 'open');
  host.failoverState.work = open.then(() => undefined, () => undefined);
  const ok = await open;
  host.failoverState.work = null;
  if (ok) { markFloor(host); host.failover.noteServed('open', 0, host.now() - sinceMs); }
  return ok;
}

/**
 * The ladder's first question about any engine failure it is handed (`engine-session.ts handleEngineError`): the
 * recording's error, a rung's, a rollover's or a redial's. 'taken' = the second route is being dialled and no rung
 * is counted. Anything else is the error the ladder should act on.
 */
export function takeOverEngineError(host: FailoverHost, err: Error, leg: unknown): Error | 'taken' {
  const f = host.failover;
  if (!f) return err;
  f.noteFailure(err);
  noteFailedLeg(host, leg);
  if (f.switched) return afterSecond(host, f.secondFailed(err));
  // Closing: the terminal path makes its own one dial (`settleOwedVoice`), and nothing may dial beside it.
  // The vendor heard no audio: a fact about what we sent, which another vendor would only repeat.
  if (host.terminalizing || host.failoverState.work !== null || (err instanceof SttEngineError && err.code === 'STT_NO_ENGINE_REACHED') || !f.available()) return err;
  host.ladder.announce(host.ladder.retryCount + 1, 0, FAILOVER_OPEN_MS);
  host.failoverState.work = changeRouteNow(host, err)
    .catch((e: unknown) => { log.error('stt.failover defect while changing route', { at: errorPlace(e) }); })
    .finally(() => { host.failoverState.work = null; });
  return 'taken';
}

/** The second route failed with [second]. Had it answered nothing, the first one's own error is what goes on. */
function afterSecond(host: FailoverHost, second: Error): Error {
  const first = host.failoverState.first;
  host.failoverState.first = null;
  if (!first) return second;
  if (!first.held) return first.err;
  host.failoverState.heldFlushError = null;
  host.handleFlushError(first.err, false);
  return second;
}

async function changeRouteNow(host: FailoverHost, err: Error): Promise<void> {
  const sinceMs = host.now();
  const hadAudio = host.legFedBytes > 0;
  if (!(await openOther(host, err, 'recording'))) {
    if (host.terminated) return;
    if (host.terminalizing) recordClosingDialFailure(host, err); // the terminal path decides (`settleOwedVoice`)
    else host.ladder.climb(err);
    return;
  }
  const replayedMs = handOver(host, hadAudio, host.terminalizing);
  if (host.terminalizing) host.idle.clear(); // nothing may hang up a leg the closing flush owns
  announceServing(host, 'recording', replayedMs, host.now() - sinceMs);
}

function announceServing(host: FailoverHost, phase: FailoverPhase, replayedMs: number, tookMs: number): void {
  host.failover?.noteServed(phase, replayedMs, tookMs);
  host.ladder.recovered(Math.floor(replayedMs));
}

/** A flush-phase error may be the reason the second route is about to be asked; true = it is kept, not said. */
export function holdFlushError(host: FailoverHost, err: Error): boolean {
  if (host.failoverState.releasing) return true;
  if (typeof host.engine?.ackedAudioMs !== 'number' || !(host.failover?.available() === true || host.failoverState.first !== null)) return false;
  host.failoverState.heldFlushError = err;
  return true;
}

function sayHeld(host: FailoverHost): void {
  const err = host.failoverState.heldFlushError;
  host.failoverState.heldFlushError = null;
  if (err) host.handleFlushError(err, false);
}

/** Did this flush end without the engine having answered what it was handed? A closing flush whose text is withheld
 *  counts whatever position it reached: the engine heard everything, and its words were still not said. */
function flushFailed(host: FailoverHost, leg: EngineSubscriber | null, o: FlushOutcome): boolean {
  return leg !== null && !o.engineFinal && typeof leg.ackedAudioMs === 'number' && leg.startHeld !== true && (host.unheardVoice || o.refused);
}

/** After EVERY flush. A row cut or a hang-up whose engine did not answer: the leg born next is on the other route, and
 *  the replay it is owed anyway hands it the rest. A closing flush is left to {@link repeatReleaseFlush}. */
export function afterFlush(host: FailoverHost, leg: EngineSubscriber | null, o: FlushOutcome, closing: boolean): void {
  const f = host.failover;
  if (!f || host.failoverState.releasing) return;
  if (!flushFailed(host, leg, o)) { if (o.engineFinal) host.failoverState.first = null; sayHeld(host); return; }
  const err = host.failoverState.heldFlushError ?? new SttEngineError('STT_ENGINE_TIMEOUT', 'the engine did not answer its flush', true);
  f.noteFailure(err);
  if (closing) return;
  noteFailedLeg(host, leg);
  if (!f.switchRoute(err, 'segment_flush')) {
    if (f.switched) { f.secondFailed(err); afterSecond(host, err); } // the leg born next is chosen in the ordinary way
    sayHeld(host); return;
  }
  markFloor(host);
  if (host.failoverState.heldFlushError) host.failoverState.first = { err: host.failoverState.heldFlushError, held: true };
  host.failoverState.heldFlushError = null;
  host.flushErrored = true; // no final for a row that got no text, as after a flush error that was said (`flushAndEmitFinal`)
}

/**
 * The closing flush ended without the engine's answer: ask the second route for the part
 * it never answered, once, and settle on that. If it cannot, the first outcome stands
 * and what was held is said, so the person sees what they would have seen.
 */
export async function repeatReleaseFlush(host: FailoverHost, first: FlushOutcome): Promise<FlushOutcome> {
  const f = host.failover; const leg = host.engine; const s = host.failoverState;
  if (!f || !flushFailed(host, leg, first)) return first;
  const err = s.heldFlushError ?? new SttEngineError('STT_ENGINE_TIMEOUT', 'the engine did not answer its closing flush', true);
  // Said only if the second route fails too, but it names THIS leg, so it is written down before the leg is gone.
  const refusal = networkFlushRefusalError(host.legFedBytes / PCM_BYTES_PER_MS, leg?.ackedAudioMs ?? null, host.lastFlushCapMs);
  const sinceMs = host.now();
  s.releasing = true;
  try {
    if (await openOther(host, err, 'release')) {
      const replayedMs = handOver(host, true, true);
      host.idle.clear();
      announceServing(host, 'release', replayedMs, host.now() - sinceMs);
      const second = await host.flushFinal(true, typeof host.engine?.ackedAudioMs === 'number', RELEASE_FLUSH_MS);
      if (second.engineFinal && !second.refused) { s.heldFlushError = null; return second; }
      const why = new SttEngineError('STT_ENGINE_TIMEOUT', 'the second route did not answer the closing flush', true);
      f.noteFailure(why); f.secondFailed(why);
    }
  } finally { s.releasing = false; }
  if (host.terminated) return first; // thrown away meanwhile: nobody is listening, and an `error` without a listener throws
  if (s.first) { s.heldFlushError = s.first.err; s.first = null; }
  sayHeld(host);
  // NR-443: what was held can be retryable, i.e. a diagnostic to the phone, and the withheld words are then said by nobody.
  if (first.refused && (!host.flushErrored || (host.segmentNotTranscribedDeclared && !host.terminalErrorSpoken))) { host.flushErrored = true; host.engineErrorEmitted = true; host.emit('error', refusal); }
  return first;
}

/** At the release with no leg and voice still owed: is one more dial worth making, although no rung was waiting? Only
 *  with a second route configured; the dial that just failed was then capped at {@link FAILOVER_OPEN_MS}. */
export function owesClosingDial(host: FailoverHost): boolean {
  return host.failover !== undefined && !host.ladder.gaveUp;
}

/** That dial goes to the other route when there is one. */
export function chooseClosingRoute(host: FailoverHost): void {
  const err = host.closingDialError;
  if (!host.failover?.available()) return; // no change left: `routeForLeg` chooses in the ordinary way
  if (err) host.failover.noteFailure(err);
  host.failover.switchRoute(err ?? new SttEngineError('STT_NETWORK_DROP', 'no leg at the release', true), 'release');
}

/** That dial failed too: which reason is kept for the verdict at the terminal final. The first route's, when it gave one. */
export function closingRouteFailed(host: FailoverHost, err: unknown): unknown {
  if (!host.failover) return err;
  host.failover.noteFailure(err);
  host.failover.secondFailed(err as Error);
  const first = host.failoverState.first;
  host.failoverState.first = null;
  if (first?.held) host.handleFlushError(first.err, false);
  return host.closingDialError ?? first?.err ?? err;
}
