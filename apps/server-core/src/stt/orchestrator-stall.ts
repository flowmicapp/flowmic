// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §4.3 (card NR-448: the connection is open and the service has stopped answering),
//     §4.1 (STT-FAILOVER: the same watch when there is a second route)
//   docs/rebuild/15-TRANSCRIPTION-FINALS.md, the NR-448 block (what the person sees)
//
// A service that keeps the connection and stops answering raises no error, so nothing else would ever notice. This file
// reads the clock of `stall-watch.ts` at the three places where a recording waits for the service (every received
// chunk, every flush, the release) and acts on it. What follows a stop is not new: the ladder of `engine-session.ts`,
// the owed-audio rules of `replay-debt.ts`, and at the release one dial of the kind `settleOwedVoice` makes.
//
// With the switch off and no second route there is no StallWatch, and every entry point returns at its first line.

import { SttEngineError } from './engines/base';
import type { SpawnAttempt } from './engine-session';
import { engineBacklogMs } from './engine-backlog';
import { networkFlushRefusalError, type FlushOutcome, type FlushStall } from './flush-final';
import { replayForReconnect, type FailoverHost } from './orchestrator-failover';
import { raceSpawnTimeout } from './spawn-timeout';
import { FLUSH_POLL_MS, FLUSH_STALL_MS, LAST_FLUSH_STALL_MS, RECORDING_STALL_MS, type StallWatch } from './stall-watch';
import { PCM_BYTES_PER_MS } from './tuning-env';
import { errorPlace } from '../obs/no-text';
import { log } from '../log';

/** One dial after the release: 4 s of silence, this, and 6 s more end inside the phone's 15 s. The usual 5 s would not. */
export const RELEASE_DIAL_MS = 3_000;

export interface StallHost extends FailoverHost {
  readonly stallWatch: StallWatch | undefined;
  /** Counts every leg born (`orchestrator-core.ts` `spawnEngine`). */
  readonly spawnGeneration: number;
}

/** The second route's own limit while it has one to offer or is on it; otherwise ours, and only when the switch says so. */
function limitMs(host: StallHost, ours: number): number | null {
  const f = host.failover;
  if (f && (f.available() || f.switched)) return Math.min(f.stallMs, ours === FLUSH_STALL_MS ? ours : Infinity);
  return host.stallWatch?.mode === 'on' ? ours : null;
}

/** Called on every received chunk, before it is handed to a leg that may no longer answer. [handedOver] = the gate lets it through. */
export function watchChunk(host: StallHost, handedOver: boolean): void {
  const w = host.stallWatch; const leg = host.engine;
  if (!w) return;
  const stepMs = w.chunkStep(host.now());
  if (!leg || typeof leg.ackedAudioMs !== 'number') return;
  if (host.engineOpening || leg.startHeld) { w.notYet(leg); return; } // the clock starts when it could have answered
  if (host.failover && leg.ackedAudioMs > 0) { host.failoverState.first = null; host.ladder.proven(); }
  if (host.flushing || host.rolloverWork !== null || host.idle.isBusy || host.failoverState.work !== null) return; // that flush keeps its own time
  const owedMs = engineBacklogMs(leg, host.legFedBytes) ?? 0;
  const limit = limitMs(host, RECORDING_STALL_MS);
  if (!w.recording(leg, leg.ackedAudioMs, owedMs, stepMs, handedOver, limit)) return;
  w.noteStop(leg);
  host.noteLegUnanswered(leg);
  // `climb` takes our listeners off the leg before it closes it, so what it still says reaches nobody and cannot write a word twice.
  host.ladder.handleEngineError(new SttEngineError('STT_ENGINE_TIMEOUT', `no answer for ${limit} ms`, true), leg);
  if (host.ladder.gaveUp) void host.closeEngine(leg); // unlike a leg that died it is still open, and the release would wait for it
}

/** The recording ends with words no connection took, after WE ended the one that went silent, and nothing has been said.
 *  The same when sound was dropped for good in that time (a long recording excepted: its phone fills that hole itself).
 *  A client that did not declare the loss code would get the text without them and not a word: before this watch that
 *  recording ended as `STT_ENGINE_TIMEOUT`, and it still does. Not asked when a connection broke by itself (book 15 §6 G-23). */
export function stallUnsaid(host: { readonly stallWatch: StallWatch | undefined; readonly unheardVoice: boolean; readonly continuous: boolean; readonly terminalErrorSpoken: boolean }): boolean {
  const w = host.stallWatch; if (!w || host.terminalErrorSpoken) return false;
  return (w.owesAfterStop && host.unheardVoice) || (w.lostAfterStop && !host.continuous);
}
export const STALL_UNSAID_ERROR = { code: 'STT_ENGINE_TIMEOUT', retryable: false as const,
  message: 'the service stopped answering and no later connection took the rest; nothing was delivered (a partial transcript is not the transcript)' };

/** The closing flush of a connection dialled after the release, or under way then, whoever dialled it (`redialAtRelease`,
 *  `settleOwedVoice`, `payClosingSeam`). {@link owesReleaseRedial} allows no other after it, so it gets the longer wait.
 *  With a second route `repeatReleaseFlush` has its own limits. */
export function isLastChance(host: StallHost, closing: boolean): boolean {
  const w = host.stallWatch; return closing && w?.mode === 'on' && !host.failover && w.releasedAtLeg !== null && host.spawnGeneration > w.releasedAtLeg;
}

/** What `raceFlushFinal` asks while it waits. [closing] = the last flush of the recording. */
export function flushStall(host: StallHost, closing: boolean): FlushStall | undefined {
  const w = host.stallWatch; const leg = host.engine;
  if (!w || !leg || typeof leg.ackedAudioMs !== 'number' || leg.startHeld) return undefined;
  const ms = isLastChance(host, closing) ? LAST_FLUSH_STALL_MS : limitMs(host, FLUSH_STALL_MS);
  if (ms === null && w.mode === null) return undefined;
  w.flushBegins(leg, leg.ackedAudioMs, engineBacklogMs(leg, host.legFedBytes) ?? 0, closing);
  return { ms, pollMs: FLUSH_POLL_MS, stalled: () => {
    if (w.flushTick(leg, leg.ackedAudioMs ?? 0, FLUSH_POLL_MS) < (ms ?? Infinity)) return false;
    if (closing) w.noteStop(); // it says its own end (`redialAtRelease`, RC-2); a cut or a hang-up is booked by `flushEnds`
    return true;
  } };
}

/** The closing flush was given up while the service stood still: by our limit, or by a cap that came first (3 s and what is unanswered). */
function stoodStill(host: StallHost, o: FlushOutcome): boolean {
  return o.timedOut && !o.engineFinal && host.stallWatch?.stoodStill(host.lastFlushCapMs) === true;
}

/** Is {@link redialAtRelease} due? A dial already made for this release (`settleOwedVoice`, `payClosingSeam`) was the one,
 *  and with a second route configured `repeatReleaseFlush` has asked that. Writes down the stall in every mode. */
export function owesReleaseRedial(host: StallHost, first: FlushOutcome): boolean {
  const w = host.stallWatch;
  if (!w || !stoodStill(host, first)) return false;
  w.noteReleaseStall();
  return w.mode === 'on' && !host.failover && first.refused && !host.terminated && w.releasedAtLeg === host.spawnGeneration;
}

/** The release found the service silent: one new connection, what was never answered, the last words. Once. If that fails
 *  too it ends as card RC-2 ends: `STT_ENGINE_TIMEOUT`, and no text. */
export async function redialAtRelease(host: StallHost, first: FlushOutcome): Promise<FlushOutcome> {
  // It names the leg that went silent, so it is written down before that leg is gone.
  const refusal = networkFlushRefusalError(host.legFedBytes / PCM_BYTES_PER_MS, host.engine?.ackedAudioMs ?? null, host.lastFlushCapMs);
  const sinceMs = host.now(); const attempt: SpawnAttempt = { leg: null };
  let ended: string = 'no_connection'; let replayedMs = 0;
  host.failoverState.releasing = true; // nothing the new leg throws is said by itself (`holdFlushError`)
  try {
    await raceSpawnTimeout(host.spawnEngine(false, attempt), RELEASE_DIAL_MS, host._setTimeout, host._clearTimeout);
    if (!host.terminated) {
      ended = 'silent';
      replayedMs = Math.floor(replayForReconnect(host, true) / PCM_BYTES_PER_MS);
      host.idle.clear(); // nothing may hang up a leg the closing flush owns
      if (host.engine) host.emit('engine-status', { provider: host.engine.id, status: 'ready', replayed_ms: replayedMs });
      const second = await host.flushFinal(true, true);
      if (second.engineFinal && !second.refused) { ended = 'answered'; return second; }
    }
  } catch (err) {
    log.warn('stt.stall the dial after the release failed', err instanceof SttEngineError ? { reason: err.code } : { at: errorPlace(err) });
    if (attempt.leg !== null) await host.closeEngine(attempt.leg);
  } finally {
    host.failoverState.releasing = false;
    log.info('stt.stall one more connection after the release', { ended, replayed_ms: replayedMs, took_ms: Math.round(host.now() - sinceMs) });
  }
  if (host.terminated) return first; // thrown away meanwhile: nobody is listening, and an `error` without a listener throws
  host.flushErrored = true; host.engineErrorEmitted = true; host.emit('error', refusal);
  return first;
}
