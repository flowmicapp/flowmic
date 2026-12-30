// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 ⑤ (LANG-MATCH)
//
// Loaded recognizers, kept warm between recordings (a reload costs 1-8 s), but
// never two IDLE ones at once. Before this module every pack a process had ever
// spoken with stayed in memory until the app closed, which was tolerable while
// there was one pack and is not once the model follows the language.
//
// ── HOW MEMORY COMES BACK, SINCE THE ADDON HAS NO FREE ──────────────────────
// sherpa-onnx-node 1.13.4 exposes no release function (NR-45, still pinned by
// test/sherpa-addon-surface.test.ts). NR-45 concluded that eviction was
// therefore impossible. That conclusion was too wide: the native object is
// released when the JS wrapper is garbage-collected. Measured 2026-12-28 on
// Linux, node v22.22.3, real SenseVoice pack: loading and dropping it over and
// over levels off (694 / 688 / 678 MB loaded, 624 / 635 / 636 after collection)
// while HOLDING one more each time climbs 686 / 731 / 1010 / 1288 MB.
//   · dropping the reference alone changes nothing: V8 does not know how large
//     the native side is and sees no reason to collect. Hence `collect`.
//   · part of what is freed stays with the C allocator instead of going back to
//     the system, so the process does not shrink to where it started.
//   · Windows and macOS were NOT measured.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** Long enough for the engine that just closed to drop its own references. */
const COLLECT_DELAY_MS = 1_000;

let gc: (() => void) | null = null;

/** Run one full collection now. V8 only hands out `gc` once the flag is on. */
export function collectNow(): void {
  if (gc === null) {
    setFlagsFromString('--expose-gc');
    gc = runInNewContext('gc') as () => void;
  }
  gc();
}

function collectSoon(): void {
  setTimeout(collectNow, COLLECT_DELAY_MS).unref();
}

export interface RecognizerLease<T> {
  recognizer: T;
  /** Idempotent. After it the holder must not touch the recognizer again. */
  release(): void;
}

interface Entry<T> {
  /** NR-38: the in-flight PROMISE, so two sessions cold-opening the same model
   *  join one load instead of building two ~1 GB sessions. */
  pending: Promise<T>;
  leases: number;
}

export class RecognizerCache<T extends object> {
  private readonly entries = new Map<string, Entry<T>>();
  /** The key that was ASKED for last and loaded: the one worth keeping warm. By the
   *  asking and not by the end of the load, or the load at the start of the app pushes
   *  out the model somebody has been speaking with since. */
  private newest: string | null = null;
  private newestAsked = 0;
  private asked = 0;

  constructor(private readonly collect: () => void = collectSoon) {}

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /**
   * Join or start the load of `key`. Other idle recognizers are dropped only
   * AFTER this one has loaded, so a failed load costs nothing: the previous
   * model is still warm. A rejected load is forgotten, because one failure may
   * not decide that a model is broken for the life of the process.
   */
  async acquire(key: string, load: () => Promise<T>): Promise<RecognizerLease<T>> {
    const turn = ++this.asked;
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { pending: load(), leases: 0 };
      this.entries.set(key, entry);
    }
    const held = entry;
    held.leases += 1;
    let recognizer: T;
    try {
      recognizer = await held.pending;
    } catch (err) {
      held.leases -= 1;
      if (this.entries.get(key) === held) this.entries.delete(key);
      throw err;
    }
    if (turn > this.newestAsked) {
      this.newest = key;
      this.newestAsked = turn;
    }
    this.dropIdle();
    let released = false;
    return {
      recognizer,
      release: () => {
        if (released) return;
        released = true;
        held.leases -= 1;
        this.dropIdle();
      },
    };
  }

  private dropIdle(): void {
    let dropped = false;
    for (const [key, entry] of this.entries) {
      if (key === this.newest || entry.leases > 0) continue;
      this.entries.delete(key);
      dropped = true;
    }
    if (dropped) this.collect();
  }
}
