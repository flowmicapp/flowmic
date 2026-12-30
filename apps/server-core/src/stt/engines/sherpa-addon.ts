// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §3.1 (LANG-MATCH), 13 册 #3059
//
// The native add-on as this service uses it: its types, where Windows finds its
// DLL, and how a recognizer is built without stopping the event loop. Moved
// VERBATIM out of sherpa-local.ts (2026-12-28), which had reached the file limit;
// new here is only [duringNativeWork].

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const nodeRequire = createRequire(import.meta.url);

export interface OfflineRecognizer {
  createStream(): OfflineStream;
  decode(stream: OfflineStream): void;
  /** sherpa-onnx-node >= 1.13.4 — the same decode on a libuv worker. OPTIONAL
   *  on the type and checked at RUNTIME for the same reason `createAsync` is
   *  (see SherpaOfflineRecognizerCtor): the addon is whatever is on the
   *  machine, and a missing method degrades to the synchronous decode. */
  decodeAsync?: (stream: OfflineStream) => Promise<void>;
  getResult(stream: OfflineStream): { text?: string; lang?: string };
}
export interface OfflineStream {
  acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void;
}
/** The addon's `OfflineRecognizer` export, both of its construction paths.
 *
 *  `createAsync` is OPTIONAL on the TYPE and checked at RUNTIME on purpose: the
 *  pin is `sherpa-onnx-node@1.13.4` (apps/server-core/package.json) which has
 *  it, but the addon is an optionalDependency resolved from whatever is on the
 *  machine, and a missing factory must degrade to the old synchronous path
 *  rather than crash the open. */
export interface SherpaOfflineRecognizerCtor {
  new (cfg: unknown): OfflineRecognizer;
  /** sherpa-onnx-node >= 1.13.4 — `addon.createOfflineRecognizerAsync`, which
   *  builds the ONNX session on a libuv worker instead of the JS thread. */
  createAsync?: (cfg: unknown) => Promise<OfflineRecognizer>;
}
export interface SherpaModule {
  OfflineRecognizer: SherpaOfflineRecognizerCtor;
}

let dllPathPrepended = false;
/** #3059: prepend the bundled sherpa-onnx-win-x64 dir to PATH so its
 *  onnxruntime.dll wins over a stale C:\Windows\System32 copy. */
export function prependNativeDllDir(): void {
  if (dllPathPrepended || process.platform !== 'win32') { dllPathPrepended = true; return; }
  const override = process.env.FLOWMIC_SHERPA_BIN_DIR;
  const binDir = override && existsSync(override) ? override : findWinBinDir();
  if (binDir && existsSync(binDir)) {
    process.env.PATH = `${binDir};${process.env.PATH ?? ''}`;
  }
  dllPathPrepended = true;
}

function findWinBinDir(): string | null {
  const tryResolve = (spec: string): string | null => {
    try { return dirname(nodeRequire.resolve(spec)); } catch { return null; }
  };
  // 1) direct dep (rare — win-x64 is nested under sherpa-onnx-node with pnpm).
  const direct = tryResolve('sherpa-onnx-win-x64/package.json');
  if (direct) return direct;
  // 2) sibling of the glue package (works for the pnpm nested layout). Try both
  //    the package.json export and the main entry (exports maps differ).
  for (const anchor of [tryResolve('sherpa-onnx-node/package.json'), tryResolve('sherpa-onnx-node')]) {
    if (!anchor) continue;
    const sibling = join(anchor, '..', 'sherpa-onnx-win-x64');
    if (existsSync(sibling)) return sibling;
  }
  return null;
}

let nativeCalls = 0;

/** Is a native load or decode running on a worker thread? It cannot be
 *  interrupted, and `process.exit` waits for it (measured: up to 6.7 s for a
 *  load). Whoever ends the process asks here first. */
export function nativeWorkRunning(): boolean {
  return nativeCalls > 0;
}

export async function duringNativeWork<T>(work: () => Promise<T>): Promise<T> {
  nativeCalls += 1;
  try {
    return await work();
  } finally {
    nativeCalls -= 1;
  }
}

/**
 * NR-38 — build the recognizer WITHOUT taking the event loop hostage.
 *
 * THE DEFECT THIS IS THE FIX FOR (ledger §25, G10 root cause 2026-09-11): the
 * first press after a sidecar start spent ~8 s in `open()` and the 5 s
 * `raceSpawnTimeout` cap could not fire against it. Two costs were named there;
 * only ONE of them was ever the event loop's problem, and this machine measured
 * which (dev-pc-a, node v22.22.3, real
 * `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`, 239_233_841 bytes,
 * a 50 ms `setInterval` watching max tick latency):
 *
 *   the model SHA-256 (`model-fetch.ts` sha256File)   367–538 ms, max tick lag  0 ms
 *   `new OfflineRecognizer(cfg)`                    1_505 ms, max tick lag 1_455 ms (0 ticks ran)
 *   `OfflineRecognizer.createAsync(cfg)`            1_410 ms, max tick lag    14 ms (22 ticks ran)
 *
 * ⇒ the hash was ALREADY non-blocking — it is `createReadStream` piped into the
 * hash and it yields between chunks — so the「哈希同步阻塞」half of the ledger
 * entry is not what the loop was dying of. The native constructor was: it runs
 * the whole ONNX session build on the JS thread, so no timer, no socket read
 * and no ack could be serviced for its entire duration. `createAsync` does the
 * same work on a libuv worker and costs the same WALL time — the loop just
 * stays alive through it, which is what makes the spawn cap able to fire at all.
 *
 * ⚠️ WHAT THIS DOES NOT DO: the load is not faster. A 1 GB pack still takes as
 * long as it takes; what changed is that the process can answer while it does.
 */
export async function constructRecognizer(
  sherpa: SherpaModule,
  cfg: unknown,
): Promise<OfflineRecognizer> {
  const Ctor = sherpa.OfflineRecognizer;
  // Runtime check, not a version check: see SherpaOfflineRecognizerCtor.
  const { createAsync } = Ctor;
  if (typeof createAsync === 'function') return duringNativeWork(() => createAsync.call(Ctor, cfg));
  return new Ctor(cfg);
}
