// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑦ (LANG-MATCH step 2)
//
// The live preview of a language that has its own streaming pack: words appear
// while the user speaks, written by a small model that is never asked for the
// transcript.
//
// ── WHY A PROCESS OF ITS OWN ────────────────────────────────────────────────
// sherpa-onnx-node 1.13.4 offers no async form of anything on its
// OnlineRecognizer. Building one takes 12 s and more for the X-ASR pack, and on
// the main thread those are seconds in which the local service answers nobody.
// A worker thread solves that and brings something worse: while the native
// constructor runs, ending the thread, a full memory or a missing file is a C++
// exception nobody catches, and it ends the WHOLE service (exit 134, seen
// 2026-12-28 by speaking another language while the preview was still loading).
// A process can be killed at any moment, dies alone, and gives all of its
// memory back.
//
// It is started from a string because the local service ships as ONE file: a
// second entry would have to be found next to it on every platform.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname } from 'node:path';
import { previewRecognizerConfigFor } from '../sherpa/loader-config';
import { getModelController } from '../sherpa/model-downloader';
import type { ResolvedModel } from '../sherpa/model-resolve';
import { modelProcessEnv } from '../sherpa/model-process-env';
import { log } from '../../log';
import { errorPlace } from '../../obs/no-text';

const nodeRequire = createRequire(import.meta.url);

/** Spending more than this share of real time means the preview falls behind
 *  the speaker, and the transcript has to share the processor with it. */
const MAX_WORK_SHARE = 0.8;
/** Judged only after this much audio: the first decodes are always slow. */
const JUDGE_AFTER_MS = 3_000;

/** main -> child: the start message first, then {id, pcm} feeds a session
 *  (creating it) and {id, end} ends it.
 *  child -> main: {ready} | {failed} | {id, text} | {id, slow, workMs, audioMs}
 *
 *  The small thread at the top watches the parent: during the native load the
 *  child hears neither a message nor a closed channel. On Windows ppid never
 *  changes; there Node puts its children in a job that closes with it, and so
 *  does the desktop (sidecar/job.rs). */
const CHILD_SOURCE = `
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
new Worker("const { workerData } = require('node:worker_threads'); setInterval(() => { if (process.ppid !== workerData) process.kill(process.pid, 'SIGKILL'); }, 500);", { eval: true, workerData: Number(process.argv[1]) }).unref();
if (process.platform === 'linux') { try { fs.writeFileSync('/proc/self/oom_score_adj', '800'); } catch { /* then as before */ } }
process.on('disconnect', () => process.exit(0));
const say = (m) => { if (process.connected) process.send(m); };
let recognizer = null;
let start = null;
const sessions = new Map();
let queued = false;
function pump() {
  queued = false;
  for (const [id, s] of sessions) {
    const pcm = s.queue.shift();
    if (pcm === undefined) continue;
    const n = pcm.byteLength >> 1;
    const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
    const t0 = performance.now();
    s.stream.acceptWaveform({ sampleRate: 16000, samples });
    while (recognizer.isReady(s.stream)) recognizer.decode(s.stream);
    const text = recognizer.getResult(s.stream).text || '';
    s.workMs += performance.now() - t0;
    s.audioMs += n / 16;
    if (s.audioMs >= start.judgeAfterMs && s.workMs > s.audioMs * start.maxWorkShare) {
      sessions.delete(id);
      say({ id, slow: true, workMs: Math.round(s.workMs), audioMs: Math.round(s.audioMs) });
      continue;
    }
    if (text !== s.text) { s.text = text; say({ id, text }); }
    if (s.queue.length > 0) wake();
  }
}
function wake() { if (!queued) { queued = true; setImmediate(pump); } }
process.on('message', (m) => {
  if (start === null) {
    start = m;
    try {
      const { OnlineRecognizer } = require(m.addon);
      recognizer = new OnlineRecognizer(m.config);
      say({ ready: true });
    } catch (err) {
      say({ failed: String(err && err.code || err && err.name || 'error') });
    }
    return;
  }
  if (recognizer === null) return;
  if (m.end) { sessions.delete(m.id); return; }
  let s = sessions.get(m.id);
  if (s === undefined) {
    s = { stream: recognizer.createStream(), queue: [], text: '', workMs: 0, audioMs: 0 };
    sessions.set(m.id, s);
  }
  s.queue.push(m.pcm);
  wake();
});
`;

type FromChild =
  | { ready: true }
  | { failed: string }
  | { id: number; text: string; slow?: undefined }
  | { id: number; slow: true; workMs: number; audioMs: number };

/** One recording's (one leg's) preview. */
export interface PreviewSession {
  push(pcm: Buffer): void;
  /** No text arrives after this, and queued audio is not decoded any more. */
  end(): void;
}

interface Loaded {
  dir: string;
  child: ChildProcess;
  ready: boolean;
  gone: Promise<void>;
  sessions: Map<number, (text: string) => void>;
}

/**
 * Holds at most one loaded preview pack. Everything that can go wrong in here
 * ends in "no preview" and a line in the log: the transcript is written by
 * another model in another process and does not notice.
 */
export class StreamPreviewHost {
  private loaded: Loaded | null = null;
  /** Every process that has not ended yet, one we already told to go included. */
  private readonly there = new Set<Loaded>();
  private nextId = 1;
  /** A pack that failed is not tried again before the next app start: loading
   *  costs seconds of processor time on every recording. */
  private readonly failed = new Set<string>();
  /** Loaded, and then ended by something that was not us. Once is an accident
   *  and the next press starts it again; twice puts it in `failed`. */
  private readonly died = new Set<string>();
  /** Where "this pack is loading" is written down, or null: nowhere. */
  private notePath: string | null = null;
  private exitHooked = false;

  constructor(private readonly addonPath: () => string = () => nodeRequire.resolve('sherpa-onnx-node')) {}

  /** The local service names the file; the relay and the tests that do not ask
   *  for it write nothing. */
  rememberUnfinishedLoads(path: string | null): void {
    this.notePath = path;
  }

  /**
   * Start loading `model` unless it is there already. False = it will not be.
   * `byItself`: nobody has spoken, we only want to be early. Then a pack whose
   * last load never finished is left alone, or a computer it is too much for
   * would go through that at every start.
   */
  load(model: ResolvedModel, byItself = false): boolean {
    if (this.failed.has(model.dir)) return false;
    if (this.loaded?.dir === model.dir) return true;
    // Somebody has begun to speak another language while we were getting ready:
    // theirs stays, like the final model (recognizer-cache.ts).
    if (byItself && this.loaded !== null && this.loaded.sessions.size > 0) return false;
    this.unload();
    if (byItself && this.unfinishedLast() === basename(model.dir)) {
      log.warn('stt preview: its last load did not finish, so it waits until somebody speaks', { model_id: model.row.model_id });
      return false;
    }
    const startedAt = Date.now();
    let child: ChildProcess;
    let begin: Record<string, unknown>;
    try {
      begin = {
        addon: this.addonPath(),
        config: previewRecognizerConfigFor(model.row, model.dir),
        maxWorkShare: MAX_WORK_SHARE,
        judgeAfterMs: JUDGE_AFTER_MS,
      };
      child = spawn(process.execPath, ['--input-type=commonjs', '-e', CHILD_SOURCE, String(process.pid)], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'advanced',
        windowsHide: true,
        env: modelProcessEnv(),
      });
    } catch (err) {
      this.giveUp(model, errorPlace(err));
      return false;
    }
    let left: () => void = () => undefined;
    const here: Loaded = { dir: model.dir, child, ready: false, gone: new Promise((r) => { left = r; }), sessions: new Map() };
    this.loaded = here;
    this.there.add(here);
    void here.gone.then(() => this.there.delete(here));
    this.writeNote(model.dir);
    child.on('message', (m: FromChild) => {
      if ('ready' in m) {
        here.ready = true;
        this.clearNote(here);
        log.info('stt preview: pack loaded', { model_id: model.row.model_id, load_ms: Date.now() - startedAt });
        return;
      }
      if ('failed' in m) { this.lost(here, model, m.failed); return; }
      if (m.slow === true) {
        here.sessions.delete(m.id);
        log.warn('stt preview: slower than speech, off for this recording', {
          model_id: model.row.model_id, work_ms: m.workMs, audio_ms: m.audioMs,
        });
        return;
      }
      here.sessions.get(m.id)?.(m.text);
    });
    // No program, or a message that could not be sent. 'exit' may not follow the first.
    child.on('error', (err) => { this.lost(here, model, errorPlace(err)); if (child.pid === undefined) left(); });
    child.on('exit', (code, signal) => { this.lost(here, model, `exit ${signal ?? code}`); left(); });
    this.send(here, begin);
    // Never the reason the service cannot exit, and never left behind by it.
    child.unref();
    child.channel?.unref();
    if (!this.exitHooked) {
      this.exitHooked = true;
      process.once('exit', () => this.stop());
    }
    return true;
  }

  /** Is this pack loaded, or on its way? */
  holds(dir: string): boolean {
    return this.loaded?.dir === dir;
  }

  /** `onText` gets the whole text so far each time it changes. Audio pushed
   *  before the pack is loaded waits in the child's inbox. */
  open(model: ResolvedModel, onText: (text: string) => void): PreviewSession | null {
    if (!this.load(model)) return null;
    const here = this.loaded!;
    const id = this.nextId++;
    here.sessions.set(id, onText);
    return {
      push: (pcm) => { if (here.sessions.has(id)) this.send(here, { id, pcm }); },
      end: () => { if (here.sessions.delete(id)) this.send(here, { id, end: true }); },
    };
  }

  /** The language being spoken has no preview pack: give its memory back,
   *  unless another recording is using it. */
  release(): void {
    if (this.loaded !== null && this.loaded.sessions.size === 0) this.unload();
  }

  /** The service is leaving. */
  stop(): void {
    this.unload();
  }

  /** `dir` is about to be deleted: resolves when nothing holds its files, and
   *  forgets what we knew about them. */
  async forget(dir: string): Promise<void> {
    if (this.loaded?.dir === dir) this.unload();
    await Promise.all([...this.there].filter((p) => p.dir === dir).map((p) => p.gone));
    this.failed.delete(dir);
    this.died.delete(dir);
    if (this.unfinishedLast() === basename(dir)) this.removeNote();
  }

  private send(here: Loaded, message: Record<string, unknown>): void {
    // The callback form: a child that has just died is reported by its 'exit'.
    if (here.child.connected) here.child.send(message, () => undefined);
  }

  /** We end it. At any moment, also in the middle of loading. */
  private unload(): void {
    const old = this.loaded;
    if (old === null) return;
    this.loaded = null;
    old.sessions.clear();
    old.child.kill('SIGKILL');
    this.clearNote(old);
  }

  /** It ended, or it said it cannot. */
  private lost(here: Loaded, model: ResolvedModel, how: string): void {
    if (this.loaded !== here) return; // we ended it, or this was said already
    this.loaded = null;
    here.sessions.clear();
    here.child.kill('SIGKILL');
    if (here.ready && !this.died.has(model.dir)) {
      this.died.add(model.dir);
      log.warn('stt preview: stopped, the next recording starts it once more', { model_id: model.row.model_id, at: how });
      return;
    }
    this.giveUp(model, how);
  }

  private giveUp(model: ResolvedModel, how: string): void {
    this.failed.add(model.dir);
    getModelController(model.row).noteDamaged('the files did not load');
    log.warn('stt preview: pack did not load or stopped, none until the next start', { model_id: model.row.model_id, at: how });
  }

  // ── the note that a load is running (06 §3.1 ⑦) ──────────────────────────

  private unfinishedLast(): string | null {
    if (this.notePath === null) return null;
    try {
      const { pack } = JSON.parse(readFileSync(this.notePath, 'utf8')) as { pack?: unknown };
      return typeof pack === 'string' ? pack : null;
    } catch {
      return null;
    }
  }

  private writeNote(dir: string): void {
    if (this.notePath === null) return;
    try {
      mkdirSync(dirname(this.notePath), { recursive: true });
      writeFileSync(this.notePath, JSON.stringify({ pack: basename(dir) }));
    } catch (err) {
      log.warn('stt preview: could not note that a pack is loading', { at: errorPlace(err) });
    }
  }

  /** Loaded, or ended by us before it was: neither is a failed load. */
  private clearNote(here: Loaded): void {
    if (this.unfinishedLast() === basename(here.dir)) this.removeNote();
  }

  private removeNote(): void {
    if (this.notePath !== null) rmSync(this.notePath, { force: true });
  }
}

/** The process's one host. */
export const STREAM_PREVIEW = new StreamPreviewHost();
